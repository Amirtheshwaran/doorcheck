import { FamilyError } from "../doorcheck/family.js";
import { updateHousehold } from "../visitStore.js";

/** HTTP status for each FamilyError code. Anything else is a 400. */
const STATUS = {
  link_expired: 401,
  relink_required: 403,
  not_found: 404,
  not_set_up: 404,
  invite_used: 404,
  family_full: 409,
  family_changed: 409,
  windows_full: 409,
  photos_changing: 409,
  photos_unfinished: 503,
  too_many_emails: 429,
};

/** Wrap a route: a FamilyError becomes its status, and anything else a 500. */
export const handleWith = (log) => (route) => async (req, res) => {
  try {
    await route(req, res);
  } catch (err) {
    if (err instanceof FamilyError) return res.status(STATUS[err.code] ?? 400).json({ error: err.code });
    log.error("request failed", { method: req.method, error: err.name });
    return res.status(500).json({ error: "server_error" });
  }
};

/** Change a household that has to exist already. `missing` is the error if it doesn't. */
export async function changeSaved(householdId, edit, missing = "not_found") {
  const saved = await updateHousehold(householdId, (household) => {
    if (!household) throw new FamilyError(missing);
    return edit(household);
  });
  if (!saved) throw new FamilyError("relink_required");
  return saved;
}

/** Change the signed-in owner's household. The pretend Echo's made-up family can't be edited. */
export const changeOwn = (req, edit) =>
  changeSaved(
    req.userId,
    (household) => {
      if (household.test) throw new FamilyError("not_set_up");
      return edit(household);
    },
    "not_set_up"
  );
