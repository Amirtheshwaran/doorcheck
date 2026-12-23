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
    await handleQueuedEvent(JSON.parse(record.body), config);
  }
}
