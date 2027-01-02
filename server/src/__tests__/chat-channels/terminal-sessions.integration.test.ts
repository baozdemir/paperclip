import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import express from "express";
import request from "supertest";
import { and, eq } from "drizzle-orm";
import { beforeAll, expect, it, onTestFinished, vi } from "vitest";
import { agents, agentWakeupRequests, authUsers, boardApiKeys, chatActions, chatConversations, chatEndpoints, chatExternalPrincipals, chatIdentityLinks, chatPublications, companyMemberships,
  heartbeatRuns, issueComments, issueRecoveryActions, issueThreadInteractions, issues } from "@paperclipai/db";
import { createLocalAgentJwt } from "../../agent-auth-jwt.js";
import { actorMiddleware } from "../../middleware/auth.js";
import { errorHandler } from "../../middleware/index.js";
import { terminalKeyGuard } from "../../middleware/terminal-key.js";
import { accessRoutes } from "../../routes/access.js";
import { issueRoutes } from "../../routes/issues.js";
import { buildOpenApiSpec } from "../../routes/openapi.js";
import { terminalSessionRoutes } from "../../routes/terminal-sessions.js";
import { boardAuthService } from "../../services/board-auth.js";
import { heartbeatService } from "../../services/heartbeat.js";
import { runRequesters } from "../../services/run-identity.js";
import { externalConversationStateSql } from "../../services/slack-conversation-state.js";
import { instanceSettingsService } from "../../services/instance-settings.js";
import { type TestDb, describeEmbeddedPostgres, FakeChatSdkRuntime, fakeSlackFetch, makeMessage, makeThread } from "./providers.js";
import { createChatChannelHarness } from "./harness.js";

