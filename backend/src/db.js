// Copyright (c) 2026 Amazon
// SPDX-License-Identifier: MIT-0

import crypto from "crypto";
import {
  PutCommand,
  GetCommand,
  DeleteCommand,
  QueryCommand,
  ScanCommand,
  TransactWriteCommand,
  UpdateCommand,
} from "@aws-sdk/lib-dynamodb";
import { countRemoval, isRingTester } from "./funnel.js";
import { SESSION_TTL_MS } from "./crypto.js";
import { docClient, TABLE } from "./table.js";
import { blockHousehold, deleteHousehold, deletionKey, unblockHousehold } from "./visitStore.js";
import { encryptToken, decryptToken } from "./tokenCipher.js";
import { leaveWaitlist } from "./waitlist.js";

/**
 * DynamoDB single-table access layer.
 *
 * Item types (all in one table):
 *   Unclaimed token  PK = UNCLAIMED#<accountId>  SK = TOKEN   status = UNCLAIMED  (15-min TTL)
 *   Claimed token    PK = USER#<userId>          SK = TOKEN   status = CLAIMED
 *   Plan             PK = USER#<userId>          SK = PLAN
 *   Signed out       PK = USER#<userId>          SK = SIGNEDOUT                  (7-day TTL)
 *   App user         PK = EMAIL#<email>          SK = USER
 *   Sign-in code     PK = PASSCODE#<email>       SK = CODE                       (11-min TTL)
 *   Codes sent       PK = PASSCODE#<email>       SK = SENT                       (2-day TTL)
 *   Webhook seen     PK = WEBHOOK#<request_id>   SK = SEEN                       (24-h TTL)
 *   Refresh lock     PK = REFRESHLOCK#<userId>   SK = LOCK                       (70-s lease + TTL)
 *
 * Ring tokens are encrypted before they're written (tokenCipher.js).
 *
 * Households and visits (PK = HH#<householdId>) are in visitStore.js.
 *
 * A GSI "StatusIndex" (partition key `status`) lets us list unclaimed tokens
 * during account linking.
 */

const UNCLAIMED_TTL_SECONDS = 15 * 60;

/** The encrypted form of a token pair, tied to the item it's stored on. */
function sealTokens(PK, { accessToken, refreshToken }) {
  return {
    accessToken: encryptToken(accessToken, `${PK}#accessToken`),
    refreshToken: encryptToken(refreshToken, `${PK}#refreshToken`),
  };
}

/**
 * Decrypt the token pair on a stored item. `sealedRefreshToken` keeps the
 * stored form, which replaceClaimedToken compares against.
 */
export function openTokens(item) {
  return {
    ...item,
    accessToken: decryptToken(item.accessToken, `${item.PK}#accessToken`),
    refreshToken: decryptToken(item.refreshToken, `${item.PK}#refreshToken`),
    sealedRefreshToken: item.refreshToken,
  };
}

// ── Unclaimed tokens (received at token exchange, not yet linked to a user) ──

export async function putUnclaimedToken(accountId, token) {
  const PK = `UNCLAIMED#${accountId}`;
  await docClient.send(
    new PutCommand({
      TableName: TABLE,
      Item: {
        PK,
        SK: "TOKEN",
        status: "UNCLAIMED",
        accountId,
        ...sealTokens(PK, token),
        expiresIn: token.expiresIn,
        ringEmail: token.ringEmail ?? null,
        createdAt: token.createdAt ?? Date.now(),
        ttl: Math.floor(Date.now() / 1000) + UNCLAIMED_TTL_SECONDS,
      },
    })
  );
}

/** Every token waiting for a link, still encrypted. Use openTokens on the match. */
export async function listUnclaimedTokens() {
  const found = [];
  let ExclusiveStartKey;
  do {
    const res = await docClient.send(
      new QueryCommand({
        TableName: TABLE,
        IndexName: "StatusIndex",
        KeyConditionExpression: "#s = :s",
        ExpressionAttributeNames: { "#s": "status" },
        ExpressionAttributeValues: { ":s": "UNCLAIMED" },
        ExclusiveStartKey,
      })
    );
    found.push(...(res.Items || []));
    ExclusiveStartKey = res.LastEvaluatedKey;
  } while (ExclusiveStartKey);
  return found;
}

