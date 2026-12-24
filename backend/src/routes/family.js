import crypto from "crypto";
import express from "express";
import { verifySession } from "../crypto.js";
import {
  FamilyError,
  MAX_MEMBERS,
  acceptInvite,
  addInvite,
  cancelInvite,
  changeMemberSettings,
  confirmEmail,
  emailCode,
  findInvite,
  inOrder,
  removeMember,
  reorderMembers,
  requestEmail,
} from "../doorcheck/family.js";
import { OWNER_ID, PRONOUNS, isEmail, parentName, readName } from "../doorcheck/household.js";
import { confirmEmailMessage, inviteEmail, memberJoinedMessage, memberLeftMessage } from "../doorcheck/messages.js";
import {
  INVITE_TTL_MS,
  createConfirmToken,
  createInviteToken,
  memberSetupPath,
  readConfirmToken,
  readInviteToken,
  readMemberToken,
  readStopToken,
  visitLinkKey,
} from "../doorcheck/visitLinks.js";
import { sendEmail } from "../email.js";
import { notifyMember } from "../notifier.js";
import { SESSION_COOKIE } from "../session.js";
import { deletePushSubscriptions, getHousehold, listPushSubscriptions } from "../visitStore.js";
import { createLogger } from "../logger.js";
import { changeOwn, changeSaved, handleWith } from "./changes.js";

const log = createLogger("api/family");

const handle = handleWith(log);

/**
 * The family circle.
 *
 * For the signed-in account owner. Each returns the whole family:
 *   GET    /api/family                - members in alert order, and open invites
 *   PUT    /api/family                - { order: [memberId] } and/or { alertEveryone }
 *   PUT    /api/family/members/:id    - any of { emailAlerts, expectedAlerts, weeklySummary }
 *   DELETE /api/family/members/:id    - removes them and everything saved about them
 *   POST   /api/family/invites        - { name, email }; the email is optional
 *   DELETE /api/family/invites/:id
 *
 * For someone with a signed link, without signing in:
 *   GET  /api/invite            - X-Invite-Token: who invited them, and for whom
 *   POST /api/invite            - X-Invite-Token: { name, pronoun, email } joins the family
 *   PUT  /api/member/settings   - X-Member-Token: any of { emailAlerts, expectedAlerts, weeklySummary }
 *   DELETE /api/member          - X-Member-Token: leaves the family; the owner is told
 *   POST /api/member/email      - X-Member-Token: { email } sends a confirmation link
 *   POST /api/confirm-email     - X-Confirm-Token: starts alert emails to that address
 *   POST /api/stop-summary      - X-Stop-Token: stops the summary emails to that member
 */
