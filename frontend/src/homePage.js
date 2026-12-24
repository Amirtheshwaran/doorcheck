import { fetchHome } from "./api.js";
import { escapeHtml } from "./html.js";
import { formatMoment, whenPast } from "./visitorsPage.js";

const STEPS_HIDDEN_KEY = "doorcheck.stepsHidden";
export const CARD_PRINTED_KEY = "doorcheck.cardPrinted";
export const TUTORIAL_SEEN_KEY = "doorcheck.tutorialSeen";

/** Small things to remember in this browser. Private windows may not allow it. */
export const remembered = (key) => {
  try {
    return localStorage.getItem(key) === "1";
  } catch {
    return false;
  }
};
export const remember = (key) => {
  try {
    localStorage.setItem(key, "1");
  } catch {
    /* it's only asked again next time */
  }
};

const forget = (...keys) => {
  try {
    keys.forEach((key) => localStorage.removeItem(key));
  } catch {
    /* nothing was remembered */
  }
};
/** A new household starts with all its steps. */
export const forgetSteps = () => forget(STEPS_HIDDEN_KEY, CARD_PRINTED_KEY);
/** After the account is deleted, the next one starts like a first visit. */
export const forgetEverything = () => forget(STEPS_HIDDEN_KEY, CARD_PRINTED_KEY, TUTORIAL_SEEN_KEY);

const REFRESH_MS = 20_000;
const DEVICES_EVERY = 3; // refreshes, so once a minute
const STALE_MS = 60_000;

/**
 * The top of the Home page: what needs attention, the steps left after setup,
 * and today's visits. `onFirst` is called once it has loaded. `onReturn` is called when they come back to this page, maybe from
 * the Ring app, and once a minute while it's open, to check the devices again.
 * `onSignedOut` is called if their session has ended. Call `showDevices` once Ring's list of devices has loaded, `showUnlinked` if the link to Ring has
 * ended, and `redraw` when what `isPaused` returns may have changed.
 */
export function setUpHome({ notices, info, isPaused, onFirst, onReturn, onSignedOut }) {
  let stopped = false;
  let home; // undefined until it loads
  let devices = null;
  let unlinked = false;
  let failed = false;
  let loadedAt = 0;
  let stale = false;
  let stopWaiting = () => {};
  const drawn = new Map();

  async function load() {
    let latest;
    try {
      latest = await fetchHome();
      failed = stale = false;
      loadedAt = Date.now();
    } catch (err) {
      if (stopped) return;
      if (err.status === 401) return onSignedOut();
      failed = home === undefined; // otherwise keep showing what we had
      stale = !failed && Date.now() - loadedAt > STALE_MS;
    }
    if (stopped) return;
    const first = home === undefined && latest !== undefined;
    if (latest !== undefined) home = latest;
    draw();
    if (first) onFirst();
  }

  // Leave the page alone when nothing changed, so screen readers stay quiet.
  function put(el, html) {
    if (drawn.get(el) === html) return;
    const hadFocus = el.contains(document.activeElement);
    drawn.set(el, html);
    el.innerHTML = html;
    el.hidden = !html;
    if (hadFocus) document.querySelector("h2")?.focus();
  }

  function draw() {
    put(notices, problems().map(noticeHtml).join(""));
    put(info, failed ? FAILED : home ? stepsHtml(home, !isPaused() && !problems().some((p) => p.serious)) + todayHtml(home) : "");
    stopWaiting();
    if (home?.pausedUntil) stopWaiting = whenPast(home.pausedUntil, load);
  }

  /** What's wrong, why it matters, and where to fix it. */
  function problems() {
    if (home === undefined) return [];
    if (home === null) return [{ text: "DoorCheck isn't watching a doorbell yet.", action: "Finish setup", href: "#/setup" }];
    const found = [];
    if (stale) {
      found.push({ serious: true, text: "This page may be out of date. We can't reach DoorCheck right now. Check your internet connection." });
    }
    if (unlinked) {
      found.push({ serious: true, text: "DoorCheck isn't connected to Ring anymore, so nobody is alerted when someone rings. To reconnect, open the Ring app, go to the Ring Appstore, and add DoorCheck again." });
    }
    if (home.testRing.waitingUntil) {
      const until = formatMoment(home.testRing.waitingUntil, home.timeZone);
      found.push({ text: `Waiting for a test ring until ${until}. The next ring is marked as a test.`, action: "Open the test", href: "#/test-ring" });
    }
    if (home.pausedUntil) {
      const until = formatMoment(home.pausedUntil, home.timeZone);
      found.push({ text: `Alerts are paused until ${until}. If someone rings, nobody is told.`, action: "Change", href: "#/visitors" });
    }
    if (!home.reachable) {
      found.push({ serious: true, text: "DoorCheck can't reach you. Turn on notifications, so you know when someone rings.", action: "Turn on notifications", href: `${home.notifyLink}&back` });
    }
    if (!devices) return found;
    const names = (doorbells) => new Intl.ListFormat("en-US").format(doorbells.map((d) => d.name));
    const lost = home.doorbells.filter((d) => !devices.some(({ id }) => id === d.id));
    if (lost.length) {
      found.push({
        serious: true,
        text: `DoorCheck can't see ${names(lost)} anymore, so it won't send alerts for it. It may not be shared, or it may use end-to-end encryption.`,
        action: "Check setup",
        href: "#/setup",
      });
    }
    const added = (home.newDoorbells ?? []).filter((d) => devices.some(({ id }) => id === d.id));
    if (added.length) {
      found.push({
        text: `${names(added)} ${added.length > 1 ? "are" : "is"} new. Nobody is alerted when someone rings ${added.length > 1 ? "them" : "it"} until you add ${added.length > 1 ? "them" : "it"} to DoorCheck.`,
        action: added.length > 1 ? "Add doorbells" : "Add doorbell",
        href: "#/setup",
      });
    }
    const offline = home.doorbells.filter((d) => devices.some(({ id, online }) => id === d.id && online === false));
    if (offline.length) {
      const [{ name, offlineSince }] = offline;
      const state =
        offline.length === 1 && offlineSince
          ? `${name} has been offline since ${formatMoment(offlineSince, home.timeZone)}`
          : `${names(offline)} ${offline.length > 1 ? "are" : "is"} offline`;
      found.push({ serious: true, text: `${state}, so DoorCheck can't tell when someone rings. To fix it, open the Ring app, select the doorbell, and check its power and Wi-Fi under Device Health.` });
    }
    return found;
  }

  const refresh = () => {
    if (document.visibilityState !== "visible") return;
    load();
    onReturn();
  };
  let ticks = 0;
  const timer = setInterval(() => {
    if (document.visibilityState !== "visible") return;
    load();
    if ((ticks += 1) % DEVICES_EVERY === 0) onReturn();
  }, REFRESH_MS);
  document.addEventListener("visibilitychange", refresh);
  info.addEventListener("click", ({ target }) => {
    if (target.id === "hideSteps") {
      remember(STEPS_HIDDEN_KEY);
      draw();
    }
    if (target.id === "retryHome") load();
  });
  load();

  return {
    showDevices(list) {
      devices = list;
      if (!stopped) draw();
    },
    redraw() {
      if (!stopped) draw();
    },
    showUnlinked() {
      unlinked = true;
      if (!stopped) draw();
    },
    stop() {
      stopped = true;
      clearInterval(timer);
      stopWaiting();
      document.removeEventListener("visibilitychange", refresh);
    },
  };
}