/** Delete a token that's waiting for a link, unless it arrived after `before`. */
async function deleteUnclaimedToken(accountId, before = Number.MAX_SAFE_INTEGER) {
  await ifStillTrue(
    new DeleteCommand({
      TableName: TABLE,
      Key: { PK: `UNCLAIMED#${accountId}`, SK: "TOKEN" },
      ConditionExpression: "attribute_not_exists(PK) OR createdAt <= :before",
      ExpressionAttributeValues: { ":before": before },
    })
  );
}

/** Forget a user's Ring email, because Ring says it's another customer's now. */
export async function forgetRingEmail(userId, email) {
  const saved = (await getClaimedToken(userId))?.ringEmail;
  if (saved?.toLowerCase() !== email) return;
  await ifStillTrue(
    new UpdateCommand({
      TableName: TABLE,
      Key: { PK: `USER#${userId}`, SK: "TOKEN" },
      UpdateExpression: "SET ringEmail = :none",
      ConditionExpression: "ringEmail = :email",
      ExpressionAttributeValues: { ":none": null, ":email": saved },
    })
  );
}

/** Send a conditional write. Returns false if its condition didn't hold. */
async function ifStillTrue(command) {
  try {
    await docClient.send(command);
    return true;
  } catch (err) {
    if (err.name === "ConditionalCheckFailedException") return false;
    throw err;
  }
}

// ── Claimed tokens (linked to one of your app users) ─────────────────────────

/** `createdAt` is when the token pair was last refreshed, `linkedAt` when the customer linked. */
export function claimedItem(userId, token) {
  const PK = `USER#${userId}`;
  return {
    PK,
    SK: "TOKEN",
    status: "CLAIMED",
    userId,
    accountId: token.accountId,
    ...sealTokens(PK, token),
    expiresIn: token.expiresIn,
    ringEmail: token.ringEmail ?? null,
    createdAt: token.createdAt ?? Date.now(),
    linkedAt: token.linkedAt ?? null,
  };
}

/**
 * Turn a waiting token into a user's link, and save the user under their Ring
 * email. All of it happens, or none. Returns false if it can't be done: the
 * token was already used, or the account is being deleted right now.
 */
export async function claimLink(user, token) {
  const PK = `USER#${user.id}`;
  const email = user.email.toLowerCase();
  // They can't sign in with the email they had before, unless it's still theirs.
  const before = await getClaimedToken(user.id);
  const oldEmail = before?.ringEmail?.toLowerCase();
  const movedFrom = oldEmail && oldEmail !== email && (await getUserByEmail(oldEmail))?.id === user.id;
  try {
    await docClient.send(
      new TransactWriteCommand({
        TransactItems: [
          {
            Delete: {
              TableName: TABLE,
              Key: { PK: `UNCLAIMED#${token.accountId}`, SK: "TOKEN" },
              ConditionExpression: "attribute_exists(PK)",
            },
          },
          {
            ConditionCheck: {
              TableName: TABLE,
              Key: deletionKey(user.id),
              ConditionExpression: "attribute_not_exists(PK) OR blockedUntil < :now",
              ExpressionAttributeValues: { ":now": Date.now() },
            },
          },
          {
            Put: {
              TableName: TABLE,
              Item: claimedItem(user.id, { ...token, ringEmail: email }),
              // A home never moves to another Ring account.
              ConditionExpression: "attribute_not_exists(PK) OR accountId = :account",
              ExpressionAttributeValues: { ":account": token.accountId },
            },
          },
          { Put: { TableName: TABLE, Item: { PK: `EMAIL#${email}`, SK: "USER", ...user, email } } },
          // Ask Ring about their plan again.
          { Delete: { TableName: TABLE, Key: { PK, SK: "PLAN" } } },
          ...(movedFrom
            ? [
                {
                  Delete: {
                    TableName: TABLE,
                    Key: { PK: `EMAIL#${oldEmail}`, SK: "USER" },
                    // Someone else may have linked with it since the check above.
                    ConditionExpression: "attribute_not_exists(PK) OR id = :id",
                    ExpressionAttributeValues: { ":id": user.id },
                  },
                },
              ]
            : []),
        ],
      })
    );
    return true;
  } catch (err) {
    if (err.CancellationReasons?.some((r) => r.Code === "ConditionalCheckFailed")) return false;
    throw err;
  }
}

/**
 * Save a refreshed token pair only if the stored refresh token is still the
 * one that was used to refresh (a conditional write). Returns false if another
 * request already replaced it, so a stale write never overwrites a newer pair.
 * Pass the record's `sealedRefreshToken`: encrypting the same token twice gives
 * different text, so only the stored form can be compared.
 */
