// Copyright (c) 2026 Amazon
// SPDX-License-Identifier: MIT-0

// Tiny API wrapper around the backend.
//
// Auth uses a signed, httpOnly session cookie set by the backend at login
// (account linking or email-code sign-in). Because the cookie is httpOnly it is
// NOT readable by JS - the frontend never sees or stores a user id. Every
// request is sent with `credentials: "include"` so the browser attaches the
// cookie; the server verifies it. To learn whether we're signed in, the app
// calls GET /api/session rather than reading a token.

// Always send the session cookie (same-origin in the deployed app).
const withCreds = { credentials: "include" };

// Build an Error from a failed response. Keeps the HTTP status, the server's
// short error code (e.g. "relink_required", "link_not_found", "rate_limited")
// and Retry-After (seconds) so the UI can choose the right message or back off.
async function apiError(res, fallback) {
  const body = await res.json().catch(() => ({}));
  const err = new Error(body.error || fallback);
  err.status = res.status;
  err.code = body.error || null;
  if (body.fields) err.fields = body.fields;
  const retryAfter = Number(res.headers.get("Retry-After"));
  if (Number.isFinite(retryAfter) && retryAfter > 0) err.retryAfter = retryAfter;
  return err;
}

// Returns { authenticated } if signed in, or null if not. Throws if we can't
// tell, so being offline doesn't look like being signed out.
export async function fetchSession() {
  const res = await fetch("/api/session", withCreds);
  if (res.status === 401) return null;
  if (!res.ok) throw await apiError(res, "session_failed");
  return res.json();
}

// Finalize account linking (passwordless - only the nonce + time are needed;
// the backend reads the email from Ring, auto-provisions the user, and sets the
// session cookie). Returns { email }. On failure, err.code is one of
// "link_not_found", "link_incomplete" or "link_failed".
export async function linkAccount(nonce, time) {
  const res = await fetch("/api/link", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    ...withCreds,
    body: JSON.stringify({ nonce, time }),
  });
  if (!res.ok) throw await apiError(res, "link_failed");
  return res.json();
}

// Request an email sign-in code (dashboard login after sign-out).
export async function sendCode(email) {
  const res = await fetch("/api/auth/send-code", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    ...withCreds,
    body: JSON.stringify({ email }),
  });
  if (!res.ok) throw await apiError(res, "send_failed");
  return res.json();
}

// Verify an email sign-in code; on success the backend sets the session cookie
// and returns { email }.
export async function verifyCode(email, code) {
  const res = await fetch("/api/auth/verify-code", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    ...withCreds,
    body: JSON.stringify({ email, code }),
  });
  if (!res.ok) throw await apiError(res, "verify_failed");
  return res.json();
}

// Sign out: clears the session cookie server-side.
export async function logout() {
  await fetch("/api/auth/logout", { method: "POST", ...withCreds });
}

/** Sign out on every device, this one included. */
export const logoutEverywhere = () => sendJson("POST", "/api/auth/logout-everywhere");

// List the shared devices. On failure, err.code "relink_required" means the
// link to Ring has ended and the customer must reconnect from the Ring app.
export async function fetchDevices() {
  const res = await fetch("/api/devices", withCreds);
  if (!res.ok) throw await apiError(res, "could not load devices");
  return (await res.json()).devices;
}

// The signed-in user's plan: { state, until, paused }, or null if it can't be
// loaded. The states are in backend/src/doorcheck/plan.js, plus UNKNOWN.
export async function fetchSubscription() {
  try {
    const res = await fetch("/api/subscription", withCreds);
    if (!res.ok) return null;
    return await res.json();
  } catch {
    return null;
  }
}

// Exchange an SDP offer for an answer via the WHEP proxy. For Elite 360
// multi-lens cameras, pass the lens's componentId (which can be 0).
// Returns { answerSdp, session }, where session is the URL that closes it.
export async function openStream(deviceId, offerSdp, componentId) {
  let url = `/api/devices/${encodeURIComponent(deviceId)}/stream`;
  if (componentId !== undefined && componentId !== null && componentId !== "") {
    url += `?component_id=${encodeURIComponent(componentId)}`;
  }
  const res = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/sdp" },
    ...withCreds,
    body: offerSdp,
  });
  // err.status 429 carries err.retryAfter (seconds) when Ring sent one.
  if (res.status !== 201) throw await apiError(res, "stream failed");
  return { answerSdp: await res.text(), session: res.headers.get("X-Session-Url") };
}

