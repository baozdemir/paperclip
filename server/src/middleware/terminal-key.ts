import type { Request, RequestHandler } from "express";
import { and, eq, sql } from "drizzle-orm";
import {
  chatConversations,
  chatDeliveries,
  chatIdentityLinks,
  heartbeatRuns,
  issueAttachments,
  issueThreadInteractions,
  toolActionRequests,
  type Db,
} from "@paperclipai/db";
import { isUuidLike } from "@paperclipai/shared";
import { forbidden } from "../errors.js";

/**
 * A terminal key is the board key of a chat app on a person's own computer. Programs on that computer, an agent working
 * there among them, can read it. So it opens only the person's own direct sessions with the agents, it can answer a
 * question but never approve a tool call, and every route not listed here refuses it.
 */
export const TERMINAL_KEY_ACTION = "terminal";

export function isTerminalKey(actor: Request["actor"]): boolean {
  return actor.type === "board" && actor.source === "board_key"
    && Boolean(actor.keyScopes?.actions?.some((action) => action.trim() === TERMINAL_KEY_ACTION));
}

/** A DM has one person in it: whoever wrote there, as their confirmed account link says. The task's creator is not proof,
 * because a bot's sponsor stands in for a guest without a link. */
export function directSessionOf(userId: string) {
  return and(
    eq(chatConversations.isDirectMessage, true),
    sql`exists (select 1 from ${chatDeliveries} join ${chatIdentityLinks} on ${chatIdentityLinks.endpointId} = ${chatDeliveries.endpointId}
      and ${chatIdentityLinks.principalId} = ${chatDeliveries.principalId}
      where ${chatDeliveries.conversationId} = ${chatConversations.id} and ${chatDeliveries.endpointId} = ${chatConversations.endpointId}
      and ${chatIdentityLinks.paperclipUserId} = ${userId} and ${chatIdentityLinks.status} = 'linked' and ${chatIdentityLinks.revokedAt} is null)`,
  );
}

/** A terminal asks about its session every second: a yes is remembered for a minute, for reading only; a no never. */
const OWNED_MS = 60_000;
const owned = new WeakMap<Db, Map<string, { companyId: string; until: number }>>();

export async function ownsDirectSession(db: Db, { actor, method }: Pick<Request, "actor" | "method">, issueId: string): Promise<boolean> {
  if (actor.type !== "board" || !actor.userId || !isUuidLike(issueId)) return false;
  const known = owned.get(db) ?? new Map<string, { companyId: string; until: number }>();
  owned.set(db, known);
  const key = `${actor.userId}\n${issueId}`, now = Date.now(), hit = known.get(key);
  if (method === "GET" && hit && hit.until > now) return actor.companyIds?.includes(hit.companyId) === true;
  const [row] = await db
    .select({ companyId: chatConversations.companyId })
    .from(chatConversations)
    .where(and(eq(chatConversations.issueId, issueId), directSessionOf(actor.userId)))
    .limit(1);
  known.delete(key);
  if (!row) return false;
  for (const [old, entry] of known) if (entry.until <= now || known.size >= 2000) known.delete(old);
  known.set(key, { companyId: row.companyId, until: now + OWNED_MS });
  return actor.companyIds?.includes(row.companyId) === true;
}

type Check = (db: Db, req: Request, match: RegExpMatchArray) => boolean | Promise<boolean>;
const ID = "([0-9a-fA-F-]{36})";
const ownSession: Check = (db, req, match) => ownsDirectSession(db, req, match[1]!);

const ownRun: Check = async (db, req, match) => {
  const [run] = await db
    .select({ issueId: heartbeatRuns.issueId, context: heartbeatRuns.contextSnapshot })
    .from(heartbeatRuns).where(eq(heartbeatRuns.id, match[1]!)).limit(1);
  const issueId = run?.issueId ?? run?.context?.issueId;
  return typeof issueId === "string" && ownsDirectSession(db, req, issueId);
};

const ownAttachment: Check = async (db, req, match) => {
  const [file] = await db.select({ issueId: issueAttachments.issueId }).from(issueAttachments)
    .where(eq(issueAttachments.id, match[1]!)).limit(1);
  return Boolean(file?.issueId) && ownsDirectSession(db, req, file!.issueId!);
};

