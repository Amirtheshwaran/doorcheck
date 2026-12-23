import { findClaimedTokensByAccountId, isWebhookSeen, markWebhookSeen } from "./db.js";
import { planChanged } from "./plan.js";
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

  // Together, so one household never waits for another's.
  const results = await Promise.allSettled(
    customers.map(async ({ userId }) => {
      if (type === "button_press") await handlePress(userId, payload, Date.now(), config);
      if (type === "motion_detected") await handleMotion(userId, payload);
      if (type.startsWith("subscription_")) await planChanged(userId, config);
      // Everything else is only logged for now.
    })
  );
  const failed = results.find((r) => r.status === "rejected");
  if (failed) throw failed.reason;

  if (requestId) await markWebhookSeen(requestId);
  log.info("event handled", { type });
}
