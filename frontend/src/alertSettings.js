import { markWrong } from "./html.js";
import { leaveFamily, saveMyEmail, saveMySettings } from "./api.js";

const PROBLEMS = {
  invalid_email: "Check the email address.",
  too_many_emails: "DoorCheck has sent as many emails as it can today. Try again tomorrow.",
  link_expired: "This link has expired. Ask for a new setup link.",
  not_found: "You're no longer on this family's DoorCheck.",
};

/** How often someone gets the summary email. `attributes` go on the select. */
export const summaryChoice = (id, value, attributes = "") => `
  <div class="field">
    <label for="${id}">Summary email</label>
    <select id="${id}" data-setting="weeklySummary" ${attributes}>
      ${[["true", "Every Sunday evening"], ["monthly", "First Sunday of the month"], ["false", "Off"]]
        .map(([v, label]) => `<option value="${v}" ${v === String(value) ? "selected" : ""}>${label}</option>`)
        .join("")}
    </select>
  </div>`;

/** What a changed setting should be saved as. */
export const settingValue = ({ type, checked, value }) =>
  type === "checkbox" ? checked : value === "monthly" ? value : value === "true";

/** A family member's own alert settings, shown under their notification setup. `onLeft` is called once they have left. */
export function renderAlertSettings(section, token, settings, onLeft) {
  section.innerHTML = `
    <h2>Other alert settings</h2>
    <label class="choice" id="emailChoice"><input type="checkbox" data-setting="emailAlerts" /><span></span></label>
    <label class="choice"><input type="checkbox" data-setting="expectedAlerts" />
      <span>Quiet notification when an expected visitor rings <small>Needs notifications turned on</small></span></label>
    <div id="weeklyChoice">${summaryChoice("summaryEmail", settings.weeklySummary)}</div>
    <form novalidate ${settings.ownEmail ? "" : "hidden"}>
      <p id="pendingEmail"></p>
      <div class="field">
        <label for="myEmail"></label>
        <input id="myEmail" type="email" autocomplete="email" />
      </div>
      <button type="submit" class="ghost">Send a confirmation link</button>
    </form>
    <p id="settingsStatus" role="status"></p>
    <p id="settingsError" class="error" role="alert"></p>
    <div id="leaving" ${settings.ownEmail ? "" : "hidden"}>
      <button type="button" class="ghost" id="leave">Leave this family</button>
      <div id="leaveQuestion" hidden>
        <h3>Leave this family?</h3>
        <p>You won't get alerts anymore, and your links stop working. DoorCheck deletes your name, email, and settings, and tells the person who invited you.</p>
        <button type="button" class="danger" id="confirmLeave">Leave</button>
        <button type="button" class="ghost" id="stay">Cancel</button>
      </div>
    </div>`;
  const $ = (selector) => section.querySelector(selector);
  const status = $("#settingsStatus");
  const error = $("#settingsError");
  const field = $("#myEmail");

  function update() {
    const { email, pendingEmail, emailAlerts, expectedAlerts, weeklySummary } = settings;
    $("#emailChoice").hidden = $("#weeklyChoice").hidden = !email;
    $("#emailChoice span").textContent = `Email alerts to ${email}`;
    $('[data-setting="emailAlerts"]').checked = emailAlerts;
    $('[data-setting="expectedAlerts"]').checked = expectedAlerts;
    $('[data-setting="weeklySummary"]').value = String(weeklySummary);
    $("#pendingEmail").hidden = !pendingEmail;
    $("#pendingEmail").textContent =
      `${pendingEmail} isn't confirmed yet, so it doesn't get alerts. ` +
      "Open the link in DoorCheck's email to you, or send it again.";
    $('[for="myEmail"]').textContent = email ? "Use a different email" : "Get alerts by email too";
  }

  // One save at a time, in the order they were made.
  let waiting = 0;
  let queue = Promise.resolve();
  function save(action, done) {
    waiting += 1;
    status.textContent = error.textContent = "";
    queue = queue.then(async () => {
      try {
        settings = await action();
        status.textContent = done(settings);
      } catch (err) {
        error.textContent = PROBLEMS[err.code] ?? "That didn't work. Check your internet connection and try again.";
      }
      waiting -= 1;
      if (!waiting) update(); // also puts back a checkbox that wasn't saved
    });
    return queue;
  }

  section.addEventListener("change", ({ target }) => {
    const { setting } = target.dataset;
    const value = settingValue(target);
    if (setting) save(() => saveMySettings(token, { [setting]: value }), () => "Saved.");
  });
  $("form").addEventListener("submit", async (e) => {
    e.preventDefault();
    const email = field.value.trim();
    const button = $("form button");
    if (button.disabled) return;
    markWrong(e.target, "settingsError");
    if (!email || !field.validity.valid) {
      error.textContent = PROBLEMS.invalid_email;
      markWrong(e.target, "settingsError", field);
      field.focus();
      return;
    }
    button.disabled = true;
    await save(
      () => saveMyEmail(token, email),
      ({ pendingEmail, confirmationSent }) =>
        !pendingEmail
          ? `Email alerts to ${email} are on.`
          : confirmationSent
            ? `We sent a link to ${email}.`
            : "The email didn't go out. Try again in a few minutes."
    );
    button.disabled = false;
    if (document.activeElement === document.body) (error.textContent ? field : button).focus();
  });

  function askToLeave(asking) {
    $("#leave").hidden = asking;
    $("#leaveQuestion").hidden = !asking;
    $(asking ? "#stay" : "#leave").focus();
  }
  $("#leave").addEventListener("click", () => askToLeave(true));
  $("#stay").addEventListener("click", () => askToLeave(false));
  $("#confirmLeave").addEventListener("click", async ({ target }) => {
    if (target.getAttribute("aria-disabled")) return;
    target.setAttribute("aria-disabled", "true"); // `disabled` would drop the keyboard focus
    status.textContent = error.textContent = "";
    try {
      await leaveFamily(token);
      onLeft();
    } catch (err) {
      error.textContent = PROBLEMS[err.code] ?? "That didn't work. Check your internet connection and try again.";
      target.removeAttribute("aria-disabled");
    }
  });

  field.value = settings.pendingEmail ?? "";
  update();
  section.hidden = false;
}
