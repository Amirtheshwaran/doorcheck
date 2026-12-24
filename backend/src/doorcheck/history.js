import { parentName } from "./household.js";
import { DECISION_LABELS } from "./messages.js";
import { isOver } from "./visits.js";

/**
 * "What happened" on the visit page, oldest first: [{ at, text }].
 *
 * Only things that really happened are listed. A message that's still waiting,
 * or that couldn't be sent, is left out, so nobody relies on it.
 */
export function visitHistory(visit, household) {
  const parent = parentName(household);
  const nameOf = (id) => household.members.find((m) => m.id === id)?.name;
  const parentHeard = {
    VISITOR: `${parent} was asked to wait`,
    NO_ANSWER: `${parent} was told nobody had answered yet`,
    OK: `${parent} was told it's OK to open`,
    DONT_OPEN: `${parent} was told not to open`,
  };

  // When two things happened at once, the one added first is listed first, so
  // answers come before what the parent was told.
  const { decision, noAnswerSentAt } = visit;
  const total = `(${visit.rings} rings in all)`;
  // Presses can arrive out of order. Then only the later one's time is known.
  const inOrder = visit.lastRingAt > visit.firstRingAt;
  const events = [{ at: visit.firstRingAt, text: visit.rings > 1 && !inOrder ? `Someone rang ${total}` : "Someone rang" }];
  if (visit.rings > 1 && inOrder) events.push({ at: visit.lastRingAt, text: `They rang again ${total}` });
  if (visit.arrivedLate) events.push({ at: visit.closedAt, text: "We heard about this ring too late to alert anyone" });

  if (noAnswerSentAt != null && !(decision?.at < noAnswerSentAt)) {
    events.push({ at: noAnswerSentAt, text: "Nobody had answered yet" });
  }
  if (decision) {
    const text = `${nameOf(decision.memberId) ?? "Someone"} answered: ${DECISION_LABELS[decision.value]}`;
    events.push({ at: decision.at, text });
  }

  for (const { at, to, key, by, sent } of visit.timeline) {
    if (key === "MOTION") {
      events.push({ at, text: "Motion at the door" });
    } else if (key === "WATCHED") {
      events.push({ at, text: `${nameOf(by) ?? "Someone"} watched live video` });
    } else if (key === "CALLED") {
      events.push({ at, text: `${nameOf(by) ?? "Someone"} started a call to ${parent}` });
    } else if (to === "parent") {
      // The pretend Echo on staging speaks every message.
      if (sent || household.test) events.push({ at: sent?.at ?? at, text: parentHeard[key] });
    } else if (["FAMILY_ALERT", "FAMILY_LATE", "FAMILY_EXPECTED"].includes(key) && sent && nameOf(to)) {
      if (sent.by.length) events.push({ at: sent.at, text: `${nameOf(to)} was alerted` });
      // Notices about expected visits only go to phones, so not getting one is normal.
      else if (key !== "FAMILY_EXPECTED") events.push({ at: sent.at, text: `${nameOf(to)} couldn't be alerted` });
    }
  }

  if (visit.closedAt != null && !visit.arrivedLate) events.push({ at: visit.closedAt, text: "The visit ended" });

  // One line is enough for a run of motion events.
  return events
    .sort((a, b) => a.at - b.at)
    .filter(({ text }, i, all) => text !== "Motion at the door" || all[i - 1]?.text !== text);
}

/**
 * The last time someone else in the family started calling the parent: { at, name }, or null.
 * We only know they tapped the button, not that anyone picked up.
 */
export function lastCall(visit, { members }, memberId) {
  const call = visit.timeline.findLast(({ key, by }) => key === "CALLED" && by !== memberId);
  return call ? { at: call.at, name: members.find((m) => m.id === call.by)?.name ?? "Someone" } : null;
}

/** The names of the members who watched live video during a visit. */
export const visitWatchers = (visit, { members }) =>
  visit.timeline
    .filter(({ key }) => key === "WATCHED")
    .map(({ by }) => members.find((m) => m.id === by)?.name ?? "Someone");

/** How a visit went, in a few words. */
export function visitOutcome(visit, { members }, now) {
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
