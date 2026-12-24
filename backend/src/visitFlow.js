import crypto from "crypto";
import { SFNClient, StartExecutionCommand } from "@aws-sdk/client-sfn";
import { classifyRing } from "./doorcheck/schedule.js";
import { watchesDoorbell } from "./doorcheck/household.js";
import { alexaPhrases, familyMessage } from "./doorcheck/messages.js";
import { endsWait, isTestRing, mayJoin } from "./doorcheck/testRing.js";
import { VISIT_LINK_TTL_MS } from "./doorcheck/visitLinks.js";
import { countStep } from "./funnel.js";
import { checkPauseForRing } from "./plan.js";
import { claimPhoto, requestPhoto } from "./snapshot.js";
import { RETRY_AFTER_MS, deliver, hasUnsent, messageFields } from "./notifier.js";
import {
  addRing,
  alertSchedule,
  canMergeRing,
  closeVisit,
  dueActions,
  markAlerted,
  markNoAnswerSent,
  nextDueAt,
  recordDecision,
  startVisit,
} from "./doorcheck/visits.js";
import {
  createVisit,
  findVisitByTimer,
  getHousehold,
  recentVisits,
  updateHousehold,
  updateVisit,
  visitId,
} from "./visitStore.js";
import { createLogger } from "./logger.js";

const log = createLogger("visits");

/**
 * Runs visits: doorbell presses, timer steps, and family answers.
 *
 * Each message is added to the visit's timeline in the same write as the step
 * that caused it, so a retry never repeats it. notifier.js sends the family's
 * messages from there. The parent's wait for Alexa (DC-021).
 *
 *   timeline entry: { at, to: "parent" | memberId | null, key, ...see notifier.js }
 *                   WATCHED entries also have `by`, the member who watched live video,
 *                   and so do CALLED entries, for who tapped the button to call the parent
 *   keys: the ones in messages.js, plus MOTION (nobody is told)
 */

// Ring can retry a delivery for over an hour. After this long, "Someone's at
// the door" is probably wrong, so the press is recorded but not announced.
export const MAX_RING_AGE_MS = 2 * 60 * 1000;

const sfn = new SFNClient({ region: process.env.AWS_REGION || "us-east-2" });

const hash = (value) => crypto.createHash("sha256").update(value).digest("hex").slice(0, 32);

function note(visit, at, to, key) {
  return { ...visit, timeline: [...visit.timeline, { at, to, key }] };
}

/** Do everything the visit is due for. Returns the same object if that's nothing. */
export function runDue(visit, household, now) {
  const actions = dueActions(visit, household.members, household, now);
  // Only close if that's due: the other steps are long past being useful.
  if (actions.some((a) => a.type === "CLOSE")) return closeVisit(visit, now);

  let next = visit;
  for (const { type, memberId } of actions) {
    if (type === "ALERT_MEMBER") {
      next = note(markAlerted(next, memberId), now, memberId, visit.late ? "FAMILY_LATE" : "FAMILY_ALERT");
    } else if (type === "NO_ANSWER") {
      next = markNoAnswerSent(next, now);
      if (household.hasEcho) next = note(next, now, "parent", "NO_ANSWER");
      for (const member of household.members) next = note(next, now, member.id, "FAMILY_NO_ANSWER");
    }
  }
  return next;
}

/** What a ring means. A test has to raise an alert, even while a visitor is expected or alerts are paused. */
const classify = (ringAt, household, isTest) =>
  isTest ? { status: "unexpected", late: false, window: null } : classifyRing(ringAt, household);

function newVisit({ household, deviceId, eventHash, ringAt, receivedAt, isTest, now }) {
  let visit = {
    ...startVisit({
      id: visitId(household.id, ringAt, eventHash),
      householdId: household.id,
      deviceId,
      ringAt,
      classification: classify(ringAt, household, isTest),
    }),
    ...(isTest && { isTest, testFrom: household.testRing.from }),
    schedule: alertSchedule(household.members, household),
    timerId: crypto.randomUUID(),
    receivedAt,
    events: [eventHash],
    timeline: [],
  };
  if (now - ringAt > MAX_RING_AGE_MS) return closeVisit({ ...visit, arrivedLate: true }, now);

  if (visit.status === "expected") {
    for (const member of household.members.filter((m) => m.expectedAlerts)) {
      visit = note(visit, now, member.id, "FAMILY_EXPECTED");
    }
  }
  if (visit.status === "unexpected" && household.hasEcho) visit = note(visit, now, "parent", "VISITOR");
  return runDue(visit, household, now);
}

