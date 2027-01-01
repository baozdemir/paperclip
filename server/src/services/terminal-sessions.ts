import { createHash } from "node:crypto";
import { and, asc, desc, eq, gte, inArray, isNull, ne, sql } from "drizzle-orm";
import {
  agents,
  assets,
  chatActions,
  chatConversations,
  chatEndpoints,
  companyMemberships,
  heartbeatRuns,
  issueAttachments,
  issueComments,
  issues,
  issueThreadInteractions,
  toolActionRequests,
  type Db,
} from "@paperclipai/db";
import { conflict, forbidden, notFound, unprocessable } from "../errors.js";
import { isPlainCard } from "../middleware/terminal-key.js";
import { notifyChatActionWork } from "./chat-work-notifications.js";
import { slackBoardAuthor } from "./slack-board-authority.js";
import { nextCursor, object, objects, slackClient } from "./connectors/slack-client.js";

/** `slash_task_start` rows a terminal app queues; the same durable path a bot's own slash command takes. */
export const TERMINAL_SESSION_COMMAND = "terminal_session";
const FEED_COMMENTS = 200;

type Person = { companyId: string; userId: string };
type Options = { botToken: (endpointId: string) => Promise<string>; fetch?: typeof globalThis.fetch };

/** Sessions a person holds with an agent from a terminal app. Each is a task whose thread lives in the person's direct
 * messages with that agent's Slack bot, so it goes on from either side. */