export async function replaceClaimedToken(userId, token, sealedRefreshToken) {
  return ifStillTrue(
    new PutCommand({
      TableName: TABLE,
      Item: claimedItem(userId, token),
      ConditionExpression: "refreshToken = :old",
      ExpressionAttributeValues: { ":old": sealedRefreshToken },
    })
  );
}

// ── Per-customer refresh lock ────────────────────────────────────────────────
//
// Ring rotates refresh tokens: each refresh invalidates the one it used. If
// several requests refresh the same customer at once (the dashboard opens a
// stream per camera in parallel), only one can succeed, so refreshes are
// serialized with a short lease. The lease expires on its own if the holder
// crashes; the TTL just cleans the item up later.
//
//   REFRESHLOCK#<userId>  SK = LOCK   owner, expiresAt (ms), ttl (seconds)

/** Try to take the refresh lock. Returns an owner id on success, or null. */
export async function acquireRefreshLock(userId, leaseMs) {
  const owner = crypto.randomUUID();
  const now = Date.now();
  try {
    await docClient.send(
      new PutCommand({
        TableName: TABLE,
        Item: {
          PK: `REFRESHLOCK#${userId}`,
          SK: "LOCK",
          owner,
          expiresAt: now + leaseMs,
          ttl: Math.floor((now + leaseMs) / 1000) + 60,
        },
        ConditionExpression: "attribute_not_exists(PK) OR expiresAt < :now",
        ExpressionAttributeValues: { ":now": now },
      })
    );
    return owner;
  } catch (err) {
    if (err.name === "ConditionalCheckFailedException") return null;
    throw err;
  }
}

/** Release the refresh lock, but only if we still hold it. */
export async function releaseRefreshLock(userId, owner) {
  try {
    await docClient.send(
      new DeleteCommand({
        TableName: TABLE,
        Key: { PK: `REFRESHLOCK#${userId}`, SK: "LOCK" },
        ConditionExpression: "#o = :o",
        ExpressionAttributeNames: { "#o": "owner" },
        ExpressionAttributeValues: { ":o": owner },
      })
    );
  } catch (err) {
    if (err.name !== "ConditionalCheckFailedException") throw err;
  }
}

/**
 * A customer's token pair, or null. The read is consistent because a refresh
 * starts from it: Ring rejects a refresh token that was just replaced, which
 * would look like a broken link.
 */
export async function getClaimedToken(userId) {
  const res = await docClient.send(
    new GetCommand({
      TableName: TABLE,
      Key: { PK: `USER#${userId}`, SK: "TOKEN" },
      ConsistentRead: true,
    })
  );
  return res.Item ? openTokens(res.Item) : null;
}

/** Every linked customer: [{ userId, createdAt }], where createdAt is the last refresh. */
export async function listClaimedLinks() {
  const links = [];
  let ExclusiveStartKey;
  do {
    const res = await docClient.send(
      new QueryCommand({
        TableName: TABLE,
        IndexName: "StatusIndex",
        KeyConditionExpression: "#s = :s",
        ProjectionExpression: "userId, createdAt",
        ExpressionAttributeNames: { "#s": "status" },
        ExpressionAttributeValues: { ":s": "CLAIMED" },
        ExclusiveStartKey,
      })
    );
    links.push(...(res.Items || []));
    ExclusiveStartKey = res.LastEvaluatedKey;
  } while (ExclusiveStartKey);
  return links;
}

/** Delete a customer's Ring token, saved plan, steps, and deletion block together, or none of them. */
async function deleteLink(userId) {
  const PK = `USER#${userId}`;
  await docClient.send(
    new TransactWriteCommand({
      TransactItems: ["TOKEN", "PLAN", "STEPS", "SIGNEDOUT", "DELETING"].map((SK) => ({
        Delete: { TableName: TABLE, Key: { PK, SK } },
      })),
    })
  );
}

/**
 * Find every claimed token record for a Ring account ID (webhooks identify customers
 * by Ring account ID, not by our user id). Linking again reuses the first one,
 * but there may be more from before it did. Uses the StatusIndex GSI with a filter, which is fine at pilot scale. At larger
 * scale, add a GSI keyed on accountId instead. The tokens stay encrypted;
 * callers only need the user ID and email.
 */
