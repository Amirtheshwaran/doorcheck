import { test, before, after, beforeEach, mock } from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import { S3Client } from "@aws-sdk/client-s3";
import { DynamoDBDocumentClient } from "@aws-sdk/lib-dynamodb";
import { putClaimedToken, deleteAccountData } from "../src/db.js";
import { readPlan } from "../src/doorcheck/plan.js";
import { handleQueuedEvent } from "../src/eventWorker.js";

const ACCOUNT_ID = "acct-private-42";
const DEVICE_ID = "device-private-77";
const config = { clientId: "client", clientSecret: "secret" };

// Stand in for DynamoDB and Ring's Subscriptions API.
let items;
let ring;
let ringCalls;
let logs;

const keyOf = ({ PK, SK }) => `${PK} ${SK}`;

async function fakeDynamo(command) {
  const { input } = command;
  switch (command.constructor.name) {
    case "PutCommand":
      items.set(keyOf(input.Item), input.Item);
      return {};
    case "GetCommand":
      return { Item: items.get(keyOf(input.Key)) };
    case "DeleteCommand":
      items.delete(keyOf(input.Key));
      return {};
    case "QueryCommand": {
      const account = input.ExpressionAttributeValues[":a"];
      return { Items: [...items.values()].filter((i) => i.status === "CLAIMED" && i.accountId === account) };
    }
    case "TransactWriteCommand": {
      if (input.TransactItems[0].Delete) {
        for (const t of input.TransactItems) items.delete(keyOf(t.Delete.Key));
        return {};
      }
      if (input.TransactItems[1].Delete) { // linking: the new token in, the old plan out
        items.set(keyOf(input.TransactItems[0].Put.Item), input.TransactItems[0].Put.Item);
        items.delete(keyOf(input.TransactItems[1].Delete.Key));
        return {};
      }
      const [{ ConditionCheck }, { Put }] = input.TransactItems;
      if (!items.has(keyOf(ConditionCheck.Key))) {
        const err = new Error("Transaction cancelled");
        err.name = "TransactionCanceledException";
        err.CancellationReasons = [{ Code: "ConditionalCheckFailed" }, { Code: "None" }];
        throw err;
      }
      items.set(keyOf(Put.Item), Put.Item);
      return {};
    }
    default:
      throw new Error(`Unexpected ${command.constructor.name}`);
  }
}

function subscriptions(...list) {
  return Response.json({
    data: list.map(([sub_type, status]) => ({ id: "sub-1", attributes: { sub_type, status } })),
  });
}

function event(type, requestId = "req-1") {
  return {
    meta: { version: "1.1", request_id: requestId, account_id: ACCOUNT_ID },
    data: { type, attributes: { source: DEVICE_ID, source_type: "devices" } },
  };
}

const plan = () => items.get("USER#user-1 PLAN");
const isActive = () => readPlan(plan().records).active;
const logged = (msg) => logs.filter((line) => JSON.parse(line).msg === msg).length;

before(() => {
  process.env.TOKEN_ENCRYPTION_KEY = crypto.randomBytes(32).toString("base64");
  mock.method(DynamoDBDocumentClient.prototype, "send", fakeDynamo);
  process.env.PHOTO_BUCKET = "photos-test";
  mock.method(S3Client.prototype, "send", async () => ({}));
  mock.method(globalThis, "fetch", async () => {
    ringCalls += 1;
    return ring();
  });
  for (const method of ["log", "warn", "error"]) {
    mock.method(console, method, (line) => logs.push(String(line)));
  }
});
after(() => mock.restoreAll());

beforeEach(async () => {
  items = new Map();
  ringCalls = 0;
  logs = [];
  ring = () => subscriptions(["trial", "active"]);
  await putClaimedToken("user-1", {
    accountId: ACCOUNT_ID,
    accessToken: "access",
    refreshToken: "refresh",
    expiresIn: 14400,
  });
});

test("every queued event type is handled once, without IDs in the logs", async () => {
  const types = [
    "button_press",
    "motion_detected",
    "device_added",
    "device_removed",
    "device_online",
    "device_offline",
    "subscription_activated",
    "subscription_deactivated",
    "app_integration_added",
  ];
  for (const type of types) {
    await handleQueuedEvent(event(type, `req-${type}`), config);
    await handleQueuedEvent(event(type, `req-${type}`), config);
  }
  assert.equal(logged("event handled"), types.length);
  assert.equal(logged("duplicate event skipped"), types.length);
  assert.ok(!logs.join().includes(ACCOUNT_ID) && !logs.join().includes(DEVICE_ID));
});

test("the saved plan follows Ring's answer, not the event", async () => {
  await handleQueuedEvent(event("subscription_activated", "a"), config);
  assert.equal(isActive(), true);

  // One subscription ended, but another still covers the customer.
  ring = () => subscriptions(["trial", "inactive"], ["paid", "active"]);
  await handleQueuedEvent(event("subscription_deactivated", "b"), config);
  assert.equal(isActive(), true);

  ring = () => subscriptions(["paid", "inactive"]);
  await handleQueuedEvent(event("subscription_deactivated", "c"), config);
  assert.equal(isActive(), false);
});

test("a Ring failure clears the old plan and throws, so the retry works", async () => {
  await handleQueuedEvent(event("subscription_activated", "earlier"), config);
  assert.equal(isActive(), true);
  ring = () => new Response("", { status: 503 });
  await assert.rejects(handleQueuedEvent(event("subscription_activated"), config));
  assert.equal(plan(), undefined);

  ring = () => subscriptions(["trial", "active"]);
  await handleQueuedEvent(event("subscription_activated"), config);
  assert.equal(isActive(), true);
});

test("a customer who has to link again keeps no outdated plan", async () => {
  await handleQueuedEvent(event("subscription_activated", "earlier"), config);
  ring = () => Response.json({ error: "invalid_grant" }, { status: 401 }); // access and refresh tokens both rejected
  await handleQueuedEvent(event("subscription_deactivated"), config);
  assert.equal(plan(), undefined);
  assert.equal(logged("plan cleared, customer has to link again"), 1);
});

test("events for a customer who removed DoorCheck are dropped", async () => {
  await deleteAccountData({ userId: "user-1", email: "pat@example.com", accountId: ACCOUNT_ID });
  await handleQueuedEvent(event("subscription_activated"), config);
  assert.equal(ringCalls, 0);
  assert.equal(items.size, 0);
  assert.equal(logged("event dropped, account not linked"), 1);
});

test("a removal while the plan is loading leaves no plan behind", async () => {
  ring = async () => {
    await deleteAccountData({ userId: "user-1", email: "pat@example.com" });
    return subscriptions(["trial", "active"]);
  };
  await handleQueuedEvent(event("subscription_activated"), config);
  assert.equal(plan(), undefined);
});
