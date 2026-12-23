import { test } from "node:test";
import assert from "node:assert/strict";

// The session key is read when first used, so set it before any test runs.
process.env.SESSION_SECRET = "s".repeat(40);

const {
  computeNonce,
  nonceEquals,
  computeWebhookSignature,
  verifyWebhookSignature,
  hardwareIdFor,
  signSession,
  verifySession,
} = await import("../src/crypto.js");
const { isFreshLinkTime, maskEmail } = await import("../src/routes/accountLinking.js");
const { isRingWhepSessionUrl, describeSessionUrl } = await import("../src/ringClient.js");

const KEY = "test-signing-key-0123456789abcdef";

test("account-link nonce matches an independent HMAC-SHA256 computation", () => {
  // Expected value computed separately with Python's hmac + base64.urlsafe_b64encode.
  assert.equal(
    computeNonce(1765000000000, "acct_42", KEY),
    "P5buqyHu6wpbJouokGzfX4jCSfxHY-2p8337-maGF8w"
  );
  assert.equal(nonceEquals("abc", "abc"), true);
  assert.equal(nonceEquals("abc", "abd"), false);
  assert.equal(nonceEquals("abc", "abcd"), false);
});

test("webhook signatures verify over the raw bytes only", () => {
  const body = Buffer.from('{"meta":{"request_id":"req-1"},"data":{"type":"button_press"}}');
  const signature = "sha256=fe91d98ebfa9ffab88444916e787b530ce40f0ddab855980d47b23c3a68bfd6d";
  assert.equal(computeWebhookSignature(body, KEY), signature);
  assert.equal(verifyWebhookSignature(body, signature, KEY), true);

  const reformatted = Buffer.from(JSON.stringify(JSON.parse(body.toString()), null, 2));
  assert.equal(verifyWebhookSignature(reformatted, signature, KEY), false);
  assert.equal(verifyWebhookSignature(body, signature.toUpperCase(), KEY), false);
  assert.equal(verifyWebhookSignature(body, undefined, KEY), false);
  assert.equal(verifyWebhookSignature(body, signature, "a-different-signing-key-0000000000"), false);
});

test("Hardware_Id is a stable version 5 UUID per name", () => {
  const id = hardwareIdFor("account:acct_42");
  assert.match(id, /^[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  assert.equal(hardwareIdFor("account:acct_42"), id);
  assert.notEqual(hardwareIdFor("account:acct_43"), id);
});

test("session cookies can't be forged or reused after expiry", () => {
  const token = signSession("user-1");
  assert.equal(verifySession(token), "user-1");
  assert.equal(verifySession(token.replace("user-1", "user-2")), null);
  assert.equal(verifySession(signSession("user-1", -1)), null);
  assert.equal(verifySession("not-a-token"), null);
});

test("account-link time must be under 10 minutes old and not in the future", () => {
  const now = Date.now();
  assert.equal(isFreshLinkTime(now), true);
  assert.equal(isFreshLinkTime(now - 9 * 60 * 1000), true);
  assert.equal(isFreshLinkTime(now - 11 * 60 * 1000), false);
  assert.equal(isFreshLinkTime(now + 60 * 1000), false);
  assert.equal(isFreshLinkTime("yesterday"), false);
});

test("emails sent to Ring are masked", () => {
  assert.equal(maskEmail("user@example.com"), "u***r@example.com");
  assert.equal(maskEmail("jo@x.com"), "j***@x.com");
  assert.equal(maskEmail("not-an-email"), "***");
});

test("only Ring WHEP session URLs get a Ring token attached", () => {
  const good = "https://api.amazonvision.com/v1/devices/dev123/media/streaming/whep/sessions/sess456";
  assert.equal(isRingWhepSessionUrl(good), true);
  assert.equal(isRingWhepSessionUrl(`${good}?location=us-east-1`), true);
  for (const bad of [
    "https://evil.example/v1/devices/dev123/media/streaming/whep/sessions/sess456",
    good.replace("https:", "http:"),
    good.replace("https://", "https://user:pass@"),
    `${good}/extra`,
    `${good}#frag`,
    "not a url",
    null,
  ]) {
    assert.equal(isRingWhepSessionUrl(bad), false, String(bad));
  }
  const described = describeSessionUrl(`https://api.amazonvision.com/v1/devices/${"x".repeat(40)}/sessions?token=1`);
  assert.equal(described.path.includes("<40 chars>"), true);
  assert.deepEqual(described.queryKeys, ["token"]);
  assert.equal(
    describeSessionUrl(good.replace("https:", "http:")).path,
    "/v1/devices/<6 chars>/media/streaming/whep/sessions/<7 chars>"
  );
});
