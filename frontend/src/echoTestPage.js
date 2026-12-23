import { emailTestSetupLink, fetchEchoMessages, ringTestDoorbell, setTestFamily } from "./api.js";
import { escapeHtml } from "./html.js";

const POLL_MS = 1500;
const LINK = /\/#\/visit\?t=\S+/;

/**
 * Staging only: a test doorbell. Lists the alerts each family member would get
 * and, for a home with an Echo, speaks what the Echo would say. Returns a function that stops it.
 */
export function renderEchoTestPage(app) {
  app.innerHTML = `
    <header class="topbar"><h1>Test doorbell</h1></header>
    <main class="echo-test">
      <div class="card">
        <h2>Ring as a visitor</h2>
        <label for="scenario">When someone rings, they are</label>
        <select id="scenario">
          <option value="unexpected">Not expected</option>
          <option value="expected">Expected (home aide)</option>
          <option value="paused">Ignored, alerts are paused</option>
          <option value="noPlan">Ignored, unless Ring says there's a plan</option>
        </select>
        <div class="answers">
          <button type="button" id="start">Start</button>
          <button type="button" id="ring" class="ghost" disabled>Ring the doorbell</button>
        </div>
        <p id="echoStatus" role="status">Select Start to use the made-up family.</p>
        <p id="actionError" class="error" role="alert"></p>
        <p id="echoError" class="error" role="status"></p>
      </div>
      <div class="card">
        <h2>Real alerts</h2>
        <p id="phones">Select Start first.</p>
        <label for="email">Maya's email, for alerts and her setup link</label>
        <input id="email" type="email" autocomplete="email" />
        <div class="answers">
          <button type="button" id="emailLink" class="ghost" disabled>Save and email Maya's setup link</button>
        </div>
        <p id="emailStatus" role="status"></p>
      </div>
      <section id="echo" hidden><h2>The Echo says</h2><ol id="spoken" class="messages"></ol></section>
      <section><h2>Family phones</h2><ol id="alerts" class="messages"></ol></section>
    </main>`;

  const $ = (id) => app.querySelector(`#${id}`);
  const seen = new Set();
  let listening = false;
  let caughtUp = false; // messages from before the page opened aren't spoken
  let familySaved = false;
  let emailLoaded = false; // until then, saving leaves the stored email alone
  let stopped = false;
  let timer;

  function speak(text) {
    const speech = new SpeechSynthesisUtterance(text);
    speech.lang = "en-US";
    window.speechSynthesis.speak(speech);
  }

  function add(message) {
    const item = document.createElement("li");
    const link = message.text.match(LINK)?.[0];
    const who = message.to === "parent" ? "" : `<strong>${escapeHtml(message.to)}:</strong> `;
    const time = new Date(message.at).toLocaleTimeString();
    item.innerHTML =
      `<span class="time">${escapeHtml(time)}</span> ${who}${escapeHtml(message.text.replace(LINK, "").trim())}` +
      (link ? ` <a href="${escapeHtml(link)}" target="_blank" rel="noopener">Open visit page</a>` : "");
    if (message.to === "parent") $("echo").hidden = false;
    $(message.to === "parent" ? "spoken" : "alerts").prepend(item);
  }

  async function poll() {
    try {
      const { messages, phones, email } = await fetchEchoMessages();
      if (stopped) return;
      if (phones && !$("phones").querySelector("a")) {
        $("phones").innerHTML =
          "Get alerts in this browser as " +
          phones
            .map((p) => `<a href="${escapeHtml(p.link)}" target="_blank" rel="noopener">${escapeHtml(p.name)}</a>`)
            .join(" or ") +
          ".";
      }
      if (!emailLoaded) $("email").value ||= email ?? "";
      emailLoaded = true;
      for (const message of messages) {
        if (seen.has(message.id)) continue;
        seen.add(message.id);
        add(message);
        if (listening && caughtUp && message.to === "parent") speak(message.text);
      }
      caughtUp = true;
      $("echoError").textContent = "";
    } catch (err) {
      if (stopped) return;
      if ($("echoError").textContent !== problem(err)) $("echoError").textContent = problem(err);
      if (err.status === 401 || err.status === 404) return;
    }
    timer = setTimeout(poll, POLL_MS);
  }

  // One save or press at a time, so a press always uses the scenario shown.
  async function run(action) {
    const from = document.activeElement;
    $("start").disabled = $("scenario").disabled = $("ring").disabled = $("emailLink").disabled = true;
    $("actionError").textContent = $("emailStatus").textContent = "";
    try {
      await action();
    } catch (err) {
      if (!stopped) $("actionError").textContent = problem(err);
    }
    if (stopped) return;
    $("scenario").disabled = false;
    $("start").disabled = listening && familySaved;
    $("ring").disabled = $("emailLink").disabled = !listening || !familySaved;
    // Disabling a button drops the focus.
    if (document.activeElement === document.body) (from.disabled ? $("ring") : from).focus();
  }

  async function saveFamily() {
    familySaved = false;
    const email = $("email").value.trim();
    try {
      await setTestFamily($("scenario").value, email || (emailLoaded ? null : undefined));
    } catch (err) {
      if (err.code !== "real_household") throw err;
      $("echoStatus").textContent = "Ready. Rings go to this account's own household.";
    }
    familySaved = true;
  }

  // Browsers only allow speech after a click, so listening starts with one.
  $("start").addEventListener("click", () => {
    listening = true;
    $("echoStatus").textContent = "Ready. Keep this tab open.";
    run(saveFamily);
  });
  $("scenario").addEventListener("change", () => listening && run(saveFamily));
  $("email").addEventListener("change", () => {
    if (!familySaved || $("email").value.trim() || !$("email").validity.valid) return;
    run(async () => {
      await saveFamily();
      if (!stopped) $("emailStatus").textContent = "Email removed.";
    });
  });
  $("emailLink").addEventListener("click", () =>
    run(async () => {
      if (!$("email").value.trim()) {
        $("emailStatus").textContent = "Enter Maya's email first.";
        $("email").focus();
        return;
      }
      if (!$("email").reportValidity()) return;
      await saveFamily();
      await emailTestSetupLink();
      if (!stopped) $("emailStatus").textContent = "Sent. Open the link on the phone that should get alerts.";
    })
  );
  $("ring").addEventListener("click", () => run(ringTestDoorbell));

  poll();
  return () => {
    stopped = true;
    clearTimeout(timer);
    window.speechSynthesis.cancel();
  };
}

function problem(err) {
  if (err.status === 401) return "Sign in from the dashboard first, then open this page again.";
  if (err.status === 404) return "This page only works on staging, with a linked Ring account.";
  if (err.code === "send_failed") return "The email didn't go out. On staging, the address has to be verified in Amazon SES.";
  if (err.code === "invalid_email") return "Check the email address.";
  return "Something went wrong. Try again in a moment.";
}
