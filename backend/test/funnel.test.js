import { test, before, after, beforeEach, mock } from "node:test";
import assert from "node:assert/strict";
import { DynamoDBDocumentClient } from "@aws-sdk/lib-dynamodb";
import { countPlan, countRemoval, countStep, weekOf } from "../src/funnel.js";

const NOW = Date.parse("2027-03-04T15:00:00Z"); // a Thursday
const WEEK = "2027-03-01";

let items;
let logs;
let beforeWrite; // runs once, just before the next write
let broken;
const keyOf = ({ PK, SK }) => `${PK} ${SK}`;

function holds({ Key, ConditionExpression: condition = "", ExpressionAttributeNames: names, ExpressionAttributeValues: values }) {
  const stored = items.get(keyOf(Key));
  if (condition.endsWith("blockedUntil < :now")) return !stored || stored.blockedUntil < values[":now"];
  return condition.split(" AND ").every((part) => {
    if (part === "attribute_exists(PK)") return Boolean(stored);
    const [, name] = part.match(/^attribute_not_exists\((#\w+)\)$/) ?? [];
    return !name || !(names[name] in (stored ?? {}));
  });
}

function update({ Key, UpdateExpression, ExpressionAttributeNames: names, ExpressionAttributeValues: values }) {
  const item = { ...Key, ...items.get(keyOf(Key)) };
  for (const [, name, value] of UpdateExpression.matchAll(/(#\w+) (?:= )?(:\w+)/g)) {
    const field = names[name];
    item[field] = UpdateExpression.startsWith("ADD") ? (item[field] ?? 0) + values[value] : values[value];
  }
  items.set(keyOf(Key), item);
}

async function fakeDynamo({ constructor: { name }, input }) {
  if (broken) throw new Error("unavailable");
  if (name === "GetCommand") return { Item: structuredClone(items.get(keyOf(input.Key))) };
  assert.equal(name, "TransactWriteCommand");
  const interrupt = beforeWrite;
  beforeWrite = null;
  await interrupt?.();
  if (!input.TransactItems.every((t) => holds(t.ConditionCheck ?? t.Update ?? t.Delete))) {
    throw Object.assign(new Error("cancelled"), { name: "TransactionCanceledException" });
  }
  for (const { Update, Delete } of input.TransactItems) {
    if (Update) update(Update);
    if (Delete) items.delete(keyOf(Delete.Key));
  }
  return {};
}

before(() => {
  mock.method(DynamoDBDocumentClient.prototype, "send", fakeDynamo);
  mock.method(console, "warn", (line) => logs.push(line));
});
after(() => mock.restoreAll());
beforeEach(() => {
  items = new Map();
  logs = [];
  beforeWrite = null;
  broken = false;
});

const link = (id, changes) =>
  items.set(`USER#${id} TOKEN`, { PK: `USER#${id}`, SK: "TOKEN", linkedAt: NOW, ringEmail: `${id}@example.com`, ...changes });
const totals = (week = WEEK) => {
  const { PK, SK, ...counts } = items.get(`FUNNEL#${week} COUNT`) ?? {};
  return counts;
};

test("weeks start on Monday", () => {
  assert.equal(weekOf(NOW), WEEK);
  assert.equal(weekOf(Date.parse("2027-03-01T00:00:00Z")), WEEK);
  assert.equal(weekOf(Date.parse("2027-03-07T23:59:59Z")), WEEK);
  assert.equal(weekOf(Date.parse("2027-01-02T12:00:00Z")), "2026-12-28");
});

test("each home counts once per step, in the week it linked", async () => {
  link("a");
  link("b", { linkedAt: NOW - 14 * 24 * 60 * 60 * 1000 });
  for (const id of ["a", "b"]) {
    await countStep(id, "linked");
    await countStep(id, "setup");
    await countStep(id, "setup");
  }
  await countPlan("a", "TRIAL");
  await countPlan("a", "PAID");
  await countPlan("a", "PAID");
  await countPlan("a", "NONE");
  await countPlan("a", "OTHER_HOME");
  assert.deepEqual(totals(), { linked: 1, setup: 1, trial: 1, paid: 1 });
  assert.deepEqual(totals("2027-02-15"), { linked: 1, setup: 1 });
  assert.deepEqual(logs, []);
});

test("a home from before we counted still counts as linked", async () => {
  link("a");
  await countStep("a", "visit");
  assert.deepEqual(totals(), { linked: 1, visit: 1 });
});

test("two steps at the same moment both count", async () => {
  link("a");
  beforeWrite = () => countStep("a", "setup");
  await countStep("a", "trial");
  assert.deepEqual(totals(), { linked: 1, setup: 1, trial: 1 });
});

test("a removal counts once, by how far the home got, and leaves nothing about it", async () => {
  link("a");
  link("b");
  await countStep("a", "linked");
  for (const step of ["linked", "setup", "visit", "trial"]) await countStep("b", step);
  for (const id of ["a", "b", "b"]) await countRemoval(id);
  assert.deepEqual(totals(), {
    linked: 2, setup: 1, visit: 1, trial: 1, removed: 2, removedAfter_linked: 1, removedAfter_visit: 1,
  });
  assert.ok(![...items.keys()].some((key) => key.endsWith("STEPS")));
  assert.doesNotMatch(JSON.stringify(items.get(`FUNNEL#${WEEK} COUNT`)), /example\.com|USER#/);
});

test("nothing is counted without a link, during a deletion, or for Ring's own checks", async () => {
  await countStep("gone", "setup");
  link("leaving");
  items.set("USER#leaving DELETING", { blockedUntil: Date.now() + 60_000 });
  await countStep("leaving", "setup");
  link("ring", { ringEmail: "Check@certagent.developer.ring.com" });
  await countStep("ring", "linked");
  await countRemoval("ring");
  assert.deepEqual(totals(), {});
  assert.ok(![...items.keys()].some((key) => key.endsWith("STEPS")));
});

test("a problem with counting is only logged, without saying who", async () => {
  link("a");
  broken = true;
  await countStep("a", "setup");
  await countRemoval("a");
  assert.equal(logs.length, 2);
  assert.doesNotMatch(logs.join(), /"a"|USER#|example\.com/);
});
