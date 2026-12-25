import { randomUUID } from "node:crypto";
import { eq, sql } from "drizzle-orm";
import { beforeAll, describe, expect, it, vi } from "vitest";
import { chatConversations, chatPublications, heartbeatRuns, issueComments } from "@paperclipai/db";
import { logger as chatAttachmentLogger } from "../../middleware/logger.js";
import { inboundWakePublicationKey } from "../../services/chat-inbound-wakeup-publications.js";
import { type TestDb, describeEmbeddedPostgres, makeThread, makeMessage } from "./providers.js";
import { createChatChannelHarness } from "./harness.js";

// An unconfirmed progress indicator must not hold the replies behind it, and committing a publication
// must not deadlock with a run start (publications/order.ts, publications/worker.ts).
describeEmbeddedPostgres("chat channels: slack publication order", () => {
  const h = createChatChannelHarness();
  let db!: TestDb;
  beforeAll(() => { db = h.db; });
  const { seedCompany, chatWakeContext, addSelectedChatFinal, configuredSlackEndpoint, deliverMessage } = h;

  describe("Unconfirmed Slack run progress", () => {
    async function unconfirmedWorkingFixture() {
      const fixture = await seedCompany();
      const { callbacks, endpoint, runtime, service } =
        await configuredSlackEndpoint(fixture);
      const thread = makeThread({
        channelId: "C-UNCONFIRMED",
        id: "slack:C-UNCONFIRMED:4060.1",
        name: "unconfirmed-progress",
      });
      await deliverMessage({
        callbacks,
        endpointId: endpoint.id,
        thread: thread.thread,
        message: makeMessage({
          id: "4060.1",
          text: "@maya open a Jira task for this",
          mentioned: true,
        }),
        trigger: "mention",
      });
      const [conversation] = await db
        .select()
        .from(chatConversations)
        .where(eq(chatConversations.endpointId, endpoint.id));
      const runId = randomUUID();
      await db.insert(heartbeatRuns).values({
        id: runId,
        companyId: fixture.companyId,
        agentId: fixture.assignedAgentId,
        status: "running",
        contextSnapshot: await chatWakeContext({
          endpointId: endpoint.id,
          issueId: conversation.issueId,
          provider: "slack",
          providerMessageId: "4060.1",
        }),
      });
      const providerRuntime = runtime.endpoints.get(endpoint.id);
      if (!providerRuntime) throw new Error("Expected Slack runtime");
      // Slack may have shown the indicator, but Paperclip cannot confirm it.
      providerRuntime.postError = new Error("socket reset after write");
      const [working] = await db
        .insert(chatPublications)
        .values({
          companyId: fixture.companyId,
          endpointId: endpoint.id,
          conversationId: conversation.id,
          issueId: conversation.issueId,
          idempotencyKey: `run:${runId}:working:${endpoint.id}`,
          payload: { text: "Maya is working…", progressState: "working" },
          state: "pending",
        })
        .returning();
      await service.processPendingPublications();
      providerRuntime.postError = null;
      return { conversation, fixture, providerRuntime, runId, service, working };
    }

    it("does not hold the final reply behind an unconfirmed working message", async () => {
      const f = await unconfirmedWorkingFixture();
      const unknown = async () =>
        db
          .select()
          .from(chatPublications)
          .where(eq(chatPublications.id, f.working.id))
          .then((rows) => rows[0]);
      expect(await unknown()).toMatchObject({
        state: "delivery_unknown",
        providerMessageId: null,
      });

      const comment = await addSelectedChatFinal({
        agentId: f.fixture.assignedAgentId,
        body: "Opened the Jira task.",
        companyId: f.fixture.companyId,
        issueId: f.conversation.issueId,
        runId: f.runId,
      });
      await f.service.processPendingPublications();

      const [reply] = await db
        .select()
        .from(chatPublications)
        .where(eq(chatPublications.commentId, comment.id));
      expect(reply).toMatchObject({ state: "published" });
      expect(f.providerRuntime.posts.map((post) => post.text)).toEqual([
        expect.stringContaining("Opened the Jira task."),
      ]);
      // The indicator itself stays unconfirmed and is never replayed implicitly.
      expect(await unknown()).toMatchObject({ state: "delivery_unknown" });
    });

    it("does not hold the final reply behind an unconfirmed queued notice", async () => {
      const f = await unconfirmedWorkingFixture();
      // An inbound "queued" notice carries the follow-up's comment and a wake key.
      const [followUp] = await db
        .select()
        .from(issueComments)
        .where(eq(issueComments.issueId, f.conversation.issueId));
      const [queued] = await db
        .insert(chatPublications)
        .values({
          companyId: f.fixture.companyId,
          endpointId: f.conversation.endpointId,
          conversationId: f.conversation.id,
          issueId: f.conversation.issueId,
          commentId: followUp.id,
          idempotencyKey: inboundWakePublicationKey(
            randomUUID(),
            "queued",
            f.conversation.endpointId,
            f.conversation.id,
          ),
          payload: { text: "Your follow-up is queued.", progressState: "queued" },
          state: "delivery_unknown",
        })
        .returning();

      const comment = await addSelectedChatFinal({
        agentId: f.fixture.assignedAgentId,
        body: "Opened the Jira task.",
        companyId: f.fixture.companyId,
        issueId: f.conversation.issueId,
        runId: f.runId,
      });
      await f.service.processPendingPublications();

      const [reply] = await db
        .select()
        .from(chatPublications)
        .where(eq(chatPublications.commentId, comment.id));
      expect(reply).toMatchObject({ state: "published" });
      const [notice] = await db
        .select()
        .from(chatPublications)
        .where(eq(chatPublications.id, queued.id));
      expect(notice).toMatchObject({ state: "delivery_unknown" });
    });

    it("does not hold the next reply behind an unconfirmed \"Response sent.\" edit", async () => {
      const f = await unconfirmedWorkingFixture();
      // The answer is out; the edit that turns "working…" into "Response sent." could not be confirmed.
      const [closed] = await db
        .insert(chatPublications)
        .values({
          companyId: f.fixture.companyId,
          endpointId: f.conversation.endpointId,
          conversationId: f.conversation.id,
          issueId: f.conversation.issueId,
          idempotencyKey: `run:${f.runId}:completed:${f.conversation.endpointId}:slack-progress-close:${f.working.id}`,
          payload: { text: "Response sent.", progressState: "completed" },
          state: "delivery_unknown",
        })
        .returning();
      const comment = await addSelectedChatFinal({
        agentId: f.fixture.assignedAgentId,
        body: "One more thing.",
        companyId: f.fixture.companyId,
        issueId: f.conversation.issueId,
        runId: f.runId,
      });
      await f.service.processPendingPublications();
      const [reply] = await db.select().from(chatPublications).where(eq(chatPublications.commentId, comment.id));
      expect(reply).toMatchObject({ state: "published" });
      const [edit] = await db.select().from(chatPublications).where(eq(chatPublications.id, closed.id));
      expect(edit).toMatchObject({ state: "delivery_unknown" });
    });

    it("logs the provider error behind an unconfirmed publication", async () => {
      const warning = vi.spyOn(chatAttachmentLogger, "warn");
      try {
        const f = await unconfirmedWorkingFixture();
        expect(warning).toHaveBeenCalledWith(
          expect.objectContaining({
            publicationId: f.working.id,
            disposition: "delivery_unknown",
            cause: expect.objectContaining({
              name: "Error",
              message: "socket reset after write",
            }),
          }),
          "chat publication failed",
        );
      } finally {
        warning.mockRestore();
      }
    });
  });

  it.each(["progress indicator", "final answer"])("commits a Slack publication while a run start owns its endpoint (%s)", async (kind) => {
    // Inbound wakeup authorization locks the endpoint, then the conversation.
    // A publication commit that took the conversation first (message link FK)
    // deadlocked against it after Slack had already accepted the message.
    const fixture = await seedCompany();
    const { callbacks, endpoint, runtime, service } =
      await configuredSlackEndpoint(fixture);
    const thread = makeThread({
      channelId: "C-LOCK-ORDER",
      id: "slack:C-LOCK-ORDER:4061.1",
      name: "lock-order",
    });
    await deliverMessage({
      callbacks,
      endpointId: endpoint.id,
      thread: thread.thread,
      message: makeMessage({
        id: "4061.1",
        text: "@maya start a run",
        mentioned: true,
      }),
      trigger: "mention",
    });
    const [conversation] = await db
      .select()
      .from(chatConversations)
      .where(eq(chatConversations.endpointId, endpoint.id));
    const runId = randomUUID();
    await db.insert(heartbeatRuns).values({
      id: runId,
      companyId: fixture.companyId,
      agentId: fixture.assignedAgentId,
      status: "running",
      contextSnapshot: await chatWakeContext({
        endpointId: endpoint.id,
        issueId: conversation.issueId,
        provider: "slack",
        providerMessageId: "4061.1",
      }),
    });
    const [working] = await db
      .insert(chatPublications)
      .values({
        companyId: fixture.companyId,
        endpointId: endpoint.id,
        conversationId: conversation.id,
        issueId: conversation.issueId,
        idempotencyKey: `run:${runId}:working:${endpoint.id}`,
        payload: { text: "Maya is working…", progressState: "working" },
        state: "pending",
      })
      .returning();
    let expected = working;
    if (kind === "final answer") {
      // The answer also completes the published indicator, whose row references the conversation.
      await service.processPendingPublications();
      const comment = await addSelectedChatFinal({
        agentId: fixture.assignedAgentId,
        body: "Done.",
        companyId: fixture.companyId,
        issueId: conversation.issueId,
        runId,
      });
      [expected] = await db
        .select()
        .from(chatPublications)
        .where(eq(chatPublications.commentId, comment.id));
    }
    const providerRuntime = runtime.endpoints.get(endpoint.id);
    if (!providerRuntime) throw new Error("Expected Slack runtime");
    let held!: (pid: number) => void;
    const endpointHeld = new Promise<number>((resolve) => {
      held = resolve;
    });
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let runStart: Promise<void> | undefined;
    providerRuntime.postHook = async () => {
      providerRuntime.postHook = undefined;
      runStart = db.transaction(async (tx) => {
        await tx.execute(
          sql`select id from chat_endpoints where id = ${endpoint.id} for no key update`,
        );
        const [row] = (await tx.execute(
          sql`select pg_backend_pid() as pid`,
        )) as unknown as Array<{ pid: number }>;
        held(row!.pid);
        await gate;
        await tx.execute(
          sql`select id from chat_conversations where id = ${conversation.id} for update`,
        );
      });
      await endpointHeld;
    };
    const publishing = service.processPendingPublications();
    const pid = await endpointHeld;
    await vi.waitFor(async () => {
      const [row] = (await db.execute(sql`select exists (
        select 1 from pg_stat_activity where datname = current_database()
          and ${pid} = any(pg_blocking_pids(pid))
      ) as blocked`)) as unknown as Array<{ blocked: boolean }>;
      expect(row!.blocked).toBe(true);
    });
    release();
    await Promise.all([runStart, publishing]);
    const [stored] = await db
      .select()
      .from(chatPublications)
      .where(eq(chatPublications.id, expected.id));
    expect(stored).toMatchObject({ state: "published" });
  });
});
