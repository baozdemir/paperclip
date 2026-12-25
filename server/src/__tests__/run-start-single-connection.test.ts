import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import { agents, agentWakeupRequests, companies, companyMemberships, createDb, heartbeatRuns, issueComments, issues } from "@paperclipai/db";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";
import { heartbeatService } from "../services/heartbeat.js";

// Admitting a wake locks the task (and for a chat message the endpoint and conversation) in one transaction. Reading
// anything from the pool there deadlocks once waiters for those rows hold every other connection. With a
// one-connection pool such a read hangs at once.
const support = await getEmbeddedPostgresTestSupport();
(support.supported ? describe : describe.skip)("starting a run on one connection", () => {
  let database: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
  let db: ReturnType<typeof createDb>;
  const companyId = randomUUID();
  beforeAll(async () => {
    database = await startEmbeddedPostgresTestDatabase("run-start-single-connection-");
    db = createDb(database.connectionString, { maxConnections: 1 });
    await db.insert(companies).values({ id: companyId, name: "Single connection", issuePrefix: "ONE", requireBoardApprovalForNewAgents: false });
    await db.insert(companyMemberships).values({ companyId, principalType: "user", principalId: "owner-user", status: "active", membershipRole: "owner" });
  }, 90_000);
  afterAll(async () => {
    await db?.$client.end({ timeout: 0 });
    await database?.cleanup();
  });

  it.each([
    { name: "the message's author", authorUserId: "author-user", owner: "author-user" },
    { name: "the parent task's owner", authorUserId: null, parent: true, owner: "parent-user" },
    { name: "the company's owner", authorUserId: null, owner: "owner-user" },
  ])("resolves the responsible person ($name) without a second pooled connection", async ({ authorUserId, parent, owner }) => {
    // Another run holds the only slot, so the new one is admitted and stays queued.
    const agentId = randomUUID();
    await db.insert(agents).values({ id: agentId, companyId, name: `Worker ${agentId.slice(0, 4)}`, role: "engineer", status: "idle", adapterType: "process",
      runtimeConfig: { heartbeat: { maxConcurrentRuns: 1 } } });
    await db.insert(heartbeatRuns).values({ companyId, agentId, status: "running", startedAt: new Date(), contextSnapshot: {} });
    const [parentIssue] = parent ? await db.insert(issues).values({ companyId, title: "Parent", status: "todo", priority: "medium", responsibleUserId: "parent-user" }).returning() : [];
    const [issue] = await db.insert(issues).values({ companyId, title: "Task", status: "todo", priority: "medium", assigneeAgentId: agentId, parentId: parentIssue?.id }).returning();
    const [comment] = await db.insert(issueComments).values({ companyId, issueId: issue!.id, authorType: authorUserId ? "user" : "system", authorUserId, body: "Please look" }).returning();
    const wake = heartbeatService(db).wakeup(agentId, {
      source: "automation", triggerDetail: "system", reason: "issue_commented", requestedByActorType: "system",
      payload: { issueId: issue!.id, commentId: comment!.id },
      contextSnapshot: { issueId: issue!.id, wakeReason: "issue_commented", wakeCommentId: comment!.id, wakeCommentIds: [comment!.id] },
    });
    const run = await Promise.race([wake, new Promise<never>((_, reject) =>
      setTimeout(() => reject(new Error("waited for a second pooled connection")), 10_000))]);
    expect(run).toMatchObject({ status: "queued", responsibleUserId: owner });
    expect(await db.select().from(agentWakeupRequests).where(eq(agentWakeupRequests.agentId, agentId))).toHaveLength(1);
  }, 20_000);
});
