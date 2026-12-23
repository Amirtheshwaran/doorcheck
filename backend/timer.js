import { tick } from "./src/visitFlow.js";

// Lambda entry point for the visit timer. Step Functions calls it at each step
// and waits until the returned `nextAt` before calling again.
export const handler = (event) => tick(event);
