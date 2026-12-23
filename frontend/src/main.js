// Copyright (c) 2026 Amazon
// SPDX-License-Identifier: MIT-0

import { fetchSession, logout, linkAccount, sendCode, verifyCode, fetchDevices, fetchSubscription, deleteAccount, fetchHousehold, openStream, closeStream } from "./api.js";
import { startStream } from "./webrtc.js";
import { escapeHtml } from "./html.js";
import { renderVisitPage } from "./visitPage.js";
import { renderSetupPage } from "./setupPage.js";
import { renderFamilyPage } from "./familyPage.js";
import { renderDoorCardPage } from "./doorCardPage.js";
import { formatMoment, renderVisitorsPage, whenPast } from "./visitorsPage.js";
import { renderConfirmEmailPage, renderJoinPage } from "./joinPage.js";
import { renderNotifyPage } from "./notifyPage.js";
import { renderEchoTestPage } from "./echoTestPage.js";

// Minimal hash router: #/ (grid), #/link, #/link-expired, #/visit (family
// alert links), #/setup (household details), #/family (members and alert order),
// #/join (invitations), #/confirm-email, #/notify (notification setup links),
// #/test/echo (staging only).
const app = document.getElementById("app");
const active = new Map(); // deviceId -> stream handle
let leavePage = null; // stops the current page's timers, if it has any
let latestRender = 0;

window.addEventListener("hashchange", () => render({ moved: true }));
window.addEventListener("load", () => render());

// The tab's title follows the page's heading.
new MutationObserver(() => {
  const heading = app.querySelector("h2")?.textContent.trim();
  const title = heading ? `${heading} - DoorCheck` : "DoorCheck";
  if (document.title !== title) document.title = title;
}).observe(app, { childList: true, subtree: true, characterData: true });

function parseHash() {
  const raw = window.location.hash.slice(1) || "/";
  const [path, query] = raw.split("?");
  return { path, params: new URLSearchParams(query || "") };
}

/** `moved` is for getting here from another page of the app: the focus then goes to the new heading. */
async function render({ moved = false } = {}) {
  // The address can change while this waits. Only the newest call may draw.
  const run = ++latestRender;
  leavePage?.();
  leavePage = null;
  closeTutorial?.();
  stopMenu?.abort();
  await stopAllStreams();
  if (run !== latestRender) return;
  const { path, params } = parseHash();

  if (["/link", "/link-expired", "/visit", "/notify", "/join", "/confirm-email", "/test/echo"].includes(path)) showPlanBanner();
  if (path === "/link") return renderLink(params);
  if (path === "/link-expired") return renderLinkExpired();
  if (path === "/visit") {
    leavePage = renderVisitPage(app, params.get("t") || "");
    return;
  }
  if (path === "/notify") {
    leavePage = renderNotifyPage(app, params.get("t") || "", { back: params.has("back"), moved });
    return;
  }
  if (path === "/join") {
    leavePage = renderJoinPage(app, params.get("t") || "");
    return;
  }
  if (path === "/confirm-email") {
    leavePage = renderConfirmEmailPage(app, params.get("t") || "");
    return;
  }
  if (path === "/test/echo") {
    leavePage = renderEchoTestPage(app);
    return;
  }
  // Auth state lives in an httpOnly cookie we can't read, so ask the server.
  const session = await fetchSession();
  if (run !== latestRender) return;
  if (!session?.authenticated) showPlanBanner();
  // renderGrid does this for the dashboard.
  else if (["/setup", "/family", "/door-card", "/visitors"].includes(path)) loadPlan();
  if (session?.authenticated && path === "/setup") {
    leavePage = renderSetupPage(app);
    return;
  }
  if (session?.authenticated && path === "/family") {
    leavePage = renderFamilyPage(app);
    return;
  }
  if (session?.authenticated && path === "/door-card") {
    leavePage = renderDoorCardPage(app);
    return;
  }
  if (session?.authenticated && path === "/visitors") {
    leavePage = renderVisitorsPage(app);
    return;
  }
  if (session?.authenticated) renderGrid();
  else renderWelcome();
  if (moved) focusHeading();
}

const focusHeading = () => app.querySelector("h2").focus();

// Signed-out dashboard: passwordless email-code sign-in for already-linked users.
function renderWelcome() {
  app.innerHTML = `
    <header class="topbar"><h1>DoorCheck</h1></header>
    <main class="center">
      <div class="card">
        <h2 tabindex="-1">Sign in</h2>
        <p>Enter the email on your linked Ring account and we'll send you a
           sign-in code.</p>
        <form id="emailForm">
          <label for="email">Email</label>
          <input id="email" type="email" required autocomplete="email" aria-describedby="loginError" />
          <button type="submit">Send code</button>
        </form>
        <form id="codeForm" style="display:none">
          <p id="codeHint">We sent a 6-digit code to <strong id="sentTo"></strong>.</p>
          <label for="code">Sign-in code</label>
          <input id="code" inputmode="numeric" autocomplete="one-time-code" aria-describedby="codeHint loginError" />
          <button type="submit">Verify &amp; sign in</button>
          <button type="button" id="resend" class="ghost">Use a different email</button>
        </form>
        <p id="loginError" class="error" role="alert"></p>
        <p class="hint">New here? Install DoorCheck from the Ring Appstore and
           pick your cameras - Ring will link your account automatically.</p>
      </div>
    </main>`;

  const emailForm = document.getElementById("emailForm");
  const codeForm = document.getElementById("codeForm");
  const errorEl = document.getElementById("loginError");
  let email = "";

  emailForm.addEventListener("submit", async (e) => {
    e.preventDefault();
    errorEl.textContent = "";
    email = document.getElementById("email").value.trim();
    const btn = emailForm.querySelector("button");
    btn.disabled = true;
    btn.textContent = "Sending…";
    try {
      await sendCode(email);
      document.getElementById("sentTo").textContent = email;
      emailForm.style.display = "none";
      codeForm.style.display = "flex";
      document.getElementById("code").focus();
    } catch (err) {
      errorEl.textContent = signInErrorMessage(err);
      btn.disabled = false;
      btn.textContent = "Send code";
      document.getElementById("email").focus();
    }
  });

  codeForm.addEventListener("submit", async (e) => {
    e.preventDefault();
    errorEl.textContent = "";
    const code = document.getElementById("code").value.replace(/\D/g, ""); // a pasted code can bring spaces along
    const btn = codeForm.querySelector('button[type="submit"]');
    btn.disabled = true;
    btn.textContent = "Verifying…";
    try {
      await verifyCode(email, code);
      if (!["/setup", "/family", "/visitors", "/door-card"].includes(parseHash().path)) window.location.hash = "/";
      render({ moved: true });
    } catch (err) {
      errorEl.textContent = signInErrorMessage(err);
      btn.disabled = false;
      btn.textContent = "Verify & sign in";
      document.getElementById("code").focus();
    }
  });

  document.getElementById("resend").addEventListener("click", () => {
    errorEl.textContent = "";
    codeForm.style.display = "none";
    emailForm.style.display = "flex";
    const btn = emailForm.querySelector("button");
    btn.disabled = false;
    btn.textContent = "Send code";
    document.getElementById("email").focus();
  });
}

