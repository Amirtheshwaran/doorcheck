import { doorbellGoneMessage } from "./doorcheck/messages.js";
import { OWNER_ID, parentName } from "./doorcheck/household.js";
import { notifyMember } from "./notifier.js";
import { RelinkRequiredError, listDevices, withRingToken } from "./ringClient.js";
import { getHousehold, updateHousehold } from "./visitStore.js";
import { createLogger } from "./logger.js";

const log = createLogger("doorbells");

/**
 * What to do when a household's doorbell is no longer shared with DoorCheck.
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

/** It's shared again, so the owner should hear about it if it goes away once more. */
export async function doorbellAdded(userId, deviceId) {
  await updateHousehold(userId, (h) =>
    findDoorbell(h, deviceId)?.lostAt ? change(h, deviceId, ({ lostAt, ...d }) => d) : h
  );
}
