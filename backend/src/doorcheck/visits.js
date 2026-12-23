/**
 * Visit rules: grouping rings into a visit, who to alert and when, and the
 * first-answer-wins decision. See docs/PRODUCT_SPEC.md 4.1 and 4.4.
 *
 * Everything here is pure. The visit timer (backlog DC-013) calls
 * dueActions() on each tick, does what it returns, and records it with
 * markAlerted / markNoAnswerSent / closeVisit.
 *
 * A visit:
 *   {
 *     id, householdId, deviceId,
 *     status: "expected" | "unexpected" | "snoozed",
 *     late, windowLabel,
 *     firstRingAt, lastRingAt, rings,
 *     schedule: who to alert and when, fixed when the visit starts,
 *     alerted: [memberId], noAnswerSentAt, decision: { value, memberId, at } | null,
 *     closedAt
 *   }
 */

export const MERGE_WINDOW_MS = 3 * 60 * 1000;
export const ESCALATE_EVERY_MS = 60 * 1000;
export const NO_ANSWER_AFTER_MS = 2 * 60 * 1000;
export const CLOSE_AFTER_LAST_RING_MS = 15 * 60 * 1000;
export const DECISIONS = Object.freeze(["OK_TO_OPEN", "DONT_OPEN"]);

/** Start a visit from the first ring and its classification (schedule.js classifyRing). */
export function startVisit({ id, householdId, deviceId, ringAt, classification }) {
  return {
    id,
    householdId,
    deviceId,
    status: classification.status,
    late: Boolean(classification.late),
    windowLabel: classification.window?.label ?? null,
    firstRingAt: ringAt,
    lastRingAt: ringAt,
    rings: 1,
    alerted: [],
    noAnswerSentAt: null,
    decision: null,
    closedAt: null,
  };
}

/**
 * A ring joins an open visit if it's within 3 minutes of that visit's first
 * ring. It can be the earlier one: Ring retries failed deliveries, so presses
 * sometimes arrive out of order.
 *
 * `status` is what this ring would be on its own. An unexpected ring never joins
 * a snoozed or expected visit, because nobody would be alerted about it. That
 * happens when alerts come back on, or a visitor window ends, between two rings.
 *
 * Nothing joins a visit once it's answered: it may be someone else at the door,
 * and the parent could have just heard that it's fine to open. A press from
 * before the answer that arrives late then alerts the family again, which is
 * better than missing a stranger.
 */
export function canMergeRing(visit, ringAt, status) {
  return (
    Boolean(visit) &&
    visit.closedAt == null &&
    !visit.decision &&
    (status !== "unexpected" || visit.status === "unexpected") &&
    Math.abs(ringAt - visit.firstRingAt) < MERGE_WINDOW_MS
  );
}

export function addRing(visit, ringAt) {
  return { ...visit, rings: visit.rings + 1, lastRingAt: Math.max(visit.lastRingAt, ringAt) };
}

/**
 * Who gets alerted and how long after the first ring, in escalation order.
 * members: [{ id, order }]. With alertEveryone, everyone goes at once.
 */
export function alertSchedule(members, { alertEveryone = false } = {}) {
  return [...members]
    .sort((a, b) => a.order - b.order)
    .map((member, i) => ({ memberId: member.id, afterMs: alertEveryone ? 0 : i * ESCALATE_EVERY_MS }));
}

/**
 * The visit's own schedule, so changing the order or the "alert everyone"
 * setting applies from the next visit. Visits saved before schedules use the
 * current order. People who have left the family are skipped.
 */
function scheduleOf(visit, members, settings) {
  const schedule = visit.schedule ?? alertSchedule(members, settings);
  return schedule.filter(({ memberId }) => members.some((m) => m.id === memberId));
}

/**
 * Everything that should have happened by `now` and hasn't yet:
 *   { type: "ALERT_MEMBER", memberId }   push + email to that member
 *   { type: "NO_ANSWER" }                parent hears NO_ANSWER, family gets FAMILY_NO_ANSWER
 *   { type: "CLOSE" }                    15 minutes after the last ring
 * Escalation stops as soon as anyone answers. Expected and snoozed visits
 * only ever close.
 */
export function dueActions(visit, members, settings, now) {
  if (visit.closedAt != null) return [];
  const actions = [];

  if (visit.status === "unexpected" && visit.decision == null) {
    for (const { memberId, afterMs } of scheduleOf(visit, members, settings)) {
      if (!visit.alerted.includes(memberId) && now >= visit.firstRingAt + afterMs) {
        actions.push({ type: "ALERT_MEMBER", memberId });
      }
    }
    if (visit.noAnswerSentAt == null && now >= visit.firstRingAt + NO_ANSWER_AFTER_MS) {
      actions.push({ type: "NO_ANSWER" });
    }
  }

  if (now >= visit.lastRingAt + CLOSE_AFTER_LAST_RING_MS) actions.push({ type: "CLOSE" });
  return actions;
}

/** When dueActions will next have something to do, or null for a closed visit. */
export function nextDueAt(visit, members, settings) {
  if (visit.closedAt != null) return null;
  const times = [visit.lastRingAt + CLOSE_AFTER_LAST_RING_MS];
  if (visit.status === "unexpected" && visit.decision == null) {
    for (const { memberId, afterMs } of scheduleOf(visit, members, settings)) {
      if (!visit.alerted.includes(memberId)) times.push(visit.firstRingAt + afterMs);
    }
    if (visit.noAnswerSentAt == null) times.push(visit.firstRingAt + NO_ANSWER_AFTER_MS);
  }
  return Math.min(...times);
}

export function markAlerted(visit, memberId) {
  return visit.alerted.includes(memberId)
    ? visit
    : { ...visit, alerted: [...visit.alerted, memberId] };
}

export function markNoAnswerSent(visit, at) {
  return visit.noAnswerSentAt != null ? visit : { ...visit, noAnswerSentAt: at };
}

/** Closed, or due to close even if the timer hasn't got to it yet. */
export function isOver(visit, at) {
  return visit.closedAt != null || at >= visit.lastRingAt + CLOSE_AFTER_LAST_RING_MS;
}

export function closeVisit(visit, at) {
  return visit.closedAt != null ? visit : { ...visit, closedAt: at };
}

/**
 * Record a family member's answer. The first answer wins; later taps get
 * { accepted: false, reason: "already_answered" } so the page can say who
 * answered. Answers on expected visits count too: if the snapshot doesn't
 * look like the aide, family can still say "Don't open".
 */
export function recordDecision(visit, { memberId, value, at }) {
  if (!DECISIONS.includes(value)) throw new Error(`unknown decision: ${value}`);
  if (isOver(visit, at)) return { visit, accepted: false, reason: "closed" };
  if (visit.decision) return { visit, accepted: false, reason: "already_answered" };
  return { visit: { ...visit, decision: { value, memberId, at } }, accepted: true, reason: null };
}