// Plain-language sign-in errors with a next step. The server sends short codes;
// the wording lives here. Unknown or unparseable errors get a generic message.
function signInErrorMessage(err) {
  switch (err.code) {
    case "email_required":
      return "Enter the email address on your Ring account.";
    case "code_required":
      return "Enter the 6-digit code from the email we sent you.";
    case "code_incorrect":
      return "That code doesn't match. Check the email we sent and try again.";
    case "code_expired":
      return "That code has expired. Select \"Use a different email\" to get a new one.";
    case "code_not_found":
      return "We couldn't find a sign-in code for this email. Select \"Use a different email\" to request a new one.";
    case "too_many_attempts":
      return "Too many incorrect tries. Select \"Use a different email\" to get a new code.";
    case "send_failed":
      return "We couldn't send your sign-in code right now. Please try again in a few minutes.";
    default:
      return "Something went wrong signing you in. Check your internet connection and try again.";
  }
}

// An old or reused account-link URL (Ring's link is valid for 10 minutes).
// If this browser is signed in, the account is already linked: say so and
// offer the dashboard. Otherwise explain how to start again.
async function renderLinkExpired() {
  const run = latestRender;
  const linked = (await fetchSession())?.authenticated;
  if (run !== latestRender) return;
  const title = linked ? "Already linked" : "Link expired";
  const body = linked
    ? "Your Ring account is already connected to DoorCheck. This link was already used or has expired, so there's nothing more to do."
    : "This account-link request has expired. If you've already connected DoorCheck, sign in from the dashboard. " +
      "Otherwise, open the Ring app, go to the Ring Appstore, and select DoorCheck again.";
  app.innerHTML = `
    <header class="topbar"><h1>DoorCheck</h1></header>
    <main class="center"><div class="card">
      <h2>${escapeHtml(title)}</h2>
      <p>${escapeHtml(body)}</p>
      <button id="goDashboard" type="button">Go to dashboard</button>
    </div></main>`;
  document.getElementById("goDashboard").addEventListener("click", () => {
    window.location.hash = "/";
  });
}

// Passwordless account-link finalize page. Ring sent the user here with a
// nonce; we finalize automatically - no email or password to type. The backend
// reads the email from Ring and auto-provisions the account.
async function renderLink(params) {
  const run = latestRender;
  const nonce = params.get("nonce") || "";
  const time = params.get("time") || "";

  app.innerHTML = `
    <header class="topbar"><h1>DoorCheck</h1></header>
    <main class="center">
      <div class="card">
        <h2 tabindex="-1">Linking your Ring account…</h2>
        <p id="linkStatus" role="status">Connecting your cameras. This only takes a moment.</p>
        <p id="linkError" class="error" role="alert"></p>
        <div id="linkRetry" style="display:none">
          <button id="retry" type="button">Try again</button>
        </div>
        <div id="linkDashboard" style="display:none">
          <button id="openDashboard" type="button">Go to dashboard</button>
        </div>
      </div>
    </main>`;

  const statusEl = document.getElementById("linkStatus");
  const errorEl = document.getElementById("linkError");
  const retryWrap = document.getElementById("linkRetry");
  const dashboardWrap = document.getElementById("linkDashboard");

  const heading = document.querySelector(".card h2");

  async function finalize() {
    heading.textContent = "Linking your Ring account…";
    errorEl.textContent = "";
    retryWrap.style.display = "none";
    statusEl.textContent = "Connecting your cameras. This only takes a moment.";
    if (!nonce || !time) {
      statusEl.textContent = "";
      heading.textContent = "Couldn't link your account";
      errorEl.textContent = "This link is missing information. Please start again from the Ring app.";
      return;
    }
    try {
      const result = await linkAccount(nonce, time);
      // The backend set the session cookie; no client-side token to store.
      // Per the Ring UX guide: don't drop the customer into the app - show a
      // confirmation that lists their connected devices, sets expectations, and
      // offers an explicit "Go to Dashboard" action.
      if (run !== latestRender) return;
      await renderLinkConfirmation(result.email);
    } catch (err) {
      statusEl.textContent = "";
      // Retrying only helps for temporary problems, not an expired link.
      retryWrap.style.display = err.code === "link_not_found" ? "none" : "block";
      // Reopening a link that was already used: if this browser is already
      // signed in, the account is linked - say so and offer the dashboard.
      if (err.code === "link_not_found" && (await fetchSession())?.authenticated) {
        heading.textContent = "Already linked";
        errorEl.className = "";
        errorEl.textContent =
          "Your Ring account is already connected to DoorCheck. This link was already used, so there's nothing more to do.";
        dashboardWrap.style.display = "block";
        return;
      }
      heading.textContent = "Couldn't link your account";
      errorEl.textContent = linkErrorMessage(err);
    }
  }

  document.getElementById("retry").addEventListener("click", () => {
    heading.focus(); // the button is hidden while it tries
    finalize();
  });
  document.getElementById("openDashboard").addEventListener("click", () => {
    window.location.hash = "/";
  });
  await finalize();
}

