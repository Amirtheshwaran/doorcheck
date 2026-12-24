import { test, before, after, beforeEach, mock } from "node:test";
import assert from "node:assert/strict";
import { connect } from "node:net";
import express from "express";
import { DynamoDBDocumentClient } from "@aws-sdk/lib-dynamodb";
import { SQSClient } from "@aws-sdk/client-sqs";
import { computeWebhookSignature } from "../src/crypto.js";
import { webhookRouter } from "../src/routes/webhooks.js";
import { listen } from "./lambdaServer.js";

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
  "app_integration_removed",
];

// Stand in for DynamoDB and SQS: record every database command, and keep the
// messages that were queued.
let commands;
let queued;
let failWith;
let logs;
let server;
let url;

function fakeDynamo(command) {
  commands.push(command.constructor.name);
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
  mock.method(SQSClient.prototype, "send", fakeSqs);
  for (const method of ["log", "warn", "error"]) {
    mock.method(console, method, (line) => logs.push(String(line)));
  }
  const app = express();
  app.use(webhookRouter({ signingKey: KEY }));
  server = listen(app);
  await new Promise((resolve) => server.once("listening", resolve));
  url = `http://127.0.0.1:${server.address().port}/webhooks/ring`;
});

after(async () => {
  mock.restoreAll();
  await new Promise((resolve) => server.close(resolve));
});

beforeEach(() => {
  commands = [];
  queued = [];
  failWith = null;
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
  for (const type of QUEUED) {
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

test("a delivery that isn't JSON is rejected like any other bad signature", async () => {
  const res = await fetch(url, { method: "POST", headers: { "Content-Type": "text/plain" }, body: "hello" });
  assert.equal(res.status, 401);
  assert.equal((await fetch(url, { method: "POST" })).status, 401);
  // A signature, but no body and no Content-Length, which fetch can't send.
  const { port } = server.address();
  const reply = await new Promise((resolve, reject) => {
    const socket = connect(port, "127.0.0.1", () =>
      socket.write("POST /webhooks/ring HTTP/1.1\r\nHost: x\r\nX-Signature: x\r\nConnection: close\r\n\r\n"));
    socket.once("data", (data) => resolve(String(data)));
    socket.once("error", reject);
  });
  assert.match(reply, /^HTTP\/1\.1 401/);
});

test("webhook logs never contain Ring account or device IDs", async () => {
  const types = [...QUEUED, "something_new"];
  for (const type of types) {
    assert.equal((await deliver(event(type, { requestId: `req-${type}` }))).status, 200, type);
  }
  assert.ok(logs.length >= types.length);
  for (const line of logs) {
    assert.ok(!line.includes(ACCOUNT_ID), line);
    assert.ok(!line.includes(DEVICE_ID), line);
  }
});
