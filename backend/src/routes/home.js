import express from "express";
import { verifySession } from "../crypto.js";
import { FamilyError } from "../doorcheck/family.js";
import { OWNER_ID, parentName } from "../doorcheck/household.js";
import { DECISION_LABELS } from "../doorcheck/messages.js";
import { currentWindows, nextExpected } from "../doorcheck/schedule.js";
import { TEST_RING_MS, isWaitingForTest, ownersTurn, testResult } from "../doorcheck/testRing.js";
import { formatClockTime, localParts, zonedTimeToEpoch } from "../doorcheck/time.js";
import { memberSetupPath } from "../doorcheck/visitLinks.js";
import { isOver } from "../doorcheck/visits.js";
import { SESSION_COOKIE } from "../session.js";
import { getHousehold, listPushSubscriptions, visitsBetween } from "../visitStore.js";
import { createLogger } from "../logger.js";
import { changeOwn, handleWith } from "./changes.js";

const log = createLogger("api/home");
const handle = handleWith(log);

/**
 * The Home page, for the signed-in account owner. Each returns { home }, which
 * is null until the household is set up:
 *   GET /api/home            - today's visits, who's expected next, and which setup steps are done
 *   PUT /api/home/test-ring  - { on } waits for a test ring, or stops waiting
 */
export function homeRouter() {
  const router = express.Router();

  router.use("/api/home", (req, res, next) => {
    req.userId = verifySession(req.cookies?.[SESSION_COOKIE]);
    if (!req.userId) return res.status(401).json({ error: "not authenticated" });
    return next();
  });

  router.get("/api/home", handle(async (req, res) => {
    const household = await getHousehold(req.userId);
    res.json({ home: household && !household.test ? await view(household) : null });
  }));

  router.put("/api/home/test-ring", express.json(), handle(async (req, res) => {
    const { on } = req.body ?? {};
    if (typeof on !== "boolean") throw new FamilyError("invalid");
    const household = await changeOwn(req, (h) => {
      const now = Date.now();
      return { ...h, testRing: on ? { from: now, until: now + TEST_RING_MS } : null };
    });
    log.info(on ? "waiting for a test ring" : "test ring canceled");
    res.json({ home: await view(household) });
  }));

  return router;
}

async function view(household) {
  const { id, timeZone, members, testRing, testedAt, snoozeUntil } = household;
  const now = Date.now();
  const midnight = zonedTimeToEpoch(localParts(now, timeZone).date, 0, timeZone);
  const [visits, phones, tested] = await Promise.all([
    // Not the pretend Echo's visits from before the real setup (staging only).
    visitsBetween(id, Math.max(midnight, household.createdAt ?? 0), now + 1),
    listPushSubscriptions(id, OWNER_ID),
    testedAt == null ? [] : visitsBetween(id, testedAt, testedAt + 1), // it may have been yesterday
  ]);
  const owner = members.find((m) => m.id === OWNER_ID);
  const next = nextExpected(household, now);
  const test = tested.find((v) => v.isTest);
  const result = test ? testResult(test, members, now) : null;
  return {
    parent: parentName(household),
    timeZone,
    doorbells: (household.doorbells ?? []).map((d) => ({ id: d.id, name: d.name })),
    pausedUntil: snoozeUntil > now ? snoozeUntil : null,
    notifyLink: owner && memberSetupPath(id, OWNER_ID),
    reachable: phones.length > 0 || Boolean(owner?.email && owner.emailAlerts !== false),
    today: visits.map((v) => ({
      time: formatClockTime(v.firstRingAt, timeZone),
      rings: v.rings,
      isTest: Boolean(v.isTest),
      outcome: outcome(v, household, now),
    })),
    next,
    steps: {
      notifications: phones.length > 0,
      family: members.length > 1,
      visitors: currentWindows(household, now).length > 0,
      test: testedAt != null && !["unreachable", "failed"].includes(result?.state),
    },
    testRing: {
      waitingUntil: isWaitingForTest(household, now) ? testRing.until : null,
      arrivedAt: testedAt ?? null,
      result,
      ownersTurn: ownersTurn(household),
    },
  };
}

/** How a visit went, in a few words. */
function outcome(visit, { members }, now) {
  const { decision } = visit;
  if (decision) {
    const name = members.find((m) => m.id === decision.memberId)?.name ?? "Someone";
    return `${name} answered: ${DECISION_LABELS[decision.value]}`;
  }
  if (visit.arrivedLate) return "We heard about this ring too late to alert anyone";
  if (visit.status === "expected") return `Expected: ${visit.windowLabel}`;
  if (visit.status === "snoozed") return "Alerts were paused";
  return isOver(visit, now) ? "Nobody answered" : "Waiting for an answer";
}
