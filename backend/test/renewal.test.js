import { test, before, after, beforeEach, mock } from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import { SESClient } from "@aws-sdk/client-ses";
import { DynamoDBDocumentClient } from "@aws-sdk/lib-dynamodb";
import { getClaimedToken } from "../src/db.js";
import { saveLink } from "./links.js";
import { renewLinks } from "../src/renewal.js";

const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;
const START = Date.parse("2027-01-12T09:20:00Z");
const config = { clientId: "client", clientSecret: "secret" };

// Stands in for DynamoDB: conditional writes, and one item per page of a query.
let items;
const refused = () => Object.assign(new Error("refused"), { name: "ConditionalCheckFailedException" });
async function fakeDynamo(command) {
  const { input } = command;
  const { PK, SK } = input.Key ?? input.Item ?? {};
  const key = `${PK}/${SK}`;
  const values = input.ExpressionAttributeValues ?? {};
  switch (command.constructor.name) {
    case "PutCommand":
      if (input.ConditionExpression === "refreshToken = :old" && items.get(key)?.refreshToken !== values[":old"]) throw refused();
      if (input.ConditionExpression?.includes("expiresAt") && items.get(key)?.expiresAt >= values[":now"]) throw refused();
      items.set(key, input.Item);
      return {};
    case "TransactWriteCommand": {
      const { Item } = input.TransactItems.find((t) => t.Put).Put;
      items.set(`${Item.PK}/${Item.SK}`, Item);
      return {};
    }
    case "GetCommand":
      if (SK === "TOKEN") assert.equal(input.ConsistentRead, true, "token reads must be consistent");
      return { Item: items.get(key) };
    case "DeleteCommand":
      if (input.ConditionExpression && items.get(key)?.owner !== values[":o"]) throw refused();
      items.delete(key);
      return {};
    case "QueryCommand": {
      if (!input.IndexName) return { Items: [] }; // nobody has turned notifications on
      const found = [...items.values()].filter((i) => i.status === values[":s"]);
      const at = input.ExclusiveStartKey?.at ?? 0;
      const LastEvaluatedKey = at + 1 < found.length ? { at: at + 1 } : undefined;
      return {
        Items: found.slice(at, at + 1).map(({ userId, createdAt }) => ({ userId, createdAt })),
        LastEvaluatedKey,
      };
    }
    default:
      throw new Error(`unexpected ${command.constructor.name}`);
  }
}

// Stands in for Ring: each refresh replaces the refresh token, and one that
// isn't used for 30 days lapses.
let ring; // refresh token -> when it was issued
let calls;
let timeLimit;
let answer; // set to override Ring's next answers
async function fakeRing(url, { body, signal }) {
  assert.equal(url, "https://oauth.ring.com/oauth/token");
  assert.ok(signal, "a refresh must have a time limit");
  const used = body.get("refresh_token");
  calls.push(used);
  const lock = items.get(`REFRESHLOCK#${used.split(":")[0]}/LOCK`);
  assert.ok(lock.expiresAt - Date.now() > timeLimit, "the lock must outlast the call");
  const special = answer?.(used);
  if (special) return special;
  const issued = ring.get(used);
  if (issued === undefined || Date.now() - issued > 30 * DAY) return Response.json({ error: "invalid_grant" }, { status: 401 });
  ring.delete(used);
  const [customer, n] = used.split(":");
  const next = `${customer}:${Number(n) + 1}`;
  ring.set(next, Date.now());
  return Response.json({ access_token: `access-${next}`, refresh_token: next, expires_in: 14400 });
}

async function link(customer, renewedAt = Date.now() - DAY) {
  ring.set(`${customer}:1`, renewedAt);
  await saveLink(customer, {
    accountId: `acct-${customer}`, accessToken: "access", refreshToken: `${customer}:1`, expiresIn: 14400, createdAt: renewedAt,
  });
}
const stored = async (customer) => (await getClaimedToken(customer)).refreshToken;

