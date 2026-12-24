// Every screen and the states people see it in, with made-up data. `api` maps
// "METHOD /path" to a body, or to { status, body } for an error. `act` gets the
// screen into its state once it has loaded.

const NOW = Date.now();
const DAY = 24 * 60 * 60 * 1000;
const error = (status, code) => ({ status, body: { error: code } });
const waits = "waits"; // the server never answers

const camera = (id, name, changes) => ({ id, name, online: true, isMultiCamera: false, components: [], imageUrl: null, ...changes });
const devices = {
  devices: [
    camera("d1", "Front Door"),
    camera("d2", "Back Yard", { online: false }),
    camera("d3", "Driveway", {
      isMultiCamera: true,
      components: [{ componentId: 0, name: "Left" }, { componentId: 1, name: "Right" }],
    }),
  ],
};
const plan = (state, days, paused = false) => ({ state, until: days && new Date(NOW + days * DAY).toISOString(), paused });
const noPlan = { "GET /api/subscription": plan("NONE", null, true) };
const household = {
  doorbells: [{ id: "d1", name: "Front Door" }],
  parent: { name: "Rose", nickname: "Mom", phone: "+12025550143" },
  timeZone: "America/New_York",
  you: { name: "Priya", pronoun: "she", email: "priya@example.com", emailAlerts: true },
  notifyLink: "/#/notify?t=owner",
  pausedUntil: null,
};
const home = {
  parent: "Mom", timeZone: "America/New_York", doorbells: household.doorbells, pausedUntil: null,
  notifyLink: "/#/notify?t=owner", reachable: true,
  today: [
    { time: "9:41 AM", rings: 1, isTest: false, outcome: "Expected: Home aide" },
    { time: "2:14 PM", rings: 2, isTest: true, outcome: "Priya answered: OK to open" },
  ],
  next: { label: "Plumber", startsAt: NOW + DAY },
  steps: { notifications: true, family: false, visitors: true, test: false },
  testRing: { waitingUntil: null, arrivedAt: null, result: null, ownersTurn: "first" },
};
const homeWith = (changes) => ({ "GET /api/home": { home: { ...home, ...changes } } });
const setupDevices = {
  doorbells: [
    { id: "d1", name: "Front Door", online: true, timeZone: "America/New_York" },
    { id: "d4", name: "Side Door", online: false, timeZone: null },
  ],
  others: [{ id: "d2", name: "Back Yard", reason: "no_button" }, { id: "d5", name: "Garage", reason: "encrypted" }],
};
const settings = {
  email: "maya@example.com", pendingEmail: "maya.new@example.com",
  emailAlerts: true, expectedAlerts: false, weeklySummary: true, ownEmail: true,
};
const member = (id, name, changes) => ({
  id, name, isOwner: false, devices: 1, email: `${id}@example.com`, emailAlerts: true,
  expectedAlerts: false, weeklySummary: true, link: `/#/notify?t=${id}`, ...changes,
});
const family = {
  parent: "Mom", alertEveryone: false, maxMembers: 5,
  members: [member("owner", "Priya", { isOwner: true }), member("maya", "Maya"), member("leo", "Leo", { email: null, devices: 0 })],
  invites: [
    { id: "i1", name: "Sam", email: "sam@example.com", expired: false, link: "/#/join?t=sam" },
    { id: "i2", name: "Ana", email: null, expired: true, link: null },
  ],
};
const visitors = {
  parent: "Mom", timeZone: "America/New_York", today: "2027-01-12", pausedUntil: null,
  quietHours: { start: "21:00", end: "07:00" },
  windows: [
    { id: "w1", label: "Home aide", type: "weekly", days: [1, 2, 3, 4, 5], start: "09:30", end: "10:30", note: "Uses the side door" },
    { id: "w2", label: "Plumber", type: "once", date: "2027-01-24", start: "22:00", end: "01:00" },
  ],
};
const visit = {
  parent: "Mom", time: "2:14 PM", rings: 2, windowLabel: null, answer: null, closed: false, parentHears: false,
  phone: "+12025550143", photo: { status: "none" },
  history: [{ time: "2:14 PM", text: "Someone rang the doorbell" }, { time: "2:14 PM", text: "Priya was alerted" }],
};
const photoSettings = { photoDays: 30, photosUnfinished: false, notifyLink: "/#/notify?t=owner" };
const PHOTO = "data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='640' height='360'/%3E";
const pastVisit = (hours, changes) => ({
  at: NOW - hours * 60 * 60 * 1000, doorbell: null, rings: 1, isTest: false, outcome: "Nobody answered", photo: null, photoDeleted: false, watchedBy: [], ...changes,
});
const pastVisits = {
  parent: "Mom", timeZone: "America/New_York", photoDays: 7, next: "1#a",
  visits: [
    pastVisit(2, { rings: 3, isTest: true, doorbell: "Front Door", outcome: "Priya answered: OK to open", watchedBy: ["Maya", "Leo"], photo: PHOTO }),
    pastVisit(30),
    pastVisit(200, { outcome: "Expected: Home aide", photoDeleted: true }),
  ],
};
const invite = { parent: "Mom", invitedBy: "Priya", name: "Sam", email: "sam@example.com" };
const echo = {
  messages: [
    { id: "1", to: "Maya", at: NOW, text: "Someone's at Rose's door. /#/visit?t=abc" },
    { id: "2", to: "parent", at: NOW, text: "Someone is at the door. Please wait." },
  ],
  phones: [{ name: "Maya", link: "/#/notify?t=maya" }, { name: "Leo", link: "/#/notify?t=leo" }],
  email: "maya@example.com",
};

