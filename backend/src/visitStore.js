import crypto from "crypto";
import { setTimeout } from "timers/promises";
import {
  DeleteCommand,
  GetCommand,
  PutCommand,
  QueryCommand,
  TransactWriteCommand,
} from "@aws-sdk/lib-dynamodb";
import { deletePhotos } from "./photoStore.js";
import { docClient, TABLE } from "./table.js";

/**
 * Households and visits in DynamoDB.
 *
 *   Household  PK = HH#<householdId>  SK = META
 *   Visit      PK = HH#<householdId>  SK = VISIT#<firstRingAt>#<event hash>
 *   Push       PK = HH#<householdId>  SK = PUSH#<memberId>#<endpoint hash>   (one browser)
 *   Summary    PK = HH#<householdId>  SK = SUMMARY#<date>#<memberId>   (that week's email was sent)
 *   Offline    PK = HH#<householdId>  SK = OFFLINE#<deviceId>   (until the doorbell is back)
 *   Outage     PK = HH#<householdId>  SK = OUTAGE#<until>#<deviceId>   (a long one that's over, for the summary)
 *   Timer      PK = TIMER#<timerId>   SK = VISIT   (points to the visit, or to the doorbell that went offline)
 *
 * v1 has one household per linked user, so the household ID is the user ID.
 * A visit ID is "<householdId>/<firstRingAt>/<event hash>", which is enough to
 * find the visit without an index.
 */

const RECENT_VISITS = 10;
const MAX_ATTEMPTS = 5;

const householdKey = (householdId) => ({ PK: `HH#${householdId}`, SK: "META" });

export const visitId = (householdId, firstRingAt, eventHash) =>
  `${householdId}/${firstRingAt}/${eventHash}`;

function visitKey(id) {
  const [householdId, firstRingAt, eventHash] = String(id).split("/");
  return { PK: `HH#${householdId}`, SK: `VISIT#${firstRingAt}#${eventHash}` };
}

const timerKey = (timerId) => ({ PK: `TIMER#${timerId}`, SK: "VISIT" });

// Present while an account is being deleted, so nothing can save a household or
// link the account in between. It expires in case the deletion fails and is never retried.
export const deletionKey = (userId) => ({ PK: `USER#${userId}`, SK: "DELETING" });
const DELETION_BLOCK_MS = 60 * 1000;

function withoutKeys({ PK, SK, ...item }) {
  return item;
}

export async function getHousehold(householdId) {
  const res = await docClient.send(
    new GetCommand({ TableName: TABLE, Key: householdKey(householdId), ConsistentRead: true })
  );
  return res.Item ? withoutKeys(res.Item) : null;
}

/**
 * Save a household. Written only while the owner's Ring link exists and
 * isn't being deleted, so it can't reappear after they delete their data.
 * `condition` holds DynamoDB condition fields for the household itself.
 * Returns the saved household, "not_linked", or "changed" if the condition failed.
 */
async function writeHousehold(household, condition) {
  const item = { ...household, version: crypto.randomUUID() };
  try {
    await docClient.send(
      new TransactWriteCommand({
        TransactItems: [
          {
            ConditionCheck: {
              TableName: TABLE,
              Key: { PK: `USER#${household.id}`, SK: "TOKEN" },
              ConditionExpression: "attribute_exists(PK)",
            },
          },
          {
            ConditionCheck: {
              TableName: TABLE,
              Key: deletionKey(household.id),
              ConditionExpression: "attribute_not_exists(PK) OR blockedUntil < :now",
              ExpressionAttributeValues: { ":now": Date.now() },
            },
          },
          { Put: { TableName: TABLE, Item: { ...householdKey(household.id), ...item }, ...condition } },
        ],
      })
    );
    return item;
  } catch (err) {
    const reasons = (err.CancellationReasons || []).map((r) => r.Code);
    if (reasons.slice(0, 2).includes("ConditionalCheckFailed")) return "not_linked";
    // A conflict means another save was touching the same records.
    if (reasons[2] === "ConditionalCheckFailed" || reasons.includes("TransactionConflict")) return "changed";
    throw err;
  }
}

