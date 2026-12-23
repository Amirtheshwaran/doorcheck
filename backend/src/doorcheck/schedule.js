import { localParts, parseClock, nextDate, isIsoDate, zonedTimeToEpoch } from "./time.js";

/**
 * Visitor windows, quiet hours, and snooze: everything that decides whether a
 * doorbell press is expected. See docs/PRODUCT_SPEC.md 4.2 and 4.6.
 *
 * A visitor window is a time range, never an identity. DoorCheck doesn't know
 * who rang, only when.
 *
 *   { id, label: "Home aide", type: "weekly", days: [2, 4], start: "09:30", end: "10:30" }
 *   { id, label: "Plumber",   type: "once", date: "2027-01-14", start: "13:00", end: "15:00" }
 *
 * `days` uses 0 = Sunday through 6 = Saturday. When `end` is earlier than
 * `start`, the window runs past midnight into the next day (22:00 to 06:00).
 * `end` is exclusive: a 9:30 to 10:30 window doesn't cover 10:30.
 */

export const MAX_WINDOWS = 20;
export const MAX_LABEL_LENGTH = 40;
export const MAX_NOTE_LENGTH = 200;
export const DEFAULT_QUIET_HOURS = Object.freeze({ start: "21:00", end: "07:00" });
export const SNOOZE_OPTIONS = Object.freeze(["1h", "4h", "tomorrow"]);

/** Problems with one window, as short messages. An empty list means it's valid. */
export function validateWindow(window) {
  if (!window || typeof window !== "object") return ["window must be an object"];
  const errors = [];

  const label = typeof window.label === "string" ? window.label.trim() : "";
  if (!label) errors.push("label is required");
  else if (label.length > MAX_LABEL_LENGTH) {
    errors.push(`label must be ${MAX_LABEL_LENGTH} characters or fewer`);
  }

  const start = parseClock(window.start);
  const end = parseClock(window.end);
  if (Number.isNaN(start)) errors.push("start must be HH:MM (24-hour)");
  if (Number.isNaN(end)) errors.push("end must be HH:MM (24-hour)");
  if (!Number.isNaN(start) && start === end) errors.push("start and end can't be the same time");

  if (window.type === "weekly") {
    const { days } = window;
    if (!Array.isArray(days) || days.length === 0) errors.push("pick at least one day");
    else if (!days.every((d) => Number.isInteger(d) && d >= 0 && d <= 6)) {
      errors.push("days must be 0 (Sunday) to 6 (Saturday)");
    } else if (new Set(days).size !== days.length) errors.push("days can't repeat");
  } else if (window.type === "once") {
    if (!isIsoDate(window.date)) errors.push("date must be a real date in YYYY-MM-DD form");
  } else {
    errors.push('type must be "weekly" or "once"');
  }

  return errors;
}

/** Problems with a household's whole list of windows. */
export function validateWindows(windows) {
  if (!Array.isArray(windows)) return ["windows must be a list"];
  const errors = [];
  if (windows.length > MAX_WINDOWS) errors.push(`no more than ${MAX_WINDOWS} visitor windows`);
  windows.forEach((window, i) => {
    for (const error of validateWindow(window)) errors.push(`window ${i + 1}: ${error}`);
  });
  return errors;
}

/** True once a one-time window is over. Weekly windows never are. */
export function windowEnded(window, timeZone, nowMs) {
  if (window.type !== "once") return false;
  const end = parseClock(window.end);
  const endDate = end < parseClock(window.start) ? nextDate(window.date) : window.date;
  let endsAt = zonedTimeToEpoch(endDate, end, timeZone);
  // When clocks go back, the end time can come around twice. The later one counts.
  const again = localParts(endsAt + 60 * 60 * 1000, timeZone);
  if (again.date === endDate && again.minutes === end) endsAt += 60 * 60 * 1000;
  return endsAt <= nowMs;
}

/** The windows that can still match a ring. */
export const currentWindows = ({ windows = [], timeZone }, nowMs) =>
  windows.filter((w) => !windowEnded(w, timeZone, nowMs));

/** A window from the page: { window } with only the known fields, or { error }. */
export function readWindow(body, timeZone, nowMs) {
  if (validateWindow(body).length) return { error: "invalid_window" };
  const { label, type, days, date, start, end, note = "" } = body;
  if (typeof note !== "string" || note.trim().length > MAX_NOTE_LENGTH) return { error: "invalid_window" };
  const window = {
    label: label.trim().replace(/\s+/g, " "),
    type,
    ...(type === "weekly" ? { days: [...days].sort() } : { date }),
    start,
    end,
    ...(note.trim() ? { note: note.trim() } : {}),
  };
  return windowEnded(window, timeZone, nowMs) ? { error: "window_past" } : { window };
}

