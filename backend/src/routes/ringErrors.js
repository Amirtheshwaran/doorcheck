/**
 * Turn a failed Ring call into a response the page can act on. Details go to
 * the logs only; the browser gets a short, stable error code.
 *   403 relink_required - the link to Ring is gone; the customer must reconnect
 *   429 rate_limited    - Ring is rate-limiting; Retry-After is passed through
 *   503 unavailable     - device offline or temporarily unavailable
 *   502 <fallback>      - anything else
 */
export function sendRingError(res, err, fallback, log) {
  if (err.code === "relink_required") {
    log.warn("Ring link no longer valid", { error: err.message });
    return res.status(403).json({ error: "relink_required" });
  }
  log.error(fallback, { status: err.status, error: err.message });
  if (err.status === 429) {
    if (err.retryAfter) res.set("Retry-After", String(err.retryAfter));
    return res.status(429).json({ error: "rate_limited" });
  }
  if (err.status === 503) return res.status(503).json({ error: "unavailable" });
  return res.status(502).json({ error: fallback });
}