// Plain-language linking errors with a next step (Ring UX guide: no technical
// messages or error codes during account setup).
function linkErrorMessage(err) {
  switch (err.code) {
    case "link_not_found":
      return "This link has expired or was already used. To connect your cameras, open the " +
        "Ring app, go to the Ring Appstore, and select DoorCheck again.";
    case "link_incomplete":
      return "This link is missing information. Please start again from the Ring app.";
    default:
      return "We couldn't finish connecting your cameras. Check your internet connection and " +
        "try again. If it keeps happening, start again from the Ring app.";
  }
}

// Account-linking confirmation screen (Ring UX guide: "Account linking
// confirmation"). Lists connected devices + status, sets expectations, and
// provides a direct link to the dashboard.
async function renderLinkConfirmation(email) {
  const run = latestRender;
  let devices = [];
  try {
    devices = await fetchDevices();
  } catch (_) {
    /* show the confirmation even if the device list isn't ready yet */
  }
  if (run !== latestRender) return;

  const deviceRows = devices.length
    ? devices
        .map((d) => {
          const online = d.online !== false;
          return `<li class="confirm-device">
            <span class="confirm-device-name">${escapeHtml(d.name)}</span>
            <span class="device-status">
              <span class="dot ${online ? "on" : "off"}"></span>
              <span class="device-state">${online ? "Online" : "Offline"}</span>
            </span>
          </li>`;
        })
        .join("")
    : `<li class="confirm-device"><span class="confirm-device-name">No devices connected yet.</span></li>`;

  app.innerHTML = `
    <header class="topbar"><h1>DoorCheck</h1></header>
    <main class="center">
      <div class="card">
        <div class="confirm-check" aria-hidden="true">
          <svg viewBox="0 0 24 24" width="30" height="30" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"><path d="M20 6L9 17l-5-5"/></svg>
        </div>
        <h2 tabindex="-1">Account linked</h2>
        <p>Your Ring account <strong>${escapeHtml(email)}</strong> is now connected to DoorCheck.
           Your cameras below will stream live on the dashboard.</p>
        <ul class="confirm-device-list">${deviceRows}</ul>
        <p class="hint">What's next: open the dashboard to watch all your shared cameras on one
           screen. Live video starts automatically for each online camera.</p>
        <button id="goDashboard" type="button">Go to dashboard</button>
      </div>
    </main>`;

  focusHeading();
  document.getElementById("goDashboard").addEventListener("click", () => {
    window.location.hash = "/";
  });
}

// Order devices so Elite 360 (multi-lens) cameras are listed first, keeping
// each camera's lenses grouped together, with single-lens devices after. Uses
// a stable sort so the API's original ordering is preserved within each group.
function orderDevices(devices) {
  return [...devices].sort(
    (a, b) => (b.isMultiCamera ? 1 : 0) - (a.isMultiCamera ? 1 : 0)
  );
}

