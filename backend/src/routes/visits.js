import express from "express";
import { DECISIONS, isOver } from "../doorcheck/visits.js";
import { DECISION_LABELS } from "../doorcheck/messages.js";
import { formatClockTime } from "../doorcheck/time.js";
import { readVisitToken, visitLinkKey } from "../doorcheck/visitLinks.js";
import { photoLink } from "../photoStore.js";
import { photoStatus } from "../snapshot.js";
import { answerVisit } from "../visitFlow.js";
import { getHousehold, getVisit } from "../visitStore.js";
import { createLogger } from "../logger.js";

const log = createLogger("api/visit");

/**
 * The visit page's API. It works without signing in: the signed token from the
 * alert link names one visit and one family member.
 *
 *   GET  /api/visit         - what the page shows
 *   POST /api/visit/answer  - { value: "OK_TO_OPEN" | "DONT_OPEN" }
 *
 * The token comes in a header, and in the link it sits after the #, so it
 * never appears in a URL that servers log.
 */
export function visitsRouter() {
  const router = express.Router();
  const readToken = (req) => readVisitToken(req.get("X-Visit-Token"), visitLinkKey());

  router.get("/api/visit", async (req, res) => {
    const token = readToken(req);
    if (!token) return res.status(401).json({ error: "link_expired" });
    try {
      const [household, visit] = await Promise.all([
        getHousehold(token.visitId.split("/")[0]),
        getVisit(token.visitId),
      ]);
      if (!visit || !household?.members.some((m) => m.id === token.memberId)) {
        return res.status(404).json({ error: "not_found" });
      }
      return res.json(await view(visit, household, token.memberId));
    } catch (err) {
      log.error("could not load visit", { error: err.message });
      return res.status(500).json({ error: "load_failed" });
    }
  });

  router.post("/api/visit/answer", express.json(), async (req, res) => {
    const token = readToken(req);
    if (!token) return res.status(401).json({ error: "link_expired" });
    const value = req.body?.value;
    if (!DECISIONS.includes(value)) return res.status(400).json({ error: "invalid_answer" });
    try {
      const result = await answerVisit({ ...token, value });
      if (!result) return res.status(404).json({ error: "not_found" });
      return res.json({
        ...(await view(result.visit, result.household, token.memberId)),
        accepted: result.accepted,
      });
    } catch (err) {
      log.error("could not record answer", { error: err.message });
      return res.status(500).json({ error: "answer_failed" });
    }
  });

  return router;
}

async function view(visit, household, memberId) {
  const { decision, photo } = visit;
  const status = photoStatus(visit, Date.now());
  return {
    parent: household.parent.name,
    parentHears: household.hasEcho,
    time: formatClockTime(visit.firstRingAt, household.timeZone),
    rings: visit.rings,
    late: visit.late,
    windowLabel: visit.windowLabel,
    photo: status === "ready" ? { status, url: await photoLink(photo.key) } : { status },
    closed: isOver(visit, Date.now()),
    answer: decision && {
      value: decision.value,
      label: DECISION_LABELS[decision.value],
      by: household.members.find((m) => m.id === decision.memberId)?.name ?? "Someone",
      byYou: decision.memberId === memberId,
    },
  };
}
