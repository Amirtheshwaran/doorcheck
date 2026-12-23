import { confirmEmail, fetchInvite, joinFamily, stopSummary } from "./api.js";
import { escapeHtml, markWrong } from "./html.js";

const page = `
  <header class="topbar"><h1>DoorCheck</h1></header>
  <main class="center"><div class="card setup" id="join"><p role="status">Loading…</p></div></main>`;

const message = (title, ...paragraphs) =>
  `<h2 tabindex="-1">${escapeHtml(title)}</h2>${paragraphs.map((p) => `<p>${escapeHtml(p)}</p>`).join("")}`;

/** Opens a signed link: shows `load`'s result, or what's wrong with the link. */
function openLink(app, { load, show, gone }) {
  app.innerHTML = page;
  const card = app.querySelector("#join");
  let stopped = false;
  const draw = (html) => {
    card.innerHTML = html;
    card.querySelector("h2")?.focus();
  };

  function showProblem(err) {
    if (err.status === 401) return draw(message("Link expired", "Ask for a new one."));
    if (err.status === 404) return draw(gone);
    draw(`${message("Something went wrong", "Check your internet connection and try again.")}
      <button type="button" id="again">Try again</button>`);
    card.querySelector("#again").addEventListener("click", start);
  }

  async function start() {
    try {
      const result = await load();
      if (!stopped) show(result, { card, draw, showProblem, isStopped: () => stopped });
    } catch (err) {
      if (!stopped) showProblem(err);
    }
  }
  start();
  return () => {
    stopped = true;
  };
}

/** Where someone who was invited adds themselves to the family. */
export function renderJoinPage(app, token) {
  return openLink(app, {
    load: () => fetchInvite(token),
    gone: message(
      "This invitation can't be used",
      "It was already used or canceled. If you joined with it, ask whoever invited you for your setup link."
    ),
    show(invite, { card, draw, showProblem, isStopped }) {
      draw(`
        ${message(
          `Help look out for ${invite.parent}`,
          `${invite.invitedBy} wants you to get an alert when someone rings ${invite.parent}'s doorbell. You'll see a photo when there is one, and you can answer whether it's OK to open.`
        )}
        <form id="joinForm" novalidate>
          <div class="field">
            <label for="joinName">Your first name</label>
            <input id="joinName" autocomplete="given-name" value="${escapeHtml(invite.name)}" />
          </div>
          <div class="field">
            <label for="joinPronoun">How should messages refer to you?</label>
            <select id="joinPronoun">
              <option value="they">They ("They'll call you")</option>
              <option value="she">She ("She'll call you")</option>
              <option value="he">He ("He'll call you")</option>
            </select>
          </div>
          <div class="field">
            <label for="joinEmail">Your email for alerts (optional)</label>
            <p class="field-hint" id="joinEmailHint">A backup in case a notification doesn't reach you.</p>
            <input id="joinEmail" type="email" autocomplete="email" value="${escapeHtml(invite.email ?? "")}" aria-describedby="joinEmailHint" />
          </div>
          <p class="field-hint">DoorCheck keeps your name and email to send you these alerts. ${escapeHtml(invite.invitedBy)} can see them.</p>
          <p id="joinError" class="error" role="alert"></p>
          <button type="submit">Join</button>
        </form>`);

      const $ = (id) => card.querySelector(`#${id}`);
      const refuse = (field, text) => {
        $("joinError").textContent = text;
        markWrong($("joinForm"), "joinError", $(field));
        $(field).focus();
      };
      $("joinForm").addEventListener("submit", async (e) => {
        e.preventDefault();
        const button = card.querySelector('button[type="submit"]');
        if (button.disabled) return;
        const name = $("joinName").value.trim();
        $("joinError").textContent = "";
        markWrong($("joinForm"), "joinError");
        if (!name || name.length > 40) return refuse("joinName", "Enter your first name, up to 40 characters.");
        if (!$("joinEmail").validity.valid) return refuse("joinEmail", "Check the email address.");
        button.disabled = true;
        try {
          const { link } = await joinFamily(token, {
            name,
            pronoun: $("joinPronoun").value,
            email: $("joinEmail").value.trim(),
          });
          if (isStopped()) return;
          // Going back would only show that the invitation is used up. Reloading
          // makes sure an icon saved to an iPhone's Home Screen opens the new address.
          window.history.replaceState(null, "", link);
          window.location.reload();
        } catch (err) {
          if (isStopped()) return;
          button.disabled = false;
          if (err.status === 401 || err.status === 404) return showProblem(err);
          if (err.code === "invalid_email") return refuse("joinEmail", "Check the email address.");
          $("joinError").textContent =
            err.code === "family_full"
              ? `This family already has 5 people. Ask ${invite.invitedBy} about it.`
              : "That didn't work. Check your internet connection and try again.";
          button.focus();
        }
      });
    },
  });
}

/** Opened from the email that checks a family member's address. */
export function renderConfirmEmailPage(app, token) {
  return openLink(app, {
    // Mail scanners open links too, so confirming takes a tap.
    load: async () => {},
    gone: message("This link no longer works", "Your email was changed after we sent it. Open the newest email from DoorCheck."),
    show(_, { card, draw, showProblem, isStopped }) {
      draw(`${message("Confirm your email", "Get an email from DoorCheck when someone rings your family member's doorbell.")}
        <button type="button" id="confirm">Confirm my email</button>`);
      card.querySelector("#confirm").addEventListener("click", async ({ target }) => {
        target.disabled = true;
        try {
          const { parent } = await confirmEmail(token);
          if (isStopped()) return;
          draw(message("Your email is confirmed", `We'll email you when someone rings ${parent}'s doorbell. You can close this page.`));
        } catch (err) {
          if (!isStopped()) showProblem(err);
        }
      });
    },
  });
}

/** Opened from the link at the end of a summary email. */
export function renderStopSummaryPage(app, token) {
  return openLink(app, {
    // Mail scanners open links too, so stopping takes a tap.
    load: async () => {},
    gone: message("This link no longer works", "Use the link in the newest summary email from DoorCheck."),
    show(_, { card, draw, showProblem, isStopped }) {
      draw(`${message("Stop summary emails", "You won't get DoorCheck's summary email anymore. Alerts when someone rings don't change.")}
        <button type="button" id="stop">Stop summary emails</button>`);
      card.querySelector("#stop").addEventListener("click", async ({ target }) => {
        target.disabled = true;
        try {
          await stopSummary(token);
          if (!isStopped()) draw(message("Summary emails are off", "You can turn them on again in your alert settings. You can close this page."));
        } catch (err) {
          // An old link and a removed member need the same advice.
          if (!isStopped()) showProblem(err.status === 401 ? { status: 404 } : err);
        }
      });
    },
  });
}
