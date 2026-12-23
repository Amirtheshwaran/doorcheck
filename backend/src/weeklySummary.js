import { listClaimedLinks } from "./db.js";
import { summaryEmail, weekToSend } from "./doorcheck/summary.js";
import { memberSetupPath } from "./doorcheck/visitLinks.js";
import { sendEmail } from "./email.js";
import { checkPause } from "./plan.js";
import { createLogger } from "./logger.js";
import { claimSummary, getHousehold, releaseSummary, visitsBetween } from "./visitStore.js";

const log = createLogger("weekly");

const AT_ONCE = 4;

// Checking a plan can renew a Ring token. Never start one that might be cut
// off: Ring may already have replaced the token, and the new one would be lost.
const TIME_NEEDED_MS = 90_000;

/**
 * Send the weekly summary to every home where it's Sunday evening. It runs every
 * hour, so an email that fails goes out on a later run, until midnight there.
 * Each member is claimed first, so the next run doesn't send it again. Only if
 * SES accepts an email and its reply is lost can someone get the same week twice.
 */
export async function sendWeeklySummaries(now = Date.now(), config = {}, { timeLeft = () => Infinity } = {}) {
  if (!process.env.PUBLIC_URL) throw new Error("PUBLIC_URL is not set");
  const links = await listClaimedLinks();
  const count = { sent: 0, failed: 0, alreadySent: 0 };
  let next = 0;

  async function work() {
    while (next < links.length && timeLeft() > TIME_NEEDED_MS) {
      const { userId } = links[next++];
      try {
        await sendTo(userId, now, count, config);
      } catch (err) {
        // One home's problem must not stop the others.
        count.failed += 1;
        log.error("summary failed", { error: err.name });
      }
    }
  }
  await Promise.all(Array.from({ length: AT_ONCE }, work));
  log.info("weekly summaries finished", count);
  return count;
}

async function sendTo(householdId, now, count, config) {
  const household = await getHousehold(householdId);
  const week = household && weekToSend(household.timeZone, now);
  if (!week || household.createdAt >= week.to) return; // set up after the week ended
  const readers = household.members.filter((m) => m.email && m.weeklySummary !== false);
  if (!readers.length) return;
  if ((await checkPause(householdId, config, { household })).paused) return;
  const visits = await visitsBetween(householdId, week.from, week.to);

  for (const member of readers) {
    const link = process.env.PUBLIC_URL + memberSetupPath(householdId, member.id);
    // Written before the claim, so a problem here can't use it up.
    const message = summaryEmail({ household, visits, week, link, now });
    if (!(await claimSummary(householdId, week.date, member.id))) {
      count.alreadySent += 1;
      continue;
    }
    const sent = await sendEmail({ to: member.email, ...message });
    count[sent ? "sent" : "failed"] += 1;
    if (!sent) await releaseSummary(householdId, week.date, member.id);
  }
}
