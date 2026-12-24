// Copyright (c) 2026 Amazon
// SPDX-License-Identifier: MIT-0

import { escapeHtml } from "./html.js";

// What the menu says about each state: [dot, label, detail, hint]. Ring doesn't
// say whether a plan has been cancelled, so an active one is "paid through". An
// ended one can still have a later date, from before it was cut short.
// Plans are bought, managed, and cancelled in the Ring app, never here.
function planText({ state, until, paused }) {
  const date = until && formatDate(until);
  const on = date ? ` on ${date}` : "";
  const ended = until && Date.parse(until) <= Date.now() ? date : "";
  const subscribe = "Subscribe to DoorCheck in the Ring Appstore, in the Ring app.";
  // Free access, like the accounts Ring's reviewers use.
  if (!paused && state !== "PAID" && state !== "TRIAL") {
    return ["on", "Free access", "No plan needed right now", "DoorCheck works on this account without a subscription for now."];
  }
  switch (state) {
    case "PAID":
      return ["on", "Active", date ? `Paid through ${date}` : "Paid plan",
        "It renews then, unless you've cancelled it in the Ring app, under My Apps. After you cancel, DoorCheck works until the end of the month you've paid for."];
    case "TRIAL": {
      const days = until ? daysUntil(until) : null;
      return ["on", "Free trial", days == null ? "Active" : days > 0 ? `${days} day${days === 1 ? "" : "s"} left` : "Ends today",
        `It becomes a paid plan${on}, unless you cancel before then in the Ring app, under My Apps. If you cancel, DoorCheck stops right away.`];
    }
    case "OTHER_HOME":
      return ["off", "Different home", "Your plan doesn't cover this doorbell", "Ring charges for each doorbell. Add this one in the Ring Appstore, in the Ring app."];
    case "PAID_ENDED":
      return ["off", "Ended", ended ? `Plan ended ${ended}` : "Your plan has ended", subscribe];
    case "TRIAL_ENDED":
      return ["off", "Trial ended", ended ? `Ended ${ended}` : "Your free trial has ended", subscribe];
    default:
      return ["off", "No plan", "No subscription or free trial", subscribe];
  }
}

/** The plan, for the menu and Settings. */
export function planHtml(plan) {
  const [dot, label, detail, hint] = planText(plan);
  return `${subRow(dot, label, detail)}<p class="sub-hint">${escapeHtml(hint)}</p>`;
}

// Short, locale-aware date such as "Dec 4, 2026".
function formatDate(iso) {
  const d = new Date(iso);
  if (!Number.isFinite(d.getTime())) return "";
  return d.toLocaleDateString(undefined, { year: "numeric", month: "short", day: "numeric" });
}

function subRow(dot, label, detail) {
  return `<div class="sub-row">
    <span class="device-status"><span class="dot ${dot}"></span><span class="device-state">${escapeHtml(label)}</span></span>
    <span class="sub-detail">${escapeHtml(detail)}</span>
  </div>`;
}

// Whole days from now until an ISO 8601 date (floored, never negative-rounded).
function daysUntil(iso) {
  const ms = new Date(iso).getTime() - Date.now();
  if (!Number.isFinite(ms)) return null;
  return Math.max(0, Math.ceil(ms / 86400000));
}
