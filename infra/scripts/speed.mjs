// Shows how fast alerts go out, how long families take to answer, and how many
// visits there were, from the last 30 days of logs (docs/PRODUCT_SPEC.md 4.14).
//
//   npm run speed
//
// Set DOORCHECK_STAGE=prod to see prod's.
import path from "node:path";
import { fileURLToPath } from "node:url";
import dotenv from "dotenv";
import { CloudWatchLogsClient, GetQueryResultsCommand, StartQueryCommand } from "@aws-sdk/client-cloudwatch-logs";

const here = path.dirname(fileURLToPath(import.meta.url));
dotenv.config({ path: path.resolve(here, "../../.env") });

const stage = (process.env.DOORCHECK_STAGE || "staging").trim().toLowerCase();
const client = new CloudWatchLogsClient({ region: process.env.AWS_REGION || "us-east-2" });
const DAYS = 30;

async function query(queryString) {
  const now = Math.floor(Date.now() / 1000);
  const { queryId } = await client.send(
    new StartQueryCommand({
      logGroupNames: ["api", "worker", "timer"].map((name) => `/doorcheck/${stage}/${name}`),
      startTime: now - DAYS * 24 * 60 * 60,
      endTime: now,
      queryString,
    })
  );
  for (;;) {
    const { status, results } = await client.send(new GetQueryResultsCommand({ queryId }));
    if (status === "Complete") return results.map((r) => Object.fromEntries(r.map(({ field, value }) => [field, value])));
    if (status !== "Running" && status !== "Scheduled") throw new Error(`The log search ended as ${status}`);
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
}

const times = (field, high) =>
  query(`filter @message like '"${field}":'
    | parse @message /"${field}":(?<ms>\\d+)/
    | stats count(*) as n, pct(ms, 50) as median, pct(ms, ${high}) as high, max(ms) as slowest`);
const count = (text) => query(`filter @message like '${text}' | stats count(*) as n`);

const [[alerts], [answers], ...counts] = await Promise.all([
  times("webhook_to_family_alert_ms", 95),
  times("answer_time_ms", 90),
  count('"msg":"visit started"'),
  count('"msg":"visit started","status":"unexpected"'),
  count('"value":"OK_TO_OPEN","answer_time_ms"'),
  count('"value":"DONT_OPEN","answer_time_ms"'),
  count('"msg":"nobody answered"'),
  count('"msg":"message not sent"'),
]);
const [visits, unexpected, ok, dont, nobody, unsent] = counts.map(([row]) => Number(row?.n ?? 0));
const seconds = (ms) => `${(Number(ms) / 1000).toFixed(1)} s`;
const show = (row, high) =>
  Number(row?.n) ? `median ${seconds(row.median)}, p${high} ${seconds(row.high)}, slowest ${seconds(row.slowest)} (${row.n})` : "none yet";

console.log(`${stage}, last ${DAYS} days`);
console.log(`Ring's event to first alert:  ${show(alerts, 95)}`);
console.log(`First ring to an answer:      ${show(answers, 90)}`);
console.log(`Visits:                       ${visits} (${unexpected} unexpected)`);
console.log(`Answers:                      ${ok} OK to open, ${dont} don't open`);
console.log(`Nobody answered in time:      ${nobody}`);
console.log(`Message tries that failed:    ${unsent}`);
