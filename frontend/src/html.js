export function escapeHtml(str) {
  return String(str).replace(/[&<>"']/g, (c) =>
    ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c])
  );
}

/** Whether an element is on screen. checkVisibility() would do, but iPhones only have it since iOS 17.4. */
export const isShown = (el) => el.getClientRects().length > 0;

/**
 * Tie an error message to the field that's wrong (or fields, for a group), and
 * to no other field in the form. Without `fields`, clears the last one.
 */
export function markWrong(form, errorId, fields = []) {
  const describe = (el, on) => {
    const ids = (el.getAttribute("aria-describedby") ?? "").split(" ").filter((id) => id && id !== errorId);
    if (on) ids.push(errorId);
    if (ids.length) el.setAttribute("aria-describedby", ids.join(" "));
    else el.removeAttribute("aria-describedby");
  };
  for (const el of form.querySelectorAll("[aria-invalid]")) {
    el.removeAttribute("aria-invalid");
    describe(el, false);
  }
  for (const el of [fields].flat()) {
    el.setAttribute("aria-invalid", "true");
    describe(el, true);
  }
}
