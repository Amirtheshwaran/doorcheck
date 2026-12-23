import crypto from "crypto";

/**
 * Signed links for family members.
 *
 * An alert text links to a visit page that has to work without signing in,
 * because the family needs to answer in seconds. The link carries a token
 * that names one visit and one family member and expires after 30 minutes:
 *
 *   base64url(JSON { v: visitId, m: memberId, e: expiresAt }) + "." + base64url(HMAC-SHA256)
 *
 * The token proves who is answering. "First answer wins" is enforced where
 * the decision is stored (see visits.js recordDecision), not here.
 */

export const VISIT_LINK_TTL_MS = 30 * 60 * 1000;
export const MEMBER_LINK_TTL_MS = 7 * 24 * 60 * 60 * 1000;
export const STOP_LINK_TTL_MS = 90 * 24 * 60 * 60 * 1000;
export const INVITE_TTL_MS = 7 * 24 * 60 * 60 * 1000;

const MIN_KEY_BYTES = 32;
const DERIVED_KEY_LABEL = "doorcheck-visit-link-key-v1";

function toKey(key) {
  const buf = Buffer.isBuffer(key) ? key : Buffer.from(String(key ?? ""), "utf-8");
  if (buf.length < MIN_KEY_BYTES) {
    throw new Error(`visit link key must be at least ${MIN_KEY_BYTES} bytes`);
  }
  return buf;
}

function sign(payload, key) {
  return crypto.createHmac("sha256", key).update(payload).digest("base64url");
}

function seal(data, key) {
  const payload = Buffer.from(JSON.stringify(data), "utf-8").toString("base64url");
  return `${payload}.${sign(payload, toKey(key))}`;
}

/** The token's contents if the signature matches and it hasn't expired, otherwise null. */
function open(token, key, now) {
  if (typeof token !== "string") return null;
  const parts = token.split(".");
  if (parts.length !== 2 || !parts[0] || !parts[1]) return null;
  const [payload, signature] = parts;

  const expected = Buffer.from(sign(payload, toKey(key)), "utf-8");
  const given = Buffer.from(signature, "utf-8");
  if (expected.length !== given.length || !crypto.timingSafeEqual(expected, given)) return null;

  let data;
  try {
    data = JSON.parse(Buffer.from(payload, "base64url").toString("utf-8"));
  } catch {
    return null;
  }
  return data && Number.isFinite(data.e) && now < data.e ? data : null;
}

/** Create a token for one member to answer one visit. */
export function createVisitToken({ visitId, memberId, expiresAt }, key) {
  if (!visitId || !memberId) throw new Error("visitId and memberId are required");
  if (!Number.isFinite(expiresAt)) throw new Error("expiresAt must be epoch milliseconds");
  return seal({ v: String(visitId), m: String(memberId), e: expiresAt }, key);
}

/**
 * Check a token. Returns { visitId, memberId, expiresAt } when the signature
 * matches and it hasn't expired, otherwise null. Never throws on bad input.
 */
export function readVisitToken(token, key, now = Date.now()) {
  const data = open(token, key, now);
  if (typeof data?.v !== "string" || typeof data.m !== "string") return null;
  return { visitId: data.v, memberId: data.m, expiresAt: data.e };
}

/**
 * Create a token for one member to set up their notifications. It names the
 * household as `h` where a visit token has `v`, so neither works as the other.
 */
export function createMemberToken({ householdId, memberId, expiresAt }, key) {
  if (!householdId || !memberId) throw new Error("householdId and memberId are required");
  if (!Number.isFinite(expiresAt)) throw new Error("expiresAt must be epoch milliseconds");
  return seal({ h: String(householdId), m: String(memberId), e: expiresAt }, key);
}

/** The page where a member turns on their notifications, as a signed path. */
export function memberSetupPath(householdId, memberId) {
  const expiresAt = Date.now() + MEMBER_LINK_TTL_MS;
  return `/#/notify?t=${createMemberToken({ householdId, memberId, expiresAt }, visitLinkKey())}`;
}

/**
 * The page that stops a member's summary emails, as a signed path. It lasts much
 * longer than a setup link and can't do anything else, so the member is `u`.
 */
export function stopSummaryPath(householdId, memberId) {
  const token = seal({ h: householdId, u: memberId, e: Date.now() + STOP_LINK_TTL_MS }, visitLinkKey());
  return `/#/stop-summary?t=${token}`;
}

/** Check a stop token. Returns { householdId, memberId } or null. */
export function readStopToken(token, key, now = Date.now()) {
  const data = open(token, key, now);
  if (typeof data?.h !== "string" || typeof data.u !== "string") return null;
  return { householdId: data.h, memberId: data.u };
}

/** Check a member token. Returns { householdId, memberId, expiresAt } or null. */
export function readMemberToken(token, key, now = Date.now()) {
  const data = open(token, key, now);
  if (typeof data?.h !== "string" || typeof data.m !== "string") return null;
  return { householdId: data.h, memberId: data.m, expiresAt: data.e };
}

/**
 * Create a token to join a family. `emailed` marks the copy we send to the
 * invited address, so using it proves the address is theirs.
 */
export function createInviteToken({ householdId, inviteId, emailed, expiresAt }, key) {
  return seal({ h: householdId, i: inviteId, s: emailed ? "email" : "link", e: expiresAt }, key);
}

/** Check an invite token. Returns { householdId, inviteId, emailed } or null. */
export function readInviteToken(token, key, now = Date.now()) {
  const data = open(token, key, now);
  if (typeof data?.h !== "string" || typeof data.i !== "string") return null;
  return { householdId: data.h, inviteId: data.i, emailed: data.s === "email" };
}

/**
 * Create a token that confirms a member's email address. The member is `p`, not
 * `m`, so whoever gets this email can't use it to change the member's settings.
 */
export function createConfirmToken({ householdId, memberId, code, expiresAt }, key) {
  return seal({ h: householdId, p: memberId, c: code, e: expiresAt }, key);
}

/** Check a confirmation token. Returns { householdId, memberId, code } or null. */
export function readConfirmToken(token, key, now = Date.now()) {
  const data = open(token, key, now);
  if (typeof data?.h !== "string" || typeof data.p !== "string" || typeof data.c !== "string") return null;
  return { householdId: data.h, memberId: data.p, code: data.c };
}

/**
 * The signing key: VISIT_LINK_SIGNING_KEY if set (32+ characters), otherwise
 * derived from RING_CLIENT_SECRET with a fixed label, the same way the session
 * key is. Setting your own key lets you invalidate every open link by changing it.
 */
export function visitLinkKey(env = process.env) {
  if (env.VISIT_LINK_SIGNING_KEY) return toKey(env.VISIT_LINK_SIGNING_KEY);
  if (!env.RING_CLIENT_SECRET) {
    throw new Error("Set VISIT_LINK_SIGNING_KEY, or RING_CLIENT_SECRET so a key can be derived.");
  }
  return crypto.createHmac("sha256", env.RING_CLIENT_SECRET).update(DERIVED_KEY_LABEL).digest();
}
