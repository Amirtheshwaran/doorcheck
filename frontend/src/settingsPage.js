import { settingValue, summaryChoice } from "./alertSettings.js";
import { forgetChoices, keepChoice, readChoices } from "./alertChoices.js";
import { deleteAccount, fetchSettings, keepPhotosFor, logoutEverywhere } from "./api.js";
import { escapeHtml } from "./html.js";

const SIGNED_OUT = "You've been signed out. Open the Home page to sign in again.";
const LAST_STEP =
  "One more step: to cancel your subscription and stop sharing your devices, open the Ring app, go to My Apps, and remove DoorCheck.";
const PROBLEMS = {
  photos_changing: "The last change is still being made. Try again in a minute.",
  photos_unfinished: "We couldn't finish changing your photos. Some may still be kept for the old time. Try again.",
  relink_required:
    "DoorCheck can't reach your Ring account anymore. In the Ring app, go to the Ring Appstore and add DoorCheck again.",
};
const problem = (err) =>
  PROBLEMS[err.code] ?? (err.status === 401 ? SIGNED_OUT : "That didn't work. Check your internet connection and try again.");

/**
 * Alert choices, how long photos are kept, signing out, and deleting the account. `onSignOut`
 * signs out and leaves the page. `onDeleted` clears what this browser remembers,
 * and `goHome` draws the Home page again. `showPlan` fills in #subStatus,
 * and `reloadPlan` asks for the plan again.
 */
