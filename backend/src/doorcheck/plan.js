/**
 * What a customer's Ring subscriptions mean for their household. The states are
 * in docs/PRODUCT_SPEC.md 4.11.
 *
 * record: { type: "paid" | "trial", status: "active" | "inactive", expiresAt,
 *           deviceIds, locationIds }
 */

/**
 * Does a subscription cover this household's home? Ring charges for each camera
 * or doorbell, but covering one device at the home is enough for alerts. A plan that only lists devices, or a
 * doorbell without a location, doesn't say which home it's for. Then assume yes:
 * being wrong the other way would stop the alerts.
 */
function coversHome({ deviceIds = [], locationIds = [] }, doorbells = []) {
  if (!doorbells.length || !locationIds.length) return true;
  return doorbells.some((d) => !d.locationId || locationIds.includes(d.locationId) || deviceIds.includes(d.id));
}

/**
 * { state, until, active }, where `until` is when Ring says the plan renews or
 * ended, as ISO text or null.
 * states: PAID, TRIAL, OTHER_HOME, PAID_ENDED, TRIAL_ENDED, NONE
 */
export function readPlan(records, household) {
  const last = (list) =>
    [...list].sort((a, b) => String(b.expiresAt ?? "").localeCompare(String(a.expiresAt ?? "")))[0];
  const pick = (type, status) => last(records.filter((r) => r.type === type && r.status === status));
  const active = records.filter((r) => r.status === "active");
  const here = active.filter((r) => coversHome(r, household?.doorbells));
  const plan = last(here.filter((r) => r.type === "paid")) ?? last(here);
  const result = (state, record) => ({ state, until: record?.expiresAt ?? null, active: Boolean(plan) });

  if (plan) return result(plan.type === "trial" ? "TRIAL" : "PAID", plan);
  if (active.length) return result("OTHER_HOME", last(active));
  if (pick("paid", "inactive")) return result("PAID_ENDED", pick("paid", "inactive"));
  if (pick("trial", "inactive")) return result("TRIAL_ENDED", pick("trial", "inactive"));
  return result("NONE");
}
