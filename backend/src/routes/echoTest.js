import crypto from "crypto";
import express from "express";
import { verifySession } from "../crypto.js";
import { getClaimedToken } from "../db.js";
import {
  createVisitToken,
  memberSetupPath,
  visitLinkKey,
} from "../doorcheck/visitLinks.js";
import { isEmail } from "../doorcheck/household.js";
import { sendEmail } from "../email.js";
import { listDevices, withRingToken } from "../ringClient.js";
import { enqueueEvent } from "../eventQueue.js";
import { SESSION_COOKIE } from "../session.js";
import { messageText } from "../visitFlow.js";
import { getHousehold, putHousehold, recentVisits } from "../visitStore.js";
import { createLogger } from "../logger.js";

const log = createLogger("api/test");

/**
 * Staging only: a pretend Echo for testing visits without the Alexa skill.
 * app.js doesn't add these routes on any other stage.
 *
 *   GET  /api/test/echo       - recent messages to the parent and the family
 *   POST /api/test/household  - { scenario, email } gives the signed-in account a made-up
 *                               family. The email address is Maya's: null removes it, and
 *                               leaving it out keeps the current one.
 *   POST /api/test/setup-link - email Maya her notification setup link
 *   POST /api/test/press      - queue a doorbell press, as if Ring had sent it.
 *                               It comes from the account's first camera, so the photo is real.
 */

const TEST_FAMILY = {
  test: true,
  parent: { name: "Rose", phone: "+12025550143" }, // a number set aside for fiction
  timeZone: "America/New_York",
  hasEcho: false, // like every home in v1 (D-032)
  alertEveryone: false,
  members: [
    { id: "maya", name: "Maya", pronoun: "she", order: 1, expectedAlerts: true },
    { id: "leo", name: "Leo", pronoun: "he", order: 2, expectedAlerts: false },
  ],
};

const SCENARIOS = {
  unexpected: () => ({ windows: [], snoozeUntil: null }),
  expected: () => ({
    windows: [
      { id: "aide", label: "Home aide", type: "weekly", days: [0, 1, 2, 3, 4, 5, 6], start: "00:00", end: "23:59" },
    ],
    snoozeUntil: null,
  }),
  paused: () => ({ windows: [], snoozeUntil: Date.now() + 60 * 60 * 1000 }),
  noPlan: () => ({ windows: [], snoozeUntil: null, planRequired: true }), // plan.js
};

export function echoTestRouter({ clientId, clientSecret }) {
  const router = express.Router();

  router.use("/api/test", (req, res, next) => {
    req.userId = verifySession(req.cookies?.[SESSION_COOKIE]);
    if (!req.userId) return res.status(401).json({ error: "not authenticated" });
    return next();
  });

  router.get("/api/test/echo", async (req, res) => {
    try {
      const household = await getHousehold(req.userId);
      if (!household) return res.json({ scenario: null, messages: [] });
      const key = visitLinkKey();
      const messages = [];
      for (const visit of (await recentVisits(req.userId, 5)).reverse()) {
        const linkFor = (memberId, expiresAt) =>
          `/#/visit?t=${createVisitToken({ visitId: visit.id, memberId, expiresAt }, key)}`;
        visit.timeline.forEach((entry, i) => {
          if (!entry.to) return;
          const name = household.members.find((m) => m.id === entry.to)?.name ?? "Someone who left";
          messages.push({
            id: `${visit.id}#${i}`,
            at: entry.at,
            to: entry.to === "parent" ? "parent" : name,
            text: messageText(entry, visit, household, linkFor),
          });
        });
      }
      messages.sort((a, b) => a.at - b.at); // visits can overlap
      return res.json({
        scenario: household.scenario ?? null,
        parent: household.parent.name,
        messages,
        phones: household.members.map(({ id, name }) => ({ name, link: memberSetupPath(household.id, id) })),
        email: household.test ? household.members[0].email : undefined,
      });
    } catch (err) {
      log.error("could not load messages", { error: err.message });
      return res.status(500).json({ error: "load_failed" });
    }
  });

  router.post("/api/test/household", express.json(), async (req, res) => {
    const { scenario, email } = req.body || {};
    if (!Object.hasOwn(SCENARIOS, scenario)) return res.status(400).json({ error: "invalid_scenario" });
    if (email != null && !isEmail(email)) {
      return res.status(400).json({ error: "invalid_email" });
    }
    try {
      const current = await getHousehold(req.userId);
      if (current && !current.test) return res.status(409).json({ error: "real_household" });
      const mayasEmail = email === undefined ? current?.members[0].email : (email ?? undefined);
      const saved = await putHousehold({
        ...TEST_FAMILY,
        ...SCENARIOS[scenario](),
        members: TEST_FAMILY.members.map((m) => (m.id === "maya" ? { ...m, email: mayasEmail } : m)),
        id: req.userId,
        scenario,
      });
      return saved ? res.json({ scenario }) : res.status(404).json({ error: "not_linked" });
    } catch (err) {
      log.error("could not save test family", { error: err.message });
      return res.status(500).json({ error: "save_failed" });
    }
  });

  router.post("/api/test/setup-link", async (req, res) => {
    try {
      const household = await getHousehold(req.userId);
      const [maya] = household?.test ? household.members : [];
      if (!maya?.email) return res.status(404).json({ error: "no_email" });
      const sent = await sendEmail({
        to: maya.email,
        subject: "Turn on DoorCheck notifications",
        text:
          `Open this link on the phone that should get alerts about ${household.parent.name}'s door:\n\n` +
          `https://${req.get("host")}${memberSetupPath(household.id, maya.id)}\n\nThe link works for 7 days.`,
      });
      return sent ? res.json({ status: "sent" }) : res.status(502).json({ error: "send_failed" });
    } catch (err) {
      log.error("could not send setup link", { error: err.message });
      return res.status(500).json({ error: "send_failed" });
    }
  });

  router.post("/api/test/press", async (req, res) => {
    try {
      const link = await getClaimedToken(req.userId);
      if (!link?.accountId) return res.status(404).json({ error: "not_linked" });
      const [doorbell] = (await getHousehold(req.userId))?.doorbells ?? [];
      const [camera] = doorbell
        ? [doorbell]
        : await withRingToken(req.userId, clientId, clientSecret, listDevices).catch(() => []);
      const now = Date.now();
      await enqueueEvent({
        meta: {
          version: "1.1",
          time: new Date(now).toISOString(),
          request_id: `test-${crypto.randomUUID()}`,
          account_id: link.accountId,
        },
        data: {
          type: "button_press",
          attributes: { source: camera?.id ?? "test-doorbell", source_type: "devices", timestamp: now },
        },
      });
      return res.json({ status: "queued" });
    } catch (err) {
      log.error("could not queue test press", { error: err.message });
      return res.status(500).json({ error: "press_failed" });
    }
  });

  return router;
}
