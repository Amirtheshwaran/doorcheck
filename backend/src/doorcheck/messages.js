import { formatClockTime } from "./time.js";

/**
 * Every message DoorCheck sends, word for word. The source of truth is
 * docs/PRODUCT_SPEC.md 4.5; change the spec first, then this file.
 *
 * Parent messages are spoken by Alexa, so they stay short,
 * calm, and under 35 words.
 */

export const DECISION_LABELS = Object.freeze({
  OK_TO_OPEN: "OK to open",
  DONT_OPEN: "Don't open",
});

const CASH_RULE =
  "A real bank, government office, or tech company will never send someone to collect cash or gold.";

const WILL = Object.freeze({ she: "She'll", he: "He'll", they: "They'll" });

function theyWill(pronoun) {
  return WILL[String(pronoun || "they").toLowerCase()] || WILL.they;
}

function possessive(name) {
  return `${name}'s`;
}

function required(value, field) {
  if (value === undefined || value === null || String(value).trim() === "") {
    throw new Error(`message needs ${field}`);
  }
  return value;
}

/**
 * What the parent hears about one family member.
 * keys: VISITOR, OK, DONT_OPEN, NO_ANSWER
 */
export function parentMessage(key, { member, pronoun } = {}) {
  required(member, "member");
  switch (key) {
    case "VISITOR":
      return `Someone's at the door, and I wasn't told anyone was coming. I've let ${member} know. Please wait for ${possessive(member)} answer before you open the door.`;
    case "OK":
      return `${member} says it's fine to open the door.`;
    case "DONT_OPEN":
      return `${member} says please don't open the door. ${theyWill(pronoun)} call you.`;
    case "NO_ANSWER":
      return `${member} hasn't answered yet. You can talk through the door. ${CASH_RULE}`;
    default:
      throw new Error(`unknown parent message: ${key}`);
  }
}

/**
 * A phone call to the parent: greeting, the message, then the message once
 * more. Not used in v1 (DECISIONS.md D-020).
 */
export function phoneScript(key, { parent, member, pronoun } = {}) {
  required(parent, "parent");
  const message = parentMessage(key, { member, pronoun });
  return `Hello ${parent}, this is DoorCheck. ${message} Once more: ${message}`;
}

/**
 * The four phrases the family pastes into Alexa routines. Routine phrases
 * can't change per visit, so a household with one family member gets that
 * person's name and a bigger family gets "your family" (DECISIONS.md D-013).
 *
 * members: [{ name, pronoun }]
 */
export function alexaPhrases(members) {
  if (!Array.isArray(members) || members.length === 0) {
    throw new Error("alexaPhrases needs at least one family member");
  }
  if (members.length === 1) {
    const { name, pronoun } = members[0];
    return {
      VISITOR: parentMessage("VISITOR", { member: name, pronoun }),
      OK: parentMessage("OK", { member: name, pronoun }),
      DONT_OPEN: parentMessage("DONT_OPEN", { member: name, pronoun }),
      NO_ANSWER: parentMessage("NO_ANSWER", { member: name, pronoun }),
    };
  }
  return {
    VISITOR:
      "Someone's at the door, and I wasn't told anyone was coming. I've let your family know. Please wait for their answer before you open the door.",
    OK: "Your family says it's fine to open the door.",
    DONT_OPEN: "Your family says please don't open the door. Someone will call you.",
    NO_ANSWER: `Your family hasn't answered yet. You can talk through the door. ${CASH_RULE}`,
  };
}

/**
 * Push notifications and emails to the family.
 * keys: FAMILY_ALERT, FAMILY_LATE, FAMILY_EXPECTED, FAMILY_ANSWERED, FAMILY_NO_ANSWER
 *
 * fields: { parent, at (epoch ms), timeZone, link, windowLabel, member, decision,
 *           parentNotTold (true for homes without an Echo),
 *           isTest and owner (that person is trying it out, 4.8) }
 */
