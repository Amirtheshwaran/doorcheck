import crypto from "crypto";
import { SFNClient, StartExecutionCommand } from "@aws-sdk/client-sfn";
import { doorbellGoneMessage, doorbellOfflineMessage, doorbellOnlineMessage } from "./doorcheck/messages.js";
import { MAX_DOORBELLS, OWNER_ID, parentName, problemWith } from "./doorcheck/household.js";
import { formatClockTime } from "./doorcheck/time.js";
import { enqueueEvent } from "./eventQueue.js";
import { notifyMember } from "./notifier.js";
import { RelinkRequiredError, listDevices, withRingToken } from "./ringClient.js";
import {
  createOutage,
  endOutage,
  findOutageByTimer,
  finishOutage,
  getHousehold,
  getOutage,
  markOutageTold,
  updateHousehold,
} from "./visitStore.js";
import { createLogger } from "./logger.js";

const log = createLogger("doorbells");
const sfn = new SFNClient({});

/**
 * What to do when a doorbell is shared with DoorCheck, or no longer is.
 *
 * The doorbell stays in the household, as { id, name, locationId, lostAt }. If
 * it's shared again, alerts work again without any setup. Home warns about a
 * doorbell that Ring no longer lists, so `lostAt` is only there to tell the
 * owner once: Ring sends one event for each permission DoorCheck had.
 */

const SAME_REMOVAL_MS = 24 * 60 * 60 * 1000;

const change = (household, deviceId, edit) => ({
  ...household,
  doorbells: household.doorbells.map((d) => (d.id === deviceId ? edit(d) : d)),
});

const findDoorbell = (household, deviceId) => household?.doorbells?.find((d) => d.id === deviceId);

/** Throws if Ring can't be asked or the owner couldn't be told, so the event is tried again. */
export async function doorbellRemoved(userId, deviceId, { clientId, clientSecret }, now = Date.now()) {
  const household = await getHousehold(userId);
  const doorbell = findDoorbell(household, deviceId);
  if (!doorbell || now - doorbell.lostAt < SAME_REMOVAL_MS) return;

  try {
    const devices = await withRingToken(userId, clientId, clientSecret, (auth) => listDevices(auth));
    if (devices.some((d) => d.id === deviceId)) return; // only one of the permissions is gone, or it's back
  } catch (err) {
    if (!(err instanceof RelinkRequiredError)) throw err;
    log.info("doorbell not checked, the Ring link has ended"); // Home says so
    return;
  }

  const owner = household.members.find((m) => m.id === OWNER_ID);
  const message = doorbellGoneMessage({ parent: parentName(household), doorbell: doorbell.name });
  if (owner && !(await notifyMember(userId, owner, message))) throw new Error("Owner not told about the doorbell");
  await updateHousehold(userId, (h) =>
    findDoorbell(h, deviceId) ? change(h, deviceId, (d) => ({ ...d, lostAt: now })) : h
  );
  log.info("owner told that a doorbell is gone");
}

/**
 * One of the household's doorbells is shared again, so the owner should hear
 * about it if it goes away once more. Or it's a new one: then Home suggests it
 * until the owner saves setup, with or without it. Throws if Ring can't be asked.
 */
export async function doorbellAdded(userId, deviceId, { clientId, clientSecret }) {
  const household = await updateHousehold(userId, (h) =>
    findDoorbell(h, deviceId)?.lostAt ? change(h, deviceId, ({ lostAt, ...d }) => d) : h
  );
  if (!household || !canSuggest(household, deviceId)) return;

  let device;
  try {
    const devices = await withRingToken(userId, clientId, clientSecret, (auth) => listDevices(auth, { setup: true }));
    device = devices.find((d) => d.id === deviceId);
  } catch (err) {
    if (!(err instanceof RelinkRequiredError)) throw err;
    return;
  }
  if (!device || problemWith(device)) return;
  // One household is one home (routes/household.js).
  const elsewhere = household.doorbells.some((d) => d.locationId && device.locationId && d.locationId !== device.locationId);
  if (elsewhere) return;

  const { id, name } = device;
  await updateHousehold(userId, (h) =>
    h && canSuggest(h, id) ? { ...h, newDoorbells: [...(h.newDoorbells ?? []), { id, name }] } : h
  );
  log.info("new doorbell suggested");
}

