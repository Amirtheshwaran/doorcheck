import { test } from "node:test";
import assert from "node:assert/strict";
import { isValidTimeZone, parentName, timeZoneForState, toPhone } from "../src/doorcheck/index.js";

test("phone numbers are saved in one format", () => {
  for (const typed of ["(202) 555-0143", "202.555.0143", "1 202 555 0143", "+1 (202) 555-0143", "2025550143"]) {
    assert.equal(toPhone(typed), "+12025550143", typed);
  }
  assert.equal(toPhone("+44 20 7946 0958"), "+442079460958");
  for (const typed of ["911", "555-0143", "*21*5550143#", "202-555-0143 x5", "+", "0025550143", "+1 202 555", "tel:2025550143"]) {
    assert.equal(toPhone(typed), null, typed);
  }
});

test("messages use the nickname if there is one", () => {
  assert.equal(parentName({ parent: { name: "Rose", nickname: null } }), "Rose");
  assert.equal(parentName({ parent: { name: "Rose", nickname: "Mom" } }), "Mom");
});

test("every state has a time zone", () => {
  const states =
    "AL AK AZ AR CA CO CT DE FL GA HI ID IL IN IA KS KY LA ME MD MA MI MN MS MO MT NE NV NH NJ NM NY NC ND OH OK OR PA RI SC SD TN TX UT VT VA WA WV WI WY DC";
  for (const state of states.split(" ")) assert.ok(isValidTimeZone(timeZoneForState(state)), state);
  assert.equal(timeZoneForState("az"), "America/Phoenix");
  for (const other of ["ON", "", null, undefined]) assert.equal(timeZoneForState(other), null);
});
