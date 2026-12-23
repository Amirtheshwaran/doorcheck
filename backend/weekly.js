import { loadSecrets } from "./src/secrets.js";
import { sendWeeklySummaries } from "./src/weeklySummary.js";

// Lambda entry point for the weekly summary email. It runs every hour while it's
// Sunday evening somewhere. `time` is when EventBridge started the run.
await loadSecrets();

const config = {
  clientId: process.env.RING_CLIENT_ID,
  clientSecret: process.env.RING_CLIENT_SECRET,
};

export const handler = ({ time } = {}, context) =>
  sendWeeklySummaries(time ? Date.parse(time) : undefined, config, { timeLeft: () => context.getRemainingTimeInMillis() });