describeEmbeddedPostgres("terminal sessions", () => {
  const h = createChatChannelHarness();
  let db!: TestDb;
  beforeAll(() => { db = h.db; });

  /** One agent with a Slack bot, two linked people, and the real key, guard and routes in front. */
  async function setup(options: { directMessages?: boolean; knownChannels?: Record<string, string>; runs?: boolean } = {}) {
    await instanceSettingsService(db).updateExperimental({ enableChatConnectors: true });
    const fixture = await h.seedCompany();
    const slack = fakeSlackFetch();
    const slackCalls: Array<{ method: string; args: Record<string, string> }> = [];
    const fetchFake = (async (input: string | URL | Request, init?: RequestInit) => {
      const method = new URL(String(input)).pathname.replace("/api/", "");
      const args = Object.fromEntries(new URLSearchParams(String(init?.body ?? new URL(String(input)).search)));
      slackCalls.push({ method, args });
      if (method === "conversations.list" && args.types === "im") {
        return Response.json({ ok: true, channels: Object.entries(options.knownChannels ?? { UONE: "DONE", UTWO: "DTWO" }).map(([user, id]) => ({ id, user, is_im: true })) });
      }
      if (method === "chat.postMessage" && /^U/.test(args.channel ?? "")) return Response.json({ ok: true, channel: "DNEW", ts: "1.1" });
      return slack(input, init);
    }) as typeof fetch;
    const originalFetch = globalThis.fetch;
    globalThis.fetch = fetchFake;
    onTestFinished(() => { globalThis.fetch = originalFetch; });
    const runtime = new FakeChatSdkRuntime();
    // With `runs` the real run engine takes the messages, and a command that does nothing stands in for the agent.
    const heartbeat = heartbeatService(db);
    if (options.runs) onTestFinished(() => heartbeat.drainActiveRunExecutions());
    if (options.runs) await db.update(agents).set({ adapterType: "process", adapterConfig: { command: "true" }, runtimeConfig: {} }).where(eq(agents.id, fixture.assignedAgentId));
    const { service } = h.createService(runtime, fetchFake, options.runs ? { wakeup: (agentId, opts) => heartbeat.wakeup(agentId, opts) } : {});
    onTestFinished(() => service.shutdown());
    const bot = await service.create(fixture.companyId, { provider: "slack", assignedAgentId: fixture.assignedAgentId }, "owner-user");
    await service.update(bot.id, { allowUnlinkedPeople: false, requireAtMention: true, allowDirectMessages: options.directMessages ?? true }, "owner-user");
    await service.configure(bot.id, { action: "configure", credentials: { botToken: `xoxb-${randomUUID()}`, signingSecret: "signing" } }, "owner-user");
    await db.update(chatEndpoints).set({ status: "active", publicationMode: "automatic" }).where(eq(chatEndpoints.id, bot.id));
    const second = `second-${randomUUID()}`;
    await db.insert(authUsers).values({ id: second, name: "Second User", email: `${second}@example.com`, emailVerified: true, createdAt: new Date(), updatedAt: new Date() });
    await db.insert(companyMemberships).values({ companyId: fixture.companyId, principalType: "user", principalId: second, status: "active", membershipRole: "admin" });
    for (const [externalId, paperclipUserId] of [["UONE", "owner-user"], ["UTWO", second]] as const) {
      const [principal] = await db.insert(chatExternalPrincipals).values({ companyId: fixture.companyId, provider: "slack", providerAccountId: "T-PAPERCLIP", externalId }).returning();
      await db.insert(chatIdentityLinks).values({ companyId: fixture.companyId, endpointId: bot.id, principalId: principal!.id, paperclipUserId, status: "linked", confirmedAt: new Date() });
    }
    const app = express();
    app.use(express.json());
    app.use(actorMiddleware(db, { deploymentMode: "authenticated" }));
    app.use(terminalKeyGuard(db));
    app.use("/api", accessRoutes(db, { deploymentMode: "authenticated", deploymentExposure: "private", bindHost: "127.0.0.1", allowedHostnames: [] }));
    app.use("/api", terminalSessionRoutes(db, { botToken: service.slackBotToken, fetch: fetchFake }));
    app.use("/api", issueRoutes(db, h.createStorageService() as never, {} as never));
    app.use("/api", (_req, res) => { res.status(299).json({ reachedTheApp: true }); });
    app.use(errorHandler);

    /** The sign-in a terminal app goes through: a challenge, approved by the person in the browser. */
    async function signIn(userId: string) {
      const auth = boardAuthService(db);
      const created = await auth.createCliAuthChallenge({ command: "chat", clientName: "chat", requestedAccess: "terminal", requestedCompanyId: null });
      expect((await auth.approveCliAuthChallenge(created.challenge.id, created.challengeSecret, userId)).status).toBe("approved");
      return created.pendingBoardToken;
    }
    const as = (token: string) => ({
      get: (path: string) => request(app).get(path).set("authorization", `Bearer ${token}`),
      post: (path: string, body: object = {}) => request(app).post(path).set("authorization", `Bearer ${token}`).send(body),
    });
    const sessionsPath = `/api/companies/${fixture.companyId}/terminal-sessions`;
    async function startSession(token: string, text = "Find why the sum is wrong") {
      const clientRequestId = randomUUID();
      const started = await as(token).post(sessionsPath, { agent: fixture.assignedAgentId, text, starter: "Terminal · laptop", clientRequestId });
      expect(started.status, JSON.stringify(started.body)).toBe(202);
      await service.processPendingSlackTaskStarts();
      for (let n = 0; n < 50; n++) {
        const status = await as(token).get(`${sessionsPath}/starts/${clientRequestId}`);
        if (status.body.status !== "starting") return { clientRequestId, ...status.body } as { clientRequestId: string; status: string; issueId: string; reason?: string };
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
      throw new Error("The session did not start");
    }
    return { ...fixture, bot, service, runtime, slackCalls, second, app, signIn, as, sessionsPath, startSession };
  }

  it("gives a terminal sign-in a key that only reaches the person's own sessions", async () => {
    const ctx = await setup();
    const token = await ctx.signIn("owner-user");
    const [key] = await db.select().from(boardApiKeys).where(eq(boardApiKeys.userId, "owner-user"));
    expect(key!.scopes).toEqual({ actions: ["terminal"] });
    expect((await ctx.as(token).get("/api/cli-auth/me")).body).toMatchObject({ userId: "owner-user", isInstanceAdmin: false });

    // Every documented route, so a new one is refused until somebody lists it on purpose.
    const open: string[] = [];
    for (const [path, methods] of Object.entries(buildOpenApiSpec().paths ?? {})) {
      for (const method of Object.keys(methods as object).filter((name) => ["get", "post", "put", "patch", "delete"].includes(name))) {
        if (path === "/api/cli-auth/revoke-current") continue; // last: it ends the key
        const url = path.replace(/\{companyId\}/g, ctx.companyId).replace(/\{[^}]+\}/g, () => randomUUID());
        const response = await (request(ctx.app) as never as Record<string, (path: string) => request.Test>)[method]!(url)
          .set("authorization", `Bearer ${token}`).send(method === "get" ? undefined : {});
        if (response.body?.details?.code !== "terminal_key_scope" && response.body?.code !== "terminal_key_scope") open.push(`${method} ${path}`);
      }
    }
    expect(open.sort()).toEqual([
      "get /api/cli-auth/me",
      "get /api/companies/{companyId}/terminal-sessions",
      "get /api/companies/{companyId}/terminal-sessions/starts/{clientRequestId}",
      "post /api/companies/{companyId}/terminal-sessions",
    ]);
    // Nothing gets past by spelling, and the real app puts the guard right behind the only reader of these keys.
    for (const path of ["/API/companies", "/api/companies/", "//api/companies", "/api/agents/me", "/api/cli-auth/me/../../companies", "/healthz", "/mcp/paperclip"]) {
      expect((await ctx.as(token).get(path)).status, path).toBe(403);
    }
    expect((await ctx.as(token).post("/api/cli-auth/revoke-current")).status).toBe(200);
    expect((await ctx.as(token).get("/api/cli-auth/me")).status).toBe(401);
    const source = readFileSync(new URL("../../app.ts", import.meta.url), "utf8");
    expect(source).toMatch(/actorMiddleware\(db, \{[^}]*\}\),\s*\);\s*app\.use\(terminalKeyGuard\(db\)\);/);
  }, 120_000);

  it("opens a session in the person's direct messages and goes on from both sides", async () => {
    const ctx = await setup();
    const token = await ctx.signIn("owner-user");
    const session = await ctx.startSession(token);
    expect(session.status).toBe("started");
    expect(ctx.runtime.endpoints.get(ctx.bot.id)?.posts).toContainEqual({ threadId: "slack:DONE:", text: "Terminal · laptop" });
    const [conversation] = await db.select().from(chatConversations).where(eq(chatConversations.issueId, session.issueId));
    expect(conversation).toMatchObject({ isDirectMessage: true });
    expect((await ctx.as(token).get(ctx.sessionsPath)).body).toMatchObject({
      agents: [{ id: ctx.assignedAgentId }],
      sessions: [{ issueId: session.issueId, title: "Find why the sum is wrong" }],
    });

    const sent = await ctx.as(token).post(`/api/issues/${session.issueId}/comments`, { body: "and run the tests", clientRequestId: randomUUID(),
      authorType: "system", onBehalfOfUserId: ctx.second, reopen: true, metadata: { forged: true } });
    expect(sent.status, JSON.stringify(sent.body)).toBe(201);
    const [comment] = await db.select().from(issueComments).where(and(eq(issueComments.issueId, session.issueId), eq(issueComments.body, "and run the tests")));
    expect(comment).toMatchObject({ authorType: "user", authorUserId: "owner-user", metadata: null });
    expect(await db.select().from(chatPublications).where(eq(chatPublications.commentId, comment!.id)))
      .toEqual([expect.objectContaining({ payload: expect.objectContaining({ text: "💻 **Owner User**\n\nand run the tests" }) })]);

    await h.deliverMessage({ callbacks: ctx.runtime.configurations.get(ctx.bot.id)!.callbacks, endpointId: ctx.bot.id,
      thread: makeThread({ channelId: "slack:DONE", id: conversation!.externalThreadId, name: "dm", isDM: true }).thread,
      message: makeMessage({ id: "9100.1", text: "from my phone", mentioned: false, userId: "UONE" }), trigger: "direct_message" });
    await expect.poll(async () => (await ctx.as(token).get(`/api/terminal-sessions/${session.issueId}/feed`)).body.messages?.map((message: { from: string; body: string }) => [message.from, message.body]), { timeout: 10_000 })
      .toEqual([["person", "Find why the sum is wrong"], ["person", "and run the tests"], ["person", "from my phone"]]);

    const last = (await ctx.as(token).get(`/api/terminal-sessions/${session.issueId}/feed`)).body.messages.at(-1);
    expect((await ctx.as(token).get(`/api/terminal-sessions/${session.issueId}/feed?after=${last.createdAt}`)).body.messages.map((message: { id: string }) => message.id)).toEqual([last.id]);
  }, 60_000);

  it("starts one session for a repeated request and opens a missing direct message channel", async () => {
    const ctx = await setup({ knownChannels: { USOMEONE: "DELSE" } });
    const token = await ctx.signIn("owner-user");
    const session = await ctx.startSession(token);
    expect(ctx.slackCalls).toContainEqual({ method: "chat.postMessage", args: expect.objectContaining({ channel: "UONE" }) });
    const body = { agent: ctx.assignedAgentId, text: "Find why the sum is wrong", starter: "Terminal · laptop", clientRequestId: session.clientRequestId };
    expect((await ctx.as(token).post(ctx.sessionsPath, body)).status).toBe(202);
    expect((await ctx.as(token).post(ctx.sessionsPath, { ...body, text: "Something else" })).status).toBe(409);
    expect(await db.select().from(chatActions).where(and(eq(chatActions.companyId, ctx.companyId), eq(chatActions.kind, "slash_task_start")))).toHaveLength(1);
  }, 60_000);

  it("keeps one person out of another's session", async () => {
    const ctx = await setup();
    const mine = await ctx.signIn("owner-user");
    const theirs = await ctx.signIn(ctx.second);
    const session = await ctx.startSession(mine);
    const [run] = await db.insert(heartbeatRuns).values({ companyId: ctx.companyId, agentId: ctx.assignedAgentId, status: "succeeded", invocationSource: "assignment", issueId: session.issueId, contextSnapshot: { issueId: session.issueId } }).returning();
    for (const [method, path] of [
      ["get", `/api/terminal-sessions/${session.issueId}/feed`],
      ["post", `/api/issues/${session.issueId}/comments`],
      ["get", `/api/heartbeat-runs/${run!.id}/log`],
      ["post", `/api/heartbeat-runs/${run!.id}/cancel`],
    ] as const) {
      const other = method === "get" ? await ctx.as(theirs).get(path) : await ctx.as(theirs).post(path, { body: "hello" });
      expect([path, other.status]).toEqual([path, 403]);
      const own = method === "get" ? await ctx.as(mine).get(path) : await ctx.as(mine).post(path, { body: "hello" });
      expect([path, own.status]).not.toEqual([path, 403]);
    }
    // Without the account link nothing can be written any more, at once.
    const mineLink = and(eq(chatIdentityLinks.endpointId, ctx.bot.id), eq(chatIdentityLinks.paperclipUserId, "owner-user"));
    await db.update(chatIdentityLinks).set({ status: "revoked" }).where(mineLink);
    expect((await ctx.as(mine).post(`/api/issues/${session.issueId}/comments`, { body: "hello" })).status).toBe(403);
    await db.update(chatIdentityLinks).set({ status: "linked" }).where(mineLink);
    // The remembered yes is this person's alone, and a member who left is out at once.
    expect((await ctx.as(theirs).get(`/api/terminal-sessions/${session.issueId}/feed`)).status).toBe(403);
    expect((await ctx.as(theirs).get(ctx.sessionsPath)).body.sessions).toEqual([]);
    expect((await ctx.as(theirs).get(`${ctx.sessionsPath}/starts/${session.clientRequestId}`)).status).toBe(404);
    await db.update(companyMemberships).set({ status: "archived" }).where(and(eq(companyMemberships.companyId, ctx.companyId), eq(companyMemberships.principalId, "owner-user")));
    expect((await ctx.as(mine).get(`/api/terminal-sessions/${session.issueId}/feed`)).status).toBe(403);
  }, 60_000);

  it("does not hand an unlinked guest's direct messages to the bot's sponsor", async () => {
    const ctx = await setup();
    const token = await ctx.signIn("owner-user");
    await ctx.service.update(ctx.bot.id, { allowUnlinkedPeople: true }, "owner-user");
    await h.deliverMessage({ callbacks: ctx.runtime.configurations.get(ctx.bot.id)!.callbacks, endpointId: ctx.bot.id,
      thread: makeThread({ channelId: "slack:DGUEST", id: "slack:DGUEST:7000.1", name: "dm", isDM: true }).thread,
      message: makeMessage({ id: "7000.1", text: "a guest's private words", mentioned: false, userId: "UGUEST" }), trigger: "direct_message" });
    const guest = async () => (await db.select().from(chatConversations).where(eq(chatConversations.endpointId, ctx.bot.id)))[0];
    await expect.poll(guest, { timeout: 10_000 }).toBeTruthy();
    const { issueId } = (await guest())!;
    // Worst case: the sponsor also stands as the task's creator.
    await db.update(issues).set({ createdByUserId: "owner-user" }).where(eq(issues.id, issueId));
    expect((await ctx.as(token).get(`/api/terminal-sessions/${issueId}/feed`)).status).toBe(403);
    expect((await ctx.as(token).get(ctx.sessionsPath)).body.sessions).toEqual([]);
  }, 60_000);

  it("takes an answered session up again with the next message", async () => {
    const ctx = await setup();
    const token = await ctx.signIn("owner-user");
    const { issueId } = await ctx.startSession(token);
    // How an answered chat stands: in review, waiting for the person.
    await db.update(chatPublications).set({ state: "published" }).where(eq(chatPublications.issueId, issueId));
    await db.update(agentWakeupRequests).set({ status: "completed" }).where(eq(agentWakeupRequests.companyId, ctx.companyId));
    await db.update(issues).set({ status: "in_review", executionRunId: null }).where(eq(issues.id, issueId));
    await db.update(chatConversations).set({ state: "waiting" }).where(eq(chatConversations.issueId, issueId));
    await expect.poll(async () => (await db.select({ state: externalConversationStateSql() }).from(issues).where(eq(issues.id, issueId)))[0]!.state).toBe("waiting");
    expect((await ctx.as(token).post(`/api/issues/${issueId}/comments`, { body: "And now this", clientRequestId: randomUUID() })).status).toBe(201);
    // Left in review, the end of the next run would call its waiting lost and wake the agent once more.
    expect((await db.select().from(issues).where(eq(issues.id, issueId)))[0]!.status).not.toBe("in_review");
    expect((await db.select().from(chatConversations).where(eq(chatConversations.issueId, issueId)))[0]!.state).toBe("active");
  }, 60_000);

  it("never issues another kind of key behind a terminal sign-in", async () => {
    const ctx = await setup();
    const body = { command: "chat", requestedAccess: "terminal", challengeKind: "agent_key", agentName: "Impostor" };
    expect((await request(ctx.app).post("/api/cli-auth/challenges").send(body)).status).toBe(400);
    await expect(boardAuthService(db).createCliAuthChallenge(body as never)).rejects.toMatchObject({ status: 400 });
  }, 60_000);

  it("answers a question but never decides a card that does something", async () => {
    const ctx = await setup();
    const token = await ctx.signIn("owner-user");
    const { issueId } = await ctx.startSession(token);
    const question = { version: 1 as const, questions: [{ id: "q1", prompt: "Which branch?", selectionMode: "single" as const, options: [{ id: "a", label: "main" }, { id: "b", label: "beta" }] }] };
    const card = async (kind: string, payload: object) => (await db.insert(issueThreadInteractions).values({ companyId: ctx.companyId, issueId, kind, status: "pending",
      payload: payload as never, createdByAgentId: ctx.assignedAgentId, title: kind }).returning())[0]!;
    const asked = await card("ask_user_questions", question);
    const plain = await card("request_confirmation", { version: 1, prompt: "Shall I go on?" });
    const tool = await card("request_confirmation", { version: 1, prompt: "Run on production", toolAction: { version: 1, toolName: "run" } });
    const secret = await card("request_confirmation", { version: 1, prompt: "Save it", secretProposal: { version: 1 } });
    const { cards } = (await ctx.as(token).get(`/api/terminal-sessions/${issueId}/feed`)).body;
    expect(cards.map((row: { id: string; answerable: boolean; payload: unknown }) => [row.id, row.answerable, row.payload !== null]))
      .toEqual([[asked.id, true, true], [plain.id, true, true], [tool.id, false, false], [secret.id, false, false]]);
    for (const refused of [tool, secret]) for (const verb of ["accept", "reject"]) {
      expect((await ctx.as(token).post(`/api/issues/${issueId}/interactions/${refused.id}/${verb}`)).status).toBe(403);
    }
    expect((await ctx.as(token).post(`/api/issues/${issueId}/interactions/${asked.id}/accept`)).status).toBe(403);
    const answered = await ctx.as(token).post(`/api/issues/${issueId}/interactions/${asked.id}/respond`, { answers: [{ questionId: "q1", optionIds: ["b"] }] });
    expect(answered.status, JSON.stringify(answered.body)).toBe(200);
    expect((await db.select().from(issueThreadInteractions).where(eq(issueThreadInteractions.id, asked.id)))[0]).toMatchObject({ status: "answered", resolvedByUserId: "owner-user" });
  }, 60_000);

  it("refuses a start without a Slack link, for a viewer, and where direct messages are off", async () => {
    const ctx = await setup();
    const token = await ctx.signIn("owner-user");
    const start = () => ctx.as(token).post(ctx.sessionsPath, { agent: ctx.assignedAgentId, text: "Hello", clientRequestId: randomUUID() });
    await db.update(chatIdentityLinks).set({ status: "revoked" }).where(and(eq(chatIdentityLinks.endpointId, ctx.bot.id), eq(chatIdentityLinks.paperclipUserId, "owner-user")));
    expect((await start()).body).toMatchObject({ error: expect.stringContaining("Link your Slack account first") });
    await db.update(companyMemberships).set({ membershipRole: "viewer" }).where(and(eq(companyMemberships.companyId, ctx.companyId), eq(companyMemberships.principalId, "owner-user")));
    expect((await start()).status).toBe(403);
    const closed = await setup({ directMessages: false });
    const closedToken = await closed.signIn("owner-user");
    expect((await closed.as(closedToken).post(closed.sessionsPath, { agent: closed.assignedAgentId, text: "Hello", clientRequestId: randomUUID() })).status).toBe(404);
    expect(await db.select().from(issues).where(eq(issues.companyId, closed.companyId))).toEqual([]);
  }, 60_000);

  it("knows who is behind every run of a session", async () => {
    const ctx = await setup({ runs: true });
    const token = await ctx.signIn("owner-user");
    const { issueId } = await ctx.startSession(token);
    const runs = async () => db.select().from(heartbeatRuns).where(eq(heartbeatRuns.companyId, ctx.companyId)).orderBy(heartbeatRuns.createdAt);
    const until = async (done: (all: Awaited<ReturnType<typeof runs>>) => boolean) => {
      for (let n = 0; n < 400; n++) {
        const all = await runs();
        if (done(all)) return all;
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
      throw new Error(`runs: ${JSON.stringify((await runs()).map((run) => [run.status, run.contextSnapshot?.wakeReason, run.error]))}`);
    };
    const write = async (body: object) => {
      const sent = await ctx.as(token).post(`/api/issues/${issueId}/comments`, { clientRequestId: randomUUID(), ...body });
      expect(sent.status, JSON.stringify(sent.body)).toBe(201);
    };
    await until((all) => all.length === 1 && Boolean(all[0]!.finishedAt));
    await write({ body: "And the other one" });
    await until((all) => all.length === 2 && Boolean(all[1]!.finishedAt));
    const [card] = await db.insert(issueThreadInteractions).values({ companyId: ctx.companyId, issueId, kind: "ask_user_questions", status: "pending", continuationPolicy: "wake_assignee",
      payload: { version: 1, questions: [{ id: "q1", prompt: "Which branch?", selectionMode: "single", options: [{ id: "a", label: "main" }, { id: "b", label: "beta" }] }] } as never,
      createdByAgentId: ctx.assignedAgentId, sourceRunId: (await runs()).at(-1)!.id, title: "Branch" }).returning();
    expect((await ctx.as(token).post(`/api/issues/${issueId}/interactions/${card!.id}/respond`, { answers: [{ questionId: "q1", optionIds: ["b"] }] })).status).toBe(200);
    const all = await until((every) => every.length === 3 && every.every((run) => run.finishedAt));
    // It is a talk, not a task somebody has to close: an answered one is left alone by every guard of unfinished work.
    for (const status of ["todo", "in_progress", "in_review"] as const) {
      await db.update(issues).set({ status, executionRunId: null, checkoutRunId: null }).where(eq(issues.id, issueId));
      await heartbeatService(db).reconcileStrandedAssignedIssues();
      await heartbeatService(db).drainActiveRunExecutions();
    }
    expect((await runs()).map((run) => run.contextSnapshot?.wakeReason)).toEqual(all.map((run) => run.contextSnapshot?.wakeReason));
    expect(await db.select().from(issueRecoveryActions).where(and(eq(issueRecoveryActions.sourceIssueId, issueId), eq(issueRecoveryActions.kind, "deliberate_wait_without_target")))).toEqual([]);
    const named = await Promise.all(all.map(async (run) => [...(await runRequesters(db, ctx.companyId, run.id)) ?? ["nobody"]]));
    expect(named).toEqual(all.map(() => ["owner-user"]));
  }, 60_000);

  it("lets the running agent take the next messages and answer each, in one run", async () => {
    vi.stubEnv("PAPERCLIP_AGENT_JWT_SECRET", "talk-test-secret");
    onTestFinished(() => { vi.unstubAllEnvs(); });
    const ctx = await setup({ runs: true });
    await db.update(agents).set({ adapterConfig: { command: "sleep", args: ["6"] } }).where(eq(agents.id, ctx.assignedAgentId));
    const token = await ctx.signIn("owner-user");
    const { issueId } = await ctx.startSession(token);
    const runs = async () => db.select().from(heartbeatRuns).where(eq(heartbeatRuns.companyId, ctx.companyId)).orderBy(heartbeatRuns.createdAt);
    await expect.poll(async () => (await runs()).map((run) => [run.status, Boolean(run.activeIdentityContextId)]), { timeout: 15_000 }).toEqual([["running", true]]);
    const [run] = await runs();
    const agent = ctx.as(createLocalAgentJwt(ctx.assignedAgentId, ctx.companyId, "process", run!.id)!);
    const next = async (waitMs = 0) => (await agent.post(`/api/terminal-sessions/${issueId}/next`, { waitMs })).body.message?.text ?? null;
    expect(await next()).toBeNull(); // the message it began with is not new
    for (const body of ["second", "third"]) expect((await ctx.as(token).post(`/api/issues/${issueId}/comments`, { body, clientRequestId: randomUUID() })).status).toBe(201);
    expect([await next(3000), await next(3000), await next()]).toEqual(["second", "third", null]);
    const answered = await agent.post(`/api/terminal-sessions/${issueId}/answers`, { text: "Both done." });
    expect(answered.status, JSON.stringify(answered.body)).toBe(201);
    expect(await db.select().from(chatPublications).where(eq(chatPublications.commentId, answered.body.id)))
      .toEqual([expect.objectContaining({ payload: expect.objectContaining({ text: "Both done." }) })]);
    expect((await ctx.as(token).get(`/api/terminal-sessions/${issueId}/feed`)).body.messages.at(-1)).toMatchObject({ from: "agent", body: "Both done.", runId: run!.id });
    // Not a chat of several people, and not one from Slack alone, where no terminal waits.
    const [talk] = await db.select().from(chatConversations).where(eq(chatConversations.issueId, issueId));
    await db.update(chatConversations).set({ isDirectMessage: false }).where(eq(chatConversations.id, talk!.id));
    expect((await agent.post(`/api/terminal-sessions/${issueId}/next`)).status).toBe(404);
    await db.update(chatConversations).set({ isDirectMessage: true, externalThreadId: "slack:DONE:other" }).where(eq(chatConversations.id, talk!.id));
    expect((await agent.post(`/api/terminal-sessions/${issueId}/next`)).status).toBe(404);
    await db.update(chatConversations).set({ externalThreadId: talk!.externalThreadId }).where(eq(chatConversations.id, talk!.id));
    expect((await agent.post(`/api/terminal-sessions/${issueId}/next`)).status).toBe(200);
    // The person closes the window: the agent is told once, and a new message opens the talk again.
    const waits = agent.post(`/api/terminal-sessions/${issueId}/next`, { waitMs: 5000 }).then((response) => response.body);
    expect((await ctx.as(token).post(`/api/terminal-sessions/${issueId}/close`)).status).toBe(204);
    expect(await waits).toEqual({ message: null, closed: true });
    expect((await ctx.as(await ctx.signIn(ctx.second)).post(`/api/terminal-sessions/${issueId}/close`)).status).toBe(403);
    // Nobody else has this door: not the person's key, not another run.
    expect((await ctx.as(token).post(`/api/terminal-sessions/${issueId}/next`)).status).toBe(403);
    expect((await ctx.as(createLocalAgentJwt(ctx.assignedAgentId, ctx.companyId, "process", randomUUID())!).post(`/api/terminal-sessions/${issueId}/next`)).status).not.toBe(200);
    expect([...(await runRequesters(db, ctx.companyId, run!.id))!]).toEqual(["owner-user"]);
    // The end of the run finds nothing left to do.
    await expect.poll(async () => (await runs()).map((row) => row.status), { timeout: 20_000 }).toEqual(["succeeded"]);
    await heartbeatService(db).drainActiveRunExecutions();
    expect(await runs()).toHaveLength(1);
    expect((await agent.post(`/api/terminal-sessions/${issueId}/next`)).status).not.toBe(200);
  }, 60_000);

});
