// Copyright (c) 2026 Amazon
// SPDX-License-Identifier: MIT-0

import express from "express";
import { verifyWebhookSignature } from "../crypto.js";
import {
  isWebhookSeen,
  markWebhookSeen,
  findClaimedTokensByAccountId,
  deleteAccountData,
} from "../db.js";
import { enqueueEvent } from "../eventQueue.js";
import { createLogger } from "../logger.js";

const log = createLogger("webhooks/ring");

const QUEUED_TYPES = new Set([
  "button_press",
  "motion_detected",
  "device_added",
  "device_removed",
  "device_online",
  "device_offline",
  "subscription_activated",
  "subscription_deactivated",
  "app_integration_added",
]);

/**
 * Ring webhook receiver.
 *
 * Requirements from the Ring docs:
 *   - Verify the X-Signature HMAC over the RAW request bytes (use express.raw).
 *   - Respond 200 within 5 seconds.
 *   - Be idempotent: dedupe on meta.request_id (events may arrive more than once).
 *   - Return 5xx for transient errors so Ring retries; 4xx only for permanent failures.
 *
 * Events go on a queue and are handled by the worker (eventWorker.js), which
 * also skips repeated deliveries. The 200 is sent only once the event is safely
 * queued. The one exception is app_integration_removed: deleting a customer's
 * data doesn't wait in line.
 */
export function webhookRouter(config) {
  const { signingKey } = config;
  const router = express.Router();

  // Reachability check. The Ring Developer Portal probes the Webhook URL (a GET)
  // when you register it, to confirm it resolves before saving. Real webhook
  // deliveries are signed POSTs (below); this GET answers the validation probe
  // with 200 so registration doesn't fail with "Unable to validate URL".
  router.get("/webhooks/ring", (_req, res) => res.status(200).json({ status: "ok" }));

  router.post(
    "/webhooks/ring",
    express.raw({ type: "application/json" }),
    async (req, res) => {
      const signature = req.get("X-Signature");
      if (!verifyWebhookSignature(req.body, signature, signingKey)) {
        log.warn("webhook signature verification failed");
        return res.status(401).json({ error: "invalid signature" });
      }

      let payload;
      try {
        payload = JSON.parse(req.body.toString("utf-8"));
      } catch {
        // Signed but not JSON: retrying won't fix it, so answer 4xx.
        log.error("webhook body is not valid JSON");
        return res.status(400).json({ error: "invalid payload" });
      }

      const type = payload?.data?.type;
      try {
        if (type === "app_integration_removed") {
          return res.status(200).json({ status: await handleIntegrationRemoved(payload.meta) });
        }
        if (!QUEUED_TYPES.has(type)) {
          log.warn("unhandled event type", { type });
          return res.status(200).json({ status: "ignored" });
        }
        await enqueueEvent(payload);
        log.info("event queued", { type });
        return res.status(200).json({ status: "queued" });
      } catch (err) {
        // Transient failure: answer 5xx so Ring retries.
        log.error("webhook processing error", { type, error: err.message });
        return res.status(500).json({ error: "processing failed" });
      }
    }
  );

  return router;
}

/**
 * The customer removed DoorCheck in the Ring app. Ring has already revoked
 * this customer's tokens, so don't call Ring APIs. Delete everything we store
 * for them (Ring's docs: clean up immediately; removal is the trigger for
 * data deletion). Their dashboard then shows a "reconnect" message.
 *
 * A repeated delivery is skipped, so it can't delete the data of a customer
 * who has linked again since.
 */
async function handleIntegrationRemoved(meta) {
  const { account_id: accountId, request_id: requestId } = meta || {};
  if (!accountId) {
    log.warn("app_integration_removed without an account id");
    return "ignored";
  }
  if (requestId && (await isWebhookSeen(requestId))) {
    log.info("duplicate removal skipped");
    return "duplicate";
  }
  // Every linked record for this Ring account (there can be more than one if
  // the customer relinked under a different email), plus any unclaimed token.
  const tokens = await findClaimedTokensByAccountId(accountId);
  for (const token of tokens) {
    await deleteAccountData({ userId: token.userId, email: token.ringEmail });
  }
  await deleteAccountData({ accountId }); // unclaimed token, if linking never finished
  if (requestId) await markWebhookSeen(requestId);
  log.info("integration removed; customer data deleted", { linkedRecords: tokens.length });
  return "processed";
}
