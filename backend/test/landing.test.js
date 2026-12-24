import { test, before, after, beforeEach, mock } from "node:test";
import assert from "node:assert/strict";
import { DynamoDBDocumentClient } from "@aws-sdk/lib-dynamodb";
import { createApp } from "../src/app.js";
import { listen } from "./lambdaServer.js";
import { MAX_PER_DAY } from "../src/waitlist.js";

const DAY = 24 * 60 * 60 * 1000;
let server;
let origin;
let saved; // email -> item
let signups; // today's count
let down;
let logs;

async function fakeDynamo({ constructor: { name }, input }) {
  if (down) throw new Error("DynamoDB is down");
  const refuse = () => Object.assign(new Error("no"), { name: "ConditionalCheckFailedException" });
  if (name === "UpdateCommand") {
    if (signups >= input.ExpressionAttributeValues[":max"]) throw refuse();
    signups += 1;
    return {};
  }
  assert.equal(name, "PutCommand");
  assert.equal(input.ConditionExpression, "attribute_not_exists(PK)");
  if (saved.has(input.Item.email)) throw refuse();
  saved.set(input.Item.email, input.Item);
  return {};
}

before(async () => {
  process.env.SUPPORT_EMAIL = "help@example.com";
  mock.method(DynamoDBDocumentClient.prototype, "send", fakeDynamo);
  for (const level of ["log", "info", "warn", "error"]) mock.method(console, level, (line) => logs.push(String(line)));
  server = listen(createApp());
  await new Promise((resolve) => server.once("listening", resolve));
  origin = `http://127.0.0.1:${server.address().port}`;
});
after(() => {
  server.close();
  mock.restoreAll();
});
beforeEach(() => {
  saved = new Map();
  signups = 0;
  down = false;
  logs = [];
});

const about = async (query = "") => (await fetch(`${origin}/about${query}`)).text();
const join = (fields) => fetch(`${origin}/waitlist`, { method: "POST", body: new URLSearchParams(fields), redirect: "manual" });

test("the page follows Ring's marketing rules until DoorCheck is listed", async () => {
  const html = await about();
  assert.match(html, /compatible with Ring Video Doorbells/i);
  assert.match(html, /isn't made or endorsed by Ring or Amazon/);
  assert.match(html, /call 911/);
  assert.doesNotMatch(html, /available in the Ring Appstore|(powered|built) with Ring|\b(first|best|only) app\b|guarantee/i);
  assert.doesNotMatch(html, /undefined|\[object/);
});

test("search engines are asked to leave the page out until Ring approves DoorCheck", async () => {
  assert.equal((await fetch(`${origin}/about`)).headers.get("x-robots-tag"), "noindex");
});

test("opening the form's address goes back to the page", async () => {
  const res = await fetch(`${origin}/waitlist`, { redirect: "manual" });
  assert.deepEqual([res.status, res.headers.get("location")], [303, "/about#waitlist"]);
});

test("nothing on the page loads from another site", async () => {
  assert.doesNotMatch(await about(), /(src|href|action)="(https?:)?\/\//);
});

test("joining saves the address for less than 6 months, and says so", async () => {
  const res = await join({ email: " Sam@Example.com ", website: "" });
  assert.deepEqual([res.status, res.headers.get("location")], [303, "/about?joined#waitlist"]);
  const { email, joinedAt, ttl } = saved.get("sam@example.com");
  assert.equal(email, "sam@example.com");
  assert.ok(ttl * 1000 - joinedAt < 175 * DAY);
  const html = await about("?joined");
  assert.match(html, /You're on the list/);
  assert.match(html, /mailto:help@example\.com/);
  assert.ok(!logs.some((line) => /sam@/i.test(line)));
});

test("joining twice looks the same and changes nothing", async () => {
  await join({ email: "sam@example.com" });
  const first = saved.get("sam@example.com");
  assert.equal((await join({ email: "SAM@example.com" })).status, 303);
  assert.equal(saved.get("sam@example.com"), first);
  assert.equal(saved.size, 1);
});

test("a wrong address is explained, and shown again safely", async () => {
  for (const email of ["", "sam", "sam@gmail", "sam@gmail.", "a\0b@example.com", 'x"><script>alert(1)</script>']) {
    const res = await join({ email });
    const html = await res.text();
    assert.equal(res.status, 400);
    assert.match(html, /role="alert">Check your email address/);
    assert.ok(!html.includes("<script>alert"));
  }
  assert.equal((await fetch(`${origin}/waitlist`, { method: "POST" })).status, 400);
  assert.equal(saved.size, 0);
});

test("scripts, floods, and outages don't add anyone or claim they were added", async () => {
  assert.equal((await join({ email: "bot@example.com", website: "https://spam.test" })).status, 303);
  signups = MAX_PER_DAY;
  const full = await join({ email: "sam@example.com" });
  assert.deepEqual([full.status, (await full.text()).includes("Try again tomorrow")], [429, true]);
  down = true;
  const failed = await join({ email: "sam@example.com" });
  assert.deepEqual([failed.status, (await failed.text()).includes("on the list")], [500, false]);
  assert.equal(saved.size, 0);
});
