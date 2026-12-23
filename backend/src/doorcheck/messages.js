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
      return `Someone's at the door, and I wasn't told anyone was coming. I've sent their picture to ${member}. Please wait for ${possessive(member)} answer before you open the door.`;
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
      "Someone's at the door, and I wasn't told anyone was coming. I've sent their picture to your family. Please wait for their answer before you open the door.",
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
 *           parentNotTold (true for homes without an Echo) }
 */
export function familyMessage(key, fields = {}) {
  const { parent, at, timeZone, link, windowLabel, member, decision, parentNotTold } = fields;
  const time = () => formatClockTime(required(at, "at"), required(timeZone, "timeZone"));

  const callNow = () => (parentNotTold ? ` ${parent} hasn't been told to wait. Call them now.` : "");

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
      return `${required(member, "member")} answered: ${label}.`;
    }
    case "FAMILY_NO_ANSWER":
      return `Nobody has answered for ${required(parent, "parent")} yet. ${required(link, "link")}`;
    default:
      throw new Error(`unknown family message: ${key}`);
  }
}

/** The title of a family notification, and the subject of the email. */
export function alertTitle(key, { parent } = {}) {
  required(parent, "parent");
  switch (key) {
    case "FAMILY_ALERT":
      return `Someone's at ${possessive(parent)} door`;
    case "FAMILY_LATE":
      return `Late ring at ${possessive(parent)} door`;
    case "FAMILY_EXPECTED":
    case "FAMILY_ANSWERED":
      return `${possessive(parent)} door`;
    case "FAMILY_NO_ANSWER":
      return `${parent} is still waiting`;
    default:
      throw new Error(`unknown family message: ${key}`);
  }
}

/** A family message without its link. Tapping the notification opens the link instead. */
export function pushBody(key, fields) {
  const LINK = "{link}";
  return familyMessage(key, { ...fields, link: LINK }).replace(`: ${LINK}`, ".").replace(` ${LINK}`, "");
}
