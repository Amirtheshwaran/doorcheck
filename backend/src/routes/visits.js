import express from "express";
import { DECISIONS, isOver } from "../doorcheck/visits.js";
import { lastCall, visitHistory } from "../doorcheck/history.js";
import { isAlone } from "../doorcheck/family.js";
import { OWNER_ID, isPhone, parentName } from "../doorcheck/household.js";
import { DECISION_LABELS } from "../doorcheck/messages.js";
import { formatClockTime } from "../doorcheck/time.js";
import { readVisitToken, visitLinkKey } from "../doorcheck/visitLinks.js";
import { photoLink } from "../photoStore.js";
import {
  closeWhepSession,
  startWhepSession,
  whepSessionId,
  whepSessionUrl,
  withRingToken,
} from "../ringClient.js";
import { photoStatus } from "../snapshot.js";
import { answerVisit } from "../visitFlow.js";
import { getHousehold, getVisit, updateVisit } from "../visitStore.js";
import { createLogger } from "../logger.js";
import { sendRingError } from "./ringErrors.js";

const log = createLogger("api/visit");

const CALL_AGAIN_MS = 60 * 1000; // a second tap within a minute is the same call
const STOP_GRACE_MS = 2 * 60 * 1000; // longer than any live session

/**
 * The visit page's API. It works without signing in: the signed token from the
 * alert link names one visit and one family member.
 *
 *   GET  /api/visit         - what the page shows
 *   POST /api/visit/answer  - { value: "OK_TO_OPEN" | "DONT_OPEN" }
 *   POST /api/visit/call    - they tapped the button to call the parent
 *   POST /api/visit/stream   - live video: SDP offer in, SDP answer out
 *   DELETE /api/visit/stream - { session } stops it
 *
 * The token comes in a header, and in the link it sits after the #, so it
 * never appears in a URL that servers log.
 *
 * Live video works only while the visit is open. An alert link is for seeing
 * who's at the door, not for watching the house afterwards.
 */
