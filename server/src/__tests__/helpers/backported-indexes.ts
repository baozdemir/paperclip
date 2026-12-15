import { sql } from "drizzle-orm";
import type { Db } from "@paperclipai/db";

/**
 * The query changes backported from upstream #25278 rely on this index. Its migration (0544) is not in this release:
 * the numbers between the release's last migration and it belong to upstream, so a migration here would collide with
 * the next release. The operator creates the index on the database; tests that check query plans create it here.
 */
export async function createBackportedIndexes(db: Db) {
  await db.execute(sql.raw(`
    create index if not exists "heartbeat_runs_company_bound_issue_updated_idx" ON "heartbeat_runs" USING btree ("company_id",(coalesce("native_issue_id"::text, "issue_id"::text, case when jsonb_typeof("context_snapshot"->'issueId') = 'string' then nullif(btrim("context_snapshot"->>'issueId'), '') end, case when jsonb_typeof("context_snapshot"->'taskId') = 'string' then nullif(btrim("context_snapshot"->>'taskId'), '') end)),"updated_at" DESC NULLS LAST) WHERE coalesce("heartbeat_runs"."native_issue_id"::text, "heartbeat_runs"."issue_id"::text, case when jsonb_typeof("heartbeat_runs"."context_snapshot"->'issueId') = 'string' then nullif(btrim("heartbeat_runs"."context_snapshot"->>'issueId'), '') end, case when jsonb_typeof("heartbeat_runs"."context_snapshot"->'taskId') = 'string' then nullif(btrim("heartbeat_runs"."context_snapshot"->>'taskId'), '') end) is not null
  `));
}
