import { test } from "node:test";
import assert from "node:assert/strict";
import { summarizeRingError } from "../src/ringClient.js";

test("Ring errors keep the reason but drop details that can hold IDs", () => {
  const jsonApi = JSON.stringify({
    errors: [{ status: "404", title: "Not Found", detail: "Device device-private-77 was not found" }],
  });
  assert.equal(summarizeRingError(404, jsonApi), "404 Not Found");

  const oauth = JSON.stringify({ error: "invalid_grant", error_description: "code abc123 expired" });
  assert.equal(summarizeRingError(400, oauth), "400 invalid_grant");
});

test("Ring errors that aren't in a known format log the status only", () => {
  for (const body of ["", "<html>blocked device-private-77</html>", "null", "[]", '{"errors":[null]}', '{"errors":"x"}', '{"error":{"id":"device-private-77"}}']) {
    assert.equal(summarizeRingError(406, body), "406", body);
  }
});
