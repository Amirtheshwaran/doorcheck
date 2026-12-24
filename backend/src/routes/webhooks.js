// Copyright (c) 2026 Amazon
// SPDX-License-Identifier: MIT-0

import express from "express";
import { verifyWebhookSignature } from "../crypto.js";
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
  "app_integration_removed",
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
 * queued.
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
    express.raw({ type: () => true }), // the signature covers the bytes, whatever they claim to be
    async (req, res) => {
      const signature = req.get("X-Signature");
      if (!Buffer.isBuffer(req.body) || !verifyWebhookSignature(req.body, signature, signingKey)) {
        // Strangers rarely send a signature. If signed events keep failing, our
        // key is probably wrong, and an alarm goes off (doorcheck-stack.ts).
        log.warn("webhook signature verification failed", { signed: Boolean(signature) });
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