export function visitsRouter({ clientId, clientSecret }) {
  const router = express.Router();
  const readToken = (req, now) => readVisitToken(req.get("X-Visit-Token"), visitLinkKey(), now);

  /** The token's visit and household, or null if the visit or the member is gone. */
  async function load(token) {
    const [household, visit] = await Promise.all([
      getHousehold(token.visitId.split("/")[0]),
      getVisit(token.visitId),
    ]);
    return visit && household?.members.some((m) => m.id === token.memberId) ? { household, visit } : null;
  }

  const ring = (visit, call) => withRingToken(visit.householdId, clientId, clientSecret, call);

  router.get("/api/visit", async (req, res) => {
    const token = readToken(req);
    if (!token) return res.status(401).json({ error: "link_expired" });
    try {
      const found = await load(token);
      if (!found) return res.status(404).json({ error: "not_found" });
      return res.json(await view(found.visit, found.household, token.memberId));
    } catch (err) {
      log.error("could not load visit", { error: err.message });
      return res.status(500).json({ error: "load_failed" });
    }
  });

  router.post("/api/visit/answer", async (req, res) => {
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

  // So the others know someone is already calling, and don't all call at once.
  router.post("/api/visit/call", async (req, res) => {
    const token = readToken(req);
    if (!token) return res.status(401).json({ error: "link_expired" });
    try {
      const found = await load(token);
      if (!found) return res.status(404).json({ error: "not_found" });
      if (!isPhone(found.household.parent.phone)) return res.status(409).json({ error: "no_phone" });
      await noteCall(token.visitId, token.memberId);
      return res.json({ status: "noted" });
    } catch (err) {
      log.error("could not note a call", { error: err.name });
      return res.status(500).json({ error: "not_noted" });
    }
  });

  router.post("/api/visit/stream", async (req, res) => {
    const token = readToken(req);
    if (!token) return res.status(401).json({ error: "link_expired" });
    // Family members get video only (D-027). The page never asks for sound, so an
    // offer that does wasn't made by the page.
    const offer = typeof req.body === "string" ? req.body : "";
    if (!offer.startsWith("v=0") || /^\s*m\s*=\s*audio/im.test(offer)) {
      return res.status(400).json({ error: "invalid_offer" });
    }
    try {
      const found = await load(token);
      if (!found) return res.status(404).json({ error: "not_found" });
      const { visit } = found;
      if (isOver(visit, Date.now())) return res.status(409).json({ error: "visit_ended" });
      const { answerSdp, sessionUrl } = await ring(visit, (auth) => startWhepSession(auth, visit.deviceId, offer));
      if (sessionUrl) res.set("X-Stream-Session", whepSessionId(sessionUrl));
      log.info("live view started");
      await noteWatching(visit.id, token.memberId);
      return res.status(201).type("application/sdp").send(answerSdp);
    } catch (err) {
      return sendRingError(res, err, "stream_failed", log);
    }
  });

  router.delete("/api/visit/stream", async (req, res) => {
    // A link can expire while someone is watching. It can still stop the video.
    const token = readToken(req, Date.now() - STOP_GRACE_MS);
    if (!token) return res.status(401).json({ error: "link_expired" });
    try {
      const found = await load(token);
      if (!found) return res.status(404).json({ error: "not_found" });
      const sessionUrl = whepSessionUrl(found.visit.deviceId, req.body?.session);
      if (!sessionUrl) return res.status(400).json({ error: "invalid_session" });
      const ringStatus = await ring(found.visit, (auth) => closeWhepSession(auth, sessionUrl));
      log.info("live view stopped", { ringStatus });
      return res.json({ status: "closed" });
    } catch (err) {
      return sendRingError(res, err, "stream_close_failed", log);
    }
  });

  return router;
}

/** Leaves the visit alone once it's over, and when it's the same call again. */
function noteCall(visitId, memberId) {
  const now = Date.now();
  const same = ({ key, by, at }) => key === "CALLED" && by === memberId && now - at < CALL_AGAIN_MS;
  return updateVisit(visitId, (v) =>
    isOver(v, now) || v.timeline.some(same)
      ? v
      : { ...v, timeline: [...v.timeline, { at: now, to: null, key: "CALLED", by: memberId }] }
  );
}

/** Everyone in the family can see who watched. Once per person is enough. */
async function noteWatching(visitId, memberId) {
  const isTheirs = ({ key, by }) => key === "WATCHED" && by === memberId;
  try {
    await updateVisit(visitId, (v) =>
      v.timeline.some(isTheirs)
        ? v
        : { ...v, timeline: [...v.timeline, { at: Date.now(), to: null, key: "WATCHED", by: memberId }] }
    );
  } catch (err) {
    log.error("could not note who watched", { error: err.name }); // the video matters more
  }
}

async function view(visit, household, memberId) {
  const { decision, photo } = visit;
  const status = photoStatus(visit, Date.now());
  const call = lastCall(visit, household, memberId);
  return {
    parent: parentName(household),
    parentHears: household.hasEcho,
    phone: isPhone(household.parent.phone) ? household.parent.phone : null,
    time: formatClockTime(visit.firstRingAt, household.timeZone),
    rings: visit.rings,
    late: visit.late,
    testBy: visit.isTest ? (household.members.find((m) => m.id === OWNER_ID)?.name ?? "your family") : null,
    windowLabel: visit.windowLabel,
    photo: status === "ready" ? { status, url: await photoLink(photo.key) } : { status },
    closed: isOver(visit, Date.now()),
    answer: decision && {
      value: decision.value,
      label: DECISION_LABELS[decision.value],
      by: household.members.find((m) => m.id === decision.memberId)?.name ?? "Someone",
      byYou: decision.memberId === memberId,
    },
    calling: call && { by: call.name, time: formatClockTime(call.at, household.timeZone) },
    suggestInvite: memberId === OWNER_ID && isAlone(household, Date.now()),
    history: visitHistory(visit, household).map(({ at, text }) => ({
      time: formatClockTime(at, household.timeZone),
      text,
    })),
  };
}
