import { loadSecrets } from "./src/secrets.js";
import { tick } from "./src/visitFlow.js";

await loadSecrets();

// Lambda entry point for the visit timer. Step Functions calls it at each step
// and waits until the returned `nextAt` before calling again.
export const handler = (event) => tick(event);
