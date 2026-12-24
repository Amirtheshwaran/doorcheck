import { fetchVisit, answerVisit, noteCall } from "./api.js";
import { escapeHtml, isShown } from "./html.js";
import { setUpLiveView } from "./liveView.js";

const REFRESH_MS = 5000;

/**
 * The page behind a family member's alert link: who rang, when, a photo, live
 * video, and the two answers. Works without signing in. Returns a function that stops refreshing.
 */
export function renderVisitPage(app, token) {
  app.innerHTML = `
    <header class="topbar"><h1>DoorCheck</h1></header>
    <main class="center"><div class="card visit">
      <div id="visit" tabindex="-1" aria-live="polite"><p>Loading…</p></div>
      <a id="call" class="button call" hidden></a>
      <div id="photo" class="photo" hidden>
        <img alt="" hidden />
        <video aria-label="Live video from the doorbell camera" aria-hidden="true" autoplay muted playsinline></video>
        <span class="live-badge"><span class="live-dot"></span>LIVE</span>
        <p class="caption" role="status"></p>
      </div>
      <div id="watch" class="watch" hidden>
        <button type="button" class="ghost">Watch live</button>
        <p role="status"></p>
      </div>
      <div id="answers" class="answers" hidden>
        <button type="button" class="ok" data-answer="OK_TO_OPEN">OK to open</button>
        <button type="button" class="dont" data-answer="DONT_OPEN">Don't open</button>
      </div>
      <p id="answerError" class="error" role="alert"></p>
      <p id="suggestInvite" hidden>You're the only one who gets these alerts. <a href="#/family">Invite someone who can help</a></p>
      <section id="history" class="history" hidden><h3>What happened</h3><ol></ol></section>
      <p id="loadError" class="error" role="status"></p>
    </div></main>`;

  const details = app.querySelector("#visit");
  const photo = app.querySelector("#photo");
  const image = photo.querySelector("img");
  const caption = photo.querySelector(".caption");
  const answers = app.querySelector("#answers");
  const answerError = app.querySelector("#answerError");
  const loadError = app.querySelector("#loadError");
  const watch = app.querySelector("#watch");
  const call = app.querySelector("#call");
  const suggestInvite = app.querySelector("#suggestInvite");
  const history = app.querySelector("#history");
  const live = setUpLiveView({
    token,
    frame: photo,
    button: watch.querySelector("button"),
    status: watch.querySelector("p"),
  });
  let shownHistory = "";
  let shown = "";
  let answering = false;
  let changes = 0; // a load that began before or during an answer is out of date
  let stopped = false;
  let timer;

  let parent = "your parent"; // until we know their name

  // When the button someone just used goes away, their place moves to what happened.
  const keepPlace = (had) => {
    if (had !== document.body && !isShown(had)) details.focus();
  };

  function show(visit) {
    const had = document.activeElement;
    parent = visit.parent;
    const html = visitHtml(visit);
    // Leave the page alone when nothing changed, so screen readers stay quiet.
    if (html !== shown) details.innerHTML = shown = html;
    showPhoto(visit);
    showWatch(!visit.closed);
    call.hidden = !visit.phone;
    if (visit.phone) {
      call.href = `tel:${visit.phone}`;
      call.textContent = `Call ${visit.parent}`;
    }
    const lines = visit.history.map(({ time, text }) => `<li><span>${escapeHtml(time)}</span> ${escapeHtml(text)}</li>`);
    if (lines.join("") !== shownHistory) history.querySelector("ol").innerHTML = shownHistory = lines.join("");
    history.hidden = false;
    answers.hidden = Boolean(visit.answer) || visit.closed;
    if (answers.hidden) answerError.textContent = "";
    suggestInvite.hidden = !visit.suggestInvite || !answers.hidden; // the answer comes first
    loadError.textContent = "";
    keepPlace(had);
  }

  function showWatch(on) {
    if (!on) live.stop();
    watch.hidden = !on;
  }

  // The link to the photo changes with every refresh, so load it only once.
  function showPhoto({ photo: { status, url }, parent, time }) {
    photo.hidden = false;
    if (status === "ready") {
      if (image.src) return;
      image.alt = `The view from ${parent}'s doorbell camera at ${time}`;
      image.src = url;
    }
    const text = status === "none" ? "There's no photo of this ring." : "Photo loading…";
    if (caption.textContent !== text) caption.textContent = text;
  }
  image.addEventListener("load", () => {
    image.hidden = false;
    caption.textContent = "";
  });
  image.addEventListener("error", () => image.removeAttribute("src")); // the next refresh tries again

  function showEnded(err) {
    const had = document.activeElement;
    details.innerHTML = shown =
      err.status === 401
        ? `<h2>Link expired</h2><p>Visit links work for 30 minutes. If you're worried, call ${escapeHtml(parent)} now.</p>`
        : "<h2>Visit not found</h2><p>This visit is no longer available.</p>";
    showWatch(false);
    answers.hidden = photo.hidden = suggestInvite.hidden = history.hidden = true;
    if (err.status !== 401) call.hidden = true; // calling is what's left when a link expires
    answerError.textContent = loadError.textContent = "";
    keepPlace(had);
  }

  async function refresh() {
    let again = true;
    const before = changes;
    const outdated = () => stopped || answering || changes !== before;
    try {
      const visit = await fetchVisit(token);
      if (outdated()) return;
      show(visit);
      again = !visit.closed || (visit.photo.status === "ready" && image.hidden);
    } catch (err) {
      if (outdated()) return;
      again = err.status !== 401 && err.status !== 404;
      const text = "We couldn't load this visit. Trying again…";
      if (!again) showEnded(err);
      else if (loadError.textContent !== text) loadError.textContent = text; // read out once, not at every try
    } finally {
      if (!stopped && again) timer = setTimeout(refresh, REFRESH_MS);
    }
  }

  // The call goes ahead whether or not this is saved.
  call.addEventListener("click", () => noteCall(token).catch(() => {}));

  answers.addEventListener("click", async (e) => {
    const value = e.target.dataset.answer;
    if (!value || answering) return;
    answering = true;
    changes += 1;
    answerError.textContent = "";
    // `disabled` would drop the keyboard focus.
    for (const button of answers.children) button.setAttribute("aria-disabled", "true");
    try {
      const visit = await answerVisit(token, value);
      if (!stopped) show(visit);
    } catch (err) {
      if (stopped) return;
      if (err.status === 401 || err.status === 404) showEnded(err);
      else answerError.textContent = `Your answer wasn't sent. Try again, or call ${parent} now.`;
    } finally {
      answering = false;
      changes += 1;
      for (const button of answers.children) button.removeAttribute("aria-disabled");
    }
  });

  refresh();
  return () => {
    stopped = true;
    live.remove();
    clearTimeout(timer);
  };
}