/** Replace a household, whatever was saved before. Returns false if the account isn't linked. */
export async function putHousehold(household) {
  const saved = await writeHousehold(household);
  if (saved === "changed") throw new Error("Household is being changed; try again");
  return saved !== "not_linked";
}

/**
 * Change a household with a pure function, which gets the saved one or null.
 * It runs again if someone else saved in between, so two people editing
 * different things don't undo each other. Return the same object from `change`
 * to leave it as it is, or throw to give up. Returns the saved household, or
 * null if the account isn't linked.
 */
export async function updateHousehold(householdId, change) {
  for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt += 1) {
    const current = await getHousehold(householdId);
    const next = change(current);
    if (next === current) return current;
    const saved = await writeHousehold(next, unchangedSince(current));
    if (saved === "not_linked") return null;
    if (saved !== "changed") return saved;
    await setTimeout(Math.random() * 50 * (attempt + 1)); // so two savers don't keep colliding
  }
  throw new Error("Household kept changing; try again");
}

function unchangedSince(household) {
  if (!household) return { ConditionExpression: "attribute_not_exists(PK)" };
  // Saved before households had versions.
  if (!household.version) return { ConditionExpression: "attribute_exists(PK) AND attribute_not_exists(version)" };
  return { ConditionExpression: "version = :read", ExpressionAttributeValues: { ":read": household.version } };
}

export async function getVisit(id) {
  const res = await docClient.send(
    new GetCommand({ TableName: TABLE, Key: visitKey(id), ConsistentRead: true })
  );
  return res.Item ? withoutKeys(res.Item) : null;
}

export async function findVisitByTimer(timerId) {
  const res = await docClient.send(
    new GetCommand({ TableName: TABLE, Key: timerKey(timerId), ConsistentRead: true })
  );
  return res.Item?.visitId ?? null;
}

const outageKey = (householdId, deviceId) => ({ PK: `HH#${householdId}`, SK: `OFFLINE#${deviceId}` });

/**
 * Note that a doorbell went offline: { householdId, deviceId, timerId, since }.
 * Returns what's saved, which is the earlier note if there is one, or null if
 * the household is gone. Deleting the household deletes these too.
 */
export async function createOutage(outage) {
  const { householdId, deviceId, timerId } = outage;
  try {
    await docClient.send(
      new TransactWriteCommand({
        TransactItems: [
          {
            ConditionCheck: {
              TableName: TABLE,
              Key: householdKey(householdId),
              ConditionExpression: "attribute_exists(PK)",
            },
          },
          {
            Put: {
              TableName: TABLE,
              Item: { ...outageKey(householdId, deviceId), ...outage },
              ConditionExpression: "attribute_not_exists(PK)",
            },
          },
          { Put: { TableName: TABLE, Item: { ...timerKey(timerId), householdId, deviceId } } },
        ],
      })
    );
    return outage;
  } catch (err) {
    const [household, existing] = (err.CancellationReasons || []).map((r) => r.Code);
    if (household === "ConditionalCheckFailed") return null;
    if (existing === "ConditionalCheckFailed") return getOutage(householdId, deviceId);
    throw err;
  }
}

export async function getOutage(householdId, deviceId) {
  const res = await docClient.send(
    new GetCommand({ TableName: TABLE, Key: outageKey(householdId, deviceId), ConsistentRead: true })
  );
  return res.Item ? withoutKeys(res.Item) : null;
}

/** The outage a timer was started for, or null if it's over. */
export async function findOutageByTimer(timerId) {
  const res = await docClient.send(
    new GetCommand({ TableName: TABLE, Key: timerKey(timerId), ConsistentRead: true })
  );
  const outage = res.Item?.deviceId && (await getOutage(res.Item.householdId, res.Item.deviceId));
  return outage?.timerId === timerId ? outage : null;
}

