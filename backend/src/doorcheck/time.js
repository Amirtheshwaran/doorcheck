/**
 * Wall-clock helpers.
 *
 * Visitor windows and quiet hours are set in the household's local time, so
 * every check converts the ring time into that time zone first. Going through
 * Intl means daylight saving never shifts a window: "9:30 to 10:30" stays 9:30
 * to 10:30 on the clock all year.
 */

const WEEKDAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
const partsFormatters = new Map();

function partsFormatter(timeZone) {
  let formatter = partsFormatters.get(timeZone);
  if (!formatter) {
    formatter = new Intl.DateTimeFormat("en-US", {
      timeZone,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      weekday: "short",
      hour: "2-digit",
      minute: "2-digit",
      hourCycle: "h23",
    });
    partsFormatters.set(timeZone, formatter);
  }
  return formatter;
}

/**
 * Local calendar parts for an instant.
 * Returns { date: "YYYY-MM-DD", weekday: 0-6 (Sunday = 0), minutes: 0-1439 }.
 */
export function localParts(epochMs, timeZone) {
  const parts = {};
  for (const part of partsFormatter(timeZone).formatToParts(new Date(epochMs))) {
    parts[part.type] = part.value;
  }
  const hour = Number(parts.hour) % 24; // some engines print midnight as "24"
  return {
    date: `${parts.year}-${parts.month}-${parts.day}`,
    weekday: WEEKDAYS.indexOf(parts.weekday),
    minutes: hour * 60 + Number(parts.minute),
  };
}

/** "HH:MM" (24-hour) to minutes after midnight, or NaN if it isn't a valid time. */
export function parseClock(value) {
  const match = /^([01]\d|2[0-3]):([0-5]\d)$/.exec(String(value));
  return match ? Number(match[1]) * 60 + Number(match[2]) : NaN;
}

/** The calendar day after "YYYY-MM-DD". */
export function nextDate(date) {
  const day = new Date(`${date}T00:00:00Z`);
  day.setUTCDate(day.getUTCDate() + 1);
  return day.toISOString().slice(0, 10);
}

/** True for a real "YYYY-MM-DD" date (rejects 2027-02-30). */
export function isIsoDate(value) {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const day = new Date(`${value}T00:00:00Z`);
  return !Number.isNaN(day.getTime()) && day.toISOString().slice(0, 10) === value;
}

/** True if Intl knows the time zone name, like "America/New_York". */
export function isValidTimeZone(timeZone) {
  if (typeof timeZone !== "string" || !timeZone) return false;
  try {
    new Intl.DateTimeFormat("en-US", { timeZone });
    return true;
  } catch {
    return false;
  }
}

/**
 * The instant when the clock in `timeZone` reads `minutes` after midnight on
 * `date`. Used for "snooze until 8 am tomorrow". Times that don't exist on
 * the clock (the hour skipped when daylight saving starts) resolve to the
 * nearest valid instant.
 */
export function zonedTimeToEpoch(date, minutes, timeZone) {
  const [year, month, day] = date.split("-").map(Number);
  const target = Date.UTC(year, month - 1, day, Math.floor(minutes / 60), minutes % 60);
  let guess = target;
  for (let i = 0; i < 3; i += 1) {
    const local = localParts(guess, timeZone);
    const [ly, lm, ld] = local.date.split("-").map(Number);
    const shownAsUtc = Date.UTC(ly, lm - 1, ld, Math.floor(local.minutes / 60), local.minutes % 60);
    const drift = target - shownAsUtc;
    if (drift === 0) break;
    guess += drift;
  }
  return guess;
}

/** "9:42 AM" in the household's time zone, for messages. */
export function formatClockTime(epochMs, timeZone) {
  // Newer ICU versions put a narrow no-break space before AM/PM. Texts and
  // text-to-speech handle a plain space better.
  return new Intl.DateTimeFormat("en-US", { timeZone, hour: "numeric", minute: "2-digit" })
    .format(new Date(epochMs))
    .replace(/[\u202f\u00a0]/g, " ");
}