export const defaults = {
  "GET /api/session": { authenticated: true },
  "GET /api/devices": devices,
  "GET /api/subscription": plan("TRIAL", 5),
  "GET /api/home": { home },
  "PUT /api/home/test-ring": { home: { ...home, testRing: { ...home.testRing, waitingUntil: NOW + DAY } } },
  "GET /api/household": { household },
  "GET /api/settings": { settings: photoSettings },
  "PUT /api/settings/photos": { settings: { ...photoSettings, photoDays: 7 } },
  "GET /api/past-visits": pastVisits,
  "DELETE /api/account": { status: 200, body: { status: "deleted", reference: "KTRW-4N7P" } },
  "POST /api/auth/logout": {},
  "POST /api/auth/logout-everywhere": {},
  "GET /api/household/devices": setupDevices,
  "PUT /api/household": { household },
  "GET /api/family": family,
  "PUT /api/family": family,
  "PUT /api/family/members/maya": family,
  "DELETE /api/family/members/maya": { ...family, members: family.members.filter((m) => m.id !== "maya") },
  "DELETE /api/member": { status: 200, body: { status: "left" } },
  "POST /api/family/invites": { ...family, invited: { id: "i1", emailed: false } },
  "GET /api/visitors": visitors,
  "PUT /api/visitors/snooze": { ...visitors, pausedUntil: NOW + DAY },
  "GET /api/visit": visit,
  "POST /api/visit/answer": { ...visit, answer: { byYou: true, by: "Maya", label: "OK to open" } },
  "GET /api/notifications": { member: "Maya", parent: "Mom", publicKey: "key", on: false, settings },
  "PUT /api/member/settings": settings,
  "POST /api/member/email": { ...settings, confirmationSent: true },
  "GET /api/invite": invite,
  "POST /api/confirm-email": { parent: "Mom" },
  "POST /api/stop-summary": { status: 200, body: { status: "stopped" } },
  "GET /api/test/echo": echo,
  "POST /api/test/household": {},
  "POST /api/auth/send-code": {},
  "POST /api/link": { email: "priya@example.com" },
  "POST /api/devices/d1/stream": error(503, "unavailable"),
  "POST /api/devices/d3/stream": waits,
  "POST /api/visit/stream": error(503, "offline"),
};

const signedOut = { "GET /api/session": error(401, "signed_out") };
const button = (page, name) => page.getByRole("button", { name, exact: true });
const startVideo = (page) => button(page, "Start all video").click();

