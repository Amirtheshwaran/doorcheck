import { fetchVisitors, pauseAlerts, removeWindow, saveQuietHours, saveWindow } from "./api.js";
import { escapeHtml, markWrong } from "./html.js";

const DAYS = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];
const COMMON = ["Home aide", "Meal delivery", "Cleaner", "Therapist"];
const PROBLEMS = {
  label: "Enter who's coming, up to 40 characters.",
  days: "Pick at least one day.",
  date: "Pick a date.",
  times: "Enter a start and an end time.",
  same_time: "The start and end can't be the same time.",
  invalid_window: "Check the visit's details.",
  invalid_times: "Enter a start and an end time that aren't the same.",
  window_past: "That time has already passed. Pick a later one.",
  windows_full: "You've added as many visits as DoorCheck can hold. Remove one first.",
  not_found: "That visit is over or was removed.",
  over: "That visit is over or was removed. To save this as a new one, select Add visit.",
  unsaved: "You're still filling in a visit. Save it or clear it first.",
  relink_required:
    "DoorCheck can't reach your Ring account anymore. In the Ring app, go to the Ring Appstore and add DoorCheck again.",
};

const problem = (err) =>
  PROBLEMS[err.code] ??
  (err.status === 401
    ? "You've been signed out. Open the Home page to sign in again."
    : "That didn't work. Check your internet connection and try again.");

const plain = (text) => text.replace(/[\u202f\u00a0]/g, " ");

/** "Wed, Dec 23, 8:00 AM" on the clock at the parent's home. */
export const formatMoment = (at, timeZone) =>
  plain(
    new Intl.DateTimeFormat("en-US", {
      timeZone, weekday: "short", month: "short", day: "numeric", hour: "numeric", minute: "2-digit",
    }).format(new Date(at))
  );

/** "Eastern Time" */
const zoneName = (timeZone) =>
  new Intl.DateTimeFormat("en-US", { timeZone, timeZoneName: "longGeneric" })
    .formatToParts(new Date())
    .find((p) => p.type === "timeZoneName").value;

/** Run `done` once `at` has passed, even if the phone slept through it. Returns a way to stop. */
export function whenPast(at, done) {
  const check = () => {
    if (Date.now() < at) return;
    stop();
    done();
  };
  const timer = setTimeout(check, Math.max(0, at - Date.now()) + 500);
  const stop = () => {
    clearTimeout(timer);
    document.removeEventListener("visibilitychange", check);
  };
  document.addEventListener("visibilitychange", check);
  return stop;
}

const formatClock = (clock) =>
  plain(
    new Intl.DateTimeFormat("en-US", { timeZone: "UTC", hour: "numeric", minute: "2-digit" }).format(
      new Date(`2000-01-01T${clock}Z`)
    )
  );

const formatDate = (date) =>
  new Intl.DateTimeFormat("en-US", {
    timeZone: "UTC", weekday: "long", month: "long", day: "numeric", year: "numeric",
  }).format(new Date(`${date}T00:00Z`));

const formatTimes = ({ start, end }) =>
  `${formatClock(start)} to ${formatClock(end)}${end < start ? " the next day" : ""}`;

const formatDays = (days) =>
  days.length === 7
    ? "Every day"
    : days.join() === "1,2,3,4,5"
      ? "Every weekday"
      : `Every ${new Intl.ListFormat("en-US").format(days.map((d) => DAYS[d]))}`;

