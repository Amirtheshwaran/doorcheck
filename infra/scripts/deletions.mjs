// Lists the requests to delete an account, newest first. They say when and how
// someone asked, never who (backend/src/deletionLog.js).
//
//   npm run deletions
//
// Set DOORCHECK_STAGE=prod to list prod's.
import path from "node:path";
import { fileURLToPath } from "node:url";
import dotenv from "dotenv";
import { DynamoDBClient, paginateScan } from "@aws-sdk/client-dynamodb";

const here = path.dirname(fileURLToPath(import.meta.url));
dotenv.config({ path: path.resolve(here, "../../.env") });

const stage = (process.env.DOORCHECK_STAGE || "staging").trim().toLowerCase();
const client = new DynamoDBClient({ region: process.env.AWS_REGION || "us-east-2" });

const records = [];
const pages = paginateScan(
  { client },
  {
    TableName: `doorcheck-${stage}`,
    FilterExpression: "begins_with(PK, :deletion)",
    ExpressionAttributeValues: { ":deletion": { S: "DELETION#" } },
  }
);
for await (const { Items = [] } of pages) records.push(...Items);

console.log(`${stage}: ${records.length} deletion ${records.length === 1 ? "request" : "requests"}`);
console.table(
  records
    .map((r) => ({
      requested: r.requestedAt.S,
      finished: r.finishedAt?.S ?? "NOT FINISHED",
      from: r.via.S === "ring" ? "Ring app" : "DoorCheck",
      reference: r.PK.S.slice("DELETION#".length),
    }))
    .sort((a, b) => b.requested.localeCompare(a.requested))
);
