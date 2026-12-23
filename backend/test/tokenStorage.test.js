import { test, before, after, beforeEach, mock } from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import { DynamoDBDocumentClient } from "@aws-sdk/lib-dynamodb";
import { encryptToken, decryptToken } from "../src/tokenCipher.js";
import {
  putUnclaimedToken,
  listUnclaimedTokens,
  openTokens,
  getClaimedToken,
  replaceClaimedToken,
} from "../src/db.js";
import { saveLink } from "./links.js";

const pair = { accountId: "acct-1", accessToken: "ring-access-1", refreshToken: "ring-refresh-1", expiresIn: 14400 };

// Stands in for DynamoDB, including the conditional write used on refresh.
let items;
function fakeSend(command) {
  const { input } = command;
  switch (command.constructor.name) {
    case "PutCommand": {
      const old = input.ExpressionAttributeValues?.[":old"];
      if (input.ConditionExpression === "refreshToken = :old" && items.get(input.Item.PK)?.refreshToken !== old) {
        const err = new Error("The conditional request failed");
        err.name = "ConditionalCheckFailedException";
        return Promise.reject(err);
      }
      items.set(input.Item.PK, input.Item);
      return Promise.resolve({});
    }
    case "TransactWriteCommand": {
      const { Item } = input.TransactItems[0].Put;
      items.set(Item.PK, Item);
      return Promise.resolve({});
    }
    case "GetCommand":
      return Promise.resolve({ Item: items.get(input.Key.PK) });
    default:
      return Promise.resolve({ Items: [...items.values()] });
  }
}

before(() => {
  process.env.TOKEN_ENCRYPTION_KEY = crypto.randomBytes(32).toString("base64");
  mock.method(DynamoDBDocumentClient.prototype, "send", fakeSend);
});
after(() => mock.restoreAll());
beforeEach(() => {
  items = new Map();
});

test("tokens are encrypted in the table and readable through the store", async () => {
  await putUnclaimedToken("acct-1", pair);
  await saveLink("user-1", pair);
  assert.doesNotMatch(JSON.stringify([...items.values()]), /ring-(access|refresh)-1/);

  const unclaimed = openTokens((await listUnclaimedTokens())[0]);
  const claimed = await getClaimedToken("user-1");
  for (const token of [unclaimed, claimed]) {
    assert.equal(token.accessToken, pair.accessToken);
    assert.equal(token.refreshToken, pair.refreshToken);
  }
});

test("a refresh saves only while the stored token is the one it used", async () => {
  await saveLink("user-1", pair);
  const record = await getClaimedToken("user-1");
  const next = { ...pair, accessToken: "ring-access-2", refreshToken: "ring-refresh-2" };

  assert.equal(await replaceClaimedToken("user-1", next, record.sealedRefreshToken), true);
  assert.equal((await getClaimedToken("user-1")).refreshToken, "ring-refresh-2");
  // The same stale record can't overwrite the newer pair.
  assert.equal(await replaceClaimedToken("user-1", pair, record.sealedRefreshToken), false);
  assert.equal((await getClaimedToken("user-1")).refreshToken, "ring-refresh-2");
});

test("a token moved to another record, changed, or stored in plain text is refused", () => {
  const sealed = encryptToken("ring-access-1", "USER#1#accessToken");
  assert.equal(decryptToken(sealed, "USER#1#accessToken"), "ring-access-1");
  assert.throws(() => decryptToken(sealed, "USER#2#accessToken"));
  const parts = sealed.split(".");
  parts[3] = Buffer.from("ring-access-2").toString("base64url");
  assert.throws(() => decryptToken(parts.join("."), "USER#1#accessToken"));
  assert.throws(() => decryptToken("ring-access-1", "USER#1#accessToken"), /known format/);
});

test("the same token encrypts differently every time", () => {
  assert.notEqual(encryptToken("t", "c"), encryptToken("t", "c"));
});

test("a missing or short key is refused", () => {
  const key = process.env.TOKEN_ENCRYPTION_KEY;
  try {
    process.env.TOKEN_ENCRYPTION_KEY = "c2hvcnQ=";
    assert.throws(() => encryptToken("t", "c"), /32 bytes/);
  } finally {
    process.env.TOKEN_ENCRYPTION_KEY = key;
  }
});
