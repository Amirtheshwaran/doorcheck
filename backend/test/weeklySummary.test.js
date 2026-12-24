import { test, before, after, beforeEach, mock } from "node:test";
import assert from "node:assert/strict";
import { SESClient } from "@aws-sdk/client-ses";
import { DynamoDBDocumentClient } from "@aws-sdk/lib-dynamodb";
import { expectedNextWeek, isMonthly, monthToSend, summaryEmail, weekStats, weekToSend } from "../src/doorcheck/summary.js";
import { sendWeeklySummaries } from "../src/weeklySummary.js";

const ZONE = "America/New_York";
const MINUTE = 60 * 1000;
const HOUR = 60 * MINUTE;
const WEEK_END = Date.parse("2027-01-17T23:00:00Z"); // 6 PM in New York
const SUNDAY = WEEK_END + 30 * MINUTE; // when the email goes out
const at = (local) => Date.parse(`${local}:00-05:00`);

let n = 0;
const visit = (local, changes = {}) => {
  const firstRingAt = at(local);
  return {
    PK: "HH#rose", SK: `VISIT#${firstRingAt}#${(n += 1)}`,
    status: "unexpected", rings: 1, firstRingAt, lastRingAt: firstRingAt, decision: null, closedAt: null, ...changes,
  };
};
const answered = (local, value, seconds) =>
  visit(local, { decision: { value, memberId: "maya", at: at(local) + seconds * 1000 } });

const WEEK = [
  answered("2027-01-10T18:00", "OK_TO_OPEN", 20), // the first moment of the week
  visit("2027-01-12T09:40", { status: "expected", rings: 2 }),
  answered("2027-01-13T12:00", "OK_TO_OPEN", 40),
  answered("2027-01-14T16:30", "DONT_OPEN", 100),
  visit("2027-01-15T14:14", { rings: 3 }),
  visit("2027-01-16T20:00", { status: "snoozed" }),
  visit("2027-01-17T17:59"), // over by 6:30
  visit("2027-01-16T03:00", { arrivedLate: true, closedAt: at("2027-01-16T04:00") }),
];
const OTHER_WEEKS = [visit("2027-01-10T17:59"), visit("2027-01-17T18:00")];

const household = (changes = {}) => ({
  id: "rose",
  parent: { name: "Rose", nickname: "Mom" },
  timeZone: ZONE,
  members: [
    { id: "owner", name: "Priya", email: "priya@example.com" },
    { id: "maya", name: "Maya", email: "maya@example.com", emailAlerts: false },
    { id: "leo", name: "Leo", email: "leo@example.com", weeklySummary: false },
    { id: "sam", name: "Sam", pendingEmail: "sam@example.com" },
  ],
  windows: [
    { id: "a", label: "Home aide", type: "weekly", days: [2, 4], start: "09:30", end: "10:30" },
    { id: "b", label: "Night nurse", type: "weekly", days: [2], start: "22:00", end: "06:00" },
    { id: "c", label: "Plumber", type: "once", date: "2027-01-24", start: "13:00", end: "15:00" },
    { id: "d", label: "Too late", type: "once", date: "2027-01-25", start: "13:00", end: "15:00" },
  ],
  ...changes,
});

test("it's time to send on Sunday from 6:30 PM to midnight at home", () => {
  assert.equal(weekToSend(ZONE, SUNDAY - 1), null);
  assert.deepEqual(weekToSend(ZONE, SUNDAY), { date: "2027-01-17", from: WEEK_END - 7 * 24 * HOUR, to: WEEK_END });
  assert.equal(weekToSend(ZONE, WEEK_END + 6 * HOUR - 1).date, "2027-01-17");
  assert.equal(weekToSend(ZONE, WEEK_END + 6 * HOUR), null);
  // Late runs still report on the same week.
  assert.equal(weekToSend(ZONE, SUNDAY + 3 * HOUR).to, WEEK_END);
  assert.equal(weekToSend("Pacific/Honolulu", SUNDAY), null);
  assert.ok(weekToSend("Pacific/Honolulu", SUNDAY + 5 * HOUR));
});

test("a week keeps its clock times when daylight saving starts or ends", () => {
  const spring = weekToSend(ZONE, Date.parse("2027-03-14T22:30:00Z"));
  assert.equal(spring.to - spring.from, 7 * 24 * HOUR - HOUR);
  const fall = weekToSend(ZONE, Date.parse("2027-11-07T23:30:00Z"));
  assert.equal(fall.to - fall.from, 7 * 24 * HOUR + HOUR);
});

