import { fetchFamily } from "./api.js";
import { CASH_RULE, cardPhone, waitLine } from "./doorCard.js";
import { CARD_PRINTED_KEY, remember } from "./homePage.js";
import { escapeHtml } from "./html.js";

const MAX_PT = 36;
const MIN_PT = 28; // the smallest the spec allows
const WRONG_NUMBER = "Enter a full phone number, like (202) 555-0143, or leave it empty.";

/**
 * Where the account owner prints the card for the parent's door. Phone numbers
 * typed here go on the card and nowhere else: they're never sent or saved.
 */
export function renderDoorCardPage(app) {
  app.innerHTML = `
    <header class="topbar"><h1>DoorCheck</h1><a href="#/">Home</a></header>
    <main class="center stack">
      <div class="card setup no-print">
        <h2 tabindex="-1">Door card</h2>
        <div id="doorCardForm"><p role="status">Loading…</p></div>
      </div>
      <div class="sheet" id="sheet" hidden></div>
    </main>`;

  const $ = (selector) => app.querySelector(selector);
  let stopped = false;
  let parent;
  let members;
  let overfull = false;

  async function load() {
    try {
      ({ parent, members } = await fetchFamily());
    } catch (err) {
      if (stopped) return;
      if (err.code === "not_set_up") {
        $("#doorCardForm").innerHTML = `<p>Add your parent's details first. Then you can print their card.</p>
          <a class="button" href="#/setup">Finish setup</a>`;
        return;
      }
      $("#doorCardForm").innerHTML = `<p class="error" role="alert">${
        err.status === 401
          ? "You've been signed out. Open the Home page to sign in again."
          : "Couldn't load your family. Check your internet connection and try again."
      }</p><button type="button" id="again">Try again</button>`;
      $("#again").addEventListener("click", reload);
      return;
    }
    if (!stopped) showForm();
  }

  function showForm() {
    $("#doorCardForm").innerHTML = `
      <p>A reminder for ${escapeHtml(parent)} not to open the door until family calls. Put it inside, by the door, where visitors can't read it.</p>
      <form novalidate>
        <fieldset>
          <legend>Who should ${escapeHtml(parent)} call?</legend>
          <p>We don't save these numbers. Leave one empty to write it in by hand.</p>
          ${members
            .map(
              ({ name }, i) => `
            <label class="choice"><input type="checkbox" id="on${i}" checked /><span>${escapeHtml(name)}</span></label>
            <div class="field" id="field${i}">
              <label for="phone${i}">${escapeHtml(name)}'s phone number</label>
              <input id="phone${i}" type="tel" autocomplete="off" aria-describedby="phoneError${i}" />
              <p id="phoneError${i}" class="error" role="status"></p>
            </div>`
            )
            .join("")}
        </fieldset>
        <p id="printError" class="error" role="alert"></p>
        ${
          canPrint
            ? `<button type="submit">Print or save as PDF</button>`
            : `<p class="warning">You can't print from the Home Screen app. Sign in to DoorCheck in Safari or on a computer, and print the card there.</p>`
        }
      </form>`;
    $("form").addEventListener("input", () => {
      $("#printError").textContent = "";
      members.forEach((_, i) => markPhone(i, false));
      draw();
    });
    // Point out a wrong number once they've finished typing it.
    $("form").addEventListener("change", () => members.forEach((_, i) => markPhone(i, true)));
    $("form").addEventListener("submit", (e) => {
      e.preventDefault();
      if (canPrint) print();
    });
    draw();
  }

  const chosen = () =>
    members
      .map(({ name }, i) => ({ i, name, phone: cardPhone($(`#phone${i}`).value) }))
      .filter(({ i }) => $(`#on${i}`).checked);

  function markPhone(i, report) {
    const wrong = $(`#on${i}`).checked && cardPhone($(`#phone${i}`).value) === null;
    $(`#field${i}`).hidden = !$(`#on${i}`).checked;
    if (wrong && !report) return;
    const text = wrong ? WRONG_NUMBER : "";
    if ($(`#phoneError${i}`).textContent !== text) $(`#phoneError${i}`).textContent = text;
    $(`#phone${i}`).toggleAttribute("aria-invalid", wrong);
    if (wrong) $(`#phone${i}`).setAttribute("aria-invalid", "true");
  }

  function draw() {
    const people = chosen();
    const sheet = $("#sheet");
    sheet.hidden = false;
    sheet.innerHTML = `
      <section class="door-card" aria-label="Door card preview">
        <h2>Not expecting anyone?<br />Don't open yet.</h2>
        <p>${escapeHtml(waitLine(people))}</p>
        <ul>${people
          .map(
            ({ name, phone }) =>
              `<li><span>${escapeHtml(name)}</span> ${phone ? `<strong>${escapeHtml(phone)}</strong>` : `<span class="blank"></span>`}</li>`
          )
          .join("")}</ul>
        <p class="rule">${escapeHtml(CASH_RULE)}</p>
        <p><strong>If you feel unsafe, call 911.</strong></p>
      </section>
      <p class="not-ready"></p>`;
    fit();
    // The browser's own print menu skips our button, so an unfinished card must not print either.
    const reason = problem(people);
    sheet.classList.toggle("unready", Boolean(reason));
    $(".not-ready").textContent = reason && `This card isn't ready to print. ${reason}`;
    if (overfull) $("#printError").textContent = reason;
  }

  /** Use the biggest text that fits the page, then shrink the preview to the screen. Printing ignores the shrinking. */
  function fit() {
    const card = $(".door-card");
    if (!card) return;
    card.style.zoom = 1;
    const tooBig = () => card.scrollHeight > card.clientHeight + 1;
    let size = MAX_PT;
    card.style.fontSize = `${size}pt`;
    while (tooBig() && size > MIN_PT) card.style.fontSize = `${(size -= 1)}pt`;
    overfull = tooBig();
    card.style.zoom = Math.min(1, $("#sheet").clientWidth / card.offsetWidth);
  }

  /** Why the card can't be printed yet, or "" if it can. */
  function problem(people) {
    if (!people.length) return "Pick at least one person.";
    if (people.some((p) => p.phone === null)) return WRONG_NUMBER;
    return overfull ? "That's too much for one page. Pick fewer people." : "";
  }

  function print() {
    const people = chosen();
    members.forEach((_, i) => markPhone(i, true));
    const wrong = people.find((p) => p.phone === null);
    if (wrong) return $(`#phone${wrong.i}`).focus();
    $("#printError").textContent = problem(people);
    if (problem(people)) return;
    remember(CARD_PRINTED_KEY);
    window.print();
  }

  // Home Screen apps on iPhone have no print dialog, and window.print() does nothing there.
  const canPrint = navigator.standalone !== true;

  function reload() {
    $("h2").focus();
    load();
  }

  window.addEventListener("resize", fit);
  reload();
  return () => {
    stopped = true;
    window.removeEventListener("resize", fit);
  };
}