/** Read what the visit rules need from a queued Ring event. */
function readEvent(payload, now) {
  const { source, timestamp } = payload.data.attributes || {};
  const sentAt = Number.isFinite(timestamp) ? timestamp : Date.parse(payload.meta?.time);
  return {
    deviceId: source,
    eventHash: hash(payload.meta?.request_id || JSON.stringify(payload)),
    at: Number.isFinite(sentAt) ? Math.min(sentAt, now) : now,
  };
}

/**
 * A doorbell press: join the open visit or start a new one. Safe to repeat.
 * Without a plan (plan.js) it starts nothing, but a visit that's already open
 * goes on to its end. `receivedAt` is when Ring told us about it.
 */
export async function handlePress(householdId, payload, now = Date.now(), config = {}, receivedAt = now) {
  const household = await getHousehold(householdId);
  if (!household) {
    log.info("press ignored, household not set up");
    return;
  }
  const { deviceId, eventHash, at: ringAt } = readEvent(payload, now);
  if (!watchesDoorbell(household, deviceId)) {
    log.info("press ignored, not one of the household's doorbells");
    return;
  }
  const visits = await recentVisits(householdId);
  let visit = visits.find((v) => v.events.includes(eventHash));

  const isTest = isTestRing(household, ringAt, visits);
  const { status } = classify(ringAt, household, isTest);
  const joins = (v) => canMergeRing(v, ringAt, status) && mayJoin(v, isTest, ringAt, visits);
  const open = !visit && visits.find((v) => v.deviceId === deviceId && joins(v));
  if (open) {
    visit = await updateVisit(open.id, (v) =>
      !v.events.includes(eventHash) && joins(v)
        ? claimPhoto({ ...addRing(v, ringAt), events: [...v.events, eventHash] }, ringAt, now)
        : v
    );
    // It may have closed in the meantime. Then this press starts a new visit.
    if (!visit?.events.includes(eventHash)) visit = null;
  }
  if (visit) {
    await finishTest(visit, household); // in case a first try stopped before this
    return runVisit(visit, household, ringAt, now);
  }

  const plan = await checkPauseForRing(household, config);
  try {
    if (plan.paused) {
      log.info("press ignored, no plan");
      return;
    }
    visit = await createVisit(
      claimPhoto(newVisit({ household, deviceId, eventHash, ringAt, receivedAt, isTest, now }), ringAt, now)
    );
    if (!visit) return; // the household was deleted a moment ago
    if (isMeasured(visit, household)) log.info("visit started", { status: visit.status, arrivedLate: visit.arrivedLate });
    await finishTest(visit, household);
    await runVisit(visit, household, ringAt, now);
    if (!household.test) await countStep(householdId, isTest ? "testRing" : "visit");
  } finally {
    await plan.finish();
  }
}

/** Test rings and the made-up family on staging would skew the numbers (infra/scripts/speed.mjs). */
const isMeasured = (visit, household) => !visit.isTest && !household.test;

/** Stop waiting for a test ring once it's here. The alert matters more, so a problem here can't stop it. */
async function finishTest(visit, household) {
  if (!endsWait(visit, household)) return;
  try {
    await updateHousehold(household.id, (h) =>
      h && endsWait(visit, h) ? { ...h, testRing: null, testedAt: visit.firstRingAt } : h
    );
  } catch (err) {
    log.error("test ring not recorded", { error: err.name });
  }
}

/** Send what a press set off, get its photo, and keep the visit's timer running. */
async function runVisit(visit, household, ringAt, now) {
  const photoRequested = requestPhoto(visit, ringAt); // alongside the alerts
  try {
    visit = await deliver(visit, household, now);
  } catch (err) {
    log.error("alerts not sent yet", { error: err.name }); // the timer tries again
  }
  await photoRequested;
  if (!visit) return;

  // Every press makes sure the timer is running, in case an earlier one failed
  // before it could start it.
  if (visit.closedAt == null) await startTimer(visit, household, now);
  log.info("press handled", { status: visit.status, rings: visit.rings, arrivedLate: visit.arrivedLate });
}

/** Motion goes on the open visit's timeline. It never starts a visit. */
export async function handleMotion(householdId, payload, now = Date.now()) {
  const { deviceId, eventHash, at } = readEvent(payload, now);
  const open = (await recentVisits(householdId)).find(
    (v) => v.deviceId === deviceId && v.closedAt == null && at >= v.firstRingAt
  );
  if (!open) return;
  await updateVisit(open.id, (v) =>
    v.closedAt != null || v.events.includes(eventHash)
      ? v
      : note({ ...v, events: [...v.events, eventHash] }, at, null, "MOTION")
  );
}

