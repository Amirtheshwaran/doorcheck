import { fetchHome, setTestRing } from "./api.js";
import { escapeHtml, isShown } from "./html.js";
import { formatMoment } from "./visitorsPage.js";

const CHECK_MS = 3000;
const SIGNED_OUT = "You've been signed out. Open the Home page to sign in again.";
const HOW = { push: "a notification", email: "an email" };

function resultText(result) {
  switch (result?.state) {
    case "sent":
      return `It works. We sent you ${result.by.map((by) => HOW[by]).join(" and ")}. If you don't see it, check your phone's notification settings and your spam folder.`;
    case "answered":
      return `It works. ${result.name} answered before your alert went out, so you didn't get one.`;
    case "later":
      return "Your family is being alerted in order. Your turn comes if nobody answers.";
    case "unreachable":
      return "But DoorCheck has no way to reach you. Turn on notifications, then test again.";
    case "failed":
      return "But your alert didn't go out. Turn notifications off and on again, then test again.";
    default:
      return "Your alert is on its way.";
  }
}

/** The last part of setup: the owner rings the doorbell and gets an alert marked as a test. */
export function renderTestRingPage(app, { isPaused }) {
  app.innerHTML = `
    <header class="topbar"><h1>DoorCheck</h1><a href="#/">Home</a></header>
    <main class="center"><div class="card setup">
      <h2 tabindex="-1">Test ring</h2>
      <div id="test" role="status"><p>Loading…</p></div>
      <p id="testError" class="error" role="alert"></p>
      <button type="button" id="start" hidden></button>
      <button type="button" id="cancel" class="ghost" hidden>Cancel the test</button>
      <a id="setupLink" class="button" href="#/setup" hidden>Finish setup</a>
      <a class="button ghost" href="#/">Back to Home</a>
    </div></main>`;

  const $ = (id) => app.querySelector(`#${id}`);
  let stopped = false;
  let timer;
  let home; // undefined until it loads
  let watching = false; // for a test that was going on while this page was open
  let earlier = null; // when the last test before it was
  let busy = false;
  let changes = 0; // a check that began before a change is out of date
  let shown = "";

  // Set only when it changes, or screen readers repeat it at every try.
  const showError = (text) => {
    if ($("testError").textContent !== text) $("testError").textContent = text;
  };

  function show(state, ...paragraphs) {
    const html = paragraphs.map((p) => `<p>${escapeHtml(p)}</p>`).join("");
    if (html !== shown) $("test").innerHTML = shown = html;
    const label = { ready: "Start the test", arrived: "Test again", failed: "Try again" }[state];
    const focused = document.activeElement;
    $("start").hidden = !label;
    $("start").textContent = label ?? "";
    $("cancel").hidden = state !== "waiting";
    $("setupLink").hidden = state !== "notSetUp";
    if (app.contains(focused) && !isShown(focused)) app.querySelector("h2").focus();
  }

  const ORDER = {
    alone: "",
    everyone: " Everyone in your family is alerted at the same time.",
    first: " If you don't answer within a minute, the rest of your family is alerted too.",
    later: " You aren't first in your family's alert order, so someone else hears about it before you.",
  };

  function draw() {
    if (home === undefined) return;
    if (!home) return show("notSetUp", "Add your parent's details first. Then you can try a test ring.");
    const { parent, testRing, reachable } = home;
    if (isPaused()) {
      watching = false;
      return show("paused", "A test can't work right now. DoorCheck is paused because there's no active plan for this home, so it ignores every ring.");
    }
    if (testRing.waitingUntil) {
      watching = true;
      earlier = testRing.arrivedAt;
      return show(
        "waiting",
        `Ring ${parent}'s doorbell now. We're waiting for it.`,
        `The alert says it's a test. Open it and choose an answer.${ORDER[testRing.ownersTurn]}`,
        "Nothing after a minute? Check in the Ring app that the doorbell is online and shared with DoorCheck, then ring again."
      );
    }
    if (watching && testRing.arrivedAt !== earlier) {
      return show("arrived", `We heard the ring at ${formatMoment(testRing.arrivedAt, home.timeZone)}.`, resultText(testRing.result));
    }
    if (watching) {
      return show(
        "failed",
        "We didn't hear a ring, so nobody was alerted.",
        `Check in the Ring app that ${parent}'s doorbell is online and shared with DoorCheck. In Household details, check that it's the one you picked. Then try again.`
      );
    }
    return show(
      "ready",
      `Make sure alerts really reach you. You'll need someone at ${parent}'s door to press the doorbell in the next 5 minutes.`,
      "The first ring counts as the test. It sets off a real alert, marked as a test, even while a visitor is expected or you've paused alerts.",
      ...(reachable ? [] : ["Turn on notifications first. Right now, DoorCheck can't reach you."])
    );
  }

  const isDone = () =>
    !home || isPaused() || (!home.testRing.waitingUntil && !(watching && ["sending", "later"].includes(home.testRing.result?.state)));

  async function check() {
    clearTimeout(timer);
    const before = changes;
    let again = true;
    try {
      const latest = await fetchHome();
      if (stopped || changes !== before) return;
      home = latest;
      showError("");
      draw();
      again = !isDone();
    } catch (err) {
      if (stopped || changes !== before) return;
      again = err.status !== 401;
      showError(again ? "We couldn't check. Check your internet connection. Trying again…" : SIGNED_OUT);
      if (!shown) show("loading");
    }
    clearTimeout(timer);
    if (again) timer = setTimeout(check, CHECK_MS);
  }

  async function change(on) {
    if (busy) return;
    busy = true;
    changes += 1;
    clearTimeout(timer);
    showError("");
    try {
      const latest = await setTestRing(on);
      if (stopped) return;
      home = latest;
      watching = false; // draw() turns it on while waiting
      draw();
    } catch (err) {
      if (stopped) return;
      if (err.code === "not_set_up") {
        home = null;
        draw();
      } else {
        showError(
          err.status === 401
            ? SIGNED_OUT
            : err.code === "relink_required"
              ? "DoorCheck can't reach your Ring account anymore. In the Ring app, go to the Ring Appstore and add DoorCheck again."
              : "That didn't work. Check your internet connection and try again."
        );
      }
    } finally {
      busy = false;
      changes += 1;
      if (!stopped && !isDone()) timer = setTimeout(check, CHECK_MS);
    }
  }
  const comeBack = () => document.visibilityState === "visible" && !busy && check();
  document.addEventListener("visibilitychange", comeBack);
  const onPlan = () => {
    draw();
    if (home && !busy && !isDone()) check();
  };
  app.addEventListener("plan", onPlan);
  $("start").addEventListener("click", () => change(true));
  $("cancel").addEventListener("click", () => change(false));

  app.querySelector("h2").focus();
  check();
  return () => {
    stopped = true;
    clearTimeout(timer);
    document.removeEventListener("visibilitychange", comeBack);
    app.removeEventListener("plan", onPlan);
  };
}
