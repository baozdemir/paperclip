import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import { agents, companies, companyMemberships, createDb, executionWorkspaces, issues, projects, projectWorkspaces } from "@paperclipai/db";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";
import { issueService } from "../services/issues.js";

// A caller that creates a task inside its own transaction (inbound chat admission does, while it holds the endpoint
// row lock) must not need a second pooled connection: when concurrent waiters for that lock hold every other
// connection, a pooled read never runs and the transaction never ends. A one-connection pool makes such a read hang.
const support = await getEmbeddedPostgresTestSupport();
(support.supported ? describe : describe.skip)("issue creation inside a caller's transaction", () => {
  let database: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
  let db: ReturnType<typeof createDb>;
  let companyId: string;
  let agentId: string;
  beforeAll(async () => {
    database = await startEmbeddedPostgresTestDatabase("issue-create-single-connection-");
    db = createDb(database.connectionString, { maxConnections: 1 });
    companyId = randomUUID();
    agentId = randomUUID();
    await db.insert(companies).values({ id: companyId, name: "Single connection", issuePrefix: "ONE", requireBoardApprovalForNewAgents: false });
    await db.insert(agents).values({ id: agentId, companyId, name: "Worker", role: "engineer", status: "idle", adapterType: "process" });
    await db.insert(companyMemberships).values({ companyId, principalType: "user", principalId: "member-user", status: "active", membershipRole: "owner" });
  }, 90_000);
  afterAll(async () => {
    await db?.$client.end({ timeout: 0 });
    await database?.cleanup();
  });

  const oneConnection = <T>(run: (tx: Parameters<Parameters<typeof db.transaction>[0]>[0]) => Promise<T>) =>
    Promise.race([
      db.transaction(run),
      new Promise((_, reject) => setTimeout(() => reject(new Error("waited for a second pooled connection")), 10_000)),
    ]);
  const withinTransaction = (data: Parameters<ReturnType<typeof issueService>["create"]>[1]) =>
    oneConnection((tx) => issueService(db).create(companyId, data, tx));

  it("creates an agent-assigned task using only the caller's transaction", async () => {
    await expect(withinTransaction({ title: "Chat task", status: "todo", assigneeAgentId: agentId })).resolves.toMatchObject({ assigneeAgentId: agentId });
  }, 20_000);

  it("creates a user-assigned task using only the caller's transaction", async () => {
    await expect(withinTransaction({ title: "User task", status: "todo", assigneeUserId: "member-user" })).resolves.toMatchObject({ assigneeUserId: "member-user" });
  }, 20_000);

  it("reopens a done task using only the caller's transaction (a follow-up in an old Slack thread)", async () => {
    const [done] = await db.insert(issues).values({ companyId, title: "Done chat task", status: "done", priority: "medium", assigneeAgentId: agentId }).returning();
    await expect(oneConnection((tx) => issueService(db).update(done!.id, { status: "todo", actorUserId: "member-user" }, tx))).resolves.toMatchObject({ status: "todo" });
  }, 20_000);

  it("reopens a done task bound to its run's workspace using only the caller's transaction", async () => {
    // Every Slack task that ran keeps the workspace its first run created; reopening validates it.
    const [done] = await db.insert(issues).values({ companyId, title: "Done chat task with a workspace", status: "done", priority: "medium", assigneeAgentId: agentId }).returning();
    const [workspace] = await db.insert(executionWorkspaces).values({ companyId, sourceIssueId: done!.id, mode: "adapter_managed",
      strategyType: "project_primary", name: "ONE-1", status: "active", cwd: "/tmp/single-connection-ws", providerType: "local_fs" } as typeof executionWorkspaces.$inferInsert).returning();
    await db.update(issues).set({ executionWorkspaceId: workspace!.id, executionWorkspacePreference: "reuse_existing" }).where(eq(issues.id, done!.id));
    await expect(oneConnection((tx) => issueService(db).update(done!.id, { status: "todo", actorUserId: "member-user" }, tx))).resolves.toMatchObject({ status: "todo" });
  }, 20_000);

  it("reopens a done project task with a project workspace using only the caller's transaction", async () => {
    const [project] = await db.insert(projects).values({ companyId, name: "Single connection project" }).returning();
    const [source] = await db.insert(projectWorkspaces).values({ companyId, projectId: project!.id, name: "Source", cwd: "/tmp/single-connection-source", isPrimary: true }).returning();
    const [done] = await db.insert(issues).values({ companyId, title: "Done project task", status: "done", priority: "medium", assigneeAgentId: agentId, projectId: project!.id, projectWorkspaceId: source!.id }).returning();
    await expect(oneConnection((tx) => issueService(db).update(done!.id, { status: "todo", actorUserId: "member-user" }, tx))).resolves.toMatchObject({ status: "todo" });
  }, 20_000);
});