// The next step, or sooner if a message still has to go out. Step Functions
// waits whole seconds, so round up to never wake early.
function wakeAt(visit, household, now) {
  const due = nextDueAt(visit, household.members, household);
  const next = hasUnsent(visit, now) ? Math.min(due, now + RETRY_AFTER_MS) : due;
  return new Date(Math.ceil(next / 1000) * 1000).toISOString();
}

async function startTimer(visit, household, now) {
  try {
    await sfn.send(
      new StartExecutionCommand({
        stateMachineArn: process.env.VISIT_TIMER_ARN,
        name: visit.timerId, // one timer per visit, however often this runs
        input: JSON.stringify({ timerId: visit.timerId, nextAt: wakeAt(visit, household, now) }),
      })
    );
  } catch (err) {
    if (err.name !== "ExecutionAlreadyExists") throw err;
  }
}

/**
 * After an answer, the visit's timer can sleep until the visit closes, and by
 * then a message is too old to send. So messages that failed get a run of their
 * own, which ends once they're sent or too old.
 */
async function startRetry(visit, now) {
  const nextAt = new Date(Math.ceil((now + RETRY_AFTER_MS) / 1000) * 1000).toISOString();
  await sfn.send(
    new StartExecutionCommand({
      stateMachineArn: process.env.VISIT_TIMER_ARN,
      name: `${visit.timerId}-answer`, // a visit has one answer
      input: JSON.stringify({ timerId: visit.timerId, nextAt, retry: true }),
    })
  );
}

/**
 * One timer step. Returns when to wake up next, or done: true. Step Functions
 * keeps its history for 90 days, even after a customer deletes their data, so
 * it only ever sees the random timer ID.
 */
export async function tick({ timerId, retry = false }, now = Date.now()) {
  const id = await findVisitByTimer(timerId);
  const household = id && (await getHousehold(id.split("/")[0]));
  let visit = household && (await updateVisit(id, (v) => runDue(v, household, now)));
  if (visit?.noAnswerSentAt === now && isMeasured(visit, household)) log.info("nobody answered");
  if (visit) visit = await deliver(visit, household, now);
  if (!visit || (retry ? !hasUnsent(visit, now) : visit.closedAt != null)) return { timerId, done: true };
  return { timerId, done: false, nextAt: wakeAt(visit, household, now), ...(retry && { retry }) };
}

/**
 * Record a family member's answer and relay it. Returns null if the visit or
 * the member is gone, otherwise { visit, household, accepted, reason }.
 */
export async function answerVisit({ visitId: id, memberId, value }, now = Date.now()) {
  const household = await getHousehold(id.split("/")[0]);
  if (!household?.members.some((m) => m.id === memberId)) return null;

  let result;
  const visit = await updateVisit(id, (v) => {
    // Our own write can come back as a conflict if its reply was lost.
    const { decision } = v;
    if (result?.accepted && decision?.memberId === memberId && decision.at === now && decision.value === value) {
      return v;
    }
    result = recordDecision(v, { memberId, value, at: now });
    if (!result.accepted) return v;
    let next = result.visit;
    if (household.hasEcho) next = note(next, now, "parent", value === "OK_TO_OPEN" ? "OK" : "DONT_OPEN");
    for (const member of household.members) {
      if (member.id !== memberId) next = note(next, now, member.id, "FAMILY_ANSWERED");
    }
    return next;
  });
  if (!visit) return null;
  if (result.accepted && isMeasured(visit, household)) {
    log.info("visit answered", { value, answer_time_ms: now - visit.firstRingAt });
  }
  if (result.accepted) {
    // The answer is saved either way, so a problem here can't undo it.
    try {
      const sent = await deliver(visit, household, now).catch((err) => {
        log.error("answer not passed on", { error: err.name });
        return visit;
      });
      if (sent && hasUnsent(sent, now)) await startRetry(sent, now);
    } catch (err) {
      log.error("answer won't be retried soon", { error: err.name });
    }
    if (!household.test && !visit.isTest) await countStep(household.id, "answered");
  }
  return { visit, household, accepted: result.accepted, reason: result.reason };
}

/** The exact words for a timeline entry. `linkFor(memberId, expiresAt)` makes the visit link. */
export function messageText(entry, visit, household, linkFor) {
  if (entry.to === "parent") return alexaPhrases(household.members)[entry.key];
  return familyMessage(entry.key, {
    ...messageFields(visit, household),
    link: linkFor(entry.to, entry.at + VISIT_LINK_TTL_MS),
  });
}
