import crypto from "crypto";
import { OWNER_ID } from "./household.js";

/**
 * Changes to the family circle, as pure functions that take the saved
 * household and return the new one. See docs/PRODUCT_SPEC.md 4.4 and 4.7.
 *
 *   member: { id, name, pronoun, order, email, pendingEmail, emailAlerts, expectedAlerts, weeklySummary }
 *     email          confirmed address. Alerts let the reader answer the door,
 *                    so they never go to one that might be mistyped
 *     pendingEmail   entered, but not confirmed yet
 *     emailAlerts    false turns alert emails off
 *     expectedAlerts true sends a quiet note when an expected visitor rings
 *     weeklySummary  true, "monthly" (first Sunday only), or false for no summary email
 *   invite: { id, name, email, expiresAt }
 *     someone who hasn't joined. Nobody waits for them, so they aren't a member yet
 */

export const MAX_MEMBERS = 5;
export const MAX_EMAILS_PER_DAY = 20;

/** A change that can't be made. `code` goes to the page. */
export class FamilyError extends Error {
  constructor(code) {
    super(code);
    this.name = "FamilyError";
    this.code = code;
  }
}

const openInvites = (household, now) => (household.invites ?? []).filter((i) => i.expiresAt > now);

/** True if only the owner gets alerts, and nobody has been invited. */
export const isAlone = (household, now) => household.members.length === 1 && !openInvites(household, now).length;

/**
 * Count an email to an address nobody has confirmed. The daily limit keeps
 * DoorCheck from being used to send mail to strangers.
 */
function countEmail(household, now) {
  const day = new Date(now).toISOString().slice(0, 10);
  const count = household.mail?.day === day ? household.mail.count : 0;
  if (count >= MAX_EMAILS_PER_DAY) throw new FamilyError("too_many_emails");
  return { ...household, mail: { day, count: count + 1 } };
}

export function addInvite(household, invite, now) {
  if (household.invites?.some((i) => i.id === invite.id)) return household; // our own write, retried
  const invites = openInvites(household, now);
  if (household.members.length + invites.length >= MAX_MEMBERS) throw new FamilyError("family_full");
  const next = { ...household, invites: [...invites, invite] };
  return invite.email ? countEmail(next, now) : next;
}

export function cancelInvite(household, inviteId) {
  // Say so: the person may have joined a moment ago.
  if (!household.invites?.some((i) => i.id === inviteId)) throw new FamilyError("invite_used");
  return { ...household, invites: household.invites.filter((i) => i.id !== inviteId) };
}

/** An invite that can still be used, or null. */
export const findInvite = (household, inviteId, now) =>
  openInvites(household, now).find((i) => i.id === inviteId) ?? null;

/**
 * Turn an invite into a member, last in the alert order. `emailed` means they
 * opened the link we sent to the invite's address, which proves it's theirs.
 */
export function acceptInvite(household, inviteId, { memberId, name, pronoun, email, emailed }, now) {
  if (household.members.some((m) => m.id === memberId)) return household; // our own write, retried
  const invite = findInvite(household, inviteId, now);
  if (!invite) throw new FamilyError("invite_used");
  if (household.members.length >= MAX_MEMBERS) throw new FamilyError("family_full");

  const member = {
    id: memberId,
    name,
    pronoun,
    order: Math.max(0, ...household.members.map((m) => m.order)) + 1,
    expectedAlerts: false,
  };
  const joined = {
    ...household,
    invites: household.invites.filter((i) => i.id !== inviteId),
    members: [...household.members, member],
  };
  if (!email) return joined;
  if (emailed && sameEmail(email, invite.email)) {
    member.email = email;
    return joined;
  }
  member.pendingEmail = email;
  try {
    return countEmail(joined, now);
  } catch {
    return joined; // they can ask for the confirmation email again tomorrow
  }
}

/** Take someone out of the family. Their name and email go with them; past visits only keep a random ID. */
export function removeMember(household, memberId) {
  if (memberId === OWNER_ID) throw new FamilyError("owner_stays");
  return { ...household, members: household.members.filter((m) => m.id !== memberId) };
}

function changeMember(household, memberId, change) {
  if (!household.members.some((m) => m.id === memberId)) throw new FamilyError("not_found");
  return { ...household, members: household.members.map((m) => (m.id === memberId ? change(m) : m)) };
}

/** settings: any of { emailAlerts, expectedAlerts, weeklySummary }. */
export const changeMemberSettings = (household, memberId, settings) =>
  changeMember(household, memberId, (m) => ({ ...m, ...settings }));

/** Save an address to confirm. The old one keeps getting alerts until then. One that's already confirmed is just turned on. */
export function requestEmail(household, memberId, email, now) {
  // The owner's address comes from their Ring account.
  if (memberId === OWNER_ID) throw new FamilyError("ring_email");
  const confirmed = household.members.find((m) => m.id === memberId)?.email;
  if (sameEmail(confirmed, email)) {
    return changeMember(household, memberId, ({ pendingEmail, ...m }) => ({ ...m, emailAlerts: true }));
  }
  return countEmail(
    changeMember(household, memberId, (m) => ({ ...m, pendingEmail: email })),
    now
  );
}

export function confirmEmail(household, memberId, code) {
  const member = household.members.find((m) => m.id === memberId);
  if (!member?.pendingEmail || emailCode(member.pendingEmail) !== code) {
    if (member?.email && emailCode(member.email) === code) return household; // link opened twice
    throw new FamilyError("not_found");
  }
  return changeMember(household, memberId, ({ pendingEmail, ...m }) => ({
    ...m,
    email: pendingEmail,
    emailAlerts: true,
  }));
}

/** Put members in this order. `ids` has to name everyone once, so nobody is lost if someone just joined. */
export function reorderMembers(household, ids) {
  const byId = new Map(household.members.map((m) => [m.id, m]));
  if (ids.length !== byId.size || new Set(ids).size !== ids.length || !ids.every((id) => byId.has(id))) {
    throw new FamilyError("family_changed");
  }
  return { ...household, members: ids.map((id, i) => ({ ...byId.get(id), order: i + 1 })) };
}

export const inOrder = (members) => [...members].sort((a, b) => a.order - b.order);

const sameEmail = (a, b) => Boolean(a && b) && a.toLowerCase() === b.toLowerCase();

/** Names an address in a confirmation link without showing it. */
export const emailCode = (email) =>
  crypto.createHash("sha256").update(email.toLowerCase()).digest("hex").slice(0, 32);