test("monthly summaries go out on the first Sunday and leave no gap", () => {
  const march = monthToSend(weekToSend(ZONE, Date.parse("2027-04-04T22:30:00Z")), ZONE);
  assert.equal(march.to - march.from, 28 * 24 * HOUR - HOUR); // clocks went forward
  // November 1 and December 6, 2026 are five weeks apart.
  const [november, december] = ["2026-11-01T23:30:00Z", "2026-12-06T23:30:00Z"].map((now) => weekToSend(ZONE, Date.parse(now)));
  assert.equal(monthToSend(december, ZONE).from, november.to);
  assert.equal(monthToSend(december, ZONE).weeks, 5);
  assert.deepEqual(["2027-04-01", "2027-04-07", "2027-04-08"].map((date) => isMonthly({ date })), [true, true, false]);
});

test("the numbers for a week of visits", () => {
  assert.deepEqual(weekStats(WEEK, SUNDAY), {
    rings: 11,
    expected: 2,
    unexpected: 8,
    paused: 1,
    okToOpen: 2,
    dontOpen: 1,
    medianAnswerMs: 40_000,
    unanswered: [at("2027-01-15T14:14"), at("2027-01-17T17:59")],
    tooLate: [at("2027-01-16T03:00")],
  });
});

test("next week's visitors, from tomorrow to next Sunday", () => {
  assert.deepEqual(expectedNextWeek(household().windows, "2027-01-17"), [
    "Tue, Jan 19: Home aide, 9:30 AM to 10:30 AM",
    "Tue, Jan 19: Night nurse, 10:00 PM to 6:00 AM",
    "Thu, Jan 21: Home aide, 9:30 AM to 10:30 AM",
    "Sun, Jan 24: Plumber, 1:00 PM to 3:00 PM",
  ]);
  assert.deepEqual(expectedNextWeek(undefined, "2027-01-17"), []);
});

const email = (visits, changes) =>
  summaryEmail({ household: household(changes), visits, week: weekToSend(ZONE, SUNDAY), link: "https://x.test/#/notify", stopLink: "https://x.test/#/stop-summary", now: SUNDAY });

test("the email", () => {
  const { subject, text } = email(WEEK);
  assert.equal(subject, "Mom's door this week: 11 rings, 8 unexpected");
  assert.ok(
    text.startsWith(`Sun, Jan 10 to Sun, Jan 17

- 11 rings in all
- 2 expected
- 8 unexpected
- 1 while alerts were paused

Your family's answers
- OK to open: 2 visits
- Don't open: 1 visit
- Typical time to answer: 40 seconds

Nobody answered
- Fri, Jan 15, 2:14 PM
- Sun, Jan 17, 5:59 PM

We heard about these too late to alert anyone
- Sat, Jan 16, 3:00 AM

Expected next week
- Tue, Jan 19: Home aide, 9:30 AM to 10:30 AM
`),
    text
  );
  assert.ok(text.includes("https://x.test/#/notify"));
  assert.doesNotMatch(text, /undefined|null|NaN|\u202f/);
});

test("test rings aren't counted", () => {
  const { subject } = email([...WEEK, { ...WEEK[0], isTest: true }]);
  assert.equal(subject, "Mom's door this week: 11 rings, 8 unexpected");
});