// The live camera grid.
async function renderGrid() {
  app.innerHTML = `
    <header class="topbar">
      <h1>DoorCheck</h1>
      <div class="menu" id="menu">
        <button id="menuBtn" class="menu-btn" aria-label="Menu" aria-expanded="false" aria-controls="menuPanel">
          <svg aria-hidden="true" width="20" height="20" viewBox="0 0 24 24" fill="currentColor"><circle cx="12" cy="5" r="2"/><circle cx="12" cy="12" r="2"/><circle cx="12" cy="19" r="2"/></svg>
        </button>
        <div id="menuPanel" class="menu-panel" hidden>
          <button id="household" class="menu-item">Household details</button>
          <button id="visitorsMenu" class="menu-item">Visitors and pausing</button>
          <button id="familyMenu" class="menu-item">Family</button>
          <button id="doorCardMenu" class="menu-item">Door card</button>
          <button id="showTutorial" class="menu-item">How this works</button>
          <div class="menu-sep"></div>
          <div class="menu-head" id="subHead">Subscription</div>
          <div id="subStatus" class="sub-status" role="group" aria-labelledby="subHead">Loading…</div>
          <div class="menu-sep"></div>
          <div class="menu-head" id="devicesHead">Connected devices</div>
          <ul id="deviceList" class="device-list" aria-labelledby="devicesHead"></ul>
          <div class="menu-sep"></div>
          <button id="signout" class="menu-item">Sign out</button>
          <button id="deleteAccount" class="menu-item danger">Delete my account &amp; data</button>
        </div>
      </div>
    </header>
    <main>
      <div id="notice" class="notice" role="status" hidden></div>
      <div class="wall-head">
        <h2 tabindex="-1">Your cameras</h2>
        <div id="status" class="status" role="status">Loading cameras…</div>
        <button id="wallToggle" type="button" class="ghost" hidden>Stop all video</button>
      </div>
      <p id="tileNews" class="sr-only" role="status"></p>
      <div id="grid" class="grid"></div>
    </main>`;

  const notice = document.getElementById("notice");
  wireMenu();
  loadPlan();
  // Setup comes first. After that, the tutorial shows once (replay via the menu).
  const household = fetchHousehold().catch(() => undefined);
  const run = latestRender;
  household.then((saved) => {
    if (run !== latestRender || !notice.isConnected) return;
    if (saved === null) {
      showNotice(notice, "DoorCheck isn't watching a doorbell yet.", "Finish setup");
    } else {
      if (saved?.pausedUntil) {
        showNotice(notice, `Alerts are paused until ${formatMoment(saved.pausedUntil, saved.timeZone)}. If someone rings, nobody is told.`, "Change", "#/visitors");
        const shown = notice.firstChild;
        leavePage = whenPast(saved.pausedUntil, () => {
          if (shown.isConnected) notice.hidden = true;
        });
      }
      maybeShowTutorial();
    }
  });

  const statusEl = document.getElementById("status");
  const grid = document.getElementById("grid");

  let devices;
  try {
    devices = await fetchDevices();
  } catch (err) {
    if (err.code === "relink_required") {
      // LINK ENDED - DoorCheck can no longer reach this customer's cameras
      // (removed in Ring My Apps, or the link expired after ~30 days unused).
      // Retrying won't help; explain why and where to fix it.
      statusEl.textContent = "";
      renderDeviceList([]);
      grid.innerHTML = `
        <div class="empty-state">
          <svg aria-hidden="true" viewBox="0 0 24 24" width="40" height="40" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"><path d="M10 13a5 5 0 0 0 7.54.54l3-3a5 5 0 0 0-7.07-7.07l-1.72 1.71"/><path d="M14 11a5 5 0 0 0-7.54-.54l-3 3a5 5 0 0 0 7.07 7.07l1.71-1.71"/><line x1="2" y1="2" x2="22" y2="22"/></svg>
          <h3>Reconnect DoorCheck to Ring</h3>
          <p>DoorCheck can't reach your Ring cameras anymore. This happens when DoorCheck is
             removed in Ring My Apps, or when it hasn't been used for about 30 days. To reconnect,
             open the Ring app, go to the Ring Appstore, and add DoorCheck again.</p>
        </div>`;
      return;
    }
    // FAILED TO LOAD - a real error (network, session, or API). This is
    // distinct from "no devices": we don't know the device list, so offer a
    // retry rather than implying the account has no cameras.
    statusEl.textContent = "";
    renderDeviceList([]);
    grid.innerHTML = `
      <div class="empty-state">
        <svg aria-hidden="true" viewBox="0 0 24 24" width="40" height="40" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"><path d="M10.29 3.86L1.82 18a2 2 0 0 0 1.71 3h16.94a2 2 0 0 0 1.71-3L13.71 3.86a2 2 0 0 0-3.42 0z"/><line x1="12" y1="9" x2="12" y2="13"/><line x1="12" y1="17" x2="12.01" y2="17"/></svg>
        <h3>Couldn't load your cameras</h3>
        <p>Something went wrong reaching Ring. This is usually temporary - check your
           connection and try again. If it persists, sign out and back in.</p>
        <button id="retryDevices" type="button">Try again</button>
      </div>`;
    document.getElementById("retryDevices").addEventListener("click", () => {
      renderGrid();
      focusHeading();
    });
    return;
  }

  // A doorbell the customer picked may have been removed or encrypted since.
  // DoorCheck gets no presses from it, so say so.
  household.then((saved) => {
    const lost = saved?.doorbells.filter((d) => !devices.some(({ id }) => id === d.id)) ?? [];
    if (lost.length && notice.isConnected) {
      showNotice(notice, `DoorCheck can't see ${lost.map((d) => d.name).join(" or ")} anymore, so it won't send alerts for it. It may not be shared, or it may use end-to-end encryption.`, "Check setup");
    }
  });

  if (!devices.length) {
    // NO DEVICES - the load succeeded, the account simply has no shared cameras.
    statusEl.textContent = "";
    renderDeviceList([]);
    grid.innerHTML = `
      <div class="empty-state">
        <svg aria-hidden="true" viewBox="0 0 24 24" width="40" height="40" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"><path d="M23 7l-7 5 7 5V7z"/><rect x="1" y="5" width="15" height="14" rx="2" ry="2"/></svg>
        <h3>No Ring devices connected yet</h3>
        <p>No Ring cameras are connected to DoorCheck yet. To connect devices, open the
           Ring app, go to the Ring Appstore, and add DoorCheck - then pick the cameras
           you want to watch here.</p>
      </div>`;
    return;
  }

  // Elite 360 (multi-lens) cameras come first so their lenses sit together at
  // the top of the grid; single-lens devices follow. Stable sort preserves the
  // API's original order within each group.
  devices = orderDevices(devices);

  const lensCount = devices.reduce(
    (n, d) => n + (d.isMultiCamera ? d.components.length : 1),
    0
  );
  statusEl.textContent =
    `${devices.length} device${devices.length > 1 ? "s" : ""}` +
    (lensCount !== devices.length ? ` · ${lensCount} views` : "");

  renderDeviceList(devices);

  // Render every tile's DOM up front and start all streams in parallel. We do
  // NOT await each tile - awaiting serially made tiles appear one at a time,
  // each blocked on the previous tile's full WHEP handshake (offer + up to 5s
  // of ICE gathering + the round-trip to Ring). Each tile manages its own state
  // independently, so there's no reason to serialize them.
  // Video plays by itself here, so there has to be a way to stop it.
  const wall = [];
  const toggle = document.getElementById("wallToggle");
  const anyRunning = () => wall.some((tile) => tile?.isRunning());
  const nameToggle = () => {
    toggle.textContent = anyRunning() ? "Stop all video" : "Start all video";
  };
  toggle.addEventListener("click", () => {
    const stopping = anyRunning();
    let started = 0;
    for (const tile of wall) {
      if (!tile || tile.isRunning() !== stopping) continue;
      if (stopping) tile.stop();
      else tile.start(started++ * STAGGER_MS);
    }
  });

  let i = 0;
  for (const device of devices) {
    if (device.isMultiCamera) {
      // Elite 360: one tile per lens, each its own WHEP session via component_id.
      for (const lens of device.components) {
        wall.push(addTile(grid, device, `${device.name} · ${lens.name}`, lens.componentId, i++, nameToggle));
      }
    } else {
      wall.push(addTile(grid, device, device.name, undefined, i++, nameToggle));
    }
  }

  toggle.hidden = !wall.some(Boolean);
  nameToggle();
}

// Starting many cameras at the exact same instant can trip Ring's rate limit.
const STAGGER_MS = 120;

// Tell screen readers about a camera. Cameras often drop together, so news that
// comes at the same time is read out as one message.
const news = new Map();
let newsTimer;
function announce(label, text) {
  news.set(label, `${label}: ${text}`);
  clearTimeout(newsTimer);
  newsTimer = setTimeout(() => {
    const el = document.getElementById("tileNews");
    if (el) el.textContent = `${[...news.values()].join(". ")}.`;
    news.clear();
  }, 400);
}