export function terminalSessionService(db: Db, options: Options) {
  const startKey = (person: Person, clientRequestId: string) => `${TERMINAL_SESSION_COMMAND}:${person.userId}:${clientRequestId}`;

  async function availableAgents(companyId: string) {
    return db
      .select({ id: agents.id, name: agents.name, endpoint: chatEndpoints })
      .from(chatEndpoints)
      .innerJoin(agents, and(eq(agents.id, chatEndpoints.assignedAgentId), eq(agents.companyId, chatEndpoints.companyId)))
      .where(and(
        eq(chatEndpoints.companyId, companyId),
        eq(chatEndpoints.provider, "slack"),
        eq(chatEndpoints.status, "active"),
        eq(chatEndpoints.allowDirectMessages, true),
      ))
      .orderBy(asc(agents.name));
  }

  /** The direct message channel of the bot and this person. Needs no `im:write`: an existing one is listed, and the
   * first message to a user ID opens a missing one. */
  async function directChannel(endpoint: typeof chatEndpoints.$inferSelect, slackUserId: string): Promise<string> {
    const api = slackClient(await options.botToken(endpoint.id), options.fetch ?? fetch);
    let cursor = "";
    do {
      const page = await api("conversations.list", { types: "im", limit: 200, ...(cursor ? { cursor } : {}) });
      const found = objects(page.channels).find((channel) => channel.user === slackUserId && channel.is_user_deleted !== true);
      if (typeof found?.id === "string") return found.id;
      cursor = nextCursor(page);
    } while (cursor);
    const opened = object(await api("chat.postMessage", { channel: slackUserId, text: "Your terminal sessions with me open here." }));
    if (typeof opened.channel !== "string" || !/^D[A-Z0-9]+$/.test(opened.channel)) {
      throw unprocessable("Slack did not open a direct message with you");
    }
    return opened.channel;
  }

  async function start(person: Person, input: { agent: string; text: string; starter?: string; clientRequestId: string }) {
    const [member] = await db.select({ role: companyMemberships.membershipRole }).from(companyMemberships).where(and(
      eq(companyMemberships.companyId, person.companyId),
      eq(companyMemberships.principalType, "user"),
      eq(companyMemberships.principalId, person.userId),
      eq(companyMemberships.status, "active"),
      ne(companyMemberships.membershipRole, "viewer"),
    ));
    if (!member) throw forbidden("Only an active member can start a session");
    const providerActionId = startKey(person, input.clientRequestId);
    const requestHash = createHash("sha256").update(JSON.stringify([input.agent, input.text, input.starter ?? null])).digest("hex");
    const existing = await findStart(person, input.clientRequestId);
    if (existing) {
      if (existing.payload.requestHash !== requestHash) throw conflict("This request id already started another session");
      return { clientRequestId: input.clientRequestId };
    }
    const agent = (await availableAgents(person.companyId)).find((row) => row.id === input.agent || row.name === input.agent);
    if (!agent) throw notFound("No agent of this name takes direct messages");
    const principal = await slackBoardAuthor(db, agent.endpoint, person.userId);
    if (!principal) throw forbidden(`Link your Slack account first: write to ${agent.name} once in Slack`, { code: "slack_not_linked" });
    const channelId = await directChannel(agent.endpoint, principal.externalId);
    await db.transaction(async (tx) => {
      await notifyChatActionWork(tx, "slash_task_start");
      await tx.insert(chatActions).values({
        companyId: person.companyId,
        endpointId: agent.endpoint.id,
        principalId: principal.id,
        kind: "slash_task_start",
        providerActionId,
        status: "queued",
        payload: {
          version: 1,
          channelId,
          command: TERMINAL_SESSION_COMMAND,
          syntheticMessageId: createHash("sha256").update(providerActionId).digest("hex"),
          taskText: input.text,
          ...(input.starter ? { starterText: input.starter } : {}),
          requestHash,
        },
      }).onConflictDoNothing();
    });
    return { clientRequestId: input.clientRequestId };
  }

  async function findStart(person: Person, clientRequestId: string) {
    const [row] = await db.select().from(chatActions).where(and(
      eq(chatActions.companyId, person.companyId),
      eq(chatActions.kind, "slash_task_start"),
      eq(chatActions.providerActionId, startKey(person, clientRequestId)),
    ));
    return row ?? null;
  }

  async function startStatus(person: Person, clientRequestId: string) {
    const row = await findStart(person, clientRequestId);
    if (!row) throw notFound("Session start not found");
    const threadId = typeof row.result?.threadId === "string" ? row.result.threadId : null;
    const [session] = threadId
      ? await db.select({ issueId: issues.id, identifier: issues.identifier }).from(chatConversations)
          .innerJoin(issues, eq(issues.id, chatConversations.issueId))
          .where(and(eq(chatConversations.endpointId, row.endpointId), eq(chatConversations.externalThreadId, threadId),
            eq(chatConversations.isDirectMessage, true), eq(issues.createdByUserId, person.userId)))
          .orderBy(desc(chatConversations.sessionGeneration)).limit(1)
      : [];
    if (session) return { status: "started" as const, ...session };
    const failed = ["cancelled", "failed", "delivery_unknown"].includes(row.status);
    return { status: failed ? ("failed" as const) : ("starting" as const), reason: failed ? String(row.result?.code ?? row.status) : null };
  }

  async function list(person: Person, limit: number) {
    const sessions = await db
      .selectDistinctOn([issues.id], {
        issueId: issues.id,
        identifier: issues.identifier,
        title: issues.title,
        status: issues.status,
        agent: agents.name,
        updatedAt: sql<string>`greatest(${issues.updatedAt}, coalesce(${chatConversations.lastActivityAt}, ${issues.updatedAt}))`,
      })
      .from(chatConversations)
      .innerJoin(issues, and(eq(issues.id, chatConversations.issueId), eq(issues.companyId, chatConversations.companyId)))
      .innerJoin(agents, eq(agents.id, issues.assigneeAgentId))
      .where(and(
        eq(chatConversations.companyId, person.companyId),
        eq(chatConversations.isDirectMessage, true),
        eq(issues.createdByUserId, person.userId),
      ))
      .orderBy(issues.id, desc(chatConversations.sessionGeneration));
    return {
      agents: (await availableAgents(person.companyId)).map(({ id, name }) => ({ id, name })),
      sessions: sessions
        .map((row) => ({ ...row, updatedAt: new Date(row.updatedAt).toISOString() }))
        .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
        .slice(0, limit),
    };
  }

  /** Everything a terminal shows of one session except the agent's live steps (the run log). The caller checked that the
   * session is the person's own. `after` is the time of the last message it has; that one comes again. */
  async function feed(issueId: string, after: Date | null) {
    const [session] = await db
      .select({ issueId: issues.id, companyId: issues.companyId, identifier: issues.identifier, title: issues.title, status: issues.status,
        agent: agents.name, slackUrl: chatConversations.providerUrl })
      .from(issues)
      .innerJoin(chatConversations, eq(chatConversations.issueId, issues.id))
      .leftJoin(agents, eq(agents.id, issues.assigneeAgentId))
      .where(eq(issues.id, issueId)).orderBy(desc(chatConversations.sessionGeneration)).limit(1);
    if (!session) throw notFound("Session not found");
    const [messages, runs, cards] = await Promise.all([
      db.select({ id: issueComments.id, body: issueComments.body, authorType: issueComments.authorType, authorAgentId: issueComments.authorAgentId,
        authorUserId: issueComments.authorUserId, runId: issueComments.createdByRunId, createdAt: issueComments.createdAt })
        .from(issueComments)
        .where(and(eq(issueComments.issueId, issueId), isNull(issueComments.deletedAt), ...(after ? [gte(issueComments.createdAt, after)] : [])))
        .orderBy(desc(issueComments.createdAt), desc(issueComments.id)).limit(FEED_COMMENTS),
      db.select({ id: heartbeatRuns.id, status: heartbeatRuns.status, error: heartbeatRuns.error, createdAt: heartbeatRuns.createdAt,
        startedAt: heartbeatRuns.startedAt, finishedAt: heartbeatRuns.finishedAt })
        .from(heartbeatRuns)
        .where(and(eq(heartbeatRuns.companyId, session.companyId), eq(heartbeatRuns.issueId, issueId)))
        .orderBy(desc(heartbeatRuns.createdAt)).limit(5),
      db.select({ id: issueThreadInteractions.id, kind: issueThreadInteractions.kind, title: issueThreadInteractions.title,
        payload: issueThreadInteractions.payload, createdAt: issueThreadInteractions.createdAt })
        .from(issueThreadInteractions)
        .where(and(eq(issueThreadInteractions.issueId, issueId), eq(issueThreadInteractions.status, "pending")))
        .orderBy(asc(issueThreadInteractions.createdAt)),
    ]);
    const files = messages.length ? await db
      .select({ id: issueAttachments.id, commentId: issueAttachments.issueCommentId, name: assets.originalFilename, bytes: assets.byteSize })
      .from(issueAttachments).innerJoin(assets, eq(assets.id, issueAttachments.assetId))
      .where(and(eq(issueAttachments.issueId, issueId), inArray(issueAttachments.issueCommentId, messages.map((message) => message.id)))) : [];
    const actions = new Set(cards.length ? (await db.select({ id: toolActionRequests.interactionId }).from(toolActionRequests)
      .where(inArray(toolActionRequests.interactionId, cards.map((card) => card.id)))).map((row) => row.id) : []);
    const { companyId: _companyId, ...shown } = session;
    return {
      session: shown,
      messages: messages.reverse().map((message) => ({
        id: message.id,
        from: message.authorAgentId ? "agent" : message.authorUserId && message.authorType !== "system" ? "person" : "system",
        body: message.body,
        runId: message.runId,
        createdAt: message.createdAt,
        files: files.filter((file) => file.commentId === message.id).map(({ id, name, bytes }) => ({ id, name, bytes })),
      })),
      runs: runs.map(({ error, ...run }) => ({ ...run, error: error ? error.slice(0, 500) : null })),
      // What a tool call would do is decided in Slack or the panel; the terminal only says that it waits.
      cards: cards.map((card) => isPlainCard(card.kind, card.payload) && !actions.has(card.id)
        ? { id: card.id, kind: card.kind, title: card.title, payload: card.payload, answerable: true, createdAt: card.createdAt }
        : { id: card.id, kind: card.kind, title: card.title, payload: null, answerable: false, createdAt: card.createdAt }),
    };
  }

  return { start, startStatus, list, feed };
}
