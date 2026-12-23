import { fetchVisit, answerVisit } from "./api.js";
import { escapeHtml } from "./html.js";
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
      <div id="visit" aria-live="polite"><p>Loading…</p></div>
      <figure id="photo" class="photo" hidden>
        <img alt="" hidden />
        <video aria-label="Live video from the doorbell camera" aria-hidden="true" autoplay muted playsinline></video>
        <span class="live-badge"><span class="live-dot"></span>LIVE</span>
        <figcaption role="status"></figcaption>
      </figure>
      <div id="watch" class="watch" hidden>
        <button type="button" class="ghost">Watch live</button>
        <p role="status"></p>
      </div>
      <div id="answers" class="answers" hidden>
        <button type="button" class="ok" data-answer="OK_TO_OPEN">OK to open</button>
        <button type="button" class="dont" data-answer="DONT_OPEN">Don't open</button>
      </div>
      <p id="answerError" class="error" role="alert"></p>
      <a id="call" class="call" hidden></a>
      <section id="history" class="history" hidden><h3>What happened</h3><ol></ol></section>
      <p id="loadError" class="error" role="status"></p>
    </div></main>`;

  const details = app.querySelector("#visit");
  const photo = app.querySelector("#photo");
  const image = photo.querySelector("img");
  const caption = photo.querySelector("figcaption");
  const answers = app.querySelector("#answers");
  const answerError = app.querySelector("#answerError");
  const loadError = app.querySelector("#loadError");
  const watch = app.querySelector("#watch");
  const call = app.querySelector("#call");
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

  function show(visit) {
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
    loadError.textContent = "";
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
    details.innerHTML = shown =
      err.status === 401
        ? "<h2>Link expired</h2><p>Visit links work for 30 minutes. If you're worried, call them now.</p>"
        : "<h2>Visit not found</h2><p>This visit is no longer available.</p>";
    showWatch(false);
    answers.hidden = photo.hidden = call.hidden = history.hidden = true;
    answerError.textContent = loadError.textContent = "";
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
      if (again) loadError.textContent = "We couldn't load this visit. Trying again…";
      else showEnded(err);
    } finally {
      if (!stopped && again) timer = setTimeout(refresh, REFRESH_MS);
    }
  }

  answers.addEventListener("click", async (e) => {
    const value = e.target.dataset.answer;
    if (!value || answering) return;
    answering = true;
    changes += 1;
    answerError.textContent = "";
    for (const button of answers.children) button.disabled = true;
    try {
      const visit = await answerVisit(token, value);
      if (!stopped) show(visit);
    } catch (err) {
      if (stopped) return;
      if (err.status === 401 || err.status === 404) showEnded(err);
      else answerError.textContent = "Your answer wasn't sent. Try again, or call them now.";
    } finally {
      answering = false;
      changes += 1;
      for (const button of answers.children) button.disabled = false;
    }
  });

  refresh();
  return () => {
    stopped = true;
    live.remove();
    clearTimeout(timer);
  };
}

function visitHtml(visit) {
  const parent = escapeHtml(visit.parent);
  const lines = [`<h2>Someone's at ${parent}'s door</h2>`];
  const rings = visit.rings > 1 ? ` They rang ${visit.rings} times.` : "";
  const expected = visit.windowLabel
    ? `This is during ${escapeHtml(visit.windowLabel)}'s window.`
    : "Nobody's expected.";
  lines.push(`<p>Rang at ${escapeHtml(visit.time)}.${rings} ${expected}</p>`);

  if (visit.answer) {
    const who = visit.answer.byYou ? "You" : escapeHtml(visit.answer.by);
    lines.push(`<p class="answered">${who} answered: <strong>${escapeHtml(visit.answer.label)}</strong></p>`);
    if (!visit.parentHears && visit.answer.byYou) lines.push(`<p>Call ${parent} now to pass this on.</p>`);
  } else if (visit.closed) {
    lines.push(`<p class="answered">This visit has ended. Call ${parent} if you're worried.</p>`);
  } else if (!visit.parentHears && !visit.windowLabel) {
    lines.push(`<p>${parent} hasn't been told to wait. Call them now.</p>`);
  }
  return lines.join("");
}
