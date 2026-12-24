import { parentName } from "./household.js";
import { parseClock, formatClockTime, localParts, nextDate, zonedTimeToEpoch } from "./time.js";
import { isOver } from "./visits.js";

/**
 * The weekly summary email (docs/PRODUCT_SPEC.md 4.9), as pure functions. A
 * week runs from Sunday 6 PM to Sunday 6 PM on the clock at the parent's home.
 * It goes out half an hour later, when every visit in it is over.
 */

const WEEK_ENDS = 18 * 60; // minutes after midnight
const SEND_AT = WEEK_ENDS + 30;
const DAYS = 7;
const MAX_LISTED = 5;

const TIPS = [
  () => "Scammers sometimes send a courier to collect cash or gold. A real bank, government office, or tech company never will.",
  (parent) => `If a caller says to keep something secret from family, it's a scam. Remind ${parent} they can always call you first.`,
  () => "A scammer may say a courier will give a password at the door. No real bank or agency works that way.",
  () => "No bank or agency will ask you to move money to keep it safe. Hang up, then call the number on the back of the card.",
];

const addDays = (date, days) => {
  const day = new Date(`${date}T00:00:00Z`);
  day.setUTCDate(day.getUTCDate() + days);
  return day.toISOString().slice(0, 10);
};

/** The week to report on if it's time to send, which is Sunday from 6:30 PM to midnight. Otherwise null. */
export function weekToSend(timeZone, now) {
  const { date, weekday, minutes } = localParts(now, timeZone);
  if (weekday !== 0 || minutes < SEND_AT) return null;
  return {
    date,
    from: zonedTimeToEpoch(addDays(date, -DAYS), WEEK_ENDS, timeZone),
    to: zonedTimeToEpoch(date, WEEK_ENDS, timeZone),
  };
}

/** Monthly emails go out on the first Sunday of the month. */
export const isMonthly = ({ date }) => Number(date.slice(8)) <= DAYS;

/** Everything since the last monthly email, up to the end of `week`. First Sundays are 4 or 5 weeks apart. */
export function monthToSend(week, timeZone) {
  const weeks = isMonthly({ date: addDays(week.date, -4 * DAYS) }) ? 4 : 5;
  return { ...week, from: zonedTimeToEpoch(addDays(week.date, -weeks * DAYS), WEEK_ENDS, timeZone), weeks };
}

const plural = (n, word) => `${n} ${word}${n === 1 ? "" : "s"}`;

function median(numbers) {
  const sorted = [...numbers].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2;
}

function duration(ms) {
  const seconds = Math.max(1, Math.round(ms / 1000));
  return seconds < 60 ? plural(seconds, "second") : plural(Math.round(seconds / 60), "minute");
}

/** "Tue, Jan 12" for a "YYYY-MM-DD" date. */
const dayName = (date) =>
  new Intl.DateTimeFormat("en-US", { timeZone: "UTC", weekday: "short", month: "short", day: "numeric" }).format(
    new Date(`${date}T00:00:00Z`)
  );

/** "9:30 AM" for "09:30". */
const clock = (time) => formatClockTime(parseClock(time) * 60 * 1000, "UTC");

/** The numbers for some visits. */
export function weekStats(visits, now) {
  const rings = (status) => visits.filter((v) => !status || v.status === status).reduce((n, v) => n + v.rings, 0);
  const unexpected = visits.filter((v) => v.status === "unexpected");
  const waits = unexpected.filter((v) => v.decision).map((v) => v.decision.at - v.firstRingAt);
  return {
    rings: rings(),
    expected: rings("expected"),
    unexpected: rings("unexpected"),
    paused: rings("snoozed"),
    okToOpen: visits.filter((v) => v.decision?.value === "OK_TO_OPEN").length,
    dontOpen: visits.filter((v) => v.decision?.value === "DONT_OPEN").length,
    medianAnswerMs: waits.length ? median(waits) : null,
    unanswered: unexpected
      .filter((v) => !v.decision && !v.arrivedLate && isOver(v, now))
      .map((v) => v.firstRingAt),
    // Ring told us so late that nobody was alerted, so nobody could have answered.
    tooLate: unexpected.filter((v) => v.arrivedLate).map((v) => v.firstRingAt),
  };
}

/** Visits expected in the seven days after `date`, in order: ["Tue, Jan 12: Home aide, 9:30 AM to 10:30 AM"]. */
export function expectedNextWeek(windows = [], date) {
  const lines = [];
  let day = date;
  for (let i = 0; i < DAYS; i += 1) {
    day = nextDate(day);
    const weekday = new Date(`${day}T00:00:00Z`).getUTCDay();
    windows
      .filter((w) => (w.type === "weekly" ? w.days.includes(weekday) : w.date === day))
      .sort((a, b) => parseClock(a.start) - parseClock(b.start))
      .forEach((w) => lines.push(`${dayName(day)}: ${w.label}, ${clock(w.start)} to ${clock(w.end)}`));
  }
  return lines;
}

