// Alert choices made in Settings before the household is set up. There's no
// family member to save them for yet, so this browser keeps them until then.

const KEY = "doorcheck.alertChoices";

export function readChoices() {
  try {
    return JSON.parse(localStorage.getItem(KEY)) ?? {};
  } catch {
    return {};
  }
}

/** False if this browser can't remember it, like some private windows. */
export function keepChoice(setting, value) {
  try {
    localStorage.setItem(KEY, JSON.stringify({ ...readChoices(), [setting]: value }));
    return true;
  } catch {
    return false;
  }
}

export function forgetChoices() {
  try {
    localStorage.removeItem(KEY);
  } catch {
    /* nothing was kept */
  }
}