// The newest picture a camera recorded in the last day, as { url, takenAt }, or
// null if there isn't one. The caller has to revoke the URL.
export async function fetchPicture(deviceId, componentId) {
  const lens = componentId != null ? `?component_id=${encodeURIComponent(componentId)}` : "";
  const res = await fetch(`/api/devices/${encodeURIComponent(deviceId)}/picture${lens}`, withCreds);
  if (!res.ok || !/^image\//.test(res.headers.get("Content-Type") ?? "")) return null;
  return { url: URL.createObjectURL(await res.blob()), takenAt: Number(res.headers.get("X-Taken-At")) || null };
}

// Delete the data DoorCheck stores for the signed-in user.
export async function deleteAccount() {
  const res = await fetch("/api/account", { method: "DELETE", ...withCreds });
  if (!res.ok) throw await apiError(res, "delete_failed");
  return res.json();
}

// Close a WHEP session.
export async function closeStream(sessionUrl) {
  if (!sessionUrl) return;
  await fetch("/api/stream", {
    method: "DELETE",
    headers: { "Content-Type": "application/json" },
    ...withCreds,
    body: JSON.stringify({ sessionUrl }),
    // Let the request finish even if the page is unloading (tab close,
    // reload), so Ring still ends the session and battery cameras stop.
    keepalive: true,
  });
}

// One visit, for the page behind an alert link. The link's token goes in a
// header so it never shows up in a logged URL.
export async function fetchVisit(token) {
  const res = await fetch("/api/visit", { headers: { "X-Visit-Token": token } });
  if (!res.ok) throw await apiError(res, "load_failed");
  return res.json();
}

// Send "OK_TO_OPEN" or "DONT_OPEN". Returns the visit; the first answer wins,
// so it may show someone else's.
export async function answerVisit(token, value) {
  const res = await fetch("/api/visit/answer", {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-Visit-Token": token },
    body: JSON.stringify({ value }),
  });
  if (!res.ok) throw await apiError(res, "answer_failed");
  return res.json();
}

// Tell the family this person is calling the parent. `keepalive` lets it finish
// while the phone app opens.
export const noteCall = (token) =>
  fetch("/api/visit/call", { method: "POST", headers: { "X-Visit-Token": token }, keepalive: true });

// Notification setup, behind a family member's setup link.
export const fetchNotificationSetup = (token, endpoint) =>
  notifications("GET", token, undefined, endpoint && { "X-Push-Endpoint": endpoint });
export const turnOnNotifications = (token, subscription) => notifications("POST", token, { subscription });
export const turnOffNotifications = (token, endpoint) => notifications("DELETE", token, { endpoint });
/** Turn off all of this person's browsers except the one at `endpoint`, if there is one. */
export const turnOffOtherNotifications = (token, endpoint) =>
  notifications("DELETE", token, { others: true, endpoint });

async function notifications(method, token, body, headers) {
  const res = await fetch("/api/notifications", {
    method,
    headers: { "Content-Type": "application/json", "X-Member-Token": token, ...headers },
    body: body && JSON.stringify(body),
  });
  if (!res.ok) throw await apiError(res, "notifications_failed");
  return res.json();
}

// Send JSON and return the JSON answer, or throw the server's error.
async function sendJson(method, path, body, headers) {
  const res = await fetch(path, {
    method,
    headers: { "Content-Type": "application/json", ...headers },
    ...withCreds,
    body: body && JSON.stringify(body),
  });
  if (!res.ok) throw await apiError(res, "request_failed");
  return res.json();
}

// The Home page's data, or null if the household hasn't been set up.
export const fetchHome = async () => (await sendJson("GET", "/api/home")).home;
// Wait for a test ring, or stop waiting. Returns the same data.
export const setTestRing = async (on) => (await sendJson("PUT", "/api/home/test-ring", { on })).home;

// Settings, or null if the household hasn't been set up.
export const fetchSettings = async () => (await sendJson("GET", "/api/settings")).settings;
// Keep photos for 7 or 30 days. Choosing 7 deletes older ones. err.code can be
// "photos_changing" or "photos_unfinished".
export const keepPhotosFor = async (days) => (await sendJson("PUT", "/api/settings/photos", { days })).settings;
// One page of the last 30 days: { parent, timeZone, photoDays, visits, next }.
// `visits` is null if the household hasn't been set up.
export const fetchPastVisits = (after) =>
  sendJson("GET", `/api/past-visits${after ? `?after=${encodeURIComponent(after)}` : ""}`);

// The account owner's family page. Each returns the whole family.
export const fetchFamily = () => sendJson("GET", "/api/family");
export const saveFamily = (changes) => sendJson("PUT", "/api/family", changes);
export const saveMember = (id, settings) =>
  sendJson("PUT", `/api/family/members/${encodeURIComponent(id)}`, settings);
export const removeMember = (id) => sendJson("DELETE", `/api/family/members/${encodeURIComponent(id)}`);
export const inviteMember = (person) => sendJson("POST", "/api/family/invites", person);
export const cancelInvite = (id) => sendJson("DELETE", `/api/family/invites/${encodeURIComponent(id)}`);

// Behind signed links, without signing in.
export const fetchInvite = (token) => sendJson("GET", "/api/invite", undefined, { "X-Invite-Token": token });
export const joinFamily = (token, person) => sendJson("POST", "/api/invite", person, { "X-Invite-Token": token });
export const stopSummary = (token) => sendJson("POST", "/api/stop-summary", {}, { "X-Stop-Token": token });
export const confirmEmail = (token) => sendJson("POST", "/api/confirm-email", {}, { "X-Confirm-Token": token });
export const saveMySettings = (token, settings) =>
  sendJson("PUT", "/api/member/settings", settings, { "X-Member-Token": token });
export const saveMyEmail = (token, email) =>
  sendJson("POST", "/api/member/email", { email }, { "X-Member-Token": token });
export const leaveFamily = (token) => sendJson("DELETE", "/api/member", undefined, { "X-Member-Token": token });

// When visitors are expected. Each returns the whole schedule.
export async function fetchVisitors() {
  const res = await fetch("/api/visitors", withCreds);
  if (!res.ok) throw await apiError(res, "load_failed");
  return res.json();
}

export const saveWindow = (id, window) =>
  id
    ? sendJson("PUT", `/api/visitors/windows/${encodeURIComponent(id)}`, window)
    : sendJson("POST", "/api/visitors/windows", window);
export const removeWindow = (id) => sendJson("DELETE", `/api/visitors/windows/${encodeURIComponent(id)}`);
export const saveQuietHours = (hours) => sendJson("PUT", "/api/visitors/quiet-hours", hours);
export const pauseAlerts = (option) => sendJson("PUT", "/api/visitors/snooze", { option });

// Staging only: the pretend Echo page (echoTestPage.js).
export async function fetchEchoMessages() {
  const res = await fetch("/api/test/echo", withCreds);
  if (!res.ok) throw await apiError(res, "load_failed");
  return res.json();
}

export const setTestFamily = (scenario, email) => postTest("household", { scenario, email });
export const emailTestSetupLink = () => postTest("setup-link", {});
export const ringTestDoorbell = () => postTest("press", {});

async function postTest(path, body) {
  const res = await fetch(`/api/test/${path}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    ...withCreds,
    body: JSON.stringify(body),
  });
  if (!res.ok) throw await apiError(res, "save_failed");
  return res.json();
}

// Live video for the visit page. Returns { answerSdp, session }.
export async function openVisitStream(token, offerSdp) {
  const res = await fetch("/api/visit/stream", {
    method: "POST",
    headers: { "Content-Type": "application/sdp", "X-Visit-Token": token },
    body: offerSdp,
  });
  if (res.status !== 201) throw await apiError(res, "stream_failed");
  return { answerSdp: await res.text(), session: res.headers.get("X-Stream-Session") };
}

// Stop it. keepalive lets the request finish if the page is closing.
export async function closeVisitStream(token, session) {
  await fetch("/api/visit/stream", {
    method: "DELETE",
    headers: { "Content-Type": "application/json", "X-Visit-Token": token },
    body: JSON.stringify({ session }),
    keepalive: true,
  });
}

// The account's household, or null if it hasn't been set up.
export async function fetchHousehold() {
  const res = await fetch("/api/household", withCreds);
  if (!res.ok) throw await apiError(res, "load_failed");
  return (await res.json()).household;
}

// { doorbells, others } to choose from during setup.
export async function fetchSetupDevices() {
  const res = await fetch("/api/household/devices", withCreds);
  if (!res.ok) throw await apiError(res, "devices_failed");
  return res.json();
}

// Save the household. On invalid details, err.fields maps each field to a code.
export async function saveHousehold(details) {
  const res = await fetch("/api/household", {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    ...withCreds,
    body: JSON.stringify(details),
  });
  if (!res.ok) throw await apiError(res, "save_failed");
  return (await res.json()).household;
}