/** Add or replace a window, dropping one-time windows that are over: { household } or { error }. */
export function saveWindow(household, window, { isNew, now }) {
  const windows = currentWindows(household, now);
  const at = windows.findIndex((w) => w.id === window.id);
  if (at >= 0) windows[at] = window; // also when our own add is tried again
  else if (!isNew) return { error: "not_found" };
  else if (windows.length >= MAX_WINDOWS) return { error: "windows_full" };
  else windows.push(window);
  return { household: { ...household, windows } };
}

export function removeWindow(household, id) {
  if (!household.windows?.some((w) => w.id === id)) return household;
  return { ...household, windows: household.windows.filter((w) => w.id !== id) };
}

/** Quiet hours from the page, or null if they aren't valid. */
export function readQuietHours(body) {
  const { start, end } = body ?? {};
  const times = [parseClock(start), parseClock(end)];
  return times.some(Number.isNaN) || times[0] === times[1] ? null : { start, end };
}

/** True if the window covers a local moment from `localParts`. */
export function windowCovers(window, local) {
  const start = parseClock(window.start);
  const end = parseClock(window.end);
  if (Number.isNaN(start) || Number.isNaN(end) || start === end) return false;
  const overnight = end < start;

  if (window.type === "weekly") {
    const days = new Set(window.days || []);
    if (!overnight) {
      return days.has(local.weekday) && local.minutes >= start && local.minutes < end;
    }
    const yesterday = (local.weekday + 6) % 7;
    return (
      (days.has(local.weekday) && local.minutes >= start) ||
      (days.has(yesterday) && local.minutes < end)
    );
  }

  if (window.type === "once") {
    if (!overnight) {
      return local.date === window.date && local.minutes >= start && local.minutes < end;
    }
    return (
      (local.date === window.date && local.minutes >= start) ||
      (local.date === nextDate(window.date) && local.minutes < end)
    );
  }

  return false;
}

/** True if a local moment falls in quiet hours (a daily range that may cross midnight). */
export function inQuietHours(quietHours, local) {
  if (!quietHours) return false;
  const start = parseClock(quietHours.start);
  const end = parseClock(quietHours.end);
  if (Number.isNaN(start) || Number.isNaN(end) || start === end) return false;
  return end < start
    ? local.minutes >= start || local.minutes < end
    : local.minutes >= start && local.minutes < end;
}

/**
 * What a doorbell press means for this household, in this order:
 *   1. snoozed: the family paused alerts
 *   2. expected: the ring falls inside a visitor window
 *   3. unexpected: everything else
 * `late` marks rings during quiet hours either way. A window beats quiet
 * hours, so a family can expect a night aide (docs/DECISIONS.md D-014).
 *
 * household: { timeZone, windows, quietHours, snoozeUntil }
 * returns:   { status: "snoozed" | "expected" | "unexpected", late, window }
 */
export function classifyRing(ringAtMs, household) {
  const {
    timeZone,
    windows = [],
    quietHours = DEFAULT_QUIET_HOURS,
    snoozeUntil = null,
  } = household;
  const local = localParts(ringAtMs, timeZone);
  const late = inQuietHours(quietHours, local);

  if (snoozeUntil != null && ringAtMs < snoozeUntil) {
    return { status: "snoozed", late, window: null };
  }
  const window = windows.find((w) => windowCovers(w, local)) || null;
  return { status: window ? "expected" : "unexpected", late, window };
}

/**
 * The visit that's expected now or next, within a week: { label, startsAt }.
 * `startsAt` is null if it's going on now. Null if there isn't one.
 */
export function nextExpected({ windows = [], timeZone }, nowMs) {
  const local = localParts(nowMs, timeZone);
  const current = windows.find((w) => windowCovers(w, local));
  if (current) return { label: current.label, startsAt: null };

  let date = local.date;
  for (let i = 0; i <= 7; i += 1) {
    const weekday = (local.weekday + i) % 7;
    const [first] = windows
      .filter((w) => (w.type === "weekly" ? w.days.includes(weekday) : w.date === date))
      .map((w) => ({ label: w.label, startsAt: zonedTimeToEpoch(date, parseClock(w.start), timeZone) }))
      .filter(({ startsAt }) => startsAt > nowMs)
      .sort((a, b) => a.startsAt - b.startsAt);
    if (first) return first;
    date = nextDate(date);
  }
  return null;
}

/** When a snooze ends: in 1 hour, in 4 hours, or at 8:00 am tomorrow, home time. */
export function snoozeUntil(option, nowMs, timeZone) {
  switch (option) {
    case "1h":
      return nowMs + 60 * 60 * 1000;
    case "4h":
      return nowMs + 4 * 60 * 60 * 1000;
    case "tomorrow": {
      const today = localParts(nowMs, timeZone).date;
      return zonedTimeToEpoch(nextDate(today), 8 * 60, timeZone);
    }
    default:
      throw new Error(`unknown snooze option: ${option}`);
  }
}
