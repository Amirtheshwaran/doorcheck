import { test } from "node:test";
import assert from "node:assert/strict";
import { planMessage } from "../src/doorcheck/messages.js";
import { readPlan } from "../src/doorcheck/plan.js";

const sub = (type, status, expiresAt = null, covers = {}) => ({ type, status, expiresAt, ...covers });
const home = (locationId = "home-1") => ({ doorbells: [{ id: "bell", locationId }] });
const state = (records, household) => readPlan(records, household).state;

test("each state a customer can be in", () => {
  assert.deepEqual(readPlan([], null), { state: "NONE", until: null, active: false });
  assert.deepEqual(readPlan([sub("trial", "active", "2027-03-08")]), { state: "TRIAL", until: "2027-03-08", active: true });
  assert.equal(state([sub("trial", "inactive")]), "TRIAL_ENDED");
  assert.equal(state([sub("trial", "inactive"), sub("paid", "inactive")]), "PAID_ENDED");
  // A paid plan wins over a trial, and the latest one counts.
  const both = [sub("trial", "active", "2027-05-01"), sub("paid", "active", "2027-03-01"), sub("paid", "active", "2027-04-01")];
  assert.deepEqual(readPlan(both), { state: "PAID", until: "2027-04-01", active: true });
});

test("a plan has to cover the home, and unclear cases count as covered", () => {
  const covering = (covers, household = home()) => state([sub("paid", "active", null, covers)], household);
  assert.equal(covering({ deviceIds: ["bell"], locationIds: [] }), "PAID");
  assert.equal(covering({ deviceIds: [], locationIds: ["home-1"] }), "PAID");
  assert.equal(covering({ deviceIds: ["camera"], locationIds: ["home-1"] }), "PAID");
  assert.equal(covering({ deviceIds: ["camera"], locationIds: ["home-2"] }), "OTHER_HOME");
  assert.equal(covering({ deviceIds: ["bell"], locationIds: ["home-2"] }), "PAID");
  assert.equal(covering({ deviceIds: ["camera"], locationIds: [] }), "PAID"); // maybe a camera in the same home
  assert.equal(covering({}), "PAID"); // saved before we kept what it covers
  assert.equal(covering({ deviceIds: [], locationIds: ["home-1"] }, home(null)), "PAID");
  assert.equal(covering({ deviceIds: [], locationIds: ["home-1"] }, { doorbells: [] }), "PAID");
});

test("what the family is told", () => {
  const paused = planMessage(true, { parent: "Mom", owner: "Priya" });
  assert.equal(paused.body, "You won't be alerted when someone rings Mom's doorbell.");
  assert.match(paused.text, /Priya can check both plans in the Ring app/);
  assert.match(planMessage(true, { parent: "Mom" }).text, /the account owner can check/);
  assert.equal(planMessage(false, { parent: "Mom" }).title, "DoorCheck is back on");
});
