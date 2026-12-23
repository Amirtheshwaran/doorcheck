import { loadSecrets } from "./src/secrets.js";
import { savePhoto } from "./src/snapshot.js";

// Lambda entry point for visit photos. The worker starts one run per press and
// doesn't wait for it, so a slow photo never holds up an alert.
await loadSecrets();
const config = {
  clientId: process.env.RING_CLIENT_ID,
  clientSecret: process.env.RING_CLIENT_SECRET,
};

export const handler = (request) => savePhoto(request, config);
