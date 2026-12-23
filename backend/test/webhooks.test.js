import { test, before, after, beforeEach, mock } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import express from "express";
import { S3Client } from "@aws-sdk/client-s3";
import { DynamoDBDocumentClient } from "@aws-sdk/lib-dynamodb";
import { SQSClient } from "@aws-sdk/client-sqs";
import { computeWebhookSignature } from "../src/crypto.js";
import { webhookRouter } from "../src/routes/webhooks.js";

const KEY = "test-signing-key-0123456789abcdef";
const ACCOUNT_ID = "acct-private-42";
const DEVICE_ID = "device-private-77";

const QUEUED = [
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

const VISIT = { PK: "HH#user-1", SK: "VISIT#1#a", timerId: "t-1" };

// Stand in for DynamoDB and SQS: remember handled request IDs, record every
// database command, and keep the messages that were queued.
let seen;
let commands;
let queued;
let failWith;
let failOn;
let logs;
let server;
let url;

function fakeDynamo(command) {
  const name = command.constructor.name;
  const { input } = command;
  commands.push({ name, input });
  if (failWith) return Promise.reject(failWith);
  if (failOn && input.Key?.PK === failOn) return Promise.reject(new Error("throttled"));
  if (name === "PutCommand") seen.add(input.Item.PK);
  if (name === "GetCommand") {
    return Promise.resolve(seen.has(input.Key.PK) ? { Item: { PK: input.Key.PK } } : {});
  }
  if (name === "QueryCommand") {
    if (input.ExpressionAttributeValues[":pk"]) return Promise.resolve({ Items: [VISIT] });
    return Promise.resolve({ Items: [{ userId: "user-1", ringEmail: "pat@example.com" }] });
  }
  return Promise.resolve({});
}

function fakeSqs({ input }) {
  if (failWith) return Promise.reject(failWith);
  queued.push(input);
  return Promise.resolve({ MessageId: "m-1" });
}

before(async () => {
  process.env.EVENT_QUEUE_URL = "https://sqs.test/events.fifo";
  mock.method(DynamoDBDocumentClient.prototype, "send", fakeDynamo);
  process.env.PHOTO_BUCKET = "photos-test";
  mock.method(S3Client.prototype, "send", async () => ({}));
  mock.method(SQSClient.prototype, "send", fakeSqs);
  for (const method of ["log", "warn", "error"]) {
    mock.method(console, method, (line) => logs.push(String(line)));
  }
  const app = express();
  app.use(webhookRouter({ signingKey: KEY }));
  await new Promise((resolve) => {
    server = app.listen(0, "127.0.0.1", resolve);
  });
  url = `http://127.0.0.1:${server.address().port}/webhooks/ring`;
});

after(async () => {
  mock.restoreAll();
  await new Promise((resolve) => server.close(resolve));
});

beforeEach(() => {
  seen = new Set();
  commands = [];
  queued = [];
  failWith = null;
  failOn = null;
  logs = [];
});

// Same shape as Ring's v1.1 payloads.
function event(type, { requestId = "req-1", device = DEVICE_ID, account = ACCOUNT_ID } = {}) {
  const attributes = type.startsWith("subscription_")
    ? { source: "subscriptions", source_id: "sub-1", sub_type: "trial", plan_id: null }
    : { source: device, source_type: "devices", timestamp: 1766422800000 };
  return JSON.stringify({
    meta: { version: "1.1", time: "2026-12-22T17:00:00Z", request_id: requestId, account_id: account },
    data: { id: `${device}_${type}_1766422800000`, type, attributes },
  });
}

// Every item the handler tried to delete, alone or in a transaction.
function deletedKeys() {
  return commands
    .flatMap(({ name, input }) =>
      name === "DeleteCommand" ? [input.Key] : (input.TransactItems || []).map((t) => t.Delete.Key)
    )
    .map(({ PK, SK }) => `${PK} ${SK}`);
}

function deliver(body, signature = computeWebhookSignature(Buffer.from(body), KEY)) {
  return fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-Signature": signature },
    body,
  });
}

test("every known event type is queued unchanged and acknowledged", async () => {
  for (const type of QUEUED) {
    const body = event(type, { requestId: `req-${type}` });
    const res = await deliver(body);
    assert.equal(res.status, 200, type);
    assert.deepEqual(await res.json(), { status: "queued" });
    assert.deepEqual(JSON.parse(queued.at(-1).MessageBody), JSON.parse(body));
  }
  assert.equal(queued.length, QUEUED.length);
  assert.equal(commands.length, 0); // nothing else happens before the 200
});

