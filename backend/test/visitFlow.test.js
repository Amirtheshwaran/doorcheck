import { test, before, after, beforeEach, mock } from "node:test";
import assert from "node:assert/strict";
import { ownersTurn, testResult } from "../src/doorcheck/testRing.js";
import crypto from "node:crypto";
import { LambdaClient } from "@aws-sdk/client-lambda";
import { S3Client } from "@aws-sdk/client-s3";
import { SESClient } from "@aws-sdk/client-ses";
import { SFNClient } from "@aws-sdk/client-sfn";
import { SQSClient } from "@aws-sdk/client-sqs";
import { DynamoDBDocumentClient } from "@aws-sdk/lib-dynamodb";
import { generateVAPIDKeys } from "web-push";
import { createApp } from "../src/app.js";
import { listen } from "./lambdaServer.js";
import { requestCheck } from "../src/doorbells.js";
import { computeNonce, signSession } from "../src/crypto.js";
import { deleteAccountData, getClaimedToken, getUserByEmail, putUnclaimedToken } from "../src/db.js";
import { saveLink } from "./links.js";
import { joinWaitlist } from "../src/waitlist.js";
import { createMemberToken, createVisitToken, stopSummaryPath, visitLinkKey } from "../src/doorcheck/visitLinks.js";
import { handleQueuedEvent } from "../src/eventWorker.js";
import { visitHistory } from "../src/doorcheck/history.js";
import { savePhoto } from "../src/snapshot.js";
import { pushService } from "../src/push.js";
import { SESSION_COOKIE } from "../src/session.js";
import { answerVisit, handleMotion, handlePress, tick } from "../src/visitFlow.js";
import { getHousehold, listPushSubscriptions, putHousehold, putPushSubscription, recentVisits, updateHousehold } from "../src/visitStore.js";

const SECOND = 1000;
const MINUTE = 60 * SECOND;
const HOME = "user-1";
const DOORBELL = "device-private-77";
const LINK_KEY = "test-signing-key-0123456789abcdef";
const ACCOUNT_ID = "acct-private-42";
const NOON = Date.parse("2027-01-12T17:00:00Z"); // a Tuesday, 12:00 in New York

// Stand in for DynamoDB (including the conditions visits rely on), Step
// Functions, SQS, SES, and the push services.
let items;
let timers;
let queued;
let pushes; // { to: endpoint, title, body, tag, url }
let emails; // { to, subject, text }
let lastTtl;
let pushError; // status code the push service answers with
let emailDown;
let failTimer;
let photos; // key -> { type, bytes, tag }
let photoRequests;
let latestAsked; // searches for the newest picture
let failPhotoRequest;
let failTagging; // a photo that S3 won't tag
let failDelete; // a key DynamoDB won't delete
let failDeleting; // a photo that S3 won't delete
let afterStore; // runs once, right after a photo is stored
let ring; // what Ring answers, one entry per photo request; the last one repeats
let ringAsked;
let liveCalls; // requests to Ring's live video sessions
let liveError;
let ringDevices; // what Ring lists for the account
let devicesError;
let deviceCalls;
let subscriptions; // what Ring lists, an error status, or a whole answer
let planCalls;
let beforePlan; // Ring waits for this before it answers
let beforePut;
let busyTimes = 0; // how many more times Ring says it's busy when asked for live video
let loseReply; // the next write is saved, but its retry sees a conflict
let logs;
let server;
let url;

