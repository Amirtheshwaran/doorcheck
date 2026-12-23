import { test } from "node:test";
import assert from "node:assert/strict";
import {
  startVisit,
  canMergeRing,
  addRing,
  alertSchedule,
  dueActions,
  markAlerted,
  markNoAnswerSent,
  closeVisit,
  recordDecision,
  MERGE_WINDOW_MS,
  NO_ANSWER_AFTER_MS,
  CLOSE_AFTER_LAST_RING_MS,
} from "../src/doorcheck/visits.js";

const T0 = 1799765100000;
const SEC = 1000;
const members = [
  { id: "raj", order: 2 },
  { id: "priya", order: 1 },
  { id: "anu", order: 3 },
];
const unexpected = () =>
  startVisit({
    id: "v1",
    householdId: "h1",
    deviceId: "d1",
    ringAt: T0,
    classification: { status: "unexpected", late: false, window: null },
  });
const types = (actions) => actions.map((a) => (a.memberId ? `${a.type}:${a.memberId}` : a.type));

test("a visit starts from its first ring and classification", () => {
  const visit = startVisit({
    id: "v2",
    householdId: "h1",
    deviceId: "d1",
    ringAt: T0,
    classification: { status: "expected", late: true, window: { label: "Night aide" } },
  });
  assert.equal(visit.status, "expected");
  assert.equal(visit.late, true);
  assert.equal(visit.windowLabel, "Night aide");
  assert.equal(visit.rings, 1);
  assert.equal(visit.decision, null);
});

test("rings within 3 minutes of the first ring join the same visit", () => {
  const visit = unexpected();
  assert.equal(canMergeRing(visit, T0 + 90 * SEC), true);
  assert.equal(canMergeRing(visit, T0 + MERGE_WINDOW_MS), false);
  assert.equal(canMergeRing(visit, T0 - 4 * SEC), true); // delivered out of order
  assert.equal(canMergeRing(visit, T0 - MERGE_WINDOW_MS), false);
  assert.equal(canMergeRing(closeVisit(visit, T0 + SEC), T0 + 2 * SEC), false);
  assert.equal(canMergeRing(null, T0), false);
  const answered = recordDecision(visit, { memberId: "m1", value: "OK_TO_OPEN", at: T0 + 30 * SEC }).visit;
  assert.equal(canMergeRing(answered, T0 + 90 * SEC), false);

  const twice = addRing(visit, T0 + 30 * SEC);
  assert.equal(twice.rings, 2);
  assert.equal(twice.lastRingAt, T0 + 30 * SEC);
});

test("family is alerted in order, a minute apart, unless everyone goes at once", () => {
  assert.deepEqual(alertSchedule(members), [
    { memberId: "priya", afterMs: 0 },
    { memberId: "raj", afterMs: 60 * SEC },
    { memberId: "anu", afterMs: 120 * SEC },
  ]);
  assert.ok(alertSchedule(members, { alertEveryone: true }).every((s) => s.afterMs === 0));
});

test("escalation steps through the family until someone answers", () => {
  let visit = unexpected();
  assert.deepEqual(types(dueActions(visit, members, {}, T0)), ["ALERT_MEMBER:priya"]);
  visit = markAlerted(visit, "priya");

  assert.deepEqual(types(dueActions(visit, members, {}, T0 + 59 * SEC)), []);
  assert.deepEqual(types(dueActions(visit, members, {}, T0 + 60 * SEC)), ["ALERT_MEMBER:raj"]);
  visit = markAlerted(visit, "raj");

  assert.deepEqual(types(dueActions(visit, members, {}, T0 + NO_ANSWER_AFTER_MS)), [
    "ALERT_MEMBER:anu",
    "NO_ANSWER",
  ]);
  visit = markNoAnswerSent(markAlerted(visit, "anu"), T0 + NO_ANSWER_AFTER_MS);
  assert.deepEqual(types(dueActions(visit, members, {}, T0 + 5 * 60 * SEC)), []);
});

test("an answer stops escalation, and the visit closes 15 minutes after the last ring", () => {
  let visit = markAlerted(unexpected(), "priya");
  ({ visit } = recordDecision(visit, { memberId: "priya", value: "DONT_OPEN", at: T0 + 20 * SEC }));
  assert.deepEqual(types(dueActions(visit, members, {}, T0 + NO_ANSWER_AFTER_MS)), []);

  visit = addRing(visit, T0 + 60 * SEC);
  assert.deepEqual(types(dueActions(visit, members, {}, T0 + CLOSE_AFTER_LAST_RING_MS)), []);
  assert.deepEqual(types(dueActions(visit, members, {}, T0 + 60 * SEC + CLOSE_AFTER_LAST_RING_MS)), ["CLOSE"]);
  assert.deepEqual(dueActions(closeVisit(visit, T0 + 16 * 60 * SEC), members, {}, T0 + 20 * 60 * SEC), []);
});

test("expected visits never alert or escalate", () => {
  const visit = startVisit({
    id: "v3",
    householdId: "h1",
    deviceId: "d1",
    ringAt: T0,
    classification: { status: "expected", late: false, window: { label: "Home aide" } },
  });
  assert.deepEqual(dueActions(visit, members, {}, T0 + NO_ANSWER_AFTER_MS), []);
});

test("the first answer wins", () => {
  const first = recordDecision(unexpected(), { memberId: "priya", value: "OK_TO_OPEN", at: T0 + 10 * SEC });
  assert.equal(first.accepted, true);
  assert.deepEqual(first.visit.decision, { value: "OK_TO_OPEN", memberId: "priya", at: T0 + 10 * SEC });

  const second = recordDecision(first.visit, { memberId: "raj", value: "DONT_OPEN", at: T0 + 11 * SEC });
  assert.deepEqual([second.accepted, second.reason], [false, "already_answered"]);
  assert.equal(second.visit.decision.memberId, "priya");

  const closed = recordDecision(closeVisit(unexpected(), T0), { memberId: "raj", value: "OK_TO_OPEN", at: T0 });
  assert.deepEqual([closed.accepted, closed.reason], [false, "closed"]);

  assert.throws(() => recordDecision(unexpected(), { memberId: "raj", value: "MAYBE", at: T0 }), /unknown decision/);
});

test("marking steps twice changes nothing", () => {
  const once = markAlerted(unexpected(), "priya");
  assert.equal(markAlerted(once, "priya"), once);
  const sent = markNoAnswerSent(once, T0);
  assert.equal(markNoAnswerSent(sent, T0 + 1), sent);
  const closed = closeVisit(sent, T0);
  assert.equal(closeVisit(closed, T0 + 1), closed);
});
