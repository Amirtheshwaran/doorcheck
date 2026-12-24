// Copyright (c) 2026 Amazon
// SPDX-License-Identifier: MIT-0

import { fetchSession, logout, linkAccount, sendCode, verifyCode, fetchDevices, fetchSubscription, fetchHome } from "./api.js";
import { dotClass, onlineLabel, orderDevices } from "./devices.js";
import { MENU, renderDeviceList, stopMenu, wireMenu } from "./homeMenu.js";
import { planHtml } from "./planText.js";
import { closeTutorial, maybeShowTutorial } from "./tutorial.js";
import { addTile, stopAllStreams } from "./videoTile.js";
import { escapeHtml } from "./html.js";
import { renderVisitPage } from "./visitPage.js";
import { renderSetupPage } from "./setupPage.js";
import { renderFamilyPage } from "./familyPage.js";
import { renderDoorCardPage } from "./doorCardPage.js";
import { forgetEverything, setUpHome } from "./homePage.js";
import { forgetChoices } from "./alertChoices.js";
import { renderPastVisitsPage } from "./pastVisitsPage.js";
import { renderSettingsPage } from "./settingsPage.js";
import { renderTestRingPage } from "./testRingPage.js";
import { formatMoment, renderVisitorsPage } from "./visitorsPage.js";
import { renderConfirmEmailPage, renderJoinPage, renderStopSummaryPage } from "./joinPage.js";
import { renderNotifyPage } from "./notifyPage.js";
import { renderEchoTestPage } from "./echoTestPage.js";

