import { randomUUID } from "node:crypto";
import { and, eq, like, sql } from "drizzle-orm";
import { beforeAll, expect, it, onTestFinished, vi } from "vitest";
import { chatActions, chatExternalPrincipals, chatIdentityLinks, chatPublications, companyMemberships, heartbeatRuns, issues, toolActionRequests, toolConnections } from "@paperclipai/db";
import { createDeliveryWorkCoordinator } from "../../services/delivery-work-coordinator.js";
import { initializeRunIdentity } from "../../services/run-identity.js";
import { issueThreadInteractionService } from "../../services/issue-thread-interactions.js";
import { executionReviewFixture } from "../helpers/execution-review-fixture.js";
import { type TestDb, describeEmbeddedPostgres, makeThread, makeMessage } from "./providers.js";
import { createChatChannelHarness } from "./harness.js";

// Native Slack approvals of tools under execution review (services/execution-review.ts).
describeEmbeddedPostgres("chat channels: slack tool approvals", () => {
  const h = createChatChannelHarness();
  let db!: TestDb;
  beforeAll(() => { db = h.db; });
  const { seedCompany, qualifySetupRoundTrip, configuredSlackEndpoint, deliverMessage } = h;

  it.each([{ role: "owner", previewMode: "server" }, { role: "admin", previewMode: "server" },
    { role: "owner", previewMode: "arguments" }, { role: "admin", previewMode: "arguments" }])("executes native Slack production confirmation once for $role ($previewMode) and recovers settlement", async ({ role, previewMode }) => {
    const fixture = await seedCompany();
    let execution: Awaited<ReturnType<typeof executionReviewFixture>>;
    let crash = true;
    const { callbacks, endpoint, service } = await configuredSlackEndpoint(fixture, {
      allowUnlinkedPeople: false, linkedBoardUser: true,
      confirmationResolutionPersistBarrier: async () => {
        if (crash) { crash = false; throw new Error("injected Slack settlement crash"); }
      },
      resolveToolAction: async input => {
        const operation = input.decision === "approved" ? execution.gateway.approveActionRequest : execution.gateway.declineActionRequest;
        return operation({ companyId: input.companyId, issueId: input.issueId, interactionId: input.interactionId, actionRequestId: input.actionRequestId,
          actor: input.actor, beforeResolveInTransaction: input.beforeResolveInTransaction });
      },
    });
    if (!callbacks.onAction) throw new Error("Slack action callback missing");
    const channel = makeThread({ channelId: "C-OPS-REVIEW", id: "slack:C-OPS-REVIEW:8100.1", name: "ops-review" });
    await deliverMessage({ callbacks, endpointId: endpoint.id, thread: channel.thread,
      message: makeMessage({ id: "8100.1", text: "@maya prepare isolated production test", mentioned: true, userId: "UBOARD" }), trigger: "mention" });
    await qualifySetupRoundTrip(service, endpoint.id, "UBOARD");
    await service.test(endpoint.id);
    const [conversation] = await service.listConversations(endpoint.id);
    if (!conversation) throw new Error("Slack conversation missing");
    const runId = randomUUID();
    await db.insert(heartbeatRuns).values({ id: runId, companyId: fixture.companyId, agentId: fixture.assignedAgentId,
      status: "running", invocationSource: "assignment", responsibleUserId: "owner-user",
      contextSnapshot: { issueId: conversation.issueId, source: "chat:slack", endpointId: endpoint.id } });
    await initializeRunIdentity(db, { companyId: fixture.companyId, runId, issueId: conversation.issueId, responsibleUserId: "owner-user", cause: "instruction" });
    execution = await executionReviewFixture(db, { companyId: fixture.companyId, agentId: fixture.assignedAgentId, issueId: conversation.issueId, runId });
    if (role === "admin") execution.parameters.command = "printf '<analysis>visible</analysis> ```'\n# " + "long-reviewed-command ".repeat(300);
    if (previewMode === "arguments") await db.update(toolConnections).set({ config: { ...execution.connection.config,
      executionReview: { ...execution.connection.config.executionReview as object, previewMode } } }).where(eq(toolConnections.id, execution.connection.id));
    const reviewedParameters = previewMode === "arguments" ? { action: "run", target: { ref_name: "master" },
      script: "printf '<analysis>visible</analysis> ```'\n# " + "reviewed-provider-command ".repeat(role === "admin" ? 300 : 1) } : execution.parameters;
    await expect(execution.gateway.executeTool({ sessionToken: execution.session.token, tool: execution.prod.name, parameters: reviewedParameters })).rejects.toMatchObject({ reasonCode: "approval_required" });
    await service.processPendingPublications();
    const [request] = await db.select().from(toolActionRequests).where(eq(toolActionRequests.companyId, fixture.companyId));
    const interaction = (await issueThreadInteractionService(db).listForIssue(conversation.issueId)).find(row => (row.payload as { toolAction?: { actionRequestId: string } }).toolAction?.actionRequestId === request.id);
    if (!interaction) throw new Error("Tool interaction missing");
    const [publication] = await db.select().from(chatPublications).where(eq(chatPublications.idempotencyKey, `interaction:${interaction.id}:${endpoint.id}`));
    expect(publication, JSON.stringify(publication)).toMatchObject({ state: "published", payload: { card: { actions: [
      expect.objectContaining({ type: "callback" }), expect.objectContaining({ type: "callback" }),
    ] } } });
    expect(JSON.parse(publication.payload.card!.bodySections!.map(section => section.slice(8, -4)).join(""))).toEqual(reviewedParameters);
    const [accept] = await db.select().from(chatActions).where(and(eq(chatActions.endpointId, endpoint.id), eq(chatActions.kind, "confirmation_response"), eq(sql<string>`${chatActions.payload}->>'decision'`, "accept")));
    const event = { endpointId: endpoint.id, provider: "slack" as const, event: {
      actionId: accept.providerActionId, adapter: {} as never, messageId: publication.providerMessageId!,
      openModal: async () => undefined, raw: { type: "block_actions" }, thread: channel.thread,
      threadId: `slack:C-OPS-REVIEW:${publication.providerMessageId}`,
      user: { userId: "UBOARD", userName: "reviewer", fullName: "Reviewer", isBot: false, isMe: false, isSystem: false }, value: interaction.id,
    } };
    // Linked product/operator users may ask for a change, but cannot approve it.
    await callbacks.onAction(event);
    expect(execution.sends).toHaveLength(0);
    expect((await db.select().from(toolActionRequests).where(eq(toolActionRequests.id, request.id)))[0].status).toBe("pending");
    await db.update(companyMemberships).set({ membershipRole: role }).where(and(eq(companyMemberships.companyId, fixture.companyId), eq(companyMemberships.principalId, "owner-user")));
    await callbacks.onAction({ ...event, event: { ...event.event, messageId: "forged-message" } });
    expect(execution.sends).toHaveLength(0);
    await expect(callbacks.onAction(event)).rejects.toThrow("injected Slack settlement crash");
    expect(execution.sends).toHaveLength(1);
    expect(execution.sends[0].args).toEqual(reviewedParameters);
    expect(execution.sends[0].receipt).toMatchObject({ approved: true, actionRequestId: request.id });
    await service.processPendingPublications();
    await callbacks.onAction(event);
    expect(execution.sends).toHaveLength(1);
    expect((await db.select().from(toolActionRequests).where(eq(toolActionRequests.id, request.id)))[0].status).toBe("executed");
    expect((await db.select().from(chatActions).where(eq(chatActions.id, accept.id)))[0].status).toBe("processed");
    expect(await db.select().from(chatActions).where(and(eq(chatActions.endpointId, endpoint.id), eq(chatActions.kind, "interaction_wakeup")))).toHaveLength(0);
  });

  // Slack waits 3 s for a button answer and the webhook ingress 2.5 s for its callbacks: an approved call that takes
  // longer (a provider MCP waking up) must not hold the answer, or Slack shows a 503 on a working approval.
  it.each([{ deferred: "run in the background" }, { deferred: "dropped by a stopping process" }])("answers a native Slack tool approval before a slow approved call finishes ($deferred)", async ({ deferred }) => {
    const fixture = await seedCompany();
    let execution: Awaited<ReturnType<typeof executionReviewFixture>>;
    let release!: () => void;
    const slowProvider = new Promise<void>((resolve) => { release = resolve; });
    let dropDeferred = false;
    const { callbacks, endpoint, service } = await configuredSlackEndpoint(fixture, {
      allowUnlinkedPeople: false, linkedBoardUser: true,
      scheduleDeferredWork: (run: () => void) => { if (!dropDeferred) setImmediate(run); },
      resolveToolAction: async input => {
        const operation = input.decision === "approved" ? execution.gateway.approveActionRequest : execution.gateway.declineActionRequest;
        return operation({ companyId: input.companyId, issueId: input.issueId, interactionId: input.interactionId, actionRequestId: input.actionRequestId,
          actor: input.actor, beforeResolveInTransaction: input.beforeResolveInTransaction, deferExecution: input.deferExecution });
      },
    });
    if (!callbacks.onAction) throw new Error("Slack action callback missing");
    const channel = makeThread({ channelId: "C-OPS-SLOW", id: "slack:C-OPS-SLOW:8200.1", name: "ops-slow" });
    await deliverMessage({ callbacks, endpointId: endpoint.id, thread: channel.thread,
      message: makeMessage({ id: "8200.1", text: "@maya run the slow production check", mentioned: true, userId: "UBOARD" }), trigger: "mention" });
    await qualifySetupRoundTrip(service, endpoint.id, "UBOARD");
    await service.test(endpoint.id);
    const [conversation] = await service.listConversations(endpoint.id);
    if (!conversation) throw new Error("Slack conversation missing");
    const runId = randomUUID();
    await db.insert(heartbeatRuns).values({ id: runId, companyId: fixture.companyId, agentId: fixture.assignedAgentId,
      status: "running", invocationSource: "assignment", responsibleUserId: "owner-user",
      contextSnapshot: { issueId: conversation.issueId, source: "chat:slack", endpointId: endpoint.id } });
    await initializeRunIdentity(db, { companyId: fixture.companyId, runId, issueId: conversation.issueId, responsibleUserId: "owner-user", cause: "instruction" });
    execution = await executionReviewFixture(db, { companyId: fixture.companyId, agentId: fixture.assignedAgentId, issueId: conversation.issueId, runId },
      { beforeSend: () => slowProvider });
    await expect(execution.gateway.executeTool({ sessionToken: execution.session.token, tool: execution.prod.name, parameters: execution.parameters })).rejects.toMatchObject({ reasonCode: "approval_required" });
    await service.processPendingPublications();
    const [request] = await db.select().from(toolActionRequests).where(eq(toolActionRequests.companyId, fixture.companyId));
    const interaction = (await issueThreadInteractionService(db).listForIssue(conversation.issueId)).find(row => (row.payload as { toolAction?: { actionRequestId: string } }).toolAction?.actionRequestId === request.id);
    if (!interaction) throw new Error("Tool interaction missing");
    const [publication] = await db.select().from(chatPublications).where(eq(chatPublications.idempotencyKey, `interaction:${interaction.id}:${endpoint.id}`));
    const [accept] = await db.select().from(chatActions).where(and(eq(chatActions.endpointId, endpoint.id), eq(chatActions.kind, "confirmation_response"), eq(sql<string>`${chatActions.payload}->>'decision'`, "accept")));
    await db.update(companyMemberships).set({ membershipRole: "owner" }).where(and(eq(companyMemberships.companyId, fixture.companyId), eq(companyMemberships.principalId, "owner-user")));
    const readRequest = async () => (await db.select().from(toolActionRequests).where(eq(toolActionRequests.id, request.id)))[0];
    dropDeferred = deferred === "dropped by a stopping process";
    const click = callbacks.onAction({ endpointId: endpoint.id, provider: "slack" as const, event: {
      actionId: accept.providerActionId, adapter: {} as never, messageId: publication.providerMessageId!,
      openModal: async () => undefined, raw: { type: "block_actions" }, thread: channel.thread,
      threadId: `slack:C-OPS-SLOW:${publication.providerMessageId}`,
      user: { userId: "UBOARD", userName: "reviewer", fullName: "Reviewer", isBot: false, isMe: false, isSystem: false }, value: interaction.id,
    } });
    const answered = await Promise.race([Promise.resolve(click).then(() => true), new Promise<boolean>((resolve) => setTimeout(() => resolve(false), 1_500))]);
    expect(answered).toBe(true);
    expect(["approved", "executing"]).toContain((await readRequest()).status);
    expect(execution.sends).toHaveLength(0);
    expect((await issueThreadInteractionService(db).listForIssue(conversation.issueId)).find(row => row.id === interaction.id)?.status).toBe("accepted");
    expect((await db.select().from(chatActions).where(eq(chatActions.id, accept.id)))[0].status).toBe("processed");
    release();
    if (dropDeferred) {
      // The deferred call never started (the process stopped): the approval is durable and the recovery sweep runs it.
      expect((await readRequest()).status).toBe("approved");
      await execution.gateway.sweepActionReviews();
    }
    await vi.waitFor(async () => expect((await readRequest()).status).toBe("executed"), { timeout: 10_000 });
    expect(execution.sends).toHaveLength(1);
    expect(execution.sends[0].receipt).toMatchObject({ approved: true, actionRequestId: request.id });
  });

  // A native Slack production approval card for a reviewed call that waits for `provider` before it reaches the server.
  // `settle: false` leaves the gateway without its settlement hook (a process that stops right after the call settled).
  async function slackToolApprovalCard(options: { provider: () => Promise<void>; dropDeferred?: () => boolean;
    confirmationResolutionPersistBarrier?: () => Promise<void>; settle?: boolean; approver?: { slackUserId: string; userId: string } }) {
    const fixture = await seedCompany();
    let execution: Awaited<ReturnType<typeof executionReviewFixture>>;
    const { callbacks, endpoint, runtime, service } = await configuredSlackEndpoint(fixture, {
      allowUnlinkedPeople: false, linkedBoardUser: true,
      confirmationResolutionPersistBarrier: options.confirmationResolutionPersistBarrier,
      scheduleDeferredWork: (run: () => void) => { if (!options.dropDeferred?.()) setImmediate(run); },
      resolveToolAction: async input => {
        const operation = input.decision === "approved" ? execution.gateway.approveActionRequest : execution.gateway.declineActionRequest;
        return operation({ companyId: input.companyId, issueId: input.issueId, interactionId: input.interactionId, actionRequestId: input.actionRequestId,
          actor: input.actor, beforeResolveInTransaction: input.beforeResolveInTransaction, deferExecution: input.deferExecution });
      },
    });
    if (!callbacks.onAction) throw new Error("Slack action callback missing");
    const channel = makeThread({ channelId: "C-OPS-CARD", id: "slack:C-OPS-CARD:8300.1", name: "ops-card" });
    await deliverMessage({ callbacks, endpointId: endpoint.id, thread: channel.thread,
      message: makeMessage({ id: "8300.1", text: "@maya run the production check", mentioned: true, userId: "UBOARD" }), trigger: "mention" });
    await qualifySetupRoundTrip(service, endpoint.id, "UBOARD");
    await service.test(endpoint.id);
    const [conversation] = await service.listConversations(endpoint.id);
    if (!conversation) throw new Error("Slack conversation missing");
    const runId = randomUUID();
    await db.insert(heartbeatRuns).values({ id: runId, companyId: fixture.companyId, agentId: fixture.assignedAgentId,
      status: "running", invocationSource: "assignment", responsibleUserId: "owner-user",
      contextSnapshot: { issueId: conversation.issueId, source: "chat:slack", endpointId: endpoint.id } });
    await initializeRunIdentity(db, { companyId: fixture.companyId, runId, issueId: conversation.issueId, responsibleUserId: "owner-user", cause: "instruction" });
    execution = await executionReviewFixture(db, { companyId: fixture.companyId, agentId: fixture.assignedAgentId, issueId: conversation.issueId, runId }, {
      beforeSend: options.provider,
      onToolActionSettled: options.settle === false ? undefined : (actionRequestId) => service.publishToolActionOutcome(actionRequestId),
    });
    await expect(execution.gateway.executeTool({ sessionToken: execution.session.token, tool: execution.prod.name, parameters: execution.parameters })).rejects.toMatchObject({ reasonCode: "approval_required" });
    await service.processPendingPublications();
    const [request] = await db.select().from(toolActionRequests).where(eq(toolActionRequests.companyId, fixture.companyId));
    const interaction = (await issueThreadInteractionService(db).listForIssue(conversation.issueId)).find(row => (row.payload as { toolAction?: { actionRequestId: string } }).toolAction?.actionRequestId === request.id);
    if (!interaction) throw new Error("Tool interaction missing");
    const [publication] = await db.select().from(chatPublications).where(eq(chatPublications.idempotencyKey, `interaction:${interaction.id}:${endpoint.id}`));
    const decisions = await db.select().from(chatActions).where(and(eq(chatActions.endpointId, endpoint.id), eq(chatActions.kind, "confirmation_response")));
    const action = (decision: "accept" | "reject") => decisions.find(row => row.payload.decision === decision)!;
    if (options.approver) {
      const [principal] = await db.insert(chatExternalPrincipals).values({ companyId: fixture.companyId, provider: "slack",
        providerAccountId: "T-PAPERCLIP", externalId: options.approver.slackUserId }).returning();
      await db.insert(chatIdentityLinks).values({ companyId: fixture.companyId, endpointId: endpoint.id, principalId: principal.id,
        paperclipUserId: options.approver.userId, status: "linked", confirmedAt: new Date() });
    } else {
      await db.update(companyMemberships).set({ membershipRole: "owner" }).where(and(eq(companyMemberships.companyId, fixture.companyId), eq(companyMemberships.principalId, "owner-user")));
    }
    return {
      accept: action("accept"), conversation, execution, interaction, request, service,
      cardEdits: () => (runtime.endpoints.get(endpoint.id)?.edits ?? []).filter(edit => edit.messageId === publication.providerMessageId).map(edit => edit.text),
      posts: () => runtime.endpoints.get(endpoint.id)?.posts.length ?? 0,
      status: async () => (await db.select().from(toolActionRequests).where(eq(toolActionRequests.id, request.id)))[0].status,
      click: (decision: "accept" | "reject" = "accept", slackUserId = "UBOARD") => callbacks.onAction!({ endpointId: endpoint.id, provider: "slack" as const, event: {
        actionId: action(decision).providerActionId, adapter: {} as never, messageId: publication.providerMessageId!,
        openModal: async () => undefined, raw: { type: "block_actions" }, thread: channel.thread,
        threadId: `slack:C-OPS-CARD:${publication.providerMessageId}`,
        user: { userId: slackUserId, userName: "reviewer", fullName: "Reviewer", isBot: false, isMe: false, isSystem: false }, value: interaction.id,
      } }),
    };
  }

  // The approved call runs after the click is answered: the card says it is running until the call settles, then
  // shows the outcome, so the approver does not watch an "Accepted" card that seems to do nothing. A call that timed
  // out or was interrupted may have run on the server: its card must not say it failed (a second approval could run
  // a production change twice).
  it.each([
    { name: "executed", status: "executed", label: "Accepted" },
    { name: "failed", status: "failed", label: "Accepted · failed" },
    { name: "timed out", status: "failed", label: "Accepted · outcome unknown" },
    { name: "interrupted", status: "failed", label: "Accepted · outcome unknown" },
    { name: "expired", status: "expired", label: "Accepted · not run" },
  ])("shows a native Slack tool approval as running until the approved call is $name", async ({ name, status, label }) => {
    let release!: () => void;
    const slowProvider = new Promise<void>((resolve) => { release = resolve; });
    onTestFinished(() => release());
    let dropDeferred = false;
    const card = await slackToolApprovalCard({ dropDeferred: () => dropDeferred, provider: async () => {
      await slowProvider;
      if (name === "failed") throw new Error("provider unavailable");
      if (name === "timed out") throw Object.assign(new Error("The operation was aborted"), { name: "AbortError" });
    } });
    // "expired": the process stops before the call starts and the task is closed before the recovery sweep runs it.
    // "interrupted": the process claimed the call and stopped during it (no call is left in flight here).
    dropDeferred = name === "expired" || name === "interrupted";
    await card.click();
    await card.service.processPendingPublications();
    await vi.waitFor(() => expect(card.cardEdits()).toHaveLength(1));
    expect(card.cardEdits()[0]).toContain("Accepted · running…");
    expect(card.execution.sends).toHaveLength(0);
    const posts = card.posts();
    if (name === "expired") {
      await db.update(issues).set({ status: "done" }).where(eq(issues.id, card.conversation.issueId));
      await card.execution.gateway.sweepActionReviews();
    }
    if (name === "interrupted") {
      // Ten minutes after the claim the recovery sweep cannot know whether the call ran.
      await db.update(toolActionRequests).set({ status: "executing", updatedAt: new Date(Date.now() - 11 * 60_000) }).where(eq(toolActionRequests.id, card.request.id));
      await card.execution.gateway.sweepActionReviews();
    }
    release();
    await vi.waitFor(async () => expect(await card.status()).toBe(status), { timeout: 10_000 });
    await vi.waitFor(async () => {
      await card.service.processPendingPublications();
      expect(card.cardEdits()).toHaveLength(2);
    }, { timeout: 10_000 });
    expect(card.cardEdits()[1]).toContain(label);
    expect(card.cardEdits()[1]).not.toContain("running");
    if (label === "Accepted") expect(card.cardEdits()[1]).not.toContain("Accepted ·");
    // The outcome edits the card; it never posts a new message.
    expect(card.posts()).toBe(posts);
    // A repeated settlement (the recovery sweep, a second click) does not edit the card again.
    await card.service.publishToolActionOutcome(card.request.id);
    await card.service.processPendingPublications();
    expect(card.cardEdits()).toHaveLength(2);
  });

  it.each(["accept", "reject"] as const)("lets an administrator %s a call that an operator asked for", async (decision) => {
    const card = await slackToolApprovalCard({ provider: async () => undefined, approver: { slackUserId: "UADMIN", userId: "admin-user" } });
    // The person who asked is an operator and cannot decide the call.
    await card.click(decision);
    expect(await card.status()).toBe("pending");
    await card.click(decision, "UADMIN");
    await vi.waitFor(async () => expect(await card.status()).toBe(decision === "accept" ? "executed" : "rejected"), { timeout: 10_000 });
    expect(card.execution.sends).toHaveLength(decision === "accept" ? 1 : 0);
    expect((await db.select().from(toolActionRequests).where(eq(toolActionRequests.id, card.request.id)))[0])
      .toMatchObject({ decidedByUserId: "admin-user" });
  });

  it("keeps a rejected native Slack tool approval card as Rejected", async () => {
    const card = await slackToolApprovalCard({ provider: async () => undefined });
    await card.click("reject");
    await card.service.processPendingPublications();
    await vi.waitFor(() => expect(card.cardEdits()).toHaveLength(1));
    expect(card.cardEdits()[0]).toContain("Rejected");
    expect(card.cardEdits()[0]).not.toMatch(/Accepted|running/);
    expect(await card.status()).toBe("rejected");
    await card.service.publishToolActionOutcome(card.request.id);
    await card.service.processPendingPublications();
    expect(card.cardEdits()).toHaveLength(1);
    expect(card.execution.sends).toHaveLength(0);
  });

  it("shows the outcome of an approved call that settles while its running card is written", async () => {
    let release!: () => void;
    const slowProvider = new Promise<void>((resolve) => { release = resolve; });
    onTestFinished(() => release());
    let unlock!: () => void;
    const unlocked = new Promise<void>((resolve) => { unlock = resolve; });
    onTestFinished(() => unlock());
    let lockedAction: string | undefined;
    let lockHeld: Promise<void> | undefined;
    // After the decision commits, hold the confirmation row so the card is written only after the call settled.
    const card = await slackToolApprovalCard({ provider: () => slowProvider, confirmationResolutionPersistBarrier: async () => {
      if (!lockedAction) return;
      await new Promise<void>((held) => {
        lockHeld = db.transaction(async (tx) => {
          await tx.select({ id: chatActions.id }).from(chatActions).where(eq(chatActions.id, lockedAction!)).for("update");
          held();
          await unlocked;
        });
      });
    } });
    lockedAction = card.accept.id;
    const click = card.click();
    await vi.waitFor(async () => {
      const [waiting] = await db.execute<{ n: number }>(sql`select count(*)::int as n from pg_stat_activity where wait_event_type = 'Lock'`);
      expect(waiting?.n).toBeGreaterThan(0);
    }, { timeout: 10_000 });
    release();
    await vi.waitFor(async () => expect(await card.status()).toBe("executed"), { timeout: 10_000 });
    // The call's own settlement found no card to replace yet.
    expect(await db.select().from(chatPublications).where(like(chatPublications.idempotencyKey, `interaction-resolution:${card.interaction.id}:%`))).toHaveLength(0);
    unlock();
    await lockHeld;
    await click;
    await vi.waitFor(async () => {
      await card.service.processPendingPublications();
      expect(card.cardEdits()).toHaveLength(2);
    }, { timeout: 10_000 });
    expect(card.cardEdits()[0]).toContain("Accepted · running…");
    expect(card.cardEdits()[1]).toContain("Accepted");
    expect(card.cardEdits()[1]).not.toMatch(/running|Accepted ·/);
  });

  // The outcome is written by an in-memory hook after the call's status commits: a process that stops in between, or a
  // failed write, must not leave the card on "running…" for good. Publication maintenance repairs it, and so does the
  // running server's terminal confirmation worker (at start and on every change of the task's runs).
  it.each(["publication maintenance", "the terminal confirmation worker"])("repairs a card left running when the approved call settled without updating it (%s)", async (repair) => {
    let release!: () => void;
    const slowProvider = new Promise<void>((resolve) => { release = resolve; });
    onTestFinished(() => release());
    const card = await slackToolApprovalCard({ provider: () => slowProvider, settle: false });
    await card.click();
    await card.service.processPendingPublications();
    await vi.waitFor(() => expect(card.cardEdits()).toHaveLength(1));
    release();
    await vi.waitFor(async () => expect(await card.status()).toBe("executed"), { timeout: 10_000 });
    expect(card.cardEdits()).toHaveLength(1);
    if (repair === "the terminal confirmation worker") {
      const coordinator = createDeliveryWorkCoordinator({ owner: db, canRun: () => true, canReconcile: () => true, onError: () => undefined });
      onTestFinished(() => coordinator.stop());
      await card.service.registerTerminalConfirmationWork(coordinator, () => true).ready;
    }
    await vi.waitFor(async () => {
      if (repair === "publication maintenance") await card.service.processPendingPublications();
      else await card.service.scheduleQueuedPublications();
      expect(card.cardEdits()).toHaveLength(2);
    }, { timeout: 10_000 });
    expect(card.cardEdits()[1]).toContain("Accepted");
    expect(card.cardEdits()[1]).not.toMatch(/running|Accepted ·/);
  });
});
