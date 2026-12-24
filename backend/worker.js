import { retrySoon } from "./src/eventQueue.js";
import { handleQueuedEvent } from "./src/eventWorker.js";
import { loadSecrets } from "./src/secrets.js";

// Lambda entry point for the event queue. The stack sends one message at a
// time, so a slow or failing event never holds up another doorbell's.
await loadSecrets();
const config = {
  clientId: process.env.RING_CLIENT_ID,
  clientSecret: process.env.RING_CLIENT_SECRET,
};

export async function handler({ Records }) {
  for (const record of Records) {
    try {
      // When the webhook queued it, so we can measure how long an alert takes.
      const receivedAt = Number(record.attributes?.SentTimestamp) || undefined;
      await handleQueuedEvent(JSON.parse(record.body), config, receivedAt);
    } catch (err) {
      await retrySoon(record.receiptHandle, err.retryAfter).catch(() => {}); // then it's tried again later
      throw err;
    }
  }
}
