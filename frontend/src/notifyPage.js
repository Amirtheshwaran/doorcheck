import { fetchNotificationSetup, turnOffNotifications, turnOffOtherNotifications, turnOnNotifications } from "./api.js";
import { renderAlertSettings } from "./alertSettings.js";
import { escapeHtml, isShown } from "./html.js";

// iPads say they are Macs, but Macs have no touch screen.
const isApplePhone =
  /iPhone|iPad/.test(navigator.userAgent) ||
  (navigator.userAgent.includes("Macintosh") && navigator.maxTouchPoints > 1);

/**
 * A family member's notification setup page, opened from their own link. On
 * iPhone it only works from the Home Screen. Family members can share a browser,
 * so the server decides who has notifications on, not the browser. The manifest has no start_url on
 * purpose: the saved icon then opens this exact link again. `back` adds a link
 * to Home, for the account owner. `moved` is for getting here from another page of the app.
 */
export function renderNotifyPage(app, token, { back = false, moved = false } = {}) {
  app.innerHTML = `
    <header class="topbar"><h1>DoorCheck</h1>${back ? `<a href="#/">Home</a>` : ""}</header>
    <main class="center stack"><div class="card visit">
      <div id="setup" tabindex="-1" aria-live="polite"><p>Loading…</p></div>
      <div id="setupButtons" class="answers" hidden>
        <button type="button" id="turnOn">Turn on notifications</button>
        <button type="button" id="turnOff" class="ghost" hidden>Turn off</button>
      </div>
      <div id="others" hidden>
        <p></p>
        <button type="button" id="turnOffOthers" class="ghost">Turn off everywhere else</button>
      </div>
      <p id="setupStatus" role="status"></p>
      ${back ? `<a class="button ghost" href="#/">Back to Home</a>` : ""}
      <p id="setupError" class="error" role="alert"></p>
    </div>
    <section id="settings" class="card setup" hidden></section></main>`;

  const $ = (id) => app.querySelector(`#${id}`);
  let stopped = false;
  let info;
  let registration;
  let expired = false;
  let isOn = false;

  function show(title, ...paragraphs) {
    $("setup").innerHTML =
      `<h2>${escapeHtml(title)}</h2>` + paragraphs.map((p) => `<p>${escapeHtml(p)}</p>`).join("");
  }

  async function load() {
    const supported = "serviceWorker" in navigator && "PushManager" in window && "Notification" in window;
    let subscription = null;
    try {
      if (supported) {
        await navigator.serviceWorker.register("/sw.js");
        registration = await navigator.serviceWorker.ready;
        subscription = await registration.pushManager.getSubscription();
      }
      info = await fetchNotificationSetup(token, subscription?.endpoint);
    } catch (err) {
      if (!stopped) showProblem(err, subscription);
      return;
    }
    if (stopped) return;
    renderAlertSettings($("settings"), token, info.settings, showLeft);
    if (info.others) {
      $("others").querySelector("p").textContent =
        `You have notifications on in ${info.others === 1 ? "1 other browser" : `${info.others} other browsers`}. ` +
        "If you've lost a phone or don't use one anymore, turn them off there.";
      $("others").hidden = false;
    }

    if (supported) {
      const working = Notification.permission === "granted" && usesKey(subscription, info.publicKey);
      showState(info.on && working);
    } else if (isApplePhone) {
      show(
        `Hi ${info.member}, one step first`,
        "On iPhone and iPad, notifications need DoorCheck on your Home Screen.",
        "Open this page in Safari. Tap Share, then Add to Home Screen, then Add.",
        "Open DoorCheck from your Home Screen and turn on notifications there. You need iOS 16.4 or later."
      );
    } else {
      show("Notifications don't work in this browser", "Open this link in Chrome, Edge, Firefox, or Safari.");
    }
  }

  function showLeft() {
    if (stopped) return;
    $("settings").hidden = $("setupButtons").hidden = $("others").hidden = true;
    $("setupStatus").textContent = $("setupError").textContent = "";
    show("You've left", "DoorCheck deleted your details, and you won't get alerts anymore. You can close this page.");
    $("setup").focus();
  }

  function showProblem(err, subscription) {
    $("setupButtons").hidden = $("others").hidden = true;
    if (err.status === 401) {
      show("Link expired", "Ask for a new setup link. If notifications are already on here, they'll keep working.");
      if (!subscription) return;
      // Without a working link the server can't tell whose they are, so this
      // stops them in the browser. The server drops it at the next alert.
      $("setupButtons").hidden = false;
      $("turnOn").hidden = true;
      $("turnOff").hidden = false;
      $("turnOff").textContent = "Turn off all DoorCheck notifications here";
      expired = true;
    } else if (err.status === 404) {
      show("This link no longer works", "You're no longer on this family's DoorCheck, so you won't get alerts here.");
    } else {
      show("Something went wrong", "Check your internet connection, then reload this page.");
    }
  }

  function showState(on) {
    isOn = on;
    if (Notification.permission === "denied") {
      show(
        "Notifications are blocked",
        "Your browser is blocking notifications from DoorCheck. Allow them in the browser's site settings, then reload this page."
      );
      $("setupButtons").hidden = true;
      return;
    }
    show(
      `Hi ${info.member}`,
      (on
        ? "Notifications are on in this browser."
        : `Get a notification here when someone rings ${info.parent}'s doorbell.`) +
        (info.noPlan ? " DoorCheck is paused right now because there's no active plan, so nobody is alerted. We'll tell you when it's back on." : "")
    );
    $("setupButtons").hidden = false;
    $("turnOn").textContent = on ? "Send a test" : "Turn on notifications";
    $("turnOff").hidden = !on;
  }

  async function run(action, problem) {
    const from = document.activeElement;
    const buttons = app.querySelectorAll(".visit button");
    for (const button of buttons) button.disabled = true;
    $("setupStatus").textContent = $("setupError").textContent = "";
    try {
      await action();
    } catch (err) {
      const subscription = await registration?.pushManager.getSubscription().catch(() => null);
      if (stopped) return;
      if (err.status === 401 || err.status === 404) showProblem(err, subscription);
      else $("setupError").textContent = problem;
    }
    if (stopped) return;
    for (const button of buttons) button.disabled = false;
    // Disabling a button drops the focus. Put it back, or on the message if the button is gone.
    if (document.activeElement === document.body) (isShown(from) ? from : $("setup")).focus();
  }

  // Also used for "Send a test": saving again repairs a setup the server lost.
  async function turnOn() {
    const permission = await Notification.requestPermission();
    if (stopped) return;
    if (permission !== "granted") return showState(false);
    const subscription = await subscribe(registration, info.publicKey);
    let test;
    try {
      ({ test } = await turnOnNotifications(token, subscription));
    } catch (err) {
      if (err.code === "invalid_subscription") {
        await subscription.unsubscribe(); // so the next try gets a fresh one
        if (!stopped) showState(false);
      }
      throw err;
    }
    if (stopped) return;
    showState(true);
    if (test === "sent") $("setupStatus").textContent = "We sent a test. It should appear in a few seconds.";
    else $("setupError").textContent = "Notifications are on, but the test didn't go out. Try again.";
  }

  // The browser stays subscribed, because someone else may use it too.
  async function turnOff() {
    const subscription = await registration.pushManager.getSubscription();
    if (expired) {
      await subscription?.unsubscribe();
      if (stopped) return;
      $("setupButtons").hidden = true;
      return show("Notifications are off", "DoorCheck won't send notifications to this browser.");
    }
    if (subscription) await turnOffNotifications(token, subscription.endpoint);
    if (!stopped) showState(false);
  }

  async function turnOffOthers() {
    const subscription = await registration?.pushManager.getSubscription();
    await turnOffOtherNotifications(token, subscription?.endpoint);
    if (stopped) return;
    $("others").hidden = true;
    $("setupStatus").textContent = "Notifications are off everywhere else.";
  }

  $("turnOffOthers").addEventListener("click", () =>
    run(turnOffOthers, "We couldn't turn off the others. Try again.")
  );
  $("turnOn").addEventListener("click", () =>
    run(turnOn, isOn ? "We couldn't send a test. Try again." : "We couldn't turn on notifications. Try again.")
  );
  $("turnOff").addEventListener("click", () => run(turnOff, "We couldn't turn off notifications. Try again."));

  if (moved) $("setup").focus();
  load();
  return () => {
    stopped = true;
  };
}

function usesKey(subscription, publicKey) {
  const key = subscription?.options.applicationServerKey;
  if (!key) return false;
  const text = btoa(String.fromCharCode(...new Uint8Array(key)));
  return text.replaceAll("+", "-").replaceAll("/", "_").replaceAll("=", "") === publicKey;
}

async function subscribe({ pushManager }, publicKey) {
  const options = { userVisibleOnly: true, applicationServerKey: publicKey };
  try {
    return await pushManager.subscribe(options);
  } catch (err) {
    // Subscribed earlier with a key that has since changed.
    const old = await pushManager.getSubscription();
    if (!old) throw err;
    await old.unsubscribe();
    return pushManager.subscribe(options);
  }
}
