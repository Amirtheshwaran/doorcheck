import { test } from "node:test";
import assert from "node:assert/strict";
import {
  parentMessage,
  phoneScript,
  alertTitle,
  alexaPhrases,
  familyMessage,
  pushBody,
} from "../src/doorcheck/messages.js";

const LA = "America/Los_Angeles";
const AT = 1799775720000; // 9:42 AM in Los Angeles
const LINK = "https://doorcheck.example/v/abc123";
const words = (text) => text.trim().split(/\s+/).length;

test("parent messages match the spec word for word", () => {
  assert.equal(
    parentMessage("VISITOR", { member: "Priya" }),
    "Someone's at the door, and I wasn't told anyone was coming. I've let Priya know. Please wait for Priya's answer before you open the door."
  );
  assert.equal(parentMessage("OK", { member: "Priya" }), "Priya says it's fine to open the door.");
  assert.equal(
    parentMessage("DONT_OPEN", { member: "Priya", pronoun: "she" }),
    "Priya says please don't open the door. She'll call you."
  );
  assert.equal(
    parentMessage("NO_ANSWER", { member: "Priya" }),
    "Priya hasn't answered yet. You can talk through the door. A real bank, government office, or tech company will never send someone to collect cash or gold."
  );
});

test("an unknown or missing pronoun falls back to they", () => {
  assert.match(parentMessage("DONT_OPEN", { member: "Sam" }), /They'll call you\.$/);
  assert.match(parentMessage("DONT_OPEN", { member: "Sam", pronoun: "xe" }), /They'll call you\.$/);
  assert.match(parentMessage("DONT_OPEN", { member: "Raj", pronoun: "He" }), /He'll call you\.$/);
});

test("every spoken message stays under 35 words", () => {
  const spoken = [
    ...["VISITOR", "OK", "DONT_OPEN", "NO_ANSWER"].map((key) =>
      parentMessage(key, { member: "Alexandria", pronoun: "she" })
    ),
    ...Object.values(alexaPhrases([{ name: "Priya" }, { name: "Raj" }])),
  ];
  for (const text of spoken) assert.ok(words(text) <= 35, `too long (${words(text)} words): ${text}`);
});

test("phone calls greet the parent and repeat the message once", () => {
  const script = phoneScript("OK", { parent: "Mom", member: "Priya" });
  assert.equal(
    script,
    "Hello Mom, this is DoorCheck. Priya says it's fine to open the door. Once more: Priya says it's fine to open the door."
  );
  assert.throws(() => phoneScript("OK", { member: "Priya" }), /needs parent/);
});

test("Alexa phrases use the name for one family member and 'your family' for more", () => {
  const one = alexaPhrases([{ name: "Priya", pronoun: "she" }]);
  assert.equal(one.OK, "Priya says it's fine to open the door.");
  assert.equal(one.DONT_OPEN, "Priya says please don't open the door. She'll call you.");

  const many = alexaPhrases([{ name: "Priya" }, { name: "Raj" }]);
  assert.equal(many.OK, "Your family says it's fine to open the door.");
  assert.equal(many.DONT_OPEN, "Your family says please don't open the door. Someone will call you.");
  assert.match(many.VISITOR, /let your family know/);
  assert.deepEqual(Object.keys(many).sort(), ["DONT_OPEN", "NO_ANSWER", "OK", "VISITOR"]);

  assert.throws(() => alexaPhrases([]), /at least one family member/);
});

test("family messages match the spec", () => {
  assert.equal(
    familyMessage("FAMILY_ALERT", { parent: "Mom", at: AT, timeZone: LA, link: LINK }),
    `Someone rang Mom's doorbell at 9:42 AM. Nobody's expected. See who's there: ${LINK}`
  );
  assert.equal(
    familyMessage("FAMILY_LATE", { parent: "Mom", at: AT, timeZone: LA, link: LINK }),
    `Late ring at Mom's door, 9:42 AM. Nobody's expected. See who's there: ${LINK}`
  );
  assert.equal(
    familyMessage("FAMILY_EXPECTED", { at: AT, timeZone: LA, windowLabel: "Home aide", link: LINK }),
    `Doorbell at 9:42 AM, during Home aide's window. ${LINK}`
  );
  assert.equal(
    familyMessage("FAMILY_ANSWERED", { member: "Priya", decision: "DONT_OPEN", at: AT, timeZone: LA }),
    "Priya answered the 9:42 AM ring: Don't open."
  );
  assert.equal(
    familyMessage("FAMILY_NO_ANSWER", { parent: "Mom", link: LINK }),
    `Nobody has answered for Mom yet. ${LINK}`
  );
});

test("without an Echo, every alert about an unanswered ring says to call", () => {
  const fields = { parent: "Rose", at: AT, timeZone: LA, link: LINK, parentNotTold: true };
  for (const key of ["FAMILY_ALERT", "FAMILY_LATE", "FAMILY_NO_ANSWER"]) {
    assert.match(familyMessage(key, fields), / Call Rose now, before the door opens\./, key);
    assert.match(pushBody(key, fields), /Call Rose now, before the door opens\./, key);
    assert.doesNotMatch(alertTitle(key, fields), /waiting/);
  }
  assert.doesNotMatch(familyMessage("FAMILY_EXPECTED", { ...fields, windowLabel: "Nurse" }), /Call Rose/);
});

test("messages refuse to go out with a blank field", () => {
  assert.throws(() => familyMessage("FAMILY_ALERT", { parent: "Mom", at: AT, timeZone: LA }), /needs link/);
  assert.throws(() => familyMessage("FAMILY_ANSWERED", { member: "Priya", decision: "MAYBE" }), /unknown decision/);
  assert.throws(() => parentMessage("VISITOR", { member: " " }), /needs member/);
  assert.throws(() => parentMessage("HELLO", { member: "Priya" }), /unknown parent message/);
  assert.throws(() => familyMessage("FAMILY_HELLO", {}), /unknown family message/);
});

test("notifications have a title and leave out the link", () => {
  const fields = {
    parent: "Rose", at: Date.parse("2027-01-12T17:00:00Z"), timeZone: "America/New_York",
    windowLabel: "Nurse", member: "Maya", decision: "OK_TO_OPEN",
  };
  const bodies = Object.fromEntries(
    ["FAMILY_ALERT", "FAMILY_LATE", "FAMILY_EXPECTED", "FAMILY_ANSWERED", "FAMILY_NO_ANSWER"].map((key) => {
      assert.match(alertTitle(key, fields), /Rose/);
      return [key, pushBody(key, fields)];
    })
  );
  assert.deepEqual(bodies, {
    FAMILY_ALERT: "Someone rang Rose's doorbell at 12:00 PM. Nobody's expected. See who's there.",
    FAMILY_LATE: "Late ring at Rose's door, 12:00 PM. Nobody's expected. See who's there.",
    FAMILY_EXPECTED: "Doorbell at 12:00 PM, during Nurse's window.",
    FAMILY_ANSWERED: "Maya answered the 12:00 PM ring: OK to open.",
    FAMILY_NO_ANSWER: "Nobody has answered for Rose yet.",
  });
});