function showNotice(el, text, action, href = "#/setup") {
  el.innerHTML = `<span>${escapeHtml(text)}</span><a class="button" href="${href}">${escapeHtml(action)}</a>`;
  el.hidden = false;
}

// Create a single video tile and start its stream. `componentId` selects a
// lens for Elite 360 cameras (undefined for single-lens).
//
// Each tile makes its state unmistakable:
//   • LIVE      - red pulsing badge, full-brightness video
//   • STILL     - the last frame frozen as an image after the live feed drops,
//                 dimmed, with a "Signal lost" overlay + Reconnect button
//   • CONNECTING - spinner while (re)establishing the session
//   • OFFLINE   - camera reported offline by Ring; no stream attempted
//   • STOPPED   - stopped with "Stop all video"
// Calls onChange when its state changes. Returns { start, stop, isRunning }, or
// undefined for an offline camera.
function addTile(grid, device, label, componentId, index, onChange) {
  const key = componentId !== undefined && componentId !== null
    ? `${device.id}__${componentId}`
    : device.id;

  const tile = document.createElement("div");
  tile.className = "tile";
  tile.tabIndex = -1; // the menu's device list moves the focus here
  tile.dataset.key = key;
  tile.innerHTML = `
    <video playsinline autoplay muted></video>
    <img class="still" alt="" hidden />
    <span class="live-badge" hidden><span class="live-dot"></span>LIVE</span>
    <span class="still-badge" hidden>STILL</span>
    <button type="button" class="fs-btn" title="Fullscreen" aria-label="View ${escapeHtml(label)} fullscreen"><span aria-hidden="true">⛶</span></button>
    <div class="tile-bar">
      <span class="name">${escapeHtml(label)}</span>
      <span class="device-status">
        <span class="dot ${device.online === false ? "off" : "on"}"></span>
        <span class="device-state">${device.online === false ? "Offline" : "Online"}</span>
      </span>
    </div>
    <div class="tile-overlay" hidden>
      <div class="overlay-inner">
        <svg class="overlay-icon" aria-hidden="true" viewBox="0 0 24 24" width="26" height="26" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M23 4v6h-6"/><path d="M20.49 15a9 9 0 1 1-2.12-9.36L23 10"/></svg>
        <span class="overlay-text">Signal lost</span>
        <button type="button" class="reconnect-btn" aria-label="Reconnect ${escapeHtml(label)}">Reconnect</button>
      </div>
    </div>
    <div class="tile-msg"></div>`;
  tile.setAttribute("role", "group");
  tile.setAttribute("aria-label", `${label} - ${device.online === false ? "offline" : "online"}`);
  grid.appendChild(tile);

  const video = tile.querySelector("video");
  const still = tile.querySelector(".still");
  const msg = tile.querySelector(".tile-msg");
  const liveBadge = tile.querySelector(".live-badge");
  const stillBadge = tile.querySelector(".still-badge");
  const overlay = tile.querySelector(".tile-overlay");

  // `text` overrides the default message for a state (used for the
  // rate-limit countdown).
  const overlayText = tile.querySelector(".overlay-text");
  const reconnect = tile.querySelector(".reconnect-btn");

  let asked = false; // someone chose Reconnect or Start on this camera
  const setState = (state, text) => {
    tile.dataset.state = state;
    liveBadge.hidden = state !== "live";
    stillBadge.hidden = state !== "still" && !(state === "stopped" && !still.hidden);
    // The Reconnect overlay covers both a dropped feed and a feed that
    // couldn't start, each with its own guidance.
    overlay.hidden = !["still", "unavailable", "stopped"].includes(state);
    const action = state === "stopped" ? "Start" : "Reconnect";
    reconnect.textContent = action;
    reconnect.setAttribute("aria-label", `${action} ${label}`);
    // What's wrong → why it matters → where to fix it (Ring UX guide pattern).
    overlayText.textContent =
      state === "unavailable"
        ? text ?? "Live view isn't available right now, so this camera can't show video on the wall. " +
          "In the Ring app, select this camera and check Device Health for battery and Wi-Fi. " +
          "Live view can also be turned off for the current Mode, or in Device Settings → Privacy Settings. " +
          "Then select Reconnect."
        : state === "stopped" ? "Video stopped" : "Signal lost";
    if (state === "still") announce(label, "signal lost");
    if (state === "unavailable") {
      announce(label, "live view isn't available");
      still.hidden = true; // or it would cover the message
    }
    // They asked for this one, so say how it goes. The first load stays quiet.
    if (asked && state === "connecting") announce(label, text ?? "connecting");
    if (asked && state === "live") announce(label, "live");
    if (state !== "connecting") asked = false;
    msg.textContent = state === "unavailable" ? "" : text ?? (
      state === "connecting" ? "Connecting…" :
      state === "offline"
        ? "This camera is offline. Live video is unavailable until it reconnects. " +
          "In the Ring app, select this camera and check Device Health for power and Wi-Fi."
        : "");
    if (state === "live") {
      still.hidden = true;
      video.style.visibility = "visible";
    }
    onChange();
  };

  // Freeze the current frame so a dropped tile shows the last image, not black.
  const freezeFrame = () => {
    try {
      if (video.videoWidth) {
        const canvas = document.createElement("canvas");
        canvas.width = video.videoWidth;
        canvas.height = video.videoHeight;
        canvas.getContext("2d").drawImage(video, 0, 0);
        still.src = canvas.toDataURL("image/jpeg", 0.8);
        still.hidden = false;
        video.style.visibility = "hidden";
      }
    } catch (_) {
      /* keep whatever is showing */
    }
  };

  tile.querySelector(".fs-btn").addEventListener("click", (e) => {
    e.stopPropagation();
    toggleFullscreen(tile);
  });

  if (device.online === false) {
    setState("offline");
    return;
  }

  // Rate-limit backoff (Ring's error-handling guide): wait Retry-After seconds
  // if Ring sent it; otherwise 1s, doubling each time, capped at 60s. Give up
  // after a few tries and show the "unavailable" overlay with Reconnect.
  const MAX_RATE_LIMIT_RETRIES = 5;
  let rateLimitRetries = 0;

  let attempt = 0; // goes up when a newer start or a stop replaces this one
  const drawnFor = latestRender;

  const connect = async () => {
    const run = ++attempt;
    // The customer may have moved on. The tile stays a moment while the next page loads.
    const isWanted = () => tile.isConnected && drawnFor === latestRender && run === attempt;
    if (!isWanted()) return;
    setState("connecting");
    // Tear down any previous handle for this tile first.
    const prev = active.get(key);
    if (prev) { active.delete(key); await prev.stop().catch(() => {}); }
    if (!isWanted()) return;
    try {
      const handle = await startStream(video, {
        audio: true,
        open: (offer) => openStream(device.id, offer, componentId),
        close: closeStream,
        isWanted,
        onState: (s) => {
          if (!isWanted()) return;
          if (s === "live") setState("live");
          else if (s === "disconnected" && tile.dataset.state === "live") {
            freezeFrame();
            setState("still");
          }
        },
      });
      if (!isWanted()) {
        // The customer left this page or stopped the video while it was connecting.
        await handle.stop().catch(() => {});
        return;
      }
      active.set(key, handle);
      rateLimitRetries = 0;
      video.addEventListener("playing", () => {
        if (isWanted() && tile.dataset.state !== "still") setState("live");
      }, { once: true });
    } catch (err) {
      if (!isWanted()) return;
      if (err.status === 429 && rateLimitRetries < MAX_RATE_LIMIT_RETRIES) {
        const waitSeconds = Math.min(err.retryAfter ?? 2 ** rateLimitRetries, 60);
        rateLimitRetries++;
        setState("connecting", `Ring is busy. Retrying in ${Math.ceil(waitSeconds)}s…`);
        setTimeout(() => isWanted() && connect(), waitSeconds * 1000);
        return;
      }
      setState("unavailable", err.status === 402 ? "There's no live video while DoorCheck is paused. Once your plan is active, select Reconnect." : undefined);
    }
  };

  const start = (delay = 0) => {
    const run = ++attempt;
    rateLimitRetries = 0;
    setState("connecting");
    setTimeout(() => run === attempt && connect(), delay);
  };
  const stop = () => {
    attempt += 1;
    if (tile.dataset.state === "live") freezeFrame();
    setState("stopped");
    active.get(key)?.stop().catch(() => {});
    active.delete(key);
  };
  reconnect.addEventListener("click", (e) => {
    e.stopPropagation();
    asked = true;
    start();
    tile.focus(); // the button is hidden while it connects
  });

  // The tile DOM is already on screen. Start the stream now, lightly staggered
  // by tile index so many cameras don't all hit Ring's WHEP endpoint at the
  // exact same instant (which can trip rate limits). The stagger is small and
  // doesn't delay the visible grid - only when each feed starts negotiating.
  start(index * STAGGER_MS);
  return { start, stop, isRunning: () => ["connecting", "live"].includes(tile.dataset.state) };
}