export function familyMessage(key, fields = {}) {
  const { parent, at, timeZone, link, windowLabel, member, decision, parentNotTold, isTest, owner } = fields;
  const time = () => formatClockTime(required(at, "at"), required(timeZone, "timeZone"));

  const callNow = () => (parentNotTold ? ` ${parent} hasn't been told to wait. Call them now.` : "");

  if (isTest && key === "FAMILY_ALERT") {
    return `${possessive(required(parent, "parent"))} doorbell rang at ${time()}. It's probably the test ${required(owner, "owner")} started. If you don't know who it is, call ${parent} now. See who's there: ${required(link, "link")}`;
  }
  if (isTest && key === "FAMILY_NO_ANSWER") return `Nobody has answered the test ring yet. ${required(link, "link")}`;

  switch (key) {
    case "FAMILY_ALERT":
      return `Someone rang ${possessive(required(parent, "parent"))} doorbell at ${time()}. Nobody's expected.${callNow()} See who's there: ${required(link, "link")}`;
    case "FAMILY_LATE":
      return `Late ring at ${possessive(required(parent, "parent"))} door, ${time()}. Nobody's expected.${callNow()} See who's there: ${required(link, "link")}`;
    case "FAMILY_EXPECTED":
      return `Doorbell at ${time()}, during ${possessive(required(windowLabel, "windowLabel"))} window. ${required(link, "link")}`;
    case "FAMILY_ANSWERED": {
      const label = DECISION_LABELS[decision];
      if (!label) throw new Error(`unknown decision: ${decision}`);
      return `${required(member, "member")} answered the ${time()} ${isTest ? "test " : ""}ring: ${label}.`;
    }
    case "FAMILY_NO_ANSWER":
      return `Nobody has answered for ${required(parent, "parent")} yet.${callNow()} ${required(link, "link")}`;
    default:
      throw new Error(`unknown family message: ${key}`);
  }
}

/** The title of a family notification, and the subject of the email. */
export function alertTitle(key, { parent, isTest } = {}) {
  required(parent, "parent");
  if (isTest) return `Test: ${alertTitle(key, { parent })}`;
  switch (key) {
    case "FAMILY_ALERT":
      return `Someone's at ${possessive(parent)} door`;
    case "FAMILY_LATE":
      return `Late ring at ${possessive(parent)} door`;
    case "FAMILY_EXPECTED":
    case "FAMILY_ANSWERED":
      return `${possessive(parent)} door`;
    case "FAMILY_NO_ANSWER":
      return `No answer yet for ${possessive(parent)} door`;
    default:
      throw new Error(`unknown family message: ${key}`);
  }
}

/** A family message without its link. Tapping the notification opens the link instead. */
export function pushBody(key, fields) {
  const LINK = "{link}";
  return familyMessage(key, { ...fields, link: LINK }).replace(`: ${LINK}`, ".").replace(` ${LINK}`, "");
}

/**
 * What every member gets once when DoorCheck pauses because there's no plan, and
 * once when it's back: { title, body, tag, text }.
 */
export function planMessage(paused, { parent, owner }) {
  const door = `${possessive(required(parent, "parent"))} doorbell`;
  const tag = "doorcheck-plan"; // the newer one replaces the older one
  if (!paused) {
    const body = `You'll be alerted when someone rings ${door}.`;
    return { title: "DoorCheck is back on", body, tag, text: body };
  }
  const body = `You won't be alerted when someone rings ${door}.`;
  return {
    title: "DoorCheck is paused",
    body,
    tag,
    text:
      `${body}\n\n` +
      "There's no active DoorCheck plan for this home. It may have ended, or the Ring plan it depends on may have.\n\n" +
      `To turn alerts back on, ${owner ?? "the account owner"} can check both plans in the Ring app. DoorCheck is under My Apps.`,
  };
}

/** What the owner gets when someone joins the family: { title, body, tag, text }. */
export function memberJoinedMessage({ parent, member }) {
  const body = `${member} can now get an alert when someone rings ${possessive(required(parent, "parent"))} doorbell.`;
  return {
    title: `${member} joined your DoorCheck family`,
    body,
    tag: "doorcheck-family",
    text: `${body}\n\nIf you don't know who this is, remove them on the Family page in DoorCheck.`,
  };
}

