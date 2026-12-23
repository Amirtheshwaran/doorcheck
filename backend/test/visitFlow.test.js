import { test, before, after, beforeEach, mock } from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import { SFNClient } from "@aws-sdk/client-sfn";
import { SQSClient } from "@aws-sdk/client-sqs";
import { DynamoDBDocumentClient } from "@aws-sdk/lib-dynamodb";
import { createApp } from "../src/app.js";
import { signSession } from "../src/crypto.js";
import { deleteAccountData, putClaimedToken } from "../src/db.js";
import { createVisitToken, visitLinkKey } from "../src/doorcheck/visitLinks.js";
import { handleQueuedEvent } from "../src/eventWorker.js";
import { SESSION_COOKIE } from "../src/session.js";
import { answerVisit, handleMotion, handlePress, tick } from "../src/visitFlow.js";
import { getHousehold, putHousehold, recentVisits } from "../src/visitStore.js";

const SECOND = 1000;
const MINUTE = 60 * SECOND;
const HOME = "user-1";
const DOORBELL = "device-private-77";
const ACCOUNT_ID = "acct-private-42";
const NOON = Date.parse("2027-01-12T17:00:00Z"); // a Tuesday, 12:00 in New York

// Stand in for DynamoDB (including the conditions visits rely on), Step
// Functions, and SQS.
let items;
let timers;
let queued;
let failTimer;
let beforePut;
let loseReply; // the next write is saved, but its retry sees a conflict
let logs;
let server;
let url;

const keyOf = ({ PK, SK }) => `${PK} ${SK}`;
const copy = (value) => (value === undefined ? undefined : structuredClone(value));

function holds({ Key, Item, ConditionExpression: condition, ExpressionAttributeValues: values }) {
  const stored = items.get(keyOf(Key ?? Item));
  if (!condition) return true;
  if (condition === "attribute_exists(PK)") return Boolean(stored);
  if (condition === "attribute_not_exists(PK)") return !stored;
  if (condition.endsWith("blockedUntil < :now")) return !stored || stored.blockedUntil < values[":now"];
  if (condition === "version = :read") return stored?.version === values[":read"];
  throw new Error(`Unexpected condition ${condition}`);
}

