import crypto from "crypto";
import express from "express";
import { verifySession } from "../crypto.js";
import { FamilyError } from "../doorcheck/family.js";
import { parentName } from "../doorcheck/household.js";
import {
  DEFAULT_QUIET_HOURS,
  MAX_WINDOWS,
  SNOOZE_OPTIONS,
  currentWindows,
  readQuietHours,
  readWindow,
  removeWindow,
  saveWindow,
  snoozeUntil,
} from "../doorcheck/schedule.js";
import { localParts } from "../doorcheck/time.js";
import { SESSION_COOKIE } from "../session.js";
import { getHousehold } from "../visitStore.js";
import { createLogger } from "../logger.js";
import { changeOwn, handleWith } from "./changes.js";

const log = createLogger("api/visitors");
const handle = handleWith(log);

/**
 * When visitors are expected, for the signed-in account owner. Each returns the
 * whole schedule, and each change applies from the next ring:
 *   GET    /api/visitors              - windows, quiet hours, and any pause
 *   POST   /api/visitors/windows      - adds a visitor window
 *   PUT    /api/visitors/windows/:id  - replaces one
 *   DELETE /api/visitors/windows/:id  - removes one
 *   PUT    /api/visitors/quiet-hours  - { start, end }
 *   PUT    /api/visitors/snooze       - { option: "1h" | "4h" | "tomorrow" | null }
 */
export function visitorsRouter() {
  const router = express.Router();
  const json = express.json({ limit: "10kb" });

  router.use("/api/visitors", (req, res, next) => {
    req.userId = verifySession(req.cookies?.[SESSION_COOKIE]);
    if (!req.userId) return res.status(401).json({ error: "not authenticated" });
    return next();
  });

  router.get("/api/visitors", handle(async (req, res) => {
    const household = await getHousehold(req.userId);
    if (!household || household.test) throw new FamilyError("not_set_up");
    res.json(view(household));
  }));

  const write = (id, body, isNew) => (household) => {
    const { window, error } = readWindow(body, household.timeZone, Date.now());
    if (error) throw new FamilyError(error);
    const result = saveWindow(household, { id, ...window }, { isNew, now: Date.now() });
    if (result.error) throw new FamilyError(result.error);
    return result.household;
  };

  router.post("/api/visitors/windows", json, handle(async (req, res) => {
    const household = await changeOwn(req, write(crypto.randomUUID(), req.body, true));
    log.info("visitor window added", { windows: household.windows.length });
    res.status(201).json(view(household));
  }));

  router.put("/api/visitors/windows/:id", json, handle(async (req, res) => {
    res.json(view(await changeOwn(req, write(req.params.id, req.body, false))));
  }));

  router.delete("/api/visitors/windows/:id", handle(async (req, res) => {
    res.json(view(await changeOwn(req, (h) => removeWindow(h, req.params.id))));
  }));

  router.put("/api/visitors/quiet-hours", json, handle(async (req, res) => {
    const quietHours = readQuietHours(req.body);
    if (!quietHours) throw new FamilyError("invalid_times");
    res.json(view(await changeOwn(req, (h) => ({ ...h, quietHours }))));
  }));

  router.put("/api/visitors/snooze", json, handle(async (req, res) => {
    const option = req.body?.option;
    if (option !== null && !SNOOZE_OPTIONS.includes(option)) throw new FamilyError("invalid");
    const household = await changeOwn(req, (h) => ({
      ...h,
      snoozeUntil: option && snoozeUntil(option, Date.now(), h.timeZone),
    }));
    log.info(option ? "alerts paused" : "alerts resumed", { option });
    res.json(view(household));
  }));

  return router;
}

function view(household) {
  const { timeZone, quietHours = DEFAULT_QUIET_HOURS, snoozeUntil: until } = household;
  const now = Date.now();
  return {
    parent: parentName(household),
    timeZone,
    today: localParts(now, timeZone).date,
    maxWindows: MAX_WINDOWS,
    windows: currentWindows(household, now),
    quietHours,
    pausedUntil: until > now ? until : null,
  };
}