/** What the owner gets when Ring no longer accepts DoorCheck's link: { title, body, tag, text }. */
export function linkLostMessage({ parent }) {
  const body = `Nobody is alerted when someone rings ${possessive(required(parent, "parent"))} doorbell.`;
  return {
    title: "DoorCheck isn't connected to Ring anymore",
    body,
    tag: "doorcheck-link",
    text: `${body}\n\nTo reconnect, open the Ring app, go to the Ring Appstore, and add DoorCheck again. Your details are still saved.`,
  };
}

/** What the owner gets when a family member leaves: { title, body, tag, text }. */
export function memberLeftMessage({ parent, member, alone }) {
  const body =
    `${member} won't be alerted when someone rings ${possessive(required(parent, "parent"))} doorbell anymore.` +
    (alone ? " You're the only one who is." : "");
  return { title: `${member} left your DoorCheck family`, body, tag: "doorcheck-family", text: body };
}

/** What the owner gets when DoorCheck loses a doorbell: { title, body, tag, text }. */
export function doorbellGoneMessage({ parent, doorbell }) {
  const body = `Nobody is alerted when someone rings "${doorbell}".`;
  return {
    title: `DoorCheck can't see ${possessive(required(parent, "parent"))} doorbell`,
    body,
    tag: "doorcheck-doorbell",
    text:
      `${body} Ring says it isn't shared with DoorCheck anymore.\n\n` +
      "If you didn't mean to stop sharing it, open the Ring app, go to My Apps, and share it with DoorCheck again.",
  };
}

/** What the owner gets when a doorbell has been offline for a while: { title, body, tag, text }. */
export function doorbellOfflineMessage({ parent, doorbell, since }) {
  const body = `Nobody is alerted when someone rings "${doorbell}" until it's back online.`;
  return {
    title: `${possessive(required(parent, "parent"))} doorbell is offline`,
    body,
    tag: "doorcheck-offline",
    text:
      `${body} Ring says it went offline at ${since}.\n\n` +
      `It may have lost power or Wi-Fi. The Ring app has steps for getting it back online. You may want to let ${parent} know.\n\n` +
      "We'll tell you when it's back.",
  };
}

/** The good news after doorbellOfflineMessage: { title, body, tag, text }. */
export function doorbellOnlineMessage({ parent, doorbell }) {
  const body = `Alerts work again when someone rings "${doorbell}".`;
  return { title: `${possessive(required(parent, "parent"))} doorbell is back online`, body, tag: "doorcheck-offline", text: body };
}

/**
 * The name, if it could only be a name. These emails go to addresses nobody has
 * confirmed, so a "name" must not be able to carry a link or a message.
 */
function plainName(name, otherwise) {
  return /^[\p{L}\p{M}][\p{L}\p{M}' ’.-]*$/u.test(name) && !/\.\p{L}/u.test(name) ? name : otherwise;
}

/** The email that invites someone to the family circle: { subject, text }. */
export function inviteEmail({ owner, parent, link }) {
  const from = plainName(owner, "Someone in your family");
  return {
    subject: "You're invited to DoorCheck",
    text:
      `${from} wants you to get an alert when someone rings ${possessive(plainName(parent, "your relative"))} doorbell, so you can say if it's OK to open.\n\n` +
      `Join here: ${link}\n\n` +
      "The link works for 7 days. If you weren't expecting this, ignore this email.",
  };
}

/** The email that checks an address belongs to a family member: { subject, text }. */
export function confirmEmailMessage({ parent, link }) {
  return {
    subject: "Confirm your email for DoorCheck",
    text:
      `Open this link to get an email when someone rings ${possessive(plainName(parent, "your relative"))} doorbell:\n\n${link}\n\n` +
      "The link works for 7 days. If you didn't ask for this, ignore this email.",
  };
}
