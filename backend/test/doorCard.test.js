import { test } from "node:test";
import assert from "node:assert/strict";
import { CASH_RULE, cardPhone, waitLine } from "../../frontend/src/doorCard.js";
import { parentMessage } from "../src/doorcheck/messages.js";

test("door card phone numbers are printed in full or refused", () => {
  for (const typed of ["2025550143", "(202) 555-0143", "+1 202 555 0143", "1-202-555-0143", " 202.555.0143 ",
    "\u202a+1 (202) 555-0143\u202c", "202\u2011555\u20130143"]) {
    assert.equal(cardPhone(typed), "(202) 555-0143", typed);
  }
  assert.equal(cardPhone("+44 20  7946 0958"), "+44 20 7946 0958");
  assert.equal(cardPhone("  "), "");
  for (const typed of ["555-0143", "202-555-014", "202-555-01433", "102-555-0143", "call Maya", "+44 12", "+"]) {
    assert.equal(cardPhone(typed), null, typed);
  }
});

test("the door card names one person, or the family", () => {
  assert.equal(waitLine([{ name: "Maya" }]), "Wait for a call from Maya, or call them.");
  assert.equal(waitLine([{ name: "Maya" }, { name: "Leo" }]), "Wait for a call from your family, or call them.");
});

test("the cash rule is worded the same everywhere", () => {
  assert.ok(parentMessage("NO_ANSWER", { member: "Maya" }).includes(CASH_RULE));
});