function toggleFullscreen(el) {
  if (document.fullscreenElement) {
    document.exitFullscreen().catch(() => {});
  } else if (el.requestFullscreen) {
    el.requestFullscreen().catch(() => {});
  }
}

// ── First-visit tutorial (Ring UX guide) ────────────────────────────────────
// A short, skippable walkthrough shown once on the first dashboard visit, and
// replayable any time via the "How this works" menu item. "Seen" is tracked in
// localStorage so it doesn't nag on every load.

const TUTORIAL_SEEN_KEY = "doorcheck.tutorialSeen";

const TUTORIAL_STEPS = [
  {
    title: "Welcome to DoorCheck",
    body: "This page shows a live view of every Ring camera you connected to DoorCheck, including each lens on a 360 camera.",
  },
  {
    title: "Live vs. paused feeds",
    body: "A red LIVE badge means the feed is streaming now. If a camera drops, the tile dims to its last frame with a Signal lost message and a Reconnect button.",
  },
  {
    title: "Online / offline status",
    body: "Each tile shows a status with both a colored dot and a text label. Offline cameras stay on the wall, dimmed, with a note on what to check in the Ring app.",
  },
  {
    title: "The menu",
    body: "The ⋮ menu (top right) lists your subscription status and every connected device, and lets you sign out or delete your DoorCheck data. Add or remove cameras, or manage your plan, in Ring My Apps in the Ring app.",
  },
];

let closeTutorial = null; // takes an open tutorial off the page

function maybeShowTutorial() {
  let seen = false;
  try {
    seen = localStorage.getItem(TUTORIAL_SEEN_KEY) === "1";
  } catch {
    /* localStorage unavailable - just show it */
  }
  if (!seen) showTutorial();
}

function markTutorialSeen() {
  try {
    localStorage.setItem(TUTORIAL_SEEN_KEY, "1");
  } catch {
    /* ignore */
  }
}

function showTutorial() {
  // Remove any existing instance first (e.g. replay while one is open).
  closeTutorial?.();

  // A modal <dialog> keeps the focus inside, closes on Escape, and gives the
  // focus back when it's done.
  let step = 0;
  const dialog = document.createElement("dialog");
  dialog.className = "tutorial";
  dialog.setAttribute("aria-labelledby", "tutorialTitle");
  document.body.appendChild(dialog);

  const remove = () => {
    closeTutorial = null;
    dialog.close();
    dialog.remove();
  };
  const close = () => {
    markTutorialSeen();
    remove();
  };
  closeTutorial = remove;

  const next = () => {
    if (step < TUTORIAL_STEPS.length - 1) { step++; paint(); }
    else close();
  };
  const prev = () => {
    if (step > 0) { step--; paint(); }
  };

  function paint() {
    const s = TUTORIAL_STEPS[step];
    const isLast = step === TUTORIAL_STEPS.length - 1;
    dialog.innerHTML = `
      <div class="tutorial-card">
        <div class="tut-top">
          <span>Step ${step + 1} of ${TUTORIAL_STEPS.length}</span>
          <button class="tut-skip ghost" type="button">Skip</button>
        </div>
        <h2 id="tutorialTitle" tabindex="-1">${escapeHtml(s.title)}</h2>
        <p>${escapeHtml(s.body)}</p>
        <div class="tut-actions">
          <button class="tut-back ghost" type="button" ${step === 0 ? "disabled" : ""}>Back</button>
          <button class="tut-next" type="button">${isLast ? "Got it" : "Next"}</button>
        </div>
      </div>`;
    dialog.querySelector(".tut-skip").addEventListener("click", close);
    dialog.querySelector(".tut-back").addEventListener("click", prev);
    dialog.querySelector(".tut-next").addEventListener("click", next);
    dialog.querySelector("h2").focus(); // so each step is read out
  }

  dialog.addEventListener("cancel", (e) => {
    e.preventDefault();
    close();
  });
  // Clicking the backdrop (outside the card) skips the tutorial.
  dialog.addEventListener("click", (e) => {
    if (e.target === dialog) close();
  });

  dialog.showModal();
  paint();
}