test("a bad or missing signature is rejected and nothing is queued", async () => {
  for (const type of [...QUEUED, "app_integration_removed"]) {
    assert.equal((await deliver(event(type), "sha256=0000")).status, 401);
    assert.equal((await deliver(event(type), "")).status, 401);
  }
  assert.equal(queued.length, 0);
  assert.equal(commands.length, 0);
});

test("events are grouped per device, and subscription events per account", async () => {
  await deliver(event("motion_detected", { requestId: "a" }));
  await deliver(event("button_press", { requestId: "b" }));
  await deliver(event("button_press", { requestId: "c", device: "other-device" }));
  await deliver(event("subscription_activated", { requestId: "d" }));
  await deliver(event("subscription_activated", { requestId: "e", account: "other-account" }));
  const [motion, press, otherDevice, plan, otherPlan] = queued.map((m) => m.MessageGroupId);
  assert.equal(motion, press);
  assert.equal(new Set([press, otherDevice, plan, otherPlan]).size, 4);
});

test("long Ring IDs still fit SQS limits, and a redelivery keeps its deduplication ID", async () => {
  const body = event("button_press", { device: "d".repeat(300), requestId: "r".repeat(300) });
  await deliver(body);
  await deliver(body);
  const [first, second] = queued;
  assert.ok(first.MessageGroupId.length <= 128);
  assert.ok(first.MessageDeduplicationId.length <= 128);
  assert.equal(first.MessageDeduplicationId, second.MessageDeduplicationId);
});

test("a queue failure answers 500 so Ring retries", async () => {
  failWith = new Error("throttled");
  assert.equal((await deliver(event("button_press"))).status, 500);
  failWith = null;
  assert.equal((await deliver(event("button_press"))).status, 200);
  assert.equal(queued.length, 1);
});

test("an unknown event type is acknowledged but not queued", async () => {
  const res = await deliver(event("something_new"));
  assert.deepEqual([res.status, await res.json()], [200, { status: "ignored" }]);
  assert.equal(queued.length, 0);
});

test("removing DoorCheck deletes the customer's data before the reply", async () => {
  const res = await deliver(event("app_integration_removed"));
  assert.deepEqual([res.status, await res.json()], [200, { status: "processed" }]);
  assert.equal(queued.length, 0);
  assert.deepEqual(deletedKeys().sort(), [
    "EMAIL#pat@example.com USER",
    "HH#user-1 META",
    "HH#user-1 VISIT#1#a",
    "PASSCODE#pat@example.com CODE",
    "TIMER#t-1 VISIT",
    `UNCLAIMED#${ACCOUNT_ID} TOKEN`,
    "USER#user-1 DELETING",
    "USER#user-1 PLAN",
    "USER#user-1 TOKEN",
    `WAITLIST#${createHash("sha256").update("pat@example.com").digest("hex")} SIGNUP`,
  ]);
});

test("a repeated removal can't delete data again after the customer relinks", async () => {
  await deliver(event("app_integration_removed"));
  commands = [];
  const res = await deliver(event("app_integration_removed"));
  assert.deepEqual([res.status, await res.json()], [200, { status: "duplicate" }]);
  assert.deepEqual(deletedKeys(), []);
});

test("a removal that fails halfway keeps the token, so the retry can finish", async () => {
  failOn = "EMAIL#pat@example.com";
  assert.equal((await deliver(event("app_integration_removed"))).status, 500);
  assert.ok(!deletedKeys().some((key) => key.startsWith("USER#")));
  failOn = null;
  assert.deepEqual(await (await deliver(event("app_integration_removed"))).json(), { status: "processed" });
});

test("webhook logs never contain Ring account or device IDs", async () => {
  const types = [...QUEUED, "app_integration_removed", "something_new"];
  for (const type of types) {
    assert.equal((await deliver(event(type, { requestId: `req-${type}` }))).status, 200, type);
  }
  assert.ok(logs.length >= types.length);
  for (const line of logs) {
    assert.ok(!line.includes(ACCOUNT_ID), line);
    assert.ok(!line.includes(DEVICE_ID), line);
  }
});
