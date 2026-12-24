import { fetchHousehold, fetchSetupDevices, saveHousehold, saveMySettings } from "./api.js";
import { forgetChoices, readChoices } from "./alertChoices.js";
import { forgetSteps } from "./homePage.js";
import { escapeHtml } from "./html.js";

const TIME_ZONES = [
  ["America/New_York", "Eastern"],
  ["America/Chicago", "Central"],
  ["America/Denver", "Mountain"],
  ["America/Phoenix", "Arizona"],
  ["America/Los_Angeles", "Pacific"],
  ["America/Anchorage", "Alaska"],
  ["Pacific/Honolulu", "Hawaii"],
  ["America/Puerto_Rico", "Puerto Rico"],
];

const REASONS = {
  no_button: "has no doorbell button",
  encrypted: "has end-to-end encryption on, so DoorCheck can't show who's there",
};

// Field name (as the server reports it) -> the control it belongs to, in page
// order, and the message for each problem.
const FIELDS = {
  doorbells: {
    required: "Pick at least one doorbell.",
    too_many: "Pick 5 doorbells or fewer.",
    unavailable: "DoorCheck can't use one of these doorbells anymore. Reload the page and pick again.",
    different_homes: "These doorbells are at different addresses. Pick the ones at your parent's home.",
  },
  parentName: { required: "Enter their first name.", too_long: "Use 40 characters or fewer." },
  nickname: { too_long: "Use 40 characters or fewer." },
  phone: { invalid: "Enter a full phone number, like (202) 555-0143, or leave it empty." },
  timeZone: { required: "Pick their time zone.", invalid: "Pick a time zone from the list." },
  yourName: { required: "Enter your first name.", too_long: "Use 40 characters or fewer." },
  pronoun: { required: "Pick one." },
};

const page = (body) => `
  <header class="topbar"><h1>DoorCheck</h1><a href="#/">Home</a></header>
  <main class="center"><div class="card setup">${body}</div></main>`;

const message = (title, ...paragraphs) =>
  `<h2 tabindex="-1">${escapeHtml(title)}</h2>${paragraphs.map((p) => `<p>${escapeHtml(p)}</p>`).join("")}`;

/** "+12025550143" as people write it. */
function localPhone(phone) {
  const us = /^\+1(\d{3})(\d{3})(\d{4})$/.exec(phone ?? "");
  return us ? `(${us[1]}) ${us[2]}-${us[3]}` : (phone ?? "");
}

/**
 * Where the account owner enters the parent's details, picks the doorbells,
 * and adds themselves as the first person to alert. Also used to edit them.
 * `isPaused` says if there's no plan, so the last screen doesn't promise alerts.
 */
