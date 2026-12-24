import { test, before, after, beforeEach, mock } from "node:test";
import assert from "node:assert/strict";
import { SESClient } from "@aws-sdk/client-ses";
import { DynamoDBDocumentClient } from "@aws-sdk/lib-dynamodb";
import { createApp } from "../src/app.js";
import { listen } from "./lambdaServer.js";

const EMAIL = "priya@example.com";
const saved = { secret: process.env.RING_CLIENT_SECRET, from: process.env.SES_FROM_EMAIL };
let server;
let origin;
let items;
let codes; // every code that was emailed

const keyOf = ({ PK, SK }) => `${PK}/${SK}`;
const refuse = () => {
  throw Object.assign(new Error("no"), { name: "ConditionalCheckFailedException" });
};

async function fakeDynamo({ constructor: { name }, input }) {
  const values = input.ExpressionAttributeValues ?? {};
  const item = items.get(keyOf(input.Item ?? input.Key));
  if (name === "GetCommand") return { Item: item && { ...item } };
  if (name === "DeleteCommand") items.delete(keyOf(input.Key));
  if (name === "PutCommand") {
    if (input.ConditionExpression && item && item.day === values[":day"]) refuse();
    items.set(keyOf(input.Item), { ...input.Item });
  }
  if (name === "UpdateCommand") {
    const field = input.Key.SK === "SENT" ? "sent" : "attempts";
    if (!item || (values[":day"] && item.day !== values[":day"]) || item[field] >= values[":max"]) refuse();
    item[field] += 1;
  }
  return {};
}

before(async () => {
  Object.assign(process.env, { RING_CLIENT_SECRET: "test-client-secret", SES_FROM_EMAIL: "hello@example.com" });
  mock.method(DynamoDBDocumentClient.prototype, "send", (command) => fakeDynamo(command));
  mock.method(SESClient.prototype, "send", async ({ input }) => {
    codes.push(input.Message.Body.Text.Data.match(/\d{6}/)[0]);
  });
  for (const level of ["log", "info", "warn", "error"]) mock.method(console, level, () => {});
  mock.timers.enable({ apis: ["Date"], now: Date.parse("2026-12-23T10:00:00Z") });
  server = listen(createApp());
  await new Promise((resolve) => server.once("listening", resolve));
  origin = `http://127.0.0.1:${server.address().port}`;
});
after(() => {
  server.close();
  mock.timers.reset();
  mock.restoreAll();
  for (const [name, value] of [["RING_CLIENT_SECRET", saved.secret], ["SES_FROM_EMAIL", saved.from]]) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
});
beforeEach(() => {
  mock.timers.setTime(Date.parse("2026-12-23T10:00:00Z"));
  codes = [];
  items = new Map([[`EMAIL#${EMAIL}/USER`, { id: "user-1", email: EMAIL }]]);
});

const post = (path, body, headers = {}) =>
  fetch(origin + path, { method: "POST", headers: { "Content-Type": "application/json", ...headers }, body: JSON.stringify(body) });

/** Ask for a code `times` times, waiting out the one-minute gap. */
async function askForCodes(times) {
  for (let i = 0; i < times; i += 1) {
    const res = await post("/api/auth/send-code", { email: EMAIL });
    assert.deepEqual([res.status, await res.json()], [200, { status: "sent" }]);
    mock.timers.setTime(Date.now() + 61_000);
  }
}

test("one address gets at most 10 codes a day, and the answer never changes", async () => {
  await askForCodes(14);
  assert.equal(codes.length, 10);
  mock.timers.setTime(Date.parse("2026-12-24T00:01:00Z"));
  await askForCodes(1);
  assert.equal(codes.length, 11);
});

test("wrong guesses don't start the count again, but signing in does", async () => {
  await askForCodes(9);
  for (let i = 0; i < 6; i += 1) await post("/api/auth/verify-code", { email: EMAIL, code: "x" });
  await askForCodes(3);
  assert.equal(codes.length, 10);

  const res = await post("/api/auth/verify-code", { email: EMAIL, code: codes.at(-1) });
  assert.equal(res.status, 200);
  await askForCodes(1);
  assert.equal(codes.length, 11);
});

test("nothing is saved or sent for an address without an account", async () => {
  const res = await post("/api/auth/send-code", { email: "stranger@example.com" });
  assert.deepEqual(await res.json(), { status: "sent" });
  assert.deepEqual([codes.length, items.size], [0, 1]);
});

test("another site can't change anything, and our own pages can", async () => {
  const status = async (from) => (await post("/api/auth/logout", {}, from && { "Sec-Fetch-Site": from })).status;
  assert.deepEqual([await status("cross-site"), await status("same-site")], [403, 403]);
  assert.deepEqual([await status("same-origin"), await status()], [200, 200]);
  const get = await fetch(`${origin}/api/nothing`, { headers: { "Sec-Fetch-Site": "cross-site" } });
  assert.equal(get.status, 404);
});

test("signing out on all devices ends every older session, and no newer one", async () => {
  const cookieOf = (res) => res.headers.get("set-cookie").split(";")[0];
  const signIn = async () => {
    await askForCodes(1);
    return cookieOf(await post("/api/auth/verify-code", { email: EMAIL, code: codes.at(-1) }));
  };
  const session = async (cookie) => (await fetch(`${origin}/api/session`, { headers: { cookie } })).status;

  const [phone, laptop] = [await signIn(), await signIn()];
  assert.deepEqual([await session(phone), await session(laptop)], [200, 200]);
  assert.equal((await post("/api/auth/logout-everywhere", {})).status, 401);
  assert.equal((await post("/api/auth/logout-everywhere", {}, { cookie: laptop })).status, 200);
  assert.deepEqual([await session(phone), await session(laptop)], [401, 401]);
  assert.equal((await post("/api/auth/logout-everywhere", {}, { cookie: phone })).status, 401);

  mock.timers.setTime(Date.now() + 1000);
  assert.equal(await session(await signIn()), 200);
  assert.equal(await session(phone), 401);
});