// Minimal hash router: #/ (Home), #/test-ring, #/link, #/link-expired, #/visit (family
// alert links), #/setup (household details), #/family (members and alert order),
// #/join (invitations), #/confirm-email, #/stop-summary, #/notify (notification setup links),
// #/test/echo (staging only).
const app = document.getElementById("app");
let leavePage = null; // stops the current page's timers, if it has any
let latestRender = 0;
let justLinked = null; // the devices Ring shared, when they come from the linking confirmation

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
async function render({ moved = false, sessionEnded = false } = {}) {
  // The address can change while this waits. Only the newest call may draw.
  const run = ++latestRender;
  leavePage?.();
  leavePage = null;
  closeTutorial?.();
  stopMenu?.abort();
  await stopAllStreams();
  if (run !== latestRender) return;
  const { path, params } = parseHash();
  showLinkedBanner();

  if (["/link", "/link-expired", "/visit", "/notify", "/join", "/confirm-email", "/stop-summary", "/test/echo"].includes(path)) showPlanBanner();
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
  if (path === "/stop-summary") {
    leavePage = renderStopSummaryPage(app, params.get("t") || "");
    return;
  }
  if (path === "/test/echo") {
    leavePage = renderEchoTestPage(app);
    return;
  }
  // Auth state lives in an httpOnly cookie we can't read, so ask the server.
  let session;
  try {
    session = await fetchSession();
  } catch {
    if (run === latestRender) renderOffline(moved);
    return;
  }
  if (run !== latestRender) return;
  if (!session?.authenticated) {
    showPlanBanner();
    lastPlan = null; // the next person to sign in may have one
    forgetChoices(); // and makes their own
  }
  // renderGrid does this for the dashboard.
  else if (["/setup", "/family", "/door-card", "/visitors", "/test-ring", "/past-visits", "/settings"].includes(path)) loadPlan();
  const linked = session?.authenticated ? justLinked : null;
  justLinked = null;
  showLinkedBanner(linked, path);
  if (session?.authenticated && path === "/setup") {
    leavePage = renderSetupPage(app, { isPaused: () => Boolean(lastPlan?.paused) });
    if (linked) maybeShowTutorial();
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
  if (session?.authenticated && path === "/test-ring") {
    leavePage = renderTestRingPage(app, { isPaused: () => Boolean(lastPlan?.paused) });
    return;
  }
  if (session?.authenticated && path === "/past-visits") {
    leavePage = renderPastVisitsPage(app);
    return;
  }
  if (session?.authenticated && path === "/settings") {
    leavePage = renderSettingsPage(app, { showPlan: renderSubscription, reloadPlan: loadPlan, onSignOut: signOut, onDeleted: forgetAccount, goHome });
    return;
  }
  if (session?.authenticated) renderGrid();
  else renderWelcome({ sessionEnded });
  // Say why the page changed, rather than what DoorCheck is.
  const why = document.getElementById("sessionEnded");
  if (why) why.focus();
  else if (moved) focusHeading();
}

function goHome() {
  window.location.hash = "/";
  render({ moved: true });
}

async function signOut() {
  await logout();
  goHome();
}

/** After the account is deleted. The session is no use anymore, so it's fine if this can't end it. */
async function forgetAccount() {
  forgetEverything();
  forgetChoices();
  showPlanBanner();
  lastPlan = null;
  await logout().catch(() => {});
}

const focusHeading = () => app.querySelector("h2").focus();

// Couldn't reach DoorCheck, so we don't know who's signed in.
function renderOffline(moved) {
  app.innerHTML = `
    <header class="topbar"><h1>DoorCheck</h1></header>
    <main class="center"><div class="card">
      <h2 tabindex="-1">Can't reach DoorCheck</h2>
      <p role="alert">This device may be offline. Check your internet connection, then try again. Alerts still go to anyone who's online.</p>
      <button id="retryPage" type="button">Try again</button>
    </div></main>`;
  document.getElementById("retryPage").addEventListener("click", () => render({ moved: true }));
  const back = () => render();
  window.addEventListener("online", back);
  leavePage = () => window.removeEventListener("online", back);
  if (moved) focusHeading();
}

// Signed out: what DoorCheck is and how to add it, then passwordless
// email-code sign-in for people who already have. Accounts are only made by
// linking from the Ring app, so there's no sign-up form.
function renderWelcome({ sessionEnded = false } = {}) {
  app.innerHTML = `
    <header class="topbar"><h1>DoorCheck</h1></header>
    <main class="center stack">
      <div class="card">
        <h2 tabindex="-1">Help your parent answer the door safely</h2>
        <p>When someone rings your parent's Ring doorbell and nobody's expected, DoorCheck alerts your family.
           You see who's there and say if it's OK to open. Then you call your parent. <a href="/about">See how it works</a>.</p>
        <button type="button" id="haveAccount" class="ghost">I already have an account</button>
        <h3>Create your account</h3>
        <ol class="plain-list">
          <li>In the Ring app, go to the Ring Appstore and select DoorCheck.</li>
          <li>Choose the doorbell at your parent's home and confirm.</li>
          <li>Ring brings you back here, and your account is ready. There's no password to make up.</li>
        </ol>
        <h3>What linking shares</h3>
        <p>DoorCheck gets your Ring email address, and rings, motion, photos, and live video from the devices you choose.
           It never tries to recognize who's at the door. You can stop sharing at any time in the Ring app, under My Apps.</p>
        <p>DoorCheck isn't an emergency service. If you feel unsafe, call 911.</p>
      </div>
      <div class="card">
        <h2>Sign in</h2>
        ${sessionEnded ? `<p id="sessionEnded" tabindex="-1"><strong>You've been signed out. Sign in again to see your home.</strong></p>` : ""}
        <p>DoorCheck has its own sign-in, separate from the Ring app. Enter the email on your linked Ring account and we'll send you a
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
      </div>
    </main>`;

  const emailForm = document.getElementById("emailForm");
  const codeForm = document.getElementById("codeForm");
  const errorEl = document.getElementById("loginError");
  let email = "";
  document.getElementById("haveAccount").addEventListener("click", () => document.getElementById("email").focus());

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
      if (!["/setup", "/family", "/visitors", "/door-card", "/test-ring", "/past-visits", "/settings"].includes(parseHash().path)) window.location.hash = "/";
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
  const linked = (await fetchSession().catch(() => null))?.authenticated;
  if (run !== latestRender) return;
  const title = linked ? "Already linked" : "Link expired";
  const body = linked
    ? "Your Ring account is already connected to DoorCheck. This link was already used or has expired, so there's nothing more to do."
    : "This account-link request has expired. If you've already connected DoorCheck, go to Home to sign in. " +
      "Otherwise, open the Ring app, go to the Ring Appstore, and select DoorCheck again.";
  app.innerHTML = `
    <header class="topbar"><h1>DoorCheck</h1></header>
    <main class="center"><div class="card">
      <h2>${escapeHtml(title)}</h2>
      <p>${escapeHtml(body)}</p>
      <button id="goDashboard" type="button">Go to Home</button>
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
        <p id="linkStatus" role="status">Creating your DoorCheck account and connecting your devices. This only takes a moment.</p>
        <p id="linkError" class="error" role="alert"></p>
        <div id="linkRetry" style="display:none">
          <button id="retry" type="button">Try again</button>
        </div>
        <div id="linkDashboard" style="display:none">
          <button id="openDashboard" type="button">Go to Home</button>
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
    statusEl.textContent = "Creating your DoorCheck account and connecting your devices. This only takes a moment.";
    if (!nonce || !time) {
      statusEl.textContent = "";
      heading.textContent = "Couldn't link your account";
      errorEl.textContent = "This link is missing information. Please start again from the Ring app.";
      return;
    }
    try {
      const result = await linkAccount(nonce, time);
      forgetChoices(); // someone else may have used this browser before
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
      if (err.code === "link_not_found" && (await fetchSession().catch(() => null))?.authenticated) {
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
      return "This link has expired or was already used. To connect your doorbell, open the " +
        "Ring app, go to the Ring Appstore, and select DoorCheck again.";
    case "no_email":
      return "Ring didn't give us an email address for your account, and DoorCheck needs one. Check your email " +
        "in the Ring app, then add DoorCheck again from the Ring Appstore.";
    case "link_incomplete":
      return "This link is missing information. Please start again from the Ring app.";
    default:
      return "We couldn't finish connecting your devices. Check your internet connection and " +
        "try again. If it keeps happening, start again from the Ring app.";
  }
}

// In case Ring doesn't list the devices of an account that was just linked right away.
const DEVICE_TRIES = 8;
const DEVICE_WAIT_MS = 1500;

// Account-linking confirmation screen (Ring UX guide: "Account linking
// confirmation"). Lists connected devices + status, says what happens next, and
// leads on to setup.
async function renderLinkConfirmation(email) {
  const run = latestRender;
  const loadDevices = () => fetchDevices().catch(() => null);
  // Show the confirmation even if these aren't ready yet.
  let [devices, home, plan] = await Promise.all([
    Promise.race([loadDevices(), new Promise((resolve) => setTimeout(resolve, DEVICE_WAIT_MS))]),
    fetchHome().catch(() => undefined), // already set up, if they're linking again
    fetchSubscription(),
  ]);
  if (run !== latestRender) return;

  app.innerHTML = `
    <header class="topbar"><h1>DoorCheck</h1></header>
    <main class="center">
      <div class="card">
        <div class="confirm-check" aria-hidden="true">
          <svg viewBox="0 0 24 24" width="30" height="30" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"><path d="M20 6L9 17l-5-5"/></svg>
        </div>
        <h2 tabindex="-1">Account linked</h2>
        <p>Your Ring account is now connected to DoorCheck. Your DoorCheck account uses your Ring email, <strong>${escapeHtml(email)}</strong>.</p>
        <h3>Connected devices</h3>
        <div id="linkedDevices" aria-live="polite"></div>
        <h3>What happens next</h3>
        <div id="linkedNext" aria-live="polite"></div>
        <p>DoorCheck isn't an emergency service. If you feel unsafe, call 911.</p>
        <div class="confirm-next">
          ${home === null ? `<button id="setUp" type="button">Set up DoorCheck</button>` : ""}
          <button id="toHome" type="button" ${home === null ? `class="ghost"` : ""}>Go to Home</button>
        </div>
      </div>
    </main>`;

  const goTo = (path) => () => {
    justLinked = devices ?? [];
    window.location.hash = path;
  };
  document.getElementById("setUp")?.addEventListener("click", goTo("/setup"));
  document.getElementById("toHome").addEventListener("click", goTo("/"));

  function draw(searching) {
    document.getElementById("linkedDevices").innerHTML = linkedDevicesHtml(devices, searching);
    document.getElementById("linkedNext").innerHTML = home
      ? `<p>${escapeHtml(searching ? "Your details are still saved." : relinkedText(home, devices, plan))}</p>`
      : home === undefined
        ? "<p>Go to Home to check that everything is set up.</p>"
        : `<ol class="plain-list">
            <li>Tell us whose door it is and pick the doorbell. It takes about two minutes.</li>
            <li>${plan?.paused ? "Subscribe to DoorCheck in the Ring Appstore, in the Ring app. Alerts start once your plan is active." : "Alerts start as soon as you save."}</li>
          </ol>`;
  }
  draw(!devices?.length);
  focusHeading();

  for (let i = 1; !devices?.length && i <= DEVICE_TRIES; i++) {
    await new Promise((resolve) => setTimeout(resolve, DEVICE_WAIT_MS));
    if (run !== latestRender) return;
    devices = await loadDevices();
    if (run !== latestRender) return;
    if (devices?.length || i === DEVICE_TRIES) draw(false);
  }
}

function linkedDevicesHtml(devices, searching) {
  if (searching) return "<p>Looking for your devices…</p>";
  if (!devices) return "<p>We couldn't load your devices. They're listed on Home once Ring answers.</p>";
  if (!devices.length) return "<p>No devices are shared yet. To share your doorbell, open the Ring app, go to My Apps, and select DoorCheck.</p>";
  const rows = devices.map((d) => `<li class="confirm-device">
      <span class="confirm-device-name">${escapeHtml(d.name)}</span>
      <span class="device-status">
        <span class="${dotClass(d)}"></span>
        <span class="device-state">${onlineLabel(d)}</span>
      </span>
    </li>`);
  return `<ul class="confirm-device-list">${rows.join("")}</ul>
    ${devices.length > 1 ? "<p>Ring charges for each doorbell and camera you share with DoorCheck. To pay for one, share only the doorbell. You can change this in the Ring app, under My Apps.</p>" : ""}`;
}

// What to expect after linking again. Only promise alerts if they can work.
function relinkedText({ doorbells, pausedUntil, timeZone, reachable }, devices, plan) {
  const saved = "Your details are still saved.";
  if (plan?.paused) return `${saved} DoorCheck is paused because there's no active plan for this home, so nobody is alerted yet.`;
  if (!devices || !plan) return `${saved} Go to Home to check that everything works.`;
  const names = (list) => new Intl.ListFormat("en-US").format(list.map((d) => d.name));
  const lost = doorbells.filter((d) => !devices.some(({ id }) => id === d.id));
  if (lost.length) return `${saved} But ${names(lost)} isn't shared with DoorCheck now, so it won't raise alerts. To share it, open the Ring app and go to My Apps.`;
  const offline = devices.filter((d) => d.online === false && doorbells.some(({ id }) => id === d.id));
  if (offline.length) return `${saved} Alerts work again once ${names(offline)} is back online.`;
  if (!reachable) return `${saved} But DoorCheck has no way to reach you. Go to Home and turn on notifications.`;
  if (pausedUntil) return `${saved} Alerts are still paused until ${formatMoment(pausedUntil, timeZone)}.`;
  return `${saved} Alerts work again from the next ring.`;
}

// The Home page: today at the door, and live video from the shared cameras.
async function renderGrid() {
  app.innerHTML = `
    <header class="topbar">
      <h1>DoorCheck</h1>
      ${MENU}
    </header>
    <main>
      <h2 tabindex="-1">Home</h2>
      <div id="notices" role="status"></div>
      <div id="info" class="panels"></div>
      <div class="wall-head">
        <h3>Live video</h3>
        <div id="status" class="status" role="status">Loading cameras…</div>
        <button id="wallToggle" type="button" class="ghost" hidden>Stop all video</button>
      </div>
      <p id="tileNews" class="sr-only" role="status"></p>
      <div id="grid" class="grid"></div>
    </main>`;

  wireMenu();
  loadPlan();
  // The tutorial shows once, on the first visit (replay via the menu).
  const home = setUpHome({
    notices: document.getElementById("notices"),
    info: document.getElementById("info"),
    onFirst: maybeShowTutorial,
    isPaused: () => Boolean(lastPlan?.paused),
    onSignedOut: () => render({ moved: true, sessionEnded: true }),
    onReturn: async () => {
      fetchSession().catch(() => {}); // stay signed in while this page is in use
      if (known === undefined) return; // still loading
      const run = latestRender;
      const latest = await fetchDevices().catch((err) => err);
      const now = summary(latest);
      // A passing problem isn't worth losing the video for.
      if (run !== latestRender || now === "error") return;
      if (now !== known) render({ moved: app.contains(document.activeElement) });
      else if (Array.isArray(latest)) updateOnline(latest);
    },
  });
  // The devices this page shows, to spot changes made in the Ring app.
  let known;
  const summary = (result) =>
    Array.isArray(result)
      ? JSON.stringify(result.map(({ id, name }) => [id, name]).sort())
      : result.code === "relink_required" ? "unlinked" : "error";
  let updateOnline = () => {};
  app.addEventListener("plan", home.redraw);
  leavePage = () => {
    home.stop();
    app.removeEventListener("plan", home.redraw);
  };

  const statusEl = document.getElementById("status");
  const grid = document.getElementById("grid");

  let devices;
  try {
    devices = await fetchDevices();
    known = summary(devices);
  } catch (err) {
    known = summary(err);
    if (err.code === "relink_required") {
      home.showUnlinked();
      // LINK ENDED - DoorCheck can no longer reach this customer's cameras
      // (removed in Ring My Apps, or the link expired after ~30 days unused).
      // Retrying won't help; explain why and where to fix it.
      statusEl.textContent = "";
      renderDeviceList([]);
      grid.innerHTML = `
        <div class="empty-state">
          <svg aria-hidden="true" viewBox="0 0 24 24" width="40" height="40" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"><path d="M10 13a5 5 0 0 0 7.54.54l3-3a5 5 0 0 0-7.07-7.07l-1.72 1.71"/><path d="M14 11a5 5 0 0 0-7.54-.54l-3 3a5 5 0 0 0 7.07 7.07l1.71-1.71"/><line x1="2" y1="2" x2="22" y2="22"/></svg>
          <h3>Reconnect DoorCheck to Ring</h3>
          <p>DoorCheck can't reach your Ring devices anymore, so nobody is alerted when someone rings. This happens when DoorCheck is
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
      render({ moved: true });
    });
    return;
  }

  home.showDevices(devices);

  if (!devices.length) {
    // NO DEVICES - the load succeeded, the account simply has no shared cameras.
    statusEl.textContent = "";
    renderDeviceList([]);
    grid.innerHTML = `
      <div class="empty-state">
        <svg aria-hidden="true" viewBox="0 0 24 24" width="40" height="40" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"><path d="M23 7l-7 5 7 5V7z"/><rect x="1" y="5" width="15" height="14" rx="2" ry="2"/></svg>
        <h3>No Ring devices connected yet</h3>
        <p>DoorCheck needs a Ring doorbell to work. To share one, open the Ring app, go to
           My Apps, select DoorCheck, and add the doorbell. Then come back to this page.</p>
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

  // Video only starts when someone asks for it. It uses up a camera's battery,
  // and most visits to this page aren't to watch. Each tile looks after itself.
  const wall = [];
  const toggle = document.getElementById("wallToggle");
  const anyRunning = () => wall.some((tile) => tile.isRunning());
  const nameToggle = () => {
    toggle.textContent = anyRunning() ? "Stop all video" : "Start all video";
    // Nothing to start while every camera is offline. Don't hide it from under the focus.
    toggle.hidden = wall.every((tile) => tile.isOffline()) && document.activeElement !== toggle;
  };
  toggle.addEventListener("click", () => {
    const stopping = anyRunning();
    let started = 0;
    for (const tile of wall) {
      if (tile.isRunning() !== stopping || (tile.isOffline() && !stopping)) continue;
      if (stopping) tile.stop();
      else tile.start(started++ * STAGGER_MS);
    }
  });

  // Elite 360: one tile per lens, each its own WHEP session via component_id.
  const lensesOf = (device) =>
    device.isMultiCamera
      ? device.components.map((lens) => [`${device.name} · ${lens.name}`, lens.componentId])
      : [[device.name, undefined]];
  const views = devices.flatMap((device) => lensesOf(device).map(([label, componentId]) => ({ id: device.id, label, componentId })));
  const drawnFor = latestRender;
  const isCurrent = () => drawnFor === latestRender;
  views.forEach(({ id, label, componentId }) => {
    wall.push(addTile(grid, devices.find((d) => d.id === id), label, componentId, { onChange: nameToggle, isCurrent }));
  });
  nameToggle();

  // Cameras went offline or came back. Leave the other videos as they are.
  updateOnline = (latest) => {
    home.showDevices(latest);
    const find = (list, id) => list.find((d) => d.id === id);
    const changed = views.filter(({ id }) => find(latest, id).online !== find(devices, id).online);
    if (!changed.length) return;
    for (const view of changed) {
      const i = views.indexOf(view);
      const tile = grid.children[i];
      const device = find(latest, view.id);
      tile.querySelector(".dot").className = dotClass(device);
      tile.querySelector(".device-state").textContent = onlineLabel(device);
      tile.setAttribute("aria-label", `${view.label} - ${onlineLabel(device).toLowerCase()}`);
      wall[i].setOnline(device.online);
    }
    devices = orderDevices(latest);
    renderDeviceList(devices);
    nameToggle();
    if (linkedBanner.textContent) showLinkedBanner(devices, "/");
  };
}

// Starting many cameras at the exact same instant can trip Ring's rate limit.
const STAGGER_MS = 120;

// Load the user's subscription/trial status (Subscriptions Query API) and show
// a summary in the dropdown. Non-blocking: the grid renders regardless.
async function loadPlan() {
  const run = latestRender;
  latestAnswer = {};
  const plan = await fetchSubscription();
  if (run !== latestRender) return;
  latestAnswer = { plan, run };
  renderSubscription();
  if (!plan || plan.state === "UNKNOWN") return; // keep what we knew
  showPlanBanner(plan);
  lastPlan = plan;
  app.dispatchEvent(new Event("plan"));
}

let lastPlan = null;
let latestAnswer = {}; // what loadPlan got, and for which page

const linkedBanner = document.getElementById("linkedBanner");

/** Says the link worked, and what it connected, on the first page after the confirmation. */
function showLinkedBanner(devices, path) {
  if (!devices) {
    linkedBanner.innerHTML = linkedBanner.dataset.html = "";
    return;
  }
  const names = devices.map((d) => `${d.name} (${onlineLabel(d).toLowerCase()})`);
  const connected = names.length ? ` Connected devices: ${new Intl.ListFormat("en-US").format(names)}.` : "";
  const html = `<p><strong>Account linked.</strong>${escapeHtml(connected)}${path === "/" ? "" : ` <a href="#/">Go to Home</a>`}</p>`;
  if (linkedBanner.dataset.html === html) return; // or screen readers would say it again
  linkedBanner.dataset.html = html;
  linkedBanner.innerHTML = html;
}

const planBanner = document.getElementById("planBanner");

/** Says DoorCheck is paused, above any signed-in page. Without a plan argument, takes it away. */
function showPlanBanner(plan) {
  const text = !plan?.paused
    ? ""
    : "DoorCheck is paused, so nobody is alerted when someone rings. " +
      (plan.state === "OTHER_HOME"
        ? "Your plan is for a different home. Add this doorbell to it in the Ring Appstore, in the Ring app."
        : "There's no active DoorCheck plan. Check in the Ring app that your Ring plan is active, then subscribe to DoorCheck in the Ring Appstore.");
  // The element is always there, empty, so screen readers announce the change.
  if (planBanner.textContent !== text) planBanner.innerHTML = text && `<p>${escapeHtml(text)}</p>`;
}

// They may be coming back from subscribing in the Ring app.
document.addEventListener("visibilitychange", () => {
  if (!document.hidden && planBanner.textContent) loadPlan();
});

/** Fill in the plan, in the menu or on the Settings page, if it has loaded for this page. */
function renderSubscription() {
  const el = document.getElementById("subStatus");
  const { plan, run } = latestAnswer;
  if (!el || run !== latestRender) return;
  if (!plan || plan.state === "UNKNOWN") {
    el.innerHTML = `<span class="sub-muted">Status unavailable</span>`;
    return;
  }
  el.innerHTML = planHtml(plan);
}
