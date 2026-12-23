import { fetchEchoMessages, ringTestDoorbell, setTestFamily } from "./api.js";
import { escapeHtml } from "./html.js";

const POLL_MS = 1500;
const LINK = /\/#\/visit\?t=\S+/;

/**
 * Staging only: a pretend Echo. Speaks what the parent's Echo would say and
 * lists the alerts each family member would get. Returns a function that stops it.
 */
export function renderEchoTestPage(app) {
  app.innerHTML = `
    <header class="topbar"><h1>Pretend Echo</h1></header>
    <main class="echo-test">
      <div class="card">
        <label for="scenario">When someone rings, they are</label>
        <select id="scenario">
          <option value="unexpected">Not expected</option>
          <option value="expected">Expected (home aide)</option>
          <option value="paused">Ignored, alerts are paused</option>
        </select>
        <div class="answers">
          <button type="button" id="start">Start listening</button>
          <button type="button" id="ring" class="ghost" disabled>Ring the doorbell</button>
        </div>
        <p id="echoStatus" role="status">Select Start listening to turn the voice on.</p>
        <p id="actionError" class="error" role="alert"></p>
        <p id="echoError" class="error" role="status"></p>
      </div>
      <section><h2>The Echo says</h2><ol id="spoken" class="messages"></ol></section>
      <section><h2>Family phones</h2><ol id="alerts" class="messages"></ol></section>
    </main>`;

  const $ = (id) => app.querySelector(`#${id}`);
  const seen = new Set();
  let listening = false;
  let caughtUp = false; // messages from before the page opened aren't spoken
  let familySaved = false;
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
    $(message.to === "parent" ? "spoken" : "alerts").prepend(item);
  }

  async function poll() {
    try {
      const { messages } = await fetchEchoMessages();
      if (stopped) return;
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
      $("echoError").textContent = problem(err);
      if (err.status === 401 || err.status === 404) return;
    }
    timer = setTimeout(poll, POLL_MS);
  }

  // One save or press at a time, so a press always uses the scenario shown.
  async function run(action) {
    $("start").disabled = $("scenario").disabled = $("ring").disabled = true;
    $("actionError").textContent = "";
    try {
      await action();
    } catch (err) {
      if (!stopped) $("actionError").textContent = problem(err);
    }
    if (stopped) return;
    $("scenario").disabled = false;
    $("start").disabled = listening && familySaved;
    $("ring").disabled = !listening || !familySaved;
  }

  async function saveFamily() {
    familySaved = false;
    await setTestFamily($("scenario").value);
    familySaved = true;
  }

  // Browsers only allow speech after a click, so listening starts with one.
  $("start").addEventListener("click", () => {
    listening = true;
    speak("Pretend Echo is listening.");
    $("echoStatus").textContent = "Listening. Keep this tab open.";
    run(saveFamily);
  });
  $("scenario").addEventListener("change", () => listening && run(saveFamily));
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
  if (err.status === 409) return "This account has a real household, so the test family can't replace it.";
  return "Something went wrong. Try again in a moment.";
}