// ── Top-right dropdown menu ─────────────────────────────────────────────────

let stopMenu = null; // drops the menu's listeners on the whole page
let closeMenu = null;

function wireMenu() {
  stopMenu?.abort();
  stopMenu = new AbortController();
  const { signal } = stopMenu;
  const menu = document.getElementById("menu");
  const btn = document.getElementById("menuBtn");
  const panel = document.getElementById("menuPanel");

  const close = () => {
    panel.hidden = true;
    btn.setAttribute("aria-expanded", "false");
  };
  closeMenu = close;
  btn.addEventListener("click", (e) => {
    e.stopPropagation();
    const open = panel.hidden;
    panel.hidden = !open;
    btn.setAttribute("aria-expanded", String(open));
  });
  document.addEventListener("click", (e) => {
    if (!menu.contains(e.target)) close();
  }, { signal });
  menu.addEventListener("focusout", ({ relatedTarget }) => {
    if (relatedTarget && !menu.contains(relatedTarget)) close();
  });
  // Keyboard: Escape closes the menu and returns focus to the button.
  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape" && !panel.hidden) { close(); btn.focus(); }
  }, { signal });

  document.getElementById("household").addEventListener("click", () => {
    window.location.hash = "/setup";
  });
  document.getElementById("visitorsMenu").addEventListener("click", () => {
    window.location.hash = "/visitors";
  });
  document.getElementById("familyMenu").addEventListener("click", () => {
    window.location.hash = "/family";
  });
  document.getElementById("doorCardMenu").addEventListener("click", () => {
    window.location.hash = "/door-card";
  });

  // Replayable Help (Ring UX guide): re-open the tutorial on demand.
  document.getElementById("showTutorial").addEventListener("click", () => {
    close();
    btn.focus(); // where the focus returns afterwards
    showTutorial();
  });

  document.getElementById("signout").addEventListener("click", async () => {
    await stopAllStreams();
    await logout();
    window.location.hash = "/";
    render({ moved: true });
  });

  // Data deletion (Ring UX guide: in-app account & data deletion).
  document.getElementById("deleteAccount").addEventListener("click", async () => {
    // Say exactly what is (and isn't) deleted. One-way-linked apps can't revoke
    // Ring access themselves, so point to Ring My Apps for that step.
    const ok = window.confirm(
      "Delete your DoorCheck account?\n\n" +
      "This permanently deletes everything DoorCheck stores about you: your Ring sign-in " +
      "tokens, your DoorCheck account, your household and family details, visits and photos, and any pending sign-in code. Your Ring account, " +
      "devices, and recordings aren't affected. This can't be undone.\n\n" +
      "To also end DoorCheck's access to your cameras, remove DoorCheck in Ring My Apps " +
      "in the Ring app."
    );
    if (!ok) return;
    try {
      await deleteAccount();
      await stopAllStreams();
      await logout();
      alert(
        "Your DoorCheck account has been deleted.\n\n" +
        "To end DoorCheck's access to your cameras, remove DoorCheck in Ring My Apps in the Ring app."
      );
      window.location.hash = "/";
      render({ moved: true });
    } catch (err) {
      alert(
        "We couldn't finish deleting your DoorCheck account. Please try again in a few minutes.\n\n" +
        "If it keeps happening, remove DoorCheck in Ring My Apps in the Ring app, which also deletes your DoorCheck data."
      );
    }
  });
}

// Render the device list inside the dropdown: the device's product image (from
// Ring's device discovery API `image_url`) + name + status dot, one row per lens.
// Falls back to a camera icon if the device has no image_url or it fails to load.
function renderDeviceList(devices) {
  const list = document.getElementById("deviceList");
  if (!list) return;
  if (!devices.length) {
    list.innerHTML = `<li class="device-empty">No devices</li>`;
    return;
  }

  const rows = [];
  for (const device of orderDevices(devices)) {
    const lenses = device.isMultiCamera
      ? device.components.map((l) => ({ label: `${device.name} · ${l.name}`, componentId: l.componentId }))
      : [{ label: device.name, componentId: undefined }];
    for (const lens of lenses) {
      const key = lens.componentId !== undefined && lens.componentId !== null
        ? `${device.id}__${lens.componentId}`
        : device.id;
      const online = device.online !== false;
      // Show EITHER the product image OR the camera icon - never both. When a
      // device has an image_url we render the <img> and keep the icon hidden;
      // if the image fails to load (error listener below) we reveal the icon.
      const thumbInner = device.imageUrl
        ? `<img class="device-img" src="${escapeHtml(device.imageUrl)}" alt="" loading="lazy" />` +
          `<span class="device-icon-wrap" hidden>${cameraSvg()}</span>`
        : cameraSvg();
      rows.push(`
        <li><button type="button" class="device-row" data-key="${escapeHtml(key)}">
          <span class="device-thumb">${thumbInner}</span>
          <span class="device-name">${escapeHtml(lens.label)}</span>
          <span class="device-status">
            <span class="dot ${online ? "on" : "off"}"></span>
            <span class="device-state">${online ? "online" : "offline"}</span>
          </span>
        </button></li>`);
    }
  }
  list.innerHTML = rows.join("");

  // If a product image fails to load, hide it and reveal the icon fallback.
  list.querySelectorAll(".device-img").forEach((img) => {
    img.addEventListener("error", () => {
      img.hidden = true;
      const iconWrap = img.parentNode.querySelector(".device-icon-wrap");
      if (iconWrap) iconWrap.hidden = false;
    });
  });

  // Selecting a device goes to its tile and briefly highlights it.
  list.querySelectorAll(".device-row").forEach((row) => {
    row.addEventListener("click", () => {
      const tile = document.querySelector(`.tile[data-key="${CSS.escape(row.dataset.key)}"]`);
      if (tile) {
        const still = matchMedia("(prefers-reduced-motion: reduce)").matches;
        tile.classList.add("flash");
        closeMenu();
        tile.focus({ preventScroll: true });
        tile.scrollIntoView({ behavior: still ? "auto" : "smooth", block: "center" });
        setTimeout(() => tile.classList.remove("flash"), 1200);
      }
    });
  });
}

