import { fetchPastVisits } from "./api.js";
import { escapeHtml } from "./html.js";
import { formatMoment } from "./visitorsPage.js";

/** The last 30 days at the door, for the account owner. */
export function renderPastVisitsPage(app) {
  app.innerHTML = `
    <header class="topbar"><h1>DoorCheck</h1><a href="#/">Home</a></header>
    <main class="center"><div class="card setup family">
      <h2 tabindex="-1">Past visits</h2>
      <p id="intro" role="status">Loading…</p>
      <p id="noPhotos" hidden>Your latest visits have no photo, so your family couldn't see who rang that way. Photos come from the doorbell's recordings. In the Ring app, check that it has a Ring subscription and is online.</p>
      <ul class="visits" id="visits"></ul>
      <p id="visitsError" class="error" role="alert"></p>
      <button type="button" id="more" hidden></button>
      <a id="setupLink" class="button" href="#/setup" hidden>Finish setup</a>
    </div></main>`;
  const $ = (id) => app.querySelector(`#${id}`);
  let stopped = false;
  let next;
  let busy = false;

  async function load() {
    if (busy) return;
    busy = true;
    $("visitsError").textContent = "";
    const isFirst = next === undefined;
    try {
      const page = await fetchPastVisits(next);
      if (stopped) return;
      if (!page.visits) {
        $("intro").textContent = "Add your parent's details first. After that, visits show up here.";
        $("setupLink").hidden = false;
        $("more").hidden = true;
        return;
      }
      next = page.next;
      if (isFirst) {
        $("intro").textContent = page.visits.length
          ? `The last 30 days at ${page.parent}'s door. Photos are kept for ${page.photoDays} days.`
          : `DoorCheck hasn't heard any rings from ${page.parent}'s doorbell in the last 30 days.`;
      }
      const list = $("visits");
      const before = list.children.length;
      list.insertAdjacentHTML("beforeend", page.visits.map((visit) => visitHtml(visit, page)).join(""));
      for (const img of list.querySelectorAll("img:not([data-watched])")) {
        img.dataset.watched = "";
        img.addEventListener("error", () => img.replaceWith("We couldn't load this photo. Open this page again to retry."));
      }
      const recent = page.visits.slice(0, 3);
      if (isFirst && recent.length > 1 && recent.every((v) => !v.photo && !v.photoDeleted)) {
        $("noPhotos").hidden = false;
      }
      if (!isFirst) (list.children[before] ?? app.querySelector("h2")).focus();
      $("more").textContent = "Show older visits";
      $("more").hidden = !next;
    } catch (err) {
      if (stopped) return;
      if (isFirst) $("intro").textContent = "";
      $("visitsError").textContent =
        err.status === 401
          ? "You've been signed out. Open the Home page to sign in again."
          : "We couldn't load your visits. Check your internet connection and try again.";
      $("more").textContent = "Try again";
      $("more").hidden = false;
    } finally {
      busy = false;
    }
  }

  $("more").addEventListener("click", load);
  app.querySelector("h2").focus();
  load();
  return () => {
    stopped = true;
  };
}

function visitHtml({ at, doorbell, rings, isTest, outcome, photo, photoDeleted, watchedBy }, { timeZone }) {
  const when = formatMoment(at, timeZone);
  const details = [isTest && "Test ring", doorbell, rings > 1 && `${rings} rings`].filter(Boolean).join(" · ");
  return `<li tabindex="-1">
    <h3>${escapeHtml(when)}</h3>
    ${details ? `<p>${escapeHtml(details)}</p>` : ""}
    <p><strong>${escapeHtml(outcome)}</strong></p>
    ${watchedBy.length ? `<p>Watched live: ${escapeHtml(watchedBy.join(", "))}</p>` : ""}
    ${photo ? `<img src="${escapeHtml(photo)}" alt="The door on ${escapeHtml(when)}" />` : `<p>${photoDeleted ? "The photo was deleted." : "No photo."}</p>`}
  </li>`;
}
