// Copyright (c) 2026 Amazon
// SPDX-License-Identifier: MIT-0

import { TUTORIAL_SEEN_KEY, remember, remembered } from "./homePage.js";
import { escapeHtml } from "./html.js";

// ── First-visit tutorial (Ring UX guide) ────────────────────────────────────
// A short, skippable walkthrough shown once, on the first page after linking or
// the first visit to Home, and
// replayable any time via the "How this works" menu item. "Seen" is tracked in
// localStorage so it doesn't nag on every load.

const TUTORIAL_STEPS = [
  {
    title: "When someone rings",
    body: "If nobody's expected, DoorCheck alerts your family. The alert shows a photo, if Ring has one, and live video. Choose \"OK to open\" or \"Don't open\". The first answer counts, and the rest of the family sees it.",
  },
  {
    title: "Then call your parent",
    body: "DoorCheck doesn't talk to your parent. Call them to say if it's OK to open. If you saved their number, the alert has a Call button.",
  },
  {
    title: "Expected visitors",
    body: "Add regular visits, like a home aide on weekday mornings, and nobody gets the usual alert at those times. DoorCheck goes by the time. It never recognizes who's there.",
  },
  {
    title: "Your doorbell and the Ring app",
    body: "DoorCheck needs your doorbell online, and the Home page tells you if it isn't. Change the doorbell's own settings, the devices you share, and your plan in the Ring app.",
  },
  {
    title: "You're ready to start",
    body: "Once DoorCheck is set up, try a test ring. You can run one at any time from the menu (⋮) on the Home page. DoorCheck isn't an emergency service. If you feel unsafe, call 911.",
  },
];

export let closeTutorial = null; // takes an open tutorial off the page

export function maybeShowTutorial() {
  if (!remembered(TUTORIAL_SEEN_KEY)) showTutorial();
}

export function showTutorial() {
  // Remove any existing instance first (e.g. replay while one is open).
  closeTutorial?.();

  // A modal <dialog> keeps the focus inside, closes on Escape, and gives the
  // focus back when it's done.
  let step = 0;
  const dialog = document.createElement("dialog");
  dialog.className = "tutorial";
  dialog.setAttribute("aria-labelledby", "tutorialTitle");
  document.body.appendChild(dialog);

  const remove = () => {
    closeTutorial = null;
    dialog.close();
    dialog.remove();
    // The page behind may have been drawn after this opened, with nothing to go back to.
    if (document.activeElement === document.body) document.querySelector("#app h2")?.focus();
  };
  const close = () => {
    remember(TUTORIAL_SEEN_KEY);
    remove();
  };
  closeTutorial = remove;

  const next = () => {
    if (step < TUTORIAL_STEPS.length - 1) { step++; paint(); }
    else close();
  };
  const prev = () => {
    if (step > 0) { step--; paint(); }
  };

  function paint() {
    const s = TUTORIAL_STEPS[step];
    const isLast = step === TUTORIAL_STEPS.length - 1;
    dialog.innerHTML = `
      <div class="tutorial-card">
        <div class="tut-top">
          <span>Step ${step + 1} of ${TUTORIAL_STEPS.length}</span>
          <button class="tut-skip ghost" type="button">Skip</button>
        </div>
        <h2 id="tutorialTitle" tabindex="-1">${escapeHtml(s.title)}</h2>
        <p>${escapeHtml(s.body)}</p>
        <div class="tut-actions">
          <button class="tut-back ghost" type="button" ${step === 0 ? "disabled" : ""}>Back</button>
          <button class="tut-next" type="button">${isLast ? "Got it" : "Next"}</button>
        </div>
      </div>`;
    dialog.querySelector(".tut-skip").addEventListener("click", close);
    dialog.querySelector(".tut-back").addEventListener("click", prev);
    dialog.querySelector(".tut-next").addEventListener("click", next);
    dialog.querySelector("h2").focus(); // so each step is read out
  }

  dialog.addEventListener("cancel", (e) => {
    e.preventDefault();
    close();
  });
  // Clicking the backdrop (outside the card) skips the tutorial.
  dialog.addEventListener("click", (e) => {
    if (e.target === dialog) close();
  });

  dialog.showModal();
  paint();
}
