import crypto from "crypto";
import express from "express";
import { verifySession } from "../crypto.js";
import { FamilyError } from "../doorcheck/family.js";
import { visitOutcome, visitWatchers } from "../doorcheck/history.js";
import { OWNER_ID, parentName } from "../doorcheck/household.js";
import { DAY_MS, PHOTO_DAYS, isChanging, photoDays } from "../doorcheck/photoRules.js";
import { memberSetupPath } from "../doorcheck/visitLinks.js";
import { keepPhotosFor, photoLink, photosSince } from "../photoStore.js";
import { SESSION_COOKIE } from "../session.js";
import { getHousehold, updateHousehold, visitsPage } from "../visitStore.js";
import { createLogger } from "../logger.js";
import { changeOwn, handleWith } from "./changes.js";

const log = createLogger("api/settings");
const handle = handleWith(log);

const PAGE_SIZE = 20;
const SHOWN_DAYS = 30;

/**
 * Settings and past visits, for the signed-in account owner only:
 *   GET /api/settings         - { settings }, null until the household is set up
 *   PUT /api/settings/photos  - { days: 7 | 30 }. Choosing 7 deletes older photos right away.
 *   GET /api/past-visits      - the last 30 days, newest first, a page at a time (?after=<next>)
 */
export function settingsRouter() {
  const router = express.Router();

  router.use(["/api/settings", "/api/past-visits"], (req, res, next) => {
    req.userId = verifySession(req.cookies?.[SESSION_COOKIE]);
    if (!req.userId) return res.status(401).json({ error: "not authenticated" });
    res.set("Cache-Control", "no-store");
    return next();
  });

  router.get("/api/settings", handle(async (req, res) => {
    const household = await getOwn(req);
    res.json({ settings: household && view(household) });
  }));

  router.put("/api/settings/photos", express.json(), handle(async (req, res) => {
    const { days } = req.body ?? {};
    if (!PHOTO_DAYS.includes(days)) throw new FamilyError("invalid");

    // One change at a time. Two at once could leave photos marked for the wrong one.
    const id = crypto.randomUUID();
    await changeOwn(req, (h) => {
      const now = Date.now();
      if (isChanging(h, now)) throw new FamilyError("photos_changing");
      return { ...h, photoDays: days, photoChange: { id, startedAt: now } };
    });
    // The new choice is saved first, so a photo that arrives now already follows it.
    const finish = (photoChange) =>
      updateHousehold(req.userId, (h) => (h?.photoChange?.id === id ? { ...h, photoChange } : h));
    try {
      await keepPhotosFor(req.userId, days);
    } catch (err) {
      log.error("photos not changed yet", { error: err.name });
      await finish({ id, startedAt: 0 }).catch(() => {}); // they can try again right away
      throw new FamilyError("photos_unfinished");
    }
    const household = await finish(null);
    if (!household) throw new FamilyError("not_set_up"); // deleted in the meantime
    log.info("photo setting changed", { days });
    res.json({ settings: view(household) });
  }));

  router.get("/api/past-visits", handle(async (req, res) => {
    const { after } = req.query;
    if (after !== undefined && !/^\d{1,15}#[\w-]{1,128}$/.test(after)) throw new FamilyError("invalid");
    const household = await getOwn(req);
    if (!household) return res.json({ visits: null });
    const now = Date.now();
    // Not the pretend Echo's visits from before the real setup (staging only).
    const from = Math.max(now - SHOWN_DAYS * DAY_MS, household.createdAt ?? 0);
    const { visits, next } = await visitsPage(household.id, { from, to: now + 1, after, limit: PAGE_SIZE });
    const stored = visits.length ? await photosSince(household.id, visits.at(-1).firstRingAt) : new Set();
    return res.json({
      parent: parentName(household),
      timeZone: household.timeZone,
      photoDays: photoDays(household),
      visits: await Promise.all(visits.map((v) => pastVisit(v, household, stored, now))),
      next,
    });
  }));

  return router;
}

async function getOwn(req) {
  const household = await getHousehold(req.userId);
  return household && !household.test ? household : null;
}

const view = (household) => ({
  shareUrl: process.env.RING_LISTING_URL || null, // not until Ring approves DoorCheck
  photoDays: photoDays(household),
  photosUnfinished: Boolean(household.photoChange),
  notifyLink: household.members.some((m) => m.id === OWNER_ID) ? memberSetupPath(household.id, OWNER_ID) : null,
});

async function pastVisit(visit, household, stored, now) {
  const { photo, firstRingAt } = visit;
  const isStored = stored.has(photo?.key);
  return {
    at: firstRingAt,
    doorbell: household.doorbells?.length > 1 ? household.doorbells.find((d) => d.id === visit.deviceId)?.name ?? null : null,
    rings: visit.rings,
    isTest: Boolean(visit.isTest),
    outcome: visitOutcome(visit, household, now),
    watchedBy: visitWatchers(visit, household),
    photo: isStored ? await photoLink(photo.key) : null,
    photoDeleted: Boolean(photo?.key) && !isStored,
  };
}
