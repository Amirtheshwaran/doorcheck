import { loadSecrets } from "./src/secrets.js";
import { sendWeeklySummaries } from "./src/weeklySummary.js";

// Lambda entry point for the weekly summary email. It runs every hour while it's
// Sunday evening somewhere. `time` is when EventBridge started the run.
await loadSecrets();

export const handler = ({ time } = {}) => sendWeeklySummaries(time ? Date.parse(time) : undefined);