export function familyRouter() {
  const router = express.Router();
  const json = express.json({ limit: "10kb" });

  router.use("/api/family", (req, res, next) => {
    req.userId = verifySession(req.cookies?.[SESSION_COOKIE]);
    if (!req.userId) return res.status(401).json({ error: "not authenticated" });
    return next();
  });

  router.get("/api/family", handle(async (req, res) => {
    const household = await getHousehold(req.userId);
    if (!household || household.test) throw new FamilyError("not_set_up");
    res.json(await view(household));
  }));

  router.put("/api/family", json, handle(async (req, res) => {
    const { order, alertEveryone } = req.body ?? {};
    if (order === undefined && alertEveryone === undefined) throw new FamilyError("invalid");
    if (order !== undefined && !Array.isArray(order)) throw new FamilyError("invalid");
    if (alertEveryone !== undefined && typeof alertEveryone !== "boolean") throw new FamilyError("invalid");
    const household = await changeOwn(req, (h) => {
      const next = order ? reorderMembers(h, order) : h;
      return alertEveryone === undefined ? next : { ...next, alertEveryone };
    });
    log.info("alert order saved", { members: household.members.length, everyone: household.alertEveryone });
    res.json(await view(household));
  }));

  router.put("/api/family/members/:id", json, handle(async (req, res) => {
    const settings = readSettings(req.body);
    res.json(await view(await changeOwn(req, (h) => changeMemberSettings(h, req.params.id, settings))));
  }));

  router.delete("/api/family/members/:id", handle(async (req, res) => {
    const { household } = await takeOut(req.params.id, (edit) => changeOwn(req, edit));
    log.info("member removed", { members: household.members.length });
    res.json(await view(household));
  }));

  router.post("/api/family/invites", json, handle(async (req, res) => {
    const { name, email } = readPerson(req.body);
    const now = Date.now();
    const invite = { id: crypto.randomUUID(), name, email, expiresAt: now + INVITE_TTL_MS };
    const household = await changeOwn(req, (h) => addInvite(h, invite, now));
    const emailed =
      Boolean(email) &&
      (await sendEmail({
        to: email,
        ...inviteEmail({
          owner: ownerName(household),
          parent: parentName(household),
          link: origin(req) + invitePath(household.id, invite, { emailed: true }),
        }),
      }));
    log.info("invite created", { byEmail: Boolean(email), emailed });
    res.status(201).json({ ...(await view(household)), invited: { id: invite.id, emailed } });
  }));

  router.delete("/api/family/invites/:id", handle(async (req, res) => {
    let canceled = false;
    const household = await changeOwn(req, (h) => {
      // Our own write can come back as a conflict if its reply was lost.
      if (canceled && !h.invites?.some((i) => i.id === req.params.id)) return h;
      canceled = true;
      return cancelInvite(h, req.params.id);
    });
    res.json(await view(household));
  }));

  router.get("/api/invite", handle(async (req, res) => {
    const token = readLink(readInviteToken, req.get("X-Invite-Token"));
    const household = await getHousehold(token.householdId);
    const invite = household && findInvite(household, token.inviteId, Date.now());
    if (!invite) throw new FamilyError("invite_used");
    res.json({
      name: invite.name,
      // Only whoever opened the emailed link is shown the address.
      email: (token.emailed && invite.email) || null,
      invitedBy: ownerName(household),
      parent: parentName(household),
    });
  }));

  router.post("/api/invite", json, handle(async (req, res) => {
    const token = readLink(readInviteToken, req.get("X-Invite-Token"));
    const { name, email } = readPerson(req.body);
    const pronoun = req.body.pronoun;
    if (!PRONOUNS.includes(pronoun)) throw new FamilyError("invalid");
    const memberId = crypto.randomUUID();
    const now = Date.now();
    let counted;
    const household = await changeSaved(token.householdId, (h) => {
      const next = acceptInvite(h, token.inviteId, { memberId, name, pronoun, email, emailed: token.emailed }, now);
      if (next !== h) counted = next.mail !== h.mail;
      return next;
    }, "invite_used");
    const member = household.members.find((m) => m.id === memberId);
    const confirm = member?.pendingEmail
      ? counted && (await sendConfirmation(req, household, member))
      : null;
    log.info("member joined", { members: household.members.length, confirmationSent: confirm });
    if (!(await tellOwner(household, memberJoinedMessage({ parent: parentName(household), member: name })))) {
      log.warn("owner not told that a member joined");
    }
    res.status(201).json({
      link: memberSetupPath(household.id, memberId),
      confirmationSent: confirm,
    });
  }));

  router.put("/api/member/settings", json, handle(async (req, res) => {
    const { householdId, memberId } = readLink(readMemberToken, req.get("X-Member-Token"));
    const settings = readSettings(req.body);
    const household = await changeSaved(householdId, (h) => changeMemberSettings(h, memberId, settings));
    res.json(memberSettings(household.members.find((m) => m.id === memberId)));
  }));

  router.delete("/api/member", handle(async (req, res) => {
    const { householdId, memberId } = readLink(readMemberToken, req.get("X-Member-Token"));
    const { household, member } = await takeOut(memberId, (edit) => changeSaved(householdId, edit));
    if (member) {
      log.info("member left", { members: household.members.length });
      const alone = household.members.length === 1;
      const told = await tellOwner(
        household,
        memberLeftMessage({ parent: parentName(household), member: member.name, alone })
      );
      if (!told) log.warn("owner not told that a member left");
    }
    res.json({ status: "left" });
  }));

  router.post("/api/member/email", json, handle(async (req, res) => {
    const { householdId, memberId } = readLink(readMemberToken, req.get("X-Member-Token"));
    const email = readEmail(req.body?.email);
    if (!email) throw new FamilyError("invalid");
    const now = Date.now();
    const household = await changeSaved(householdId, (h) => requestEmail(h, memberId, email, now));
    const member = household.members.find((m) => m.id === memberId);
    const sent = member.pendingEmail ? await sendConfirmation(req, household, member) : null;
    res.json({ ...memberSettings(member), confirmationSent: sent });
  }));

  router.post("/api/confirm-email", handle(async (req, res) => {
    const { householdId, memberId, code } = readLink(readConfirmToken, req.get("X-Confirm-Token"));
    const household = await changeSaved(householdId, (h) => confirmEmail(h, memberId, code));
    log.info("email confirmed");
    res.json({ parent: parentName(household) });
  }));

  router.post("/api/stop-summary", handle(async (req, res) => {
    const { householdId, memberId } = readLink(readStopToken, req.get("X-Stop-Token"));
    await changeSaved(householdId, (h) => changeMemberSettings(h, memberId, { weeklySummary: false }));
    log.info("summary emails stopped");
    res.json({ status: "stopped" });
  }));

  return router;
}

