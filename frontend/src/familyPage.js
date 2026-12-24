import { settingValue, summaryChoice } from "./alertSettings.js";
import { cancelInvite, fetchFamily, inviteMember, removeMember, saveFamily, saveMember } from "./api.js";
import { escapeHtml, markWrong } from "./html.js";

const PROBLEMS = {
  invalid_name: "Enter their first name, up to 40 characters.",
  invalid_email: "Check the email address.",
  family_full: "Your family is full. Cancel an open invitation to invite someone else.",
  too_many_emails: "DoorCheck has sent as many emails as it can today. Leave the email empty and share the link yourself.",
  family_changed: "Someone joined while you were changing the order. Here's the latest list, so try again.",
  invite_used: "That invitation was already used or canceled. Here's the latest list.",
  relink_required:
    "DoorCheck can't reach your Ring account anymore. In the Ring app, go to the Ring Appstore and add DoorCheck again.",
};

const problem = (err) =>
  PROBLEMS[err.code] ??
  (err.status === 401
    ? "You've been signed out. Open the Home page to sign in again."
    : "That didn't work. Check your internet connection and try again.");

/** Where the account owner invites family members and picks who's alerted first. */
export function renderFamilyPage(app) {
  app.innerHTML = `
    <header class="topbar"><h1>DoorCheck</h1><a href="#/">Home</a></header>
    <main class="center"><div class="card setup family">
      <h2 tabindex="-1">Family</h2>
      <div id="family"><p role="status">Loading…</p></div>
      <p id="familyStatus" role="status"></p>
      <p id="familyError" class="error" role="alert"></p>
      <section id="invite" hidden>
        <h3>Invite someone</h3>
        <p>They'll see photos and live video from the doorbell when someone rings. You can remove them at any time.</p>
        <form id="inviteForm" novalidate>
          <div class="field">
            <label for="inviteName">Their first name</label>
            <input id="inviteName" autocomplete="off" />
          </div>
          <div class="field">
            <label for="inviteEmail">Their email (optional)</label>
            <p class="field-hint" id="inviteEmailHint">We'll email them the invitation. Leave it empty to share a link yourself.</p>
            <input id="inviteEmail" type="email" autocomplete="off" aria-describedby="inviteEmailHint" />
          </div>
          <p id="inviteError" class="error" role="alert"></p>
          <button type="submit">Create invitation</button>
        </form>
      </section>
      <p id="full" class="field-hint" hidden></p>
    </div></main>`;

  const $ = (selector) => app.querySelector(selector);
  let stopped = false;
  let family;
  let removing = null; // the member we're asking about

  async function load() {
    try {
      family = await fetchFamily();
    } catch (err) {
      if (stopped) return;
      if (err.code === "not_set_up") {
        $("#family").innerHTML = `<p>Add your parent's details first. Then you can invite your family.</p>
          <a class="button" href="#/setup">Finish setup</a>`;
        return;
      }
      $("#family").innerHTML = `<button type="button" id="again">Try again</button>`;
      $("#familyError").textContent = problem(err);
      $("#again").addEventListener("click", () => {
        $("#familyError").textContent = "";
        $("h2").focus();
        load();
      });
      return;
    }
    if (!stopped) draw();
  }

  function whenAlerted(i) {
    if (family.members.length === 1) return "Gets every alert";
    if (family.alertEveryone) return "Alerted right away";
    if (i === 0) return "Alerted first";
    // Everyone hears about it after 2 minutes, whatever their place.
    return i === 1 ? "Alerted after 1 minute without an answer" : "Alerted after 2 minutes without an answer";
  }

  function reach({ isOwner, devices, email, emailAlerts, pendingEmail }) {
    const ways = [];
    if (devices) ways.push(`notifications on ${devices} device${devices === 1 ? "" : "s"}`);
    if (email && emailAlerts) ways.push(`email to ${email}`);
    const waiting = pendingEmail ? ` They still need to confirm ${pendingEmail}.` : "";
    if (!ways.length && isOwner) {
      return `<p class="warning">DoorCheck can't reach you. Turn on notifications on this device${email ? ", or alerts by email" : ""}.</p>`;
    }
    return ways.length
      ? `<p class="field-hint">Gets ${escapeHtml(ways.join(" and "))}.${escapeHtml(waiting)}</p>`
      : `<p class="warning">DoorCheck can't reach them yet. They need to open their setup link and turn on notifications.${escapeHtml(waiting)}</p>`;
  }

  const check = (setting, id, label, on) => `
    <label class="choice"><input type="checkbox" data-setting="${setting}" data-member="${escapeHtml(id)}" ${on ? "checked" : ""} />
      <span>${escapeHtml(label)}</span></label>`;

  function memberCard(member, i) {
    const { id, name, isOwner } = member;
    const last = family.members.length - 1;
    const button = (move, label, disabled) =>
      `<button type="button" class="ghost" data-move="${move}" data-member="${escapeHtml(id)}"
        aria-label="Move ${label}, ${escapeHtml(name)}" ${disabled ? "disabled" : ""}>Move ${label}</button>`;
    if (id === removing) {
      return `<li class="person">
        <h3>Remove ${escapeHtml(name)}?</h3>
        <p>They won't get alerts anymore, and their links stop working. DoorCheck deletes their name, email, and settings. Past visits say "Someone" instead of their name.</p>
        <div class="answers">
          <button type="button" class="danger" data-remove="${escapeHtml(id)}">Remove ${escapeHtml(name)}</button>
          <button type="button" class="ghost" id="keep">Cancel</button>
        </div>
      </li>`;
    }
    return `<li class="person">
      <h3>${escapeHtml(name)}${isOwner ? " (you)" : ""}</h3>
      <p>${escapeHtml(whenAlerted(i))}</p>
      ${reach(member)}
      ${member.email ? check("emailAlerts", id, "Alerts by email", member.emailAlerts) : ""}
      ${check("expectedAlerts", id, "Quiet notification when an expected visitor rings", member.expectedAlerts)}
      ${member.email ? summaryChoice(`summary-${i}`, member.weeklySummary, `data-member="${escapeHtml(id)}" aria-label="Summary email, ${escapeHtml(name)}"`) : ""}
      <div class="answers">
        ${last > 0 && !family.alertEveryone ? button(-1, "up", i === 0) + button(1, "down", i === last) : ""}
        ${
          isOwner
            ? `<a class="button ghost" href="${escapeHtml(member.link)}&back">Notifications on this device</a>`
            : `<button type="button" class="ghost" data-copy="${escapeHtml(member.link)}" data-for="${escapeHtml(name)}'s setup link" aria-label="Copy setup link, ${escapeHtml(name)}">Copy setup link</button>
              <button type="button" class="ghost" data-ask="${escapeHtml(id)}" aria-label="Remove, ${escapeHtml(name)}">Remove</button>`
        }
      </div>
    </li>`;
  }

  const inviteCard = ({ id, name, email, expired, link }) => `<li class="person">
      <h3>${escapeHtml(name)}</h3>
      <p>${
        expired
          ? "This invitation expired. Invite them again."
          : `Hasn't joined yet.${email ? ` Invited at ${escapeHtml(email)}.` : ""}`
      }</p>
      <div class="answers">
        ${link ? `<button type="button" data-copy="${escapeHtml(link)}" data-for="${escapeHtml(name)}'s invitation link" aria-label="Copy invitation link, ${escapeHtml(name)}">Copy invitation link</button>` : ""}
        <button type="button" class="ghost" data-cancel="${escapeHtml(id)}" aria-label="${expired ? "Clear" : "Cancel invitation"}, ${escapeHtml(name)}">${expired ? "Clear" : "Cancel invitation"}</button>
      </div>
    </li>`;

  function draw() {
    const { parent, members, invites, alertEveryone, maxMembers } = family;
    $("#family").innerHTML = `
      <p>When someone rings ${escapeHtml(parent)}'s doorbell, these people can say if it's OK to open.</p>
      ${
        members.length > 1
          ? `<label class="choice"><input type="checkbox" id="everyone" ${alertEveryone ? "checked" : ""} />
              <span>Alert everyone at once <small>Otherwise, one person a minute until someone answers. After 2 minutes, everyone hears about it</small></span></label>`
          : ""
      }
      <ol class="people">${members.map(memberCard).join("")}</ol>
      ${invites.length ? `<h3>Invitations</h3><ul class="people">${invites.map(inviteCard).join("")}</ul>` : ""}`;
    const full = members.length + invites.filter((i) => !i.expired).length >= maxMembers;
    $("#invite").hidden = full;
    $("#full").hidden = !full;
    $("#full").textContent = `DoorCheck alerts up to ${maxMembers} people, including open invitations.`;
  }

  /**
   * Save something and draw the result. Saves run one at a time, in the order
   * they were made. `focus` lists where the keyboard focus goes, best first, but
   * only if it was on something that got redrawn or on the invite button.
   */
  let waiting = 0;
  let queue = Promise.resolve();
  function run(action, done, focus) {
    waiting += 1;
    $("#familyStatus").textContent = $("#familyError").textContent = $("#inviteError").textContent = "";
    queue = queue.then(async () => {
      let status = "";
      let error = "";
      try {
        if (stopped) return;
        family = await action();
        status = typeof done === "function" ? done() : done;
      } catch (err) {
        error = problem(err);
        if (["family_changed", "invite_used"].includes(err.code)) family = await fetchFamily().catch(() => family);
      } finally {
        waiting -= 1;
      }
      if (stopped) return;
      if (status) $("#familyStatus").textContent = status;
      if (error) $("#familyError").textContent = error;
      if (waiting) return; // the last save draws, so it doesn't undo what's still being saved
      const active = document.activeElement;
      const moveFocus = active === document.body || $("#family").contains(active) || active === $("#inviteForm button");
      draw(); // also puts back a checkbox that wasn't saved
      if (!moveFocus) return;
      const target = [].concat(focus ?? []).map((s) => $(s)).find((el) => el && !el.disabled);
      (target ?? $("h2")).focus();
    });
    return queue;
  }

  const byMember = (attribute, value, id) => `[${attribute}="${value}"][data-member="${CSS.escape(id)}"]`;

  $("#family").addEventListener("click", async (e) => {
    const button = e.target.closest("button");
    if (!button) return;
    const { move, member, copy, cancel, ask, remove } = button.dataset;
    if (ask || button.id === "keep") {
      // In line with the saves, so it doesn't draw over one that isn't done.
      const back = `[data-ask="${CSS.escape(removing ?? "")}"]`;
      return run(async () => {
        removing = ask ?? null;
        return family;
      }, "", ask ? "#keep" : back);
    }
    if (remove) {
      const { name } = family.members.find((m) => m.id === remove);
      return run(async () => {
        const saved = await removeMember(remove);
        removing = null;
        return saved;
      }, `${name} was removed.`);
    }
    if (copy) return copyLink(copy, button.dataset.for);
    if (cancel) return run(() => cancelInvite(cancel), "Invitation canceled. Its link no longer works.");
    if (!move) return;
    let result;
    run(
      () => {
        // Worked out now, because an earlier move may just have been saved.
        const ids = family.members.map((m) => m.id);
        const from = ids.indexOf(member);
        const to = Math.min(Math.max(from + Number(move), 0), ids.length - 1);
        [ids[from], ids[to]] = [ids[to], ids[from]];
        result = `${family.members[from].name} is now number ${to + 1}. This applies to the next visitor.`;
        return saveFamily({ order: ids });
      },
      () => result,
      [byMember("data-move", move, member), byMember("data-move", -move, member)]
    );
  });

  $("#family").addEventListener("change", (e) => {
    const { id, checked, dataset } = e.target;
    if (id === "everyone") {
      run(() => saveFamily({ alertEveryone: checked }), "Saved. This applies to the next visitor.", "#everyone");
    } else if (dataset.setting) {
      const value = settingValue(e.target);
      run(
        () => saveMember(dataset.member, { [dataset.setting]: value }),
        "Saved.",
        byMember("data-setting", dataset.setting, dataset.member)
      );
    }
  });

  async function copyLink(path, what) {
    const link = window.location.origin + path;
    $("#familyError").textContent = "";
    try {
      await navigator.clipboard.writeText(link);
      $("#familyStatus").textContent = `Copied ${what}. Send it only to them: whoever opens it can get their alerts and change their settings.`;
    } catch {
      $("#familyStatus").innerHTML = `Copy this link: <span class="link">${escapeHtml(link)}</span>`;
    }
  }

  $("#inviteForm").addEventListener("submit", async (e) => {
    e.preventDefault();
    const button = $("#inviteForm button");
    if (button.getAttribute("aria-disabled")) return;
    const name = $("#inviteName").value.trim();
    const email = $("#inviteEmail").value.trim();
    const refuse = (field, code) => {
      $("#inviteError").textContent = PROBLEMS[code];
      markWrong($("#inviteForm"), "inviteError", $(field));
      $(field).focus();
    };
    markWrong($("#inviteForm"), "inviteError");
    if (!name || name.length > 40) return refuse("#inviteName", "invalid_name");
    if (!$("#inviteEmail").validity.valid) return refuse("#inviteEmail", "invalid_email");
    let invited;
    button.setAttribute("aria-disabled", "true"); // `disabled` would drop the keyboard focus
    await run(
      async () => {
        const saved = await inviteMember({ name, email });
        invited = saved.invited;
        $("#inviteForm").reset();
        return saved;
      },
      () =>
        invited.emailed
          ? `We emailed ${name} an invitation.`
          : email
            ? `The email to ${name} didn't go out. Copy the invitation link and send it to them.`
            : `Copy ${name}'s invitation link and send it to them.`,
      "ul.people > li:last-child [data-copy]"
    );
    button.removeAttribute("aria-disabled");
  });

  $("h2").focus();
  load();
  return () => {
    stopped = true;
  };
}
