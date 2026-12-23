import { test } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";

test("a stalled queue gives up inside Ring's 5-second limit", async () => {
  const server = http.createServer(() => {}); // accepts requests, never answers
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const url = `http://127.0.0.1:${server.address().port}`;
  Object.assign(process.env, {
    AWS_ENDPOINT_URL_SQS: url,
    AWS_ACCESS_KEY_ID: "test",
    AWS_SECRET_ACCESS_KEY: "test",
    EVENT_QUEUE_URL: `${url}/1/events.fifo`,
  });
  const { enqueueEvent } = await import("../src/eventQueue.js");

  const started = Date.now();
  await assert.rejects(enqueueEvent({ meta: { request_id: "r" }, data: { type: "button_press" } }));
  assert.ok(Date.now() - started < 4500);

  server.closeAllConnections();
  await new Promise((resolve) => server.close(resolve));
});
