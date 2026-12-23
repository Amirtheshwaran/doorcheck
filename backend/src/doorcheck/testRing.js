import { OWNER_ID } from "./household.js";
import { isOver } from "./visits.js";

/**
 * The test ring at the end of setup (docs/PRODUCT_SPEC.md 4.8). The owner says
 * they're about to ring, and the next ring is marked as a test.
 *
 * It's a real visit in every other way: the whole family is alerted in the
 * usual order. DoorCheck can't tell who rang, so if it's a stranger instead,
 * the family still hears about it and sees who's there.
 *
 *   household.testRing: { from, until } while waiting, otherwise null
 *   household.testedAt: when the last test ring happened
 *   visit.isTest, visit.testFrom: the `from` of the wait it ended
 */

export const TEST_RING_MS = 5 * 60 * 1000;
const CLOCKS_DIFFER_MS = 5 * 1000; // Ring's clock and ours
const SECOND_PRESS_MS = 30 * 1000;
const GIVEN_UP_MS = 5 * 60 * 1000; // the notifier drops alerts after this long

export const isWaitingForTest = ({ testRing }, now) => Boolean(testRing) && now < testRing.until;

/** True if this visit is the test the household has been waiting for. */
export const endsWait = (visit, { testRing }) =>
  Boolean(testRing) && visit.testFrom === testRing.from && !visit.arrivedLate;

/** True if a ring is the test the owner is waiting for. Only one ring per wait can be. */
export const isTestRing = (household, ringAt, visits) =>
  isWaitingForTest(household, ringAt) &&
  ringAt >= household.testRing.from - CLOCKS_DIFFER_MS &&
  !visits.some((v) => endsWait(v, household));

/**
 * Whether a ring may join this visit. A test always starts its own. A real ring
 * joins a test only within seconds, because people press twice. After that it's
 * probably somebody else, so it can't join a visit from before the test either.
 */
export function mayJoin(visit, isTest, ringAt, visits) {
  if (isTest) return false;
  const testedSince = visits.some(
    (v) => v.isTest && v.deviceId === visit.deviceId && v.firstRingAt > visit.firstRingAt && v.firstRingAt <= ringAt
  );
  if (testedSince) return false;
  return !visit.isTest || Math.abs(ringAt - visit.firstRingAt) < SECOND_PRESS_MS;
}

/**
 * What became of the owner's own alert for a test: { state, by, name }.
 *   sending, sent (`by` lists the channels), unreachable (nowhere to send it),
 *   failed, answered (`name` answered before it went out),
 *   later (others are alerted before the owner)
 */
export function testResult(visit, members, now) {
  const alert = visit.timeline.find((e) => e.to === OWNER_ID && e.key === "FAMILY_ALERT");
  if (alert?.sent) return { state: alert.sent.by.length ? "sent" : "unreachable", by: alert.sent.by };
  const over = isOver(visit, now) || (alert && now - alert.at > GIVEN_UP_MS);
  // It was tried and didn't go out. Someone else's answer doesn't make that a success.
  if (alert?.retryAt && (over || visit.decision)) return { state: "failed" };
  if (visit.decision) {
    return { state: "answered", name: members.find((m) => m.id === visit.decision.memberId)?.name ?? "Someone" };
  }
  if (over) return { state: "failed" };
  return { state: alert ? "sending" : "later" };
}

/** When the owner hears about a ring: "alone", "everyone" at once, "first", or "later". */
export function ownersTurn({ members, alertEveryone }) {
  if (members.length === 1) return "alone";
  if (alertEveryone) return "everyone";
  const [first] = [...members].sort((a, b) => a.order - b.order);
  return first.id === OWNER_ID ? "first" : "later";
}