/** Where the account owner says who's expected and when, and pauses alerts. */
export function renderVisitorsPage(app) {
  app.innerHTML = `
    <header class="topbar"><h1>DoorCheck</h1><a href="#/">Home</a></header>
    <main class="center"><div class="card setup family">
      <h2 tabindex="-1">Visitors</h2>
      <div id="loading"><p role="status">Loading…</p></div>
      <div id="schedule" hidden>
        <p id="intro"></p>
        <p id="zone"></p>
        <ul class="people" id="windows"></ul>
      </div>
      <p id="visitorStatus" role="status"></p>
      <p id="visitorError" class="error" role="alert"></p>
      <div id="forms" hidden>
        <section>
          <h3 id="windowHeading" tabindex="-1">Add an expected visit</h3>
          <form id="windowForm" novalidate>
            <div class="field">
              <label for="label">Who's coming?</label>
              <p class="field-hint" id="labelHint">Type a name, or pick one below</p>
              <input id="label" name="label" maxlength="40" autocomplete="off" aria-describedby="labelHint" />
              <div class="answers" role="group" aria-label="Common visitors">${COMMON.map(
                (name) => `<button type="button" class="ghost" data-label="${name}">${name}</button>`
              ).join("")}</div>
            </div>
            <fieldset>
              <legend>How often?</legend>
              <label class="choice"><input type="radio" name="type" value="weekly" checked /><span>Every week</span></label>
              <label class="choice"><input type="radio" name="type" value="once" /><span>One time</span></label>
            </fieldset>
            <fieldset id="daysField">
              <legend>Which days?</legend>
              <div class="days">${DAYS.map(
                (day, i) => `<label class="choice"><input type="checkbox" name="day" value="${i}" /><span>${day}</span></label>`
              ).join("")}</div>
            </fieldset>
            <div class="field" id="dateField" hidden>
              <label for="date">Which date?</label>
              <input id="date" name="date" type="date" />
            </div>
            <div class="times">
              <div class="field"><label for="start">From</label><input id="start" name="start" type="time" aria-describedby="overnight" /></div>
              <div class="field"><label for="end">To</label><input id="end" name="end" type="time" aria-describedby="overnight" /></div>
            </div>
            <p class="field-hint" id="overnight" role="status"></p>
            <div class="field">
              <label for="note">Note (optional)</label>
              <input id="note" name="note" maxlength="200" autocomplete="off" />
            </div>
            <p id="windowError" class="error" role="alert"></p>
            <button type="submit">Add visit</button>
            <button type="button" class="ghost" id="cancelEdit">Clear</button>
          </form>
        </section>
        <section>
          <h3>Pause alerts</h3>
          <div id="pause"></div>
          <p id="pauseStatus" role="status"></p>
          <p id="pauseError" class="error" role="alert"></p>
        </section>
        <section>
          <h3>Quiet hours</h3>
          <form id="quietForm" novalidate>
            <p>An unexpected ring in these hours is marked as a late ring. Expected visits still count as expected.</p>
            <div class="times">
              <div class="field"><label for="quietStart">From</label><input id="quietStart" type="time" /></div>
              <div class="field"><label for="quietEnd">To</label><input id="quietEnd" type="time" /></div>
            </div>
            <p id="quietStatus" role="status"></p>
            <p id="quietError" class="error" role="alert"></p>
            <button type="submit" class="ghost">Save quiet hours</button>
          </form>
        </section>
      </div>
    </div></main>`;

  const $ = (selector) => app.querySelector(selector);
  const form = $("#windowForm");
  let stopped = false;
  let schedule;
  let editing = null;
  let busy = false;
  let opened = ""; // the form as it was opened, to spot unsaved changes
  let stopWaiting = () => {};

  async function load() {
    try {
      schedule = await fetchVisitors();
    } catch (err) {
      if (stopped) return;
      if (err.code === "not_set_up") {
        $("#loading").innerHTML = `<p>Add your parent's details first. Then you can add visitors.</p>
          <a class="button" href="#/setup">Finish setup</a>`;
        return;
      }
      $("#loading").innerHTML = `<button type="button" id="again">Try again</button>`;
      $("#visitorError").textContent = problem(err);
      $("#again").addEventListener("click", () => {
        $("#visitorError").textContent = "";
        $("h2").focus();
        load();
      });
      return;
    }
    if (stopped) return;
    $("#loading").hidden = true;
    $("#schedule").hidden = $("#forms").hidden = false;
    $("#quietStart").value = schedule.quietHours.start;
    $("#quietEnd").value = schedule.quietHours.end;
    draw();
  }

  const windowCard = (w) => `<li class="person">
      <h3>${escapeHtml(w.label)}</h3>
      <p>${escapeHtml(w.type === "weekly" ? formatDays(w.days) : formatDate(w.date))}</p>
      <p>${escapeHtml(formatTimes(w))}</p>
      ${w.note ? `<p class="field-hint">${escapeHtml(w.note)}</p>` : ""}
      <div class="answers">
        <button type="button" class="ghost" data-edit="${escapeHtml(w.id)}" aria-label="Edit, ${escapeHtml(w.label)}">Edit</button>
        <button type="button" class="ghost" data-remove="${escapeHtml(w.id)}" aria-label="Remove, ${escapeHtml(w.label)}">Remove</button>
      </div>
    </li>`;

  function draw() {
    const { parent, timeZone, windows, today, pausedUntil } = schedule;
    $("#intro").textContent = windows.length
      ? `DoorCheck goes by the time, not by who's there. If anyone rings ${parent}'s doorbell during these visits, nobody gets the usual alert.`
      : `Add the visits you're expecting, like a home aide. When someone rings ${parent}'s doorbell at that time, nobody gets the usual alert.`;
    $("#zone").textContent = `Times are on the clock at ${parent}'s home (${zoneName(timeZone)}).`;
    $("#windows").hidden = !windows.length;
    $("#windows").innerHTML = windows.map(windowCard).join("");
    $("#date").min = today;
    stopWaiting();
    if (pausedUntil) {
      stopWaiting = whenPast(pausedUntil, () => {
        schedule = { ...schedule, pausedUntil: null };
        $("#pauseStatus").textContent = "Your pause has ended.";
        draw();
      });
    }
    const tomorrow = new Date(`${today}T08:00Z`);
    tomorrow.setUTCDate(tomorrow.getUTCDate() + 1);
    $("#pause").innerHTML = pausedUntil
      ? `<p class="warning">Alerts are paused until ${escapeHtml(formatMoment(pausedUntil, timeZone))}. If someone rings, nobody is told.</p>
         <button type="button" data-pause="">Turn alerts back on</button>`
      : `<p>While alerts are paused, nobody is told when someone rings.</p>
         <div class="answers">
           <button type="button" class="ghost" data-pause="1h">For 1 hour</button>
           <button type="button" class="ghost" data-pause="4h">For 4 hours</button>
           <button type="button" class="ghost" data-pause="tomorrow">Until ${escapeHtml(formatMoment(tomorrow, "UTC"))}</button>
         </div>`;
  }

  /**
   * Save something, one change at a time. The result shows in `status` or
   * `error`. `focus` is where the keyboard focus goes if the save redrew what had it.
   */
  async function run(action, done, { status = "#visitorStatus", error = "#visitorError", focus = "h2" } = {}) {
    if (busy) return false;
    busy = true;
    const from = document.activeElement;
    for (const id of ["visitorStatus", "visitorError", "windowError", "pauseStatus", "pauseError", "quietStatus", "quietError"]) {
      $(`#${id}`).textContent = "";
    }
    app.querySelectorAll("button").forEach((b) => b.setAttribute("aria-disabled", "true"));
    const sending = from?.closest("form");
    if (sending) sending.inert = true; // so nothing typed now is lost when it's done
    let saved = false;
    let message = "";
    try {
      schedule = await action();
      saved = true;
    } catch (err) {
      message = problem(err);
      if (err.code === "not_found") {
        schedule = await fetchVisitors().catch(() => schedule);
        message = PROBLEMS.over;
        editing = null; // what they typed stays, to add as a new visit
        if (!stopped) nameForm();
      }
    }
    busy = false;
    if (sending) sending.inert = false;
    if (stopped) return false;
    draw();
    app.querySelectorAll("button").forEach((b) => b.removeAttribute("aria-disabled"));
    if (saved) $(status).textContent = done();
    else $(error).textContent = message;
    // Don't pull the focus away if they've moved on to something else.
    if (document.activeElement === document.body) (from.isConnected ? from : $(focus)).focus();
    return saved;
  }

  function showType() {
    const once = form.elements.type.value === "once";
    $("#daysField").hidden = once;
    $("#dateField").hidden = !once;
  }

  function showOvernight() {
    const [start, end] = [$("#start").value, $("#end").value];
    const text = start && end && end < start ? `This visit runs past midnight, until ${formatClock(end)} the next day.` : "";
    if ($("#overnight").textContent !== text) $("#overnight").textContent = text;
  }

  const typed = () => JSON.stringify([...new FormData(form)]);

  function nameForm(label) {
    $("#windowHeading").textContent = label ? `Edit ${label}` : "Add an expected visit";
    form.querySelector("[type=submit]").textContent = label ? "Save changes" : "Add visit";
    $("#cancelEdit").textContent = label ? "Cancel" : "Clear";
  }

  function edit(window) {
    editing = window?.id ?? null;
    form.reset();
    if (window) {
      $("#label").value = window.label;
      form.elements.type.value = window.type;
      for (const box of form.elements.day) box.checked = Boolean(window.days?.includes(Number(box.value)));
      $("#date").value = window.date ?? "";
      $("#start").value = window.start;
      $("#end").value = window.end;
      $("#note").value = window.note ?? "";
    }
    nameForm(window?.label);
    $("#windowError").textContent = "";
    markWrong(form, "windowError");
    showType();
    showOvernight();
    opened = typed();
  }
  const stopEditing = () => edit(null);

  form.addEventListener("click", ({ target }) => {
    if (!busy && target.dataset.label) $("#label").value = target.dataset.label;
  });

  $("#windows").addEventListener("click", async ({ target }) => {
    const { edit: editId, remove } = target.closest("button")?.dataset ?? {};
    if (busy) return;
    if (editId) {
      $("#windowError").textContent = "";
      if (typed() !== opened) {
        $("#windowError").textContent = PROBLEMS.unsaved;
        $("#windowHeading").focus();
        return;
      }
      edit(schedule.windows.find((w) => w.id === editId));
      $("#windowHeading").focus();
      $("#windowHeading").scrollIntoView({ block: "start" });
    }
    if (remove) {
      const { label } = schedule.windows.find((w) => w.id === remove);
      const removed = await run(() => removeWindow(remove), () => `Removed ${label}.`);
      if (removed && editing === remove) stopEditing();
    }
  });

  $("#pause").addEventListener("click", ({ target }) => {
    const option = target.closest("button")?.dataset.pause;
    if (option === undefined) return;
    run(
      () => pauseAlerts(option || null),
      () => (option ? `Alerts are paused until ${formatMoment(schedule.pausedUntil, schedule.timeZone)}.` : "Your pause has ended."),
      { status: "#pauseStatus", error: "#pauseError", focus: "#pause button" }
    );
  });

  form.addEventListener("change", ({ target }) => {
    if (target.name === "type") showType();
    showOvernight();
  });
  $("#cancelEdit").addEventListener("click", () => {
    if (busy) return;
    stopEditing();
    $("#windowHeading").focus();
  });

  form.addEventListener("submit", async (e) => {
    e.preventDefault();
    if (busy) return;
    const type = form.elements.type.value;
    const days = [...form.elements.day].filter((d) => d.checked).map((d) => Number(d.value));
    const window = {
      label: $("#label").value.trim(),
      type,
      ...(type === "weekly" ? { days } : { date: $("#date").value }),
      start: $("#start").value,
      end: $("#end").value,
      note: $("#note").value.trim(),
    };
    markWrong(form, "windowError");
    const refuse = (field, code) => {
      const fields = [...app.querySelectorAll(field)];
      $("#windowError").textContent = PROBLEMS[code];
      markWrong(form, "windowError", fields);
      fields[0].focus();
    };
    if (!window.label) return refuse("#label", "label");
    if (type === "weekly" && !days.length) return refuse("#daysField input", "days");
    if (type === "once" && !window.date) return refuse("#date", "date");
    if (!window.start) return refuse("#start", "times");
    if (!window.end) return refuse("#end", "times");
    if (window.start === window.end) return refuse("#end", "same_time");
    const changing = editing;
    const saved = await run(
      () => saveWindow(changing, window),
      () => `${changing ? "Saved" : "Added"} ${window.label}. This applies from the next ring.`,
      { error: "#windowError" }
    );
    if (!saved) return;
    stopEditing();
    $("h2").focus();
  });

  $("#quietForm").addEventListener("submit", (e) => {
    e.preventDefault();
    const hours = { start: $("#quietStart").value, end: $("#quietEnd").value };
    markWrong(e.target, "quietError");
    if (!hours.start || !hours.end || hours.start === hours.end) {
      const field = hours.start ? $("#quietEnd") : $("#quietStart");
      $("#quietError").textContent = PROBLEMS.invalid_times;
      markWrong(e.target, "quietError", field);
      field.focus();
      return;
    }
    run(() => saveQuietHours(hours), () => `Quiet hours are ${formatTimes(hours)}.`, {
      status: "#quietStatus",
      error: "#quietError",
    });
  });

  stopEditing();
  $("h2").focus();
  load();
  return () => {
    stopped = true;
    stopWaiting();
  };
}