function cameraSvg() {
  return `<svg class="device-icon" aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M23 7l-7 5 7 5V7z"/><rect x="1" y="5" width="15" height="14" rx="2" ry="2"/></svg>`;
}

// Load the user's subscription/trial status (Subscriptions Query API) and show
// a summary in the dropdown. Non-blocking: the grid renders regardless.
async function loadPlan() {
  const run = latestRender;
  const plan = await fetchSubscription();
  if (run !== latestRender) return;
  renderSubscription(plan);
  if (plan && plan.state !== "UNKNOWN") showPlanBanner(plan); // otherwise keep what we knew
}

const planBanner = document.getElementById("planBanner");

/** Says DoorCheck is paused, above any signed-in page. Without a plan argument, takes it away. */
function showPlanBanner(plan) {
  const text = !plan?.paused
    ? ""
    : "DoorCheck is paused, so nobody is alerted when someone rings. " +
      (plan.state === "OTHER_HOME"
        ? "Your plan is for a different home. Add one for this home in the Ring Appstore, in the Ring app."
        : "There's no active DoorCheck plan. Check in the Ring app that your Ring plan is active, then subscribe to DoorCheck in the Ring Appstore.");
  // The element is always there, empty, so screen readers announce the change.
  if (planBanner.textContent !== text) planBanner.innerHTML = text && `<p>${escapeHtml(text)}</p>`;
}

// They may be coming back from subscribing in the Ring app.
document.addEventListener("visibilitychange", () => {
  if (!document.hidden && planBanner.textContent) loadPlan();
});

// What the menu says about each state: [dot, label, detail, hint]. Ring doesn't
// say whether a plan has been cancelled, so an active one is "paid through". An
// ended one can still have a later date, from before it was cut short.
// Plans are bought, managed, and cancelled in the Ring app, never here.
function planText({ state, until }) {
  const date = until && formatDate(until);
  const on = date ? ` on ${date}` : "";
  const ended = until && Date.parse(until) <= Date.now() ? date : "";
  const subscribe = "Subscribe to DoorCheck in the Ring Appstore, in the Ring app.";
  switch (state) {
    case "PAID":
      return ["on", "Active", date ? `Paid through ${date}` : "Paid plan",
        "It renews then, unless you've cancelled it in the Ring app, under My Apps. After you cancel, DoorCheck works until the end of the month you've paid for."];
    case "TRIAL": {
      const days = until ? daysUntil(until) : null;
      return ["on", "Free trial", days == null ? "Active" : days > 0 ? `${days} day${days === 1 ? "" : "s"} left` : "Ends today",
        `It becomes a paid plan${on}, unless you cancel before then in the Ring app, under My Apps. If you cancel, DoorCheck stops right away.`];
    }
    case "OTHER_HOME":
      return ["off", "Different home", "Your plan doesn't cover this doorbell", "Each home needs its own plan. Add one for this home in the Ring Appstore, in the Ring app."];
    case "PAID_ENDED":
      return ["off", "Ended", ended ? `Plan ended ${ended}` : "Your plan has ended", subscribe];
    case "TRIAL_ENDED":
      return ["off", "Trial ended", ended ? `Ended ${ended}` : "Your free trial has ended", subscribe];
    default:
      return ["off", "No plan", "No subscription or free trial", subscribe];
  }
}

function renderSubscription(plan) {
  const el = document.getElementById("subStatus");
  if (!el) return;
  if (!plan || plan.state === "UNKNOWN") {
    el.innerHTML = `<span class="sub-muted">Status unavailable</span>`;
    return;
  }
  const [dot, label, detail, hint] = planText(plan);
  el.innerHTML = `${subRow(dot, label, detail)}<p class="sub-hint">${escapeHtml(hint)}</p>`;
}

// Short, locale-aware date such as "Dec 4, 2026".
function formatDate(iso) {
  const d = new Date(iso);
  if (!Number.isFinite(d.getTime())) return "";
  return d.toLocaleDateString(undefined, { year: "numeric", month: "short", day: "numeric" });
}

function subRow(dot, label, detail) {
  return `<div class="sub-row">
    <span class="device-status"><span class="dot ${dot}"></span><span class="device-state">${escapeHtml(label)}</span></span>
    <span class="sub-detail">${escapeHtml(detail)}</span>
  </div>`;
}

// Whole days from now until an ISO 8601 date (floored, never negative-rounded).
function daysUntil(iso) {
  const ms = new Date(iso).getTime() - Date.now();
  if (!Number.isFinite(ms)) return null;
  return Math.max(0, Math.ceil(ms / 86400000));
}

async function stopAllStreams() {
  const handles = [...active.values()];
  active.clear();
  await Promise.all(handles.map((h) => h.stop().catch(() => {})));
}

window.addEventListener("beforeunload", () => {
  // Best effort: close Ring sessions when the tab closes.
  active.forEach((h) => h.stop());
});