const calling = ({ calling: { by, time }, parent }) =>
  `<strong>${escapeHtml(by)} started calling ${escapeHtml(parent)}</strong> at ${escapeHtml(time)}.`;

function visitHtml(visit) {
  const parent = escapeHtml(visit.parent);
  const lines = [`<h2>Someone's at ${parent}'s door</h2>`];
  const rings = visit.rings > 1 ? ` They rang ${visit.rings} times.` : "";
  const expected = visit.testBy
    ? `It's probably the test ${escapeHtml(visit.testBy)} started.`
    : visit.windowLabel
      ? `This is during ${escapeHtml(visit.windowLabel)}'s window.`
      : "Nobody's expected.";
  lines.push(`<p>Rang at ${escapeHtml(visit.time)}.${rings} ${expected}</p>`);

  if (visit.answer) {
    const who = visit.answer.byYou ? "You" : escapeHtml(visit.answer.by);
    lines.push(`<p class="answered">${who} answered: <strong>${escapeHtml(visit.answer.label)}</strong></p>`);
    if (!visit.parentHears && visit.answer.byYou) lines.push(`<p>${visit.testBy ? "If it wasn't the test, call" : "Call"} ${parent} now to pass this on.</p>`);
  } else if (visit.closed) {
    lines.push(`<p class="answered">This visit has ended. Call ${parent} if you're worried.</p>`);
  } else if (visit.testBy) {
    lines.push(`<p>If you don't know who it is, call ${parent} now. Otherwise, choose an answer to try it out.</p>`);
  } else if (!visit.parentHears && !visit.windowLabel) {
    lines.push(
      visit.calling
        ? `<p class="answered">${calling(visit)} If you don't hear from ${escapeHtml(visit.calling.by)} soon, call too.</p>`
        : `<p>${parent} hasn't been told to wait. Call now, before the door opens.</p>`
    );
  }
  return lines.join("");
}