/** Remember that the owner knows. Does nothing if the outage is over. */
export async function markOutageTold(outage, toldAt) {
  try {
    await docClient.send(
      new PutCommand({
        TableName: TABLE,
        Item: { ...outageKey(outage.householdId, outage.deviceId), ...outage, toldAt },
        ConditionExpression: "timerId = :timer",
        ExpressionAttributeValues: { ":timer": outage.timerId },
      })
    );
  } catch (err) {
    if (err.name !== "ConditionalCheckFailedException") throw err;
  }
}

export async function endOutage({ householdId, deviceId, timerId }) {
  await docClient.send(new DeleteCommand({ TableName: TABLE, Key: timerKey(timerId) }));
  await docClient.send(new DeleteCommand({ TableName: TABLE, Key: outageKey(householdId, deviceId) }));
}

// Longer than the 5 weeks a monthly summary can cover.
const OUTAGE_KEPT_MS = 45 * 24 * 60 * 60 * 1000;

/** End an outage and keep when it was. Does nothing if it's already over, or the household is gone. */
export async function finishOutage({ householdId, deviceId, timerId, since }, until) {
  const ttl = Math.ceil((until + OUTAGE_KEPT_MS) / 1000);
  try {
    await docClient.send(
      new TransactWriteCommand({
        TransactItems: [
          {
            ConditionCheck: {
              TableName: TABLE,
              Key: householdKey(householdId),
              ConditionExpression: "attribute_exists(PK)",
            },
          },
          {
            Delete: {
              TableName: TABLE,
              Key: outageKey(householdId, deviceId),
              ConditionExpression: "timerId = :timer",
              ExpressionAttributeValues: { ":timer": timerId },
            },
          },
          { Delete: { TableName: TABLE, Key: timerKey(timerId) } },
          {
            Put: {
              TableName: TABLE,
              Item: { PK: `HH#${householdId}`, SK: `OUTAGE#${until}#${deviceId}`, deviceId, since, until, ttl },
            },
          },
        ],
      })
    );
  } catch (err) {
    if (!err.CancellationReasons?.some((r) => r.Code === "ConditionalCheckFailed")) throw err;
  }
}

/** Long outages that ended at `from` or later, oldest first: [{ deviceId, since, until }]. */
export async function outagesSince(householdId, from) {
  const res = await docClient.send(
    new QueryCommand({
      TableName: TABLE,
      KeyConditionExpression: "PK = :pk AND SK BETWEEN :from AND :to",
      ExpressionAttributeValues: { ":pk": `HH#${householdId}`, ":from": `OUTAGE#${from}`, ":to": "OUTAGE#~" },
    })
  );
  return (res.Items || []).map(withoutKeys);
}

/** The household's latest visits, newest first. */
export async function recentVisits(householdId, limit = RECENT_VISITS) {
  const res = await docClient.send(
    new QueryCommand({
      TableName: TABLE,
      KeyConditionExpression: "PK = :pk AND begins_with(SK, :sk)",
      ExpressionAttributeValues: { ":pk": `HH#${householdId}`, ":sk": "VISIT#" },
      ScanIndexForward: false,
      Limit: limit,
      ConsistentRead: true,
    })
  );
  return (res.Items || []).map(withoutKeys);
}

/** Visits whose first ring was at `from` or later and before `to`, oldest first. */
export async function visitsBetween(householdId, from, to) {
  const visits = [];
  let ExclusiveStartKey;
  do {
    const res = await docClient.send(
      new QueryCommand({
        TableName: TABLE,
        KeyConditionExpression: "PK = :pk AND SK BETWEEN :from AND :to",
        ExpressionAttributeValues: { ":pk": `HH#${householdId}`, ":from": `VISIT#${from}`, ":to": `VISIT#${to}` },
        ExclusiveStartKey,
      })
    );
    visits.push(...(res.Items || []).map(withoutKeys));
    ExclusiveStartKey = res.LastEvaluatedKey;
  } while (ExclusiveStartKey);
  return visits;
}

/**
 * One page of visits, newest first: { visits, next }. `next` is null on the last
 * page. Pass it as `after` to get the page that follows. Time moves on between
 * pages, so `after` can be older than `from` by then, which means there are no more.
 */