export async function findClaimedTokensByAccountId(accountId) {
  const found = [];
  let ExclusiveStartKey;
  do {
    const res = await docClient.send(
      new QueryCommand({
        TableName: TABLE,
        IndexName: "StatusIndex",
        KeyConditionExpression: "#s = :s",
        FilterExpression: "accountId = :a",
        ExpressionAttributeNames: { "#s": "status" },
        ExpressionAttributeValues: { ":s": "CLAIMED", ":a": accountId },
        ExclusiveStartKey,
      })
    );
    found.push(...(res.Items || []));
    ExclusiveStartKey = res.LastEvaluatedKey;
  } while (ExclusiveStartKey);
  return found;
}

/**
 * Delete everything DoorCheck stores for one user: the claimed Ring token,
 * their plan, how far they got (funnel.js), their household and visits, the app user record, any pending
 * sign-in code, and their waitlist signup.
 * Each delete is a no-op if the item doesn't exist. The token goes last: a
 * retry finds the user through it, so if a delete fails, the retry can still
 * finish the job.
 */
export async function deleteAccountData({ userId, email }) {
  // User records are keyed by email. If the caller doesn't have it (a token
  // saved without an email by an older version), find the record by user id
  // so it's never left behind.
  const user = email ? await getUserByEmail(email) : await findUserById(userId);
  email ??= user?.email;
  await blockHousehold(userId);
  const deletes = [deleteHousehold(userId)];
  // Another customer may have this email by now. Then what's saved under it is theirs.
  if (email && (!user || user.id === userId)) {
    deletes.push(deleteUserByEmail(email, userId), deletePasscode(email), forgetPasscodesSent(email), leaveWaitlist(email));
  }
  await Promise.all(deletes);
  await countRemoval(userId);
  await deleteLink(userId);
}

/**
 * Delete everything stored for a Ring account: every user linked to it, and a
 * token still waiting for a link. Used by in-app deletion and when the customer
 * removes DoorCheck in the Ring app, so both remove the same data.
 *
 * `signedIn`, the claimed token of the user who asked, goes last. It's how a
 * second try finds the account.
 * With `removedAt`, a customer who has linked again since then is left alone.
 * Returns how many users were deleted.
 */
export async function deleteRingAccount(accountId, { signedIn, removedAt } = {}) {
  const others = (await findClaimedTokensByAccountId(accountId)).filter((l) => l.userId !== signedIn?.userId);
  const links = signedIn ? [...others, signedIn] : others;
  let deleted = 0;
  for (const { userId, ringEmail } of links) {
    if (removedAt != null) {
      await blockHousehold(userId); // so they can't link between this check and the deletion
      if ((await linkedAt(userId)) > removedAt) {
        await unblockHousehold(userId);
        continue;
      }
    }
    await deleteAccountData({ userId, email: ringEmail });
    deleted += 1;
  }
  await deleteUnclaimedToken(accountId, removedAt);
  return deleted;
}

async function linkedAt(userId) {
  const res = await docClient.send(
    new GetCommand({
      TableName: TABLE,
      Key: { PK: `USER#${userId}`, SK: "TOKEN" },
      ProjectionExpression: "linkedAt",
      ConsistentRead: true,
    })
  );
  return res.Item?.linkedAt ?? 0;
}

// ── Plans ────────────────────────────────────────────────────────────────────

/** The saved plan, { records, checkedAt }, or null if Ring has to be asked. */
export async function getPlan(userId) {
  const res = await docClient.send(
    new GetCommand({ TableName: TABLE, Key: { PK: `USER#${userId}`, SK: "PLAN" }, ConsistentRead: true })
  );
  return res.Item ?? null;
}

/**
 * May this customer use DoorCheck without a plan? For Ring's reviewers and our
 * own test accounts. `npm run free-access` adds them by a hash of their Ring
 * email, and each entry ends on its own. The accounts Ring's automatic check
 * makes always may: Ring gives them no plan. The email comes from Ring, not from
 * the customer, so nobody else can claim that domain.
 */
export async function hasFreeAccess(userId) {
  const link = await docClient.send(
    new GetCommand({
      TableName: TABLE,
      Key: { PK: `USER#${userId}`, SK: "TOKEN" },
      ProjectionExpression: "ringEmail", // the tokens aren't needed
    })
  );
  const ringEmail = link.Item?.ringEmail;
  if (!ringEmail) return false;
  if (isRingTester(ringEmail)) return true;
  const res = await docClient.send(
    new GetCommand({ TableName: TABLE, Key: { PK: `FREE#${emailHash(ringEmail)}`, SK: "ACCESS" } })
  );
  return Boolean(res.Item) && res.Item.ttl * 1000 > Date.now(); // DynamoDB can take days to remove it
}

