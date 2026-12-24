import { getClaimedToken, listClaimedLinks } from "./db.js";
import { OWNER_ID, parentName } from "./doorcheck/household.js";
import { linkLostMessage } from "./doorcheck/messages.js";
import { notifyMember } from "./notifier.js";
import { getValidToken } from "./ringClient.js";
import { getHousehold, updateHousehold } from "./visitStore.js";
import { createLogger } from "./logger.js";

const log = createLogger("renewal");

const AT_ONCE = 4;
const DAY_MS = 24 * 60 * 60 * 1000;
// Never start a renewal that might be cut off: Ring would replace the refresh
// token and the new one would be lost. This covers the wait for another
// refresh, the call to Ring, and saving the result.
const TIME_NEEDED_MS = 80_000;
const TIME_TO_TELL_MS = 30_000;

/**
 * Renew every customer's Ring link. A refresh token lapses after about 30 days
 * without use, and then the customer has to add DoorCheck again in the Ring app.
 *
 * Links go oldest first, so if a run is cut short, the ones closest to lapsing
 * are done. A link renewed in the last few hours is left alone, because
 * `getValidToken` only refreshes an access token that's about to expire.
 *
 * Throws if any link still needs renewing, so the run is tried again. A link
 * Ring rejected isn't one of those: only the customer can fix it. But if Ring
 * rejects links and renews none, our own client secret may be wrong. Ring gives
 * the same answer for both, so that run fails too, and no owner is told.
 */
export async function renewLinks({ clientId, clientSecret }, { timeLeft = () => Infinity } = {}) {
  const links = (await listClaimedLinks()).sort((a, b) => (a.createdAt ?? 0) - (b.createdAt ?? 0));
  const count = { renewed: 0, current: 0, rejected: 0, failed: 0 };
  let next = 0;
  let rateLimited = false;
  const lost = [];

  async function work() {
    while (next < links.length && !rateLimited && timeLeft() > TIME_NEEDED_MS) {
      const { userId, createdAt } = links[next++];
      try {
        const { refreshed } = await getValidToken(userId, clientId, clientSecret);
        count[refreshed ? "renewed" : "current"] += 1;
      } catch (err) {
        const rejected = err.code === "relink_required";
        count[rejected ? "rejected" : "failed"] += 1;
        if (rejected) lost.push({ userId, createdAt });
        if (err.status === 429) rateLimited = true;
        // The days show how close it is to lapsing. No customer or account ID.
        log.warn(rejected ? "link rejected" : "link not renewed", {
          error: err.name,
          status: err.status,
          daysSinceRenewed: createdAt ? Math.floor((Date.now() - createdAt) / DAY_MS) : null,
        });
      }
    }
  }
  await Promise.all(Array.from({ length: AT_ONCE }, work));

  // Ring renewed others in this run, so our secret works and these are really gone.
  if (count.renewed) {
    for (const link of lost) {
      if (timeLeft() < TIME_TO_TELL_MS) break; // tomorrow's run tells the rest
      await tellOwner(link).catch((err) => log.error("owner not told about a lost link", { error: err.name }));
    }
  }

  const summary = { links: links.length, ...count, notReached: links.length - next };
  if (count.failed || summary.notReached) {
    log.error("renewal incomplete", summary);
    throw new Error("Some Ring links weren't renewed");
  }
  if (count.rejected && !count.renewed) {
    log.error("renewal incomplete, Ring rejected every link: check the client ID and secret", summary);
    throw new Error("Ring rejected every link");
  }
  log.info("renewal finished", summary);
  return summary;
}

/**
 * Tell the owner once that Ring rejected their link, because nobody is alerted
 * until they add DoorCheck again. `linkLost` on the household is the last renewal
 * of the link they were told about, so a new link that's lost later is news again.
 */
async function tellOwner({ userId, createdAt = 0 }) {
  const household = await getHousehold(userId);
  const owner = household?.members.find((m) => m.id === OWNER_ID);
  if (!owner || household.test || household.linkLost === createdAt) return;
  // They may have removed DoorCheck or linked again since the run started.
  const link = await getClaimedToken(userId);
  if (!link || (link.createdAt ?? 0) !== createdAt) return;

  if (!(await notifyMember(userId, owner, linkLostMessage({ parent: parentName(household) })))) {
    log.warn("owner not told about a lost link");
    return;
  }
  await updateHousehold(userId, (h) => h && { ...h, linkLost: createdAt });
  log.info("owner told about a lost link");
}
