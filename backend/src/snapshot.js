import { setTimeout as sleep } from "timers/promises";
import { InvokeCommand, LambdaClient } from "@aws-sdk/client-lambda";
import { deletePhoto, photoKey, storePhoto } from "./photoStore.js";
import { downloadSnapshot, withRingToken } from "./ringClient.js";
import { getHousehold, getVisit, updateVisit } from "./visitStore.js";
import { createLogger } from "./logger.js";

const log = createLogger("snapshot");

/**
 * Gets the picture of a doorbell press from Ring and keeps it with the visit.
 *
 * Ring doesn't take a picture when asked. It only has frames the camera
 * recorded, and a press can arrive before its recording is ready, so this keeps
 * trying for a while. Some presses never get a photo.
 *
 *   visit.photo: { requestedAt, ringAt }  a run is looking for it
 *                { key, takenAt }         stored
 *                { missingAt }            no photo for the ring at that time
 */

const KEEP_TRYING_MS = 30 * 1000;
const DELAYS_MS = [1000, 2000, 3000, 5000];
// The snapshot Lambda's time limit. After this long, a run is over even if it
// never reported back, so the page stops waiting and a new ring may start another.
const RUN_LIMIT_MS = 75 * 1000;

const lambda = new LambdaClient({
  region: process.env.AWS_REGION || "us-east-2",
  maxAttempts: 2,
  requestHandler: { connectionTimeout: 1500, requestTimeout: 3000, throwOnRequestTimeout: true },
});

const isLooking = ({ photo }, now) => photo?.requestedAt != null && now - photo.requestedAt < RUN_LIMIT_MS;

/**
 * Mark on the visit that this ring's photo is being fetched. Only one run looks
 * at a time: someone pressing the bell over and over must not use up the
 * Lambdas that alerts need. A late press from before the visit's first ring gets
 * no photo, because it could show someone who has already been answered.
 */
export function claimPhoto(visit, ringAt, now) {
  if (ringAt < visit.firstRingAt || visit.photo?.key || visit.closedAt != null || isLooking(visit, now)) return visit;
  return { ...visit, photo: { requestedAt: now, ringAt } };
}

/**
 * Start getting a photo without waiting for it, if this ring claimed it. Never
 * throws: the visit matters more than its photo.
 */
export async function requestPhoto(visit, ringAt) {
  if (visit.photo?.ringAt !== ringAt) return;
  try {
    await lambda.send(
      new InvokeCommand({
        FunctionName: process.env.SNAPSHOT_FUNCTION,
        InvocationType: "Event",
        Payload: JSON.stringify({ visitId: visit.id, ringAt }),
      })
    );
  } catch (err) {
    log.error("could not ask for a photo", { error: err.name });
  }
}

/** Get and store one visit's photo. Safe to repeat. */
export async function savePhoto({ visitId, ringAt }, { clientId, clientSecret }, { wait = sleep, clock = Date.now } = {}) {
  const householdId = visitId.split("/")[0];
  const key = photoKey(visitId);
  const visit = await getVisit(visitId);
  // The customer deleted their data. An earlier run may have died right after
  // storing the photo, so make sure it's gone too.
  if (!visit) return deletePhoto(key);
  if (visit.photo?.key) return;

  const started = clock();
  let photo = await fetchPhoto();
  if (!photo) {
    // They may have rung again while this run was looking. Try that ring once.
    const latest = await getVisit(visitId);
    if (latest?.lastRingAt > ringAt) photo = await download(latest.lastRingAt).catch(() => null);
  }
  if (!photo) {
    await updateVisit(visitId, (v) => (v.photo?.ringAt === ringAt ? { ...v, photo: { missingAt: ringAt } } : v));
    return;
  }

  const household = await getHousehold(householdId);
  if (!household) return;
  await storePhoto(key, photo, household.photoDays);
  // The owner may have just changed how long photos are kept, before this one was there to change.
  const latest = await getHousehold(householdId);
  if (latest && latest.photoDays !== household.photoDays) await storePhoto(key, photo, latest.photoDays);
  // If the visit was deleted in the meantime, the photo has to go as well.
  const saved = await updateVisit(visitId, (v) => ({ ...v, photo: { key, takenAt: photo.takenAt } }));
  if (!saved) return deletePhoto(key);
  log.info("photo saved", { ms: clock() - started, bytes: photo.body.length });

  function download(at) {
    return withRingToken(householdId, clientId, clientSecret, (auth) => downloadSnapshot(auth, visit.deviceId, at));
  }

  async function fetchPhoto() {
    for (let tries = 0; ; tries += 1) {
      try {
        return await download(ringAt);
      } catch (err) {
        const delay = Math.max(DELAYS_MS[Math.min(tries, DELAYS_MS.length - 1)], (Number(err.retryAfter) || 0) * 1000);
        if (!worthRetrying(err) || clock() + delay > started + KEEP_TRYING_MS) {
          log.info("no photo", { error: err.code ?? err.name, status: err.status, tries: tries + 1 });
          return null;
        }
        await wait(delay);
      }
    }
  }
}

// 416 means nothing is recorded yet, 425 that the recording isn't ready. An
// error without a status is a network problem or a timeout.
function worthRetrying({ code, status }) {
  if (code === "relink_required") return false;
  return !status || status === 416 || status === 425 || status === 429 || status >= 500;
}

/** What the visit page shows: "ready", "loading", or "none". */
export function photoStatus(visit, now) {
  if (visit.photo?.key) return "ready";
  return isLooking(visit, now) ? "loading" : "none";
}
