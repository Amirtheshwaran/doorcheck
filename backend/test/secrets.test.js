import { test } from "node:test";
import assert from "node:assert/strict";
import { loadSecrets } from "../src/secrets.js";

const PATH = "/doorcheck/staging";
const stored = {
  RING_CLIENT_SECRET: "stored-client-secret",
  RING_HMAC_SIGNING_KEY: "stored-signing-key",
  TOKEN_ENCRYPTION_KEY: "stored-token-key",
  VAPID_PRIVATE_KEY: "stored-push-key",
};

// Returns one parameter per page, so paging is covered as well.
function fakeSsm(values = stored) {
  const names = Object.keys(values);
  const inputs = [];
  return {
    inputs,
    async send({ input }) {
      inputs.push(input);
      const i = Number(input.NextToken || 0);
      return {
        Parameters: names[i] ? [{ Name: `${PATH}/${names[i]}`, Value: values[names[i]] }] : [],
        NextToken: i + 1 < names.length ? String(i + 1) : undefined,
      };
    },
  };
}

test("loads every page of secrets for the stage", async () => {
  const env = { SECRETS_PATH: PATH };
  const client = fakeSsm();
  await loadSecrets({ env, client });
  assert.deepEqual(env, { SECRETS_PATH: PATH, ...stored });
  assert.equal(client.inputs.length, 4);
  assert.ok(client.inputs.every((i) => i.Path === PATH && i.WithDecryption === true));
});

test("a value that's already set wins", async () => {
  const env = { SECRETS_PATH: PATH, RING_CLIENT_SECRET: "from-dotenv" };
  await loadSecrets({ env, client: fakeSsm() });
  assert.equal(env.RING_CLIENT_SECRET, "from-dotenv");
  assert.equal(env.RING_HMAC_SIGNING_KEY, stored.RING_HMAC_SIGNING_KEY);
});

test("a missing secret stops startup and names it without printing values", async () => {
  const client = fakeSsm({ RING_CLIENT_SECRET: "stored-client-secret" });
  await assert.rejects(loadSecrets({ env: { SECRETS_PATH: PATH }, client }), (err) => {
    assert.match(err.message, /RING_HMAC_SIGNING_KEY, TOKEN_ENCRYPTION_KEY, VAPID_PRIVATE_KEY/);
    assert.doesNotMatch(err.message, /stored-client-secret/);
    return true;
  });
});