const emailHash = (email) => crypto.createHash("sha256").update(email.trim().toLowerCase()).digest("hex");

/**
 * Save a customer's subscriptions, as returned by listSubscriptions.
 * Returns "saved", or why it wasn't: "not_linked" if they removed DoorCheck or
 * linked another Ring account since `askedAt`, "outdated" if an answer from a
 * later request is already there.
 *
 * No saved plan means "not known yet", not "no plan": Ring may report a trial
 * before the customer finishes linking. Ask Ring in that case.
 */
export async function savePlan(userId, records, { accountId, askedAt }) {
  const PK = `USER#${userId}`;
  try {
    await docClient.send(
      new TransactWriteCommand({
        TransactItems: [
          {
            ConditionCheck: {
              TableName: TABLE,
              Key: { PK, SK: "TOKEN" },
              ConditionExpression: "accountId = :account",
              ExpressionAttributeValues: { ":account": accountId },
            },
          },
          {
            Put: {
              TableName: TABLE,
              Item: {
                PK,
                SK: "PLAN",
                records,
                checkedAt: askedAt,
              },
              ConditionExpression: "attribute_not_exists(PK) OR checkedAt <= :asked",
              ExpressionAttributeValues: { ":asked": askedAt },
            },
          },
        ],
      })
    );
    return "saved";
  } catch (err) {
    const [link, plan] = (err.CancellationReasons ?? []).map((r) => r.Code === "ConditionalCheckFailed");
    if (link) return "not_linked";
    if (plan) return "outdated";
    throw err;
  }
}

export async function deletePlan(userId) {
  await docClient.send(
    new DeleteCommand({ TableName: TABLE, Key: { PK: `USER#${userId}`, SK: "PLAN" } })
  );
}

// ── Webhook idempotency ──────────────────────────────────────────────────────
//
// Ring may deliver the same webhook more than once, up to about an hour apart.
// Each request_id is recorded once its event has been handled. The TTL cleans
// the records up after a day.

const WEBHOOK_SEEN_TTL_SECONDS = 24 * 60 * 60;

/** True if this webhook request_id has already been handled. */
export async function isWebhookSeen(requestId) {
  const res = await docClient.send(
    new GetCommand({
      TableName: TABLE,
      Key: { PK: `WEBHOOK#${requestId}`, SK: "SEEN" },
      ConsistentRead: true,
    })
  );
  return Boolean(res.Item);
}

/** Record a webhook request_id as handled. */
export async function markWebhookSeen(requestId) {
  await docClient.send(
    new PutCommand({
      TableName: TABLE,
      Item: {
        PK: `WEBHOOK#${requestId}`,
        SK: "SEEN",
        ttl: Math.floor(Date.now() / 1000) + WEBHOOK_SEEN_TTL_SECONDS,
      },
    })
  );
}

// ── App users (your side of the account link) ───────────────────────────────

export async function getUserByEmail(email) {
  const res = await docClient.send(
    new GetCommand({
      TableName: TABLE,
      Key: { PK: `EMAIL#${email.toLowerCase()}`, SK: "USER" },
      ConsistentRead: true,
    })
  );
  return res.Item || null;
}

/**
 * Find an app user by id. Users are keyed by email, so this scans the table;
 * it's only a fallback for deletion and fine at pilot scale. At larger
 * scale, add a GSI on `id` (or key users by id).
 */
export async function findUserById(userId) {
  let ExclusiveStartKey;
  do {
    const res = await docClient.send(
      new ScanCommand({
        TableName: TABLE,
        FilterExpression: "SK = :sk AND id = :id",
        ExpressionAttributeValues: { ":sk": "USER", ":id": userId },
        ExclusiveStartKey,
      })
    );
    if (res.Items?.length) return res.Items[0];
    ExclusiveStartKey = res.LastEvaluatedKey;
  } while (ExclusiveStartKey);
  return null;
}

async function deleteUserByEmail(email, userId) {
  await ifStillTrue(
    new DeleteCommand({
      TableName: TABLE,
      Key: { PK: `EMAIL#${email.toLowerCase()}`, SK: "USER" },
      ConditionExpression: "attribute_not_exists(PK) OR id = :id",
      ExpressionAttributeValues: { ":id": userId },
    })
  );
}

// ── Signing out everywhere ───────────────────────────────────────────────────

const signedOutKey = (userId) => ({ PK: `USER#${userId}`, SK: "SIGNEDOUT" });

