import {
  DeleteObjectCommand,
  DeleteObjectsCommand,
  GetObjectCommand,
  ListObjectsV2Command,
  PutObjectCommand,
  PutObjectTaggingCommand,
  S3Client,
} from "@aws-sdk/client-s3";
import { getSignedUrl } from "@aws-sdk/s3-request-presigner";
import { isKept } from "./doorcheck/photoRules.js";

/**
 * Visit photos in a private S3 bucket: "<householdId>/<firstRingAt>/<event hash>.jpg".
 * The bucket deletes them after 30 days, or 7 if they're tagged for it.
 */

const LINK_SECONDS = 5 * 60;
const AT_ONCE = 25;

const s3 = new S3Client({ region: process.env.AWS_REGION || "us-east-2" });

function bucket() {
  if (!process.env.PHOTO_BUCKET) throw new Error("PHOTO_BUCKET is not set");
  return process.env.PHOTO_BUCKET;
}

/** A visit ID already has the form "<householdId>/<firstRingAt>/<event hash>". */
export const photoKey = (visitId) => `${visitId}.jpg`;

export async function storePhoto(key, { body, contentType }, days) {
  await s3.send(
    new PutObjectCommand({
      Bucket: bucket(),
      Key: key,
      Body: body,
      ContentType: contentType,
      CacheControl: "private, no-store",
      Tagging: days === 7 ? "keep=7days" : undefined,
    })
  );
}

/** A link that shows the photo for a few minutes. */
export const photoLink = (key) =>
  getSignedUrl(s3, new GetObjectCommand({ Bucket: bucket(), Key: key }), { expiresIn: LINK_SECONDS });

export async function deletePhoto(key) {
  await s3.send(new DeleteObjectCommand({ Bucket: bucket(), Key: key }));
}

/**
 * The photos a household still has from `since` or later, as a set of keys.
 * Visits don't record when their photo expires, so storage is the only one that knows.
 */
export async function photosSince(householdId, since) {
  const keys = new Set();
  await eachPage(householdId, (page) => page.forEach((key) => keys.add(key)), `${householdId}/${since}`);
  return keys;
}

/** Delete every photo a household has. */
export const deletePhotos = (householdId) => eachPage(householdId, removeAll);

/**
 * Apply a new choice of 7 or 30 days to the photos a household already has.
 * For 7, older ones are deleted now, because the bucket's own cleanup can take
 * a day. Safe to repeat.
 */
export function keepPhotosFor(householdId, days, now = Date.now()) {
  const TagSet = days === 7 ? [{ Key: "keep", Value: "7days" }] : [];
  return eachPage(householdId, async (keys) => {
    const kept = keys.filter((key) => days !== 7 || isKept(Number(key.split("/")[1]), days, now));
    await removeAll(keys.filter((key) => !kept.includes(key)));
    for (let i = 0; i < kept.length; i += AT_ONCE) {
      await Promise.all(kept.slice(i, i + AT_ONCE).map((key) => tag(key, TagSet)));
    }
  });
}

async function tag(Key, TagSet) {
  try {
    await s3.send(new PutObjectTaggingCommand({ Bucket: bucket(), Key, Tagging: { TagSet } }));
  } catch (err) {
    if (err.name !== "NoSuchKey") throw err; // it was just deleted
  }
}

async function removeAll(keys) {
  if (!keys.length) return;
  const Objects = keys.map((Key) => ({ Key }));
  const { Errors } = await s3.send(new DeleteObjectsCommand({ Bucket: bucket(), Delete: { Objects, Quiet: true } }));
  if (Errors?.length) throw new Error(`could not delete ${Errors.length} photos`);
}

/** Go through the keys of a household's photos, oldest first, up to 1,000 at a time. */
async function eachPage(householdId, handle, StartAfter) {
  const Bucket = bucket();
  let ContinuationToken;
  do {
    const page = await s3.send(
      new ListObjectsV2Command({ Bucket, Prefix: `${householdId}/`, StartAfter, ContinuationToken })
    );
    await handle((page.Contents ?? []).map(({ Key }) => Key));
    ContinuationToken = page.NextContinuationToken;
  } while (ContinuationToken);
}
