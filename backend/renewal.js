import { renewLinks } from "./src/renewal.js";
import { loadSecrets } from "./src/secrets.js";

// Lambda entry point for the daily Ring link renewal. An error makes Lambda run
// it again a minute or two later, which picks up the links still to renew.
await loadSecrets();
const config = {
  clientId: process.env.RING_CLIENT_ID,
  clientSecret: process.env.RING_CLIENT_SECRET,
};

export const handler = (_event, context) =>
  renewLinks(config, { timeLeft: () => context.getRemainingTimeInMillis() });