let lines;
let emails;
let emailDown;
before(() => {
  for (const name of ["RING_CLIENT_SECRET", "RING_HMAC_SIGNING_KEY", "VAPID_PRIVATE_KEY"]) process.env[name] ??= "test";
  process.env.TOKEN_ENCRYPTION_KEY = crypto.randomBytes(32).toString("base64");
  mock.method(DynamoDBDocumentClient.prototype, "send", fakeDynamo);
  mock.method(globalThis, "fetch", fakeRing);
  mock.method(SESClient.prototype, "send", async ({ input }) => {
    if (emailDown) throw new Error("throttled");
    emails.push([input.Destination.ToAddresses[0], input.Message.Subject.Data]);
  });
  mock.method(AbortSignal, "timeout", (ms) => {
    timeLimit = ms;
    return new AbortController().signal;
  });
  for (const level of ["log", "info", "warn", "error"]) {
    mock.method(console, level, (...args) => lines.push(args.map(String).join(" ")));
  }
  mock.timers.enable({ apis: ["Date"], now: START });
});
after(() => {
  mock.timers.reset();
  mock.restoreAll();
});
beforeEach(() => {
  mock.timers.setTime(START);
  items = new Map();
  ring = new Map();
  calls = [];
  lines = [];
  emails = [];
  emailDown = false;
  answer = null;
});

test("a household with no activity for 31 days still works, and one that isn't renewed doesn't", async () => {
  await link("quiet", START);
  for (let day = 1; day <= 31; day += 1) {
    mock.timers.setTime(START + day * DAY);
    await renewLinks(config);
  }
  assert.equal(await stored("quiet"), "quiet:32");
  assert.ok(ring.has("quiet:32"));

  await link("forgotten", START);
  mock.timers.setTime(START + 32 * DAY);
  assert.deepEqual(await renewLinks(config), { links: 2, renewed: 1, current: 0, rejected: 1, failed: 0, notReached: 0 });
});

test("every link is renewed, across pages, and a recent one is left alone", async () => {
  for (const c of ["a", "b", "c", "d", "e", "f"]) await link(c);
  await link("recent", START - HOUR);
  const { renewed, current } = await renewLinks(config);
  assert.deepEqual([renewed, current], [6, 1]);
  assert.deepEqual([...calls].sort(), ["a:1", "b:1", "c:1", "d:1", "e:1", "f:1"]);
  assert.equal(await stored("f"), "f:2");
  assert.equal([...items.keys()].filter((k) => k.startsWith("REFRESHLOCK")).length, 0);
});

