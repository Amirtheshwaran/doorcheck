import express from "express";
import { createLogger } from "./logger.js";

const log = createLogger("app");

/**
 * What a page may load. Pictures come from Ring (device pictures) and S3 (visit
 * photos), so those can be from any https address. Styles can be inline.
 */
export const contentPolicy = ({ scripts = "'self'" } = {}) =>
  [
    "default-src 'self'",
    `script-src ${scripts}`,
    "style-src 'self' 'unsafe-inline'",
    "img-src 'self' data: blob: https:",
    "media-src 'self' blob:",
    "object-src 'none'",
    "base-uri 'none'",
    "form-action 'self'",
    "frame-ancestors 'none'",
  ].join("; ");

/** Headers for every response. A route can replace any of them. */
export function safetyHeaders(req, res, next) {
  res.set({
    "Content-Security-Policy": contentPolicy(),
    "Strict-Transport-Security": "max-age=31536000",
    "X-Content-Type-Options": "nosniff",
    "X-Frame-Options": "DENY",
    "Referrer-Policy": "same-origin",
  });
  if (req.path.startsWith("/api/")) res.set("Cache-Control", "no-store");
  next();
}

/**
 * Only our own pages may change something. The session cookie is SameSite=Lax,
 * which already keeps it out of other sites' requests. This also covers a site
 * on a sibling address, which browsers count as the same site. Browsers too old
 * to say where a request came from still have the cookie rule.
 */
export function ownPagesOnly(req, res, next) {
  const from = req.get("Sec-Fetch-Site");
  if (["GET", "HEAD"].includes(req.method) || !from || from === "same-origin") return next();
  log.warn("refused a change from another site", { from });
  return res.status(403).json({ error: "other_site" });
}

/**
 * Read what a request sent, before anything waits. On Lambda, serverless-express
 * closes the request once the app first waits for something, and a body nobody
 * has started to read is lost. So this goes before any step that uses the
 * database, and the routes under /api don't need parsers of their own.
 */
export const readBody = [express.json(), express.text({ type: ["application/sdp", "text/plain"], limit: "1mb" })];

/** Nothing else answered this request. */
export function notFound(_req, res) {
  res.status(404).json({ error: "not_found" });
}

/** Express would answer with a code trace. Only its type is logged: the message can repeat what was sent. */
export function handleError(err, _req, res, next) {
  if (res.headersSent) return next(err);
  const status = err.status >= 400 && err.status < 500 ? err.status : 500;
  if (status === 500) log.error("request failed", { error: err.name });
  return res.status(status).json({ error: status === 500 ? "server_error" : "bad_request" });
}