export function renderSettingsPage(app, { showPlan, reloadPlan, onSignOut, onDeleted, goHome }) {
  let stopped = false;
  let working = false; // nothing else can be selected until it's done
  let settings; // null if the household isn't set up

  function page(title, body) {
    app.innerHTML = `
      <header class="topbar"><h1>DoorCheck</h1><a href="#/">Home</a></header>
      <main class="center"><div class="card setup settings">
        <h2 tabindex="-1">${escapeHtml(title)}</h2>
        ${body}
      </div></main>`;
    app.querySelector("h2").focus();
  }
  /** Say how it went. The focus makes screen readers read it on a page that was just drawn. */
  function announce(text) {
    $("settingsStatus").textContent = text;
    $("settingsStatus").focus();
  }
  const $ = (id) => app.querySelector(`#${id}`);
  const on = (id, handle) => $(id)?.addEventListener("click", () => working || handle());

  /** Run something once at a time, with the page's buttons off. */
  async function busy(action, text) {
    const buttons = [...app.querySelectorAll("main button")];
    if (working) return;
    working = true;
    buttons.forEach((b) => b.setAttribute("aria-disabled", "true"));
    $("settingsError").textContent = "";
    $("settingsStatus").textContent = text;
    try {
      await action();
    } catch (err) {
      if (stopped) return;
      $("settingsStatus").textContent = "";
      $("settingsError").textContent = problem(err);
      // It may have been saved even if no answer came back, so let them save any choice.
      if (settings && !(err.status < 500)) settings.photosUnfinished = true;
    } finally {
      working = false;
      buttons.forEach((b) => b.removeAttribute("aria-disabled"));
    }
  }
  const SHARE = `<section>
      <h3>Tell a friend</h3>
      <p>Know someone whose parent has a Ring doorbell? Send them a link to DoorCheck. It says nothing about you or your family.</p>
      <button type="button" id="share" class="ghost">Share DoorCheck</button>
      <p id="shareStatus" role="status"></p>
    </section>`;
  async function share() {
    const { shareUrl } = settings;
    try {
      if (navigator.share) return await navigator.share({ title: "DoorCheck", url: shareUrl });
      await navigator.clipboard.writeText(shareUrl);
      $("shareStatus").textContent = "Copied the link.";
    } catch (err) {
      if (err.name === "AbortError" || stopped) return undefined; // they closed the share menu
      $("shareStatus").innerHTML = `Copy this link: <span class="link">${escapeHtml(shareUrl)}</span>`;
    }
    return undefined;
  }
  const NEWS = `<p id="settingsStatus" role="status" tabindex="-1"></p><p id="settingsError" class="error" role="alert"></p>`;

  function showSettings(news = "") {
    const days = settings?.photoDays;
    const choice = (value, text) =>
      `<label class="choice"><input type="radio" name="days" value="${value}" ${days === value ? "checked" : ""} /><span>${text}</span></label>`;
    page(
      "Settings",
      `${alertsHtml()}
      ${
        settings
          ? `<section>
              <h3>Photos</h3>
              ${settings.photosUnfinished ? `<p class="warning">The last change didn't finish, so some photos may still be kept for the old time. Select Save to finish it.</p>` : ""}
              <form id="photoForm" novalidate>
                <fieldset>
                  <legend>How long should DoorCheck keep photos of visits?</legend>
                  ${choice(30, "30 days")}
                  ${choice(7, "7 days")}
                </fieldset>
                <button type="submit">Save</button>
              </form>
            </section>`
          : ""
      }
      ${NEWS}
      <section>
        <h3 id="planHead">Your plan</h3>
        <div id="subStatus" class="sub-status" role="group" aria-labelledby="planHead">Loading…</div>
        <p>To change your plan or the devices you share, open the Ring app and go to My Apps.</p>
      </section>
      <section>
        <h3>More</h3>
        <ul class="links">
          ${settings ? `<li><a href="#/past-visits">Past visits</a></li>` : `<li><a href="#/setup">Set up DoorCheck</a></li>`}
          <li><a href="/privacy">What we store and for how long</a></li>
        </ul>
      </section>
      ${settings?.shareUrl ? SHARE : ""}
      <section>
        <h3>Your account</h3>
        <button type="button" id="signOut" class="ghost">Sign out</button>
        <button type="button" id="everywhere" class="ghost">Sign out on all devices</button>
        <button type="button" id="delete" class="danger">Delete my account and data</button>
      </section>`
    );
    showPlan();
    if (news) announce(news);
    app.querySelectorAll("[data-setting]").forEach((el) =>
      el.addEventListener("change", () => {
        const kept = keepChoice(el.dataset.setting, settingValue(el));
        $("choiceStatus").textContent = kept
          ? "Saved in this browser. It applies once you finish setup here."
          : "This browser can't save that. You can choose again after setup.";
      })
    );
    $("photoForm")?.addEventListener("submit", (event) => {
      event.preventDefault();
      if (working) return undefined;
      const chosen = Number(new FormData(event.target).get("days"));
      if (chosen === 7 && (days !== 7 || settings.photosUnfinished)) return confirmSeven();
      if (chosen === days && !settings.photosUnfinished) {
        $("settingsStatus").textContent = `Photos are already kept for ${days} days.`;
        return undefined;
      }
      return busy(() => save(chosen), "Saving…");
    });
    on("signOut", () => busy(onSignOut, "Signing out…"));
    on("everywhere", confirmEverywhere);
    on("delete", confirmDelete);
    on("share", share);
  }

  /** Before setup, the choices are made here. After it, on the owner's own alert page. */
  function alertsHtml() {
    if (settings) {
      return settings.notifyLink
        ? `<section>
            <h3>Alerts and emails</h3>
            <p>Choose notifications, email alerts, quiet notifications for expected visitors, and how often you get the summary email.</p>
            <a class="button ghost" href="${escapeHtml(settings.notifyLink)}&back">Your alerts and emails</a>
          </section>`
        : "";
    }
    const { emailAlerts = true, expectedAlerts = false, weeklySummary = true } = readChoices();
    const choice = (setting, on, text, note = "") =>
      `<label class="choice"><input type="checkbox" data-setting="${setting}" ${on ? "checked" : ""} />
        <span>${text}${note ? ` <small>${note}</small>` : ""}</span></label>`;
    return `<section>
      <h3>Alerts and emails</h3>
      <p>Choose what you want to get once DoorCheck is set up. You can change it later.</p>
      ${choice("emailAlerts", emailAlerts, "Email alerts when someone rings and nobody's expected")}
      ${choice("expectedAlerts", expectedAlerts, "Quiet notification when an expected visitor rings", "Needs notifications turned on")}
      ${summaryChoice("summaryEmail", weeklySummary)}
      <p id="choiceStatus" role="status"></p>
    </section>`;
  }

  async function save(days) {
    const saved = await keepPhotosFor(days);
    if (stopped) return;
    settings = saved;
    showSettings(
      days === 7
        ? "Saved. Older photos are deleted, and new ones are kept for 7 days."
        : "Saved. The photos you still have, and new ones, are kept for 30 days from when they were taken."
    );
  }

  function confirmSeven() {
    page(
      "Keep photos for 7 days?",
      `<p>Photos older than 7 days are deleted right away. You can't get them back.</p>
       <p>Newer photos are deleted when they're 7 days old. Your list of past visits stays.</p>
       ${NEWS}
       <button type="button" id="confirm" class="danger">Delete older photos</button>
       <button type="button" id="back" class="ghost">Cancel</button>`
    );
    on("confirm", () => busy(() => save(7), "Deleting older photos…"));
    on("back", load);
  }

  function confirmEverywhere() {
    page(
      "Sign out on all devices?",
      `<p>You'll be signed out of DoorCheck in every browser, including this one. To sign back in, you'll need a code from your email.</p>
       <p>Alerts don't stop. Phones and browsers with notifications on keep getting them. To turn those off, go to Your alerts and emails in Settings. Links we've already sent work until they expire.</p>
       ${NEWS}
       <button type="button" id="confirm">Sign out on all devices</button>
       <button type="button" id="back" class="ghost">Cancel</button>`
    );
    on("confirm", () =>
      busy(async () => {
        await logoutEverywhere();
        await onSignOut();
      }, "Signing out…")
    );
    on("back", load);
  }

  function confirmDelete() {
    page(
      "Delete your account?",
      `<p>This permanently deletes everything DoorCheck stores about you and your family:</p>
       <ul class="plain-list">
         <li>your household and your family's details</li>
         <li>every visit and photo</li>
         <li>your DoorCheck account and its link to Ring</li>
       </ul>
       <p>Alerts stop for the whole family. This can't be undone.</p>
       <p>Your Ring account, devices, and recordings aren't affected. Your DoorCheck subscription isn't canceled either. To cancel it, remove DoorCheck in the Ring app, under My Apps.</p>
       ${NEWS}
       <button type="button" id="confirm" class="danger">Delete everything</button>
       <button type="button" id="back" class="ghost">Keep my account</button>`
    );
    on("confirm", () =>
      busy(async () => {
        let reference;
        try {
          ({ reference } = await deleteAccount());
        } catch (err) {
          const failed =
            err.status === 401
              ? SIGNED_OUT
              : "We couldn't finish deleting your account. Try again in a few minutes. If it keeps happening, remove DoorCheck in the Ring app, under My Apps. That deletes your data too.";
          if (stopped) return alert(failed); // they went to another page, but have to know
          $("settingsStatus").textContent = "";
          $("settingsError").textContent = failed;
          return undefined;
        }
        await onDeleted();
        if (!stopped) return showDeleted(reference);
        alert(`Your DoorCheck account is deleted. Your reference number is ${reference}.\n\n${LAST_STEP}`);
        return goHome();
      }, "Deleting…")
    );
    on("back", load);
  }

  function showDeleted(reference) {
    page(
      "Your account is deleted",
      `<p>DoorCheck has deleted your household, visits, photos, and account.</p>
       <p>${LAST_STEP}</p>
       <p>Your reference number is <strong>${escapeHtml(reference)}</strong>. Give it to us if you ever have a question about this deletion.</p>`
    );
    app.querySelector(".topbar a").remove();
  }

  async function load() {
    page("Settings", `<p role="status">Loading…</p>`);
    try {
      settings = await fetchSettings();
      if (settings) forgetChoices(); // from now on they're on the owner's alert page
      if (!stopped) showSettings();
    } catch (err) {
      if (stopped) return;
      // Signing out and deleting have to work even if the rest doesn't load.
      settings = null;
      page(
        "Settings",
        `<p class="error" role="alert">${escapeHtml(err.status === 401 ? SIGNED_OUT : "We couldn't load your settings. Check your internet connection and try again.")}</p>
         ${NEWS}
         <button type="button" id="again">Try again</button>
         <button type="button" id="signOut" class="ghost">Sign out</button>
         <button type="button" id="delete" class="danger">Delete my account and data</button>`
      );
      on("again", () => {
        reloadPlan();
        load();
      });
      on("signOut", () => busy(onSignOut, "Signing out…"));
      on("delete", confirmDelete);
    }
  }

  load();
  return () => {
    stopped = true;
  };
}
