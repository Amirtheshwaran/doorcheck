import crypto from "crypto";
import { sendNotification } from "web-push";
import { createLogger } from "./logger.js";

const log = createLogger("push");

/**
 * Web push: sends a notification to one browser.
 *
 * VAPID_PRIVATE_KEY signs every push, so only this stage can use the
 * subscriptions it collected. Changing the key turns off notifications for
 * everyone until they turn them on again.
 */

const ALERT_TTL_SECONDS = 10 * 60; // a phone that's off for longer doesn't need the alert
const TIMEOUT_MS = 5000;

// Push services ask for a contact page or address. This one isn't personal.
const CONTACT = "https://github.com/Amirtheshwaran/doorcheck";

// We send requests to whatever address a browser gives us, so only accept the
// push services that browsers actually use.
const PUSH_HOSTS = [
  /^fcm\.googleapis\.com$/, // Chrome, Edge on Android, Samsung Internet
  /^updates\.push\.services\.mozilla\.com$/,
  /^web\.push\.apple\.com$/,
  /^[a-z0-9-]+\.notify\.windows\.com$/, // Edge on Windows
];

/** Encrypts and sends. An object so tests can swap out `send`. */
export const pushService = { send: sendNotification };

const base64urlBytes = (value) => (typeof value === "string" ? Buffer.from(value, "base64url").length : 0);

/** Check a subscription from the browser. Returns only the fields we need, or null. */
export function cleanSubscription(input) {
  const { endpoint, keys } = input ?? {};
  if (typeof endpoint !== "string" || endpoint.length > 1000) return null;
  let url;
  try {
    url = new URL(endpoint);
  } catch {
    return null;
  }
  const { protocol, hostname, port, username, password } = url;
  if (protocol !== "https:" || port || username || password) return null;
  if (!PUSH_HOSTS.some((host) => host.test(hostname))) return null;
  if (base64urlBytes(keys?.p256dh) !== 65 || base64urlBytes(keys?.auth) !== 16) return null;
  return { endpoint: url.href, keys: { p256dh: keys.p256dh, auth: keys.auth } };
}

/** The public half of VAPID_PRIVATE_KEY, which browsers need to subscribe. */
export function vapidPublicKey(privateKey = process.env.VAPID_PRIVATE_KEY) {
  const ecdh = crypto.createECDH("prime256v1");
  ecdh.setPrivateKey(Buffer.from(privateKey, "base64url"));
  return ecdh.getPublicKey().toString("base64url");
}

/**
 * Send a notification: { title, body, tag, url }. The push service keeps trying
 * for `ttl` seconds if the phone is off. Returns "sent", "gone" (the
 * browser unsubscribed, so delete the subscription), or "failed".
 */
export async function sendPush({ endpoint, keys }, notification, ttl = ALERT_TTL_SECONDS) {
  try {
    await pushService.send({ endpoint, keys }, JSON.stringify(notification), {
      vapidDetails: {
        subject: CONTACT,
        publicKey: vapidPublicKey(),
        privateKey: process.env.VAPID_PRIVATE_KEY,
      },
      TTL: ttl,
      urgency: "high",
      timeout: TIMEOUT_MS,
    });
    return "sent";
  } catch (err) {
    if (err.statusCode === 404 || err.statusCode === 410) return "gone";
    // The message can include the subscription's address, so leave it out.
    log.error("push failed", { error: err.name, status: err.statusCode });
    return "failed";
  }
}