/** Times a doorbell was offline during `week`, or still is: ["Front Door: Tue, Jan 12, 2:10 PM to 4:30 PM"]. */
export function offlineTimes({ doorbells = [], timeZone }, outages, week) {
  const day = (at) => dayName(localParts(at, timeZone).date);
  const time = (at) => formatClockTime(at, timeZone);
  return outages
    .filter((o) => !o.until || (o.since < week.to && o.until > week.from))
    .sort((a, b) => a.since - b.since)
    .flatMap(({ deviceId, since, until }) => {
      const doorbell = doorbells.find((d) => d.id === deviceId);
      if (!doorbell) return []; // not watched any more
      const start = `${day(since)}, ${time(since)}`;
      if (!until) return [`${doorbell.name}: since ${start}, and still offline`];
      return [`${doorbell.name}: ${start} to ${day(until) === day(since) ? "" : `${day(until)}, `}${time(until)}`];
    });
}

/** The email: { subject, text }. `link` opens the reader's own alert settings, and `stopLink` only stops this email. */
export function summaryEmail({ household, visits, outages = [], week, link, stopLink, inviteLink, now }) {
  const { timeZone } = household;
  const parent = parentName(household);
  const stats = weekStats(visits.filter((v) => !v.isTest), now);
  const offline = offlineTimes(household, outages, week);
  const stillOffline = outages.some((o) => !o.until && household.doorbells?.some((d) => d.id === o.deviceId));
  const onlyTests = !stats.rings && visits.length > 0;
  const list = (lines) => lines.map((line) => `- ${line}`).join("\n");
  const sections = [];

  const isNew = household.createdAt > week.from;
  const from = dayName(localParts(isNew ? household.createdAt : week.from, timeZone).date);
  sections.push(isNew ? `Since you set up DoorCheck on ${from}` : `${from} to ${dayName(week.date)}`);

  if (stats.rings) {
    sections.push(
      list([
        `${plural(stats.rings, "ring")} in all`,
        `${stats.expected} expected`,
        `${stats.unexpected} unexpected`,
        ...(stats.paused ? [`${stats.paused} while alerts were paused`] : []),
      ])
    );
  } else if (onlyTests) {
    sections.push(`Nobody rang ${parent}'s doorbell, apart from your family's test.`);
  } else {
    const check = offline.length ? "" : " If that seems wrong, check in the Ring app that it's online.";
    sections.push(`DoorCheck didn't get any rings from ${parent}'s doorbell.${check}`);
  }

  if (offline.length) {
    const shown = offline.slice(-MAX_LISTED); // the latest
    const more = offline.length - shown.length;
    const fix = stillOffline ? `\nNobody is alerted until it's back. Check its battery or power, and the Wi-Fi at ${parent}'s home.` : "";
    sections.push(`Doorbell offline\nIf anyone rang at these times, DoorCheck couldn't tell you.\n${list([...(more ? [`${more} earlier`] : []), ...shown])}${fix}`);
  }

  const answers = [
    ...(stats.okToOpen ? [`OK to open: ${plural(stats.okToOpen, "visit")}`] : []),
    ...(stats.dontOpen ? [`Don't open: ${plural(stats.dontOpen, "visit")}`] : []),
    ...(stats.medianAnswerMs == null ? [] : [`Typical time to answer: ${duration(stats.medianAnswerMs)}`]),
  ];
  if (answers.length) sections.push(`Your family's answers\n${list(answers)}`);

  const listTimes = (title, times) => {
    if (!times.length) return;
    const shown = times
      .slice(0, MAX_LISTED)
      .map((at) => `${dayName(localParts(at, timeZone).date)}, ${formatClockTime(at, timeZone)}`);
    const more = times.length - shown.length;
    sections.push(`${title}\n${list([...shown, ...(more ? [`and ${more} more`] : [])])}`);
  };
  listTimes("Nobody answered", stats.unanswered);
  listTimes("We heard about these too late to alert anyone", stats.tooLate);

  const next = expectedNextWeek(household.windows, week.date);
  sections.push(`Expected next week\n${next.length ? list(next) : "No visits planned."}`);

  if (inviteLink) {
    sections.push(`Share the alerts\nYou're the only one who gets alerts from ${parent}'s door. If you can't answer, a brother, sister, or someone else you trust could. Invite them: ${inviteLink}`);
  }

  const weekNumber = Math.floor(Date.parse(`${week.date}T00:00:00Z`) / (DAYS * 24 * 60 * 60 * 1000));
  sections.push(`Stay safe\n${TIPS[weekNumber % TIPS.length](parent)}`);
  sections.push(`Times are on the clock at ${parent}'s home.\nTo change your alerts, or how often you get this email, open this link in the next 7 days: ${link}\nTo stop this email: ${stopLink}\nThese links are only for you, so don't forward this email.`);

  const count = stats.rings ? `${plural(stats.rings, "ring")}, ${stats.unexpected} unexpected` : onlyTests ? "only a test ring" : "no rings";
  return { subject: `${parent}'s door ${week.weeks ? `in the last ${week.weeks} weeks` : "this week"}: ${count}${stillOffline ? ", doorbell offline" : ""}`, text: sections.join("\n\n") };
}
