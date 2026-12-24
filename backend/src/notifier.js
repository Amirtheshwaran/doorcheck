import crypto from "crypto";
import { OWNER_ID, parentName } from "./doorcheck/household.js";
import { alertTitle, familyMessage, pushBody } from "./doorcheck/messages.js";
import { VISIT_LINK_TTL_MS, createVisitToken, visitLinkKey } from "./doorcheck/visitLinks.js";
import { sendEmail } from "./email.js";
import { sendPush } from "./push.js";
import { deletePushSubscription, listPushSubscriptions, updateVisit } from "./visitStore.js";
import { createLogger } from "./logger.js";

const log = createLogger("notifier");

/**
 * Sends the family's messages from a visit's timeline.
 *
 * A message stays on the timeline until it's sent, so nothing is lost if a
 * Lambda dies or a push service is down: the visit timer comes back for it.
 * Before sending, an entry is claimed for a few seconds, so the worker, the
 * timer, and an answer don't send the same one. If a Lambda dies between
 * sending and recording it, the message can go out twice, which is better than
 * not at all.
 *
 * Fields this adds to a timeline entry:
 *   claim    { id, at }           being sent
 *   retryAt  when to try again after a failure
 *   sent     { at, by: ["push", "email"] }, where `at` is when sending began; `by` is empty if the member has
 *            nowhere to be reached
 */

const CLAIM_MS = 20 * 1000;
const MAX_AGE_MS = 5 * 60 * 1000; // stop trying; older alerts would only confuse
export const RETRY_AFTER_MS = 15 * 1000;

const EMAILED = new Set(["FAMILY_ALERT", "FAMILY_LATE", "FAMILY_NO_ANSWER"]);

function isUnsent(entry, visit, now) {
  return (
    Boolean(entry.to) &&
    (!visit.decision || entry.key === "FAMILY_ANSWERED") && // the answer replaces the rest
    entry.to !== "parent" && // Alexa, DC-021
    !entry.sent &&
    now - entry.at < MAX_AGE_MS
  );
}

/** True while the visit has messages that still have to go out. */
export const hasUnsent = (visit, now) => visit.timeline.some((entry) => isUnsent(entry, visit, now));

/** Send what's on the timeline and hasn't gone out. Returns the current visit, or null if it's gone. */
export async function deliver(visit, household, now = Date.now()) {
  if (!hasUnsent(visit, now)) return visit;

  const claimId = crypto.randomUUID();
  const mine = (entry) => entry.claim?.id === claimId;
  const claimed = await updateVisit(visit.id, (v) => {
    const free = (e) =>
      isUnsent(e, v, now) && !(e.claim && now - e.claim.at < CLAIM_MS) && !(e.retryAt > now);
    if (!v.timeline.some(free)) return v;
    return { ...v, timeline: v.timeline.map((e) => (free(e) ? { ...e, claim: { id: claimId, at: now } } : e)) };
  });
  if (!claimed?.timeline.some(mine)) return claimed;

  const results = await Promise.all(
    claimed.timeline.map((entry) => {
      if (!mine(entry)) return null;
      // One message's problem must not lose track of the ones that were sent.
      return send(entry, claimed, household).catch((err) => {
        log.error("message failed", { key: entry.key, error: err.name });
        return null;
      });
    })
  );

  // Someone may have answered while an alert was on its way. The alert can then
  // land on top of the answer, so those members get the answer once more.
  let covered;
  const saved = await updateVisit(visit.id, (v) => {
    covered = new Set();
    if (!v.timeline.some(mine)) return v;
    v.timeline.forEach((entry, i) => {
      if (v.decision && mine(entry) && entry.key !== "FAMILY_ANSWERED" && results[i]?.includes("push")) {
        covered.add(entry.to);
      }
    });
    return {
      ...v,
      timeline: v.timeline.map((entry, i) => {
        if (entry.key === "FAMILY_ANSWERED" && covered.has(entry.to)) {
          const { claim, retryAt, sent, ...again } = entry;
          return again;
        }
        if (!mine(entry)) return entry;
        const { claim, retryAt, ...rest } = entry;
        return results[i]
          ? { ...rest, sent: { at: now, by: results[i] } }
          : { ...rest, retryAt: now + RETRY_AFTER_MS };
      }),
    };
  });
  return covered.size ? deliver(saved, household, now) : saved;
}