test("a week with only a test doesn't blame the doorbell", () => {
  const { subject, text } = email([{ ...WEEK[0], isTest: true }]);
  assert.equal(subject, "Mom's door this week: only a test ring");
  assert.match(text, /apart from your family's test/);
  assert.doesNotMatch(text, /didn't get any rings/);
});

test("a quiet week, and a long list of unanswered visits", () => {
  const quiet = email([], { windows: [] });
  assert.equal(quiet.subject, "Mom's door this week: no rings");
  assert.match(quiet.text, /DoorCheck didn't get any rings from Mom's doorbell\./);
  assert.match(quiet.text, /No visits planned\./);
  assert.doesNotMatch(quiet.text, /answers|Nobody answered/);

  assert.equal(email([WEEK[1]].map((v) => ({ ...v, rings: 1 }))).subject, "Mom's door this week: 1 ring, 0 unexpected");
  const many = email(Array.from({ length: 7 }, (_, i) => visit(`2027-01-15T1${i}:00`)));
  assert.match(many.text, /- and 2 more/);
});

const DOORBELLS = [{ id: "front", name: "Front Door" }];
const outage = (since, until, deviceId = "front") => ({ deviceId, since: at(since), ...(until && { until: at(until) }) });

test("times the doorbell was offline", () => {
  const send = (outages, visits = []) =>
    summaryEmail({ household: household({ doorbells: DOORBELLS }), visits, outages, week: weekToSend(ZONE, SUNDAY), link: "", stopLink: "", now: SUNDAY });
  const over = send([
    outage("2027-01-13T22:00", "2027-01-14T08:15"),
    outage("2027-01-12T14:10", "2027-01-12T16:30"),
    outage("2027-01-09T14:00", "2027-01-10T17:00"), // the week before
    outage("2027-01-17T18:05", "2027-01-17T18:20"), // after the week ended
    outage("2027-01-12T09:00", "2027-01-12T12:00", "removed"),
  ]);
  assert.equal(over.subject, "Mom's door this week: no rings");
  assert.ok(
    over.text.includes(`DoorCheck didn't get any rings from Mom's doorbell.

Doorbell offline
If anyone rang at these times, DoorCheck couldn't tell you.
- Front Door: Tue, Jan 12, 2:10 PM to 4:30 PM
- Front Door: Wed, Jan 13, 10:00 PM to Thu, Jan 14, 8:15 AM

`),
    over.text
  );

  const still = send([outage("2027-01-16T07:00")], WEEK);
  assert.equal(still.subject, "Mom's door this week: 11 rings, 8 unexpected, doorbell offline");
  assert.match(still.text, /- Front Door: since Sat, Jan 16, 7:00 AM, and still offline\nNobody is alerted until it's back\. Check its battery or power/);

  // An email that goes out late can hear of one that started after the week.
  assert.match(send([outage("2027-01-17T18:05")]).text, /- Front Door: since Sun, Jan 17, 6:05 PM, and still offline/);

  const often = send(Array.from({ length: 7 }, (_, i) => outage(`2027-01-15T1${i}:00`, `2027-01-15T1${i}:40`)));
  assert.match(often.text, /- 2 earlier\n- Front Door: Fri, Jan 15, 12:00 PM/);
  assert.doesNotMatch(send([]).text, /offline/);
});

// Stands in for DynamoDB, with one item per page of a query.
let items;
let emails;
let failFor;
let limits;
const key = ({ PK, SK }) => `${PK} ${SK}`;
async function fakeDynamo({ constructor: { name }, input }) {
  const values = input.ExpressionAttributeValues ?? {};
  switch (name) {
    case "GetCommand":
      if (input.Key.PK === "HH#broken") throw new Error("unavailable");
      return { Item: items.get(key(input.Key)) };
    case "DeleteCommand":
      items.delete(key(input.Key));
      return {};
    case "QueryCommand": {
      const found = [...items.values()]
        .filter((i) => (input.IndexName ? i.status === values[":s"] : i.PK === values[":pk"] && i.SK >= values[":from"] && i.SK <= values[":to"]))
        .sort((a, b) => (a.SK < b.SK ? -1 : 1));
      const start = input.ExclusiveStartKey?.at ?? 0;
      return { Items: found.slice(start, start + 1), LastEvaluatedKey: start + 1 < found.length ? { at: start + 1 } : undefined };
    }
    case "TransactWriteCommand": {
      const [check, put] = [input.TransactItems[0].ConditionCheck, input.TransactItems[1].Put];
      const reasons = [items.has(key(check.Key)), !items.has(key(put.Item))].map((ok) => ({ Code: ok ? "None" : "ConditionalCheckFailed" }));
      if (reasons.some((r) => r.Code !== "None")) throw Object.assign(new Error("cancelled"), { CancellationReasons: reasons });
      items.set(key(put.Item), put.Item);
      return {};
    }
    default:
      throw new Error(`unexpected ${name}`);
  }
}
const save = (item) => items.set(key(item), item);
const addHome = (home) => {
  save({ PK: `USER#${home.id}`, SK: "TOKEN", userId: home.id, status: "CLAIMED" });
  save({ PK: `HH#${home.id}`, SK: "META", ...home });
};
const to = () => emails.map((e) => e.to).sort();

const saved = {};
before(() => {
  for (const name of ["PUBLIC_URL", "RING_CLIENT_SECRET", "VISIT_LINK_SIGNING_KEY"]) saved[name] = process.env[name];
  process.env.PUBLIC_URL = "https://x.test";
  process.env.RING_CLIENT_SECRET = "test-client-secret";
  delete process.env.VISIT_LINK_SIGNING_KEY;
  mock.method(DynamoDBDocumentClient.prototype, "send", fakeDynamo);
  mock.method(SESClient.prototype, "send", async ({ constructor: { name }, input }) => {
    if (name === "GetSendQuotaCommand") {
      if (!limits) throw new Error("throttled");
      return limits;
    }
    const [address] = input.Destination.ToAddresses;
    if (failFor === address) throw new Error("refused");
    emails.push({ at: performance.now(), to: address, subject: input.Message.Subject.Data, text: input.Message.Body.Text.Data });
  });
  mock.method(console, "log", () => {});
  mock.method(console, "error", () => {});
});
after(() => {
  mock.restoreAll();
  for (const [name, value] of Object.entries(saved)) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
});
beforeEach(() => {
  items = new Map();
  emails = [];
  failFor = null;
  limits = { MaxSendRate: 2000, Max24HourSend: 50_000, SentLast24Hours: 0 };
  addHome(household());
  [...WEEK, ...OTHER_WEEKS].forEach(save);
});

test("each reader gets the week once, with a link to their own settings", async () => {
  assert.deepEqual(await sendWeeklySummaries(SUNDAY), { sent: 2, failed: 0, alreadySent: 0 });
  assert.deepEqual(to(), ["maya@example.com", "priya@example.com"]); // not Leo, who turned it off, or Sam, who hasn't confirmed
  assert.equal(emails[0].subject, "Mom's door this week: 11 rings, 8 unexpected");
  const links = emails.map((e) => e.text.match(/https:\/\/x\.test\/#\/notify\?t=\S+/)[0]);
  assert.notEqual(links[0], links[1]);

  assert.deepEqual(await sendWeeklySummaries(SUNDAY + HOUR), { sent: 0, failed: 0, alreadySent: 2 });
  assert.equal(emails.length, 2);
  await sendWeeklySummaries(SUNDAY + 7 * 24 * HOUR);
  assert.equal(emails.length, 4);
});

test("a monthly reader gets one email, on the first Sunday", async () => {
  const [owner, maya] = household().members;
  addHome(household({ members: [owner, { ...maya, weeklySummary: "monthly" }] }));
  await sendWeeklySummaries(SUNDAY); // the third Sunday
  assert.deepEqual(to(), ["priya@example.com"]);
  emails = [];
  await sendWeeklySummaries(SUNDAY + 21 * 24 * HOUR); // February 7
  const subjects = Object.fromEntries(emails.map((e) => [e.to, e.subject]));
  assert.equal(subjects["priya@example.com"], "Mom's door this week: no rings");
  assert.match(subjects["maya@example.com"], /^Mom's door in the last 5 weeks: [1-9]/);
  assert.match(emails[0].text, /To stop this email: https:\/\/x\.test\/#\/stop-summary\?t=\S+/);
});

test("an email that fails goes out an hour later", async () => {
  failFor = "maya@example.com";
  assert.deepEqual(await sendWeeklySummaries(SUNDAY), { sent: 1, failed: 1, alreadySent: 0 });
  failFor = null;
  assert.deepEqual(await sendWeeklySummaries(SUNDAY + HOUR), { sent: 1, failed: 0, alreadySent: 1 });
  assert.deepEqual(to(), ["maya@example.com", "priya@example.com"]);
});

test("a week isn't used up if the email can't be written", async () => {
  delete process.env.RING_CLIENT_SECRET;
  assert.deepEqual(await sendWeeklySummaries(SUNDAY), { sent: 0, failed: 1, alreadySent: 0 });
  process.env.RING_CLIENT_SECRET = "test-client-secret";
  assert.equal((await sendWeeklySummaries(SUNDAY + HOUR)).sent, 2);
});

test("the email looks up when the doorbell was offline", async () => {
  addHome(household({ doorbells: DOORBELLS }));
  const over = outage("2027-01-12T14:10", "2027-01-12T16:30");
  save({ PK: "HH#rose", SK: `OUTAGE#${over.until}#front`, ...over });
  save({ PK: "HH#rose", SK: "OFFLINE#front", ...outage("2027-01-17T18:10") }); // too short, and after the week
  await sendWeeklySummaries(SUNDAY);
  assert.match(emails[0].text, /- Front Door: Tue, Jan 12, 2:10 PM to 4:30 PM\n\n/);
  assert.doesNotMatch(emails[0].text, /still offline/);
  assert.doesNotMatch(emails[0].subject, /offline/);
});

test("homes elsewhere, without setup, or with a problem don't stop the others", async () => {
  addHome(household({ id: "hawaii", timeZone: "Pacific/Honolulu", members: [{ id: "owner", name: "Kai", email: "kai@example.com" }] }));
  save({ PK: "USER#new", SK: "TOKEN", userId: "new", status: "CLAIMED" });
  save({ PK: "USER#broken", SK: "TOKEN", userId: "broken", status: "CLAIMED" });
  assert.deepEqual(await sendWeeklySummaries(SUNDAY), { sent: 2, failed: 1, alreadySent: 0 });
  emails = [];
  await sendWeeklySummaries(SUNDAY + 5 * HOUR);
  assert.deepEqual(to(), ["kai@example.com"]);
});

test("a new home's first week starts when it was set up", async () => {
  assert.ok(email([], { createdAt: at("2027-01-13T10:00") }).text.startsWith("Since you set up DoorCheck on Wed, Jan 13\n"));
  assert.ok(email([], { createdAt: at("2026-12-01T10:00") }).text.startsWith("Sun, Jan 10 to"));
  addHome(household({ createdAt: WEEK_END + 5 * MINUTE }));
  assert.equal((await sendWeeklySummaries(SUNDAY + HOUR)).sent, 0);
  assert.equal((await sendWeeklySummaries(SUNDAY + 7 * 24 * HOUR)).sent, 2);
});

test("nothing is sent on other days", async () => {
  assert.deepEqual(await sendWeeklySummaries(SUNDAY + 24 * HOUR), { sent: 0, failed: 0, alreadySent: 0 });
});

test("a home that's paused without a plan gets no email", async () => {
  save({ PK: "USER#rose", SK: "PLAN", records: [], checkedAt: Date.now() });
  addHome(household({ planRequired: true }));
  assert.equal((await sendWeeklySummaries(SUNDAY)).sent, 0);
  save({ PK: "USER#rose", SK: "PLAN", records: [{ type: "paid", status: "active", expiresAt: null }], checkedAt: 0 });
  assert.equal((await sendWeeklySummaries(SUNDAY + HOUR)).sent, 2);
});

test("a run that's nearly out of time leaves the rest for the next one", async () => {
  assert.equal((await sendWeeklySummaries(SUNDAY, {}, { timeLeft: () => 60_000 })).sent, 0);
  assert.equal((await sendWeeklySummaries(SUNDAY + HOUR, {}, { timeLeft: () => 600_000 })).sent, 2);
});

const addHomes = (count) => {
  for (let i = 0; i < count; i += 1) {
    addHome(household({ id: `home-${i}`, members: [{ id: "owner", name: "Pat", email: `pat-${i}@example.com` }] }));
  }
};

test("emails keep to half the sending speed, so alerts get through", async () => {
  limits.MaxSendRate = 40; // so one summary every 50 ms
  addHomes(4);
  assert.equal((await sendWeeklySummaries(SUNDAY)).sent, 6);
  const times = emails.map((e) => e.at);
  for (let i = 1; i < times.length; i += 1) assert.ok(times[i] - times[0] >= i * 50 - 25, times.join(" "));

  // Members who have theirs take no time, however slow the sending is.
  limits.MaxSendRate = 0.001;
  assert.deepEqual(await sendWeeklySummaries(SUNDAY + HOUR), { sent: 0, failed: 0, alreadySent: 6 });
});

test("a fifth of the day's emails are left for alerts, and later runs send the rest", async () => {
  items.clear();
  addHomes(10);
  limits = { MaxSendRate: 2000, Max24HourSend: 100, SentLast24Hours: 80 };
  assert.equal((await sendWeeklySummaries(SUNDAY)).sent, 0);
  limits.SentLast24Hours = 76;
  const { sent } = await sendWeeklySummaries(SUNDAY + HOUR);
  assert.ok(sent >= 4 && sent <= 7, `${sent} sent`); // homes already under way may finish
  limits = { MaxSendRate: 2000, Max24HourSend: -1, SentLast24Hours: 500 }; // no daily limit
  await sendWeeklySummaries(SUNDAY + 2 * HOUR);
  assert.equal(new Set(to()).size, 10);
  assert.equal(emails.length, 10);
});

test("emails still go out if the sending limits can't be read", async () => {
  limits = null;
  addHome(household({ members: household().members.slice(0, 1) }));
  assert.equal((await sendWeeklySummaries(SUNDAY)).sent, 1);
});

test("an owner on their own gets a link to invite someone", async () => {
  const [owner, maya] = household().members;
  const inviteIn = () => emails.map((e) => e.text.includes("Invite them: https://x.test/#/family"));
  addHome(household({ members: [owner] }));
  await sendWeeklySummaries(SUNDAY);
  assert.deepEqual(inviteIn(), [true]);
  assert.match(emails[0].text, /You're the only one who gets alerts from Mom's door\./);

  emails = [];
  addHome(household({ members: [owner, maya] }));
  await sendWeeklySummaries(SUNDAY + 7 * 24 * HOUR);
  assert.deepEqual(inviteIn(), [false, false]);
});