/** Only text, a repeat guard and "stop what you are doing" pass: no author, status or attribution fields. */
const ownMessage: Check = async (db, req, match) => {
  const { body, clientRequestId, interrupt } = (req.body ?? {}) as Record<string, unknown>;
  req.body = {
    body,
    ...(clientRequestId === undefined ? {} : { clientRequestId }),
    ...(interrupt === true ? { interrupt: true } : {}),
  };
  return ownSession(db, req, match);
};

/** Questions and plain confirmations. A card that runs or grants something is decided where the agent has no hands. */
const answerable = (kinds: string[]): Check => async (db, req, match) => {
  const [card] = await db
    .select({ kind: issueThreadInteractions.kind, payload: issueThreadInteractions.payload })
    .from(issueThreadInteractions)
    .where(and(eq(issueThreadInteractions.id, match[2]!), eq(issueThreadInteractions.issueId, match[1]!)))
    .limit(1);
  if (!card || !kinds.includes(card.kind) || !isPlainCard(card.kind, card.payload)) return false;
  const [action] = await db.select({ id: toolActionRequests.id }).from(toolActionRequests)
    .where(eq(toolActionRequests.interactionId, match[2]!)).limit(1);
  return !action && ownSession(db, req, match);
};

/** A confirmation that carries only text: none of the payload fields that make accepting it do something else. */
export function isPlainCard(kind: string, payload: unknown): boolean {
  if (kind === "ask_user_questions") return true;
  if (kind !== "request_confirmation" || !payload || typeof payload !== "object") return false;
  const plain = new Set(["version", "prompt", "acceptLabel", "rejectLabel", "rejectRequiresReason", "rejectReasonLabel",
    "allowDeclineReason", "declineReasonPlaceholder", "detailsMarkdown", "supersedeOnUserComment"]);
  return Object.entries(payload).every(([key, value]) => plain.has(key) || value === null || value === undefined);
}

const ROUTES: Array<[method: string, path: RegExp, check?: Check]> = [
  ["GET", /^\/api\/cli-auth\/me$/],
  ["POST", /^\/api\/cli-auth\/revoke-current$/],
  ["GET", new RegExp(`^/api/companies/${ID}/terminal-sessions$`)],
  ["POST", new RegExp(`^/api/companies/${ID}/terminal-sessions$`)],
  ["GET", new RegExp(`^/api/companies/${ID}/terminal-sessions/starts/${ID}$`)],
  ["GET", new RegExp(`^/api/terminal-sessions/${ID}/feed$`), ownSession],
  ["POST", new RegExp(`^/api/terminal-sessions/${ID}/close$`), ownSession],
  ["POST", new RegExp(`^/api/issues/${ID}/comments$`), ownMessage],
  ["POST", new RegExp(`^/api/issues/${ID}/interactions/${ID}/respond$`), answerable(["ask_user_questions"])],
  ["POST", new RegExp(`^/api/issues/${ID}/interactions/${ID}/(?:accept|reject)$`), answerable(["request_confirmation"])],
  ["GET", new RegExp(`^/api/heartbeat-runs/${ID}/log$`), ownRun],
  ["POST", new RegExp(`^/api/heartbeat-runs/${ID}/cancel$`), ownRun],
  ["GET", new RegExp(`^/api/attachments/${ID}/content$`), ownAttachment],
];

export function terminalKeyGuard(db: Db): RequestHandler {
  return (req, _res, next) => {
    if (!isTerminalKey(req.actor)) return next();
    void (async () => {
      for (const [method, path, check] of ROUTES) {
        const match = req.method === method ? req.path.match(path) : null;
        if (!match || (check && !(await check(db, req, match)))) continue;
        // The route sees an ordinary member without instance rights; the scope has done its work here.
        req.actor = { ...req.actor, keyScopes: null, isInstanceAdmin: false, ignoreInstanceAdmin: true };
        return next();
      }
      next(forbidden("This key opens only your own terminal sessions", { code: "terminal_key_scope" }));
    })().catch(next);
  };
}
