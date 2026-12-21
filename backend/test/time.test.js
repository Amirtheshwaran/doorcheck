import { test } from "node:test";
import assert from "node:assert/strict";
import {
  localParts,
  parseClock,
  nextDate,
  isIsoDate,
  isValidTimeZone,
  zonedTimeToEpoch,
  formatClockTime,
} from "../src/doorcheck/time.js";

test("localParts reads the wall clock in the household's time zone", () => {
  // Tue 2027-01-12 09:45 in New York
  assert.deepEqual(localParts(1799765100000, "America/New_York"), {
    date: "2027-01-12",
    weekday: 2,
    minutes: 9 * 60 + 45,
  });
  // The same instant is 06:45 in Los Angeles
  assert.equal(localParts(1799765100000, "America/Los_Angeles").minutes, 6 * 60 + 45);
});

test("parseClock accepts 24-hour HH:MM only", () => {
  assert.equal(parseClock("00:00"), 0);
  assert.equal(parseClock("09:30"), 570);
  assert.equal(parseClock("23:59"), 1439);
  for (const bad of ["9:30", "24:00", "12:60", "noon", "", null]) {
    assert.ok(Number.isNaN(parseClock(bad)), `expected NaN for ${bad}`);
  }
});

test("dates roll over months, years, and leap days", () => {
  assert.equal(nextDate("2027-01-31"), "2027-02-01");
  assert.equal(nextDate("2027-12-31"), "2028-01-01");
  assert.equal(nextDate("2028-02-28"), "2028-02-29");
  assert.equal(isIsoDate("2028-02-29"), true);
  assert.equal(isIsoDate("2027-02-29"), false);
  assert.equal(isIsoDate("2027-1-5"), false);
});

test("time zone names are checked", () => {
  assert.equal(isValidTimeZone("America/New_York"), true);
  assert.equal(isValidTimeZone("Mars/Olympus_Mons"), false);
  assert.equal(isValidTimeZone(""), false);
});

test("zonedTimeToEpoch finds the instant for a local time, across daylight saving", () => {
  assert.equal(zonedTimeToEpoch("2027-03-14", 8 * 60, "America/New_York"), 1805025600000);
  assert.equal(zonedTimeToEpoch("2027-01-13", 8 * 60, "America/Los_Angeles"), 1799856000000);
});

test("clock times use a plain space before AM/PM", () => {
  assert.equal(formatClockTime(1799775720000, "America/Los_Angeles"), "9:42 AM");
  assert.equal(formatClockTime(1799809140000, "America/New_York"), "9:59 PM");
});