export async function visitsPage(householdId, { from, to, after, limit }) {
  const afterAt = after && Number(after.split("#")[0]);
  if (after && (afterAt < from || afterAt >= to)) return { visits: [], next: null };
  const PK = `HH#${householdId}`;
  const res = await docClient.send(
    new QueryCommand({
      TableName: TABLE,
      KeyConditionExpression: "PK = :pk AND SK BETWEEN :from AND :to",
      ExpressionAttributeValues: { ":pk": PK, ":from": `VISIT#${from}`, ":to": `VISIT#${to}` },
      ScanIndexForward: false,
      Limit: limit + 1, // one more, to know whether another page follows
      ExclusiveStartKey: after && { PK, SK: `VISIT#${after}` },
    })
  );
  const items = res.Items || [];
  const page = items.slice(0, limit);
  return {
    visits: page.map(withoutKeys),
    next: items.length > limit ? page.at(-1).SK.slice("VISIT#".length) : null,
  };
}

const SUMMARY_KEPT_MS = 14 * 24 * 60 * 60 * 1000;
const summaryKey = (householdId, date, memberId) => ({
  PK: `HH#${householdId}`,
  SK: `SUMMARY#${date}#${memberId}`,
});

/** Claim one member's weekly email. Returns false if it's been sent, or the household is gone. */
export async function claimSummary(householdId, date, memberId) {
  try {
    await docClient.send(
      new TransactWriteCommand({
        TransactItems: [
          {
            ConditionCheck: {
              TableName: TABLE,
              Key: householdKey(householdId),
              ConditionExpression: "attribute_exists(PK)",
            },
          },
          {
            Put: {
              TableName: TABLE,
              Item: {
                ...summaryKey(householdId, date, memberId),
                ttl: Math.ceil((Date.now() + SUMMARY_KEPT_MS) / 1000),
              },
              ConditionExpression: "attribute_not_exists(PK)",
            },
          },
        ],
      })
    );
    return true;
  } catch (err) {
    if (err.CancellationReasons?.some((r) => r.Code === "ConditionalCheckFailed")) return false;
    throw err;
  }
}

/** Give up a claim, so a later run sends the email. */
export async function releaseSummary(householdId, date, memberId) {
  await docClient.send(new DeleteCommand({ TableName: TABLE, Key: summaryKey(householdId, date, memberId) }));
}

/**
 * Save a new visit. Returns the stored visit, which is the existing one if a
 * retried event already created it, or null if the household is gone.
 */
export async function createVisit(visit) {
  const item = { ...visit, version: 1 };
  try {
    await docClient.send(
      new TransactWriteCommand({
        TransactItems: [
          {
            ConditionCheck: {
              TableName: TABLE,
              Key: householdKey(visit.householdId),
              ConditionExpression: "attribute_exists(PK)",
            },
          },
          {
            Put: {
              TableName: TABLE,
              Item: { ...visitKey(visit.id), ...item },
              ConditionExpression: "attribute_not_exists(PK)",
            },
          },
          { Put: { TableName: TABLE, Item: { ...timerKey(visit.timerId), visitId: visit.id } } },
        ],
      })
    );
    return item;
  } catch (err) {
    const [household, existing] = (err.CancellationReasons || []).map((r) => r.Code);
    if (household === "ConditionalCheckFailed") return null;
    if (existing === "ConditionalCheckFailed") return getVisit(visit.id);
    throw err;
  }
}

/**
 * Change a visit with a pure function. Rings, timers, and answers can all land
 * at the same moment, so each write checks the version it read, and `change`
 * runs again on the newer visit if another write got there first. Return the
 * same object from `change` to leave the visit as it is.
 *
 * Returns the current visit, or null if it no longer exists.
 */
export async function updateVisit(id, change) {
  for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt += 1) {
    const visit = await getVisit(id);
    if (!visit) return null;
    const next = change(visit);
    if (next === visit) return visit;
    const item = { ...next, version: visit.version + 1 };
    try {
      await docClient.send(
        new PutCommand({
          TableName: TABLE,
          Item: { ...visitKey(id), ...item },
          ConditionExpression: "version = :read",
          ExpressionAttributeValues: { ":read": visit.version },
        })
      );
      return item;
    } catch (err) {
      if (err.name !== "ConditionalCheckFailedException") throw err;
    }
  }
  throw new Error("Visit kept changing; try again");
}

