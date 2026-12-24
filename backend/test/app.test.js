import { test, before, after, beforeEach, mock } from "node:test";
import assert from "node:assert/strict";
import { DynamoDBDocumentClient } from "@aws-sdk/lib-dynamodb";
import { createApp } from "../src/app.js";
import { listen } from "./lambdaServer.js";
import { signSession, verifySession } from "../src/crypto.js";

const saved = process.env.RING_CLIENT_SECRET;
let server;
let origin;
let logs;
let passcode; // the one saved sign-in code
let databaseDelay;

async function fakeDynamo({ constructor: { name }, input }) {
  if (databaseDelay) await new Promise((resolve) => setTimeout(resolve, databaseDelay));
  if (input.IndexName || !passcode) return {};
  if (name === "GetCommand") return { Item: input.Key.SK === "CODE" ? { ...passcode } : undefined };
  if (name === "UpdateCommand") {
    if (passcode.attempts >= input.ExpressionAttributeValues[":max"]) {
      throw Object.assign(new Error("no"), { name: "ConditionalCheckFailedException" });
    }
    passcode.attempts += 1;
  }
  if (name === "DeleteCommand") passcode = null;
  return {};
}

before(async () => {
  process.env.RING_CLIENT_SECRET = "test-client-secret";
  mock.method(DynamoDBDocumentClient.prototype, "send", fakeDynamo);
  for (const level of ["log", "info", "warn", "error"]) mock.method(console, level, (line) => logs.push(String(line)));
  server = listen(createApp());
  await new Promise((resolve) => server.once("listening", resolve));
  origin = `http://127.0.0.1:${server.address().port}`;
});
after(() => {
  server.close();
  mock.restoreAll();
  if (saved === undefined) delete process.env.RING_CLIENT_SECRET;
  else process.env.RING_CLIENT_SECRET = saved;
});
beforeEach(() => {
  logs = [];
  passcode = null;
  databaseDelay = 0;
});

const post = (path, body, headers = { "Content-Type": "application/json" }) =>
  fetch(origin + path, { method: "POST", headers, body });

test("what a signed-in owner sends still arrives when the database is slow", async () => {
  databaseDelay = 30;
  const Cookie = `wt_session=${encodeURIComponent(signSession("owner-1"))}`;
  const closed = await fetch(`${origin}/api/stream`, {
    method: "DELETE",
    headers: { "Content-Type": "application/json", Cookie },
    body: JSON.stringify({ sessionUrl: "https://example.com/not-ring" }),
  });
  assert.equal(closed.status, 400);
  assert.deepEqual(await closed.json(), { error: "invalid session" });
  assert.ok(logs.some((line) => line.includes("example.com")), "the route saw the address that was sent");

  await post("/api/devices/door-1/stream", "v=0", { "Content-Type": "application/sdp", Cookie });
  assert.ok(!logs.some((line) => line.includes("request failed")), "the video offer was read");
});

test("errors never show code", async () => {
  for (const [res, status] of [
    [await post("/webhooks", "{}"), 404],
    [await post("/nothing/here", "{}"), 404],
    [await fetch(`${origin}/api/nothing`), 404],
    [await post("/api/link", '{"secret-value'), 400],
    [await post("/waitlist", `email=${"x".repeat(5000)}`, { "Content-Type": "application/x-www-form-urlencoded" }), 413],
  ]) {
    const text = await res.text();
    assert.equal(res.status, status, res.url);
    assert.doesNotMatch(text, /\bat .+:\d+|node_modules|Error:|secret-value/);
  }
  assert.ok(!logs.join().includes("secret-value"));
});

test("every response has the safety headers", async () => {
  for (const path of ["/privacy", "/about", "/healthz", "/api/nothing"]) {
    const { headers } = await fetch(origin + path);
    const policy = headers.get("content-security-policy");
    assert.match(policy, /default-src 'self'.*frame-ancestors 'none'/, path);
    assert.doesNotMatch(policy.match(/script-src [^;]*/)[0], /unsafe|https:|\*/, path);
    assert.equal(headers.get("x-content-type-options"), "nosniff");
    assert.match(headers.get("strict-transport-security"), /max-age=\d{8}/);
  }
  assert.equal((await fetch(`${origin}/api/nothing`)).headers.get("cache-control"), "no-store");
});

test("someone who keeps using DoorCheck stays signed in", async () => {
  const session = async (cookie) => fetch(`${origin}/api/session`, { headers: { cookie } });
  const res = await session(`other=%E0%A4%A; wt_session=${signSession("u1")}`); // a broken cookie from elsewhere is ignored
  assert.equal(res.status, 200);
  const [cookie] = res.headers.getSetCookie();
  assert.equal(verifySession(decodeURIComponent(cookie.match(/wt_session=([^;]+)/)[1])), "u1");
  assert.match(cookie, /HttpOnly; Secure/);
  const forged = await session("wt_session=u1.9999999999999.x");
  assert.deepEqual([forged.status, forged.headers.getSetCookie()], [401, []]);
});

test("guessing a sign-in code many times at once gets no extra tries", async () => {
  passcode = { code: "123456", attempts: 0, expiresAt: Date.now() + 60_000 };
  const guesses = Array.from({ length: 20 }, () => post("/api/auth/verify-code", JSON.stringify({ email: "a@example.com", code: "000000" })));
  const errors = (await Promise.all((await Promise.all(guesses)).map((res) => res.json()))).map(({ error }) => error);
  assert.equal(errors.filter((e) => e === "code_incorrect").length, 5);
  assert.equal(passcode, null);
});
