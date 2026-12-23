import { test } from "node:test";
import assert from "node:assert/strict";
import {
  createMemberToken,
  createVisitToken,
  readMemberToken,
  readVisitToken,
  visitLinkKey,
  VISIT_LINK_TTL_MS,
} from "../src/doorcheck/visitLinks.js";

const KEY = "k".repeat(40);
const NOW = 1799775720000;
const claim = { visitId: "visit-1", memberId: "member-7", expiresAt: NOW + VISIT_LINK_TTL_MS };

test("a fresh token reads back its visit and member", () => {
  const token = createVisitToken(claim, KEY);
  assert.deepEqual(readVisitToken(token, KEY, NOW), claim);
});

test("tokens stop working when they expire", () => {
  const token = createVisitToken(claim, KEY);
  assert.notEqual(readVisitToken(token, KEY, claim.expiresAt - 1), null);
  assert.equal(readVisitToken(token, KEY, claim.expiresAt), null);
});

test("edited or foreign tokens are rejected", () => {
  const token = createVisitToken(claim, KEY);
  const [payload, signature] = token.split(".");
  const forged = Buffer.from(JSON.stringify({ v: "visit-1", m: "someone-else", e: claim.expiresAt })).toString("base64url");

  assert.equal(readVisitToken(`${forged}.${signature}`, KEY, NOW), null);
  assert.equal(readVisitToken(`${payload}.${signature.slice(0, -2)}xx`, KEY, NOW), null);
  assert.equal(readVisitToken(token, "z".repeat(40), NOW), null);
  for (const junk of ["", "abc", "a.b.c", ".", `${payload}.`, null, 42]) {
    assert.equal(readVisitToken(junk, KEY, NOW), null);
  }
});

test("a setup link can't open a visit, and an alert link can't set up notifications", () => {
  const setup = { householdId: "home-1", memberId: "member-7", expiresAt: NOW + 1000 };
  const token = createMemberToken(setup, KEY);
  assert.deepEqual(readMemberToken(token, KEY, NOW), setup);
  assert.equal(readMemberToken(token, KEY, NOW + 1000), null);
  assert.equal(readVisitToken(token, KEY, NOW), null);
  assert.equal(readMemberToken(createVisitToken(claim, KEY), KEY, NOW), null);
});

test("creating a token needs real inputs and a long key", () => {
  assert.throws(() => createVisitToken({ ...claim, memberId: "" }, KEY), /required/);
  assert.throws(() => createVisitToken({ ...claim, expiresAt: "soon" }, KEY), /epoch milliseconds/);
  assert.throws(() => createVisitToken(claim, "short"), /at least 32 bytes/);
});

test("the signing key comes from VISIT_LINK_SIGNING_KEY or is derived from the Ring secret", () => {
  assert.equal(visitLinkKey({ VISIT_LINK_SIGNING_KEY: KEY }).toString(), KEY);

  const derived = visitLinkKey({ RING_CLIENT_SECRET: "ring-secret" });
  assert.equal(derived.length, 32);
  assert.deepEqual(derived, visitLinkKey({ RING_CLIENT_SECRET: "ring-secret" }));
  assert.notDeepEqual(derived, visitLinkKey({ RING_CLIENT_SECRET: "another-secret" }));

  assert.throws(() => visitLinkKey({}), /Set VISIT_LINK_SIGNING_KEY/);
  assert.throws(() => visitLinkKey({ VISIT_LINK_SIGNING_KEY: "too-short" }), /at least 32 bytes/);
});
