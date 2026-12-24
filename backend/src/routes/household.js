import express from "express";
import { verifySession } from "../crypto.js";
import { getClaimedToken } from "../db.js";
import { OWNER_ID, applySetup, readSetup, timeZoneForState } from "../doorcheck/household.js";
import { countStep } from "../funnel.js";
import { memberSetupPath } from "../doorcheck/visitLinks.js";
import { listDevices, withRingToken } from "../ringClient.js";
import { SESSION_COOKIE } from "../session.js";
import { getHousehold, updateHousehold } from "../visitStore.js";
import { createLogger } from "../logger.js";
import { sendRingError } from "./ringErrors.js";

const log = createLogger("api/household");

/**
 * Household setup, for the signed-in account owner.
 *
 *   GET /api/household         - what's saved, or { household: null }
 *   PUT /api/household         - save it; 400 invalid_setup lists the fields to fix
 *   GET /api/household/devices - the account's doorbells, and why its other
 *                                devices can't be used
 */
export function householdRouter({ clientId, clientSecret }) {
  const router = express.Router();
  const devicesOf = (userId) =>
    withRingToken(userId, clientId, clientSecret, (auth) => listDevices(auth, { setup: true }));

  router.use("/api/household", (req, res, next) => {
    req.userId = verifySession(req.cookies?.[SESSION_COOKIE]);
    if (!req.userId) return res.status(401).json({ error: "not authenticated" });
    return next();
  });

  router.get("/api/household", async (req, res) => {
    try {
      return res.json({ household: view(await getHousehold(req.userId)) });
    } catch (err) {
      log.error("could not load household", { error: err.name });
      return res.status(500).json({ error: "load_failed" });
    }
  });

  router.get("/api/household/devices", async (req, res) => {
    try {
      const devices = await devicesOf(req.userId);
      return res.json({
        doorbells: devices
          .filter((d) => !problemWith(d))
          .map(({ id, name, online, state }) => ({ id, name, online, timeZone: timeZoneForState(state) })),
        others: devices.filter(problemWith).map((d) => ({ id: d.id, name: d.name, reason: problemWith(d) })),
      });
    } catch (err) {
      return sendRingError(res, err, "devices_failed", log);
    }
  });

  router.put("/api/household", express.json(), async (req, res) => {
    const { setup, errors } = readSetup(req.body);
    const refuse = (fields) => res.status(400).json({ error: "invalid_setup", fields });
    if (Object.keys(errors).length) return refuse(errors);

    let doorbells;
    let email;
    try {
      const link = await getClaimedToken(req.userId);
      if (!link) return res.status(403).json({ error: "relink_required" });
      email = link.ringEmail ?? undefined;

      // Doorbells that are already saved don't need Ring, so the other details
      // can be changed even while Ring or the doorbell is unavailable.
      const saved = real(await getHousehold(req.userId))?.doorbells ?? [];
      const known = new Map(saved.map((d) => [d.id, d]));
      try {
        for (const device of await devicesOf(req.userId)) {
          const { id, name, locationId } = device;
          if (problemWith(device)) known.delete(id);
          else known.set(id, { id, name, locationId });
        }
      } catch (err) {
        if (setup.doorbells.some((id) => !known.has(id))) throw err;
        log.warn("saved without checking doorbells with Ring", { status: err.status });
      }
      doorbells = setup.doorbells.map((id) => known.get(id));
    } catch (err) {
      return sendRingError(res, err, "save_failed", log);
    }
    if (doorbells.includes(undefined)) return refuse({ doorbells: "unavailable" });
    // One household is one home: one parent and one time zone.
    if (new Set(doorbells.map((d) => d.locationId).filter(Boolean)).size > 1) {
      return refuse({ doorbells: "different_homes" });
    }

    try {
      const household = await updateHousehold(req.userId, (current) =>
        applySetup(real(current), setup, { id: req.userId, doorbells, email })
      );
      if (!household) return res.status(403).json({ error: "relink_required" });
      await countStep(req.userId, "setup");
      log.info("household saved", { doorbells: doorbells.length, channel: setup.parent.channel });
      return res.json({ household: view(household) });
    } catch (err) {
      log.error("could not save household", { error: err.name });
      return res.status(500).json({ error: "save_failed" });
    }
  });

  return router;
}

/** Why a device can't be used, or null if it can. */
function problemWith(device) {
  if (!device.isDoorbell) return "no_button";
  return device.encrypted ? "encrypted" : null;
}

// Setup replaces the pretend Echo's made-up family (staging only).
const real = (household) => (household?.test ? null : household);

function view(household) {
  if (!real(household)) return null;
  const { id, parent, timeZone, doorbells, hasEcho, members, snoozeUntil } = household;
  const owner = members.find((m) => m.id === OWNER_ID);
  return {
    parent,
    timeZone,
    hasEcho,
    pausedUntil: snoozeUntil > Date.now() ? snoozeUntil : null,
    doorbells: (doorbells ?? []).map((d) => ({ id: d.id, name: d.name })),
    you: owner && { name: owner.name, pronoun: owner.pronoun, email: owner.email ?? null, emailAlerts: owner.emailAlerts !== false },
    notifyLink: owner && memberSetupPath(id, OWNER_ID),
  };
}
