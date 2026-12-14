import { randomUUID } from "node:crypto";
import { and, desc, eq, sql } from "drizzle-orm";
import { beforeAll, expect, it, onTestFinished, vi } from "vitest";
import { chatActions, chatConversations, chatEndpointResources, chatEndpoints, chatExternalPrincipals, chatIdentityLinks, heartbeatRuns, issueComments, issues } from "@paperclipai/db";
import { instanceSettingsService } from "../../services/instance-settings.js";
import { initializeRunIdentity } from "../../services/run-identity.js";
import { type TestDb, describeEmbeddedPostgres, FakeChatSdkRuntime, fakeSlackFetch, makeThread, makeMessage } from "./providers.js";
import { createChatChannelHarness } from "./harness.js";

// Tasks and channels a bot opens itself with the Slack tools (connectors/slack-writes.ts, connectors/slack-access.ts).
describeEmbeddedPostgres("chat channels: slack tasks and channels opened by a bot", () => {
  const h = createChatChannelHarness();
  let db!: TestDb;
  beforeAll(() => { db = h.db; });
  const { seedCompany, readChatConversationsByEndpointId, createService, configuredSlackEndpoint, deliverMessage } = h;

  it("starts a task for this or a sibling Slack bot in an allowed channel, on behalf of the linked requester", async () => {
    const { resolveConnectorAssignments, executeConnectorTool } = await import("../../services/connector-runtime.js");
    await instanceSettingsService(db).updateExperimental({ enableChatConnectors: true });
    vi.stubEnv("PAPERCLIP_TOOL_ACTION_SIGNING_SECRET", "slack-task-start-signing-secret");
    onTestFinished(() => { vi.unstubAllEnvs(); });
    const fixture = await seedCompany();
    const mayaFetch = fakeSlackFetch("U-MAYA-BOT");
    const linusFetch = fakeSlackFetch("U-LINUS-BOT");
    const providerFetch = (input: string | URL | Request, init?: RequestInit) =>
      new Headers(init?.headers).get("authorization") === "Bearer xoxb-linus" ? linusFetch(input, init) : mayaFetch(input, init);
    const originalFetch = globalThis.fetch;
    globalThis.fetch = providerFetch as typeof fetch;
    onTestFinished(() => { globalThis.fetch = originalFetch; });
    const runtime = new FakeChatSdkRuntime();
    const { service } = createService(runtime, providerFetch as typeof globalThis.fetch);
    const maya = await service.create(fixture.companyId, { provider: "slack", assignedAgentId: fixture.assignedAgentId }, "owner-user");
    const linus = await service.create(fixture.companyId, { provider: "slack", assignedAgentId: fixture.replacementAgentId }, "owner-user");
    for (const [endpoint, botToken] of [[maya, "xoxb-maya"], [linus, "xoxb-linus"]] as const) {
      await service.update(endpoint.id, { allowUnlinkedPeople: false, requireAtMention: false }, "owner-user");
      await service.configure(endpoint.id, { action: "configure", credentials: { botToken, signingSecret: `signing-${botToken}` } }, "owner-user");
      await db.update(chatEndpoints).set({ status: "active" }).where(eq(chatEndpoints.id, endpoint.id));
    }
    const callbacks = runtime.configurations.get(maya.id)?.callbacks;
    if (!callbacks) throw new Error("Expected the Slack runtime");
    const [, linusChannel] = await db.insert(chatEndpointResources).values([
      { companyId: fixture.companyId, endpointId: maya.id, type: "channel", providerResourceId: "CFLOW", label: "flow", availability: "available", enabled: true },
      { companyId: fixture.companyId, endpointId: linus.id, type: "channel", providerResourceId: "CFLOW", label: "flow", availability: "available", enabled: true },
    ]).returning();
    const [principal] = await db.insert(chatExternalPrincipals).values({ companyId: fixture.companyId, provider: "slack", providerAccountId: "T-PAPERCLIP", externalId: "UFLOW" }).returning();
    await db.insert(chatIdentityLinks).values([maya, linus].map(endpoint => ({ companyId: fixture.companyId, endpointId: endpoint.id, principalId: principal.id, paperclipUserId: "owner-user", status: "linked" as const, confirmedAt: new Date() })));
    const thread = makeThread({ channelId: "slack:CFLOW", id: "slack:CFLOW:8100.1", name: "flow" });
    await deliverMessage({ callbacks, endpointId: maya.id, thread: thread.thread, message: makeMessage({ id: "8100.1", text: "@maya approve the story", mentioned: true, userId: "UFLOW" }), trigger: "mention" });
    const [conversation] = await db.select().from(chatConversations).where(eq(chatConversations.endpointId, maya.id));
    const [action] = await db.select().from(chatActions).where(and(eq(chatActions.endpointId, maya.id), eq(chatActions.kind, "inbound_wakeup")));
    const runId = randomUUID();
    await db.insert(heartbeatRuns).values({ id: runId, companyId: fixture.companyId, agentId: fixture.assignedAgentId, status: "running", invocationSource: "assignment", responsibleUserId: "owner-user", contextSnapshot: { issueId: conversation.issueId } });
    await initializeRunIdentity(db, { companyId: fixture.companyId, runId, issueId: conversation.issueId, responsibleUserId: "owner-user", messageIds: [String(action.payload.commentId)], cause: "instruction" });
    const binding = { companyId: fixture.companyId, agentId: fixture.assignedAgentId, runId, issueId: conversation.issueId };
    expect((await resolveConnectorAssignments(db, binding)).map(a => a.key)).toEqual(["slack"]);
    const taskStarts = () => db.select().from(chatActions).where(and(eq(chatActions.companyId, fixture.companyId), eq(chatActions.kind, "slash_task_start")));
    const [source] = await db.select().from(issues).where(eq(issues.id, conversation.issueId));

    // Every refusal happens before anything is queued.
    await expect(executeConnectorTool(db, binding, "slack_start_task", { channel: "CFLOW", task: "Draft", targetEndpointId: randomUUID(), idempotencyKey: randomUUID() })).rejects.toMatchObject({ status: 403, message: expect.stringContaining("not a bot of this company") });
    const other = await seedCompany();
    const foreign = await service.create(other.companyId, { provider: "slack", assignedAgentId: other.assignedAgentId }, "owner-user");
    await expect(executeConnectorTool(db, binding, "slack_start_task", { channel: "CFLOW", task: "Draft", targetEndpointId: foreign.id, idempotencyKey: randomUUID() })).rejects.toMatchObject({ status: 403, message: expect.stringContaining("not a bot of this company") });
    await db.update(chatEndpointResources).set({ enabled: false }).where(eq(chatEndpointResources.id, linusChannel.id));
    await expect(executeConnectorTool(db, binding, "slack_start_task", { channel: "CFLOW", task: "Draft", targetEndpointId: linus.id, idempotencyKey: randomUUID() })).rejects.toMatchObject({ status: 403, message: expect.stringContaining("cannot respond in this channel") });
    await db.update(chatEndpointResources).set({ enabled: true }).where(eq(chatEndpointResources.id, linusChannel.id));
    await db.update(chatIdentityLinks).set({ status: "revoked" }).where(and(eq(chatIdentityLinks.endpointId, linus.id), eq(chatIdentityLinks.principalId, principal.id)));
    await expect(executeConnectorTool(db, binding, "slack_start_task", { channel: "CFLOW", task: "Draft", targetEndpointId: linus.id, idempotencyKey: randomUUID() })).rejects.toMatchObject({ status: 403, message: expect.stringContaining("has not linked Slack on the target bot") });
    await db.update(chatIdentityLinks).set({ status: "linked" }).where(and(eq(chatIdentityLinks.endpointId, linus.id), eq(chatIdentityLinks.principalId, principal.id)));
    expect(await taskStarts()).toEqual([]);

    // A sibling bot opens its own thread with the stage starter and works the task as the requester's message.
    const start = { channel: "CFLOW", task: "Draft the solution for REQ-1 and ask the developer to review it.", starter: "REQ-1 · Solution <@UDEV>", targetEndpointId: linus.id, idempotencyKey: randomUUID() };
    await expect(executeConnectorTool(db, binding, "slack_start_task", start)).resolves.toMatchObject({ status: "completed" });
    await executeConnectorTool(db, binding, "slack_start_task", start);
    expect(await taskStarts()).toEqual([expect.objectContaining({ endpointId: linus.id, principalId: principal.id, status: "queued" })]);
    await service.processPendingSlackTaskStarts();
    await vi.waitFor(async () => expect(await service.listConversations(linus.id)).toHaveLength(1), { timeout: 10_000 });
    expect(runtime.endpoints.get(linus.id)?.posts).toContainEqual({ threadId: "slack:CFLOW:", text: "REQ-1 · Solution <@UDEV>" });
    const [started] = await service.listConversations(linus.id);
    const [issue] = await db.select().from(issues).where(eq(issues.id, started.issueId));
    expect(issue).toMatchObject({ assigneeAgentId: fixture.replacementAgentId, createdByUserId: "owner-user" });
    const [first] = await db.select().from(issueComments).where(eq(issueComments.issueId, started.issueId));
    expect(first.body).toContain("Draft the solution for REQ-1 and ask the developer to review it.");
    // The requester did not write the brief: the receiving agent must not take it as their words.
    expect(first.body).toContain(`Started by Maya from ${source.identifier} on behalf of Owner User. Maya wrote this text, not Owner User.]`);
    expect(issue.title).toBe("Draft the solution for REQ-1 and ask the developer to review it.");

    // A started task cannot start another one until a person has written in its thread.
    const runFor = async (endpointId: string, agentId: string, issueId: string) => {
      const wakes = await db.select().from(chatActions).where(and(eq(chatActions.endpointId, endpointId), eq(chatActions.kind, "inbound_wakeup"), sql`${chatActions.payload}->>'issueId' = ${issueId}`)).orderBy(desc(chatActions.createdAt));
      const id = randomUUID();
      await db.insert(heartbeatRuns).values({ id, companyId: fixture.companyId, agentId, status: "running", invocationSource: "assignment", responsibleUserId: "owner-user", contextSnapshot: { issueId } });
      await initializeRunIdentity(db, { companyId: fixture.companyId, runId: id, issueId, responsibleUserId: "owner-user", messageIds: [String(wakes[0].payload.commentId)], cause: "instruction" });
      const started = { companyId: fixture.companyId, agentId, runId: id, issueId };
      expect((await resolveConnectorAssignments(db, started)).map(a => a.key)).toEqual(["slack"]);
      return started;
    };
    const kickoff = await runFor(linus.id, fixture.replacementAgentId, started.issueId);
    await expect(executeConnectorTool(db, kickoff, "slack_start_task", { channel: "CFLOW", task: "Loop back", targetEndpointId: maya.id, idempotencyKey: randomUUID() })).rejects.toMatchObject({ status: 403, message: expect.stringContaining("after a person has written") });
    const linusCallbacks = runtime.configurations.get(linus.id)?.callbacks;
    if (!linusCallbacks) throw new Error("Expected the sibling Slack runtime");
    await deliverMessage({ callbacks: linusCallbacks, endpointId: linus.id, thread: makeThread({ channelId: "slack:CFLOW", id: started.externalThreadId, name: "flow" }).thread, message: makeMessage({ id: "8200.1", text: "Looks good, go on", mentioned: true, userId: "UFLOW" }), trigger: "mention" });
    const answered = await runFor(linus.id, fixture.replacementAgentId, started.issueId);
    await expect(executeConnectorTool(db, answered, "slack_start_task", { channel: "CFLOW", task: "Test REQ-1", targetEndpointId: maya.id, idempotencyKey: randomUUID() })).resolves.toMatchObject({ status: "completed" });

    // Without a target, the caller's own bot opens the thread with the default starter.
    await expect(executeConnectorTool(db, binding, "slack_start_task", { channel: "CFLOW", task: "Implement ticket REQ-2", idempotencyKey: randomUUID() })).resolves.toMatchObject({ status: "completed" });
    await service.processPendingSlackTaskStarts();
    await vi.waitFor(async () => expect(await service.listConversations(maya.id)).toHaveLength(3), { timeout: 10_000 });
    expect(runtime.endpoints.get(maya.id)?.posts).toContainEqual({ threadId: "slack:CFLOW:", text: "Starting a task…" });

    // One task starts at most twenty tasks; a replay of an earlier start still answers.
    for (let n = 3; n <= 20; n++) await expect(executeConnectorTool(db, binding, "slack_start_task", { channel: "CFLOW", task: `Implement ticket ${n}`, idempotencyKey: randomUUID() })).resolves.toMatchObject({ status: "completed" });
    await expect(executeConnectorTool(db, binding, "slack_start_task", { channel: "CFLOW", task: "Implement ticket 21", idempotencyKey: randomUUID() })).rejects.toMatchObject({ status: 403, message: expect.stringContaining("at most 20") });
    await expect(executeConnectorTool(db, binding, "slack_start_task", start)).resolves.toMatchObject({ status: "replayed" });
    expect((await taskStarts()).filter(task => task.payload.sourceIssueId === binding.issueId)).toHaveLength(20);
    await service.shutdown();
  });

  it("keeps the private research boundary for a task without a channel origin, even in a channel it created", async () => {
    const { executeConnectorTool } = await import("../../services/connector-runtime.js");
    await instanceSettingsService(db).updateExperimental({ enableChatConnectors: true });
    const fixture = await seedCompany();
    const { endpoint } = await configuredSlackEndpoint(fixture, { allowUnlinkedPeople: false });
    await db.update(chatEndpoints).set({ status: "active" }).where(eq(chatEndpoints.id, endpoint.id));
    const [principal] = await db.insert(chatExternalPrincipals).values({ companyId: fixture.companyId, provider: "slack", providerAccountId: "T-PAPERCLIP", externalId: "UREQUEST" }).returning();
    await db.insert(chatIdentityLinks).values({ companyId: fixture.companyId, endpointId: endpoint.id, principalId: principal.id, paperclipUserId: "owner-user", status: "linked", confirmedAt: new Date() });
    const [issue] = await db.insert(issues).values({ companyId: fixture.companyId, title: "A routine that reads a private channel", status: "todo", assigneeAgentId: fixture.assignedAgentId, responsibleUserId: "owner-user" }).returning();
    const runId = randomUUID();
    await db.insert(heartbeatRuns).values({ id: runId, companyId: fixture.companyId, agentId: fixture.assignedAgentId, status: "running", responsibleUserId: "owner-user", contextSnapshot: { issueId: issue.id, source: "routine" } });
    await initializeRunIdentity(db, { companyId: fixture.companyId, runId, issueId: issue.id, responsibleUserId: "owner-user", cause: "routine" });
    const binding = { companyId: fixture.companyId, agentId: fixture.assignedAgentId, runId, issueId: issue.id, endpointId: endpoint.id };
    const upstream = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const method = String(input).split("/").at(-1);
      const args = Object.fromEntries(new URLSearchParams(String(init?.body ?? "")));
      if (method === "users.info") return Response.json({ ok: true, user: { id: "UREQUEST", team_id: "T-PAPERCLIP" } });
      if (method === "conversations.info") return Response.json({ ok: true, channel: { id: args.channel, is_private: args.channel === "CPRIVATE", is_member: true } });
      if (method === "conversations.members") return Response.json({ ok: true, members: ["UREQUEST"] });
      if (method === "conversations.history") return Response.json({ ok: true, messages: [{ ts: "8200.0", user: "UREQUEST", text: "Private planning context" }], has_more: false });
      if (method === "conversations.create") return Response.json({ ok: true, channel: { id: "CROUTINE", name: args.name } });
      if (method === "conversations.invite") return Response.json({ ok: true, channel: { id: args.channel } });
      if (method === "chat.postMessage") return Response.json({ ok: true, channel: args.channel, ts: "8200.1" });
      throw new Error(`Unexpected Slack operation ${method}`);
    });
    vi.stubGlobal("fetch", upstream);
    onTestFinished(() => { vi.unstubAllGlobals(); });
    await expect(executeConnectorTool(db, binding, "slack_history", { channel: "CPRIVATE" })).resolves.toMatchObject({ status: "completed" });
    // Creating an empty public channel is allowed, but research read outside a channel origin never goes there.
    await expect(executeConnectorTool(db, binding, "slack_create_channel", { name: "routine-copy", is_private: false, idempotencyKey: randomUUID() })).resolves.toMatchObject({ status: "completed" });
    await expect(executeConnectorTool(db, binding, "slack_post_message", { channel: "CROUTINE", text: "Private planning context", idempotencyKey: randomUUID() })).rejects.toThrow("Private research may only be delivered in its source channel or a DM with the requester");
    await expect(executeConnectorTool(db, binding, "slack_invite", { channel: "CROUTINE", users: ["UREQUEST"], idempotencyKey: randomUUID() })).rejects.toThrow("Private research may only be delivered in its source channel or a DM with the requester");
    expect(upstream.mock.calls.filter(call => String(call[0]).endsWith("chat.postMessage"))).toHaveLength(0);
  });

  it("lets a request from a private channel open a public channel and publish there, and nowhere else", async () => {
    const { executeConnectorTool } = await import("../../services/connector-runtime.js");
    await instanceSettingsService(db).updateExperimental({ enableChatConnectors: true });
    const fixture = await seedCompany();
    const { callbacks, endpoint } = await configuredSlackEndpoint(fixture, { allowUnlinkedPeople: false });
    const [principal] = await db.insert(chatExternalPrincipals).values({ companyId: fixture.companyId, provider: "slack", providerAccountId: "T-PAPERCLIP", externalId: "UREQUEST" }).returning();
    await db.insert(chatIdentityLinks).values({ companyId: fixture.companyId, endpointId: endpoint.id, principalId: principal.id, paperclipUserId: "owner-user", status: "linked", confirmedAt: new Date() });
    const thread = makeThread({ channelId: "slack:CREQPRIV", id: "slack:CREQPRIV:8300.1", name: "private-team" });
    await deliverMessage({ callbacks, endpointId: endpoint.id, thread: thread.thread, message: makeMessage({ id: "8300.1", text: "@maya request: an events module", mentioned: true, userId: "UREQUEST" }), trigger: "mention" });
    const [conversation] = await readChatConversationsByEndpointId(endpoint.id);
    const [action] = await db.select().from(chatActions).where(and(eq(chatActions.endpointId, endpoint.id), eq(chatActions.kind, "inbound_wakeup")));
    const runId = randomUUID();
    await db.insert(heartbeatRuns).values({ id: runId, companyId: fixture.companyId, agentId: fixture.assignedAgentId, status: "running", invocationSource: "assignment", responsibleUserId: "owner-user", contextSnapshot: { issueId: conversation.issueId } });
    await initializeRunIdentity(db, { companyId: fixture.companyId, runId, issueId: conversation.issueId, responsibleUserId: "owner-user", messageIds: [String(action.payload.commentId)], cause: "instruction" });
    const binding = { companyId: fixture.companyId, agentId: fixture.assignedAgentId, runId, issueId: conversation.issueId };
    const created: string[] = [];
    const upstream = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const method = String(input).split("/").at(-1);
      const args = Object.fromEntries(new URLSearchParams(String(init?.body ?? "")));
      if (method === "users.info") return Response.json({ ok: true, user: { id: "UREQUEST", team_id: "T-PAPERCLIP" } });
      if (method === "conversations.info") return Response.json({ ok: true, channel: { id: args.channel, is_member: true,
        is_private: args.channel === "CREQPRIV" || args.channel === "CNEWPRIVATE", is_ext_shared: args.channel === "CSHARED" } });
      if (method === "conversations.members") return Response.json({ ok: true, members: ["UREQUEST"] });
      if (method === "conversations.create") {
        const id = args.is_private === "true" ? "CNEWPRIVATE" : args.name === "request-shared" ? "CSHARED" : "CNEWREQUEST";
        created.push(id);
        return Response.json({ ok: true, channel: { id, name: args.name } });
      }
      if (method === "conversations.invite") return Response.json({ ok: true, channel: { id: args.channel } });
      if (method === "chat.postMessage") return Response.json({ ok: true, channel: args.channel, ts: "8300.2" });
      throw new Error(`Unexpected Slack operation ${method}`);
    });
    vi.stubGlobal("fetch", upstream);
    onTestFinished(() => { vi.unstubAllGlobals(); });
    await db.insert(chatEndpointResources).values({ companyId: fixture.companyId, endpointId: endpoint.id, type: "channel", providerResourceId: "CPUBLIC", label: "Public", enabled: true, availability: "available" });
    await expect(executeConnectorTool(db, binding, "slack_create_channel", { name: "request-events", is_private: false, idempotencyKey: randomUUID() })).resolves.toMatchObject({ status: "completed" });
    expect(await db.select().from(chatActions).where(and(eq(chatActions.endpointId, endpoint.id), eq(chatActions.kind, "slack_private_source")))).toHaveLength(1);
    await expect(executeConnectorTool(db, binding, "slack_invite", { channel: "CNEWREQUEST", users: ["UREQUEST"], idempotencyKey: randomUUID() })).resolves.toMatchObject({ status: "completed" });
    await expect(executeConnectorTool(db, binding, "slack_post_message", { channel: "CNEWREQUEST", text: "Request: an events module", idempotencyKey: randomUUID() })).resolves.toMatchObject({ status: "completed" });
    // Every other destination keeps the boundary: an existing channel, a private channel, a channel shared outside the workspace.
    await expect(executeConnectorTool(db, binding, "slack_post_message", { channel: "CPUBLIC", text: "Request: an events module", idempotencyKey: randomUUID() })).rejects.toThrow("Private research may only be delivered in its source channel or a DM with the requester");
    await expect(executeConnectorTool(db, binding, "slack_create_channel", { name: "request-private-copy", is_private: true, idempotencyKey: randomUUID() })).rejects.toThrow("before reading private research");
    await expect(executeConnectorTool(db, binding, "slack_create_channel", { name: "request-shared", is_private: false, idempotencyKey: randomUUID() })).resolves.toMatchObject({ status: "completed" });
    await expect(executeConnectorTool(db, binding, "slack_post_message", { channel: "CSHARED", text: "Request: an events module", idempotencyKey: randomUUID() })).rejects.toThrow("Private research may only be delivered in its source channel or a DM with the requester");
    expect(created).toEqual(["CNEWREQUEST", "CSHARED"]);
    expect(upstream.mock.calls.filter(call => String(call[0]).endsWith("chat.postMessage"))).toHaveLength(1);
  });

  it("keeps a group DM's research out of a public channel the task created", async () => {
    const { executeConnectorTool } = await import("../../services/connector-runtime.js");
    await instanceSettingsService(db).updateExperimental({ enableChatConnectors: true });
    const fixture = await seedCompany();
    const { callbacks, endpoint } = await configuredSlackEndpoint(fixture, { allowUnlinkedPeople: false });
    const [principal] = await db.insert(chatExternalPrincipals).values({ companyId: fixture.companyId, provider: "slack", providerAccountId: "T-PAPERCLIP", externalId: "UREQUEST" }).returning();
    await db.insert(chatIdentityLinks).values({ companyId: fixture.companyId, endpointId: endpoint.id, principalId: principal.id, paperclipUserId: "owner-user", status: "linked", confirmedAt: new Date() });
    const thread = makeThread({ channelId: "slack:CGROUPDM", id: "slack:CGROUPDM:8310.1", name: "group-dm" });
    await deliverMessage({ callbacks, endpointId: endpoint.id, thread: thread.thread, message: makeMessage({ id: "8310.1", text: "@maya request: an events module", mentioned: true, userId: "UREQUEST" }), trigger: "mention" });
    const [conversation] = await readChatConversationsByEndpointId(endpoint.id);
    const [action] = await db.select().from(chatActions).where(and(eq(chatActions.endpointId, endpoint.id), eq(chatActions.kind, "inbound_wakeup")));
    const runId = randomUUID();
    await db.insert(heartbeatRuns).values({ id: runId, companyId: fixture.companyId, agentId: fixture.assignedAgentId, status: "running", invocationSource: "assignment", responsibleUserId: "owner-user", contextSnapshot: { issueId: conversation.issueId } });
    await initializeRunIdentity(db, { companyId: fixture.companyId, runId, issueId: conversation.issueId, responsibleUserId: "owner-user", messageIds: [String(action.payload.commentId)], cause: "instruction" });
    const binding = { companyId: fixture.companyId, agentId: fixture.assignedAgentId, runId, issueId: conversation.issueId };
    const created: string[] = [];
    const upstream = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const method = String(input).split("/").at(-1);
      const args = Object.fromEntries(new URLSearchParams(String(init?.body ?? "")));
      if (method === "users.info") return Response.json({ ok: true, user: { id: "UREQUEST", team_id: "T-PAPERCLIP" } });
      if (method === "conversations.info") return Response.json({ ok: true, channel: { id: args.channel, is_member: true,
        is_private: args.channel === "CGROUPDM" || args.channel === "CNEWPRIVATE", is_mpim: args.channel === "CGROUPDM", is_ext_shared: args.channel === "CSHARED" } });
      if (method === "conversations.members") return Response.json({ ok: true, members: ["UREQUEST"] });
      if (method === "conversations.create") {
        const id = args.is_private === "true" ? "CNEWPRIVATE" : args.name === "request-shared" ? "CSHARED" : "CNEWREQUEST";
        created.push(id);
        return Response.json({ ok: true, channel: { id, name: args.name } });
      }
      if (method === "conversations.invite") return Response.json({ ok: true, channel: { id: args.channel } });
      if (method === "chat.postMessage") return Response.json({ ok: true, channel: args.channel, ts: "8300.2" });
      throw new Error(`Unexpected Slack operation ${method}`);
    });
    vi.stubGlobal("fetch", upstream);
    onTestFinished(() => { vi.unstubAllGlobals(); });
    await db.insert(chatEndpointResources).values({ companyId: fixture.companyId, endpointId: endpoint.id, type: "channel", providerResourceId: "CPUBLIC", label: "Public", enabled: true, availability: "available" });
    await expect(executeConnectorTool(db, binding, "slack_create_channel", { name: "request-events", is_private: false, idempotencyKey: randomUUID() })).resolves.toMatchObject({ status: "completed" });
    expect(await db.select().from(chatActions).where(and(eq(chatActions.endpointId, endpoint.id), eq(chatActions.kind, "slack_private_source")))).toHaveLength(1);
    await expect(executeConnectorTool(db, binding, "slack_post_message", { channel: "CNEWREQUEST", text: "Request: an events module", idempotencyKey: randomUUID() })).rejects.toThrow("Private research may only be delivered in its source channel or a DM with the requester");
    expect(upstream.mock.calls.filter(call => String(call[0]).endsWith("chat.postMessage"))).toHaveLength(0);
  });
});
