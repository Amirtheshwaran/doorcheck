import {
  DeleteObjectCommand,
  DeleteObjectsCommand,
  GetObjectCommand,
  ListObjectsV2Command,
  PutObjectCommand,
  S3Client,
} from "@aws-sdk/client-s3";
import { getSignedUrl } from "@aws-sdk/s3-request-presigner";

/**
 * Visit photos in a private S3 bucket: "<householdId>/<firstRingAt>/<event hash>.jpg".
 * The bucket deletes them after 30 days, or 7 if they're tagged for it.
 */

const LINK_SECONDS = 5 * 60;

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

/** Delete every photo a household has. */
export async function deletePhotos(householdId) {
  const Bucket = bucket();
  let ContinuationToken;
  do {
    const page = await s3.send(
      new ListObjectsV2Command({ Bucket, Prefix: `${householdId}/`, ContinuationToken })
    );
    if (page.Contents?.length) {
      const Objects = page.Contents.map(({ Key }) => ({ Key }));
      const { Errors } = await s3.send(new DeleteObjectsCommand({ Bucket, Delete: { Objects, Quiet: true } }));
      if (Errors?.length) throw new Error(`could not delete ${Errors.length} photos`);
    }
    ContinuationToken = page.NextContinuationToken;
  } while (ContinuationToken);
}
