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
  reorderMembers,
  requestEmail,
} from "../doorcheck/family.js";
import { OWNER_ID, PRONOUNS, isEmail, parentName, readName } from "../doorcheck/household.js";
import { confirmEmailMessage, inviteEmail } from "../doorcheck/messages.js";
import {
  INVITE_TTL_MS,
  createConfirmToken,
  createInviteToken,
  memberSetupPath,
  readConfirmToken,
  readInviteToken,
  readMemberToken,
  visitLinkKey,
} from "../doorcheck/visitLinks.js";
import { sendEmail } from "../email.js";
import { SESSION_COOKIE } from "../session.js";
import { getHousehold, listPushSubscriptions, updateHousehold } from "../visitStore.js";
import { createLogger } from "../logger.js";

const log = createLogger("api/family");

const STATUS = {
  invalid: 400,
  ring_email: 400,
  link_expired: 401,
  relink_required: 403,
  not_found: 404,
  not_set_up: 404,
  invite_used: 404,
  family_full: 409,
  family_changed: 409,
  too_many_emails: 429,
};

/**
 * The family circle.
 *
 * For the signed-in account owner. Each returns the whole family:
 *   GET    /api/family                - members in alert order, and open invites
 *   PUT    /api/family                - { order: [memberId] } and/or { alertEveryone }
 *   PUT    /api/family/members/:id    - { emailAlerts } and/or { expectedAlerts }
 *   POST   /api/family/invites        - { name, email }; the email is optional
 *   DELETE /api/family/invites/:id
 *
 * For someone with a signed link, without signing in:
 *   GET  /api/invite            - X-Invite-Token: who invited them, and for whom
 *   POST /api/invite            - X-Invite-Token: { name, pronoun, email } joins the family
 *   PUT  /api/member/settings   - X-Member-Token: { emailAlerts } and/or { expectedAlerts }
 *   POST /api/member/email      - X-Member-Token: { email } sends a confirmation link
 *   POST /api/confirm-email     - X-Confirm-Token: starts alert emails to that address
 */
export function familyRouter() {
  const router = express.Router();
  const json = express.json({ limit: "10kb" });

  router.use("/api/family", (req, res, next) => {
    req.userId = verifySession(req.cookies?.[SESSION_COOKIE]);
    if (!req.userId) return res.status(401).json({ error: "not authenticated" });
    return next();
  });

  // The owner's household. The pretend Echo's made-up family can't be edited here.
  const change = (req, edit) =>
    save(req.userId, (household) => {
      if (household.test) throw new FamilyError("not_set_up");
      return edit(household);
    }, "not_set_up");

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
    const household = await change(req, (h) => {
      const next = order ? reorderMembers(h, order) : h;
      return alertEveryone === undefined ? next : { ...next, alertEveryone };
    });
    log.info("alert order saved", { members: household.members.length, everyone: household.alertEveryone });
    res.json(await view(household));
  }));

  router.put("/api/family/members/:id", json, handle(async (req, res) => {
    const settings = readSettings(req.body);
    res.json(await view(await change(req, (h) => changeMemberSettings(h, req.params.id, settings))));
  }));

  router.post("/api/family/invites", json, handle(async (req, res) => {
    const { name, email } = readPerson(req.body);
    const now = Date.now();
    const invite = { id: crypto.randomUUID(), name, email, expiresAt: now + INVITE_TTL_MS };
    const household = await change(req, (h) => addInvite(h, invite, now));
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
    const household = await change(req, (h) => {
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
    const household = await save(token.householdId, (h) => {
      const next = acceptInvite(h, token.inviteId, { memberId, name, pronoun, email, emailed: token.emailed }, now);
      if (next !== h) counted = next.mail !== h.mail;
      return next;
    }, "invite_used");
    const member = household.members.find((m) => m.id === memberId);
    const confirm = member?.pendingEmail
      ? counted && (await sendConfirmation(req, household, member))
      : null;
    log.info("member joined", { members: household.members.length, confirmationSent: confirm });
    res.status(201).json({
      link: memberSetupPath(household.id, memberId),
      confirmationSent: confirm,
    });
  }));

  router.put("/api/member/settings", json, handle(async (req, res) => {
    const { householdId, memberId } = readLink(readMemberToken, req.get("X-Member-Token"));
    const settings = readSettings(req.body);
    const household = await save(householdId, (h) => changeMemberSettings(h, memberId, settings));
    res.json(memberSettings(household.members.find((m) => m.id === memberId)));
  }));

  router.post("/api/member/email", json, handle(async (req, res) => {
    const { householdId, memberId } = readLink(readMemberToken, req.get("X-Member-Token"));
    const email = readEmail(req.body?.email);
    if (!email) throw new FamilyError("invalid");
    const now = Date.now();
    const household = await save(householdId, (h) => requestEmail(h, memberId, email, now));
    const member = household.members.find((m) => m.id === memberId);
    const sent = member.pendingEmail ? await sendConfirmation(req, household, member) : null;
    res.json({ ...memberSettings(member), confirmationSent: sent });
  }));

  router.post("/api/confirm-email", handle(async (req, res) => {
    const { householdId, memberId, code } = readLink(readConfirmToken, req.get("X-Confirm-Token"));
    const household = await save(householdId, (h) => confirmEmail(h, memberId, code));
    log.info("email confirmed");
    res.json({ parent: parentName(household) });
  }));

  return router;
}

/** Run a route, turning a FamilyError into its status and anything else into a 500. */
function handle(route) {
  return async (req, res) => {
    try {
      await route(req, res);
    } catch (err) {
      if (err instanceof FamilyError) return res.status(STATUS[err.code] ?? 400).json({ error: err.code });
      log.error("request failed", { method: req.method, error: err.name });
      return res.status(500).json({ error: "server_error" });
    }
  };
}

/** Change a household that has to exist already. `missing` is the error if it doesn't. */
async function save(householdId, edit, missing = "not_found") {
  const saved = await updateHousehold(householdId, (household) => {
    if (!household) throw new FamilyError(missing);
    return edit(household);
  });
  if (!saved) throw new FamilyError("relink_required");
  return saved;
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
  for (const field of ["emailAlerts", "expectedAlerts"]) {
    if (body?.[field] === undefined) continue;
    if (typeof body[field] !== "boolean") throw new FamilyError("invalid");
    settings[field] = body[field];
  }
  if (!Object.keys(settings).length) throw new FamilyError("invalid");
  return settings;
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
