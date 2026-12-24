import express from "express";
import { parentName } from "../doorcheck/household.js";
import { readMemberToken, visitLinkKey } from "../doorcheck/visitLinks.js";
import { cleanSubscription, sendPush, vapidPublicKey } from "../push.js";
import {
  deletePushSubscription,
  deletePushSubscriptions,
  getHousehold,
  listPushSubscriptions,
  putPushSubscription,
} from "../visitStore.js";
import { createLogger } from "../logger.js";
import { memberSettings } from "./family.js";

const log = createLogger("api/notifications");

/**
 * The notification setup page's API. It works without signing in: the signed
 * token from a family member's setup link says who they are.
 *
 *   GET    /api/notifications       - who this link is for, the key browsers need, and whether
 *                                     the browser in X-Push-Endpoint is on for this member,
 *                                     and how many others are.
 *                                     Their other settings are changed in routes/family.js
 *   POST   /api/notifications       - { subscription } turns this browser on and sends a test
 *   DELETE /api/notifications       - { endpoint } turns this browser off.
 *                                     { others: true, endpoint } turns off all the others,
 *                                     such as a lost phone
 */
export function notificationsRouter() {
  const router = express.Router();

  router.use("/api/notifications", express.json({ limit: "10kb" }), async (req, res, next) => {
    const token = readMemberToken(req.get("X-Member-Token"), visitLinkKey());
    if (!token) return res.status(401).json({ error: "link_expired" });
    try {
      req.household = await getHousehold(token.householdId);
      req.member = req.household?.members.find((m) => m.id === token.memberId);
    } catch (err) {
      return fail(res, "could not load household", err);
    }
    if (!req.member) return res.status(404).json({ error: "not_found" });
    return next();
  });

  router.get("/api/notifications", async (req, res) => {
    const endpoint = req.get("X-Push-Endpoint");
    try {
      const browsers = await listPushSubscriptions(req.household.id, req.member.id);
      const others = browsers.filter((b) => b.endpoint !== endpoint).length;
      return res.json({
        member: req.member.name,
        parent: parentName(req.household),
        publicKey: vapidPublicKey(),
        settings: memberSettings(req.member),
        noPlan: req.household.toldPaused === true,
        on: others < browsers.length,
        others,
      });
    } catch (err) {
      return fail(res, "could not check notifications", err);
    }
  });

  router.post("/api/notifications", async (req, res) => {
    const subscription = cleanSubscription(req.body?.subscription);
    if (!subscription) return res.status(400).json({ error: "invalid_subscription" });
    try {
      const saved = await putPushSubscription(req.household.id, req.member.id, subscription);
      // They may have been removed from the family while it was being saved.
      const stillIn = saved && (await getHousehold(req.household.id))?.members.some((m) => m.id === req.member.id);
      if (saved && !stillIn) await deletePushSubscription(req.household.id, req.member.id, subscription.endpoint);
      if (!stillIn) return res.status(404).json({ error: "not_found" });
      const test = await sendPush(subscription, {
        title: "DoorCheck notifications are on",
        body: req.household.toldPaused
          ? "DoorCheck is paused right now. We'll tell you when it's back on."
          : `You'll hear from us when someone rings ${parentName(req.household)}'s doorbell.`,
        tag: "doorcheck-test",
        url: null,
      });
      if (test === "gone") {
        await deletePushSubscription(req.household.id, req.member.id, subscription.endpoint);
        return res.status(400).json({ error: "invalid_subscription" });
      }
      log.info("notifications turned on", { test });
      return res.json({ test });
    } catch (err) {
      return fail(res, "could not turn on notifications", err);
    }
  });

  router.delete("/api/notifications", async (req, res) => {
    const { endpoint, others } = req.body ?? {};
    if (typeof endpoint !== "string" && !(others === true && endpoint === undefined)) {
      return res.status(400).json({ error: "invalid_subscription" });
    }
    try {
      if (others === true) {
        await deletePushSubscriptions(req.household.id, req.member.id, { keep: endpoint });
        log.info("notifications turned off on other browsers");
        return res.json({ status: "off" });
      }
      await deletePushSubscription(req.household.id, req.member.id, endpoint);
      return res.json({ status: "off" });
    } catch (err) {
      return fail(res, "could not turn off notifications", err);
    }
  });

  return router;
}

function fail(res, message, err) {
  log.error(message, { error: err.name });
  return res.status(500).json({ error: "server_error" });
}
