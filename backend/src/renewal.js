import { listClaimedLinks } from "./db.js";
import { getValidToken } from "./ringClient.js";
import { createLogger } from "./logger.js";

const log = createLogger("renewal");

const AT_ONCE = 4;
const DAY_MS = 24 * 60 * 60 * 1000;
// Never start a renewal that might be cut off: Ring would replace the refresh
// token and the new one would be lost. This covers the wait for another
// refresh, the call to Ring, and saving the result.
const TIME_NEEDED_MS = 80_000;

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
 * the same answer for both, so that run fails too.
 */
export async function renewLinks({ clientId, clientSecret }, { timeLeft = () => Infinity } = {}) {
  const links = (await listClaimedLinks()).sort((a, b) => (a.createdAt ?? 0) - (b.createdAt ?? 0));
  const count = { renewed: 0, current: 0, rejected: 0, failed: 0 };
  let next = 0;
  let rateLimited = false;

  async function work() {
    while (next < links.length && !rateLimited && timeLeft() > TIME_NEEDED_MS) {
      const { userId, createdAt } = links[next++];
      try {
        const { refreshed } = await getValidToken(userId, clientId, clientSecret);
        count[refreshed ? "renewed" : "current"] += 1;
      } catch (err) {
        const rejected = err.code === "relink_required";
        count[rejected ? "rejected" : "failed"] += 1;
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