async function fakeDynamo(command) {
  const { input } = command;
  switch (command.constructor.name) {
    case "GetCommand":
      return { Item: copy(items.get(keyOf(input.Key))) };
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
      items.delete(keyOf(input.Key));
      return {};
    case "QueryCommand": {
      const { ":pk": pk, ":sk": sk = "", ":a": account } = input.ExpressionAttributeValues;
      if (account) {
        return { Items: [...items.values()].filter((i) => i.status === "CLAIMED" && i.accountId === account) };
      }
      const found = [...items.values()]
        .filter((i) => i.PK === pk && i.SK.startsWith(sk))
        .sort((a, b) => (a.SK < b.SK ? -1 : 1));
      if (input.ScanIndexForward === false) found.reverse();
      return { Items: copy(found.slice(0, input.Limit)) };
    }
    case "TransactWriteCommand": {
      const parts = input.TransactItems.map((t) => t.ConditionCheck ?? t.Put ?? t.Delete);
      const reasons = parts.map((p) => ({ Code: holds(p) ? "None" : "ConditionalCheckFailed" }));
      if (reasons.some((r) => r.Code !== "None")) {
        throw Object.assign(new Error("cancelled"), { CancellationReasons: reasons });
      }
      for (const { Put, Delete } of input.TransactItems) {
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
    DOORCHECK_STAGE: "staging",
  });
  mock.method(DynamoDBDocumentClient.prototype, "send", fakeDynamo);
  mock.method(SFNClient.prototype, "send", fakeSfn);
  mock.method(SQSClient.prototype, "send", async ({ input }) => {
    queued.push(JSON.parse(input.MessageBody));
    return {};
  });
  for (const method of ["log", "warn", "error"]) {
    mock.method(console, method, (line) => logs.push(String(line)));
  }
  server = createApp().listen(0);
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
  logs = [];
  failTimer = false;
  beforePut = null;
  loseReply = false;
  await putClaimedToken(HOME, {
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

test("deleting an account removes the household and visits and stops the timer", async () => {
  await press();
  await press(NOON + 5 * MINUTE, "press-2");
  const visit = await latest();
  const started = [...timers.values()];
  assert.ok(started.every((input) => !JSON.stringify(input).includes(HOME)));
  await deleteAccountData({ userId: HOME, email: "pat@example.com", accountId: ACCOUNT_ID });
  assert.deepEqual([...items.keys()], []);
  assert.equal((await tick(started[1], NOON + 6 * MINUTE)).done, true);
  assert.equal(await answer(visit, "maya", "OK_TO_OPEN", NOON + 6 * MINUTE), null);
  await press(NOON + 7 * MINUTE, "press-3");
  assert.equal(await family(), false);
  assert.deepEqual([...items.keys()], []);
});

test("a household can't be saved while its account is being deleted", async () => {
  const send = DynamoDBDocumentClient.prototype.send;
  let saved;
  const spy = mock.method(DynamoDBDocumentClient.prototype, "send", async function (command) {
    const deletesLink = command.input.TransactItems?.some((t) => t.Delete?.Key.SK === "TOKEN");
    if (deletesLink) saved = await family(); // the last moment before the link goes
    return send.call(this, command);
  });
  await deleteAccountData({ userId: HOME, email: "pat@example.com", accountId: ACCOUNT_ID });
  spy.mock.restore();
  assert.equal(saved, false);
  assert.deepEqual([...items.keys()], []);
});

test("logs never contain Ring IDs, visit IDs, or names", async () => {
  await handleQueuedEvent(event("button_press", "press-1", Date.now()), {});
  await answer(await latest(), "maya", "OK_TO_OPEN", Date.now());
  assert.ok(logs.length >= 3);
  for (const line of logs) {
    for (const secret of [DOORBELL, ACCOUNT_ID, HOME, "Maya", "maya", "Rose"]) assert.ok(!line.includes(secret), line);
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

test("the pretend Echo page: made-up family, a press, and the exact words", async () => {
  const cookie = `${SESSION_COOKIE}=${signSession(HOME)}`;
  items.delete(`HH#${HOME} META`);
  assert.equal((await call("/api/test/echo")).status, 401);
  assert.equal((await call("/api/test/household", { cookie, body: { scenario: "nope" } })).status, 400);
  assert.equal((await call("/api/test/household", { cookie, body: { scenario: "unexpected" } })).status, 200);
  assert.equal((await call("/api/test/press", { cookie, body: {} })).status, 200);
  await handleQueuedEvent(queued[0], {});

  const { messages } = await (await call("/api/test/echo", { cookie })).json();
  assert.deepEqual(messages.map((m) => m.to), ["parent", "Maya"]);
  assert.match(messages[0].text, /^Someone's at the door, and I wasn't told anyone was coming\./);
  const link = messages[1].text.match(/\/#\/visit\?t=(\S+)/)[1];
  assert.equal((await call("/api/visit", { token: link })).status, 200);
});

test("the pretend Echo can't replace a real household and only exists on staging", async () => {
  const cookie = `${SESSION_COOKIE}=${signSession(HOME)}`;
  assert.equal((await call("/api/test/household", { cookie, body: { scenario: "paused" } })).status, 409);
  assert.equal((await getHousehold(HOME)).test, undefined);

  process.env.DOORCHECK_STAGE = "prod";
  const prod = createApp().listen(0);
  process.env.DOORCHECK_STAGE = "staging";
  await new Promise((resolve) => prod.once("listening", resolve));
  const res = await fetch(`http://127.0.0.1:${prod.address().port}/api/test/echo`, { headers: { Cookie: cookie } });
  prod.close();
  assert.equal(res.status, 404);
});
