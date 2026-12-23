import crypto from "crypto";
import { DeleteCommand, PutCommand, UpdateCommand } from "@aws-sdk/lib-dynamodb";
import { docClient, TABLE } from "./table.js";

/**
 * People who want one email when DoorCheck is ready.
 *
 *   Signup   PK = WAITLIST#<email hash>  SK = SIGNUP
 *   Count    PK = WAITLIST#<date>        SK = COUNT    (that day's signups, UTC)
 *
 * /privacy says addresses are gone within 6 months. DynamoDB can take a few
 * days to remove an expired item, so they expire a little earlier.
 */

const KEPT_MS = 170 * 24 * 60 * 60 * 1000;
const COUNT_KEPT_MS = 2 * 24 * 60 * 60 * 1000;
export const MAX_PER_DAY = 500; // so a script can't fill the table

const signupKey = (email) => ({
  PK: `WAITLIST#${crypto.createHash("sha256").update(email.trim().toLowerCase()).digest("hex")}`,
  SK: "SIGNUP",
});

const ttl = (at) => Math.ceil(at / 1000);

/** Add an email address. Adding it again changes nothing. Returns false once the day's limit is reached. */
export async function joinWaitlist(email, now = Date.now()) {
  try {
    await docClient.send(
      new UpdateCommand({
        TableName: TABLE,
        Key: { PK: `WAITLIST#${new Date(now).toISOString().slice(0, 10)}`, SK: "COUNT" },
        UpdateExpression: "ADD signups :one SET #ttl = :ttl",
        ConditionExpression: "attribute_not_exists(signups) OR signups < :max",
        ExpressionAttributeNames: { "#ttl": "ttl" },
        ExpressionAttributeValues: { ":one": 1, ":max": MAX_PER_DAY, ":ttl": ttl(now + COUNT_KEPT_MS) },
      })
    );
  } catch (err) {
    if (err.name === "ConditionalCheckFailedException") return false;
    throw err;
  }
  try {
    await docClient.send(
      new PutCommand({
        TableName: TABLE,
        Item: {
          ...signupKey(email),
          email: email.trim().toLowerCase(),
          joinedAt: now,
          ttl: ttl(now + KEPT_MS),
        },
        ConditionExpression: "attribute_not_exists(PK)",
      })
    );
  } catch (err) {
    if (err.name !== "ConditionalCheckFailedException") throw err;
  }
  return true;
}

/** Take an email address off the list, if it's there. */
export async function leaveWaitlist(email) {
  await docClient.send(new DeleteCommand({ TableName: TABLE, Key: signupKey(email) }));
}
