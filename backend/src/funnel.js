import { GetCommand, TransactWriteCommand } from "@aws-sdk/lib-dynamodb";
import { docClient, TABLE } from "./table.js";
import { createLogger } from "./logger.js";

const log = createLogger("funnel");

/**
 * How far customers get, from linking their Ring account to paying, so we can
 * see where they stop (docs/PRODUCT_SPEC.md 4.14). `npm run funnel` shows it.
 *
 * Each home counts once per step, in the week it linked. The home's own record
 * (USER#<id> / STEPS) has the dates and is deleted with the account. The totals
 * (FUNNEL#<week> / COUNT) are only numbers, so they stay.
 *
 * Counting never gets in the way: a step that can't be counted is only logged.
 */

/** In the order customers usually reach them. */
const USE = ["linked", "setup", "testRing", "visit", "answered"];
const PLAN = { TRIAL: "trial", TRIAL_ENDED: "trialEnded", PAID: "paid", PAID_ENDED: "paidEnded" };

const RING_CHECK_DOMAIN = "@certagent.developer.ring.com";

/** Is this one of the accounts Ring checks DoorCheck with? */
export const isRingTester = (email) => Boolean(email?.trim().toLowerCase().endsWith(RING_CHECK_DOMAIN));

/** The Monday of that week in UTC, as YYYY-MM-DD. */
export function weekOf(time) {
  const day = new Date(time);
  day.setUTCDate(day.getUTCDate() - ((day.getUTCDay() + 6) % 7));
  return day.toISOString().slice(0, 10);
}

const read = async (Key, ProjectionExpression) =>
  (await docClient.send(new GetCommand({ TableName: TABLE, Key, ProjectionExpression, ConsistentRead: true }))).Item;

/** Add one to each of these totals for a week. */
const addTo = (week, names) => ({
  Update: {
    TableName: TABLE,
    Key: { PK: `FUNNEL#${week}`, SK: "COUNT" },
    UpdateExpression: `ADD ${names.map((_, i) => `#n${i} :one`).join(", ")}`,
    ExpressionAttributeNames: Object.fromEntries(names.map((n, i) => [`#n${i}`, n])),
    ExpressionAttributeValues: { ":one": 1 },
  },
});

/** Run `attempt` again if another request changed the same record at that moment. */
async function counting(attempt) {
  for (let tries = 3; ; tries -= 1) {
    try {
      return await attempt();
    } catch (err) {
      if (err.name === "TransactionCanceledException" && tries > 1) continue;
      return log.warn("step not counted", { error: err.name });
    }
  }
}

/** A customer reached a step. Safe to call every time it happens. */
export const countStep = (userId, step, now = Date.now()) =>
  counting(async () => {
    const PK = `USER#${userId}`;
    const steps = await read({ PK, SK: "STEPS" });
    if (steps?.[step]) return;
    const link = await read({ PK, SK: "TOKEN" }, "linkedAt, createdAt, ringEmail");
    if (!link || isRingTester(link.ringEmail)) return;

    // Homes from before we counted, or whose first count failed, get "linked" now.
    const names = [...new Set(["linked", step])].filter((s) => !steps?.[s]);
    const week = steps?.week ?? weekOf(link.linkedAt ?? link.createdAt ?? now);
    await docClient.send(
      new TransactWriteCommand({
        TransactItems: [
          // Not while the account is being deleted, or this would outlive it.
          { ConditionCheck: { TableName: TABLE, Key: { PK, SK: "TOKEN" }, ConditionExpression: "attribute_exists(PK)" } },
          {
            ConditionCheck: {
              TableName: TABLE,
              Key: { PK, SK: "DELETING" },
              ConditionExpression: "attribute_not_exists(PK) OR blockedUntil < :now",
              ExpressionAttributeValues: { ":now": now },
            },
          },
          {
            Update: {
              TableName: TABLE,
              Key: { PK, SK: "STEPS" },
              UpdateExpression: `SET #week = :week, ${names.map((_, i) => `#n${i} = :now`).join(", ")}`,
              ConditionExpression: names.map((_, i) => `attribute_not_exists(#n${i})`).join(" AND "),
              ExpressionAttributeNames: { "#week": "week", ...Object.fromEntries(names.map((n, i) => [`#n${i}`, n])) },
              ExpressionAttributeValues: { ":week": week, ":now": now },
            },
          },
          addTo(week, names),
        ],
      })
    );
  });

/** Count what Ring says about a customer's plan. `state` is from doorcheck/plan.js. */
export const countPlan = async (userId, state) => {
  if (PLAN[state]) await countStep(userId, PLAN[state]);
};

/** A customer's account is about to be deleted. Counts how far they got, and forgets their dates. */
export const countRemoval = (userId) =>
  counting(async () => {
    const Key = { PK: `USER#${userId}`, SK: "STEPS" };
    const steps = await read(Key);
    if (!steps) return;
    const furthest = USE.findLast((s) => steps[s]) ?? "linked";
    await docClient.send(
      new TransactWriteCommand({
        TransactItems: [
          { Delete: { TableName: TABLE, Key, ConditionExpression: "attribute_exists(PK)" } },
          addTo(steps.week, ["removed", `removedAfter_${furthest}`]),
        ],
      })
    );
  });
