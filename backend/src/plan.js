import { randomUUID } from "crypto";
import { setTimeout as sleep } from "timers/promises";
import { deletePlan, getClaimedToken, getPlan, hasFreeAccess, savePlan } from "./db.js";
import { planMessage } from "./doorcheck/messages.js";
import { OWNER_ID, parentName } from "./doorcheck/household.js";
import { readPlan } from "./doorcheck/plan.js";
import { countPlan } from "./funnel.js";
import { notifyMember } from "./notifier.js";
import { listDevices, listSubscriptions, withRingToken, RelinkRequiredError } from "./ringClient.js";
import { getHousehold, updateHousehold } from "./visitStore.js";
import { createLogger } from "./logger.js";

const log = createLogger("plan");

/**
 * Pauses DoorCheck for customers without a plan (docs/PRODUCT_SPEC.md 4.11).
 *
 * A missed alert is worse than a free one. So a saved plan is enough to send
 * alerts, but never enough to stop them: that takes a "no" from Ring in the last
 * few seconds. If Ring can't be asked, nothing pauses.
 *
 * Plans are only required where PLAN_REQUIRED is "yes" (prod). Ring gives test
 * accounts no subscriptions, so on staging only the made-up family with
 * `planRequired` can be paused.
 */

const NO_IS_FRESH_MS = 30 * 1000;
const WAIT_FOR_RING_MS = 3 * 1000; // an alert shouldn't wait longer than this
const TELLING_MS = 60 * 1000; // after this, whoever was telling the family has failed

const isRequired = (household) => process.env.PLAN_REQUIRED === "yes" || household?.planRequired === true;

const shouldPause = async (userId, records, household) =>
  isRequired(household) && !readPlan(records, household).active && !(await hasFreeAccess(userId));

/**
 * The household with its doorbells' locations as Ring has them now. They were
 * saved at setup, and a doorbell can move. One that Ring doesn't list gets no
 * location, which counts as covered.
 */
async function withCurrentLocations(household, { clientId, clientSecret }) {
  const devices = await withRingToken(household.id, clientId, clientSecret, (auth) => listDevices(auth, { setup: true }));
  const now = new Map(devices.map((d) => [d.id, d.locationId]));
  const isStale = (d) => (d.locationId ?? null) !== (now.get(d.id) ?? null);
  return updateHousehold(household.id, (h) =>
    h?.doorbells?.some(isStale)
      ? { ...h, doorbells: h.doorbells.map((d) => ({ ...d, locationId: now.get(d.id) ?? null })) }
      : h
  );
}

/**
 * Ask Ring and save the answer. Returns { records, household }. If someone who asked later has already saved
 * theirs, those are its records. Returns null if the customer removed DoorCheck, or
 * linked another Ring account, while Ring was answering.
 */
async function askRing(userId, household, config) {
  const { clientId, clientSecret } = config;
  const askedAt = Date.now();
  const accountId = (await getClaimedToken(userId))?.accountId;
  let { records } = await withRingToken(userId, clientId, clientSecret, listSubscriptions);
  // Never pause a home because our copy of its location is old.
  if (household && readPlan(records, household).state === "OTHER_HOME") {
    household = await withCurrentLocations(household, config);
  }
  const result = await savePlan(userId, records, { accountId, askedAt });
  if (result !== "saved") {
    log.info("plan not saved", { reason: result });
    records = result === "outdated" ? (await getPlan(userId))?.records : null;
  }
  if (records) await countPlan(userId, readPlan(records, household).state);
  return records ? { records, household } : null;
}

/** Can this saved plan be used without asking Ring? */
function isCurrent(saved, household) {
  if (!saved) return false;
  const { active, until } = readPlan(saved.records, household);
  if (!active) return Date.now() - saved.checkedAt < NO_IS_FRESH_MS;
  return !until || Date.parse(until) > Date.now();
}

/**
 * Is DoorCheck paused for this customer? Pass `household` if it's already
 * loaded. Returns { paused, finish }. With a `waitMs`, Ring may not have
 * answered in time; the answer is then "not paused".
 *
 * Call `finish` when the urgent work is done. It waits for a late answer, because
 * a token renewal that's cut off would break the customer's Ring link, and tells
 * the family if DoorCheck has just been paused or come back.
 */