const pushKey = (householdId, memberId, endpoint) => ({
  PK: `HH#${householdId}`,
  SK: `PUSH#${memberId}#${crypto.createHash("sha256").update(endpoint).digest("hex").slice(0, 32)}`,
});

/** Remember a member's browser. Returns false if the household is gone. */
export async function putPushSubscription(householdId, memberId, { endpoint, keys }) {
  try {
    await docClient.send(
      new TransactWriteCommand({
        TransactItems: [
          {
            ConditionCheck: {
              TableName: TABLE,
              Key: householdKey(householdId),
              ConditionExpression: "attribute_exists(PK)",
            },
          },
          {
            Put: {
              TableName: TABLE,
              Item: {
                ...pushKey(householdId, memberId, endpoint),
                memberId,
                endpoint,
                keys,
                createdAt: Date.now(),
              },
            },
          },
        ],
      })
    );
    return true;
  } catch (err) {
    if (err.CancellationReasons?.[0]?.Code === "ConditionalCheckFailed") return false;
    throw err;
  }
}

/** The browsers where a member turned notifications on: [{ memberId, endpoint, keys }]. */
export async function listPushSubscriptions(householdId, memberId) {
  const res = await docClient.send(
    new QueryCommand({
      TableName: TABLE,
      KeyConditionExpression: "PK = :pk AND begins_with(SK, :sk)",
      ExpressionAttributeValues: { ":pk": `HH#${householdId}`, ":sk": `PUSH#${memberId}#` },
      ConsistentRead: true,
    })
  );
  return (res.Items || []).map(withoutKeys);
}

export async function deletePushSubscription(householdId, memberId, endpoint) {
  await docClient.send(
    new DeleteCommand({ TableName: TABLE, Key: pushKey(householdId, memberId, endpoint) })
  );
}

/** Forget every browser where this member turned notifications on, except the one at `keep`. */
export async function deletePushSubscriptions(householdId, memberId, { keep } = {}) {
  const subscriptions = (await listPushSubscriptions(householdId, memberId)).filter((s) => s.endpoint !== keep);
  await Promise.all(subscriptions.map((s) => deletePushSubscription(householdId, memberId, s.endpoint)));
}

/** Block new households and links for this user until db.js deleteLink removes the block, or for a minute. */
export async function blockHousehold(userId) {
  const blockedUntil = Date.now() + DELETION_BLOCK_MS;
  await docClient.send(
    new PutCommand({
      TableName: TABLE,
      Item: { ...deletionKey(userId), blockedUntil, ttl: Math.ceil(blockedUntil / 1000) },
    })
  );
}

export async function unblockHousehold(userId) {
  await docClient.send(new DeleteCommand({ TableName: TABLE, Key: deletionKey(userId) }));
}

/**
 * Delete a household with its visits, photos, and push subscriptions. The
 * household goes first: nothing can add a visit after that, and a running visit
 * timer stops at its next step. Photos go last: one that's being saved right
 * now is either listed by then, or removed by snapshot.js, which finds its visit gone.
 */
export async function deleteHousehold(householdId) {
  const remove = (Key) => docClient.send(new DeleteCommand({ TableName: TABLE, Key }));
  await remove(householdKey(householdId));
  let ExclusiveStartKey;
  do {
    const res = await docClient.send(
      new QueryCommand({
        TableName: TABLE,
        KeyConditionExpression: "PK = :pk",
        ExpressionAttributeValues: { ":pk": `HH#${householdId}` },
        ConsistentRead: true,
        Limit: 25,
        ExclusiveStartKey,
      })
    );
    await Promise.all(
      (res.Items || []).map(async ({ PK, SK, timerId }) => {
        if (timerId) await remove(timerKey(timerId));
        await remove({ PK, SK });
      })
    );
    ExclusiveStartKey = res.LastEvaluatedKey;
  } while (ExclusiveStartKey);
  await deletePhotos(householdId);
}