const keyOf = ({ PK, SK }) => `${PK} ${SK}`;
/** What's saved, apart from what outlives an account: the record of deletions and the totals. Neither says who. */
const keptItems = () => [...items.keys()].filter((k) => !/^(DELETION|FUNNEL)#/.test(k));
const copy = (value) => (value === undefined ? undefined : structuredClone(value));

function holds({ Key, Item, ConditionExpression: condition, ExpressionAttributeNames: names, ExpressionAttributeValues: values }) {
  const stored = items.get(keyOf(Key ?? Item));
  if (!condition) return true;
  if (condition === "attribute_exists(PK)") return Boolean(stored);
  if (condition.startsWith("attribute_not_exists(#n0)")) return Object.entries(names).every(([n, field]) => n === "#week" || !stored?.[field]);
  if (condition === "attribute_not_exists(PK)") return !stored;
  if (condition.endsWith("blockedUntil < :now")) return !stored || stored.blockedUntil < values[":now"];
  if (condition === "attribute_exists(PK) AND attribute_not_exists(version)") return stored && !stored.version;
  if (condition === "attribute_not_exists(PK) OR accountId = :account") return !stored || stored.accountId === values[":account"];
  if (condition === "attribute_not_exists(PK) OR id = :id") return !stored || stored.id === values[":id"];
  if (condition === "attribute_not_exists(PK) OR createdAt <= :before") return !stored || stored.createdAt <= values[":before"];
  if (condition === "accountId = :account") return stored?.accountId === values[":account"];
  if (condition === "attribute_not_exists(PK) OR checkedAt <= :asked") return !stored || stored.checkedAt <= values[":asked"];
  if (condition === "refreshToken = :old") return stored?.refreshToken === values[":old"];
  if (condition.includes("expiresAt")) return !stored || stored.expiresAt < values[":now"]; // the refresh lock
  if (condition === "timerId = :timer") return stored?.timerId === values[":timer"];
  if (condition === "version = :read") return stored?.version === values[":read"];
  throw new Error(`Unexpected condition ${condition}`);
}

async function fakeDynamo(command) {
  const { input } = command;
  switch (command.constructor.name) {
    case "GetCommand":
      return { Item: copy(items.get(keyOf(input.Key))) };
    case "UpdateCommand": // the waitlist's daily count, or forgetting a Ring email
      if (input.Key.SK === "TOKEN") {
        items.get(keyOf(input.Key)).ringEmail = null;
        return {};
      }
      if (input.Key.PK.startsWith("DELETION#")) {
        const saved = { ...input.Key };
        for (const [name, field] of Object.entries(input.ExpressionAttributeNames)) {
          saved[field] = input.ExpressionAttributeValues[name.replace("#", ":")];
        }
        items.set(keyOf(input.Key), { ...saved, ...items.get(keyOf(input.Key)) }); // every field is if_not_exists
        return {};
      }
      assert.equal(input.Key.SK, "COUNT");
      return {};
    case "PutCommand": {
      const interrupt = beforePut;
      beforePut = null;
      await interrupt?.();
      if (!holds(input)) {
        throw Object.assign(new Error("condition failed"), { name: "ConditionalCheckFailedException" });
      }
      items.set(keyOf(input.Item), copy(input.Item));
      if (loseReply) {
        loseReply = false;
        throw Object.assign(new Error("condition failed"), { name: "ConditionalCheckFailedException" });
      }
      return {};
    }
    case "DeleteCommand":
      if (keyOf(input.Key) === failDelete) throw new Error("throttled");
      if (!holds(input)) {
        throw Object.assign(new Error("condition failed"), { name: "ConditionalCheckFailedException" });
      }
      items.delete(keyOf(input.Key));
      return {};
    case "ScanCommand": // looking up a user by ID
      return { Items: [...items.values()].filter((i) => i.SK === "USER" && i.id === input.ExpressionAttributeValues[":id"]) };
    case "QueryCommand": {
      if (input.ExpressionAttributeValues[":s"] === "UNCLAIMED") {
        return { Items: copy([...items.values()].filter((i) => i.status === "UNCLAIMED")) };
      }
      const { ":pk": pk, ":sk": sk = "", ":a": account, ":from": from = "", ":to": to = "~" } = input.ExpressionAttributeValues;
      if (account) {
        return { Items: [...items.values()].filter((i) => i.status === "CLAIMED" && i.accountId === account) };
      }
      const found = [...items.values()]
        .filter((i) => i.PK === pk && i.SK.startsWith(sk) && i.SK >= from && i.SK <= to)
        .sort((a, b) => (a.SK < b.SK ? -1 : 1));
      if (input.ScanIndexForward === false) found.reverse();
      const startKey = input.ExclusiveStartKey?.SK;
      if (startKey && !(startKey >= from && startKey <= to)) throw new Error("The provided starting key is outside query boundaries");
      const start = input.ExclusiveStartKey ? found.findIndex((i) => i.SK === input.ExclusiveStartKey.SK) + 1 : 0;
      const page = found.slice(start, start + (input.Limit ?? Infinity));
      const more = input.Limit && start + page.length < found.length;
      return { Items: copy(page), LastEvaluatedKey: more ? { PK: pk, SK: page.at(-1).SK } : undefined };
    }
    case "TransactWriteCommand": {
      const parts = input.TransactItems.map((t) => t.ConditionCheck ?? t.Put ?? t.Delete ?? t.Update);
      const reasons = parts.map((p) => ({ Code: holds(p) ? "None" : "ConditionalCheckFailed" }));
      if (reasons.some((r) => r.Code !== "None")) {
        throw Object.assign(new Error("cancelled"), { CancellationReasons: reasons });
      }
      for (const { Put, Delete, Update } of input.TransactItems) {
        if (Update) { // how far the home got, or the totals (funnel.test.js)
          const { Key, UpdateExpression, ExpressionAttributeNames: names, ExpressionAttributeValues: values } = Update;
          const saved = { ...Key, ...items.get(keyOf(Key)) };
          const adds = UpdateExpression.startsWith("ADD");
          for (const [n, field] of Object.entries(names)) {
            saved[field] = adds ? (saved[field] ?? 0) + 1 : (values[n.replace("#", ":")] ?? values[":now"]);
          }
          items.set(keyOf(Key), saved);
        }
        if (Put) items.set(keyOf(Put.Item), copy(Put.Item));
        if (Delete) items.delete(keyOf(Delete.Key));
      }
      return {};
    }
    default:
      throw new Error(`Unexpected ${command.constructor.name}`);
  }
}

async function fakeSfn({ input }) {
  if (failTimer) throw new Error("throttled");
  if (timers.has(input.name)) {
    throw Object.assign(new Error("exists"), { name: "ExecutionAlreadyExists" });
  }
  timers.set(input.name, JSON.parse(input.input));
  return {};
}

async function fakeS3({ constructor: { name }, input }) {
  assert.equal(input.Bucket, "photos-test");
  switch (name) {
    case "PutObjectCommand": {
      photos.set(input.Key, { type: input.ContentType, bytes: input.Body.length, tag: input.Tagging });
      const interrupt = afterStore;
      afterStore = null;
      await interrupt?.();
      return {};
    }
    case "DeleteObjectCommand":
      photos.delete(input.Key);
      return {};
    case "ListObjectsV2Command": {
      // One key per page, to check that every page is read.
      const { Prefix, StartAfter = "", ContinuationToken: last = StartAfter } = input;
      const keys = [...photos.keys()].filter((k) => k.startsWith(Prefix) && k > last).sort();
      return { Contents: keys.slice(0, 1).map((Key) => ({ Key })), NextContinuationToken: keys[1] && keys[0] };
    }
    case "DeleteObjectsCommand":
      if (input.Delete.Objects.some(({ Key }) => Key === failDeleting)) return { Errors: [{ Key: failDeleting }] };
      for (const { Key } of input.Delete.Objects) photos.delete(Key);
      return {};
    case "PutObjectTaggingCommand": {
      if (input.Key === failTagging) throw new Error("S3 is down");
      const photo = photos.get(input.Key);
      if (!photo) throw Object.assign(new Error("gone"), { name: "NoSuchKey" });
      photo.tag = input.Tagging.TagSet.map(({ Key, Value }) => `${Key}=${Value}`).join("&") || undefined;
      return {};
    }
    default:
      throw new Error(`Unexpected ${name}`);
  }
}

const realFetch = globalThis.fetch;
const JPEG = { status: 200, headers: { "Content-Type": "image/jpeg", "X-Media-Timestamp": String(NOON + 400) } };
async function fakeFetch(address, options) {
  const { hostname } = new URL(address);
  if (hostname === "127.0.0.1") return realFetch(address, options);
  if (hostname === "oauth.ring.com") {
    await beforePlan;
    return Response.json({ access_token: "access-2", refresh_token: "refresh-2", expires_in: 14400 });
  }
  if (hostname === "api.amazonvision.com") {
    if (address.includes("/whep/sessions")) {
      liveCalls.push({ method: options.method, path: address.split("/v1/devices/")[1], body: options.body });
      if (busyTimes > 0) {
        busyTimes -= 1;
        return new Response("{}", { status: 429, headers: { "Retry-After": "0" } });
      }
      if (liveError) return new Response("{}", { status: liveError, headers: { "Retry-After": "7" } });
      if (options.method === "DELETE") return new Response(null, { status: 200 });
      return new Response("v=0 answer", { status: 201, headers: { Location: `${address}/s-1?location=us-east-1` } });
    }
    if (address.endsWith("/app-integrations")) return Response.json({});
    if (address.endsWith("/subscriptions")) {
      planCalls += 1;
      await beforePlan;
      return typeof subscriptions === "number" ? new Response("{}", { status: subscriptions }) : Response.json(Array.isArray(subscriptions) ? { data: subscriptions } : subscriptions);
    }
    if (address.includes("/devices?")) {
      deviceCalls.push(address);
      if (devicesError) return new Response("{}", { status: devicesError });
      return new Response(JSON.stringify(ringDevices));
    }
    const search = JSON.parse(options.body);
    if (search.type === "latest_in_range") latestAsked.push({ path: address.split("/v1/devices/")[1], ...search });
    else ringAsked.push(search.timestamp);
    const next = ring.length > 1 ? ring.shift() : ring[0];
    if (next instanceof Error) throw next;
    if (next.post) return new Response("{}", { status: next.post });
    return new Response(null, { status: 303, headers: { Location: `https://media.test/${next.get ?? 200}` } });
  }
  assert.equal(hostname, "media.test");
  assert.equal(options.headers, undefined); // the token stays with Ring's API
  const status = Number(new URL(address).pathname.slice(1));
  return status === 200 ? new Response("picture", JPEG) : new Response("{}", { status });
}

const event = (type, id, at) => ({
  meta: { version: "1.1", request_id: id, account_id: ACCOUNT_ID },
  data: { type, attributes: { source: DOORBELL, source_type: "devices", timestamp: at } },
});

const press = (at = NOON, id = "press-1", now = at) => handlePress(HOME, event("button_press", id, at), now);
const answer = (visit, memberId, value, at) => answerVisit({ visitId: visit.id, memberId, value }, at);
const visits = () => recentVisits(HOME);
const latest = async () => (await visits())[0];
/** The timeline as "seconds after the first ring, who, what". */
const story = (visit) =>
  visit.timeline.map((t) => `${(t.at - visit.firstRingAt) / SECOND} ${t.to ?? "-"} ${t.key}`);

/** Run the visit's timer the way Step Functions does, until it stops or `until`. */
async function runTimer(until = Infinity) {
  let state = [...timers.values()].at(-1);
  while (!state.done && Date.parse(state.nextAt) <= until) {
    state = await tick(state, Date.parse(state.nextAt));
  }
  return state;
}

function family(changes = {}) {
  return putHousehold({
    id: HOME,
    parent: { name: "Rose" },
    timeZone: "America/New_York",
    hasEcho: true,
    alertEveryone: false,
    windows: [],
    snoozeUntil: null,
    members: [
      { id: "maya", name: "Maya", pronoun: "she", order: 1, expectedAlerts: true },
      { id: "leo", name: "Leo", pronoun: "he", order: 2, expectedAlerts: false },
    ],
    ...changes,
  });
}

before(async () => {
  Object.assign(process.env, {
    TOKEN_ENCRYPTION_KEY: crypto.randomBytes(32).toString("base64"),
    SESSION_SECRET: "test-session-secret-0123456789abcdef",
    VISIT_LINK_SIGNING_KEY: "test-visit-link-key-0123456789abcdef",
    EVENT_QUEUE_URL: "https://sqs.test/events.fifo",
    VISIT_TIMER_ARN: "arn:test",
    VAPID_PRIVATE_KEY: generateVAPIDKeys().privateKey,
    PUBLIC_URL: "https://doorcheck.test",
    PHOTO_BUCKET: "photos-test",
    SNAPSHOT_FUNCTION: "snapshot-test",
    AWS_ACCESS_KEY_ID: "test",
    AWS_SECRET_ACCESS_KEY: "test",
    DOORCHECK_STAGE: "staging",
    RING_HMAC_SIGNING_KEY: LINK_KEY,
  });
  mock.method(DynamoDBDocumentClient.prototype, "send", fakeDynamo);
  mock.method(SFNClient.prototype, "send", fakeSfn);
  mock.method(S3Client.prototype, "send", fakeS3);
  mock.method(LambdaClient.prototype, "send", async ({ input }) => {
    if (failPhotoRequest) throw new Error("throttled");
    assert.equal(input.InvocationType, "Event");
    photoRequests.push(JSON.parse(input.Payload));
  });
  mock.method(globalThis, "fetch", fakeFetch);
  mock.method(SQSClient.prototype, "send", async ({ input }) => {
    queued.push(JSON.parse(input.MessageBody));
    return {};
  });
  mock.method(pushService, "send", async ({ endpoint }, payload, { TTL }) => {
    lastTtl = TTL;
    if (pushError) throw Object.assign(new Error(endpoint), { statusCode: pushError });
    pushes.push({ to: endpoint, ...JSON.parse(payload) });
  });
  mock.method(SESClient.prototype, "send", async ({ input }) => {
    if (emailDown) throw new Error("throttled");
    const { Subject, Body } = input.Message;
    emails.push({ to: input.Destination.ToAddresses[0], subject: Subject.Data, text: Body.Text.Data });
  });
  for (const method of ["log", "warn", "error"]) {
    mock.method(console, method, (line) => logs.push(String(line)));
  }
  server = listen(createApp());
  await new Promise((resolve) => server.once("listening", resolve));
  url = `http://127.0.0.1:${server.address().port}`;
});
after(() => {
  server.close();
  mock.restoreAll();
});

beforeEach(async () => {
  items = new Map();
  timers = new Map();
  queued = [];
  pushes = [];
  emails = [];
  pushError = null;
  emailDown = false;
  logs = [];
  failTimer = false;
  beforePut = null;
  photos = new Map();
  photoRequests = [];
  latestAsked = [];
  failPhotoRequest = false;
  failTagging = null;
  failDeleting = null;
  failDelete = null;
  afterStore = null;
  ring = [{}];
  ringAsked = [];
  liveCalls = [];
  liveError = null;
  ringDevices = { data: [{ id: DOORBELL }] };
  devicesError = null;
  deviceCalls = [];
  subscriptions = [];
  planCalls = 0;
  beforePlan = null;
  loseReply = false;
  await saveLink(HOME, {
    accountId: ACCOUNT_ID,
    accessToken: "access",
    refreshToken: "refresh",
    expiresAt: Date.now() + 60 * MINUTE,
  });
  await family();
});

test("OK to open: the parent waits, then hears the answer, and nobody else is alerted", async () => {
  await press();
  await answer(await latest(), "maya", "OK_TO_OPEN", NOON + 20 * SECOND);
  assert.equal((await runTimer()).done, true);
  const visit = await latest();
  assert.deepEqual(story(visit), [
    "0 parent VISITOR",
    "0 maya FAMILY_ALERT",
    "20 parent OK",
    "20 leo FAMILY_ANSWERED",
  ]);
  assert.equal(visit.closedAt, NOON + 15 * MINUTE);
});

test("Don't open is relayed", async () => {
  await press();
  await answer(await latest(), "maya", "DONT_OPEN", NOON + 5 * SECOND);
  assert.ok(story(await latest()).includes("5 parent DONT_OPEN"));
});

test("no answer: alerts go down the list, then a late answer is still relayed", async () => {
  await press();
  await runTimer(NOON + 5 * MINUTE);
  await answer(await latest(), "leo", "OK_TO_OPEN", NOON + 6 * MINUTE);
  await runTimer();
  assert.deepEqual(story(await latest()), [
    "0 parent VISITOR",
    "0 maya FAMILY_ALERT",
    "60 leo FAMILY_ALERT",
    "120 parent NO_ANSWER",
    "120 maya FAMILY_NO_ANSWER",
    "120 leo FAMILY_NO_ANSWER",
    "360 parent OK",
    "360 maya FAMILY_ANSWERED",
  ]);
});

test("an expected visit is quiet for the parent, but an answer still reaches them", async () => {
  await family({
    windows: [{ id: "w", label: "Nurse", type: "weekly", days: [2], start: "11:00", end: "13:00" }],
  });
  await press();
  await runTimer(NOON + 5 * MINUTE);
  assert.deepEqual(story(await latest()), ["0 maya FAMILY_EXPECTED"]);
  await answer(await latest(), "maya", "DONT_OPEN", NOON + 6 * MINUTE);
  assert.ok(story(await latest()).includes("360 parent DONT_OPEN"));
});

test("paused alerts record the visit and tell nobody", async () => {
  await family({ snoozeUntil: NOON + MINUTE });
  await press();
  assert.equal((await runTimer()).done, true);
  const visit = await latest();
  assert.deepEqual([visit.status, visit.timeline], ["snoozed", []]);
});

test("without an Echo, only the family is told", async () => {
  await family({ hasEcho: false });
  await press();
  await runTimer(NOON + 3 * MINUTE);
  await answer(await latest(), "maya", "OK_TO_OPEN", NOON + 4 * MINUTE);
  assert.ok(!(await latest()).timeline.some((t) => t.to === "parent"));
});

test("two answers at once: the first one saved wins", async () => {
  await press();
  const visit = await latest();
  let leo;
  beforePut = async () => {
    leo = await answer(visit, "leo", "DONT_OPEN", NOON + SECOND);
  };
  const maya = await answer(visit, "maya", "OK_TO_OPEN", NOON + SECOND);
  assert.deepEqual([leo.accepted, maya.accepted, maya.reason], [true, false, "already_answered"]);
  assert.deepEqual(story(await latest()).filter((s) => s.includes("parent")), ["0 parent VISITOR", "1 parent DONT_OPEN"]);
});

test("a retried press neither repeats messages nor starts a second visit or timer", async () => {
  failTimer = true;
  await assert.rejects(press());
  failTimer = false;
  await press(NOON, "press-1", NOON + 30 * SECOND);
  await press(NOON, "press-1", NOON + 40 * SECOND);
  assert.deepEqual([(await visits()).length, timers.size], [1, 1]);
  assert.deepEqual(story(await latest()), ["0 parent VISITOR", "0 maya FAMILY_ALERT"]);
});

test("presses that arrive out of order are still one visit", async () => {
  await press(NOON + 4 * SECOND, "press-2");
  await press(NOON, "press-1", NOON + 10 * SECOND);
  const visit = await latest();
  assert.deepEqual([(await visits()).length, visit.rings, timers.size], [1, 2, 1]);
  assert.deepEqual(story(visit), ["0 parent VISITOR", "0 maya FAMILY_ALERT"]);
});

test("a later press starts the timer if the first one couldn't", async () => {
  failTimer = true;
  await assert.rejects(press());
  failTimer = false;
  await press(NOON + 90 * SECOND, "press-2");
  await runTimer();
  const visit = await latest();
  assert.ok(visit.alerted.includes("leo") && visit.noAnswerSentAt && visit.closedAt);
});

test("a write whose reply is lost isn't counted twice or refused", async () => {
  await press();
  loseReply = true;
  await press(NOON + SECOND, "press-2");
  assert.equal((await latest()).rings, 2);
  loseReply = true;
  const result = await answer(await latest(), "maya", "OK_TO_OPEN", NOON + 2 * SECOND);
  assert.equal(result.accepted, true);
  assert.equal(story(await latest()).filter((s) => s.endsWith("parent OK")).length, 1);
});

test("a second ring joins the visit for 3 minutes; after that it's a new visit", async () => {
  await press();
  await press(NOON + MINUTE, "press-2");
  await press(NOON + MINUTE, "press-2");
  assert.deepEqual([(await visits()).length, (await latest()).rings], [1, 2]);
  await press(NOON + 3 * MINUTE, "press-3");
  assert.equal((await visits()).length, 2);
});

test("a ring after an answer is a new visit that tells the parent and alerts the family again", async () => {
  await press();
  const first = await latest();
  await answer(first, "maya", "OK_TO_OPEN", NOON + 30 * SECOND);
  await press(NOON + MINUTE, "press-2");
  const second = await latest();
  assert.notEqual(second.id, first.id);
  assert.deepEqual([second.rings, second.decision], [1, null]);
  assert.deepEqual(story(second), ["0 parent VISITOR", "0 maya FAMILY_ALERT"]);
  assert.equal(timers.size, 2);

  await press(NOON + 80 * SECOND, "press-3"); // still waiting for an answer, so it joins
  await press(NOON, "press-1", NOON + 85 * SECOND); // Ring sends the first one again
  assert.deepEqual((await visits()).map((v) => v.rings), [2, 1]);
});

test("a ring that's being saved when the answer arrives is a new visit", async () => {
  await press();
  const first = await latest();
  beforePut = () => answer(first, "maya", "OK_TO_OPEN", NOON + 30 * SECOND);
  await press(NOON + 31 * SECOND, "press-2");
  assert.deepEqual((await visits()).map((v) => [v.rings, v.decision?.value]), [[1, undefined], [1, "OK_TO_OPEN"]]);
});

test("a press more than 2 minutes late is recorded but not announced", async () => {
  await press(NOON, "press-1", NOON + 2 * MINUTE + 1);
  const visit = await latest();
  assert.deepEqual([visit.arrivedLate, visit.timeline, timers.size], [true, [], 0]);
  assert.ok(visit.closedAt);
  await press(NOON + 10 * MINUTE, "press-2", NOON + 12 * MINUTE);
  assert.deepEqual([(await latest()).arrivedLate, timers.size], [undefined, 1]);
});

test("motion never starts a visit, but shows on an open one", async () => {
  await handleMotion(HOME, event("motion_detected", "m-1", NOON), NOON);
  assert.equal((await visits()).length, 0);
  await press();
  const motion = event("motion_detected", "m-2", NOON + 9 * SECOND);
  await handleMotion(HOME, motion, NOON + 10 * SECOND);
  await handleMotion(HOME, motion, NOON + 11 * SECOND);
  assert.deepEqual(story(await latest()).filter((s) => s.includes("MOTION")), ["9 - MOTION"]);
});

test("the worker starts visits, and does nothing for a home that isn't set up", async () => {
  await handleQueuedEvent(event("button_press", "press-1", Date.now()), {});
  assert.equal((await visits()).length, 1);
  items.delete(`HH#${HOME} META`);
  await handleQueuedEvent(event("button_press", "press-2", Date.now()), {});
  assert.equal(timers.size, 1);
});

test("deleting an account removes the household, visits, and photos and stops the timer", async () => {
  photos.set("someone-else/1/a.jpg", {});
  await turnOn("maya", MAYA_PHONE);
  await press();
  await press(NOON + 5 * MINUTE, "press-2");
  for (const request of photoRequests) await takePhoto(request);
  assert.equal(photos.size, 3);
  const visit = await latest();
  const started = [...timers.values()];
  assert.ok(started.every((input) => !JSON.stringify(input).includes(HOME)));
  await deleteAccountData({ userId: HOME, email: "pat@example.com" });
  assert.deepEqual(keptItems(), []);
  assert.equal((await tick(started[1], NOON + 6 * MINUTE)).done, true);
  assert.equal(await answer(visit, "maya", "OK_TO_OPEN", NOON + 6 * MINUTE), null);
  await press(NOON + 7 * MINUTE, "press-3");
  assert.equal(await family(), false);
  assert.deepEqual(keptItems(), []);
  await takePhoto(photoRequests[0]); // still in line when the customer left
  assert.deepEqual([...photos.keys()], ["someone-else/1/a.jpg"]);
});

test("deleting an account takes its email off the waitlist, and nobody else's", async () => {
  const onList = () => [...items.values()].filter((item) => item.SK === "SIGNUP").map((item) => item.email).sort();
  await joinWaitlist("Pat@Example.com");
  await joinWaitlist("sam@example.com");
  assert.deepEqual(onList(), ["pat@example.com", "sam@example.com"]);
  await deleteAccountData({ userId: HOME, email: "pat@example.com" });
  assert.deepEqual(onList(), ["sam@example.com"]);
});

test("a household can't be saved while its account is being deleted", async () => {
  const send = DynamoDBDocumentClient.prototype.send;
  let saved;
  const spy = mock.method(DynamoDBDocumentClient.prototype, "send", async function (command) {
    const deletesLink = command.input.TransactItems?.some((t) => t.Delete?.Key.SK === "TOKEN");
    if (deletesLink) saved = await family(); // the last moment before the link goes
    return send.call(this, command);
  });
  await deleteAccountData({ userId: HOME, email: "pat@example.com" });
  spy.mock.restore();
  assert.equal(saved, false);
  assert.deepEqual(keptItems(), []);
});

test("logs never contain Ring IDs, visit IDs, or names", async () => {
  await handleQueuedEvent(event("button_press", "press-1", Date.now()), {});
  await answer(await latest(), "maya", "OK_TO_OPEN", Date.now());
  assert.ok(logs.length >= 3);
  for (const line of logs) {
    for (const secret of [DOORBELL, ACCOUNT_ID, HOME, "Maya", "maya", "Rose"]) assert.ok(!line.includes(secret), line);
  }
});

// ── Photos ──────────────────────────────────────────────────────────────

/** Run a photo request with a clock that only moves when it waits. */
async function takePhoto(request, waits = []) {
  let now = 0;
  const wait = async (ms) => {
    waits.push(ms);
    now += ms;
  };
  await savePhoto(request, { clientId: "id", clientSecret: "secret" }, { wait, clock: () => now });
}

async function photoOn(visit) {
  const body = await (await call("/api/visit", { token: token(visit, "maya") })).json();
  return body.photo;
}

test("a press gets the picture from that moment, and the visit page links to it", async () => {
  const at = Date.now();
  await press(at);
  assert.deepEqual(await photoOn(await latest()), { status: "loading" });
  await takePhoto(photoRequests[0]);
  assert.deepEqual(ringAsked, [at]);
  const visit = await latest();
  assert.deepEqual([...photos], [[`${visit.id}.jpg`, { type: "image/jpeg", bytes: 7, tag: undefined }]]);
  assert.equal(visit.photo.takenAt, NOON + 400);
  const { status, url: link } = await photoOn(visit);
  assert.equal(status, "ready");
  assert.equal(new URL(link).searchParams.get("X-Amz-Expires"), "300");

  await takePhoto(photoRequests[0]); // a repeat
  await press(at + SECOND, "press-2"); // the visit has its photo
  assert.deepEqual([ringAsked.length, photoRequests.length], [1, 1]);
});

test("a photo that isn't ready is tried again for up to 30 seconds", async () => {
  await press(Date.now());
  ring = [{ get: 416 }, { get: 425 }, { post: 503 }, new Error("timed out"), {}];
  const waits = [];
  await takePhoto(photoRequests[0], waits);
  assert.deepEqual(waits, [1000, 2000, 4000, 8000]);
  assert.equal(photos.size, 1);
});

test("no photo: the page says so, and another ring gets another chance", async () => {
  const at = Date.now();
  await press(at - 5 * SECOND);
  ring = [{ get: 416 }];
  const waits = [];
  await takePhoto(photoRequests[0], waits);
  const total = waits.reduce((a, b) => a + b);
  assert.ok(total > 20000 && total <= 30000, String(total));
  assert.deepEqual(await photoOn(await latest()), { status: "none" });

  await press(at, "press-2");
  assert.deepEqual(await photoOn(await latest()), { status: "loading" });
  ring = [{}];
  await takePhoto(photoRequests[1]);
  assert.equal((await photoOn(await latest())).status, "ready");
});

test("a late press from before the visit's first ring doesn't bring its photo", async () => {
  ring = [{ post: 416 }];
  await press();
  await answer(await latest(), "maya", "OK_TO_OPEN", NOON + 30 * SECOND);
  await press(NOON + MINUTE, "press-2");
  const waits = [];
  await takePhoto(photoRequests[1], waits);
  assert.deepEqual(await photoOn(await latest()), { status: "none" });
  await press(NOON + 20 * SECOND, "press-3", NOON + 100 * SECOND);
  assert.deepEqual([(await latest()).rings, photoRequests.length], [2, 2]);
});

test("ringing over and over starts one photo run, which tries the newest ring last", async () => {
  const at = Date.now();
  for (let i = 0; i < 9; i += 1) await press(at + i * 3 * SECOND, `press-${i}`);
  assert.equal(photoRequests.length, 1);
  assert.deepEqual(await photoOn(await latest()), { status: "loading" });
  ring = [{ get: 422 }, {}]; // nothing for the first ring, a photo for the last
  await takePhoto(photoRequests[0]);
  assert.deepEqual(ringAsked, [at, at + 24 * SECOND]);
  assert.equal((await photoOn(await latest())).status, "ready");
});

test("a photo run that never reports back doesn't block the next ring", async () => {
  await press(NOON);
  await press(NOON + 74 * SECOND, "press-2");
  assert.equal(photoRequests.length, 1);
  await press(NOON + 75 * SECOND, "press-3");
  assert.equal(photoRequests.length, 2);
});

test("errors that won't go away aren't retried", async () => {
  for (const [i, answer] of [{ post: 403 }, { post: 404 }, { get: 422 }].entries()) {
    await press(NOON + i * 20 * MINUTE, `press-${i}`);
    ring = [answer];
    const waits = [];
    await takePhoto(photoRequests[i], waits);
    assert.deepEqual(waits, []);
  }
  assert.equal(photos.size, 0);
});

test("alerts still go out when the photo can't be requested", async () => {
  failPhotoRequest = true;
  await turnOn("maya", MAYA_PHONE);
  await press(Date.now() - 76 * SECOND);
  assert.deepEqual([pushes.length, timers.size], [1, 1]);
  assert.deepEqual(await photoOn(await latest()), { status: "none" }); // stops saying "loading" after a minute
});

test("a customer who leaves while a photo is being saved keeps no photo", async () => {
  await press();
  afterStore = () => deleteAccountData({ userId: HOME, email: "pat@example.com" });
  await takePhoto(photoRequests[0]);
  assert.deepEqual([photos.size, keptItems().length], [0, 0]);

  // The same, but the run dies before it can clean up. Its retry does.
  photos.set(`${photoRequests[0].visitId}.jpg`, {});
  await takePhoto(photoRequests[0]);
  assert.equal(photos.size, 0);
});

test("the 7-day option tags the photo", async () => {
  await family({ photoDays: 7 });
  await press();
  await takePhoto(photoRequests[0]);
  assert.equal([...photos.values()][0].tag, "keep=7days");
});

test("photo logs have no IDs or links", async () => {
  await press();
  await takePhoto(photoRequests[0]);
  await press(NOON + 20 * MINUTE, "press-2");
  ring = [{ get: 422 }];
  await takePhoto(photoRequests[1]);
  assert.ok(logs.some((l) => l.includes("photo saved")) && logs.some((l) => l.includes("no photo")));
  for (const line of logs) {
    for (const secret of [DOORBELL, HOME, "media.test", "amazonaws"]) assert.ok(!line.includes(secret), line);
  }
});

// ── Sending ───────────────────────────────────────────────────────────────

const MAYA_PHONE = "https://fcm.googleapis.com/fcm/send/maya-phone";
const LEO_PHONE = "https://web.push.apple.com/leo-phone";
const KEYS = {
  p256dh: Buffer.alloc(65, 4).toString("base64url"),
  auth: Buffer.alloc(16, 7).toString("base64url"),
};
const turnOn = (memberId, endpoint) => putPushSubscription(HOME, memberId, { endpoint, keys: KEYS });
const withEmails = () =>
  family({
    members: [
      { id: "maya", name: "Maya", pronoun: "she", order: 1, expectedAlerts: true, email: "maya@example.com" },
      { id: "leo", name: "Leo", pronoun: "he", order: 2, expectedAlerts: false, email: "leo@example.com" },
    ],
  });

test("alerts go to the right phone and inbox, once each", async () => {
  await withEmails();
  await turnOn("maya", MAYA_PHONE);
  await turnOn("leo", LEO_PHONE);
  await press();
  await press(); // the queue delivers it again
  assert.deepEqual(pushes.map((p) => [p.to, p.title]), [[MAYA_PHONE, "Someone's at Rose's door"]]);
  assert.match(pushes[0].url, /^\/#\/visit\?t=/);
  assert.deepEqual(emails.map((e) => e.to), ["maya@example.com"]);
  assert.match(emails[0].text, /See who's there: https:\/\/doorcheck\.test\/#\/visit\?t=/);

  await runTimer(NOON + 60 * SECOND);
  await answer(await latest(), "maya", "OK_TO_OPEN", NOON + 90 * SECOND);
  await runTimer();
  assert.deepEqual(pushes.slice(1).map((p) => [p.to, p.body]), [
    [LEO_PHONE, "Someone rang Rose's doorbell at 12:00 PM. Nobody's expected. See who's there."],
    [LEO_PHONE, "Maya answered the 12:00 PM ring: OK to open."],
  ]);
  assert.deepEqual(emails.map((e) => e.to), ["maya@example.com", "leo@example.com"]); // answers aren't emailed
});

test("expected visits send a push but no email", async () => {
  await withEmails();
  await family({
    ...(await getHousehold(HOME)),
    windows: [{ id: "w", label: "Nurse", type: "weekly", days: [2], start: "11:00", end: "13:00" }],
  });
  await turnOn("maya", MAYA_PHONE);
  await press();
  assert.deepEqual([pushes.length, pushes[0].body, emails.length], [1, "Doorbell at 12:00 PM, during Nurse's window.", 0]);
});

test("a push that fails is tried again soon, for up to 5 minutes", async () => {
  await turnOn("maya", MAYA_PHONE);
  pushError = 503;
  await press();
  assert.equal(Date.parse([...timers.values()][0].nextAt), NOON + 15 * SECOND);
  const state = await tick([...timers.values()][0], NOON + 15 * SECOND);
  assert.equal(Date.parse(state.nextAt), NOON + 30 * SECOND);
  pushError = null;
  await tick(state, NOON + 30 * SECOND);
  await tick(state, NOON + 45 * SECOND);
  assert.equal(pushes.length, 1);

  pushError = 503;
  await press(NOON + 10 * MINUTE, "press-2");
  await runTimer(NOON + 11 * MINUTE);
  pushError = null;
  await runTimer(NOON + 11 * MINUTE + 15 * SECOND);
  assert.equal(pushes.length, 2);

  pushError = 503;
  await press(NOON + 30 * MINUTE, "press-3");
  await runTimer(NOON + 37 * MINUTE + 30 * SECOND);
  pushError = null;
  await runTimer();
  assert.equal(pushes.length, 2);
});

test("an answer sends only the answer, and stops alerts that ask for one", async () => {
  await withEmails();
  await turnOn("leo", LEO_PHONE);
  await press();
  pushError = 503;
  emailDown = true;
  await runTimer(NOON + 60 * SECOND); // Leo's alert fails
  pushError = null;
  emailDown = false;
  emails = [];
  await answer(await latest(), "maya", "DONT_OPEN", NOON + 65 * SECOND);
  await runTimer();
  assert.deepEqual(pushes.map((p) => p.body), ["Maya answered the 12:00 PM ring: Don't open."]);
  assert.deepEqual(emails, []);
});

test("an answer is never covered up by an older alert", async () => {
  // Expected visit: Maya's notice fails, Leo answers, then the retry is due.
  await family({
    windows: [{ id: "w", label: "Nurse", type: "weekly", days: [2], start: "11:00", end: "13:00" }],
  });
  await turnOn("maya", MAYA_PHONE);
  pushError = 503;
  await press();
  pushError = null;
  await answer(await latest(), "leo", "DONT_OPEN", NOON + 10 * SECOND);
  await runTimer();
  assert.deepEqual(pushes.map((p) => p.body), ["Leo answered the 12:00 PM ring: Don't open."]);

  // Unexpected visit: Leo's alert is still being sent when Maya answers.
  await family();
  await turnOn("leo", LEO_PHONE);
  await press(NOON + 30 * MINUTE, "press-2");
  const visit = await latest();
  pushes = [];
  const send = pushService.send;
  const spy = mock.method(pushService, "send", async (subscription, payload, options) => {
    spy.mock.restore();
    await answer(visit, "maya", "DONT_OPEN", NOON + 31 * MINUTE + SECOND);
    return send(subscription, payload, options);
  });
  await runTimer();
  const toLeo = pushes.filter((p) => p.to === LEO_PHONE).map((p) => p.title + " " + p.body);
  assert.equal(toLeo.length, 3);
  assert.match(toLeo[1], /^Someone's at/);
  assert.equal(toLeo[2], "Rose's door Maya answered the 12:30 PM ring: Don't open.");
});

test("a database error for one member doesn't repeat another's messages or stop the timer", async () => {
  await withEmails();
  await family({ ...(await getHousehold(HOME)), alertEveryone: true });
  await turnOn("maya", MAYA_PHONE);
  await turnOn("leo", LEO_PHONE);
  const send = DynamoDBDocumentClient.prototype.send;
  const spy = mock.method(DynamoDBDocumentClient.prototype, "send", async function (command) {
    if (command.input.ExpressionAttributeValues?.[":sk"] === "PUSH#leo#") throw new Error("throttled");
    return send.call(this, command);
  });
  emailDown = true;
  await press();
  emailDown = false;
  spy.mock.restore();
  assert.equal(timers.size, 1);
  await runTimer(NOON + 45 * SECOND);
  assert.deepEqual(pushes.map((p) => p.to), [MAYA_PHONE, LEO_PHONE]);
});

test("the timer starts even if sending breaks completely", async () => {
  await turnOn("maya", MAYA_PHONE);
  const send = DynamoDBDocumentClient.prototype.send;
  const spy = mock.method(DynamoDBDocumentClient.prototype, "send", async function (command) {
    if (command.input.Item?.timeline?.some((t) => t.claim)) throw new Error("throttled");
    return send.call(this, command);
  });
  await press();
  spy.mock.restore();
  assert.equal(pushes.length, 0);
  await runTimer(NOON + 30 * SECOND);
  assert.equal(pushes.length, 1);
});

test("pressing again and again doesn't use up the retries", async () => {
  await turnOn("maya", MAYA_PHONE);
  pushError = 503;
  for (const s of [0, 3, 6, 9]) await press(NOON + s * SECOND, `press-${s}`);
  pushError = null;
  await runTimer(NOON + 30 * SECOND);
  assert.deepEqual(pushes.map((p) => p.title), ["Someone's at Rose's door"]);
});

test("email still goes out when push fails, and that counts as sent", async () => {
  await withEmails();
  await turnOn("maya", MAYA_PHONE);
  pushError = 500;
  await press();
  assert.equal(emails.length, 1);
  assert.deepEqual((await latest()).timeline[1].sent.by, ["email"]);
});

test("a message is sent once when the timer and an answer run at the same moment", async () => {
  await turnOn("leo", LEO_PHONE);
  await press();
  const visit = await latest();
  const [state] = timers.values();
  await Promise.all([
    tick(state, NOON + 60 * SECOND),
    tick(state, NOON + 60 * SECOND),
    answer(visit, "maya", "DONT_OPEN", NOON + 60 * SECOND),
  ]);
  const bodies = pushes.map((p) => p.body);
  assert.equal(new Set(bodies).size, bodies.length);
  assert.ok(bodies.includes("Maya answered the 12:00 PM ring: Don't open."));
});

test("a message being sent when its Lambda died goes out later", async () => {
  await turnOn("maya", MAYA_PHONE);
  await press();
  const [key] = [...items.keys()].filter((k) => k.includes("VISIT#"));
  delete items.get(key).timeline[1].sent;
  items.get(key).timeline[1].claim = { id: "gone", at: NOON };
  const [state] = timers.values();
  const next = await tick(state, NOON + 5 * SECOND);
  assert.equal(pushes.length, 1); // could still be on its way
  await tick(next, NOON + 20 * SECOND);
  assert.equal(pushes.length, 2);
});

test("a browser that unsubscribed is forgotten, and old alerts aren't sent", async () => {
  await turnOn("maya", MAYA_PHONE);
  pushError = 410;
  await press();
  assert.deepEqual(await listPushSubscriptions(HOME, "maya"), []);
  assert.deepEqual((await latest()).timeline[1].sent.by, []);

  await turnOn("maya", MAYA_PHONE);
  pushError = 503;
  await press(NOON + 5 * MINUTE, "press-2");
  pushError = null;
  await tick([...timers.values()][1], NOON + 11 * MINUTE);
  assert.ok(!pushes.some((p) => p.title === "Someone's at Rose's door"));
});

test("sending logs no names, addresses, or links", async () => {
  await withEmails();
  await turnOn("maya", MAYA_PHONE);
  await press();
  pushError = 500;
  emailDown = true;
  await press(NOON + 5 * MINUTE, "press-2");
  assert.ok(logs.some((l) => l.includes("message sent")) && logs.some((l) => l.includes("message not sent")));
  for (const line of logs) {
    for (const secret of ["maya", "Maya", "Rose", "example.com", "googleapis", "visit?t", HOME]) {
      assert.ok(!line.includes(secret), line);
    }
  }
});

// ── API ───────────────────────────────────────────────────────────────────

const token = (visit, memberId, expiresAt = Date.now() + MINUTE) =>
  createVisitToken({ visitId: visit.id, memberId, expiresAt }, visitLinkKey());

const call = (path, { token: t, body, cookie } = {}) =>
  fetch(url + path, {
    method: body ? "POST" : "GET",
    headers: {
      "Content-Type": "application/json",
      ...(t && { "X-Visit-Token": t }),
      ...(cookie && { Cookie: cookie }),
    },
    body: body && JSON.stringify(body),
  });

test("the visit page shows the visit and takes one answer", async () => {
  await press(Date.now());
  const visit = await latest();
  const maya = token(visit, "maya");
  const before = await (await call("/api/visit", { token: maya })).json();
  assert.deepEqual([before.parent, before.answer, before.closed], ["Rose", null, false]);

  const first = await (await call("/api/visit/answer", { token: maya, body: { value: "OK_TO_OPEN" } })).json();
  assert.deepEqual([first.accepted, first.answer.byYou], [true, true]);
  const second = await (
    await call("/api/visit/answer", { token: token(visit, "leo"), body: { value: "DONT_OPEN" } })
  ).json();
  assert.deepEqual([second.accepted, second.answer.by, second.answer.label], [false, "Maya", "OK to open"]);
});

const stream = (visit, { method = "POST", body = "v=0 offer", type = "application/sdp", as = "maya", t } = {}) =>
  fetch(`${url}/api/visit/stream`, {
    method,
    headers: { "Content-Type": type, "X-Visit-Token": t ?? token(visit, as) },
    body,
  });
const stopStream = (visit, session) =>
  stream(visit, { method: "DELETE", type: "application/json", body: JSON.stringify({ session }) });

test("an alert link can't ask Ring for sound", async () => {
  await press(Date.now());
  const visit = await latest();
  for (const line of ["\r\nm=audio 9 UDP/TLS/RTP/SAVPF 111", "\nm=audio 9 x 0", "\rM = AUDIO 9 x 0"]) {
    const res = await stream(visit, { body: `v=0\r\nm=video 9 UDP/TLS/RTP/SAVPF 96${line}` });
    assert.equal(res.status, 400);
    assert.deepEqual(await res.json(), { error: "invalid_offer" });
  }
  assert.equal((await stream(visit, { body: "v=0\r\nm=video 9 UDP/TLS/RTP/SAVPF 96" })).status, 201);
});

test("live video goes through the visit's own camera, without showing its ID", async () => {
  await press(Date.now());
  const visit = await latest();
  const res = await stream(visit);
  assert.equal(res.status, 201);
  assert.equal(await res.text(), "v=0 answer");
  const session = res.headers.get("X-Stream-Session");
  assert.equal(session, "s-1?location=us-east-1");
  assert.ok(![...res.headers].join().includes(DOORBELL));

  assert.equal((await stopStream(visit, session)).status, 200);
  const sessions = `${DOORBELL}/media/streaming/whep/sessions`;
  assert.deepEqual(liveCalls.map((c) => [c.method, c.path]), [
    ["POST", sessions],
    ["DELETE", `${sessions}/${session}`],
  ]);
});

test("live video needs a good link, a real offer, and an open visit", async () => {
  await press(Date.now());
  const visit = await latest();
  assert.equal((await stream(visit, { t: "forged" })).status, 401);
  assert.equal((await stream(visit, { t: token(visit, "maya", Date.now() - 1) })).status, 401);
  assert.equal((await stream(visit, { as: "stranger" })).status, 404);
  assert.equal((await stream(visit, { body: "hello" })).status, 400);
  assert.equal((await stream(visit, { type: "text/html" })).status, 400);

  await press(Date.now() - 16 * MINUTE, "old");
  const old = [...items.values()].find((i) => i.firstRingAt < visit.firstRingAt);
  assert.equal((await stream(old)).status, 409);
  assert.deepEqual(liveCalls, []);
});

test("everyone in the family can see who watched live video", async () => {
  await press(Date.now());
  const visit = await latest();
  liveError = 503;
  await stream(visit);
  assert.doesNotMatch(JSON.stringify(await latest()), /WATCHED/); // it never started
  liveError = null;
  await stream(visit);
  await stream(visit); // reconnecting isn't news
  const page = await (await call("/api/visit", { token: token(visit, "leo") })).json();
  assert.equal(page.history.filter(({ text }) => text === "Maya watched live video").length, 1);
});

test("the others see who is already calling the parent", async () => {
  const calls = (visit, member = "maya") => call("/api/visit/call", { body: {}, token: token(visit, member) });
  const page = async (visit, member) => (await call("/api/visit", { token: token(visit, member) })).json();
  await press(Date.now());
  const visit = await latest();
  assert.equal((await calls(visit)).status, 409); // there's no number to call
  await family({ parent: { name: "Rose", phone: "+12025550143" } });
  assert.equal((await page(visit, "leo")).calling, null);

  assert.equal((await calls(visit)).status, 200);
  await calls(visit); // tapped twice
  const leo = await page(visit, "leo");
  assert.equal(leo.calling.by, "Maya");
  assert.equal(leo.history.filter(({ text }) => /^Maya started a call to /.test(text)).length, 1);
  assert.equal((await page(visit, "maya")).calling, null); // they know
  assert.equal((await latest()).decision ?? null, null); // calling isn't an answer

  assert.equal((await call("/api/visit/call", { body: {}, token: "x" })).status, 401);
  await press(Date.now() - 16 * MINUTE, "old");
  const old = [...items.values()].find((i) => i.firstRingAt < visit.firstRingAt);
  await calls(old); // it's over
  const after = [...items.values()].find((i) => i.firstRingAt === old.firstRingAt);
  assert.doesNotMatch(JSON.stringify(after.timeline), /CALLED/);
});

test("a busy Ring is asked again before giving up", async () => {
  await press(Date.now());
  const visit = await latest();
  busyTimes = 2;
  assert.equal((await stream(visit)).status, 201);
  assert.equal(liveCalls.length, 3);
  busyTimes = 3;
  assert.equal((await stream(visit)).status, 429);
  busyTimes = 0;
});

test("a live session ID can't point the customer's token anywhere else", async () => {
  await press(Date.now());
  const visit = await latest();
  const elsewhere = [
    "../../../../../other-device/media/streaming/whep/sessions/x",
    "..",
    "a/b",
    "%2e%2e/%2e%2e/x",
    "..\\..\\x",
    "x#y",
    "",
    null,
    { id: "x" },
  ];
  for (const session of elsewhere) assert.equal((await stopStream(visit, session)).status, 400, String(session));
  assert.deepEqual(liveCalls, []);
});

test("live video can still be stopped just after the link expires", async () => {
  await press(Date.now());
  const visit = await latest();
  const stop = (expiredFor) =>
    stream(visit, {
      method: "DELETE",
      type: "application/json",
      body: JSON.stringify({ session: "s-1" }),
      t: token(visit, "maya", Date.now() - expiredFor),
    });
  assert.equal((await stop(MINUTE)).status, 200);
  assert.equal((await stop(3 * MINUTE)).status, 401);
});

test("live video problems reach the page as codes it can explain", async () => {
  await press(Date.now());
  const visit = await latest();
  for (const [status, expected, error] of [
    [503, 503, "unavailable"],
    [429, 429, "rate_limited"],
    [404, 502, "stream_failed"],
  ]) {
    liveError = status;
    const res = await stream(visit);
    assert.equal(res.status, expected);
    assert.equal((await res.json()).error, error);
    if (status === 429) assert.equal(res.headers.get("Retry-After"), "7");
  }
  for (const line of logs) assert.ok(!line.includes(DOORBELL) && !line.includes(HOME), line);
});

test("the page has the parent's number only if it's a phone number", async () => {
  const phone = async () =>
    (await (await call("/api/visit", { token: token(await latest(), "maya") })).json()).phone;
  await press(Date.now());
  assert.equal(await phone(), null);
  for (const [given, shown] of [["+12025550143", "+12025550143"], ["*21*5550143#", null], ["2025550143", null]]) {
    await family({ parent: { name: "Rose", phone: given } });
    assert.equal(await phone(), shown);
  }
});

test("the page lists what happened, in order", async () => {
  const history = async () =>
    (await (await call("/api/visit", { token: token(await latest(), "maya") })).json()).history.map((h) => h.text);
  await turnOn("maya", MAYA_PHONE);
  await press();
  await handleMotion(HOME, event("motion_detected", "m-1", NOON + 5 * SECOND), NOON + 5 * SECOND);
  await handleMotion(HOME, event("motion_detected", "m-2", NOON + 9 * SECOND), NOON + 9 * SECOND);
  await press(NOON + 30 * SECOND, "press-2");
  await runTimer(NOON + 2 * MINUTE + SECOND);
  await answer(await latest(), "leo", "DONT_OPEN", NOON + 3 * MINUTE);
  await runTimer();
  assert.deepEqual(await history(), [
    "Someone rang",
    "Maya was alerted",
    "Motion at the door",
    "They rang again (2 rings in all)",
    "Leo couldn't be alerted",
    "Nobody had answered yet",
    "Leo answered: Don't open",
    "The visit ended",
  ]);

  // The parent's lines appear once Alexa has really said them.
  const visit = await latest();
  const key = [...items.keys()].find((k) => items.get(k).id === visit.id);
  items.get(key).timeline.find((e) => e.key === "VISITOR").sent = { at: NOON + SECOND, by: ["alexa"] };
  assert.equal((await history())[2], "Rose was asked to wait");
});

test("what happened stays true when things overlap", async () => {
  const household = {
    test: true, // its parent hears everything at once
    parent: { name: "Rose" },
    members: [{ id: "maya", name: "Maya" }],
  };
  const visit = { firstRingAt: 0, lastRingAt: 0, rings: 1, noAnswerSentAt: null, decision: null, closedAt: null, timeline: [] };
  const texts = (changes) => visitHistory({ ...visit, ...changes }, household).map((h) => h.text);

  // Causes come before effects.
  assert.deepEqual(
    texts({
      noAnswerSentAt: 120,
      decision: { value: "OK_TO_OPEN", memberId: "maya", at: 180 },
      timeline: [{ at: 120, to: "parent", key: "NO_ANSWER" }, { at: 180, to: "parent", key: "OK" }],
    }),
    [
      "Someone rang",
      "Nobody had answered yet",
      "Rose was told nobody had answered yet",
      "Maya answered: OK to open",
      "Rose was told it's OK to open",
    ]
  );
  // The later press arrived first.
  assert.deepEqual(texts({ rings: 2 }), ["Someone rang (2 rings in all)"]);
  // Expected visits don't email, so an unreached member isn't a problem.
  assert.deepEqual(texts({ timeline: [{ at: 0, to: "maya", key: "FAMILY_EXPECTED", sent: { at: 0, by: [] } }] }), ["Someone rang"]);
});

test("the visit page shows an overdue visit as ended, even before the timer closes it", async () => {
  await press(Date.now() - 16 * MINUTE, "press-1", Date.now() - 16 * MINUTE);
  const maya = token(await latest(), "maya");
  assert.equal((await latest()).closedAt, null);
  assert.equal((await (await call("/api/visit", { token: maya })).json()).closed, true);
  const late = await (await call("/api/visit/answer", { token: maya, body: { value: "OK_TO_OPEN" } })).json();
  assert.deepEqual([late.accepted, late.closed, late.answer], [false, true, null]);
});

test("the visit page refuses bad links and bad answers", async () => {
  await press(Date.now());
  const visit = await latest();
  const statuses = await Promise.all([
    call("/api/visit"),
    call("/api/visit", { token: "forged.token" }),
    call("/api/visit", { token: token(visit, "maya", Date.now() - 1) }),
    call("/api/visit", { token: token(visit, "stranger") }),
    call("/api/visit/answer", { token: token(visit, "maya"), body: { value: "MAYBE" } }),
    call("/api/visit/answer", { body: { value: "OK_TO_OPEN" } }),
  ]);
  assert.deepEqual(statuses.map((r) => r.status), [401, 401, 401, 404, 400, 401]);
  assert.equal((await latest()).decision, null);
});

const setUp = (method, { token: t, body, endpoint } = {}) =>
  fetch(`${url}/api/notifications`, {
    method,
    headers: { "Content-Type": "application/json", ...(t && { "X-Member-Token": t }), ...(endpoint && { "X-Push-Endpoint": endpoint }) },
    body: body && JSON.stringify(body),
  });
const memberToken = (memberId, expiresAt = Date.now() + MINUTE) =>
  createMemberToken({ householdId: HOME, memberId, expiresAt }, visitLinkKey());

test("a setup link turns notifications on, sends a test, and turns them off", async () => {
  const t = memberToken("leo");
  const info = await (await setUp("GET", { token: t })).json();
  assert.deepEqual([info.member, info.parent], ["Leo", "Rose"]);
  assert.equal(Buffer.from(info.publicKey, "base64url").length, 65);

  const subscription = { endpoint: LEO_PHONE, keys: KEYS, expirationTime: null };
  assert.deepEqual(await (await setUp("POST", { token: t, body: { subscription } })).json(), { test: "sent" });
  await setUp("POST", { token: t, body: { subscription } });
  assert.deepEqual(pushes.map((p) => p.title), Array(2).fill("DoorCheck notifications are on"));
  assert.equal((await listPushSubscriptions(HOME, "leo")).length, 1);
  assert.equal((await listPushSubscriptions(HOME, "maya")).length, 0);

  assert.equal((await setUp("DELETE", { token: t, body: { endpoint: LEO_PHONE } })).status, 200);
  assert.equal((await listPushSubscriptions(HOME, "leo")).length, 0);
});

test("two people can share a browser, and each turns off only their own", async () => {
  const subscription = { endpoint: MAYA_PHONE, keys: KEYS };
  const isOn = async (id) => (await (await setUp("GET", { token: memberToken(id), endpoint: MAYA_PHONE })).json()).on;
  await setUp("POST", { token: memberToken("maya"), body: { subscription } });
  assert.deepEqual([await isOn("maya"), await isOn("leo")], [true, false]);
  await setUp("POST", { token: memberToken("leo"), body: { subscription } });
  await setUp("DELETE", { token: memberToken("leo"), body: { endpoint: MAYA_PHONE } });
  assert.deepEqual([await isOn("maya"), await isOn("leo")], [true, false]);
});

test("notifications can be turned off everywhere else, such as on a lost phone", async () => {
  const t = memberToken("leo");
  const endpoints = [LEO_PHONE, `${LEO_PHONE}-lost`, `${LEO_PHONE}-old`];
  for (const endpoint of endpoints) await setUp("POST", { token: t, body: { subscription: { endpoint, keys: KEYS } } });
  await setUp("POST", { token: memberToken("maya"), body: { subscription: { endpoint: MAYA_PHONE, keys: KEYS } } });
  const seen = async (endpoint) => {
    const { on, others } = await (await setUp("GET", { token: t, endpoint })).json();
    return [on, others];
  };
  assert.deepEqual([await seen(LEO_PHONE), await seen(undefined)], [[true, 2], [false, 3]]);

  assert.equal((await setUp("DELETE", { token: t, body: { others: true, endpoint: 42 } })).status, 400);
  assert.equal((await setUp("DELETE", { token: t, body: { others: true, endpoint: LEO_PHONE } })).status, 200);
  assert.deepEqual(await seen(LEO_PHONE), [true, 0]);
  assert.equal((await setUp("DELETE", { token: t, body: { others: true } })).status, 200);
  assert.deepEqual(await seen(LEO_PHONE), [false, 0]);
  assert.equal((await listPushSubscriptions(HOME, "maya")).length, 1);
});

test("notification setup refuses bad links and addresses that aren't push services", async () => {
  await press(Date.now());
  const visitToken = token(await latest(), "maya");
  for (const t of [undefined, "forged.token", visitToken, memberToken("maya", Date.now() - 1)]) {
    assert.equal((await setUp("GET", { token: t })).status, 401);
  }
  assert.equal((await setUp("GET", { token: memberToken("stranger") })).status, 404);

  const t = memberToken("maya");
  for (const endpoint of [
    "http://fcm.googleapis.com/x",
    "https://169.254.169.254/latest/meta-data",
    "https://fcm.googleapis.com.evil.example/x",
    "https://fcm.googleapis.com:8443/x",
    "https://user@fcm.googleapis.com/x",
    "https://evil.example/fcm.googleapis.com",
    "not a url",
    42,
  ]) {
    const res = await setUp("POST", { token: t, body: { subscription: { endpoint, keys: KEYS } } });
    assert.equal(res.status, 400, String(endpoint));
  }
  const badKeys = { endpoint: MAYA_PHONE, keys: { ...KEYS, auth: "short" } };
  assert.equal((await setUp("POST", { token: t, body: { subscription: badKeys } })).status, 400);
  assert.deepEqual([pushes.length, (await listPushSubscriptions(HOME, "maya")).length], [0, 0]);
});

test("the staging test page: made-up family, a press, and the exact words", async () => {
  const cookie = `${SESSION_COOKIE}=${signSession(HOME)}`;
  items.delete(`HH#${HOME} META`);
  assert.equal((await call("/api/test/echo")).status, 401);
  assert.equal((await call("/api/test/household", { cookie, body: { scenario: "nope" } })).status, 400);
  assert.equal((await call("/api/test/household", { cookie, body: { scenario: "unexpected" } })).status, 200);
  assert.equal((await call("/api/test/setup-link", { cookie, body: {} })).status, 404);
  const email = "maya@example.com";
  assert.equal((await call("/api/test/household", { cookie, body: { scenario: "unexpected", email: "a@b,c@d" } })).status, 400);
  assert.equal((await call("/api/test/household", { cookie, body: { scenario: "unexpected", email } })).status, 200);
  assert.equal((await call("/api/test/setup-link", { cookie, body: {} })).status, 200);
  const savedEmail = async () => (await getHousehold(HOME)).members[0].email;
  await call("/api/test/household", { cookie, body: { scenario: "unexpected" } });
  assert.equal(await savedEmail(), email);
  await call("/api/test/household", { cookie, body: { scenario: "unexpected", email: null } });
  assert.equal(await savedEmail(), undefined);
  const setupToken = emails[0].text.match(/#\/notify\?t=(\S+)/)[1];
  assert.equal((await setUp("GET", { token: setupToken })).status, 200);
  assert.equal((await call("/api/test/press", { cookie, body: {} })).status, 200);
  await handleQueuedEvent(queued[0], {});

  const { messages } = await (await call("/api/test/echo", { cookie })).json();
  assert.deepEqual(messages.map((m) => m.to), ["Maya"]);
  assert.match(messages[0].text, /Call Rose now, before the door opens\./);
  const link = messages[0].text.match(/\/#\/visit\?t=(\S+)/)[1];
  assert.equal((await call("/api/visit", { token: link })).status, 200);
});

test("the staging test page can't replace a real household and only exists on staging", async () => {
  const cookie = `${SESSION_COOKIE}=${signSession(HOME)}`;
  assert.equal((await call("/api/test/household", { cookie, body: { scenario: "paused" } })).status, 409);
  assert.equal((await getHousehold(HOME)).test, undefined);

  process.env.DOORCHECK_STAGE = "prod";
  const prod = listen(createApp());
  process.env.DOORCHECK_STAGE = "staging";
  await new Promise((resolve) => prod.once("listening", resolve));
  const res = await fetch(`http://127.0.0.1:${prod.address().port}/api/test/echo`, { headers: { Cookie: cookie } });
  prod.close();
  assert.equal(res.status, 404);
});

// A Ring device the way GET /v1/devices describes it.
function ringDevice(id, name, { button = true, encrypted = false, state = "AZ", home = "home-1" } = {}) {
  const parts = {
    status: ["device-status", { online: true }],
    capabilities: ["device-capabilities", button ? { button_press: { supported: true } } : { button_press: null }],
    configurations: ["device-configurations", { e2e_encryption: { enabled: encrypted } }],
    location: ["locations", { country: "US", state }],
  };
  const idOf = (rel) => (rel === "location" ? home : `${rel}-${id}`);
  return {
    device: {
      id,
      attributes: { name },
      relationships: Object.fromEntries(
        Object.entries(parts).map(([rel, [type]]) => [rel, { data: { type, id: idOf(rel) } }])
      ),
    },
    included: Object.entries(parts).map(([rel, [type, attributes]]) => ({ type, id: idOf(rel), attributes })),
  };
}
const shareDevices = (...devices) => {
  ringDevices = { data: devices.map((d) => d.device), included: devices.flatMap((d) => d.included) };
};
const household = (method = "GET", body, path = "/api/household") =>
  fetch(url + path, {
    method,
    headers: { "Content-Type": "application/json", Cookie: `${SESSION_COOKIE}=${signSession(HOME)}` },
    body: body && JSON.stringify(body),
  });
const SETUP = {
  doorbells: [DOORBELL],
  parent: { name: " Rose ", nickname: "Mom", phone: "(202) 555-0143", channel: "alexa" },
  timeZone: "America/Phoenix",
  you: { name: "Priya", pronoun: "she" },
};

test("setup offers doorbells and says why other devices can't be used", async () => {
  shareDevices(
    ringDevice(DOORBELL, "Front Door"),
    ringDevice("d-2", "Side Door", { encrypted: true }),
    ringDevice("d-3", "Living Room", { button: false }),
    ringDevice("d-4", "Back Door", { state: "ZZ", home: "home-2" })
  );
  const res = await household("GET", undefined, "/api/household/devices");
  assert.deepEqual(await res.json(), {
    doorbells: [
      { id: DOORBELL, name: "Front Door", online: true, timeZone: "America/Phoenix" },
      { id: "d-4", name: "Back Door", online: true, timeZone: null },
    ],
    others: [
      { id: "d-2", name: "Side Door", reason: "encrypted" },
      { id: "d-3", name: "Living Room", reason: "no_button" },
    ],
  });
  assert.match(deviceCalls[0], /include=status,capabilities,configurations,location$/);
});

test("a new account sets up a household, and the next press alerts its owner", async () => {
  items.delete(`HH#${HOME} META`);
  shareDevices(ringDevice(DOORBELL, "Front Door"), ringDevice("d-2", "Back Door"));
  await saveLink(HOME, {
    accountId: ACCOUNT_ID,
    accessToken: "access",
    refreshToken: "refresh",
    expiresAt: Date.now() + 60 * MINUTE,
    ringEmail: "priya@example.com",
  });
  assert.deepEqual(await (await household()).json(), { household: null });
  assert.equal((await household("PUT", SETUP)).status, 200);

  const { household: saved } = await (await household()).json();
  assert.deepEqual(saved.parent, { name: "Rose", nickname: "Mom", phone: "+12025550143", channel: "alexa" });
  assert.deepEqual(saved.doorbells, [{ id: DOORBELL, name: "Front Door" }]);
  assert.deepEqual(saved.you, { name: "Priya", pronoun: "she", email: "priya@example.com", emailAlerts: true });
  assert.equal((await setUp("GET", { token: saved.notifyLink.match(/t=(\S+)/)[1] })).status, 200);

  await press();
  // An Echo that can't speak yet must not count: nobody told the parent to wait.
  assert.deepEqual(story(await latest()), ["0 owner FAMILY_ALERT"]);
  assert.equal(emails[0].to, "priya@example.com");
  assert.match(emails[0].text, /^Someone rang Mom's doorbell at 10:00 AM\. .*Call Mom now, before the door opens\./);

  // The doorbell they didn't pick stays quiet.
  const other = event("button_press", "press-2", NOON + 20 * MINUTE);
  other.data.attributes.source = "d-2";
  await handlePress(HOME, other, NOON + 20 * MINUTE);
  assert.equal((await visits()).length, 1);
});

test("editing setup keeps windows, other members, and a working Echo", async () => {
  const windows = [{ id: "w", label: "Nurse", type: "weekly", days: [2], start: "11:00", end: "13:00" }];
  shareDevices(ringDevice(DOORBELL, "Front Door"));
  await family({ windows, alertEveryone: true });
  await household("PUT", SETUP);
  let saved = await getHousehold(HOME);
  assert.deepEqual([saved.windows, saved.alertEveryone, saved.hasEcho], [windows, true, true]);
  assert.deepEqual(saved.members.map((m) => m.id), ["owner", "maya", "leo"]);

  // Doorbells follow their names in the Ring app, and stop counting once encrypted.
  shareDevices(ringDevice(DOORBELL, "Mom's Door"));
  await household("PUT", SETUP);
  assert.equal((await getHousehold(HOME)).doorbells[0].name, "Mom's Door");
  shareDevices(ringDevice(DOORBELL, "Mom's Door", { encrypted: true }));
  assert.deepEqual((await (await household("PUT", SETUP)).json()).fields, { doorbells: "unavailable" });

  // Details can change while Ring is down, but a new doorbell can't be checked.
  devicesError = 503;
  const noEcho = { ...SETUP, parent: { name: "Rose", channel: "none" }, you: { name: "Pri", pronoun: "they" } };
  assert.equal((await household("PUT", noEcho)).status, 200);
  saved = await getHousehold(HOME);
  assert.deepEqual([saved.hasEcho, saved.parent.phone, saved.members.length, saved.members[0].name], [false, null, 3, "Pri"]);
  assert.equal((await household("PUT", { ...SETUP, doorbells: [DOORBELL, "d-2"] })).status, 503);
  assert.deepEqual((await getHousehold(HOME)).parent.nickname, null);
});

test("two saves at once keep both changes", async () => {
  await updateHousehold(HOME, (h) => ({ ...h, alertEveryone: false }));
  let runs = 0;
  const first = updateHousehold(HOME, (h) => {
    runs += 1;
    // Someone else saves between this read and its write.
    if (runs === 1) {
      const key = `HH#${HOME} META`;
      items.set(key, { ...items.get(key), alertEveryone: true, version: "other" });
    }
    return { ...h, snoozeUntil: 5 };
  });
  const saved = await first;
  assert.deepEqual([runs, saved.alertEveryone, saved.snoozeUntil], [2, true, 5]);
});

test("setup refuses missing details and doorbells it can't use", async () => {
  const fields = async (changes) => {
    const res = await household("PUT", { ...SETUP, ...changes });
    assert.equal(res.status, 400);
    return (await res.json()).fields;
  };
  items.delete(`HH#${HOME} META`);
  shareDevices(
    ringDevice(DOORBELL, "Front Door"),
    ringDevice("d-2", "Side Door", { encrypted: true }),
    ringDevice("d-3", "Living Room", { button: false }),
    ringDevice("d-4", "My Door", { home: "home-2" })
  );
  assert.deepEqual(await fields({ doorbells: [], parent: {}, timeZone: "", you: null }), {
    doorbells: "required",
    parentName: "required",
    channel: "required",
    timeZone: "required",
    yourName: "required",
    pronoun: "required",
  });
  assert.deepEqual(await fields({ timeZone: "Mars/Base" }), { timeZone: "invalid" });
  assert.deepEqual(await fields({ parent: { ...SETUP.parent, phone: "911", nickname: "x".repeat(41) } }), {
    phone: "invalid",
    nickname: "too_long",
  });
  for (const phone of [{ toString: 1 }, 2025550143, []]) {
    assert.deepEqual(await fields({ parent: { ...SETUP.parent, phone } }), { phone: "invalid" });
  }
  for (const id of ["d-2", "d-3", "someone-elses"]) {
    assert.deepEqual(await fields({ doorbells: [id] }), { doorbells: "unavailable" });
  }
  assert.deepEqual(await fields({ doorbells: [DOORBELL, "d-4"] }), { doorbells: "different_homes" });
  assert.equal(await getHousehold(HOME), null);

  assert.equal((await fetch(`${url}/api/household`)).status, 401);
  assert.equal((await fetch(`${url}/api/household/devices`)).status, 401);
  items.delete(`USER#${HOME} TOKEN`);
  assert.equal((await household("PUT", SETUP)).status, 403);
  for (const line of logs) assert.ok(!line.includes(DOORBELL) && !line.includes("Rose"), line);
});

test("setup replaces the made-up family", async () => {
  shareDevices(ringDevice(DOORBELL, "Front Door"));
  await family({ test: true, scenario: "unexpected" });
  assert.deepEqual(await (await household()).json(), { household: null });
  await household("PUT", SETUP);
  const saved = await getHousehold(HOME);
  assert.deepEqual([saved.test, saved.hasEcho, saved.members.map((m) => m.id)], [undefined, false, ["owner"]]);
});

const OWNER = { id: "owner", name: "Priya", pronoun: "she", order: 1, email: "priya@example.com", expectedAlerts: false };
const tokenIn = (link) => link.match(/t=(\S+)/)[1];

/** Call the family API: as the signed-in owner, or with a link's token header. */
async function ask(method, path, body, headers = { Cookie: `${SESSION_COOKIE}=${signSession(HOME)}` }) {
  const res = await fetch(url + path, {
    method,
    headers: { "Content-Type": "application/json", ...headers },
    body: body && JSON.stringify(body),
  });
  return { ...(await res.json()), status: res.status };
}
const asInvited = (link) => ({ "X-Invite-Token": tokenIn(link) });
const asMember = (link) => ({ "X-Member-Token": tokenIn(link) });
const emailedTo = () => emails.map((e) => e.to);

test("someone invited by email joins with it, and is alerted next in line", async () => {
  await family({ members: [OWNER] });
  const created = await ask("POST", "/api/family/invites", { name: "Leo", email: "leo@example.com" });
  assert.deepEqual([created.status, created.invited.emailed, created.members.length], [201, true, 1]);
  assert.equal(emails[0].to, "leo@example.com");
  assert.equal(emails[0].subject, "You're invited to DoorCheck");
  assert.match(emails[0].text, /^Priya wants you to get an alert when someone rings Rose's doorbell/);

  // Nobody waits for an answer from someone who hasn't joined.
  await press();
  assert.deepEqual((await latest()).schedule, [{ memberId: "owner", afterMs: 0 }]);

  const link = emails[0].text;
  const invited = await ask("GET", "/api/invite", undefined, asInvited(link));
  assert.deepEqual(invited, { status: 200, name: "Leo", email: "leo@example.com", invitedBy: "Priya", parent: "Rose" });
  const joined = await ask("POST", "/api/invite", { name: "Leonard", pronoun: "he", email: "leo@example.com" }, asInvited(link));
  assert.deepEqual([joined.status, joined.confirmationSent], [201, null]);
  assert.equal((await ask("POST", "/api/invite", { name: "Eve", pronoun: "she" }, asInvited(link))).error, "invite_used");
  assert.equal((await ask("GET", "/api/invite", undefined, asInvited(link))).status, 404);

  const { members, invites } = await ask("GET", "/api/family");
  assert.deepEqual(members.map((m) => [m.name, m.email, m.devices]), [["Priya", "priya@example.com", 0], ["Leonard", "leo@example.com", 0]]);
  assert.deepEqual(invites, []);
  assert.equal((await setUp("GET", { token: tokenIn(joined.link) })).status, 200);

  emails = [];
  await press(NOON + 20 * MINUTE, "press-2");
  await runTimer(NOON + 21 * MINUTE);
  assert.deepEqual(emailedTo(), ["priya@example.com", "leo@example.com"]);
});

test("a typed email gets no alerts until it's confirmed", async () => {
  await family({ members: [OWNER], alertEveryone: true });
  const { invites, invited } = await ask("POST", "/api/family/invites", { name: "Leo" });
  assert.deepEqual([invited.emailed, emails.length], [false, 0]);
  const shown = await ask("GET", "/api/invite", undefined, asInvited(invites[0].link));
  assert.equal(shown.email, null);
  const joined = await ask("POST", "/api/invite", { name: "Leo", pronoun: "he", email: "leo@example.com" }, asInvited(invites[0].link));
  assert.equal(joined.confirmationSent, true);
  assert.deepEqual(emails.map((e) => [e.to, e.subject]), [
    ["leo@example.com", "Confirm your email for DoorCheck"],
    ["priya@example.com", "Leo joined your DoorCheck family"], // the owner hears about it
  ]);
  const confirm = { "X-Confirm-Token": tokenIn(emails[0].text) };
  emails = [];

  await press();
  assert.deepEqual(emailedTo(), ["priya@example.com"]);

  assert.deepEqual(await ask("POST", "/api/confirm-email", {}, confirm), { status: 200, parent: "Rose" });
  assert.equal((await ask("POST", "/api/confirm-email", {}, confirm)).status, 200);
  emails = [];
  await press(NOON + 20 * MINUTE, "press-2");
  assert.deepEqual(emailedTo().sort(), ["leo@example.com", "priya@example.com"]);
});

test("the copied link of an emailed invitation doesn't prove the address", async () => {
  await family({ members: [OWNER] });
  const { invites } = await ask("POST", "/api/family/invites", { name: "Leo", email: "leo@example.com" });
  const headers = asInvited(invites[0].link);
  assert.equal((await ask("GET", "/api/invite", undefined, headers)).email, null);
  await ask("POST", "/api/invite", { name: "Leo", pronoun: "he", email: "leo@example.com" }, headers);
  const { members } = await ask("GET", "/api/family");
  assert.deepEqual([members[1].email, members[1].pendingEmail], [null, "leo@example.com"]);
});

test("a new order and alerting everyone apply from the next visit", async () => {
  await press();
  const saved = await ask("PUT", "/api/family", { order: ["leo", "maya"], alertEveryone: true });
  assert.deepEqual([saved.members.map((m) => m.id), saved.alertEveryone], [["leo", "maya"], true]);
  await runTimer(NOON + MINUTE);
  assert.deepEqual(story(await latest()), ["0 parent VISITOR", "0 maya FAMILY_ALERT", "60 leo FAMILY_ALERT"]);

  await press(NOON + 20 * MINUTE, "press-2");
  assert.deepEqual(story(await latest()), ["0 parent VISITOR", "0 leo FAMILY_ALERT", "0 maya FAMILY_ALERT"]);

  await ask("PUT", "/api/family", { alertEveryone: false });
  await press(NOON + 40 * MINUTE, "press-3");
  assert.deepEqual(story(await latest()), ["0 parent VISITOR", "0 leo FAMILY_ALERT"]);
});

test("members and the owner can change what a member gets", async () => {
  const leo = { id: "leo", name: "Leo", pronoun: "he", order: 2, email: "leo@example.com" };
  await family({ members: [OWNER, leo], alertEveryone: true });
  const { members } = await ask("GET", "/api/family");
  const mine = await ask("PUT", "/api/member/settings", { emailAlerts: false }, asMember(members[1].link));
  assert.deepEqual(mine, {
    status: 200,
    email: "leo@example.com",
    pendingEmail: null,
    emailAlerts: false,
    expectedAlerts: false,
    weeklySummary: true,
    ownEmail: true,
  });
  await press();
  assert.deepEqual(emailedTo(), ["priya@example.com"]);

  await ask("PUT", "/api/family/members/leo", { emailAlerts: true, expectedAlerts: true, weeklySummary: false });
  const setup = await setUp("GET", { token: tokenIn(members[1].link) });
  assert.deepEqual((await setup.json()).settings, {
    email: "leo@example.com",
    pendingEmail: null,
    emailAlerts: true,
    expectedAlerts: true,
    weeklySummary: false,
    ownEmail: true,
  });
  const change = await ask("POST", "/api/member/email", { email: "new@example.com" }, asMember(members[1].link));
  assert.deepEqual([change.email, change.pendingEmail, change.confirmationSent], ["leo@example.com", "new@example.com", true]);
  // Typing the confirmed address again only turns it back on.
  emails = [];
  await ask("PUT", "/api/member/settings", { emailAlerts: false }, asMember(members[1].link));
  const same = await ask("POST", "/api/member/email", { email: "LEO@example.com" }, asMember(members[1].link));
  assert.deepEqual([same.emailAlerts, same.pendingEmail, same.confirmationSent, emails.length], [true, null, null, 0]);
  const owner = await ask("POST", "/api/member/email", { email: "x@example.com" }, asMember(members[0].link));
  assert.equal(owner.error, "ring_email");
});

test("a member can get the summary monthly, or stop it from the email", async () => {
  const leo = { id: "leo", name: "Leo", pronoun: "he", order: 2, email: "leo@example.com" };
  await family({ members: [OWNER, leo] });
  const { members } = await ask("GET", "/api/family");
  const change = (weeklySummary) => ask("PUT", "/api/member/settings", { weeklySummary }, asMember(members[1].link));
  assert.equal((await change("monthly")).weeklySummary, "monthly");
  assert.equal((await change("daily")).status, 400);
  assert.equal((await ask("PUT", "/api/member/settings", { emailAlerts: "monthly" }, asMember(members[1].link))).status, 400);

  const stopToken = tokenIn(stopSummaryPath(HOME, "leo"));
  const stop = (value) => ask("POST", "/api/stop-summary", {}, { "X-Stop-Token": value });
  assert.equal((await stop(tokenIn(members[1].link))).status, 401); // each kind of link does one thing
  assert.equal((await ask("PUT", "/api/member/settings", { emailAlerts: false }, { "X-Member-Token": stopToken })).status, 401);
  assert.deepEqual(await stop(stopToken), { status: 200 });
  assert.equal((await stop(stopToken)).status, 200);
  const saved = (await getHousehold(HOME)).members;
  assert.deepEqual(saved.map((m) => m.weeklySummary), [undefined, false]);
  assert.equal((await stop(tokenIn(stopSummaryPath(HOME, "gone")))).status, 404);
});

test("the family API refuses bad requests and links", async () => {
  await family({ members: [OWNER] });
  const invite = (body) => ask("POST", "/api/family/invites", body);
  for (const body of [{}, { name: " " }, { name: "x".repeat(41) }, { name: { a: 1 } }]) {
    assert.deepEqual([(await invite(body)).status, (await invite(body)).error], [400, "invalid_name"]);
  }
  for (const email of ["leo", "a@b,c@d", "a@b\nBcc: c@d", 5, ["a@b.c"]]) {
    assert.equal((await invite({ name: "Leo", email })).error, "invalid_email");
  }
  for (const body of [{}, { order: "owner" }, { alertEveryone: "yes" }]) {
    assert.equal((await ask("PUT", "/api/family", body)).status, 400);
  }
  assert.equal((await ask("PUT", "/api/family", { order: [] })).status, 409);
  assert.equal((await ask("PUT", "/api/family/members/owner", { email: "x@example.com" })).status, 400);
  assert.equal((await ask("PUT", "/api/family/members/nobody", { emailAlerts: true })).status, 404);

  const { invites } = await invite({ name: "Leo" });
  const headers = asInvited(invites[0].link);
  assert.equal((await ask("POST", "/api/invite", { name: "Leo", pronoun: "it" }, headers)).status, 400);
  assert.equal((await ask("DELETE", `/api/family/invites/${invites[0].id}`)).invites.length, 0);
  assert.equal((await ask("DELETE", `/api/family/invites/${invites[0].id}`)).error, "invite_used");
  assert.equal((await ask("POST", "/api/invite", { name: "Leo", pronoun: "he" }, headers)).status, 404);
  assert.equal((await ask("GET", "/api/invite", undefined, {})).status, 401);
  assert.equal((await ask("PUT", "/api/member/settings", { emailAlerts: true }, {})).status, 401);
  assert.equal((await ask("POST", "/api/confirm-email", {}, {})).status, 401);
  for (const [method, path] of [["GET", "/api/family"], ["PUT", "/api/family"], ["POST", "/api/family/invites"]]) {
    assert.equal((await ask(method, path, method === "GET" ? undefined : {}, {})).status, 401);
  }

  emailDown = true;
  const unsent = await invite({ name: "Leo", email: "leo@example.com" });
  assert.deepEqual([unsent.status, unsent.invited.emailed, unsent.invites.length], [201, false, 1]);
  for (const line of logs) assert.ok(!/Leo|Priya|Rose|example\.com|t=/.test(line), line);

  items.delete(`USER#${HOME} TOKEN`);
  assert.equal((await invite({ name: "Leo" })).error, "relink_required");
  items.delete(`HH#${HOME} META`);
  assert.equal((await ask("GET", "/api/family")).error, "not_set_up");
  assert.equal((await invite({ name: "Leo" })).error, "not_set_up");
  assert.equal(await getHousehold(HOME), null);
});

test("editing setup keeps invitations and the alert order", async () => {
  await family({ members: [OWNER, { id: "leo", name: "Leo", pronoun: "he", order: 2 }] });
  await ask("PUT", "/api/family", { order: ["leo", "owner"] });
  await ask("POST", "/api/family/invites", { name: "Sam" });
  shareDevices(ringDevice(DOORBELL, "Front Door"));
  assert.equal((await household("PUT", SETUP)).status, 200);
  const { members, invites } = await ask("GET", "/api/family");
  assert.deepEqual([members.map((m) => m.id), invites[0].name], [["leo", "owner"], "Sam"]);
});

test("a save that collides with another one is tried again", async () => {
  await family({ members: [OWNER] });
  const send = DynamoDBDocumentClient.prototype.send;
  let collisions = 2;
  const colliding = mock.method(DynamoDBDocumentClient.prototype, "send", async (command) => {
    if (command.constructor.name === "TransactWriteCommand" && collisions-- > 0) {
      throw Object.assign(new Error("cancelled"), {
        CancellationReasons: [{ Code: "TransactionConflict" }, { Code: "None" }, { Code: "None" }],
      });
    }
    return fakeDynamo(command);
  });
  try {
    assert.equal((await ask("POST", "/api/family/invites", { name: "Leo" })).status, 201);
  } finally {
    colliding.mock.restore();
    if (DynamoDBDocumentClient.prototype.send !== send) mock.method(DynamoDBDocumentClient.prototype, "send", fakeDynamo);
  }
});

const WEEKDAYS = [1, 2, 3, 4, 5];
const lunch = { label: "Lunch delivery", type: "weekly", days: WEEKDAYS, start: "11:30", end: "12:30" };

test("a visitor window saved on the page decides how the next ring is treated", async () => {
  await family();
  const added = await ask("POST", "/api/visitors/windows", { ...lunch, note: "Leaves it on the step" });
  assert.deepEqual([added.status, added.parent, added.windows[0].label], [201, "Rose", "Lunch delivery"]);
  await press();
  assert.equal((await latest()).status, "expected");

  const [{ id }] = added.windows;
  await ask("PUT", `/api/visitors/windows/${id}`, { ...lunch, end: "12:00" });
  await press(NOON + 10 * MINUTE, "press-2");
  assert.equal((await latest()).status, "unexpected");

  const removed = await ask("DELETE", `/api/visitors/windows/${id}`);
  assert.deepEqual(removed.windows, []);
  assert.equal((await ask("DELETE", `/api/visitors/windows/${id}`)).status, 200);
  assert.equal((await ask("PUT", `/api/visitors/windows/${id}`, lunch)).error, "not_found");
});

test("quiet hours saved on the page mark a ring as late", async () => {
  await family();
  assert.deepEqual((await ask("GET", "/api/visitors")).quietHours, { start: "21:00", end: "07:00" });
  assert.equal((await ask("PUT", "/api/visitors/quiet-hours", { start: "12:00", end: "12:00" })).error, "invalid_times");
  await ask("PUT", "/api/visitors/quiet-hours", { start: "11:00", end: "13:00" });
  await press();
  assert.equal((await latest()).late, true);
});

test("alerts can be paused and turned back on", async () => {
  await family();
  const before = Date.now();
  const paused = await ask("PUT", "/api/visitors/snooze", { option: "1h" });
  assert.ok(paused.pausedUntil >= before + 60 * MINUTE && paused.pausedUntil <= Date.now() + 60 * MINUTE);
  const now = Date.now();
  await press(now, "press-now");
  assert.equal((await latest()).status, "snoozed");
  assert.equal((await ask("PUT", "/api/visitors/snooze", { option: "forever" })).error, "invalid");
  assert.equal((await ask("PUT", "/api/visitors/snooze", {})).error, "invalid");
  assert.equal((await ask("PUT", "/api/visitors/snooze", { option: null })).pausedUntil, null);
});

test("only the signed-in owner of a real household can change visitors", async () => {
  await family({ test: true });
  assert.equal((await ask("GET", "/api/visitors")).error, "not_set_up");
  assert.equal((await ask("POST", "/api/visitors/windows", lunch)).error, "not_set_up");
  assert.equal((await ask("GET", "/api/visitors", undefined, {})).status, 401);
  await family();
  assert.equal((await ask("POST", "/api/visitors/windows", { ...lunch, days: [] })).error, "invalid_window");
  assert.equal(
    (await ask("POST", "/api/visitors/windows", { ...lunch, type: "once", date: "2020-01-01" })).error,
    "window_past"
  );
});

test("an unexpected ring raises an alert even right after a paused or expected one", async () => {
  await family({ snoozeUntil: NOON + MINUTE });
  await press();
  assert.equal((await latest()).status, "snoozed");
  await press(NOON + 2 * MINUTE, "press-2"); // the pause has ended
  await press(NOON + 2 * MINUTE + 5 * SECOND, "press-3");
  const [second, first] = (await visits()).sort((a, b) => b.firstRingAt - a.firstRingAt);
  assert.deepEqual([first.status, first.rings, second.status, second.rings], ["snoozed", 1, "unexpected", 2]);
  assert.ok(second.alerted.includes("maya"));
});

test("a second ring inside the same visitor window joins the visit", async () => {
  await family({ windows: [{ id: "w", ...lunch }] });
  await press();
  await press(NOON + MINUTE, "press-2");
  assert.deepEqual((await visits()).map((v) => [v.status, v.rings]), [["expected", 2]]);
});

// ── Plans (PRODUCT_SPEC 4.11) ────────────────────────────────────────────────

const DAY = 24 * 60 * MINUTE;
const ringPlan = (sub_type, status, { days = 5, devices = [], locations = [] } = {}) => ({
  id: "sub-private-9",
  attributes: { sub_type, status, plan_id: "plan-private-3", expires_at: new Date(Date.now() + days * DAY).toISOString() },
  relationships: { devices: { data: devices.map((id) => ({ id })) }, locations: { data: locations.map((id) => ({ id })) } },
});
const config = { clientId: "client", clientSecret: "secret" };
const pressWithPlan = (id = "press-1", at = NOON) => handlePress(HOME, event("button_press", id, at), at, config);
const planEvent = (id, type = "subscription_deactivated") => handleQueuedEvent(event(type, id), config);
const savedPlan = () => items.get(`USER#${HOME} PLAN`);
const withMembers = (changes) =>
  family({
    planRequired: true,
    members: [
      { id: "maya", name: "Maya", pronoun: "she", order: 1, email: "maya@example.com", emailAlerts: false },
      { id: "leo", name: "Leo", pronoun: "he", order: 2 },
    ],
    ...changes,
  });
async function phoneFor(memberId) {
  await putPushSubscription(HOME, memberId, { endpoint: `https://push.test/${memberId}`, keys: {} });
}
const ownerHeaders = () => ({ cookie: `${SESSION_COOKIE}=${signSession(HOME)}`, "Content-Type": "application/sdp" });
const ownerPlan = async () => (await fetch(`${url}/api/subscription`, { headers: ownerHeaders() })).json();
const titles = () => pushes.map((p) => `${p.to.split("/").pop()}: ${p.title}`);

test("without a plan nothing is saved, and the family hears about it once", async () => {
  await withMembers();
  await phoneFor("leo");
  await pressWithPlan("a");
  await pressWithPlan("b", NOON + 10 * MINUTE);
  assert.deepEqual(await visits(), []);
  assert.equal(photoRequests.length + timers.size, 0);
  assert.deepEqual(titles(), ["leo: DoorCheck is paused"]);
  assert.ok(lastTtl >= 7 * 24 * 60 * 60); // it's only sent once, so it waits for a phone that's off
  assert.deepEqual(emails.map((e) => [e.to, e.subject]), [["maya@example.com", "DoorCheck is paused"]]);

  subscriptions = [ringPlan("paid", "active")];
  await planEvent("resumed", "subscription_activated");
  assert.deepEqual(titles(), ["leo: DoorCheck is paused", "leo: DoorCheck is back on"]);
  await pressWithPlan("c", NOON + 20 * MINUTE);
  assert.equal((await visits()).length, 1);
  assert.equal(emails.length, 2);
});

test("a new customer with a trial isn't told DoorCheck is back on", async () => {
  await withMembers();
  subscriptions = [ringPlan("trial", "active")];
  await planEvent("trial", "subscription_activated");
  await pressWithPlan();
  assert.equal((await visits()).length, 1);
  assert.equal(emails.length, 0);
});

test("a saved plan is enough to alert, until its end date passes", async () => {
  await withMembers();
  subscriptions = [ringPlan("paid", "active")];
  await pressWithPlan("a");
  assert.equal(planCalls, 1);
  await pressWithPlan("b", NOON + 20 * MINUTE);
  assert.equal(planCalls, 1);

  savedPlan().records[0].expiresAt = new Date(Date.now() - 1000).toISOString();
  subscriptions = [];
  await pressWithPlan("c", NOON + 40 * MINUTE);
  assert.equal(planCalls, 2);
  assert.equal((await visits()).length, 2);
});

test("a saved 'no plan' is checked with Ring before a ring is ignored", async () => {
  await withMembers();
  await planEvent("ended");
  savedPlan().checkedAt -= MINUTE;
  subscriptions = [ringPlan("paid", "active")]; // and its event never came
  await pressWithPlan();
  assert.equal((await visits()).length, 1);
  assert.equal(emails.at(-1).subject, "DoorCheck is back on");
});

test("if Ring can't say, alerts go on and nobody hears about a pause", async () => {
  await withMembers();
  await phoneFor("maya");
  for (const [i, status] of [500, 404, 403, 429, {}, [{ attributes: { sub_type: "paid", status: "odd" } }]].entries()) {
    subscriptions = status;
    await pressWithPlan(`press-${i}`, NOON + i * 20 * MINUTE);
  }
  assert.equal((await visits()).length, 6);
  assert.deepEqual(new Set(titles()), new Set(["maya: Someone's at Rose's door"]));
  assert.equal(emails.length, 0);
});

test("a slow answer doesn't hold up the alert, and is still used", async () => {
  await withMembers();
  await phoneFor("maya");
  let answerNow;
  beforePlan = new Promise((resolve) => (answerNow = resolve));
  // The token has to be renewed first, and cutting that off would break the link.
  await saveLink(HOME, { accountId: ACCOUNT_ID, accessToken: "access", refreshToken: "refresh", expiresIn: 14400, createdAt: Date.now() - DAY });
  const started = Date.now();
  const pressed = pressWithPlan();
  while (!pushes.length) await new Promise((resolve) => setTimeout(resolve, 50));
  assert.ok(Date.now() - started < 4000);
  assert.deepEqual(titles(), ["maya: Someone's at Rose's door"]);
  answerNow();
  await pressed;
  assert.equal((await getClaimedToken(HOME)).refreshToken, "refresh-2");
  assert.deepEqual(titles(), ["maya: Someone's at Rose's door", "maya: DoorCheck is paused"]);
});

test("a visit that's open when the plan ends goes on to its end", async () => {
  await withMembers();
  subscriptions = [ringPlan("trial", "active")];
  await pressWithPlan("a");
  subscriptions = [ringPlan("trial", "inactive")];
  await planEvent("ended");
  await pressWithPlan("b", NOON + MINUTE);
  const [visit] = await visits();
  assert.equal(visit.rings, 2);
  assert.equal((await answer(visit, "maya", "OK_TO_OPEN", NOON + 2 * MINUTE)).accepted, true);
  await pressWithPlan("c", NOON + 3 * MINUTE); // someone new, after the answer
  assert.equal((await visits()).length, 1);
});

test("news that didn't get through is sent again, but only to those who missed it", async () => {
  await withMembers();
  await phoneFor("leo");
  emailDown = true;
  await assert.rejects(planEvent("ended"));
  emailDown = false;
  await planEvent("ended"); // the queue's retry
  await planEvent("ended-again");
  assert.deepEqual(titles(), ["leo: DoorCheck is paused"]);
  assert.equal(emails.length, 1);
  assert.equal((await getHousehold(HOME)).planNews, undefined);
});

test("a plan for a different home doesn't count", async () => {
  await withMembers({ doorbells: [{ id: DOORBELL, name: "Front", locationId: "home-1" }] });
  const livesAt = (id) => (ringDevices = { data: [{ id: DOORBELL, relationships: { location: { data: { id, type: "location" } } } }] });
  livesAt("home-1");
  subscriptions = [ringPlan("paid", "active", { locations: ["home-2"], devices: ["other"] })];
  await pressWithPlan("a");
  assert.equal((await visits()).length, 0);
  assert.equal((await ownerPlan()).state, "OTHER_HOME");
  subscriptions = [ringPlan("paid", "active", { locations: ["home-1"] })];
  await planEvent("moved", "subscription_activated");
  await pressWithPlan("b", NOON + MINUTE);
  assert.equal((await visits()).length, 1);
});

test("free access works without a plan until it runs out", async () => {
  await withMembers();
  await saveLink(HOME, { accountId: ACCOUNT_ID, accessToken: "access", refreshToken: "refresh", ringEmail: "Reviewer@Example.com", expiresAt: Date.now() + 60 * MINUTE });
  const PK = `FREE#${crypto.createHash("sha256").update("reviewer@example.com").digest("hex")}`;
  const until = (ms) => items.set(`${PK} ACCESS`, { PK, SK: "ACCESS", ttl: Math.floor((Date.now() + ms) / 1000) });
  until(DAY);
  await pressWithPlan("a");
  await planEvent("none");
  assert.equal((await visits()).length, 1);
  assert.equal((await ownerPlan()).paused, false);
  assert.equal(emails.length, 0);
  until(-DAY);
  await pressWithPlan("b", NOON + 20 * MINUTE);
  assert.equal((await visits()).length, 1);
});

test("the accounts Ring's check makes don't need a plan, but lookalikes do", async () => {
  await withMembers();
  const linkAs = (ringEmail) =>
    saveLink(HOME, { accountId: ACCOUNT_ID, accessToken: "access", refreshToken: "refresh", ringEmail, expiresAt: Date.now() + 60 * MINUTE });
  await linkAs("Check-1@CertAgent.developer.ring.com");
  await pressWithPlan("a");
  assert.equal((await visits()).length, 1);
  assert.equal((await ownerPlan()).paused, false);
  for (const email of ["a@certagent.developer.ring.com.example.com", "a@xcertagent.developer.ring.com", "certagent.developer.ring.com@example.com"]) {
    await linkAs(email);
    assert.equal((await ownerPlan()).paused, true, email);
  }
});

test("where plans aren't required, Ring isn't asked. PLAN_REQUIRED turns it on for everyone", async () => {
  await pressWithPlan("a");
  assert.equal(planCalls, 0);
  assert.equal((await visits()).length, 1);
  assert.deepEqual([(await ownerPlan()).state, (await ownerPlan()).paused], ["NONE", false]);
  process.env.PLAN_REQUIRED = "yes";
  try {
    await pressWithPlan("b", NOON + 20 * MINUTE);
    assert.equal((await visits()).length, 1);
  } finally {
    delete process.env.PLAN_REQUIRED;
  }
});

test("the owner sees the plan without Ring's IDs, and can't stream while paused", async () => {
  await withMembers();
  const headers = ownerHeaders();
  const plan = ownerPlan;
  const stream = async () => (await fetch(`${url}/api/devices/${DOORBELL}/stream`, { method: "POST", headers, body: "v=0" })).status;

  subscriptions = [ringPlan("paid", "active")];
  const paid = await plan();
  assert.deepEqual(Object.keys(paid).sort(), ["paused", "state", "until"]);
  assert.deepEqual([paid.state, paid.paused], ["PAID", false]);
  assert.equal(await stream(), 201);

  subscriptions = [ringPlan("trial", "inactive", { days: -1 })];
  assert.deepEqual([(await plan()).state, (await plan()).paused], ["TRIAL_ENDED", true]);
  assert.equal(await stream(), 402);
  assert.equal(liveCalls.length, 1);

  subscriptions = 500;
  assert.deepEqual(await plan(), { state: "UNKNOWN", until: null, paused: false });
});

test("the owner gets a camera's newest picture, which isn't kept", async () => {
  await withMembers();
  const get = (query = "") => fetch(`${url}/api/devices/${DOORBELL}/picture${query}`, { headers: ownerHeaders() });
  const DAY = 24 * 60 * MINUTE;

  subscriptions = [ringPlan("paid", "active")];
  ring = [{}];
  const res = await get();
  assert.deepEqual([res.status, res.headers.get("content-type"), res.headers.get("cache-control")], [200, "image/jpeg", "no-store"]);
  assert.equal(res.headers.get("x-taken-at"), String(NOON + 400));
  assert.equal(await res.text(), "picture");
  assert.equal(photos.size, 0);
  assert.equal(latestAsked[0].path, `${DOORBELL}/media/image/download`);
  assert.equal(latestAsked[0].components, undefined);
  assert.ok(latestAsked[0].start_timestamp > Date.now() - DAY);

  // One lens, and no further back than when they linked.
  const linkedAt = Date.now() - 5 * MINUTE;
  await saveLink(HOME, { accountId: ACCOUNT_ID, accessToken: "access", refreshToken: "refresh", expiresAt: Date.now() + 60 * MINUTE, linkedAt });
  await get("?component_id=0");
  assert.deepEqual(latestAsked[1].components, [{ component_id: "0" }]);
  assert.equal(latestAsked[1].start_timestamp, linkedAt);

  for (const status of [416, 425]) {
    ring = [{ get: status }];
    assert.equal((await get()).status, 404);
  }
  ring = [{ post: 500 }];
  assert.equal((await get()).status, 502);
  subscriptions = [ringPlan("trial", "inactive", { days: -1 })];
  assert.equal((await ownerPlan()).paused, true);
  assert.equal((await get()).status, 402);
  assert.equal((await fetch(`${url}/api/devices/${DOORBELL}/picture`)).status, 401);
});

test("runs that overlap tell the family once between them", async () => {
  await withMembers();
  await phoneFor("leo");
  await Promise.allSettled([pressWithPlan("a"), planEvent("ended"), ownerPlan()]);
  await planEvent("ended"); // the queue's retry
  assert.deepEqual(titles(), ["leo: DoorCheck is paused"]);
  assert.equal(emails.length, 1);
});

test("an answer from before a change doesn't replace or announce the old plan", async () => {
  await withMembers();
  subscriptions = [ringPlan("trial", "active")];
  let answerNow;
  beforePlan = new Promise((resolve) => (answerNow = resolve));
  const slow = ownerPlan();
  while (!planCalls) await new Promise((resolve) => setTimeout(resolve, 10));
  const oldAnswer = subscriptions;
  subscriptions = [ringPlan("trial", "inactive")];
  beforePlan = null;
  await new Promise((resolve) => setTimeout(resolve, 5));
  await planEvent("cancelled");
  subscriptions = oldAnswer; // what the slow request gets
  answerNow();
  assert.equal((await slow).paused, true);
  assert.equal(savedPlan().records[0].status, "inactive");
  assert.deepEqual(emails.map((e) => e.subject), ["DoorCheck is paused"]);
});

test("linking again forgets the plan, and an answer for the old account isn't saved", async () => {
  await withMembers();
  const linkAgain = () => link(ACCOUNT_ID, "priya@example.com");
  subscriptions = [ringPlan("paid", "active")];
  await planEvent("paid");
  assert.ok(savedPlan());
  assert.equal((await linkAgain()).status, 200);
  assert.equal(savedPlan(), undefined);

  let answerNow;
  beforePlan = new Promise((resolve) => (answerNow = resolve));
  const calls = planCalls;
  const slow = ownerPlan();
  while (planCalls === calls) await new Promise((resolve) => setTimeout(resolve, 10));
  await saveLink(HOME, { accountId: "acct-3", accessToken: "access", refreshToken: "refresh" });
  answerNow();
  assert.equal((await slow).state, "UNKNOWN");
  assert.equal(savedPlan(), undefined);
});

test("the owner opening DoorCheck corrects what the family was told, if Ring's event was lost", async () => {
  await withMembers();
  await planEvent("ended");
  const leo = async (method, body) => (await setUp(method, { token: memberToken("leo"), body })).json();
  assert.equal((await leo("GET")).noPlan, true);
  await leo("POST", { subscription: { endpoint: LEO_PHONE, keys: KEYS } });
  assert.match(pushes.at(-1).body, /^DoorCheck is paused right now/);

  subscriptions = [ringPlan("paid", "active")];
  assert.equal((await ownerPlan()).paused, false);
  await ownerPlan();
  assert.equal((await leo("GET")).noPlan, false);
  assert.equal(pushes.filter((p) => p.title === "DoorCheck is back on").length, 1);
  assert.deepEqual(emails.map((e) => e.subject), ["DoorCheck is paused", "DoorCheck is back on"]);
});

test("Ring's IDs stay out of the logs", async () => {
  await withMembers({ doorbells: [{ id: DOORBELL, name: "Front", locationId: "home-private-1" }] });
  const covers = { devices: [DOORBELL], locations: ["home-private-1"] };
  for (const [i, status] of ["active", "inactive"].entries()) {
    subscriptions = [ringPlan("paid", status, covers)];
    await planEvent(`change-${status}`);
    await pressWithPlan(`press-${status}`, NOON + i * 20 * MINUTE);
    await ownerPlan();
  }
  assert.ok(logs.length);
  assert.doesNotMatch(logs.join("\n"), /private/);
});

test("a doorbell that moved is looked up before its home counts as not covered", async () => {
  await withMembers({ doorbells: [{ id: DOORBELL, name: "Front", locationId: "home-1" }] });
  subscriptions = [ringPlan("paid", "active", { locations: ["home-2"] })];

  devicesError = 500; // can't tell, so the alert goes out
  await pressWithPlan("a");
  assert.equal((await visits()).length, 1);

  devicesError = null;
  ringDevices = { data: [{ id: DOORBELL, relationships: { location: { data: { id: "home-2", type: "location" } } } }] };
  await pressWithPlan("b", NOON + 20 * MINUTE);
  assert.equal((await visits()).length, 2);
  assert.deepEqual((await getHousehold(HOME)).doorbells, [{ id: DOORBELL, name: "Front", locationId: "home-2" }]);
  assert.equal(emails.length, 0);
});

test("a household doesn't wait for another one with the same Ring account", async () => {
  await withMembers();
  await phoneFor("maya");
  await saveLink("user-0", { accountId: ACCOUNT_ID, accessToken: "a", refreshToken: "r" });
  await putHousehold({ ...(await getHousehold(HOME)), id: "user-0", version: undefined });
  items = new Map([...items].sort(([a], [b]) => (a < b ? -1 : 1))); // user-0 comes first
  subscriptions = [ringPlan("paid", "active")];
  let answerNow;
  beforePlan = new Promise((resolve) => (answerNow = resolve));
  const handled = handleQueuedEvent(event("button_press", "press-both", Date.now()), config);
  await new Promise((resolve) => setTimeout(resolve, 3500)); // Ring still hasn't answered for either
  assert.equal((await visits()).length, 1);
  assert.equal((await recentVisits("user-0")).length, 1);
  answerNow();
  await handled;
});

// The Home page and the test ring at the end of setup.

const PRIYA = { id: "owner", name: "Priya", pronoun: "she", order: 1, expectedAlerts: false, email: "priya@example.com" };
const ownHome = (changes) =>
  family({ hasEcho: false, doorbells: [{ id: DOORBELL, name: "Front Door" }], members: [PRIYA, { id: "leo", name: "Leo", pronoun: "he", order: 2 }], ...changes });
async function homeApi(method = "GET", path = "", body) {
  const res = await realFetch(`${url}/api/home${path}`, {
    method,
    headers: { Cookie: `${SESSION_COOKIE}=${signSession(HOME)}`, "Content-Type": "application/json" },
    body: body && JSON.stringify(body),
  });
  return { ...(await res.json()), status: res.status };
}

test("a test ring alerts the family, marked as a test, even while a visitor is expected and alerts are paused", async () => {
  const now = Date.now();
  await ownHome({
    windows: [{ id: "w", label: "Aide", type: "weekly", days: [0, 1, 2, 3, 4, 5, 6], start: "00:00", end: "23:59" }],
    snoozeUntil: now + 60 * MINUTE,
  });
  const { home: waiting } = await homeApi("PUT", "/test-ring", { on: true });
  assert.ok(waiting.testRing.waitingUntil > now);

  await press(now + SECOND, "test-1");
  const visit = await latest();
  assert.equal(visit.isTest, true);
  assert.equal(visit.status, "unexpected");
  assert.equal(emails.length, 1);
  assert.match(emails[0].subject, /^Test: Someone's at Rose's door$/);
  assert.match(emails[0].text, /probably the test Priya started\. If you don't know who it is, call Rose now\./);

  // The next one is a real ring again.
  assert.equal((await getHousehold(HOME)).testRing, null);
  assert.equal((await getHousehold(HOME)).testedAt, now + SECOND);
  await press(now + 60 * SECOND, "real-1");
  assert.equal((await visits()).length, 2);
  assert.equal((await latest()).status, "snoozed");
});

test("someone who rings soon after a test raises their own alert, but a double press doesn't", async () => {
  const now = Date.now();
  await ownHome({ testRing: { from: now, until: now + 10 * MINUTE }, quietHours: null }); // whatever time it is now
  await press(now, "test-1");
  await press(now + 2 * SECOND, "test-1-again");
  assert.equal((await visits()).length, 1);
  assert.equal((await latest()).rings, 2);
  await press(now + 45 * SECOND, "stranger");
  assert.equal((await visits()).length, 2);
  assert.match(emails.at(-1).subject, /^Someone's at/);
});

test("a test never hides in a visit that's already open", async () => {
  const now = Date.now();
  await ownHome();
  await press(now, "real-1");
  await updateHousehold(HOME, (h) => ({ ...h, testRing: { from: now + SECOND, until: now + 10 * MINUTE } }));
  await press(now + 5 * SECOND, "test-1");
  assert.deepEqual((await visits()).map((v) => Boolean(v.isTest)), [true, false]);
});

test("a retried test ring is still one test, and an old or canceled wait doesn't count", async () => {
  const now = Date.now();
  await ownHome({ testRing: { from: now, until: now + 10 * MINUTE } });
  await press(now, "test-1");
  await press(now, "test-1");
  assert.equal((await visits()).length, 1);

  await updateHousehold(HOME, (h) => ({ ...h, testRing: { from: now, until: now + MINUTE } }));
  await press(now + 5 * MINUTE, "later");
  assert.equal(Boolean((await latest()).isTest), false);

  await homeApi("PUT", "/test-ring", { on: true });
  const { home } = await homeApi("PUT", "/test-ring", { on: false });
  assert.equal(home.testRing.waitingUntil, null);
});

test("Home shows today's visits, the steps that are done, and how the test went", async () => {
  await ownHome({ testRing: { from: Date.now(), until: Date.now() + MINUTE } });
  let { home } = await homeApi();
  assert.deepEqual(home.today, []);
  assert.deepEqual(home.steps, { notifications: false, family: true, visitors: false, test: false });
  assert.equal(home.reachable, true);

  const now = Date.now();
  await press(now, "test-1");
  await answer(await latest(), "owner", "OK_TO_OPEN", now + SECOND);
  ({ home } = await homeApi());
  assert.equal(home.today.length, 1);
  assert.equal(home.today[0].outcome, "Priya answered: OK to open");
  assert.equal(home.today[0].isTest, true);
  assert.deepEqual(home.testRing, { waitingUntil: null, arrivedAt: now, result: { state: "sent", by: ["email"] }, ownersTurn: "first" });
  assert.equal(home.steps.test, true);
  assert.ok(!JSON.stringify(home).includes(ACCOUNT_ID));

  await updateHousehold(HOME, (h) => ({ ...h, members: h.members.map((m) => ({ ...m, emailAlerts: false })) }));
  assert.equal((await homeApi()).home.reachable, false);
});

test("testing again soon after a test sends a new alert and ends the wait", async () => {
  const now = Date.now();
  await ownHome({ testRing: { from: now, until: now + 5 * MINUTE } });
  await press(now, "test-1");
  const sent = emails.length;
  await updateHousehold(HOME, (h) => ({ ...h, testRing: { from: now + 60 * SECOND, until: now + 6 * MINUTE } }));
  await press(now + 70 * SECOND, "test-2");
  assert.equal((await visits()).length, 2);
  assert.ok(emails.length > sent);
  assert.equal((await getHousehold(HOME)).testRing, null);
});

test("a ring after a test doesn't slip into a visit from before it", async () => {
  const now = Date.now();
  await ownHome();
  await press(now, "too-early");
  await updateHousehold(HOME, (h) => ({ ...h, testRing: { from: now + 20 * SECOND, until: now + 5 * MINUTE } }));
  await press(now + 60 * SECOND, "test-1");
  await press(now + 120 * SECOND, "stranger");
  assert.deepEqual((await visits()).map((v) => [Boolean(v.isTest), v.rings]), [[false, 1], [true, 1], [false, 1]]);
});

test("a test that couldn't reach the owner isn't done", async () => {
  await ownHome({ members: [{ ...PRIYA, emailAlerts: false }], testRing: { from: Date.now(), until: Date.now() + MINUTE } });
  await press(Date.now(), "test-1");
  const { home } = await homeApi();
  assert.equal(home.testRing.result.state, "unreachable");
  assert.equal(home.steps.test, false);
});

test("a stranger isn't taken for the test when ending the wait failed", async () => {
  const now = Date.now();
  const testRing = { from: now, until: now + 5 * MINUTE };
  await ownHome({ testRing });
  await press(now, "test-1");
  await updateHousehold(HOME, (h) => ({ ...h, testRing, testedAt: null })); // as if it was never saved
  await press(now + 4 * MINUTE, "stranger");
  assert.equal(Boolean((await latest()).isTest), false);
  // Ring sending the test again finishes the job.
  await press(now, "test-1");
  assert.equal((await getHousehold(HOME)).testRing, null);
  assert.equal((await getHousehold(HOME)).testedAt, now);
});

test("Home says what became of the owner's own test alert", () => {
  const now = Date.now();
  const members = [{ id: "owner", name: "Priya", order: 2 }, { id: "leo", name: "Leo", order: 1 }];
  const alert = { to: "owner", key: "FAMILY_ALERT", at: now };
  const state = (visit, at = now) =>
    testResult({ status: "unexpected", firstRingAt: now, lastRingAt: now, timeline: [], decision: null, ...visit }, members, at);
  assert.deepEqual(state({}), { state: "later" });
  assert.deepEqual(state({ timeline: [alert] }), { state: "sending" });
  assert.deepEqual(state({ timeline: [alert] }, now + 6 * MINUTE), { state: "failed" });
  assert.deepEqual(state({ timeline: [{ ...alert, sent: { by: ["push"] } }] }), { state: "sent", by: ["push"] });
  assert.equal(state({ timeline: [{ ...alert, sent: { by: [] } }] }).state, "unreachable");
  assert.deepEqual(state({ decision: { memberId: "leo" } }), { state: "answered", name: "Leo" });

  // Their alert failed first, so Leo's answer doesn't mean it works.
  const tried = { timeline: [{ ...alert, retryAt: now }] };
  assert.equal(state(tried).state, "sending");
  assert.equal(state({ ...tried, decision: { memberId: "leo" } }).state, "failed");

  assert.equal(ownersTurn({ members }), "later");
  assert.equal(ownersTurn({ members, alertEveryone: true }), "everyone");
  assert.equal(ownersTurn({ members: [members[0]] }), "alone");
});

test("Home is only for the signed-in owner of a real household", async () => {
  assert.equal((await realFetch(`${url}/api/home`)).status, 401);
  await family({ test: true });
  assert.equal((await homeApi()).home, null);
  assert.equal((await homeApi("PUT", "/test-ring", { on: true })).status, 404);
  await ownHome();
  assert.equal((await homeApi("PUT", "/test-ring", { on: "yes" })).status, 400);
});

// ── Settings and past visits ──────────────────────────────────────────────

const OTHER_HOME = "user-2";
const settingsApi = async (...args) => {
  const { status, ...body } = await ask(...args);
  return { status, body };
};
const keptFor = (days) => settingsApi("PUT", "/api/settings/photos", { days });
const pastVisits = (query = "") => settingsApi("GET", `/api/past-visits${query}`);
/** A photo of a visit `days` ago. Returns its key. */
function oldPhoto(days, { home = HOME, tag } = {}) {
  const key = `${home}/${Date.now() - days * DAY}/${"a".repeat(32)}.jpg`;
  photos.set(key, { tag });
  return key;
}
const tags = () => Object.fromEntries([...photos].map(([key, { tag }]) => [key, tag]));

test("switching to 7 days deletes older photos now and marks the rest", async () => {
  await ownHome();
  const [recent, , another] = [oldPhoto(6), oldPhoto(8), oldPhoto(1), oldPhoto(29)];
  const others = oldPhoto(20, { home: OTHER_HOME });
  const { status, body } = await keptFor(7);
  assert.deepEqual([status, body.settings.photoDays, body.settings.photosUnfinished], [200, 7, false]);
  assert.deepEqual(tags(), { [recent]: "keep=7days", [another]: "keep=7days", [others]: undefined });
  assert.equal((await getHousehold(HOME)).photoDays, 7);
});

test("switching back to 30 days keeps the photos that are left", async () => {
  await ownHome({ photoDays: 7 });
  const kept = oldPhoto(5, { tag: "keep=7days" });
  const others = oldPhoto(5, { home: OTHER_HOME, tag: "keep=7days" });
  assert.equal((await keptFor(30)).body.settings.photoDays, 30);
  assert.deepEqual(tags(), { [kept]: undefined, [others]: "keep=7days" });
});

test("a change that fails partway says so, and trying again finishes it", async () => {
  await ownHome();
  const [old, recent] = [oldPhoto(9), oldPhoto(2)];
  for (const fail of [() => (failDeleting = old), () => (failTagging = recent)]) {
    fail();
    const { status, body } = await keptFor(7);
    assert.deepEqual([status, body.error], [503, "photos_unfinished"]);
    assert.equal((await settingsApi("GET", "/api/settings")).body.settings.photosUnfinished, true);
    failDeleting = failTagging = null;
  }
  const { status, body } = await keptFor(7);
  assert.deepEqual([status, body.settings.photosUnfinished], [200, false]);
  assert.deepEqual(tags(), { [recent]: "keep=7days" });
});

test("only one photo change runs at a time, and a stuck one doesn't block for long", async () => {
  await ownHome({ photoChange: { id: "other", startedAt: Date.now() } });
  const old = oldPhoto(9);
  assert.deepEqual((await keptFor(7)).body, { error: "photos_changing" });
  assert.ok(photos.has(old));
  await ownHome({ photoChange: { id: "other", startedAt: Date.now() - 61 * SECOND } });
  assert.equal((await keptFor(7)).status, 200);
  assert.ok(!photos.has(old));
});

test("a photo saved during the switch follows the new choice", async () => {
  await press();
  afterStore = () => updateHousehold(HOME, (h) => ({ ...h, photoDays: 7 }));
  await takePhoto(photoRequests[0]);
  assert.equal([...photos.values()][0].tag, "keep=7days");
});

test("settings need the owner's session, a real choice, and a finished setup", async () => {
  await ownHome();
  const old = oldPhoto(9);
  for (const days of [0, 1, 8, "7", null]) assert.equal((await keptFor(days)).status, 400);
  const member = { "X-Member-Token": memberToken("maya") };
  for (const [method, path] of [["GET", "/api/settings"], ["PUT", "/api/settings/photos"], ["GET", "/api/past-visits"]]) {
    assert.equal((await settingsApi(method, path, method === "PUT" ? { days: 7 } : undefined, member)).status, 401);
  }
  await family({ test: true });
  assert.equal((await settingsApi("GET", "/api/settings")).body.settings, null);
  assert.equal((await pastVisits()).body.visits, null);
  assert.equal((await keptFor(7)).status, 404);
  assert.ok(photos.has(old));
});

test("past visits show how each went, newest first, with the photo while it's kept", async () => {
  await ownHome({ photoDays: 7, createdAt: 0 });
  const now = Date.now();
  for (const [i, days] of [40, 10, 2].entries()) {
    await press(now - days * DAY, `press-${i}`);
    if (days !== 40) await takePhoto(photoRequests.at(-1));
  }
  assert.equal((await keptFor(7)).status, 200);
  assert.equal((await keptFor(30)).status, 200); // the one that was deleted doesn't come back
  const { body } = await pastVisits();
  assert.deepEqual(body.visits.map((v) => [v.at, v.photoDeleted]), [[now - 2 * DAY, false], [now - 10 * DAY, true]]);
  assert.equal(body.visits[0].outcome, "Nobody answered");
  assert.match(body.visits[0].photo, new RegExp(`/${HOME}/${now - 2 * DAY}/.*X-Amz-Expires=300`));
  assert.equal(body.visits[1].photo, null);
  assert.ok(!JSON.stringify(body).includes(DOORBELL));
});

test("a photo that couldn't be deleted isn't called deleted", async () => {
  await ownHome({ createdAt: 0 });
  await press(Date.now() - 10 * DAY);
  await takePhoto(photoRequests[0]);
  [failDeleting] = photos.keys();
  assert.equal((await keptFor(7)).status, 503);
  const [visit] = (await pastVisits()).body.visits;
  assert.ok(visit.photo && !visit.photoDeleted);
});

test("the last page of past visits is never empty, and a page left open for hours can still go on", async () => {
  await ownHome({ createdAt: 0 });
  const now = Date.now();
  for (let i = 0; i < 20; i += 1) await press(now - (i + 1) * 60 * MINUTE, `press-${i}`);
  assert.equal((await pastVisits()).body.next, null);
  const tooOld = `${now - 31 * DAY}#${"a".repeat(32)}`;
  const { status, body } = await pastVisits(`?after=${encodeURIComponent(tooOld)}`);
  assert.deepEqual([status, body.visits, body.next], [200, [], null]);
});

test("past visits come a page at a time, and never from another home", async () => {
  await ownHome({ createdAt: 0 });
  const now = Date.now();
  for (let i = 0; i < 45; i += 1) await press(now - (i + 1) * 60 * MINUTE, `press-${i}`);
  const visit = [...items.values()].find((i) => i.SK.startsWith("VISIT#"));
  items.set("another", { ...visit, PK: `HH#${OTHER_HOME}`, householdId: OTHER_HOME });
  const seen = [];
  let next = "";
  let pages = 0;
  do {
    const { body } = await pastVisits(next && `?after=${encodeURIComponent(next)}`);
    seen.push(...body.visits.map((v) => v.at));
    next = body.next;
    pages += 1;
  } while (next && pages < 9);
  assert.deepEqual(seen, Array.from({ length: 45 }, (_, i) => now - (i + 1) * 60 * MINUTE));
  for (const after of ["", "x", `HH#${OTHER_HOME}`, "1#a&after=2#b"]) {
    assert.equal((await pastVisits(`?after=${encodeURIComponent(after)}`)).status, 400, after);
  }
});

test("deleting the account removes the settings, past visits and photos, and nobody else's", async () => {
  const link = { accountId: ACCOUNT_ID, accessToken: "access", refreshToken: "refresh", expiresAt: Date.now() + 60 * MINUTE };
  await saveLink(HOME, { ...link, ringEmail: "priya@example.com" });
  await ownHome();
  await press(Date.now());
  await takePhoto(photoRequests[0]);
  oldPhoto(3);
  const others = oldPhoto(3, { home: OTHER_HOME });
  assert.equal((await settingsApi("DELETE", "/api/account")).status, 200);
  assert.deepEqual([...photos.keys()], [others]);
  assert.deepEqual([...items.keys()].filter((k) => k.includes(HOME)), []);
  assert.equal((await settingsApi("GET", "/api/settings")).body.settings, null);
});

/** Add DoorCheck in the Ring app and finish linking. */
async function link(accountId, email, tokenAt = Date.now()) {
  await putUnclaimedToken(accountId, { accessToken: "new", refreshToken: "new-r", expiresIn: 14400, ringEmail: email, createdAt: tokenAt });
  const time = Date.now();
  const res = await fetch(`${url}/api/link`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ nonce: computeNonce(time, accountId, LINK_KEY), time: String(time) }),
  });
  const cookie = res.headers.get("set-cookie")?.split(";")[0];
  return { ...(await res.json()), status: res.status, cookie };
}
const deletionRecords = () => [...items.values()].filter((i) => i.PK.startsWith("DELETION#"));
const removal = (at, id = "removal-1") => ({
  meta: { version: "1.1", request_id: id, account_id: ACCOUNT_ID },
  data: { type: "app_integration_removed", attributes: { source: ACCOUNT_ID, source_type: "users", timestamp: at } },
});
const signedInAs = async (cookie) => (await ask("GET", "/api/family", undefined, { Cookie: cookie })).members?.[0].name;

test("a customer with a new Ring email keeps their home, and signs in with the new email", async () => {
  await family({ members: [OWNER, { id: "leo", name: "Leo", pronoun: "he", order: 2, email: "leo@example.com" }] });
  await link(ACCOUNT_ID, "priya@example.com");
  const again = await link(ACCOUNT_ID, "Priya.New@example.com");
  assert.deepEqual([again.status, again.email, await signedInAs(again.cookie)], [200, "priya.new@example.com", "Priya"]);
  assert.equal((await getUserByEmail("priya.new@example.com")).id, HOME);
  assert.equal(await getUserByEmail("priya@example.com"), null);
  assert.deepEqual((await getHousehold(HOME)).members.map((m) => m.email), ["priya.new@example.com", "leo@example.com"]);
  assert.equal([...items.values()].filter((i) => i.status).length, 1); // one link, and none waiting
});

test("someone who takes over an old email address never gets the old owner's home", async () => {
  await family({ members: [OWNER] });
  await link(ACCOUNT_ID, "priya@example.com");
  const other = await link("acct-other", "priya@example.com");
  assert.equal(other.status, 200);
  const user = await getUserByEmail("priya@example.com");
  assert.notEqual(user.id, HOME);
  assert.ok(await getClaimedToken(HOME));
  // Alerts about the first home don't go to the address's new holder.
  await press();
  assert.deepEqual(emails, []);
  assert.equal((await getHousehold(HOME)).members[0].email, null);
  assert.equal((await getClaimedToken(HOME)).ringEmail, null);
  // The first owner leaving doesn't delete the new owner's sign-in.
  assert.equal((await ask("DELETE", "/api/account")).status, 200);
  assert.equal((await getUserByEmail("priya@example.com")).id, user.id);
  assert.ok(await getClaimedToken(user.id));
  assert.equal(await getHousehold(HOME), null);
});

test("a link without its details opens the page that says what to do", async () => {
  const res = await fetch(`${url}/ring/link`, { redirect: "manual" });
  assert.deepEqual([res.status, res.headers.get("location")], [302, "/#/link"]);
  assert.equal((await link(ACCOUNT_ID, null)).status !== 200, true);
});

test("deleting an account deletes every user linked to that Ring account, and nobody else", async () => {
  const token = { accessToken: "a", refreshToken: "r", expiresIn: 14400 };
  await saveLink("user-older", { ...token, accountId: ACCOUNT_ID, ringEmail: "old@example.com" });
  await saveLink("user-other", { ...token, accountId: "acct-other", ringEmail: "other@example.com" });
  await putUnclaimedToken(ACCOUNT_ID, { ...token, createdAt: Date.now() });
  assert.equal((await ask("DELETE", "/api/account")).status, 200);
  assert.deepEqual(keptItems(), ["USER#user-other TOKEN"]);
  assert.equal(deletionRecords().length, 1);
});

test("an account deletion that fails halfway can be finished by trying again", async () => {
  await saveLink("user-older", { accountId: ACCOUNT_ID, accessToken: "a", refreshToken: "r", ringEmail: "old@example.com" });
  failDelete = "EMAIL#old@example.com USER";
  assert.equal((await ask("DELETE", "/api/account")).status, 500);
  assert.ok(await getClaimedToken(HOME));
  failDelete = null;
  assert.equal((await ask("DELETE", "/api/account")).status, 200);
  assert.deepEqual(keptItems(), []);
  // The try that failed stays on record as unfinished.
  assert.deepEqual(deletionRecords().map((r) => Boolean(r.finishedAt)).sort(), [false, true]);
});

test("a deletion leaves a record of the request that doesn't say who asked", async () => {
  const before = Date.now();
  const res = await settingsApi("DELETE", "/api/account");
  assert.match(res.body.reference, /^[B-Z2-9]{4}-[B-Z2-9]{4}$/);
  const [record, ...more] = deletionRecords();
  assert.deepEqual(more, []);
  assert.deepEqual(Object.keys(record).sort(), ["PK", "SK", "finishedAt", "requestedAt", "ttl", "via"]);
  assert.deepEqual([record.PK, record.via], [`DELETION#${res.body.reference}`, "app"]);
  assert.ok(Date.parse(record.requestedAt) >= before && record.finishedAt >= record.requestedAt);
  assert.equal(Math.round((record.ttl * 1000 - before) / DAY), 730);
  for (const secret of [HOME, ACCOUNT_ID]) assert.ok(!JSON.stringify(record).includes(secret));
});

test("a record that can't be saved doesn't stop a deletion", async () => {
  const send = DynamoDBDocumentClient.prototype.send;
  const spy = mock.method(DynamoDBDocumentClient.prototype, "send", async function (command) {
    if (command.input.Key?.PK?.startsWith("DELETION#")) throw new Error("throttled");
    return send.call(this, command);
  });
  const { status } = await ask("DELETE", "/api/account");
  spy.mock.restore();
  assert.equal(status, 200);
  assert.deepEqual(keptItems(), []);
});

test("removing DoorCheck in the Ring app deletes everything, and is tried again if it fails", async () => {
  photos.set(`${HOME}/1/a.jpg`, {});
  await press();
  failDelete = `HH#${HOME} META`;
  await assert.rejects(handleQueuedEvent(removal(Date.now()), {}));
  assert.ok(items.has(`USER#${HOME} TOKEN`));
  assert.equal(deletionRecords()[0].finishedAt, undefined);
  failDelete = null;
  await handleQueuedEvent(removal(Date.now()), {});
  assert.deepEqual([keptItems().filter((k) => !k.startsWith("WEBHOOK")), photos.size], [[], 0]);
  // One record for both tries, under Ring's request ID.
  const [record, ...more] = deletionRecords();
  assert.deepEqual([record.PK, record.via, Boolean(record.finishedAt), more], ["DELETION#removal-1", "ring", true, []]);
  assert.ok(!JSON.stringify(deletionRecords()).includes(ACCOUNT_ID));
});

test("an event that comes again after the deletion keeps the record's dates", async () => {
  const event = removal(Date.now() - MINUTE);
  await handleQueuedEvent(event, {});
  const [first] = deletionRecords();
  // As if saving that it was handled had failed.
  for (const key of [...items.keys()]) if (key.startsWith("WEBHOOK")) items.delete(key);
  await new Promise((resolve) => setTimeout(resolve, 5));
  await handleQueuedEvent(event, {});
  assert.deepEqual(deletionRecords(), [first]);
});

test("a late removal doesn't delete a customer who has linked again since", async () => {
  const removedAt = Date.now() - MINUTE;
  await link(ACCOUNT_ID, "priya@example.com");
  await handleQueuedEvent(removal(removedAt), {});
  assert.ok(await getClaimedToken(HOME));
  assert.equal(await family(), true); // and nothing is left blocked
  // Someone who removed it before finishing: the new token stays, an old one goes.
  await handleQueuedEvent(removal(Date.now() + 1, "removal-2"), {});
  assert.equal(await getClaimedToken(HOME), null);
});

test("the owner removes a member: no alerts, no links, and no name left behind", async () => {
  await family({ members: [OWNER, { id: "leo", name: "Leo", pronoun: "he", order: 2, email: "leo@example.com" }] });
  await turnOn("leo", LEO_PHONE);
  await press();
  await answer(await latest(), "leo", "OK_TO_OPEN", NOON + 5 * SECOND);
  const leo = { "X-Member-Token": memberToken("leo") };
  const saved = await ask("DELETE", "/api/family/members/leo");
  assert.deepEqual([saved.status, saved.members.map((m) => m.id)], [200, ["owner"]]);
  assert.equal((await ask("DELETE", "/api/family/members/leo")).status, 200); // a repeat is harmless
  assert.deepEqual(await listPushSubscriptions(HOME, "leo"), []);
  assert.ok(!JSON.stringify([...items.values()]).includes("leo@example.com"));
  assert.ok(!JSON.stringify([...items.values()]).includes("Leo"));
  assert.ok(visitHistory(await latest(), await getHousehold(HOME)).some(({ text }) => text === "Someone answered: OK to open"));
  assert.equal((await ask("PUT", "/api/member/settings", { emailAlerts: true }, leo)).status, 404);
  assert.notEqual((await ask("DELETE", "/api/family/members/owner")).status, 200);
});

test("a member leaves, and the owner is told once", async () => {
  await family({ members: [OWNER, { id: "leo", name: "Leo", pronoun: "he", order: 2 }] });
  await turnOn("leo", LEO_PHONE);
  const leo = { "X-Member-Token": memberToken("leo") };
  assert.equal((await ask("DELETE", "/api/member", undefined, leo)).status, 200);
  await ask("DELETE", "/api/member", undefined, leo);
  assert.deepEqual(emails.map((e) => [e.to, e.subject]), [["priya@example.com", "Leo left your DoorCheck family"]]);
  assert.match(emails[0].text, /You're the only one who is\.$/);
  assert.deepEqual([(await getHousehold(HOME)).members.length, (await listPushSubscriptions(HOME, "leo")).length], [1, 0]);
  assert.notEqual((await ask("DELETE", "/api/member", undefined, { "X-Member-Token": memberToken("owner") })).status, 200);
  assert.equal((await ask("DELETE", "/api/member", undefined, {})).status, 401);
});

test("leaving that fails halfway can be finished, and the owner is still told", async () => {
  await family({ members: [OWNER, { id: "leo", name: "Leo", pronoun: "he", order: 2 }] });
  await turnOn("leo", LEO_PHONE);
  const leo = { "X-Member-Token": memberToken("leo") };
  failDelete = [...items.keys()].find((k) => k.includes("PUSH#leo"));
  assert.equal((await ask("DELETE", "/api/member", undefined, leo)).status, 500);
  assert.equal((await getHousehold(HOME)).members.length, 2);
  failDelete = null;
  assert.equal((await ask("DELETE", "/api/member", undefined, leo)).status, 200);
  assert.equal(emails.length, 1);
  assert.deepEqual(await listPushSubscriptions(HOME, "leo"), []);
});

test("someone removed while an alert to them is being retried gets nothing more", async () => {
  await family({ members: [OWNER, { id: "leo", name: "Leo", pronoun: "he", order: 2 }], alertEveryone: true });
  await turnOn("leo", LEO_PHONE);
  pushError = 503;
  await press();
  await ask("DELETE", "/api/family/members/leo");
  pushError = null;
  await runTimer();
  assert.deepEqual(pushes, []);
  assert.ok((await latest()).closedAt);
});

test("the owner is told once when a doorbell is no longer shared", async () => {
  await family({ members: [OWNER], doorbells: [{ id: DOORBELL, name: "Front Door", locationId: null }] });
  const send = (type, id) => handleQueuedEvent(event(type, id, Date.now()), {});
  await send("device_removed", "gone-1"); // one permission is gone, but Ring still lists it
  assert.equal(emails.length, 0);

  ringDevices = { data: [] };
  devicesError = 500;
  await assert.rejects(send("device_removed", "gone-2")); // tried again later
  devicesError = null;
  emailDown = true;
  await assert.rejects(send("device_removed", "gone-2"));
  emailDown = false;
  for (const id of ["gone-2", "gone-3", "gone-4"]) await send("device_removed", id);
  assert.deepEqual(emails.map((e) => e.subject), ["DoorCheck can't see Rose's doorbell"]);
  assert.match(emails[0].text, /^Nobody is alerted when someone rings "Front Door"\./);
  assert.equal((await getHousehold(HOME)).doorbells.length, 1); // sharing it again is all it takes

  await send("device_added", "back-1");
  await send("device_removed", "gone-5");
  assert.equal(emails.length, 2);
  await handleQueuedEvent({ ...event("device_removed", "other", Date.now()), data: { type: "device_removed", attributes: { source: "a-camera" } } }, {});
  assert.equal(emails.length, 2);
});

test("the owner is told when a doorbell stays offline, and when it's back", async () => {
  await family({ members: [OWNER], doorbells: [{ id: DOORBELL, name: "Front Door", locationId: null }] });
  const send = (type, id, at) => handleQueuedEvent(event(type, id, at), {});
  const online = (is) => {
    const device = ringDevice(DOORBELL, "Front Door");
    device.included.find((i) => i.type === "device-status").attributes.online = is;
    shareDevices(device);
  };
  const check = async () => {
    const state = [...timers.values()].at(-1);
    assert.doesNotMatch(JSON.stringify(state), new RegExp(`${HOME}|${DOORBELL}`)); // Step Functions keeps its history
    assert.equal((await requestCheck(state)).done, true);
    await handleQueuedEvent(queued.at(-1), {});
  };
  const subjects = () => emails.map((e) => e.subject);
  const offlineSince = async () => (await homeApi()).home.doorbells[0].offlineSince;
  const at = Date.now();

  // A router restart is over before the check. Nobody hears about it.
  await send("device_offline", "off-1", at);
  await send("device_offline", "off-1b", at + SECOND);
  assert.equal(timers.size, 1);
  assert.equal(Date.parse([...timers.values()][0].nextAt), at + 30 * MINUTE);
  await send("device_online", "on-0", at - MINUTE); // from before it went offline, delivered late
  assert.ok(keptItems().some((k) => k.includes("OFFLINE#")));
  assert.equal(await offlineSince(), at);
  await send("device_online", "on-1", at + MINUTE);
  await check();
  assert.ok(!keptItems().some((k) => /OFFLINE#|TIMER#/.test(k)));
  assert.equal(await offlineSince(), null);

  // The news that it's back never came, but Ring says it's online.
  await send("device_offline", "off-2", at);
  online(true);
  await check();
  assert.deepEqual(subjects(), []);

  await send("device_offline", "off-3", at);
  online(false);
  devicesError = 500;
  await assert.rejects(check()); // tried again later
  devicesError = null;
  emailDown = true;
  await assert.rejects(check());
  emailDown = false;
  await check();
  await check(); // delivered twice
  await send("device_offline", "off-4", at + MINUTE);
  assert.deepEqual(subjects(), ["Rose's doorbell is offline"]);
  assert.match(emails[0].text, /^Nobody is alerted when someone rings "Front Door" until it's back online\. Ring says it went offline at \d/);

  // Motion proves it's back, even if Ring doesn't say so.
  await send("motion_detected", "m-1", at + 2 * MINUTE);
  assert.deepEqual(subjects(), ["Rose's doorbell is offline", "Rose's doorbell is back online"]);

  // A long one is kept for the weekly summary, once, and the short ones aren't.
  const kept = () => [...items.values()].filter((i) => i.SK.startsWith("OUTAGE#"));
  assert.deepEqual(kept(), []);
  await send("device_offline", "off-4b", at - 2 * 60 * MINUTE);
  await send("device_online", "on-4b", at);
  await send("device_online", "on-4c", at + SECOND);
  const [{ PK, SK, ttl, ...outage }, ...others] = kept();
  assert.deepEqual(others, []);
  assert.deepEqual(outage, { deviceId: DOORBELL, since: at - 2 * 60 * MINUTE, until: at });
  assert.ok(ttl * 1000 > at + 36 * 24 * 60 * MINUTE); // outlasts a five-week summary
  assert.ok(!keptItems().some((k) => /OFFLINE#|TIMER#/.test(k)));

  await send("device_offline", "off-5", at + 3 * MINUTE);
  await deleteAccountData({ userId: HOME, email: "pat@example.com" });
  assert.deepEqual(keptItems().filter((k) => !k.startsWith("WEBHOOK#")), []);
  await check();
  assert.equal(emails.length, 2);
});

test("a home's steps are counted on the way, and only totals outlive it", async () => {
  const totals = () => {
    const [counted] = [...items.values()].filter((i) => i.PK.startsWith("FUNNEL#"));
    const { PK, SK, ...counts } = counted ?? {};
    return counts;
  };
  await press();
  assert.deepEqual(totals(), { linked: 1, visit: 1 });
  await answer(await latest(), "maya", "OK_TO_OPEN");
  await press(NOON + 60 * MINUTE, "press-2");
  assert.deepEqual(totals(), { linked: 1, visit: 1, answered: 1 });
  await deleteAccountData({ userId: HOME, email: "pat@example.com" });
  assert.deepEqual(totals(), { linked: 1, visit: 1, answered: 1, removed: 1, removedAfter_answered: 1 });
  assert.deepEqual(keptItems(), []);
});

test("a doorbell added later is suggested on Home until setup is saved", async () => {
  shareDevices(ringDevice(DOORBELL, "Front Door"));
  await family(null);
  await household("PUT", SETUP);
  shareDevices(
    ringDevice(DOORBELL, "Front Door"),
    ringDevice("side", "Side Door"),
    ringDevice("camera", "Yard", { button: false }),
    ringDevice("locked", "Back Door", { encrypted: true }),
    ringDevice("cabin", "Cabin", { home: "home-2" })
  );
  const add = (id, requestId) => {
    const added = event("device_added", requestId, Date.now());
    return handleQueuedEvent({ ...added, data: { ...added.data, attributes: { source: id } } }, {});
  };
  const suggested = async () => (await ask("GET", "/api/home")).home.newDoorbells;

  devicesError = 500;
  await assert.rejects(add("side", "side-1")); // tried again later
  devicesError = null;
  for (const id of [DOORBELL, "side", "camera", "locked", "cabin", "unknown"]) {
    await add(id, `${id}-1`);
    await add(id, `${id}-2`); // Ring sends one for each permission
  }
  assert.deepEqual(await suggested(), [{ id: "side", name: "Side Door" }]);

  // They may not want it. Saving setup without it is an answer too.
  await household("PUT", SETUP);
  assert.deepEqual(await suggested(), []);
  await household("PUT", { ...SETUP, doorbells: [DOORBELL, "side"] });
  await add("side", "side-3");
  assert.deepEqual(await suggested(), []);
});

test("a failed answer message is tried again within seconds, not at the visit's next step", async () => {
  await turnOn("leo", LEO_PHONE);
  await press();
  await runTimer(NOON + 60 * SECOND); // Leo is alerted
  pushes = [];
  const started = timers.size;
  pushError = 503;
  const at = NOON + 70 * SECOND;
  await answer(await latest(), "maya", "OK_TO_OPEN", at);
  assert.equal(timers.size, started + 1);
  const [name, retry] = [...timers.entries()].at(-1);
  assert.match(name, /-answer$/);
  assert.equal(Date.parse(retry.nextAt), at + 15 * SECOND);

  let state = await tick(retry, at + 15 * SECOND); // still down
  assert.deepEqual([state.done, state.retry, Date.parse(state.nextAt)], [false, true, at + 30 * SECOND]);
  pushError = null;
  state = await tick(state, at + 30 * SECOND);
  assert.equal(state.done, true);
  assert.deepEqual(pushes.map((p) => p.body), ["Maya answered the 12:00 PM ring: OK to open."]);
  assert.equal((await latest()).closedAt, null); // the visit's own timer still closes it
});

test("an answer that reached everyone starts no retry, and a retry gives up when the message is too old", async () => {
  await turnOn("leo", LEO_PHONE);
  await press();
  const started = timers.size;
  await answer(await latest(), "maya", "OK_TO_OPEN", NOON + 10 * SECOND);
  assert.equal(timers.size, started);

  await press(NOON + 30 * MINUTE, "press-2");
  pushError = 503;
  await answer(await latest(), "maya", "DONT_OPEN", NOON + 30 * MINUTE + 10 * SECOND);
  let state = [...timers.values()].at(-1);
  let ticks = 0;
  while (!state.done && ticks < 100) {
    state = await tick(state, Date.parse(state.nextAt));
    ticks += 1;
  }
  assert.equal(state.done, true);
  assert.ok(ticks <= 21, `${ticks} tries`);
});

test("alert and answer times are logged, but not for test rings, and with nothing personal", async () => {
  const lines = [];
  const spy = mock.method(console, "log", (line) => lines.push(line));
  const logged = (msg) => lines.map((l) => JSON.parse(l)).filter((l) => l.msg === msg);
  try {
    await turnOn("maya", MAYA_PHONE);
    await turnOn("leo", LEO_PHONE);
    const now = Date.now();
    await family({ quietHours: null });
    await handlePress(HOME, event("button_press", "timed-1", now), now, {}, now - 3 * SECOND);
    await runTimer(now + 61 * SECOND); // Leo's turn
    const alerts = logged("message sent").filter((l) => l.key === "FAMILY_ALERT");
    assert.equal(alerts.length, 2);
    assert.ok(alerts[0].webhook_to_family_alert_ms >= 3 * SECOND && alerts[0].webhook_to_family_alert_ms < 8 * SECOND);
    assert.equal(alerts[1].webhook_to_family_alert_ms, undefined); // it waits on purpose
    await runTimer(now + 125 * SECOND);
    assert.equal(logged("nobody answered").length, 1);
    await answer(await latest(), "maya", "OK_TO_OPEN", now + 130 * SECOND);
    assert.deepEqual(logged("visit answered").map((l) => l.answer_time_ms), [130 * SECOND]);
    assert.equal(logged("visit started").length, 1);

    await family({ quietHours: null, testRing: { from: now + 20 * MINUTE, until: now + 40 * MINUTE } });
    await press(now + 21 * MINUTE, "timed-test");
    assert.equal((await latest()).isTest, true);
    await answer(await latest(), "maya", "OK_TO_OPEN", now + 21 * MINUTE + SECOND);
    assert.deepEqual([logged("visit started").length, logged("visit answered").length], [1, 1]);
    assert.doesNotMatch(lines.join("\n"), /Maya|Leo|Rose|maya|leo/);
  } finally {
    spy.mock.restore();
  }
});

test("only an owner who gets alerts alone is asked to invite someone", async () => {
  const suggested = async (memberId) =>
    (await (await call("/api/visit", { token: token(await latest(), memberId) })).json()).suggestInvite;
  await family({ members: [PRIYA] });
  await press(Date.now());
  assert.equal(await suggested("owner"), true);
  await ask("POST", "/api/family/invites", { name: "Leo" });
  assert.equal(await suggested("owner"), false);
  await family({ members: [PRIYA, { id: "leo", name: "Leo", pronoun: "he", order: 2 }] });
  assert.deepEqual([await suggested("owner"), await suggested("leo")], [false, false]);
});

test("sharing stays off until DoorCheck has a page in the Ring Appstore", async () => {
  await ownHome();
  const shareUrl = async () => (await settingsApi("GET", "/api/settings")).body.settings.shareUrl;
  assert.equal(await shareUrl(), null);
  process.env.RING_LISTING_URL = "https://ring.example/doorcheck";
  try {
    assert.equal(await shareUrl(), "https://ring.example/doorcheck");
  } finally {
    delete process.env.RING_LISTING_URL;
  }
});