const FAILED = `<section class="panel"><h3>Today</h3>
  <p>We couldn't load today's visits. Check your internet connection and try again.</p>
  <button type="button" id="retryHome">Try again</button></section>`;

const noticeHtml = ({ text, action, href }) =>
  `<div class="notice"><span>${escapeHtml(text)}</span>${action ? `<a class="button" href="${escapeHtml(href)}">${escapeHtml(action)}</a>` : ""}</div>`;

function stepsHtml({ parent, steps, notifyLink }, working) {
  const list = [
    { done: steps.notifications, name: "Turn on notifications", why: "Do this on your phone, so you hear about a ring right away.", href: `${notifyLink}&back` },
    { done: steps.test, name: "Ring the doorbell", why: "Try a test ring to see what your family gets.", href: "#/test-ring" },
    { done: steps.family, name: "Invite your family", why: "If you don't answer, someone else can. Optional.", href: "#/family" },
    { done: steps.visitors, name: "Add regular visitors", why: "So a home aide or a cleaner doesn't set off an alert. Optional.", href: "#/visitors" },
    { done: remembered(CARD_PRINTED_KEY), name: "Print the door card", why: `It reminds ${parent} what to do when someone rings. Optional.`, href: "#/door-card" },
  ];
  if (remembered(STEPS_HIDDEN_KEY) || list.every((s) => s.done)) return "";
  const ready = working && steps.notifications && steps.test;
  return `<section class="panel">
    <h3>${ready ? "DoorCheck is ready" : "Next steps"}</h3>
    <p>${ready ? "Your test ring worked. The steps that are left are optional." : `${list.filter((s) => s.done).length} of ${list.length} done`}</p>
    <ol class="steps">${list
      .map(
        ({ done, name, why, href }) => `<li>
          <span class="step-mark${done ? " done" : ""}" aria-hidden="true">${done ? "✓" : ""}</span>
          <div><a href="${escapeHtml(href)}">${escapeHtml(name)}</a>${done ? " <strong>Done</strong>" : `<p>${escapeHtml(why)}</p>`}</div>
        </li>`
      )
      .join("")}</ol>
    <button type="button" class="ghost" id="hideSteps">Hide these steps</button>
  </section>`;
}

function todayHtml({ parent, timeZone, today, next }) {
  const visits = today.map(
    ({ time, rings, isTest, outcome }) => `<li><span>${escapeHtml(time)}</span>
      <span>${isTest ? "Test ring. " : ""}${rings > 1 ? `${rings} rings. ` : ""}${escapeHtml(outcome)}</span></li>`
  );
  const expected = next
    ? next.startsAt
      ? `Next expected: ${next.label}, ${formatMoment(next.startsAt, timeZone)}`
      : `Expected now: ${next.label}`
    : "Nobody is expected in the next week.";
  return `<section class="panel">
    <h3>Today</h3>
    ${visits.length ? `<ul class="today">${visits.join("")}</ul>` : `<p>DoorCheck hasn't heard any rings from ${escapeHtml(parent)}'s doorbell today.</p>`}
    <p>${escapeHtml(expected)}</p>
    <div class="button-row">
      <a class="button ghost" href="#/visitors">Visitors and pausing</a>
      <a class="button ghost" href="#/past-visits">Past visits</a>
    </div>
  </section>`;
}
