import { requestCheck } from "./src/doorbells.js";
import { loadSecrets } from "./src/secrets.js";
import { tick } from "./src/visitFlow.js";

await loadSecrets();

// Lambda entry point for the timers. Step Functions calls it at each step of a
// visit and waits until the returned `nextAt` before calling again. A doorbell
// that went offline has only one step.
export const handler = (event) => (event.doorbell ? requestCheck(event) : tick(event));