/**
 * Remove a member with `save`, which changes the household, and forget their
 * browsers. The browsers go first, so if that fails they're still a member and
 * can try again. Returns { household, member }, without a member if they were
 * already gone, which isn't an error.
 */
async function takeOut(memberId, save) {
  let member;
  const { id } = await save((h) => {
    removeMember(h, memberId); // only to check that they can be removed
    return h;
  });
  await deletePushSubscriptions(id, memberId);
  const household = await save((h) => {
    const found = h.members.find((m) => m.id === memberId);
    if (!found) return h;
    member = found;
    return removeMember(h, memberId);
  });
  // In case they turned notifications on in between.
  await deletePushSubscriptions(id, memberId).catch((err) =>
    log.error("could not forget a phone", { error: err.name })
  );
  return { household, member };
}

function readLink(read, value) {
  const token = read(value, visitLinkKey());
  if (!token) throw new FamilyError("link_expired");
  return token;
}

/** An email address, or undefined if it was left empty. */
function readEmail(value) {
  if (value == null || value === "") return undefined;
  const email = typeof value === "string" ? value.trim() : value;
  if (email === "") return undefined;
  if (!isEmail(email)) throw new FamilyError("invalid_email");
  return email;
}

function readPerson(body) {
  const { name, problem } = readName(body?.name);
  if (problem || !name) throw new FamilyError("invalid_name");
  return { name, email: readEmail(body.email) };
}

function readSettings(body) {
  const settings = {};
  for (const field of ["emailAlerts", "expectedAlerts", "weeklySummary"]) {
    if (body?.[field] === undefined) continue;
    if (typeof body[field] !== "boolean" && !(field === "weeklySummary" && body[field] === "monthly")) throw new FamilyError("invalid");
    settings[field] = body[field];
  }
  if (!Object.keys(settings).length) throw new FamilyError("invalid");
  return settings;
}

/** Send the account owner news about the family. Returns false if it didn't reach them. */
async function tellOwner(household, message) {
  const owner = household.members.find((m) => m.id === OWNER_ID);
  return Boolean(owner) && notifyMember(household.id, owner, message);
}

const origin = (req) => `https://${req.get("host")}`;
const ownerName = (household) => household.members.find((m) => m.id === OWNER_ID)?.name ?? "Your family";

function invitePath(householdId, { id, expiresAt }, { emailed = false } = {}) {
  return `/#/join?t=${createInviteToken({ householdId, inviteId: id, emailed, expiresAt }, visitLinkKey())}`;
}

function sendConfirmation(req, household, member) {
  const token = createConfirmToken(
    {
      householdId: household.id,
      memberId: member.id,
      code: emailCode(member.pendingEmail),
      expiresAt: Date.now() + INVITE_TTL_MS,
    },
    visitLinkKey()
  );
  return sendEmail({
    to: member.pendingEmail,
    ...confirmEmailMessage({
      parent: parentName(household),
      link: `${origin(req)}/#/confirm-email?t=${token}`,
    }),
  });
}

/** What a member can see and change about their own alerts. */
export function memberSettings(member) {
  return {
    email: member.email ?? null,
    pendingEmail: member.pendingEmail ?? null,
    emailAlerts: member.emailAlerts !== false,
    expectedAlerts: Boolean(member.expectedAlerts),
    weeklySummary: member.weeklySummary ?? true,
    ownEmail: member.id !== OWNER_ID,
  };
}

async function view(household) {
  const now = Date.now();
  const members = await Promise.all(
    inOrder(household.members).map(async (member) => ({
      id: member.id,
      name: member.name,
      isOwner: member.id === OWNER_ID,
      ...memberSettings(member),
      devices: (await listPushSubscriptions(household.id, member.id)).length,
      link: memberSetupPath(household.id, member.id),
    }))
  );
  return {
    parent: parentName(household),
    alertEveryone: Boolean(household.alertEveryone),
    members,
    invites: (household.invites ?? []).map((invite) => ({
      id: invite.id,
      name: invite.name,
      email: invite.email ?? null,
      expired: invite.expiresAt <= now,
      link: invite.expiresAt > now ? invitePath(household.id, invite) : null,
    })),
    maxMembers: MAX_MEMBERS,
  };
}
