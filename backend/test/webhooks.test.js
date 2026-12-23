import { test, before, after, beforeEach, mock } from "node:test";
import assert from "node:assert/strict";
import express from "express";
import { DynamoDBDocumentClient } from "@aws-sdk/lib-dynamodb";
import { computeWebhookSignature } from "../src/crypto.js";
import { webhookRouter } from "../src/routes/webhooks.js";

const KEY = "test-signing-key-0123456789abcdef";
const ACCOUNT_ID = "acct-private-42";
const DEVICE_ID = "device-private-77";

// Stands in for DynamoDB: remembers seen request IDs and records every command.
let seen;
let commands;
let failWith;
let logs;
let server;
let url;

function fakeSend(command) {
  const name = command.constructor.name;
  commands.push({ name, input: command.input });
  if (failWith && name === "PutCommand") return Promise.reject(failWith);
  if (name === "PutCommand") {
    const { PK } = command.input.Item;
    if (seen.has(PK)) {
      const err = new Error("The conditional request failed");
      err.name = "ConditionalCheckFailedException";
      return Promise.reject(err);
    }
    seen.add(PK);
  }
  if (name === "DeleteCommand") seen.delete(command.input.Key.PK);
  if (name === "QueryCommand") {
    return Promise.resolve({ Items: [{ userId: "user-1", ringEmail: "pat@example.com" }] });
  }
  return Promise.resolve({});
}

before(async () => {
  mock.method(DynamoDBDocumentClient.prototype, "send", fakeSend);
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
  failWith = null;
  logs = [];
});

// Same shape as Ring's v1.1 payload.
function event(type, requestId = "req-1") {
  return JSON.stringify({
    meta: { version: "1.1", time: "2026-12-22T17:00:00Z", request_id: requestId, account_id: ACCOUNT_ID },
    data: {
      id: `${DEVICE_ID}_${type}_1766422800000`,
      type,
      attributes: { source: DEVICE_ID, source_type: "devices", timestamp: 1766422800000 },
      relationships: { devices: { links: { self: `/v1/devices/${DEVICE_ID}` } } },
    },
  });
}

function deliver(body, signature = computeWebhookSignature(Buffer.from(body), KEY)) {
  return fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-Signature": signature },
    body,
  });
}

test("a signed doorbell press is accepted and shows up in the logs", async () => {
  const res = await deliver(event("button_press"));
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { status: "processed" });
  const entry = logs.map((line) => JSON.parse(line)).find((l) => l.msg === "event received");
  assert.equal(entry.type, "button_press");
});

test("a bad signature is rejected before anything is stored", async () => {
  const res = await deliver(event("button_press"), "sha256=0000");
  assert.equal(res.status, 401);
  assert.equal(commands.length, 0);
});

test("a repeated delivery is acknowledged but handled once", async () => {
  await deliver(event("button_press"));
  const res = await deliver(event("button_press"));
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { status: "duplicate" });
  assert.equal(logs.filter((line) => line.includes('"event received"')).length, 1);
});

test("a storage failure answers 500 so Ring retries", async () => {
  failWith = new Error("throttled");
  assert.equal((await deliver(event("button_press"))).status, 500);
  failWith = null;
  const retry = await deliver(event("button_press"));
  assert.deepEqual(await retry.json(), { status: "processed" });
});

test("webhook logs never contain Ring account or device IDs", async () => {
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
    "app_integration_removed",
    "something_new",
  ];
  for (const type of types) {
    assert.equal((await deliver(event(type, `req-${type}`))).status, 200, type);
  }
  assert.ok(logs.length >= types.length);
  for (const line of logs) {
    assert.ok(!line.includes(ACCOUNT_ID), line);
    assert.ok(!line.includes(DEVICE_ID), line);
  }
});