test("one failure doesn't stop the rest, and running again finishes the job", async () => {
  for (const c of ["a", "b", "c"]) await link(c);
  answer = (used) => used.startsWith("b") && new Response("busy", { status: 503 });
  await assert.rejects(renewLinks(config), /weren't renewed/);
  assert.deepEqual([await stored("a"), await stored("b"), await stored("c")], ["a:2", "b:1", "c:2"]);

  answer = null;
  calls = [];
  await renewLinks(config);
  assert.deepEqual(calls, ["b:1"]);
});

test("a link Ring rejected is reported but not deleted, and doesn't cause another run", async () => {
  await link("gone", START - 40 * DAY);
  await link("fine");
  const result = await renewLinks(config);
  assert.deepEqual([result.renewed, result.rejected], [1, 1]);
  assert.equal(await stored("gone"), "gone:1");
  assert.match(lines.join("\n"), /"daysSinceRenewed":40/);
});

const home = (id) =>
  items.set(`HH#${id}/META`, {
    PK: `HH#${id}`, SK: "META", id, version: "v1",
    parent: { name: "Rosa", nickname: "Mom" }, members: [{ id: "owner", name: "Priya", email: `${id}@example.com` }],
  });
const LOST = "DoorCheck isn't connected to Ring anymore";

test("the owner of a lost link is told once, and again if a new link is lost", async () => {
  await link("gone", START - 40 * DAY);
  home("gone");
  await link("fine");
  home("fine");
  emailDown = true;
  await renewLinks(config);
  assert.deepEqual(emails, []);
  emailDown = false;
  for (const day of [1, 2]) {
    mock.timers.setTime(START + day * DAY);
    await renewLinks(config);
  }
  assert.deepEqual(emails, [["gone@example.com", LOST]]);

  await link("gone", START + 2 * DAY);
  mock.timers.setTime(START + 3 * DAY);
  await renewLinks(config);
  ring.delete("gone:2"); // revoked
  mock.timers.setTime(START + 4 * DAY);
  await renewLinks(config);
  assert.deepEqual(emails, [["gone@example.com", LOST], ["gone@example.com", LOST]]);
  assert.doesNotMatch(lines.join("\n"), /example\.com|Rosa|Priya/);
});

test("nobody is told if our own secret may be wrong, or they left or linked again meanwhile", async () => {
  await link("a", START - 40 * DAY);
  home("a");
  await assert.rejects(renewLinks(config), /rejected every link/);
  await link("b", START - 2 * DAY);
  answer = (used) => {
    if (used.startsWith("a")) items.get("USER#a/TOKEN").createdAt = START; // linked again
    return null;
  };
  await renewLinks(config);
  await link("leaving", START - 40 * DAY);
  home("leaving");
  await link("c");
  answer = (used) => {
    if (used.startsWith("leaving")) items.delete("USER#leaving/TOKEN");
    return null;
  };
  await renewLinks(config);
  assert.deepEqual(emails, []);
});

test("it stops when Ring says to slow down", async () => {
  for (const c of ["a", "b", "c", "d", "e", "f", "g", "h"]) await link(c);
  answer = () => new Response("", { status: 429 });
  await assert.rejects(renewLinks(config));
  assert.equal(calls.length, 4);
});

test("when time runs short, the links closest to lapsing go first", async () => {
  await link("newer", START - 2 * DAY);
  await link("oldest", START - 29 * DAY);
  let checks = 0;
  await assert.rejects(renewLinks(config, { timeLeft: () => (checks++ === 0 ? 90_000 : 0) })); // time for one
  assert.deepEqual(calls, ["oldest:1"]);
});

test("a customer who leaves during the run isn't saved again", async () => {
  await link("leaving");
  await link("staying");
  answer = (used) => {
    if (used.startsWith("leaving")) items.delete("USER#leaving/TOKEN");
    return null;
  };
  const result = await renewLinks(config);
  assert.equal(result.rejected, 1);
  assert.equal(items.has("USER#leaving/TOKEN"), false);
});

test("logs don't name customers, accounts, or tokens", async () => {
  await link("customer-1", START - 40 * DAY);
  await link("customer-2");
  answer = (used) => used.startsWith("customer-2") && new Response("no", { status: 500 });
  await assert.rejects(renewLinks(config));
  assert.ok(lines.length >= 3);
  assert.doesNotMatch(lines.join("\n"), /customer-\d|acct-/);
});

test("the run fails if Ring rejects links and renews none, because our secret may be wrong", async () => {
  await link("a");
  await link("b");
  await link("recent", START - HOUR);
  answer = () => Response.json({ error: "invalid_grant" }, { status: 401 });
  await assert.rejects(renewLinks(config), /rejected every link/);
});

test("an answer that isn't about the customer's token never counts as a rejected link", async () => {
  await link("a");
  await link("b");
  for (const reply of [
    () => Response.json({ error: "invalid_client" }, { status: 401 }),
    () => new Response("<html>blocked</html>", { status: 400 }),
  ]) {
    answer = (used) => (used.startsWith("a") ? reply() : null);
    await assert.rejects(renewLinks(config), /weren't renewed/);
  }
  assert.equal(await stored("a"), "a:1");
});

test("a refresh that times out keeps the stored token and frees the lock", async () => {
  await link("slow");
  answer = () => {
    throw new DOMException("timed out", "TimeoutError");
  };
  await assert.rejects(renewLinks(config), /weren't renewed/);
  assert.equal(await stored("slow"), "slow:1");
  assert.equal([...items.keys()].some((k) => k.startsWith("REFRESHLOCK")), false);
});

test("the Lambda stops before its own time runs out", async () => {
  await link("a");
  const { handler } = await import("../renewal.js");
  await assert.rejects(handler({}, { getRemainingTimeInMillis: () => 70_000 }), /weren't renewed/);
  assert.equal(calls.length, 0);
  await handler({}, { getRemainingTimeInMillis: () => 600_000 });
  assert.deepEqual(calls, ["a:1"]);
});