export async function checkPause(userId, config, { household, waitMs } = {}) {
  let asking;
  let known; // { records, household }, if we're sure of them
  const finish = async () => {
    try {
      known ??= await asking;
      if (!known?.household) return;
      const latest = await getPlan(userId); // it may have changed while the alerts went out
      if (latest) await tellFamily(known.household, await shouldPause(userId, latest.records, known.household));
    } catch (err) {
      log.warn("plan check not finished", { error: err.name, status: err.status });
    }
  };

  try {
    household ??= await getHousehold(userId);
    if (!isRequired(household)) return { paused: false, finish: async () => {} };
    const saved = await getPlan(userId);
    if (isCurrent(saved, household)) {
      known = { records: saved.records, household };
    } else {
      asking = askRing(userId, household, config);
      asking.catch(() => {}); // it may fail after we stopped waiting
      known = await (waitMs ? Promise.race([asking, sleep(waitMs)]) : asking);
      if (!known) log.warn("no answer about the plan in time, so alerts go on");
    }
    return { paused: Boolean(known) && (await shouldPause(userId, known.records, known.household)), finish };
  } catch (err) {
    log.warn("could not check the plan, so alerts go on", { error: err.name, status: err.status });
    return { paused: false, finish };
  }
}

/** The same, for a doorbell press. */
export const checkPauseForRing = (household, config) =>
  checkPause(household.id, config, { household, waitMs: WAIT_FOR_RING_MS });

/**
 * The plan as the dashboard shows it: { state, until, paused }. Always asks Ring,
 * because customers look here right after subscribing. The state is UNKNOWN if
 * Ring doesn't answer.
 */
export async function planForOwner(userId, config) {
  const unknown = { state: "UNKNOWN", until: null, paused: false };
  let household;
  let plan;
  try {
    const answer = await askRing(userId, await getHousehold(userId), config);
    if (!answer) return unknown;
    const { records } = answer;
    household = answer.household;
    const { state, until } = readPlan(records, household);
    plan = { state, until, paused: await shouldPause(userId, records, household) };
  } catch (err) {
    log.warn("could not load the plan", { error: err.name, status: err.status });
    return unknown;
  }
  // Ring's event may have been lost, so the family may not know yet.
  if (household && isRequired(household)) {
    await tellFamily(household, plan.paused).catch((err) => log.error("family not told", { error: err.name }));
  }
  return plan;
}

/**
 * A subscription event arrived. It's only a prompt to ask Ring: events can
 * arrive late or out of order, and another subscription may still cover the
 * customer when one ends.
 *
 * If Ring can't be asked, the old plan is deleted, because it may now be wrong.
 * No saved plan means "ask Ring". Throws so the event is tried again.
 */
export async function planChanged(userId, config) {
  let answer;
  try {
    answer = await askRing(userId, await getHousehold(userId), config);
  } catch (err) {
    await deletePlan(userId);
    if (!(err instanceof RelinkRequiredError)) throw err;
    log.warn("plan cleared, customer has to link again");
    return;
  }
  if (!answer) return;
  const { records, household } = answer;
  if (!household || !isRequired(household)) return;
  const paused = await shouldPause(userId, records, household);
  if (!(await tellFamily(household, paused))) throw new Error("Not everyone was told about the plan");
}

/**
 * Tell every member once when DoorCheck pauses, and once when it's back. The
 * household remembers who still has to hear it (`planNews.left`), so a failed
 * message goes out the next time this runs. Only one run sends at a time, the one
 * in `planNews.sender`. Returns false if someone still has to hear it.
 */
async function tellFamily(household, paused) {
  if (Boolean(household.toldPaused) === paused && !household.planNews) return true;
  const sender = { id: randomUUID(), at: Date.now() };
  const current = await updateHousehold(household.id, (h) => {
    if (!h) return h;
    if (Boolean(h.toldPaused) !== paused) {
      return { ...h, toldPaused: paused, planNews: { left: h.members.map((m) => m.id), sender } };
    }
    if (!h.planNews || h.planNews.sender?.at > Date.now() - TELLING_MS) return h;
    return { ...h, planNews: { ...h.planNews, sender } };
  });
  if (!current?.planNews) return true;
  if (current.planNews.sender?.id !== sender.id) return false;

  const owner = current.members.find((m) => m.id === OWNER_ID)?.name;
  const message = planMessage(paused, { parent: parentName(current), owner });
  const told = new Set();
  await Promise.all(
    current.planNews.left.map(async (id) => {
      const member = current.members.find((m) => m.id === id);
      if (!member || (await notifyMember(current.id, member, message))) told.add(id);
    })
  );
  log.info(paused ? "family told about the pause" : "family told DoorCheck is back", { told: told.size });

  let left = [];
  await updateHousehold(current.id, (h) => {
    // If it changed again meanwhile, everyone has newer news coming.
    if (h?.planNews?.sender?.id !== sender.id) return h;
    left = h.planNews.left.filter((id) => !told.has(id));
    const { planNews, ...rest } = h;
    return left.length ? { ...rest, planNews: { left } } : rest;
  });
  return left.length === 0;
}
