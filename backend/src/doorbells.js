import { doorbellGoneMessage } from "./doorcheck/messages.js";
import { MAX_DOORBELLS, OWNER_ID, parentName, problemWith } from "./doorcheck/household.js";
import { notifyMember } from "./notifier.js";
import { RelinkRequiredError, listDevices, withRingToken } from "./ringClient.js";
import { getHousehold, updateHousehold } from "./visitStore.js";
import { createLogger } from "./logger.js";

const log = createLogger("doorbells");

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