export const screens = [
  { name: "sign in", path: "/", api: signedOut, heading: "Help your parent answer the door safely" },
  { name: "offline", path: "/", api: { "GET /api/session": error(503, "unavailable") }, heading: "Can't reach DoorCheck" },
  {
    name: "sign in, wrong email", path: "/", heading: "Sign in",
    api: { ...signedOut, "POST /api/auth/send-code": error(500, "send_failed") },
    async act(page) {
      await page.fill("#email", "priya@example.com");
      await button(page, "Send code").click();
      await page.getByText("We couldn't send your sign-in code").waitFor();
    },
  },
  {
    name: "sign-in code", path: "/", heading: "Sign in",
    api: { ...signedOut, "POST /api/auth/verify-code": error(401, "code_incorrect") },
    async act(page) {
      await page.fill("#email", "priya@example.com");
      await button(page, "Send code").click();
      await page.fill("#code", " 123456 ");
      await button(page, "Verify & sign in").click();
      await page.getByText("That code doesn't match").waitFor();
    },
  },
  { name: "dashboard", path: "/", ready: "text=Video is off", heading: "Home" },
  {
    name: "dashboard, live view not available", path: "/", ready: "text=Video is off", heading: "Home",
    async act(page) {
      await startVideo(page);
      await page.getByText("Live view isn't available").first().waitFor();
    },
  },
  {
    name: "dashboard menu", path: "/", ready: "text=Video is off", heading: "Home",
    act: (page) => button(page, "Menu").click(),
  },
  {
    name: "dashboard, live and frozen video", path: "/", ready: "text=Video is off", heading: "Home",
    act: (page) =>
      page.evaluate(() => {
        const [live, frozen] = document.querySelectorAll('.tile:not([data-state="offline"])');
        live.dataset.state = "live";
        live.querySelector(".tile-overlay").hidden = true;
        live.querySelector(".live-badge").hidden = false;
        frozen.querySelector(".still-badge").hidden = false;
        frozen.querySelector(".tile-msg").textContent = "";
        frozen.querySelector(".tile-overlay").hidden = false;
      }),
  },
  { name: "dashboard, paused", path: "/", heading: "Home", ready: "text=Video is off", api: homeWith({ pausedUntil: NOW + DAY }) },
  {
    name: "dashboard, no plan", path: "/", heading: "Home", ready: "text=Video is off",
    api: { ...noPlan, "POST /api/devices/d1/stream": error(402, "plan_required") },
    async act(page) {
      await startVideo(page);
      await page.getByText("There's no live video while").first().waitFor();
      await page.getByText("DoorCheck is paused, so nobody").waitFor();
      await button(page, "Menu").click();
      await page.getByText("No subscription or free trial").waitFor();
    },
  },
  {
    name: "dashboard, paid", path: "/", heading: "Home", ready: "text=Video is off", api: { "GET /api/subscription": plan("PAID", 20) },
    async act(page) {
      await button(page, "Menu").click();
      await page.getByText("Paid through ").first().waitFor();
    },
  },
  {
    name: "dashboard, free access", path: "/", heading: "Home", ready: "text=Video is off", api: { "GET /api/subscription": plan("NONE") },
    async act(page) {
      await button(page, "Menu").click();
      await page.getByText("No plan needed right now").waitFor();
    },
  },
  ...["TRIAL_ENDED", "PAID_ENDED"].map((state) => ({
    name: `dashboard, ${state === "PAID_ENDED" ? "plan" : "trial"} cut short`, path: "/", heading: "Home", ready: "text=Video is off",
    api: { "GET /api/subscription": plan(state, 5, true), "POST /api/devices/d1/stream": error(402, "plan_required") },
    async act(page) {
      await button(page, "Menu").click();
      await page.getByText(/^Your (plan|free trial) has ended$/).waitFor(); // not a date in the future
    },
  })),
  { name: "setup, no plan", path: "/#/setup", heading: "Household details", ready: "text=DoorCheck is paused, so nobody", api: noPlan },
  { name: "family, no plan", path: "/#/family", heading: "Family", ready: "text=DoorCheck is paused, so nobody", api: noPlan },
  { name: "visitors, different home", path: "/#/visitors", heading: "Visitors", ready: "text=Your plan is for a different home", api: { "GET /api/subscription": plan("OTHER_HOME", 20, true) } },
  { name: "door card, no plan", path: "/#/door-card", heading: "Door card", ready: "text=DoorCheck is paused, so nobody", api: noPlan },
  { name: "dashboard, not set up", path: "/", heading: "Home", ready: "text=Video is off", api: { "GET /api/home": { home: null } } },
  { name: "dashboard, no cameras", path: "/", heading: "Home", ready: "text=No Ring devices", api: { "GET /api/devices": { devices: [] } } },
  { name: "dashboard, Ring link ended", path: "/", heading: "Home", ready: "text=Reconnect DoorCheck", api: { "GET /api/devices": error(409, "relink_required") } },
  { name: "dashboard, error", path: "/", heading: "Home", ready: "text=Couldn't load your cameras", api: { "GET /api/devices": error(500, "failed") } },
  { name: "dashboard, everything wrong", path: "/", heading: "Home", ready: "text=Back Yard has been offline since", api: { ...homeWith({ pausedUntil: NOW + DAY, reachable: false, doorbells: [{ id: "d2", name: "Back Yard", offlineSince: NOW - DAY }, { id: "gone", name: "Side Door" }] }) } },
  { name: "dashboard, ready", path: "/", heading: "Home", ready: "text=DoorCheck is ready", api: homeWith({ today: [], next: null, steps: { ...home.steps, test: true } }) },
  { name: "dashboard, new doorbell", path: "/", heading: "Home", ready: "text=Driveway is new", api: homeWith({ newDoorbells: [{ id: "d3", name: "Driveway" }, { id: "gone", name: "Side Door" }] }) },
  { name: "dashboard, visits not loaded", path: "/", heading: "Home", ready: "text=We couldn't load today's visits", api: { "GET /api/home": error(500, "server_error") } },
  { name: "test ring", path: "/#/test-ring", heading: "Test ring", ready: "text=Start the test" },
  {
    name: "test ring, waiting", path: "/#/test-ring", heading: "Test ring", ready: "text=Start the test",
    async act(page) {
      await button(page, "Start the test").click();
      await page.getByText("We're waiting for it.").waitFor();
    },
  },
  { name: "test ring, no plan", path: "/#/test-ring", heading: "Test ring", ready: "text=A test can't work right now", api: { "GET /api/subscription": { state: "NONE", until: null, paused: true } } },
  { name: "test ring, not set up", path: "/#/test-ring", heading: "Test ring", ready: "text=Finish setup", api: { "GET /api/home": { home: null } } },
  { name: "introduction", path: "/", firstTime: true, ready: "#tutorialTitle", heading: "Home", dialog: true },
  { name: "linked", path: "/#/link?nonce=n&time=1", ready: "text=Set up DoorCheck", heading: "Account linked", api: { "GET /api/home": { home: null } } },
  {
    name: "linked, then setup", path: "/#/link?nonce=n&time=1", ready: "text=Set up DoorCheck", heading: "Household details",
    api: { "GET /api/home": { home: null } },
    async act(page) {
      await button(page, "Set up DoorCheck").click();
      await page.locator("#linkedBanner a").waitFor();
      await page.locator("#setupForm").waitFor();
    },
  },
  { name: "linked, no plan", path: "/#/link?nonce=n&time=1", ready: "text=Subscribe to DoorCheck in the Ring Appstore", heading: "Account linked", api: { ...noPlan, "GET /api/home": { home: null } } },
  { name: "linked, no devices yet", path: "/#/link?nonce=n&time=1", ready: "text=Looking for your devices", heading: "Account linked", api: { "GET /api/home": { home: null }, "GET /api/devices": { devices: [] } } },
  { name: "linked again", path: "/#/link?nonce=n&time=1", ready: "text=Your details are still saved", heading: "Account linked" },
  { name: "link error", path: "/#/link?nonce=n&time=1", ready: "text=We couldn't finish", heading: "Couldn't link your account", api: { "POST /api/link": error(500, "failed") } },
  { name: "link expired", path: "/#/link-expired", heading: "Link expired", api: signedOut },
  { name: "setup", path: "/#/setup", heading: "Household details" },
  {
    name: "setup, problems", path: "/#/setup", heading: "Set up DoorCheck",
    api: {
      "GET /api/household": { household: null },
      "PUT /api/household": { status: 400, body: { error: "invalid", fields: { doorbells: "required", parentName: "required", phone: "invalid", timeZone: "required", yourName: "required" } } },
    },
    async act(page) {
      await page.getByText("Don't see your doorbell?").click();
      await button(page, "Save").click();
      await page.getByText("Pick at least one doorbell.").waitFor();
    },
  },
  {
    name: "setup, saved", path: "/#/setup", heading: "Your details are saved",
    act: (page) => button(page, "Save").click(),
    ready: "#setupForm",
  },
  {
    name: "setup, saved without a plan", path: "/#/setup", heading: "Your details are saved", api: noPlan,
    async act(page) {
      await page.getByText("DoorCheck is paused, so nobody").waitFor();
      await button(page, "Save").click();
      await page.getByText("To start alerts, subscribe").waitFor();
    },
    ready: "#setupForm",
  },
  { name: "setup, no doorbell", path: "/#/setup", heading: "DoorCheck needs a Ring doorbell", api: { "GET /api/household": { household: null }, "GET /api/household/devices": { ...setupDevices, doorbells: [] } } },
  { name: "family", path: "/#/family", ready: "text=Invitations", heading: "Family" },
  {
    name: "family, invite problem", path: "/#/family", ready: "#inviteName", heading: "Family",
    api: { "GET /api/family": { ...family, invites: [] } },
    act: (page) => button(page, "Create invitation").click(),
  },
  { name: "family, removing someone", path: "/#/family", ready: "text=Invitations", heading: "Remove Maya?", act: (page) => button(page, "Remove, Maya").click() },
  { name: "family, not set up", path: "/#/family", ready: "text=Finish setup", heading: "Family", api: { "GET /api/family": error(409, "not_set_up") } },
  { name: "visitors", path: "/#/visitors", ready: "text=Home aide", heading: "Visitors" },
  {
    name: "visitors, one time and a problem", path: "/#/visitors", ready: "text=Home aide", heading: "Visitors",
    async act(page) {
      await page.getByText("One time").click();
      await page.fill("#label", "Plumber");
      await button(page, "Add visit").click();
      await page.getByText("Pick a date.").waitFor();
    },
  },
  { name: "visitors, paused", path: "/#/visitors", ready: "text=Turn alerts back on", heading: "Visitors", api: { "GET /api/visitors": { ...visitors, windows: [], pausedUntil: NOW + DAY } } },
  { name: "visitors, error", path: "/#/visitors", ready: "text=Try again", heading: "Visitors", api: { "GET /api/visitors": error(500, "failed") } },
  { name: "door card", path: "/#/door-card", ready: ".door-card", heading: "Door card" },
  {
    name: "door card, wrong number", path: "/#/door-card", ready: ".door-card", heading: "Door card",
    async act(page) {
      await page.fill("#phone0", "123");
      await button(page, "Print or save as PDF").click();
    },
  },
  { name: "settings", path: "/#/settings", heading: "Settings", ready: "text=How long should" },
  { name: "settings, saved as 7 days", path: "/#/settings", heading: "Settings", ready: "text=How long should", api: { "GET /api/settings": { settings: { ...photoSettings, photoDays: 7 } } } },
  { name: "settings, change unfinished", path: "/#/settings", heading: "Settings", ready: "text=The last change didn't finish", api: { "GET /api/settings": { settings: { ...photoSettings, photosUnfinished: true } } } },
  {
    name: "settings, share", path: "/#/settings", heading: "Settings", ready: "text=Tell a friend",
    api: { "GET /api/settings": { settings: { ...photoSettings, shareUrl: "https://ring.example/doorcheck" } } },
    async act(page) {
      await page.evaluate(() => {
        Object.defineProperty(navigator, "share", { value: undefined, configurable: true });
        Object.defineProperty(navigator, "clipboard", { value: undefined, configurable: true });
      });
      await button(page, "Share DoorCheck").click();
      await page.getByText("Copy this link:").waitFor();
    },
  },
  { name: "settings, not set up", path: "/#/settings", heading: "Settings", ready: "text=Set up DoorCheck", api: { "GET /api/settings": { settings: null } } },
  { name: "settings, not loaded", path: "/#/settings", heading: "Settings", ready: "text=We couldn't load your settings", api: { "GET /api/settings": error(500, "server_error") } },
  {
    name: "settings, keep for 7 days", path: "/#/settings", heading: "Keep photos for 7 days?", ready: "text=How long should",
    async act(page) {
      await page.getByText("7 days", { exact: true }).click();
      await button(page, "Save").click();
    },
  },
  {
    name: "settings, photos not changed", path: "/#/settings", heading: "Keep photos for 7 days?", ready: "text=How long should",
    api: { "PUT /api/settings/photos": error(503, "photos_unfinished") },
    async act(page) {
      await page.getByText("7 days", { exact: true }).click();
      await button(page, "Save").click();
      await button(page, "Delete older photos").click();
      await page.getByText("We couldn't finish changing your photos").waitFor();
    },
  },
  { name: "settings, sign out everywhere", path: "/#/settings", heading: "Sign out on all devices?", ready: "text=How long should", act: (page) => button(page, "Sign out on all devices").click() },
  { name: "settings, delete account", path: "/#/settings", heading: "Delete your account?", ready: "text=How long should", act: (page) => button(page, "Delete my account and data").click() },
  {
    name: "settings, account deleted", path: "/#/settings", heading: "Your account is deleted", ready: "text=How long should",
    async act(page) {
      await button(page, "Delete my account and data").click();
      await button(page, "Delete everything").click();
    },
  },
  { name: "past visits", path: "/#/past-visits", heading: "Past visits", ready: "text=Show older visits" },
  { name: "past visits, no photos", path: "/#/past-visits", heading: "Past visits", ready: "text=Your latest visits have no photo", api: { "GET /api/past-visits": { ...pastVisits, visits: [pastVisit(2), pastVisit(30)] } } },
  { name: "past visits, none", path: "/#/past-visits", heading: "Past visits", ready: "text=hasn't heard any rings", api: { "GET /api/past-visits": { ...pastVisits, visits: [], next: null } } },
  { name: "past visits, not set up", path: "/#/past-visits", heading: "Past visits", ready: "text=Finish setup", api: { "GET /api/past-visits": { visits: null } } },
  { name: "past visits, not loaded", path: "/#/past-visits", heading: "Past visits", ready: "text=We couldn't load your visits", api: { "GET /api/past-visits": error(500, "server_error") } },
  { name: "visit", path: "/#/visit?t=x", ready: "text=OK to open", heading: "Someone's at Mom's door" },
  {
    name: "visit, no live view", path: "/#/visit?t=x", ready: "text=OK to open", heading: "Someone's at Mom's door",
    async act(page) {
      await button(page, "Watch live").click();
      await button(page, "Try again").waitFor();
    },
  },
  { name: "visit, answered", path: "/#/visit?t=x", heading: "Someone's at Mom's door", ready: "text=OK to open", act: (page) => button(page, "OK to open").click() },
  { name: "visit, answer not sent", path: "/#/visit?t=x", heading: "Someone's at Mom's door", ready: "text=OK to open", api: { "POST /api/visit/answer": error(500, "failed") }, act: (page) => button(page, "Don't open").click() },
  { name: "visit, answered by an owner on their own", path: "/#/visit?t=x", ready: "text=Invite someone who can help", heading: "Someone's at Mom's door", api: { "GET /api/visit": { ...visit, closed: true, suggestInvite: true } } },
  { name: "visit, someone is calling", path: "/#/visit?t=x", ready: "text=Priya started calling Mom", heading: "Someone's at Mom's door", api: { "GET /api/visit": { ...visit, calling: { by: "Priya", time: "2:15 PM" } } } },
  { name: "visit, test", path: "/#/visit?t=x", ready: "text=the test Priya started", heading: "Someone's at Mom's door", api: { "GET /api/visit": { ...visit, testBy: "Priya" } } },
  { name: "visit, expired while open", path: "/#/visit?t=x", heading: "Link expired", ready: "text=OK to open", api: { "POST /api/visit/answer": error(401, "expired") }, act: async (page) => { await button(page, "OK to open").click(); await page.getByText("Link expired").waitFor(); } },
  { name: "visit, link expired", path: "/#/visit?t=x", heading: "Link expired", api: { "GET /api/visit": error(401, "expired") } },
  { name: "notifications", path: "/#/notify?t=x&back", ready: "text=Other alert settings", heading: /^(Hi Maya|Notifications)/ },
  { name: "notifications, no plan", path: "/#/notify?t=x", ready: "text=there's no active plan", heading: /^(Hi Maya|Notifications)/, api: { "GET /api/notifications": { member: "Maya", parent: "Mom", publicKey: "key", on: false, settings, noPlan: true } } },
  { name: "notifications, on elsewhere", path: "/#/notify?t=x", ready: "text=in 2 other browsers", heading: /^(Hi Maya|Notifications)/, api: { "GET /api/notifications": { member: "Maya", parent: "Mom", publicKey: "key", on: false, others: 2, settings } } },
  { name: "notifications, leaving", path: "/#/notify?t=x", ready: "text=Other alert settings", heading: "Leave this family?", act: (page) => button(page, "Leave this family").click() },
  { name: "notifications, link expired", path: "/#/notify?t=x", heading: "Link expired", api: { "GET /api/notifications": error(401, "expired") } },
  { name: "join", path: "/#/join?t=x", heading: "Help look out for Mom" },
  { name: "join, problem", path: "/#/join?t=x", ready: "#joinName", heading: "Help look out for Mom", async act(page) { await page.fill("#joinName", ""); await button(page, "Join").click(); } },
  { name: "join, used", path: "/#/join?t=x", heading: "This invitation can't be used", api: { "GET /api/invite": error(404, "not_found") } },
  { name: "stop summary emails", path: "/#/stop-summary?t=x", heading: "Stop summary emails" },
  { name: "summary emails stopped", path: "/#/stop-summary?t=x", ready: "#stop", heading: "Summary emails are off", act: (page) => button(page, "Stop summary emails").click() },
  { name: "stop summary emails, old link", path: "/#/stop-summary?t=x", ready: "#stop", heading: "This link no longer works", api: { "POST /api/stop-summary": error(401, "link_expired") }, act: (page) => button(page, "Stop summary emails").click() },
  { name: "confirm email", path: "/#/confirm-email?t=x", heading: "Confirm your email" },
  { name: "email confirmed", path: "/#/confirm-email?t=x", ready: "#confirm", heading: "Your email is confirmed", act: (page) => button(page, "Confirm my email").click() },
  { name: "test doorbell", path: "/#/test/echo", ready: "text=The Echo says", heading: /./ },
  { name: "landing page", path: "/about", ready: "#bell", heading: "When Mom's doorbell rings, you can look too" },
  { name: "landing page, alert", path: "/about", ready: "#bell", heading: "When Mom's doorbell rings, you can look too", act: (page) => page.click("#bell") },
  { name: "landing page, answered", path: "/about", ready: "#bell", heading: "When Mom's doorbell rings, you can look too", async act(page) { await page.click("#bell"); await button(page, "OK to open").click(); } },
  { name: "landing page, joined", path: "/about?joined", ready: "text=You're on the list", heading: "Be there when it's ready" },
  { name: "landing page, wrong email", path: "/about", ready: "#bell", heading: "Be there when it's ready", async act(page) { await page.fill("#email", "sam@example"); await button(page, "Tell me when it's ready").click(); await page.getByText("Check your email address").waitFor(); } },
  { name: "privacy", path: "/privacy", heading: /./ },
  { name: "terms", path: "/terms", heading: /./ },
  { name: "support", path: "/support", heading: /./ },
];
