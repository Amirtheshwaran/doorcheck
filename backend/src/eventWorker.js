import { deleteRingAccount, findClaimedTokensByAccountId, isWebhookSeen, markWebhookSeen } from "./db.js";
import { newReference, recordDeletion } from "./deletionLog.js";
import { checkOutage, doorbellAdded, doorbellOffline, doorbellOnline, doorbellRemoved } from "./doorbells.js";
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
 * app_integration_removed means the customer removed DoorCheck in the Ring app.
 * Ring has already revoked their tokens, so it's handled without calling Ring:
 * everything we store for them is deleted. The record of it uses Ring's request ID
 * as the reference, so a retry updates the same record.
 *
 * Log the event type only, never Ring account or device IDs.
 */
export async function handleQueuedEvent(payload, config, receivedAt) {
  const type = payload.data.type;
  // From our own timer (doorbells.js). The webhook doesn't accept this type.
  if (type === "doorbell_check") return checkOutage(payload.timerId, config);

  const requestId = payload.meta?.request_id;
  const accountId = payload.meta?.account_id;

  if (requestId && (await isWebhookSeen(requestId))) {
    log.info("duplicate event skipped", { type });
    return;
  }

  if (type === "app_integration_removed") {
    if (!accountId) {
      log.warn("event dropped, no account id", { type });
      return;
    }
    const removedAt = happenedAt(payload);
    const deleted = await recordDeletion(
      { reference: requestId ?? newReference(), via: "ring", requestedAt: removedAt ?? Date.now() },
      () => deleteRingAccount(accountId, { removedAt })
    );
    if (requestId) await markWebhookSeen(requestId);
    log.info("integration removed, customer data deleted", { linkedRecords: deleted });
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
      if (type === "button_press") await handlePress(userId, payload, Date.now(), config, receivedAt);
      if (type === "motion_detected") await handleMotion(userId, payload);
      if (type.startsWith("subscription_")) await planChanged(userId, config);
      if (type === "device_removed") await doorbellRemoved(userId, payload.data.attributes?.source, config);
      if (type === "device_added") await doorbellAdded(userId, payload.data.attributes?.source, config);
      if (type === "device_offline") await doorbellOffline(userId, payload.data.attributes?.source, happenedAt(payload));
      if (type === "device_online") await doorbellOnline(userId, payload.data.attributes?.source, happenedAt(payload));
      // A doorbell that rings or sees motion isn't offline, whatever Ring said last.
      if (type === "button_press" || type === "motion_detected") {
        await doorbellOnline(userId, payload.data.attributes?.source, happenedAt(payload)).catch((err) =>
          log.error("could not end an outage", { error: err.name })
        );
      }
      // Everything else is only logged.
    })
  );
  const failed = results.find((r) => r.status === "rejected");
  if (failed) throw failed.reason;

  if (requestId) await markWebhookSeen(requestId);
  log.info("event handled", { type });
}

/** When Ring says it happened, in ms, or undefined. A retried delivery can come much later. */
function happenedAt({ meta, data }) {
  const { timestamp } = data.attributes ?? {};
  const at = Number.isFinite(timestamp) ? timestamp : Date.parse(meta?.time);
  return Number.isFinite(at) ? at : undefined;
}
