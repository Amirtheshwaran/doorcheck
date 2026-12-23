import { test } from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import {
  MAX_EMAILS_PER_DAY,
  acceptInvite,
  addInvite,
  alertSchedule,
  confirmEmail,
  confirmEmailMessage,
  createConfirmToken,
  createInviteToken,
  createMemberToken,
  createVisitToken,
  dueActions,
  emailCode,
  inviteEmail,
  nextDueAt,
  readConfirmToken,
  readInviteToken,
  readMemberToken,
  readVisitToken,
  reorderMembers,
  requestEmail,
  startVisit,
} from "../src/doorcheck/index.js";

const NOW = Date.parse("2027-01-12T17:00:00Z");
const DAY = 24 * 60 * 60 * 1000;
const home = (changes) => ({ id: "h", members: [{ id: "owner", name: "Priya", order: 1 }], ...changes });
const invite = (id, changes) => ({ id, name: "Leo", expiresAt: NOW + DAY, ...changes });
const leo = { memberId: "m-1", name: "Leo", pronoun: "he" };
const code = (expected) => (err) => err.code === expected;

test("a retried invite or join is saved once", () => {
  const invited = addInvite(home(), invite("i-1"), NOW);
  assert.equal(addInvite(invited, invite("i-1"), NOW), invited);
  const joined = acceptInvite(invited, "i-1", leo, NOW);
  assert.equal(acceptInvite(joined, "i-1", leo, NOW), joined);
  assert.throws(() => acceptInvite(joined, "i-1", { ...leo, memberId: "m-2" }, NOW), code("invite_used"));
});

test("open invites count toward 5 people, expired ones don't", () => {
  let household = home();
  for (const id of ["a", "b", "c", "d"]) household = addInvite(household, invite(id), NOW);
  assert.throws(() => addInvite(household, invite("e"), NOW), code("family_full"));
  assert.deepEqual(addInvite(household, invite("e"), NOW + DAY).invites.map((i) => i.id), ["e"]);
  assert.throws(() => acceptInvite(household, "a", leo, NOW + DAY), code("invite_used"));
});

test("emails to unconfirmed addresses are limited per day, and joining still works", () => {
  const full = home({ mail: { day: "2027-01-12", count: MAX_EMAILS_PER_DAY } });
  const byEmail = invite("i-1", { email: "leo@example.com" });
  assert.throws(() => addInvite(full, byEmail, NOW), code("too_many_emails"));
  assert.equal(addInvite(full, byEmail, NOW + DAY - 1).mail.count, 1);

  const invited = addInvite(full, invite("i-1"), NOW);
  const joined = acceptInvite(invited, "i-1", { ...leo, email: "leo@example.com" }, NOW);
  assert.equal(joined.mail, full.mail);
  assert.equal(joined.members[1].pendingEmail, "leo@example.com");
});

test("a confirmation link only confirms the address it was sent to", () => {
  const before = home({ members: [{ id: "m-1", name: "Leo", order: 1, email: "old@example.com", emailAlerts: false }] });
  const first = requestEmail(before, "m-1", "Leo@example.com", NOW);
  assert.equal(first.members[0].email, "old@example.com"); // still used until the new one is confirmed
  const second = requestEmail(first, "m-1", "other@example.com", NOW);
  assert.throws(() => confirmEmail(second, "m-1", emailCode("leo@example.com")), code("not_found"));
  const done = confirmEmail(second, "m-1", emailCode("other@example.com"));
  assert.deepEqual(done.members, [{ id: "m-1", name: "Leo", order: 1, email: "other@example.com", emailAlerts: true }]);
  assert.equal(confirmEmail(done, "m-1", emailCode("other@example.com")), done);
  // A pending copy of the confirmed address, saved earlier, is cleared too.
  const stuck = home({ members: [{ ...done.members[0], emailAlerts: false, pendingEmail: "other@example.com" }] });
  assert.deepEqual(confirmEmail(stuck, "m-1", emailCode("other@example.com")).members, done.members);
  assert.throws(() => requestEmail(home(), "owner", "x@example.com", NOW), code("ring_email"));
});

test("emails to strangers only carry names that look like names", () => {
  const link = "https://doorcheck.test/#/join?t=x";
  const text = (owner, parent = "Mom") => inviteEmail({ owner, parent, link }).text;
  for (const name of ["Priya", "Mary Ann", "O'Neil", "José", "Anne-Marie", "J. R.", "李雷"]) {
    assert.ok(text(name).startsWith(`${name} wants you`), name);
  }
  for (const name of ["Refund: evil.example/pay", "evil.example", "Call 555 0100", "http://x", "a@b"]) {
    assert.ok(text(name).startsWith("Someone in your family wants you"), name);
    assert.ok(!text("Priya", name).includes(name) && !confirmEmailMessage({ parent: name, link }).text.includes(name), name);
  }
});

test("an order has to name everyone once", () => {
  const household = home({ members: ["a", "b", "c"].map((id, i) => ({ id, order: i + 1 })) });
  assert.deepEqual(reorderMembers(household, ["c", "a", "b"]).members, [
    { id: "c", order: 1 },
    { id: "a", order: 2 },
    { id: "b", order: 3 },
  ]);
  for (const ids of [["a", "b"], ["a", "b", "b"], ["a", "b", "x"], ["a", "b", "c", "c"], [{}, null, 1]]) {
    assert.throws(() => reorderMembers(household, ids), code("family_changed"));
  }
});

test("a visit keeps its schedule, and skips someone who isn't there anymore", () => {
  const members = [{ id: "a", order: 1 }, { id: "b", order: 2 }, { id: "c", order: 3 }];
  const visit = {
    ...startVisit({ id: "v", householdId: "h", deviceId: "d", ringAt: NOW, classification: { status: "unexpected" } }),
    schedule: alertSchedule(members),
    alerted: ["a"],
  };
  const reversed = members.map((m) => ({ ...m, order: 4 - m.order }));
  assert.deepEqual(dueActions(visit, reversed, { alertEveryone: true }, NOW), []);
  assert.equal(nextDueAt(visit, reversed, { alertEveryone: true }), NOW + 60_000);
  assert.deepEqual(dueActions(visit, [members[0], members[2]], {}, NOW + 60_000), []);
  assert.equal(nextDueAt(visit, [members[0], members[2]], {}), NOW + 120_000);
});

test("each kind of link works only for its own page", () => {
  const key = crypto.randomBytes(32);
  const expiresAt = NOW + DAY;
  const tokens = {
    visit: createVisitToken({ visitId: "v", memberId: "m", expiresAt }, key),
    member: createMemberToken({ householdId: "h", memberId: "m", expiresAt }, key),
    invite: createInviteToken({ householdId: "h", inviteId: "i", emailed: true, expiresAt }, key),
    confirm: createConfirmToken({ householdId: "h", memberId: "m", code: "c", expiresAt }, key),
  };
  const readers = { visit: readVisitToken, member: readMemberToken, invite: readInviteToken, confirm: readConfirmToken };
  for (const [page, read] of Object.entries(readers)) {
    for (const [kind, token] of Object.entries(tokens)) {
      assert.equal(read(token, key, NOW) !== null, page === kind, `${kind} link on the ${page} page`);
      assert.equal(read(token, key, expiresAt), null);
      assert.equal(read(token, crypto.randomBytes(32), NOW), null);
    }
  }
  assert.deepEqual(readInviteToken(tokens.invite, key, NOW), { householdId: "h", inviteId: "i", emailed: true });
});