const canSuggest = ({ test, doorbells, newDoorbells = [] }, deviceId) =>
  !test &&
  Array.isArray(doorbells) &&
  doorbells.length + newDoorbells.length < MAX_DOORBELLS &&
  ![...doorbells, ...newDoorbells].some((d) => d.id === deviceId);

/**
 * When a doorbell is offline, rings don't reach anyone. Most outages are a
 * router restarting, so the owner hears about it only if Ring still says it's
 * offline half an hour later, and then once more when it's back.
 *
 * Step Functions does the waiting, and only sees a random ID. The check itself
 * goes through the event queue, because it may have to renew the Ring link and
 * the timer's Lambda could be cut off halfway.
 */
export const OFFLINE_FOR_MS = 30 * 60 * 1000;
const TIMER_OVER_MS = 2 * 60 * 60 * 1000;

export async function doorbellOffline(userId, deviceId, at, now = Date.now()) {
  const household = await getHousehold(userId);
  if (household?.test || !findDoorbell(household, deviceId)) return;
  const since = Math.min(at ?? now, now);

  const create = () => createOutage({ householdId: userId, deviceId, timerId: crypto.randomUUID(), since });
  let outage = await create();
  // The last check never got an answer from Ring, so this needs a new one.
  if (outage && !outage.toldAt && now - outage.since > TIMER_OVER_MS && since > outage.since) {
    await endOutage(outage);
    outage = await create();
  }
  if (!outage || outage.toldAt) return;

  const { timerId } = outage;
  const nextAt = new Date(Math.max(now, outage.since + OFFLINE_FOR_MS)).toISOString();
  try {
    await sfn.send(
      new StartExecutionCommand({
        stateMachineArn: process.env.VISIT_TIMER_ARN,
        name: timerId, // one timer per outage, however often this runs
        input: JSON.stringify({ timerId, nextAt, doorbell: true }),
      })
    );
  } catch (err) {
    if (err.name !== "ExecutionAlreadyExists") throw err;
  }
}

/** The timer's only step: ask the worker to check. */
export async function requestCheck({ timerId }) {
  await enqueueEvent({ meta: { request_id: timerId, account_id: timerId }, data: { type: "doorbell_check" }, timerId });
  return { timerId, done: true };
}

/** Tell the owner if the doorbell is still offline. Throws if Ring can't be asked or the owner couldn't be told. */
export async function checkOutage(timerId, { clientId, clientSecret }, now = Date.now()) {
  const outage = await findOutageByTimer(timerId);
  if (!outage || outage.toldAt) return;
  const { householdId, deviceId } = outage;
  const household = await getHousehold(householdId);
  const doorbell = findDoorbell(household, deviceId);
  // While DoorCheck is paused nobody is alerted anyway, and the family knows.
  if (!doorbell || household.toldPaused) return endOutage(outage);

  let device;
  try {
    const devices = await withRingToken(householdId, clientId, clientSecret, (auth) => listDevices(auth));
    device = devices.find((d) => d.id === deviceId);
  } catch (err) {
    if (!(err instanceof RelinkRequiredError)) throw err;
  }
  // Not listed, or the link has ended: the owner is told about those separately.
  if (device?.online !== false) return endOutage(outage);

  const owner = household.members.find((m) => m.id === OWNER_ID);
  const since = formatClockTime(outage.since, household.timeZone);
  const message = doorbellOfflineMessage({ parent: parentName(household), doorbell: doorbell.name, since });
  if (owner && !(await notifyMember(householdId, owner, message))) throw new Error("Owner not told about the outage");
  await markOutageTold(outage, now);
  log.info("owner told that a doorbell is offline");
}

/** Throws if the owner couldn't be told it's back, so the event is tried again. */
export async function doorbellOnline(userId, deviceId, at = Date.now()) {
  const outage = await getOutage(userId, deviceId);
  if (!outage || at < outage.since) return; // a late delivery from before it went offline
  if (outage.toldAt) {
    const household = await getHousehold(userId);
    const doorbell = findDoorbell(household, deviceId);
    const owner = household?.members.find((m) => m.id === OWNER_ID);
    const message = doorbell && doorbellOnlineMessage({ parent: parentName(household), doorbell: doorbell.name });
    if (message && owner && !(await notifyMember(userId, owner, message))) {
      throw new Error("Owner not told the doorbell is back");
    }
    log.info("owner told that a doorbell is back online");
  }
  // The weekly summary lists the long ones.
  if (at - outage.since >= OFFLINE_FOR_MS) await finishOutage(outage, at);
  else await endOutage(outage);
}
