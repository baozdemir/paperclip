import { and, asc, eq, gt, inArray, isNotNull, isNull, notInArray, sql } from "drizzle-orm";
import { agentWakeupRequests, chatActions, chatConversations, heartbeatRuns, issueComments, issues, type Db } from "@paperclipai/db";
import { queuedCommentIdsFromRunContext, queuedCommentIdsFromWakePayload } from "../lib/queued-comment-context.js";
import { conflict, notFound } from "../errors.js";
import { resolveChatRunPresentationAuthorizationReason } from "./chat-run-publications.js";
import { issueService } from "./issues.js";
import { acceptSteeredIdentity, prepareSteeredIdentity } from "./run-identity.js";
import { isDirectTalkSql } from "./slack-conversation-state.js";
import { TERMINAL_SESSION_COMMAND } from "./terminal-sessions.js";

export type TalkingRun = { companyId: string; agentId: string; runId: string };

/** Talks whose window the person has closed, until they write again. (One server process; a restart only costs the wait.) */
const closed = new Set<string>();

/**
 * A direct talk whose agent stays running: the run takes the person's next message itself and answers each one, instead of
 * ending after every answer. Only for the run that is at work on the talk; its own token is the key.
 */
export function terminalTalkService(db: Db) {
  const working = (by: TalkingRun) => and(eq(heartbeatRuns.id, by.runId), eq(heartbeatRuns.companyId, by.companyId),
    eq(heartbeatRuns.agentId, by.agentId), eq(heartbeatRuns.status, "running"));

  async function assertTalk(by: TalkingRun, issueId: string) {
    const [row] = await db.select({ id: heartbeatRuns.id }).from(heartbeatRuns)
      .innerJoin(issues, and(eq(issues.id, issueId), eq(issues.companyId, by.companyId), eq(issues.assigneeAgentId, by.agentId), isDirectTalkSql()))
      .where(and(working(by), sql`${heartbeatRuns.contextSnapshot}->>'issueId' = ${issueId}`,
        // Every chat of the task is that one direct talk: no message of another conversation can come in.
        sql`not exists (select 1 from ${chatConversations} other where other.company_id = ${issues.companyId} and other.issue_id = ${issues.id} and not other.is_direct_message)`,
        // And a terminal is on the other end: it began there, or the message that started this run was written there.
        sql`(coalesce(${heartbeatRuns.contextSnapshot}->>'source', '') not like 'chat:%' or exists (select 1 from ${chatActions} begun
          join ${chatConversations} talk on talk.endpoint_id = begun.endpoint_id and talk.external_thread_id = begun.result->>'threadId'
          where begun.company_id = ${issues.companyId} and begun.kind = 'slash_task_start' and begun.payload->>'command' = ${TERMINAL_SESSION_COMMAND} and talk.issue_id = ${issues.id}))`));
    if (!row) throw notFound("This run holds no open talk");
  }

  /** The oldest message no run has seen, now this run's own: it counts as delivered, and its writer as one the run works for. */
  async function take(by: TalkingRun, issueId: string) {
    return db.transaction(async (tx) => {
      await tx.select({ id: issues.id }).from(issues).where(and(eq(issues.id, issueId), eq(issues.companyId, by.companyId))).for("no key update");
      const [run] = await tx.select().from(heartbeatRuns).where(working(by)).for("no key update");
      if (!run) throw conflict("The run has ended");
      const first = run.contextSnapshot?.wakeCommentId;
      const seen = [...new Set([...(typeof first === "string" ? [first] : []), ...queuedCommentIdsFromRunContext(run.contextSnapshot)])];
      const [began] = seen.length ? await tx.select({ at: sql<Date>`min(${issueComments.createdAt})`.mapWith(issueComments.createdAt) })
        .from(issueComments).where(inArray(issueComments.id, seen)) : [];
      const [message] = await tx.select({ id: issueComments.id, text: issueComments.body, author: issueComments.authorUserId }).from(issueComments)
        .where(and(eq(issueComments.companyId, by.companyId), eq(issueComments.issueId, issueId), eq(issueComments.authorType, "user"),
          isNotNull(issueComments.authorUserId), isNull(issueComments.deletedAt), gt(issueComments.createdAt, began?.at ?? run.createdAt), ...(seen.length ? [notInArray(issueComments.id, seen)] : [])))
        .orderBy(asc(issueComments.createdAt), asc(issueComments.id)).limit(1);
      if (!message) return null;
      const taken = [...seen, message.id];
      await acceptSteeredIdentity(tx, await prepareSteeredIdentity(tx, { companyId: by.companyId, runId: by.runId, messageId: message.id, issueId }));
      await tx.update(heartbeatRuns).set({ contextSnapshot: { ...run.contextSnapshot, wakeCommentIds: taken }, updatedAt: new Date() }).where(eq(heartbeatRuns.id, run.id));
      const [now] = await tx.select({ person: heartbeatRuns.responsibleUserId }).from(heartbeatRuns).where(eq(heartbeatRuns.id, run.id));
      if (now?.person !== message.author) throw conflict("The run does not act for the writer of this message");
      const waiting = await tx.select().from(agentWakeupRequests).where(and(eq(agentWakeupRequests.companyId, by.companyId),
        eq(agentWakeupRequests.agentId, by.agentId), eq(agentWakeupRequests.status, "deferred_issue_execution"),
        sql`${agentWakeupRequests.payload}->>'issueId' = ${issueId}`)).for("update");
      const done = waiting.filter((wake) => {
        const ids = queuedCommentIdsFromWakePayload(wake.payload);
        const one = wake.payload?.commentId;
        const all = ids.length ? ids : typeof one === "string" ? [one] : [];
        return all.length > 0 && all.every((id) => taken.includes(id));
      });
      if (done.length) await tx.update(agentWakeupRequests).set({ status: "completed", runId: run.id, finishedAt: new Date(), updatedAt: new Date() })
        .where(inArray(agentWakeupRequests.id, done.map((wake) => wake.id)));
      return { id: message.id, text: message.text };
    });
  }

  /** Waits for the next message, a little at a time: whoever asks asks again. */
  async function next(by: TalkingRun, issueId: string, waitMs: number, signal?: AbortSignal) {
    await assertTalk(by, issueId);
    for (const end = Date.now() + waitMs; ;) {
      const message = await take(by, issueId);
      if (message) closed.delete(issueId);
      if (message || closed.delete(issueId)) return { message, closed: !message };
      if (Date.now() >= end || signal?.aborted) return { message: null, closed: false };
      await new Promise((resolve) => setTimeout(resolve, 200));
    }
  }

  async function answer(by: TalkingRun, issueId: string, text: string) {
    await assertTalk(by, issueId);
    const authorizationReason = await resolveChatRunPresentationAuthorizationReason(db, { companyId: by.companyId, issueId, runId: by.runId });
    const comment = await issueService(db).addComment(issueId, text, { agentId: by.agentId, runId: by.runId }, { authorizationReason, completionReply: true });
    return { id: comment.id };
  }

  /** The person's window is gone: the agent need not wait for more. */
  function close(issueId: string) { closed.add(issueId); }

  return { next, answer, close };
}
