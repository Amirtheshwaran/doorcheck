import { findClaimedTokensByAccountId, deletePlan, isWebhookSeen, markWebhookSeen, savePlan } from "./db.js";
import { listSubscriptions, withRingToken, RelinkRequiredError } from "./ringClient.js";
import { handleMotion, handlePress } from "./visitFlow.js";
import { createLogger } from "./logger.js";

const log = createLogger("worker/events");

/**
 * Handle one queued Ring event. Throwing puts it back on the queue; after a
 * few failures SQS moves it to the dead-letter queue.
 *
 * The request ID is recorded after the work, not before: if the worker dies
 * halfway, the retry must run instead of looking like a duplicate. That means
 * a handler can run twice for one event, so each one has to be safe to repeat.
 *
 * Log the event type only, never Ring account or device IDs (AGENTS.md).
 */
export async function handleQueuedEvent(payload, config) {
  const type = payload.data.type;
  const requestId = payload.meta?.request_id;
  const accountId = payload.meta?.account_id;

  if (requestId && (await isWebhookSeen(requestId))) {
    log.info("duplicate event skipped", { type });
    return;
  }

  // No linked customer: they removed DoorCheck while this event was waiting,
  // or haven't finished linking yet.
  const customers = accountId ? await findClaimedTokensByAccountId(accountId) : [];
  if (!customers.length) {
    log.info("event dropped, account not linked", { type });
    return;
  }

  for (const { userId } of customers) {
    if (type === "button_press") await handlePress(userId, payload);
    if (type === "motion_detected") await handleMotion(userId, payload);
    if (type.startsWith("subscription_")) await refreshPlan(userId, config);
    // Everything else is only logged for now.
  }

  if (requestId) await markWebhookSeen(requestId);
  log.info("event handled", { type });
}

/**
 * Save the customer's current plan. The event is only a prompt to ask Ring:
 * events can arrive late or out of order, and another subscription may still
 * cover the customer when one ends.
 *
 * If Ring can't be asked, the old plan is deleted, because it may now be wrong.
 * No saved plan means "ask Ring".
 */
async function refreshPlan(userId, { clientId, clientSecret }) {
  try {
    const subscriptions = await withRingToken(userId, clientId, clientSecret, listSubscriptions);
    const saved = await savePlan(userId, subscriptions);
    if (!saved) log.info("plan not saved, customer removed DoorCheck");
  } catch (err) {
    await deletePlan(userId);
    if (!(err instanceof RelinkRequiredError)) throw err;
    log.warn("plan cleared, customer has to link again");
  }
}
