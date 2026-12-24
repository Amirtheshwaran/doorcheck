// Copyright (c) 2026 Amazon
// SPDX-License-Identifier: MIT-0

import express from "express";
import {
  withRingToken,
  listDevices,
  startWhepSession,
  closeWhepSession,
  isRingWhepSessionUrl,
  describeSessionUrl,
} from "../ringClient.js";
import { getClaimedToken, deleteAccountData, deleteRingAccount } from "../db.js";
import { newReference, recordDeletion } from "../deletionLog.js";
import { checkPause, planForOwner } from "../plan.js";
import { signSession, verifySession } from "../crypto.js";
import { SESSION_COOKIE, setSessionCookie } from "../session.js";
import { createLogger } from "../logger.js";
import { sendRingError } from "./ringErrors.js";

const log = createLogger("devices");

/**
 * Device + live streaming routes for the DoorCheck camera grid.
 *
 *   GET    /api/session                 - is this browser signed in?
 *   GET    /api/subscription            - the user's plan / trial status
 *   GET    /api/devices                 - list the user's shared cameras
 *   POST   /api/devices/:id/stream      - WHEP proxy: SDP offer in, SDP answer out
 *   DELETE /api/stream                  - close a WHEP session
 *   DELETE /api/account                 - delete the user's DoorCheck data
 *
 * The user is identified by a signed, httpOnly session cookie (set at login in
 * accountLinking.js / auth.js and verified here). The cookie's signature is
 * checked server-side on every request, so a caller cannot impersonate another
 * user by supplying a guessed/forged id - unlike a bare client-supplied header.
 */
export function devicesRouter(config) {
  const { clientId, clientSecret } = config;
  const router = express.Router();

  // Verify the session cookie and return the authenticated userId, or null
  // (after sending 401). This is the single auth chokepoint for these routes.
  function requireUser(req, res) {
    const userId = verifySession(req.cookies?.[SESSION_COOKIE]);
    if (!userId) {
      res.status(401).json({ error: "not authenticated" });
      return null;
    }
    return userId;
  }

  // Run a Ring call for this user, refreshing and retrying once on a 401.
  const ring = (userId, call) => withRingToken(userId, clientId, clientSecret, call);

  // Lightweight auth check for the SPA. Because the session cookie is httpOnly,
  // the frontend can't read it directly - it calls this to learn whether it's
  // signed in. Returns 401 when there's no valid session. (No personal data is
  // returned: the page doesn't need it.) Every page asks this first, so people
  // who keep using DoorCheck stay signed in.
  router.get("/api/session", (req, res) => {
    const userId = requireUser(req, res);
    if (!userId) return;
    setSessionCookie(res, signSession(userId));
    res.json({ authenticated: true });
  });

  // Subscription + trial status for the signed-in user (Subscriptions Query API).
  // Shown in the menu, and as a banner on every page while DoorCheck is paused.
  router.get("/api/subscription", async (req, res) => {
    const userId = requireUser(req, res);
    if (!userId) return;
    try {
      res.json(await planForOwner(userId, config));
    } catch (err) {
      log.error("could not load subscription status", { error: err.name });
      res.status(500).json({ error: "load_failed" });
    }
  });

  // List shared devices.
  router.get("/api/devices", async (req, res) => {
    const userId = requireUser(req, res);
    if (!userId) return;
    try {
      res.json({ devices: await ring(userId, (auth) => listDevices(auth)) });
    } catch (err) {
      sendRingError(res, err, "could not list devices", log);
    }
  });

  // WHEP proxy. Browser sends an SDP offer (application/sdp); we return the answer
  // and expose the Ring session URL in the X-Session-Url header for teardown.
  router.post(
    "/api/devices/:id/stream",
    express.text({ type: ["application/sdp", "text/plain"], limit: "1mb" }),
    async (req, res) => {
      const userId = requireUser(req, res);
      if (!userId) return;
      // Optional ?component_id=<n> selects a specific lens on Elite 360 cameras.
      const componentId = req.query.component_id;
      try {
        const { paused } = await checkPause(userId, config);
        if (paused) return res.status(402).json({ error: "plan_required" });
        const { answerSdp, sessionUrl } = await ring(userId, (auth) =>
          startWhepSession(auth, req.params.id, req.body, componentId)
        );
        res.set("Content-Type", "application/sdp");
        if (sessionUrl) res.set("X-Session-Url", sessionUrl);
        log.info("stream started", { lens: componentId ?? null });
        res.status(201).send(answerSdp);
      } catch (err) {
        sendRingError(res, err, "stream failed", log);
      }
    }
  );

  // Close a WHEP session (called on teardown so battery cameras stop streaming).
  router.delete("/api/stream", express.json(), async (req, res) => {
    const userId = requireUser(req, res);
    if (!userId) return;
    const { sessionUrl } = req.body || {};
    // The session URL comes back from the browser, so only accept Ring's own
    // WHEP session URLs. Anything else would get the user's Ring token attached.
    if (!isRingWhepSessionUrl(sessionUrl)) {
      log.warn("rejected stream close for a non-Ring session URL", {
        sessionUrl: describeSessionUrl(sessionUrl),
      });
      return res.status(400).json({ error: "invalid session" });
    }
    try {
      const ringStatus = await ring(userId, (auth) => closeWhepSession(auth, sessionUrl));
      log.info("stream closed", { ringStatus });
      res.json({ status: "closed" });
    } catch (err) {
      sendRingError(res, err, "could not close session", log);
    }
  });

  // Delete the signed-in user's DoorCheck data (Ring UX guide: in-app data
  // deletion): everything saved for their Ring account. This affects only DoorCheck's data - not the customer's Ring
  // account. One-way-linked apps can't revoke Ring access themselves (Ring
  // returns 403), so the UI tells the customer to also remove DoorCheck in
  // Ring My Apps. The reference is shown to the customer, and is all the record of
  // their request has in common with them.
  router.delete("/api/account", async (req, res) => {
    const userId = requireUser(req, res);
    if (!userId) return;
    const reference = newReference();
    try {
      await recordDeletion({ reference, via: "app", requestedAt: Date.now() }, async () => {
        const token = await getClaimedToken(userId);
        if (token) await deleteRingAccount(token.accountId, { signedIn: token });
        else await deleteAccountData({ userId }); // an earlier try got as far as the link
      });
      log.info("account data deleted at customer request");
      res.json({ status: "deleted", reference });
    } catch (err) {
      // No user ID next to the reference, or the log would say whose record it is.
      log.error("could not delete account", { reference, error: err.message });
      res.status(500).json({ error: "delete_failed" });
    }
  });

  return router;
}