/** End every session this customer has now. By the time the record expires, those sessions have too. */
export async function endSessions(userId, now = Date.now()) {
  const ttl = Math.ceil((now + SESSION_TTL_MS) / 1000);
  await docClient.send(new PutCommand({ TableName: TABLE, Item: { ...signedOutKey(userId), at: now, ttl } }));
}

/** When this customer last signed out everywhere, or 0. */
export async function sessionsEndedAt(userId) {
  const res = await docClient.send(
    new GetCommand({ TableName: TABLE, Key: signedOutKey(userId), ConsistentRead: true })
  );
  return res.Item?.at ?? 0;
}

// ── Passwordless sign-in codes (short-lived email verification codes) ────────
//
//   PASSCODE#<email>  SK = CODE   code, attempts, issuedAt (ms, resend cooldown),
//                                 expiresAt (ms, checked in app),
//                                 ttl (seconds, DynamoDB auto-cleanup)
//
// A code is single-use: verify-code deletes it on success. The TTL is a safety
// net so expired/abandoned codes don't linger in the table.

const PASSCODE_TTL_SECONDS = 11 * 60; // 11-min TTL; logical expiry is 10 min

export async function putPasscode(email, code) {
  await docClient.send(
    new PutCommand({
      TableName: TABLE,
      Item: {
        PK: `PASSCODE#${email.toLowerCase()}`,
        SK: "CODE",
        code,
        attempts: 0,
        issuedAt: Date.now(), // used for the resend cooldown
        expiresAt: Date.now() + 10 * 60 * 1000, // 10 minutes
        ttl: Math.floor(Date.now() / 1000) + PASSCODE_TTL_SECONDS,
      },
    })
  );
}

export async function getPasscode(email) {
  const res = await docClient.send(
    new GetCommand({ TableName: TABLE, Key: { PK: `PASSCODE#${email.toLowerCase()}`, SK: "CODE" } })
  );
  return res.Item || null;
}

/** Count one guess at a code. Returns false once there have been `max`, even if many arrive at the same time. */
export async function countPasscodeAttempt(email, max) {
  try {
    await docClient.send(
      new UpdateCommand({
        TableName: TABLE,
        Key: { PK: `PASSCODE#${email.toLowerCase()}`, SK: "CODE" },
        UpdateExpression: "ADD attempts :one",
        ConditionExpression: "attribute_exists(PK) AND attempts < :max",
        ExpressionAttributeValues: { ":one": 1, ":max": max },
      })
    );
    return true;
  } catch (err) {
    if (err.name === "ConditionalCheckFailedException") return false;
    throw err;
  }
}

const passcodesSentKey = (email) => ({ PK: `PASSCODE#${email.toLowerCase()}`, SK: "SENT" });

/** Count one code sent to this address today (UTC). Returns false, and counts nothing, once there have been `max`. */
export async function countPasscodeSent(email, max, now = Date.now()) {
  const day = new Date(now).toISOString().slice(0, 10);
  try {
    await docClient.send(
      new UpdateCommand({
        TableName: TABLE,
        Key: passcodesSentKey(email),
        UpdateExpression: "ADD sent :one",
        ConditionExpression: "#day = :day AND sent < :max",
        ExpressionAttributeNames: { "#day": "day" },
        ExpressionAttributeValues: { ":one": 1, ":day": day, ":max": max },
      })
    );
    return true;
  } catch (err) {
    if (err.name !== "ConditionalCheckFailedException") throw err;
  }
  // Either today's limit is reached, or this is the first one today.
  try {
    await docClient.send(
      new PutCommand({
        TableName: TABLE,
        Item: { ...passcodesSentKey(email), day, sent: 1, ttl: Math.floor(now / 1000) + 2 * 24 * 60 * 60 },
        ConditionExpression: "attribute_not_exists(PK) OR #day <> :day",
        ExpressionAttributeNames: { "#day": "day" },
        ExpressionAttributeValues: { ":day": day },
      })
    );
    return true;
  } catch (err) {
    if (err.name !== "ConditionalCheckFailedException") throw err;
    return false;
  }
}

/** Start counting again: they signed in, or deleted their account. */
export async function forgetPasscodesSent(email) {
  await docClient.send(new DeleteCommand({ TableName: TABLE, Key: passcodesSentKey(email) }));
}

export async function deletePasscode(email) {
  await docClient.send(
    new DeleteCommand({
      TableName: TABLE,
      Key: { PK: `PASSCODE#${email.toLowerCase()}`, SK: "CODE" },
    })
  );
}
