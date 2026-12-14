import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { agents, companies, companyMemberships, createDb } from "@paperclipai/db";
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
    await db.insert(companyMemberships).values({ companyId, principalType: "user", principalId: "member-user", status: "active", membershipRole: "member" });
  }, 90_000);
  afterAll(async () => {
    await db?.$client.end({ timeout: 0 });
    await database?.cleanup();
  });

  const withinTransaction = (data: Parameters<ReturnType<typeof issueService>["create"]>[1]) =>
    Promise.race([
      db.transaction((tx) => issueService(db).create(companyId, data, tx)),
      new Promise((_, reject) => setTimeout(() => reject(new Error("issue creation waited for a second pooled connection")), 10_000)),
    ]);

  it("creates an agent-assigned task using only the caller's transaction", async () => {
    await expect(withinTransaction({ title: "Chat task", status: "todo", assigneeAgentId: agentId })).resolves.toMatchObject({ assigneeAgentId: agentId });
  }, 20_000);

  it("creates a user-assigned task using only the caller's transaction", async () => {
    await expect(withinTransaction({ title: "User task", status: "todo", assigneeUserId: "member-user" })).resolves.toMatchObject({ assigneeUserId: "member-user" });
  }, 20_000);
});
