/** The words on the printed door card (spec 4.10). */

export const CASH_RULE =
  "A real bank, government office, or tech company will never send someone to collect cash or gold.";

/**
 * A phone number the way it should be printed. Empty stays empty, and null means
 * it isn't a full number. Numbers without a country code are US.
 */
export function cardPhone(typed) {
  // Numbers copied from a contacts app can carry invisible marks and other dashes.
  const text = typed
    .replace(/[\u200b-\u200f\u202a-\u202e\u2060-\u2069\ufeff]/g, "")
    .replace(/[\u2010-\u2015\u2212]/g, "-")
    .trim();
  if (!text) return "";
  if (!/^\+?[\d\s().-]+$/.test(text)) return null;
  const digits = text.replace(/\D/g, "");
  if (text.startsWith("+") && !digits.startsWith("1")) {
    return /^[2-9]\d{7,14}$/.test(digits) ? text.replace(/\s+/g, " ") : null;
  }
  const local = digits.length === 11 && digits.startsWith("1") ? digits.slice(1) : digits;
  const us = /^([2-9]\d{2})([2-9]\d{2})(\d{4})$/.exec(local);
  return us && `(${us[1]}) ${us[2]}-${us[3]}`;
}

/** Who to wait for: the one person on the card, or the family. */
export function waitLine(people) {
  const who = people.length === 1 ? people[0].name : "your family";
  return `Wait for a call from ${who}, or call them.`;
}
