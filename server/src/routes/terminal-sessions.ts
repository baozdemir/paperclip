import { Router, type Request } from "express";
import { z } from "zod";
import type { Db } from "@paperclipai/db";
import { forbidden, notFound } from "../errors.js";
import { ownsDirectSession } from "../middleware/terminal-key.js";
import { validate } from "../middleware/validate.js";
import { terminalSessionService } from "../services/terminal-sessions.js";
import { assertBoard, assertCompanyAccess } from "./authz.js";

const startSchema = z.object({
  agent: z.string().trim().min(1).max(120),
  text: z.string().trim().min(1).max(40_000),
  starter: z.string().trim().min(1).max(300).optional(),
  clientRequestId: z.string().uuid(),
});
const listSchema = z.object({ limit: z.coerce.number().int().min(1).max(200).default(50) });
const feedSchema = z.object({ after: z.coerce.date().optional() });

/** Chat sessions from a terminal app (see middleware/terminal-key.ts for the key it uses). */
export function terminalSessionRoutes(db: Db, options: Parameters<typeof terminalSessionService>[1]) {
  const router = Router();
  const sessions = terminalSessionService(db, options);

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
    if (!(await ownsDirectSession(db, req.actor, issueId))) throw notFound("Session not found");
    res.set("Cache-Control", "no-store");
    res.json(await sessions.feed(issueId, feedSchema.parse(req.query).after ?? null));
  });

  return router;
}