export function renderSetupPage(app, { isPaused }) {
  let stopped = false;
  const $ = (selector) => app.querySelector(selector);

  function show(html) {
    app.innerHTML = page(html);
    $("h2")?.focus();
  }

  function showProblem(title, text) {
    show(`${message(title, text)}<button type="button" id="again">Try again</button>`);
    $("#again").addEventListener("click", load);
  }

  async function load() {
    app.innerHTML = page(`<p role="status">Loading your doorbells…</p>`);
    let household;
    let devices;
    let devicesError;
    try {
      [household, devices] = await Promise.all([
        fetchHousehold(),
        fetchSetupDevices().catch((err) => {
          devicesError = err;
          return { doorbells: [], others: [] };
        }),
      ]);
    } catch {
      if (!stopped) showProblem("Couldn't load your details", "Check your internet connection and try again.");
      return;
    }
    if (stopped) return;

    if (devicesError?.code === "relink_required") {
      show(
        message(
          "Reconnect DoorCheck to Ring",
          "DoorCheck can't reach your Ring account anymore. In the Ring app, go to the Ring Appstore and add DoorCheck again."
        )
      );
      return;
    }
    // Doorbells that were picked before but that Ring doesn't list right now.
    const listed = new Set([...devices.doorbells, ...devices.others].map((d) => d.id));
    const missing = (household?.doorbells ?? []).filter((d) => !listed.has(d.id));
    const doorbells = [...devices.doorbells, ...missing.map((d) => ({ ...d, missing: true }))];
    if (doorbells.length) return showForm(household, doorbells, devices.others, Boolean(devicesError));
    if (devicesError) return showProblem("Couldn't load your doorbells", "Ring didn't answer. This is usually temporary.");
    showNoDoorbell(devices.others);
  }

  function showNoDoorbell(others) {
    show(`${message(
      "DoorCheck needs a Ring doorbell",
      others.length
        ? "None of the devices you shared can be used:"
        : "You haven't shared any devices with DoorCheck."
    )}
      ${otherDevices(others)}
      <p>To share a doorbell, open the Ring app, go to Ring My Apps, and add it to DoorCheck.
         Doorbells with end-to-end encryption may not be listed until you turn it off in the
         Ring app, under Video Encryption.</p>
      <button type="button" id="again">Check again</button>`);
    $("#again").addEventListener("click", load);
  }

  const otherDevices = (others) =>
    others.length
      ? `<ul class="others">${others
          .map((d) => `<li><strong>${escapeHtml(d.name)}</strong> ${escapeHtml(REASONS[d.reason] ?? "can't be used")}.</li>`)
          .join("")}</ul>`
      : "";

  function showForm(household, doorbells, others, ringDown) {
    const parent = household?.parent ?? {};
    const you = household?.you ?? {};
    const picked = new Set(household ? household.doorbells.map((d) => d.id) : doorbells.length === 1 ? [doorbells[0].id] : []);
    const zones = [...TIME_ZONES];
    if (household && !zones.some(([zone]) => zone === household.timeZone)) {
      zones.push([household.timeZone, household.timeZone.replace(/_/g, " ")]);
    }
    const hint = (id, text) => `<p class="field-hint" id="${id}Hint">${escapeHtml(text)}</p>`;
    const error = (id) => `<p class="error" id="${id}Error" data-error="${id}"></p>`;
    const text = (id, label, value, hintText, attributes = "") => `
      <div class="field">
        <label for="${id}">${escapeHtml(label)}</label>
        ${hintText ? hint(id, hintText) : ""}
        <input id="${id}" name="${id}" value="${escapeHtml(value ?? "")}" data-field="${id}"
          aria-describedby="${hintText ? `${id}Hint ` : ""}${id}Error" ${attributes} />
        ${error(id)}
      </div>`;
    const option = (type, name, value, label, checked, note = "") => `
      <label class="choice"><input type="${type}" name="${name}" value="${escapeHtml(value)}" data-field="${name}"
        aria-describedby="${name}Error" ${checked ? "checked" : ""} />
        <span>${escapeHtml(label)}${note ? ` <small>${escapeHtml(note)}</small>` : ""}</span></label>`;

    show(`
      ${message(
        household ? "Household details" : "Set up DoorCheck",
        household ? "Changes apply to the next ring." : "This takes about two minutes."
      )}
      ${household?.notifyLink ? `<a class="button ghost" href="${escapeHtml(household.notifyLink)}&back">Notifications on this device</a>` : ""}
      ${ringDown ? `<p role="status">Ring isn't answering right now, so only your saved doorbells are listed.</p>` : ""}
      <form id="setupForm" novalidate>
        <fieldset>
          <legend>Which doorbells should DoorCheck watch?</legend>
          ${doorbells
            .map((d) =>
              option("checkbox", "doorbells", d.id, d.name, picked.has(d.id),
                d.missing ? (ringDown ? "" : "DoorCheck can't see it. It may not be shared, or it may use end-to-end encryption") : d.online === false ? "Offline" : "")
            )
            .join("")}
          ${error("doorbells")}
          ${others.length ? `<p class="field-hint">These can't be used:</p>${otherDevices(others)}` : ""}
          <details>
            <summary>Don't see your doorbell?</summary>
            <p>Share it with DoorCheck in the Ring app, under Ring My Apps. If it uses end-to-end
               encryption, turn that off first in the Ring app, under Video Encryption.</p>
          </details>
        </fieldset>

        <fieldset>
          <legend>Who lives there?</legend>
          ${household ? "" : `<p class="field-hint">Ask them first if it's OK that their family sees photos and live video from the doorbell.</p>`}
          ${text("parentName", "Their first name", parent.name, "", 'autocomplete="off" required')}
          ${text("nickname", "What you call them (optional)", parent.nickname, "Like Mom or Grandpa. Messages use this instead of their name.", 'autocomplete="off"')}
          ${text("phone", "Their phone number (optional)", localPhone(parent.phone), "Adds a Call button to your alerts, so you can tell them whether to open the door. DoorCheck never calls or texts them.", 'type="tel" autocomplete="off"')}
          <div class="field">
            <label for="timeZone">Their time zone</label>
            ${hint("timeZone", "Filled in from your doorbell's state when we can. Check that it's right.")}
            <select id="timeZone" name="timeZone" data-field="timeZone" required aria-describedby="timeZoneHint timeZoneError">
              <option value="">Pick one</option>
              ${zones.map(([zone, label]) => `<option value="${escapeHtml(zone)}">${escapeHtml(label)}</option>`).join("")}
            </select>
            ${error("timeZone")}
          </div>
        </fieldset>

        <fieldset>
          <legend>About you</legend>
          <p class="field-hint">${household ? "DoorCheck alerts you" : "You'll be the first person DoorCheck alerts"}${
            you.email && you.emailAlerts !== false ? `, by email at ${escapeHtml(you.email)} and on any phone where you turn on notifications` : ""
          }.</p>
          ${text("yourName", "Your first name", you.name, "", 'autocomplete="given-name" required')}
          <div class="field">
            <label for="pronoun">How should messages refer to you?</label>
            <select id="pronoun" name="pronoun" data-field="pronoun" aria-describedby="pronounError">
              <option value="they">They ("They'll call you")</option>
              <option value="she">She ("She'll call you")</option>
              <option value="he">He ("He'll call you")</option>
            </select>
            ${error("pronoun")}
          </div>
        </fieldset>

        <p class="error" id="formError" role="alert"></p>
        <button type="submit">Save</button>
      </form>`);

    const form = $("#setupForm");
    const zone = $("#timeZone");
    $("#pronoun").value = you.pronoun ?? "they";

    // Follow the picked doorbell's state until the owner picks a time zone.
    let zonePicked = Boolean(household);
    if (household) zone.value = household.timeZone;
    const checkedValues = (name) => [...form.querySelectorAll(`[name="${name}"]:checked`)].map((el) => el.value);
    function suggestZone() {
      if (zonePicked) return;
      const [first] = checkedValues("doorbells");
      zone.value = doorbells.find((d) => d.id === first)?.timeZone ?? "";
    }
    suggestZone();
    zone.addEventListener("change", () => (zonePicked = true));
    form.addEventListener("change", (e) => {
      if (e.target.name === "doorbells") suggestZone();
    });

    function showErrors(fields) {
      let first;
      for (const [field, messages] of Object.entries(FIELDS)) {
        const problem = fields[field] && (messages[fields[field]] ?? "Check this.");
        $(`[data-error="${field}"]`).textContent = problem ?? "";
        const controls = form.querySelectorAll(`[data-field="${field}"]`);
        controls.forEach((el) => (problem ? el.setAttribute("aria-invalid", "true") : el.removeAttribute("aria-invalid")));
        if (problem) first ??= controls[0];
      }
      first?.focus();
    }

    form.addEventListener("submit", async (e) => {
      e.preventDefault();
      const button = form.querySelector('button[type="submit"]');
      if (button.disabled) return;
      showErrors({});
      $("#formError").textContent = "";
      button.disabled = true;
      button.textContent = "Saving…";
      const value = (name) => form.elements[name].value;
      try {
        const saved = await saveHousehold({
          doorbells: checkedValues("doorbells"),
          parent: {
            name: value("parentName"),
            nickname: value("nickname"),
            phone: value("phone"),
            channel: "none", // Alexa isn't in v1 (D-032)
          },
          timeZone: value("timeZone"),
          you: { name: value("yourName"), pronoun: value("pronoun") },
        });
        if (!household) forgetSteps();
        const choicesSaved = await saveChoices(saved);
        if (!stopped) showDone(saved, choicesSaved);
      } catch (err) {
        if (stopped) return;
        button.disabled = false;
        button.textContent = "Save";
        if (err.fields) return showErrors(err.fields);
        $("#formError").textContent =
          err.code === "relink_required"
            ? "DoorCheck can't reach your Ring account anymore. In the Ring app, go to the Ring Appstore and add DoorCheck again."
            : err.status === 401
              ? "You've been signed out. Open the Home page to sign in again."
              : "We couldn't save this. Check your internet connection and try again.";
        button.focus();
      }
    });
  }

  /** Alert choices made in Settings before there was a home to save them for. */
  async function saveChoices({ you, notifyLink }) {
    const choices = readChoices();
    if (!Object.keys(choices).length) return true;
    try {
      const token = new URLSearchParams(notifyLink.split("?")[1]).get("t");
      you.emailAlerts = (await saveMySettings(token, choices)).emailAlerts;
      forgetChoices();
      return true;
    } catch {
      return false;
    }
  }

  function showDone({ parent, doorbells, you, notifyLink }, choicesSaved) {
    const name = parent.nickname || parent.name;
    const paused = isPaused();
    const steps = [
      paused
        ? "DoorCheck is paused because there's no active plan. To start alerts, subscribe in the Ring Appstore, in the Ring app."
        : `DoorCheck is watching ${doorbells.map((d) => d.name).join(" and ")}.`,
      you.email && you.emailAlerts
        ? `${paused ? "After that, when" : "When"} someone rings, we'll email you at ${you.email}. Turn on notifications to hear about it sooner.`
        : "Alert emails are off, so make sure notifications are on. Otherwise DoorCheck can't reach you.",
      `DoorCheck doesn't talk to ${name}. When you get an alert, call them.`,
      ...(choicesSaved ? [] : ["We couldn't save the alert choices you made in Settings. Turn on notifications opens the page where you can make them again."]),
    ];
    show(`
      ${message("Your details are saved")}
      <ul class="others">${steps.map((s) => `<li>${escapeHtml(s)}</li>`).join("")}</ul>
      <a class="button" href="${escapeHtml(notifyLink)}&back">Turn on notifications here</a>
      <a class="button ghost" href="#/">See the next steps</a>`);
  }

  load();
  return () => {
    stopped = true;
  };
}