/** Later alerts wait on purpose, so only the first shows how fast we are. */
const isFirstAlert = ({ key, to }, { receivedAt, schedule }) =>
  Boolean(receivedAt) &&
  (key === "FAMILY_ALERT" || key === "FAMILY_LATE") &&
  schedule.some((s) => s.memberId === to && s.afterMs === 0);

/** Send one entry by every channel it uses. Returns the ones that worked, or null if all failed. */
async function send(entry, visit, household) {
  const member = household.members.find((m) => m.id === entry.to);
  if (!member) return [];

  const channels = [];
  const token = createVisitToken(
    { visitId: visit.id, memberId: member.id, expiresAt: entry.at + VISIT_LINK_TTL_MS },
    visitLinkKey()
  );
  const path = `/#/visit?t=${token}`;
  const fields = messageFields(visit, household);
  const title = alertTitle(entry.key, fields);

  // Email shouldn't wait for, or fail with, a problem looking up phones.
  const subscriptions = await listPushSubscriptions(household.id, member.id).catch((err) => {
    log.error("could not look up phones", { error: err.name });
    return null;
  });
  if (!subscriptions) channels.push(false);
  for (const subscription of subscriptions ?? []) {
    channels.push(
      pushTo(household.id, subscription, { title, body: pushBody(entry.key, fields), tag: visit.timerId, url: path })
    );
  }
  if (EMAILED.has(entry.key) && member.email && member.emailAlerts !== false) {
    if (!process.env.PUBLIC_URL) throw new Error("PUBLIC_URL is not set");
    const text = familyMessage(entry.key, { ...fields, link: process.env.PUBLIC_URL + path });
    channels.push(sendEmail({ to: member.email, subject: title, text }).then((ok) => ok && "email"));
  }

  const results = await Promise.all(channels);
  const worked = [...new Set(results.filter((r) => r === "push" || r === "email"))];
  // Subscriptions that turned out to be gone count as nowhere to send.
  const failed = results.some((r) => r === false);
  log.info(worked.length ? "message sent" : failed ? "message not sent" : "member has no way to be reached", {
    key: entry.key,
    by: worked,
    ring_to_send_ms: Date.now() - visit.firstRingAt,
    ...(isFirstAlert(entry, visit) && { webhook_to_family_alert_ms: Date.now() - visit.receivedAt }),
  });
  return worked.length || !failed ? worked : null;
}

const NEWS_TTL_SECONDS = 7 * 24 * 60 * 60; // it's only sent once, so it waits for phones that are off

/**
 * Send one member news that isn't about a visit, on every channel they have:
 * { title, body, tag, text }. It ignores their alert settings, so keep it for
 * things they must know. Returns false if they should have got it and didn't.
 */
export async function notifyMember(householdId, member, { title, body, tag, text }) {
  const channels = [];
  try {
    for (const subscription of await listPushSubscriptions(householdId, member.id)) {
      channels.push(pushTo(householdId, subscription, { title, body, tag, url: null }, NEWS_TTL_SECONDS));
    }
  } catch (err) {
    log.error("could not look up phones", { error: err.name });
    channels.push(false);
  }
  if (member.email) channels.push(sendEmail({ to: member.email, subject: title, text }));
  const results = await Promise.all(channels);
  return results.some((r) => r === "push" || r === true) || !results.includes(false);
}

/** Push to one browser, forgetting it if it has unsubscribed. Returns "push", "gone", or false. */
async function pushTo(householdId, subscription, notification, ttl) {
  const result = await sendPush(subscription, notification, ttl);
  if (result === "gone") {
    // If this fails, the next alert finds it gone again.
    await deletePushSubscription(householdId, subscription.memberId, subscription.endpoint).catch((err) =>
      log.error("could not forget a phone", { error: err.name })
    );
  }
  return result === "sent" ? "push" : result === "gone" && "gone";
}

/** What the family messages need to know about a visit. */
export function messageFields(visit, household) {
  return {
    parent: parentName(household),
    parentNotTold: !household.hasEcho,
    at: visit.firstRingAt,
    timeZone: household.timeZone,
    windowLabel: visit.windowLabel,
    member: household.members.find((m) => m.id === visit.decision?.memberId)?.name ?? "Someone",
    decision: visit.decision?.value,
    isTest: Boolean(visit.isTest),
    owner: household.members.find((m) => m.id === OWNER_ID)?.name ?? "your family",
  };
}
