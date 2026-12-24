import { isValidTimeZone } from "./time.js";

/**
 * What the account owner enters at setup: the parent, the doorbells, and
 * themselves. See docs/PRODUCT_SPEC.md 4.8.
 *
 *   parent: { name, nickname, phone, channel }
 *     channel is how the parent should hear messages: "alexa" or "none"
 *   hasEcho: true once messages really are spoken there. Until then the family
 *     is told to call, so nobody counts on an announcement that never happens.
 */

export const MAX_NAME_LENGTH = 40;
export const MAX_DOORBELLS = 5;
export const OWNER_ID = "owner";
export const PARENT_CHANNELS = Object.freeze(["alexa", "none"]);
export const PRONOUNS = Object.freeze(["she", "he", "they"]);

const PHONE = /^\+[1-9]\d{6,14}$/;

/** True for an international number like +12025550143, so a tel: link can only be a phone call. */
export const isPhone = (value) => typeof value === "string" && PHONE.test(value);

/** "(202) 555-0143" to "+12025550143". Numbers without a country code are US. Null if it isn't one. */
export function toPhone(value) {
  if (typeof value !== "string") return null;
  const typed = value.trim();
  if (!/^\+?[\d\s().-]+$/.test(typed)) return null;
  const digits = typed.replace(/\D/g, "");
  if (typed.startsWith("+") && !digits.startsWith("1")) return isPhone(`+${digits}`) ? `+${digits}` : null;
  const local = digits.length === 11 && digits.startsWith("1") ? digits.slice(1) : digits;
  return /^[2-9]\d{2}[2-9]\d{6}$/.test(local) ? `+1${local}` : null;
}

/** A plausible single address with a full domain, and nothing that could add a second one. */
export const isEmail = (value) =>
  typeof value === "string" && value.length <= 254 && /^[^\s\p{Cc}@,;<>]{1,64}@[^\s\p{Cc}@,;<>.]+(\.[^\s\p{Cc}@,;<>.]+)+$/u.test(value);

/** Tidy a name. `problem` is "required" or "too_long", or null if it's fine. */
export function readName(value) {
  const name = typeof value === "string" ? value.replace(/[\s\p{Cc}]+/gu, " ").trim() : "";
  const problem = !name ? "required" : name.length > MAX_NAME_LENGTH ? "too_long" : null;
  return { name: name || null, problem };
}

/** What the family calls the parent in every message. */
export const parentName = (household) => household.parent.nickname || household.parent.name;

/**
 * Check what the owner entered. Returns { setup, errors }: `errors` maps each
 * bad field to a short code, and is empty if everything is fine.
 */
export function readSetup(body) {
  const input = body && typeof body === "object" ? body : {};
  const parent = input.parent && typeof input.parent === "object" ? input.parent : {};
  const you = input.you && typeof input.you === "object" ? input.you : {};
  const errors = {};

  const name = (value, field, { optional = false } = {}) => {
    const { name, problem } = readName(value);
    if (problem && !(optional && problem === "required")) errors[field] = problem;
    return name;
  };
  const choice = (value, options, field) => {
    if (!options.includes(value)) errors[field] = "required";
    return value;
  };

  const ids = Array.isArray(input.doorbells) ? [...new Set(input.doorbells)] : [];
  if (!ids.length || !ids.every((id) => typeof id === "string" && id)) errors.doorbells = "required";
  else if (ids.length > MAX_DOORBELLS) errors.doorbells = "too_many";

  const phoneGiven = typeof parent.phone === "string" ? parent.phone.trim() !== "" : parent.phone != null;
  const phone = phoneGiven ? toPhone(parent.phone) : null;
  if (phoneGiven && !phone) errors.phone = "invalid";

  if (!input.timeZone) errors.timeZone = "required";
  else if (!isValidTimeZone(input.timeZone)) errors.timeZone = "invalid";

  const setup = {
    doorbells: ids,
    parent: {
      name: name(parent.name, "parentName"),
      nickname: name(parent.nickname, "nickname", { optional: true }),
      phone,
      channel: choice(parent.channel, PARENT_CHANNELS, "channel"),
    },
    timeZone: input.timeZone,
    you: { name: name(you.name, "yourName"), pronoun: choice(you.pronoun, PRONOUNS, "pronoun") },
  };
  return { setup, errors };
}

/** Why a device can't be used as the doorbell, or null if it can. */
export function problemWith(device) {
  if (!device.isDoorbell) return "no_button";
  return device.encrypted ? "encrypted" : null;
}

/**
 * The household to save. `current` is the saved one, or null. Visitor windows,
 * other family members, and settings stay as they are. Suggested doorbells
 * (`newDoorbells`) are gone, because setup just showed them.
 */
export function applySetup(current, setup, { id, doorbells, email, now = Date.now() }) {
  const { newDoorbells, ...base } = current ?? { createdAt: now, alertEveryone: false, windows: [], snoozeUntil: null, members: [] };
  const owner = {
    order: 1,
    expectedAlerts: false,
    ...base.members.find((m) => m.id === OWNER_ID),
    id: OWNER_ID,
    ...setup.you,
    email,
  };
  return {
    ...base,
    id,
    parent: setup.parent,
    timeZone: setup.timeZone,
    doorbells,
    hasEcho: setup.parent.channel === "alexa" && Boolean(base.hasEcho),
    members: base.members.some((m) => m.id === OWNER_ID)
      ? base.members.map((m) => (m.id === OWNER_ID ? owner : m))
      : [owner, ...base.members],
  };
}

/** True if presses on this doorbell count. The made-up family on staging uses any camera. */
export const watchesDoorbell = (household, deviceId) =>
  !household.doorbells || household.doorbells.some((d) => d.id === deviceId);

// Ring only shares the state. Where a state has two time zones, this is the
// one most people there live in, and setup asks the owner to check it.
const STATES = {
  "America/New_York": "CT DC DE FL GA IN KY MA MD ME MI NC NH NJ NY OH PA RI SC VA VT WV",
  "America/Chicago": "AL AR IA IL KS LA MN MO MS ND NE OK SD TN TX WI",
  "America/Denver": "CO ID MT NM UT WY",
  "America/Phoenix": "AZ",
  "America/Los_Angeles": "CA NV OR WA",
  "America/Anchorage": "AK",
  "Pacific/Honolulu": "HI",
  "America/Puerto_Rico": "PR",
};
const ZONE_BY_STATE = new Map(
  Object.entries(STATES).flatMap(([zone, states]) => states.split(" ").map((state) => [state, zone]))
);

/** The likely time zone for a US state, or null. */
export const timeZoneForState = (state) => ZONE_BY_STATE.get(String(state).toUpperCase()) ?? null;
