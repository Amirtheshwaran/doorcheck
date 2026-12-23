import crypto from "crypto";
import { ChangeMessageVisibilityCommand, SQSClient, SendMessageCommand } from "@aws-sdk/client-sqs";

/**
 * Puts verified Ring events on the SQS FIFO queue. The worker
 * (eventWorker.js) handles them, so the webhook can answer Ring right away.
 */

// Give up well inside Ring's 5-second limit. The webhook then answers 500 and
// Ring retries the delivery.
const client = new SQSClient({
  region: process.env.AWS_REGION || "us-east-2",
  maxAttempts: 2,
  // Without throwOnRequestTimeout the SDK only logs a warning and keeps waiting.
  requestHandler: { connectionTimeout: 1000, requestTimeout: 1500, throwOnRequestTimeout: true },
});

const sha256 = (value) => crypto.createHash("sha256").update(value).digest("hex");

/**
 * Events in one group are handled one at a time, in order: per device for
 * device events, per account for everything else. Subscription events have the
 * literal source "subscriptions", which must not become one shared group.
 */
function groupFor(payload) {
  const { source, source_type: sourceType } = payload.data.attributes || {};
  return sourceType === "devices" && source
    ? `device:${source}`
    : `account:${payload.meta?.account_id}`;
}

export async function enqueueEvent(payload) {
  const body = JSON.stringify(payload);
  await client.send(
    new SendMessageCommand({
      QueueUrl: process.env.EVENT_QUEUE_URL,
      MessageBody: body,
      // Hashed because Ring IDs can be longer than SQS's 128-character limit.
      MessageGroupId: sha256(groupFor(payload)),
      MessageDeduplicationId: sha256(payload.meta?.request_id || body),
    })
  );
}

const RETRY_SECONDS = 30;
const MAX_RETRY_SECONDS = 5 * 60;

/**
 * Try a failed event again soon. Otherwise it, and its doorbell's later events,
 * would wait until the queue is sure that the worker isn't still running.
 * `retryAfter` is how many seconds Ring asked us to wait, if it did.
 */
export async function retrySoon(receiptHandle, retryAfter) {
  await client.send(
    new ChangeMessageVisibilityCommand({
      QueueUrl: process.env.EVENT_QUEUE_URL,
      ReceiptHandle: receiptHandle,
      VisibilityTimeout: Math.min(Math.max(RETRY_SECONDS, Math.ceil(Number(retryAfter)) || 0), MAX_RETRY_SECONDS),
    })
  );
}
