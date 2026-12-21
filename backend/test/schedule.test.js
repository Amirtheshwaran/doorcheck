import { test } from "node:test";
import assert from "node:assert/strict";
import {
  classifyRing,
  validateWindow,
  validateWindows,
  snoozeUntil,
  MAX_WINDOWS,
} from "../src/doorcheck/schedule.js";

const NY = "America/New_York";
const LA = "America/Los_Angeles";

const aide = { id: "w1", label: "Home aide", type: "weekly", days: [2, 4], start: "09:30", end: "10:30" };
const church = { id: "w2", label: "Church friend", type: "weekly", days: [0], start: "09:00", end: "10:00" };
const nightAide = { id: "w3", label: "Night aide", type: "weekly", days: [2], start: "22:00", end: "06:00" };
const plumber = { id: "w4", label: "Plumber", type: "once", date: "2027-01-14", start: "23:00", end: "01:00" };

const household = (overrides = {}) => ({
  timeZone: NY,
  windows: [aide, church, nightAide, plumber],
  quietHours: { start: "21:00", end: "07:00" },
  snoozeUntil: null,
  ...overrides,
});

// UTC instants; comments give the wall time in New York.
const T = {
  tue0945: 1799765100000, // Tue 2027-01-12 09:45 EST
  tue1030: 1799767800000, // Tue 2027-01-12 10:30 EST
  tue1500: 1799784000000, // Tue 2027-01-12 15:00 EST
  tue2159: 1799809140000, // Tue 2027-01-12 21:59 EST
  tue2230: 1799811000000, // Tue 2027-01-12 22:30 EST
  wed0530: 1799836200000, // Wed 2027-01-13 05:30 EST
  wed0600: 1799838000000, // Wed 2027-01-13 06:00 EST
  wed0945: 1799851500000, // Wed 2027-01-13 09:45 EST
  wed2315: 1799900100000, // Wed 2027-01-13 23:15 EST
  thu2330: 1799987400000, // Thu 2027-01-14 23:30 EST
  fri0030: 1799991000000, // Fri 2027-01-15 00:30 EST
  fri0100: 1799992800000, // Fri 2027-01-15 01:00 EST
  sunPreDst0930: 1804429800000, // Sun 2027-03-07 09:30 EST
  sunDst0930: 1805031000000, // Sun 2027-03-14 09:30 EDT, first day of daylight saving
  sunDst1030: 1805034600000, // Sun 2027-03-14 10:30 EDT
};

test("a ring inside a weekly window is expected", () => {
  const result = classifyRing(T.tue0945, household());
  assert.equal(result.status, "expected");
  assert.equal(result.window.label, "Home aide");
  assert.equal(result.late, false);
});

test("a window's end time is not included", () => {
  assert.equal(classifyRing(T.tue1030, household()).status, "unexpected");
});

test("a weekly window only matches its own days", () => {
  assert.equal(classifyRing(T.wed0945, household()).status, "unexpected");
});

test("daylight saving doesn't shift a window", () => {
  assert.equal(classifyRing(T.sunPreDst0930, household()).status, "expected");
  assert.equal(classifyRing(T.sunDst0930, household()).status, "expected");
  assert.equal(classifyRing(T.sunDst1030, household()).status, "unexpected");
});

test("an overnight weekly window runs into the next morning", () => {
  assert.equal(classifyRing(T.tue2230, household()).status, "expected");
  assert.equal(classifyRing(T.wed0530, household()).status, "expected");
  assert.equal(classifyRing(T.wed0600, household()).status, "unexpected");
  assert.equal(classifyRing(T.tue2159, household()).status, "unexpected");
});

test("a one-time window can cross midnight", () => {
  assert.equal(classifyRing(T.thu2330, household()).window?.label, "Plumber");
  assert.equal(classifyRing(T.fri0030, household()).window?.label, "Plumber");
  assert.equal(classifyRing(T.fri0100, household()).status, "unexpected");
});

test("quiet hours mark rings as late, and a window still wins", () => {
  const lateUnexpected = classifyRing(T.wed2315, household());
  assert.deepEqual([lateUnexpected.status, lateUnexpected.late], ["unexpected", true]);

  const lateExpected = classifyRing(T.tue2230, household());
  assert.deepEqual([lateExpected.status, lateExpected.late], ["expected", true]);

  const afternoon = classifyRing(T.tue1500, household());
  assert.deepEqual([afternoon.status, afternoon.late], ["unexpected", false]);
});

test("default quiet hours apply when none are set", () => {
  const { quietHours, ...rest } = household();
  assert.equal(classifyRing(T.wed2315, rest).late, true);
});

test("snooze beats everything until it ends", () => {
  assert.equal(classifyRing(T.tue0945, household({ snoozeUntil: T.tue0945 + 1 })).status, "snoozed");
  assert.equal(classifyRing(T.tue0945, household({ snoozeUntil: T.tue0945 })).status, "expected");
});

test("valid windows pass validation", () => {
  for (const window of [aide, church, nightAide, plumber]) {
    assert.deepEqual(validateWindow(window), []);
  }
});

test("bad windows explain what's wrong", () => {
  assert.match(validateWindow({ ...aide, label: "  " }).join(), /label is required/);
  assert.match(validateWindow({ ...aide, label: "x".repeat(41) }).join(), /40 characters/);
  assert.match(validateWindow({ ...aide, start: "9:30" }).join(), /start must be HH:MM/);
  assert.match(validateWindow({ ...aide, end: "24:00" }).join(), /end must be HH:MM/);
  assert.match(validateWindow({ ...aide, end: "09:30" }).join(), /can't be the same/);
  assert.match(validateWindow({ ...aide, days: [] }).join(), /at least one day/);
  assert.match(validateWindow({ ...aide, days: [7] }).join(), /0 \(Sunday\) to 6/);
  assert.match(validateWindow({ ...aide, days: [2, 2] }).join(), /can't repeat/);
  assert.match(validateWindow({ ...plumber, date: "2027-02-30" }).join(), /real date/);
  assert.match(validateWindow({ ...aide, type: "daily" }).join(), /type must be/);
  assert.deepEqual(validateWindow(null), ["window must be an object"]);
});

test("a household can have at most 20 windows", () => {
  const many = Array.from({ length: MAX_WINDOWS + 1 }, (_, i) => ({ ...aide, id: `w${i}` }));
  assert.match(validateWindows(many).join(), /no more than 20/);
  assert.deepEqual(validateWindows([aide, plumber]), []);
  assert.match(validateWindows({}).join(), /must be a list/);
});

test("snooze options", () => {
  const now = 1799775720000; // Tue 2027-01-12 09:42 PST
  assert.equal(snoozeUntil("1h", now, LA), now + 3600000);
  assert.equal(snoozeUntil("4h", now, LA), now + 4 * 3600000);
  assert.equal(snoozeUntil("tomorrow", now, LA), 1799856000000); // Wed 08:00 PST
  // Saturday 22:00 EST, the night before daylight saving starts: 8:00 EDT Sunday.
  assert.equal(snoozeUntil("tomorrow", 1804993200000, NY), 1805025600000);
  assert.throws(() => snoozeUntil("forever", now, LA), /unknown snooze option/);
});
