// Lets a Ring account use DoorCheck without a plan for a while: Ring's
// reviewers and our own test accounts. Only matters where plans are required.
//
//   npm run free-access -- add someone@example.com [days, 60 by default]
//   npm run free-access -- remove someone@example.com
//
// Set DOORCHECK_STAGE=prod to change prod. Only a hash of the email is stored,
// and DynamoDB deletes it when the time is up.
import crypto from "node:crypto";
import path from "node:path";
import { fileURLToPath } from "node:url";
import dotenv from "dotenv";
import { DynamoDBClient, DeleteItemCommand, PutItemCommand } from "@aws-sdk/client-dynamodb";

const here = path.dirname(fileURLToPath(import.meta.url));
dotenv.config({ path: path.resolve(here, "../../.env") });

const [action, email, daysText = "60"] = process.argv.slice(2);
const days = Number(daysText);
if (!["add", "remove"].includes(action) || !/^\S+@\S+\.\S+$/.test(email ?? "") || !(days > 0 && days <= 365)) {
  console.error("Usage: npm run free-access -- add|remove <Ring account email> [days, up to 365]");
  process.exit(1);
}

const stage = (process.env.DOORCHECK_STAGE || "staging").trim().toLowerCase();
const db = new DynamoDBClient({ region: process.env.AWS_REGION || "us-east-2" });
const TableName = `doorcheck-${stage}`;
const hash = crypto.createHash("sha256").update(email.trim().toLowerCase()).digest("hex");
const Key = { PK: { S: `FREE#${hash}` }, SK: { S: "ACCESS" } }; // read by backend/src/db.js

if (action === "remove") {
  await db.send(new DeleteItemCommand({ TableName, Key }));
  console.log(`${stage}: removed`);
} else {
  const ends = Date.now() + days * 24 * 60 * 60 * 1000;
  await db.send(new PutItemCommand({ TableName, Item: { ...Key, ttl: { N: String(Math.floor(ends / 1000)) } } }));
  console.log(`${stage}: free access until ${new Date(ends).toDateString()}`);
}
