import { setTimeout as sleep } from "node:timers/promises";
import { listClaimedLinks } from "./db.js";
import { OFFLINE_FOR_MS } from "./doorbells.js";
import { isAlone } from "./doorcheck/family.js";
import { OWNER_ID } from "./doorcheck/household.js";
import { isMonthly, monthToSend, summaryEmail, weekToSend } from "./doorcheck/summary.js";
import { memberSetupPath, stopSummaryPath } from "./doorcheck/visitLinks.js";
import { sendEmail, sendingLimits } from "./email.js";
import { checkPause } from "./plan.js";
import { createLogger } from "./logger.js";
import { claimSummary, getHousehold, getOutage, outagesSince, releaseSummary, visitsBetween } from "./visitStore.js";

const log = createLogger("weekly");

const AT_ONCE = 4;

// Checking a plan can renew a Ring token. Never start one that might be cut
// off: Ring may already have replaced the token, and the new one would be lost.
const TIME_NEEDED_MS = 90_000;
const TIME_TO_SEND_MS = 30_000;

// Doorbell alerts share our SES limits, and they can't wait. So summaries use
// half the speed, and leave a fifth of the day's emails.
const SHARE_OF_SPEED = 0.5;
const KEPT_FOR_ALERTS = 0.2;
const SLOW = { perSecond: 1, perDay: 0, leftToday: Infinity }; // if SES can't tell us its limits

/**
 * Send the summary to every home where it's Sunday evening. Members who chose
 * monthly get theirs on the first Sunday, for the time since the last one. It runs every
 * hour, so an email that fails goes out on a later run, until midnight there.
 * Each member is claimed first, so the next run doesn't send it again. Only if
 * SES accepts an email and its reply is lost can someone get the same week twice.
 * Homes it doesn't get to, for lack of time or emails, are left for later runs.
 */
export async function sendWeeklySummaries(now = Date.now(), config = {}, { timeLeft = () => Infinity } = {}) {
  if (!process.env.PUBLIC_URL) throw new Error("PUBLIC_URL is not set");
  const links = await listClaimedLinks();
  const count = { sent: 0, failed: 0, alreadySent: 0 };
  const pace = pacer(await sendingLimits().catch((err) => {
    log.error("could not read the sending limits", { error: err.name });
    return SLOW;
  }));
  const canSend = () => pace.left() && timeLeft() > TIME_TO_SEND_MS;
  let next = 0;

  async function work() {
    while (next < links.length && pace.left() && timeLeft() > TIME_NEEDED_MS) {
      const { userId } = links[next++];
      try {
        await sendTo(userId, { now, count, config, pace, canSend });
      } catch (err) {
        // One home's problem must not stop the others.
        count.failed += 1;
        log.error("summary failed", { error: err.name });
      }
    }
  }
  await Promise.all(Array.from({ length: AT_ONCE }, work));
  log.info("weekly summaries finished", count);
  if (next < links.length || !pace.left()) log.warn("weekly summaries left for later", { homesNotChecked: links.length - next });
  return count;
}

/** Shares out the sending limits: `turn` waits until the next email may go. */
function pacer({ perSecond, perDay, leftToday }) {
  const gap = 1000 / (perSecond * SHARE_OF_SPEED);
  let left = Math.floor(leftToday - perDay * KEPT_FOR_ALERTS);
  let nextAt = 0;
  return {
    left: () => left > 0,
    async turn() {
      left -= 1;
      const at = Math.max(Date.now(), nextAt);
      nextAt = at + gap;
      await sleep(at - Date.now());
    },
  };
}

/** Outages that ended at `from` or later, and those still going on, which have no `until`. */
async function longOutages({ id, doorbells = [] }, from, now) {
  const [over, current] = await Promise.all([
    outagesSince(id, from),
    Promise.all(doorbells.map((d) => getOutage(id, d.id))),
  ]);
  return [...over, ...current.filter((o) => o && now - o.since >= OFFLINE_FOR_MS)];
}

async function sendTo(householdId, { now, count, config, pace, canSend }) {
  const household = await getHousehold(householdId);
  const week = household && weekToSend(household.timeZone, now);
  if (!week || household.createdAt >= week.to) return; // set up after the week ended
  const readers = household.members.filter(
    (m) => m.email && m.weeklySummary !== false && (m.weeklySummary !== "monthly" || isMonthly(week))
  );
  if (!readers.length) return;
  if ((await checkPause(householdId, config, { household })).paused) return;
  const month = monthToSend(week, household.timeZone);
  const isForMonth = (member) => member.weeklySummary === "monthly";
  const from = readers.some(isForMonth) ? month.from : week.from;
  const [visits, outages] = await Promise.all([
    visitsBetween(householdId, from, week.to),
    longOutages(household, from, now),
  ]);

  for (const member of readers) {
    if (!canSend()) return;
    const link = process.env.PUBLIC_URL + memberSetupPath(householdId, member.id);
    // Written before the claim, so a problem here can't use it up.
    const stopLink = process.env.PUBLIC_URL + stopSummaryPath(householdId, member.id);
    const period = isForMonth(member) ? month : week;
    const inPeriod = visits.filter((v) => v.firstRingAt >= period.from);
    const inviteLink = member.id === OWNER_ID && isAlone(household, now) ? `${process.env.PUBLIC_URL}/#/family` : null;
    const message = summaryEmail({ household, visits: inPeriod, outages, week: period, link, stopLink, inviteLink, now });
    if (!(await claimSummary(householdId, week.date, member.id))) {
      count.alreadySent += 1;
      continue;
    }
    await pace.turn(); // after the claim, so members who have theirs don't slow a later run
    const sent = await sendEmail({ to: member.email, ...message });
    count[sent ? "sent" : "failed"] += 1;
    if (!sent) await releaseSummary(householdId, week.date, member.id);
  }
}
