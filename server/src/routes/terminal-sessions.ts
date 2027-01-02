import { Router, type Request } from "express";
import { z } from "zod";
import type { Db } from "@paperclipai/db";
import { forbidden, notFound } from "../errors.js";
import { ownsDirectSession } from "../middleware/terminal-key.js";
import { validate } from "../middleware/validate.js";
import { terminalSessionService } from "../services/terminal-sessions.js";
import { terminalTalkService } from "../services/terminal-talk.js";
import { assertBoard, assertCompanyAccess } from "./authz.js";

const startSchema = z.object({
  agent: z.string().trim().min(1).max(120),
  text: z.string().trim().min(1).max(40_000),
  starter: z.string().trim().min(1).max(300).optional(),
  clientRequestId: z.string().uuid(),
});
const listSchema = z.object({ limit: z.coerce.number().int().min(1).max(200).default(50) });
const nextSchema = z.object({ waitMs: z.number().int().min(0).max(25_000).default(0) });
const answerSchema = z.object({ text: z.string().trim().min(1).max(40_000) });
const feedSchema = z.object({ after: z.coerce.date().optional() });

/** Chat sessions from a terminal app (see middleware/terminal-key.ts for the key it uses). */
export function terminalSessionRoutes(db: Db, options: Parameters<typeof terminalSessionService>[1]) {
  const router = Router();
  const sessions = terminalSessionService(db, options);
  const talk = terminalTalkService(db);

  /** The agent's own run, by its run token; the service checks that it is at work on this talk. */
  function run(req: Request) {
    const { actor } = req;
    // The signed token of the run itself: an agent's API key can name any run in a header.
    if (actor.type !== "agent" || actor.source !== "agent_jwt" || (actor.keyScope && actor.keyScope.kind !== "standard") || !actor.agentId || !actor.companyId || !actor.runId) throw forbidden("Only the run that holds the talk");
    return { companyId: actor.companyId, agentId: actor.agentId, runId: actor.runId };
  }

  function person(req: Request) {
    assertBoard(req);
    const companyId = req.params.companyId as string;
    assertCompanyAccess(req, companyId);
    if (!req.actor.userId) throw forbidden("A signed-in person is required");
    return { companyId, userId: req.actor.userId };
  }

  router.get("/companies/:companyId/terminal-sessions", async (req, res) => {
    res.json(await sessions.list(person(req), listSchema.parse(req.query).limit));
  });

  router.post("/companies/:companyId/terminal-sessions", validate(startSchema), async (req, res) => {
    res.status(202).json(await sessions.start(person(req), req.body));
  });

  router.get("/companies/:companyId/terminal-sessions/starts/:clientRequestId", async (req, res) => {
    res.json(await sessions.startStatus(person(req), req.params.clientRequestId as string));
  });

  router.get("/terminal-sessions/:issueId/feed", async (req, res) => {
    assertBoard(req);
    const issueId = req.params.issueId as string;
    if (!(await ownsDirectSession(db, req, issueId))) throw notFound("Session not found");
    res.set("Cache-Control", "no-store");
    res.json(await sessions.feed(issueId, feedSchema.parse(req.query).after ?? null));
  });

  router.post("/terminal-sessions/:issueId/next", validate(nextSchema), async (req, res) => {
    const gone = new AbortController();
    res.on("close", () => gone.abort());
    res.json(await talk.next(run(req), req.params.issueId as string, req.body.waitMs, gone.signal));
  });

  router.post("/terminal-sessions/:issueId/close", async (req, res) => {
    assertBoard(req);
    if (!(await ownsDirectSession(db, req, req.params.issueId as string))) throw notFound("Session not found");
    talk.close(req.params.issueId as string);
    res.status(204).end();
  });

  router.post("/terminal-sessions/:issueId/answers", validate(answerSchema), async (req, res) => {
    res.status(201).json(await talk.answer(run(req), req.params.issueId as string, req.body.text));
  });

  return router;
}
