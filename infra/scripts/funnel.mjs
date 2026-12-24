// Shows how far customers get, from linking their Ring account to paying, by the
// week they linked. Only totals, never who (backend/src/funnel.js).
//
//   npm run funnel
//
// Set DOORCHECK_STAGE=prod to see prod's.
import path from "node:path";
import { fileURLToPath } from "node:url";
import dotenv from "dotenv";
import { DynamoDBClient, paginateScan } from "@aws-sdk/client-dynamodb";

const here = path.dirname(fileURLToPath(import.meta.url));
dotenv.config({ path: path.resolve(here, "../../.env") });

const stage = (process.env.DOORCHECK_STAGE || "staging").trim().toLowerCase();
const client = new DynamoDBClient({ region: process.env.AWS_REGION || "us-east-2" });

const STEPS = {
  linked: "Linked",
  setup: "Set up",
  testRing: "Test ring",
  visit: "First visit",
  answered: "Answered",
  trial: "Trial",
  trialEnded: "Trial ended",
  paid: "Paid",
  paidEnded: "Paid ended",
  removed: "Removed",
};
const LEFT = { linked: "linking", setup: "setup", testRing: "a test ring", visit: "a visit", answered: "answering a visit" };

const weeks = [];
const pages = paginateScan(
  { client },
  {
    TableName: `doorcheck-${stage}`,
    FilterExpression: "begins_with(PK, :funnel)",
    ExpressionAttributeValues: { ":funnel": { S: "FUNNEL#" } },
  }
);
for await (const { Items = [] } of pages) weeks.push(...Items);
weeks.sort((a, b) => b.PK.S.localeCompare(a.PK.S));

const count = (week, name) => Number(week[name]?.N ?? 0);
const total = (name) => weeks.reduce((sum, week) => sum + count(week, name), 0);
const linked = total("linked");
const share = (n) => (linked ? `${n} (${Math.round((100 * n) / linked)}%)` : "0");
const row = (value) => Object.fromEntries(Object.entries(STEPS).map(([name, title]) => [title, value(name)]));

console.log(`${stage}: ${linked} ${linked === 1 ? "home has" : "homes have"} linked`);
console.table({
  ...Object.fromEntries(weeks.map((week) => [`Week of ${week.PK.S.slice("FUNNEL#".length)}`, row((name) => count(week, name))])),
  Total: row((name) => share(total(name))),
});
if (total("removed")) {
  console.log("How far homes got before they removed DoorCheck:");
  for (const [step, text] of Object.entries(LEFT)) console.log(`  as far as ${text}: ${total(`removedAfter_${step}`)}`);
}
