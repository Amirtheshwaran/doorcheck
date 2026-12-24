import { after, before, describe, test } from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { readFileSync } from "node:fs";
import { availableParallelism } from "node:os";
import express from "express";
import { chromium } from "playwright-core";
import { landingRouter } from "../../backend/src/routes/landing.js";
import { policiesRouter } from "../../backend/src/routes/policies.js";
import { safetyHeaders } from "../../backend/src/webSafety.js";
import { defaults, screens } from "./screens.js";

// Opens the built app in Chrome with made-up data and checks every screen
// against docs/PRODUCT_SPEC.md 4.13. Run `npm run build` first.

const AXE = readFileSync(createRequire(import.meta.url).resolve("axe-core/axe.min.js"), "utf8");
const PHONE = { width: 375, height: 812 };
const DESKTOP = { width: 1280, height: 900 };
const ZOOMED = { width: 320, height: 640 }; // a 1280px window at 400%

const AT_ONCE = { concurrency: Math.min(8, availableParallelism()) };

let browser;
let server;
let origin;

before(async () => {
  const app = express();
  app.use(safetyHeaders); // so a page that breaks the content policy fails here
  app.use(policiesRouter({ supportEmail: "help@example.com" }));
  app.use(landingRouter({ supportEmail: "help@example.com" }));
  app.use(express.static(new URL("../dist", import.meta.url).pathname.replace(/^\/([A-Z]:)/, "$1")));
  server = await new Promise((resolve) => {
    const listening = app.listen(0, "127.0.0.1", () => resolve(listening));
  });
  origin = `http://127.0.0.1:${server.address().port}`;
  browser = await chromium.launch({ channel: "chrome" });
});
after(async () => {
  await browser?.close();
  server?.close();
});

/** Open a screen the way a person would, then hand the page to `check`. */
async function open(screen, viewport, check) {
  const context = await browser.newContext({ viewport, reducedMotion: "reduce" });
  const page = await context.newPage();
  const crashes = [];
  page.on("pageerror", (err) => crashes.push(err.message));
  try {
    if (!screen.firstTime) await page.addInitScript(() => localStorage.setItem("doorcheck.tutorialSeen", "1"));
    await page.route("**/api/**", async (route) => {
      if (screen.slowStream && route.request().url().endsWith("/stream")) await screen.slowStream;
      const key = `${route.request().method()} ${new URL(route.request().url()).pathname}`;
      const answer = { ...defaults, ...screen.api }[key];
      if (answer === "waits") return undefined;
      if (answer === undefined) return route.fulfill({ status: 404, json: { error: "not_found" } });
      return route.fulfill(answer.status ? { status: answer.status, json: answer.body } : { json: answer });
    });
    await screen.before?.(page);
    await page.goto(origin + screen.path);
    await page.locator(screen.ready ?? "h2").first().waitFor();
    await screen.act?.(page);
    await page.getByRole("heading", { name: screen.heading, includeHidden: true }).first().waitFor({ state: "attached" });
    await page.waitForTimeout(150);
    const result = await check(page);
    assert.deepEqual(crashes, [], "the page threw an error");
    return result;
  } finally {
    await context.close();
  }
}

const describeElement = `(el) => el.tagName.toLowerCase() + (el.id ? "#" + el.id : el.classList.length ? "." + [...el.classList].join(".") : "") + " " + JSON.stringify((el.getAttribute("aria-label") || el.textContent || "").trim().replace(/\\s+/g, " ").slice(0, 40))`;
const inPage = (page, fn, ...args) => page.evaluate(`(${fn})(${[describeElement, ...args.map((a) => JSON.stringify(a))].join(",")})`);

/** The same check with the phone or computer set to dark. */
async function dark(page) {
  await page.emulateMedia({ colorScheme: "dark" });
  const problems = await axe(page);
  await page.emulateMedia({ colorScheme: "light" });
  return problems.map((p) => `dark: ${p}`);
}

/** Everything axe reports, whatever its impact. */
async function axe(page) {
  await page.evaluate(AXE);
  const { violations } = await page.evaluate(() =>
    window.axe.run(document, {
      runOnly: ["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa", "best-practice"],
    })
  );
  return violations.flatMap((v) => v.nodes.map((n) => `axe ${v.impact} ${v.id}: ${n.target.join(" ")}`));
}

/** Text under 18px and controls under 44 by 44px. Links inside a sentence are exempt. */
const sizes = (page) =>
  inPage(page, (describeElement) => {
    const found = [];
    const visible = (el) => el.checkVisibility({ visibilityProperty: true }) && el.getClientRects().length;
    const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
    const small = new Set();
    while (walker.nextNode()) {
      const el = walker.currentNode.parentElement;
      if (!walker.currentNode.data.trim() || !visible(el) || el.closest("script, style, option, .door-card")) continue;
      if (parseFloat(getComputedStyle(el).fontSize) < 18) small.add(el);
    }
    for (const el of small) found.push(`text ${getComputedStyle(el).fontSize}: ${describeElement(el)}`);
    for (const el of document.querySelectorAll("a[href], button, input, select, summary")) {
      if (!visible(el)) continue;
      if (el.matches("a") && getComputedStyle(el).display === "inline" && el.closest("p, li, .updated")) continue;
      const { width, height } = (el.closest("label") ?? el).getBoundingClientRect();
      if (width < 43.9 || height < 43.9) found.push(`target ${Math.round(width)}x${Math.round(height)}: ${describeElement(el)}`);
    }
    return found;
  });

/** Sideways scrolling, and text cut off by its box. */
const reflow = (page) =>
  inPage(page, (describeElement) => {
    const found = [];
    const { scrollWidth, clientWidth } = document.scrollingElement;
    if (scrollWidth > clientWidth) found.push(`scrolls sideways: ${scrollWidth} in ${clientWidth}`);
    for (const el of document.body.querySelectorAll("*")) {
      if (!el.checkVisibility() || el.closest(".door-card, .sr-only") || !el.innerText?.trim()) continue;
      const style = getComputedStyle(el);
      const cut = (style.overflowX === "hidden" && el.scrollWidth > el.clientWidth + 1) || (style.overflowY === "hidden" && el.scrollHeight > el.clientHeight + 1);
      if (cut) found.push(`text cut off: ${describeElement(el)}`);
    }
    return found;
  });

/** The same page for someone who set their browser's text to twice the normal size, in a wide font: phones don't all have the same one. */
async function bigText(page) {
  const browserSettings = await page.context().newCDPSession(page);
  await browserSettings.send("Page.setFontSizes", { fontSizes: { standard: 32 } });
  await page.addStyleTag({ content: "* { font-family: Verdana, 'DejaVu Sans', sans-serif !important; }" });
  const small = await inPage(page, (describeElement) => {
    const found = new Set();
    const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
    while (walker.nextNode()) {
      const el = walker.currentNode.parentElement;
      if (!walker.currentNode.data.trim() || !el.checkVisibility({ visibilityProperty: true }) || el.closest("script, style, option, .door-card")) continue;
      if (parseFloat(getComputedStyle(el).fontSize) < 36) found.add(`text stayed at ${getComputedStyle(el).fontSize}: ${describeElement(el)}`);
    }
    return [...found];
  });
  const problems = [...small, ...(await reflow(page))];
  return problems.map((p) => `big text: ${p}`);
}

/** Tab through the page: every control must be reached, and show that it has the focus. */
async function keyboard(page) {
  await page.evaluate(() => {
    const visible = (el) => el.checkVisibility({ visibilityProperty: true }) && el.getClientRects().length;
    const inside = document.querySelector("dialog[open], [aria-modal=true]") ?? document;
    window.toReach = new Set(
      [...inside.querySelectorAll("a[href], button, input, select, summary")].filter((el) => visible(el) && !el.disabled && !(el.type === "radio" && !el.checked))
    );
    window.outside = [];
    window.unseen = new Set();
    window.modal = inside !== document && inside;
    window.presses = window.toReach.size * 6 + 10; // dates and times take several presses each
  });
  const presses = await page.evaluate(() => window.presses);
  for (let i = 0; i < presses; i += 1) {
    await page.keyboard.press("Tab");
    const done = await page.evaluate(() => {
      const el = document.activeElement;
      if (el === document.body) return false;
      if (window.modal && !window.modal.contains(el)) window.outside.push(el);
      const { outlineStyle, outlineWidth, opacity } = getComputedStyle(el);
      if (outlineStyle === "none" || parseFloat(outlineWidth) < 2 || opacity === "0") window.unseen.add(el);
      window.toReach.delete(el);
      return !window.modal && !window.toReach.size;
    });
    if (done) break;
  }
  return inPage(page, (describeElement) => [
    // A camera's fullscreen button goes away if its video fails in the meantime.
    ...[...window.toReach].filter((el) => el.checkVisibility()).map((el) => `Tab can't reach: ${describeElement(el)}`),
    ...[...window.unseen].map((el) => `no visible focus: ${describeElement(el)}`),
    ...[...new Set(window.outside)].map((el) => `focus leaves the dialog: ${describeElement(el)}`),
  ]);
}

/** Each screen's tab title says which screen it is. */
async function title(page) {
  const text = await page.title();
  return / - DoorCheck$/.test(text) ? [] : [`title: ${JSON.stringify(text)}`];
}

const screen = (name, changes) => ({ ...screens.find((s) => s.name === name), ...changes });
const focused = (page) =>
  page.evaluate(() => {
    const el = document.activeElement;
    return el === document.body ? "nothing" : el.id || el.getAttribute("aria-label") || el.textContent.trim();
  });

describe("where the keyboard focus goes", AT_ONCE, () => {
  test("to the new page's heading, from page to page", () =>
    open(screen("dashboard menu"), DESKTOP, async (page) => {
      await page.getByRole("button", { name: "Family", exact: true }).press("Enter");
      await page.locator("#inviteName").waitFor();
      assert.equal(await focused(page), "Family");
      await page.getByRole("link", { name: "Home", exact: true }).press("Enter");
      await page.locator("#menu").waitFor();
      assert.equal(await focused(page), "Home");
    }));

  test("to the result, after an answer", async () => {
    const start = { act: (page) => page.getByRole("button", { name: "OK to open" }).press("Enter") };
    await open(screen("visit", start), PHONE, async (page) => {
      await page.getByText("You answered").waitFor();
      assert.equal(await focused(page), "visit");
    });
    await open(screen("visit, answer not sent", start), PHONE, async (page) => {
      await page.getByText("Your answer wasn't sent").waitFor();
      assert.equal(await focused(page), "OK to open");
    });
  });

  test("back to the menu button, when the menu or the introduction closes", () =>
    open(screen("dashboard menu"), DESKTOP, async (page) => {
      await page.keyboard.press("Escape");
      assert.equal(await page.locator("#menuPanel").isVisible(), false);
      assert.equal(await focused(page), "menuBtn");
      await page.keyboard.press("Enter");
      await page.getByRole("button", { name: "How this works" }).press("Enter");
      assert.equal(await focused(page), "tutorialTitle");
      await page.keyboard.press("Escape");
      assert.equal(await page.locator("dialog").count(), 0);
      assert.equal(await focused(page), "menuBtn");
    }));

  test("to the camera picked in the menu", () =>
    open(screen("dashboard menu"), DESKTOP, async (page) => {
      await page.getByRole("button", { name: "Back Yard offline" }).press("Enter");
      assert.equal(await page.locator("#menuPanel").isVisible(), false);
      assert.match(await focused(page), /^Back Yard/);
    }));

  test("to the notification page, from the Family page", () =>
    open(screen("family"), DESKTOP, async (page) => {
      await page.getByRole("link", { name: "Notifications on this device" }).press("Enter");
      await page.locator("#setup").waitFor();
      assert.equal(await focused(page), "setup");
    }));

  test("to the field, after a sign-in problem", async () => {
    await open(screen("sign in, wrong email"), PHONE, async (page) => assert.equal(await focused(page), "email"));
    await open(screen("sign-in code"), PHONE, async (page) => assert.equal(await focused(page), "code"));
  });
});

test("devices that Ring lists late still show up after linking", () =>
  open(screen("linked, no devices yet"), PHONE, async (page) => {
    await page.route("**/api/devices", (route) => route.fulfill({ json: defaults["GET /api/devices"] }));
    await page.locator("#linkedDevices").getByText("Front Door").waitFor();
    assert.equal(await page.getByText("Looking for your devices").count(), 0);
  }));

for (const [next, heading] of [["Set up DoorCheck", "Household details"], ["Go to Home", "Home"]]) {
  test(`the introduction shows once after linking: ${next}`, () =>
    open({ ...screen("linked"), firstTime: true }, PHONE, async (page) => {
      await page.getByRole("button", { name: next }).click();
      await page.locator("#tutorialTitle").waitFor();
      await page.getByRole("heading", { name: heading, includeHidden: true }).waitFor({ state: "attached" });
      await page.getByRole("button", { name: "Skip" }).click();
      assert.equal(await page.locator("dialog").count(), 0);
      assert.notEqual(await page.evaluate(() => document.activeElement.tagName), "BODY");
      await page.reload();
      await page.getByRole("heading", { name: heading }).waitFor();
      await page.waitForTimeout(300);
      assert.equal(await page.locator("dialog").count(), 0);
    }));
}

test("the page after linking says it worked and what's connected, once", () =>
  open(screen("linked"), PHONE, async (page) => {
    await page.getByRole("button", { name: "Set up DoorCheck" }).click();
    const banner = page.locator("#linkedBanner");
    await banner.getByText(/Account linked\..*Front Door \(online\).*Back Yard \(offline\)/).waitFor();
    await banner.getByRole("link", { name: "Go to Home" }).click();
    await page.getByRole("heading", { name: "Home" }).waitFor();
    assert.equal(await banner.textContent(), "");
  }));

test("an offline camera is only tried when someone asks", () =>
  open(screen("dashboard"), PHONE, async (page) => {
    const tried = [];
    page.on("request", (r) => r.url().endsWith("/stream") && tried.push(new URL(r.url()).pathname));
    await page.getByRole("button", { name: "Start all video" }).click();
    await page.getByText("Live view isn't available").first().waitFor();
    const offline = page.locator('.tile[data-state="offline"]');
    const label = await offline.getAttribute("aria-label");
    const before = tried.length;
    await offline.getByRole("button", { name: /^Try live video/ }).click();
    const tile = page.locator(`.tile[aria-label="${label}"]`);
    await tile.getByRole("button", { name: /^Reconnect/ }).waitFor();
    assert.equal(tried.length, before + 1);
  }));

test("a camera that never sends video can be stopped, and gives up by itself", () => {
  const all = structuredClone(defaults["GET /api/devices"]);
  for (const d of all.devices) d.online = false;
  return open({ ...screen("dashboard"), ready: "text=Try live video", api: { "GET /api/devices": all } }, PHONE, async (page) => {
    await page.clock.install();
    await page.route("**/stream", () => {}); // never answers
    const tile = page.locator(".tile").first();
    const stop = page.getByRole("button", { name: "Stop all video" });
    assert.equal(await page.locator("#wallToggle").isVisible(), false);
    await tile.getByRole("button", { name: /^Try live video/ }).click();
    await stop.click();
    await tile.getByText("Ring says this camera is offline").waitFor();
    assert.equal(await focused(page), "wallToggle");
    await tile.getByRole("button", { name: /^Try live video/ }).click();
    await tile.getByText("Connecting…").waitFor();
    await page.clock.fastForward(16_000);
    await tile.getByText("Ring says this camera is offline").waitFor();
    await tile.getByRole("button", { name: /^Reconnect/ }).waitFor();
  });
});

test("the introduction after linking survives a failed first try", () =>
  open({ ...screen("linked"), firstTime: true }, PHONE, async (page) => {
    await page.route("**/api/session", (route) => route.fulfill({ status: 503, json: {} }));
    await page.getByRole("button", { name: "Set up DoorCheck" }).click();
    await page.getByText("Can't reach DoorCheck").waitFor();
    assert.equal(await page.locator("#linkedBanner").textContent(), "");
    await page.unroute("**/api/session");
    await page.getByRole("button", { name: "Try again" }).click();
    await page.locator("#tutorialTitle").waitFor();
    await page.locator("#linkedBanner").getByText("Account linked").waitFor();
  }));

test("alert choices made before setup are saved with it", () => {
  const { household } = defaults["GET /api/household"];
  const start = { ...screen("settings, not set up"), api: {
    "GET /api/settings": { settings: null },
    "GET /api/household": { household: null },
    "PUT /api/household": { household },
  } };
  return open(start, PHONE, async (page) => {
    const sent = [];
    page.on("request", (r) => r.url().endsWith("/api/member/settings") && sent.push([r.postDataJSON(), r.headers()["x-member-token"]]));
    await page.getByLabel("Summary email").selectOption("monthly");
    await page.getByText("Quiet notification when").click();
    await page.getByText("Saved in this browser").waitFor();
    await page.reload();
    assert.equal(await page.getByLabel("Summary email").inputValue(), "monthly");
    await page.getByRole("link", { name: "Set up DoorCheck" }).click();
    await page.locator("#setupForm button[type=submit]").click();
    await page.getByText("Your details are saved").waitFor();
    assert.deepEqual(sent, [[{ weeklySummary: "monthly", expectedAlerts: true }, "owner"]]);
    assert.equal(await page.evaluate(() => localStorage.getItem("doorcheck.alertChoices")), null);
  });
});

test("alert choices don't pass to the next person who uses the browser", async () => {
  const keep = (page) => page.addInitScript(() => sessionStorage.getItem("kept") || (localStorage.setItem("doorcheck.alertChoices", '{"emailAlerts":false}'), sessionStorage.setItem("kept", "1")));
  for (const name of ["linked", "sign in"]) {
    await open({ ...screen(name), before: keep }, PHONE, async (page) =>
      assert.equal(await page.evaluate(() => localStorage.getItem("doorcheck.alertChoices")), null, name));
  }
});

test("alert choices that couldn't be saved are mentioned", () =>
  open({ ...screen("setup, saved"), before: (page) => page.addInitScript(() => localStorage.setItem("doorcheck.alertChoices", '{"emailAlerts":false}')), api: { "PUT /api/member/settings": { status: 500, body: {} } } }, PHONE, (page) =>
    page.getByText("We couldn't save the alert choices").waitFor()));

test("no video players on the page until one is started", () =>
  open(screen("dashboard"), DESKTOP, async (page) => {
    assert.equal(await page.locator("video").count(), 0);
    await page.getByRole("button", { name: "Start Front Door" }).click();
    await page.locator("video").waitFor({ state: "attached" });
    assert.equal(await page.locator("video").count(), 1);
    assert.equal(await page.locator("video").evaluate((v) => v.muted && v.autoplay && v.playsInline), true);
  }));

test("video starts only when asked, and all of it can be stopped", () =>
  open(screen("dashboard"), DESKTOP, async (page) => {
    let asked = 0;
    page.on("request", (request) => (asked += request.url().endsWith("/stream") ? 1 : 0));
    await page.waitForTimeout(500);
    assert.equal(asked, 0, "a camera started by itself");
    const off = page.getByText("Video is off");
    const cameras = await off.count();
    await page.getByRole("button", { name: "Start all video" }).click();
    await page.getByText("Live view isn't available").first().waitFor();
    assert.equal(await off.count(), 0);
    await page.getByRole("button", { name: "Stop all video" }).click();
    assert.equal(await off.count(), cameras - 1); // one couldn't start, so it had nothing to stop
  }));

// Stands in for a camera: connects as soon as it has Ring's answer, and sends a
// picture unless window.noPicture is set.
const fakeCamera = () => {
  window.cameras = [];
  window.RTCPeerConnection = class extends EventTarget {
    iceGatheringState = "complete";
    localDescription = { sdp: "offer" };
    constructor() { super(); window.cameras.push(this); }
    addTransceiver() {}
    getReceivers() { return []; }
    async createOffer() { return {}; }
    async setLocalDescription() {}
    async setRemoteDescription() {
      this.to("connected");
      if (!window.noPicture) setTimeout(() => document.querySelectorAll("video").forEach((v) => v.dispatchEvent(new Event("playing"))));
    }
    to(state) { this.connectionState = state; this.onconnectionstatechange?.(); }
    close() { this.closed = true; }
  };
};
const oneCamera = {
  before: (page) => page.addInitScript(fakeCamera),
  ready: '.tile[data-state="stopped"]',
  api: {
    "GET /api/devices": { devices: [{ id: "d1", name: "Front Door", online: true }] },
    "POST /api/devices/d1/stream": { status: 201, body: "answer" },
  },
};

/** The dashboard with one camera that someone is watching. */
const startVideo = async (page) => {
  await page.getByRole("button", { name: "Start Front Door" }).click();
  await page.locator('.tile[data-state="live"]').waitFor();
};

test("a camera that drops and can't reconnect says so, and can be tried again", () =>
  open(screen("dashboard", oneCamera), PHONE, async (page) => {
    await startVideo(page);
    await page.evaluate(() => {
      window.cameras[0].to("disconnected");
      document.querySelector(".still").hidden = false; // the picture it froze on
    });
    await page.route("**/api/devices/d1/stream", (route) => route.fulfill({ status: 503, json: {} }));
    await page.getByRole("button", { name: "Reconnect Front Door" }).click();
    await page.getByText("Live view isn't available right now").waitFor();
    await page.getByRole("button", { name: "Reconnect Front Door" }).click({ timeout: 2000 });
  }));

const H265_ANSWER = "v=0\r\nm=video 9 UDP/TLS/RTP/SAVPF 127\r\na=rtpmap:127 H265/90000\r\n";
const listCodecs = (codecs) => {
  window.RTCRtpReceiver.getCapabilities = () => ({ codecs: codecs.map((c) => ({ mimeType: `video/${c}` })) });
};
for (const [codecs, says] of [[["H264"], "a newer kind of video"], [["H264", "H265"], "In the Ring app, select this camera"]]) {
  test(`no picture from an H.265 camera, in a browser with ${codecs.join(" and ")}`, () =>
    open(screen("dashboard", oneCamera), PHONE, async (page) => {
      await page.clock.install();
      await page.evaluate(listCodecs, codecs);
      await page.evaluate(() => (window.noPicture = true));
      await page.route("**/api/devices/d1/stream", (route) => route.fulfill({ status: 201, contentType: "application/sdp", body: H265_ANSWER }));
      await page.getByRole("button", { name: "Start Front Door" }).click();
      await page.waitForFunction(() => window.cameras[0]?.connectionState === "connected");
      await page.clock.fastForward(16_000);
      await page.getByText(says).first().waitFor();
    }));
}

const PIXEL = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==", "base64");
test("a camera whose live video fails shows its latest picture until it's tried again", () =>
  open(screen("dashboard", oneCamera), PHONE, async (page) => {
    const takenAt = new Date(2026, 11, 24, 15, 2).getTime();
    await page.clock.install();
    let asked = 0;
    await page.route("**/api/devices/d1/picture", (route) => {
      asked += 1; // the first time, the recording isn't ready
      return asked === 1
        ? route.fulfill({ status: 404, json: { error: "no_picture" } })
        : route.fulfill({ contentType: "image/png", headers: { "X-Taken-At": String(takenAt) }, body: PIXEL });
    });
    await page.route("**/api/devices/d1/stream", (route) => route.fulfill({ status: 503, json: {} }));
    await page.getByRole("button", { name: "Start Front Door" }).click();
    await page.getByText("Live view isn't available right now").waitFor();
    await page.clock.runFor(6000);
    await page.getByRole("img", { name: "Latest picture from Front Door" }).waitFor();
    await page.getByText(/^Not live. Latest picture, Thursday.* 3:02\sPM$/).waitFor();
    await page.locator("#tileNews").getByText("Showing the latest picture").waitFor({ state: "attached" });
    await page.unroute("**/api/devices/d1/stream");
    await page.getByRole("button", { name: "Reconnect Front Door" }).click();
    await page.locator('.tile[data-state="live"]').waitFor();
    assert.equal(await page.locator(".last-picture").isVisible(), false);
  }));

test("live view on a visit says when the browser can't play the camera's video", () =>
  open(screen("visit", { act: null, before: (page) => page.addInitScript(fakeCamera) }), PHONE, async (page) => {
    await page.evaluate(listCodecs, ["H264"]);
    await page.evaluate(() => {
      window.RTCPeerConnection.prototype.setRemoteDescription = async () => { throw new Error("no codec in common"); };
    });
    await page.route("**/api/visit/stream", (route) => route.fulfill({ status: 201, contentType: "application/sdp", body: H265_ANSWER }));
    await page.getByRole("button", { name: "Watch live" }).click();
    await page.getByText("a newer kind of video").waitFor();
    assert.equal(await page.evaluate(() => window.cameras[0].closed), true);
  }));

test("Settings shows the plan, however slowly it loads", () =>
  open(screen("settings"), PHONE, async (page) => {
    const plan = page.getByRole("group", { name: "Your plan" });
    await plan.getByText("5 days left").waitFor();
    await plan.getByText("It becomes a paid plan on").waitFor();
    let answer;
    const held = new Promise((resolve) => (answer = resolve));
    await page.route("**/api/subscription", async (route) => {
      await held;
      await route.fulfill({ json: { state: "NONE", until: null, paused: true } });
    });
    await page.evaluate(() => (window.location.hash = "/family"));
    await page.getByRole("heading", { name: "Family", exact: true }).waitFor();
    await page.evaluate(() => (window.location.hash = "/settings"));
    await plan.getByText("Loading…").waitFor(); // not the last page's answer
    answer();
    await plan.getByText("Subscribe to DoorCheck in the Ring Appstore").waitFor();
    // Drawing the page again keeps it.
    await page.getByRole("button", { name: "Delete my account and data" }).click();
    await page.getByRole("button", { name: "Keep my account" }).click();
    await plan.getByText("Subscribe to DoorCheck in the Ring Appstore").waitFor();
  }));

test("trying again on Settings asks for the plan again too", () =>
  open(screen("settings, not loaded", { api: { "GET /api/settings": { status: 500, body: {} }, "GET /api/subscription": { status: 500, body: {} } } }), PHONE, async (page) => {
    await page.route("**/api/settings", (route) => route.fulfill({ json: { settings: null } }));
    await page.route("**/api/subscription", (route) => route.fulfill({ body: "not what we expected" }));
    await page.getByRole("button", { name: "Try again" }).click();
    await page.getByText("Status unavailable").waitFor();
    await page.evaluate(() => (window.location.hash = "/family"));
    await page.getByRole("heading", { name: "Family", exact: true }).waitFor();
    await page.route("**/api/settings", (route) => route.fulfill({ status: 500, json: {} }));
    await page.evaluate(() => (window.location.hash = "/settings"));
    await page.getByRole("button", { name: "Try again" }).waitFor();
    await page.unroute("**/api/subscription");
    await page.route("**/api/subscription", (route) => route.fulfill({ json: { state: "PAID", until: null, paused: false } }));
    await page.route("**/api/settings", (route) => route.fulfill({ json: { settings: null } }));
    await page.getByRole("button", { name: "Try again" }).click();
    await page.getByText("Paid plan").waitFor();
  }));

test("a camera that connects without a picture isn't called live", () =>
  open(screen("dashboard", oneCamera), PHONE, async (page) => {
    await page.clock.install();
    await page.evaluate(() => (window.noPicture = true));
    await page.getByRole("button", { name: "Start Front Door" }).click();
    await page.waitForFunction(() => window.cameras[0]?.connectionState === "connected");
    assert.equal(await page.locator(".tile").getAttribute("data-state"), "connecting");
    await page.clock.fastForward(16_000);
    await page.getByRole("button", { name: "Reconnect Front Door" }).waitFor();
    assert.equal(await page.evaluate(() => window.cameras[0].closed), true);
  }));

test("the paused banner goes away once there's a plan again, or after leaving", () =>
  open(screen("family, no plan"), PHONE, async (page) => {
    const banner = page.locator("#planBanner");
    const comeBack = async (answer) => { // from the Ring app
      await page.route("**/api/subscription", (route) => route.fulfill(answer));
      const answered = page.waitForResponse("**/api/subscription");
      await page.evaluate(() => document.dispatchEvent(new Event("visibilitychange")));
      await answered;
      await page.waitForTimeout(100);
    };
    await comeBack({ status: 500, json: {} });
    assert.ok(await banner.isVisible(), "a failed check doesn't mean there's a plan");
    await comeBack({ json: { state: "UNKNOWN", until: null, paused: false } });
    assert.ok(await banner.isVisible(), "neither does a check Ring didn't answer");
    await comeBack({ json: { state: "PAID", until: null, paused: false } });
    await banner.waitFor({ state: "hidden" });
    await page.unroute("**/api/subscription");
    await page.evaluate(() => (window.location.hash = "/visitors"));
    await banner.waitFor();
    await page.evaluate(() => (window.location.hash = "/notify?t=x"));
    await banner.waitFor({ state: "hidden" });
  }));

test("a slow answer about the plan doesn't put the banner on a family member's page", () =>
  open(screen("family, no plan"), PHONE, async (page) => {
    let answer;
    const held = new Promise((resolve) => (answer = resolve));
    await page.route("**/api/subscription", async (route) => {
      await held;
      await route.fulfill({ json: { state: "NONE", until: null, paused: true } });
    });
    const asked = page.waitForRequest("**/api/subscription");
    await page.evaluate(() => (window.location.hash = "/visitors"));
    await asked;
    await page.evaluate(() => (window.location.hash = "/notify?t=x"));
    await page.locator("#planBanner").waitFor({ state: "hidden" });
    const answered = page.waitForResponse("**/api/subscription");
    answer();
    await answered;
    await page.waitForTimeout(200);
    assert.ok(!(await page.locator("#planBanner").isVisible()));
  }));

test("the main video button follows what each camera is doing", () =>
  open(screen("dashboard", oneCamera), PHONE, async (page) => {
    await startVideo(page);
    await page.getByRole("button", { name: "Stop all video" }).click();
    assert.equal(await page.evaluate(() => window.cameras[0].closed), true);
    await page.getByRole("button", { name: "Start Front Door" }).click();
    await page.getByRole("button", { name: "Stop all video" }).waitFor();
    await page.locator("#tileNews", { hasText: "Front Door: live." }).waitFor({ state: "attached" });
  }));

test("a camera still connecting is closed when the page changes", () => {
  let answer;
  const answered = new Promise((resolve) => (answer = resolve));
  return open(screen("dashboard", { ...oneCamera, slowStream: answered }), PHONE, async (page) => {
    await page.getByRole("button", { name: "Start Front Door" }).click();
    await page.locator('.tile[data-state="connecting"]').waitFor();
    await page.waitForFunction(() => window.cameras.length === 1);
    await page.route("**/api/session", async (route) => {
      answer(); // Ring answers while the next page is still loading
      await new Promise((resolve) => setTimeout(resolve, 400));
      await route.fulfill({ json: { authenticated: true } });
    });
    await page.evaluate(() => (window.location.hash = "/family"));
    await page.locator("#inviteName").waitFor();
    assert.deepEqual(await page.evaluate(() => window.cameras.map((c) => c.closed)), [true]);
  });
});

test("a test ring is followed from start to finish", () =>
  open(screen("test ring, waiting"), PHONE, async (page) => {
    const { home } = defaults["GET /api/home"];
    const LAST_WEEK = Date.now() - 7 * 86_400_000;
    let testRing = { waitingUntil: Date.now() + 60_000, arrivedAt: LAST_WEEK, result: { state: "sent", by: ["email"] }, ownersTurn: "first" };
    await page.route("**/api/home", (route) => route.fulfill({ json: { home: { ...home, testRing } } }));
    assert.equal(await focused(page), "Test ring");
    await page.waitForResponse("**/api/home");
    // Nobody rang: last week's test doesn't make this one a success.
    testRing = { ...testRing, waitingUntil: null };
    await page.getByText("We didn't hear a ring").waitFor();
    testRing = { ...testRing, waitingUntil: Date.now() + 60_000 };
    await page.getByRole("button", { name: "Try again" }).click();
    await page.getByText("We're waiting for it.").waitFor();
    await page.waitForResponse("**/api/home");
    testRing = { ...testRing, waitingUntil: null, arrivedAt: Date.now(), result: { state: "sending" } };
    await page.getByText("Your alert is on its way.").waitFor();
    testRing = { ...testRing, result: { state: "sent", by: ["push", "email"] } };
    await page.getByText("We sent you a notification and an email.").waitFor();
    await page.getByRole("button", { name: "Test again" }).waitFor();
  }));

test("fixing the doorbell in the Ring app clears the warning on coming back", () =>
  open(screen("dashboard, everything wrong"), PHONE, async (page) => {
    await page.locator("#notices").getByText("Device Health").waitFor();
    const { home } = defaults["GET /api/home"];
    await page.route("**/api/home", (route) => route.fulfill({ json: { home: { ...home, doorbells: [{ id: "d2", name: "Back Yard" }] } } }));
    await page.route("**/api/devices", async (route) => {
      const devices = structuredClone(defaults["GET /api/devices"]);
      for (const d of devices.devices ?? devices) d.online = true;
      await route.fulfill({ json: devices });
    });
    await page.evaluate(() => document.dispatchEvent(new Event("visibilitychange")));
    await page.locator("#notices").getByText("Device Health").waitFor({ state: "detached" });
  }));

test("a camera coming back online doesn't start its video", () =>
  open(screen("dashboard"), PHONE, async (page) => {
    await page.getByRole("button", { name: "Start all video" }).focus();
    await page.route("**/api/devices", async (route) => {
      const devices = structuredClone(defaults["GET /api/devices"]);
      for (const d of devices.devices ?? devices) d.online = !d.online;
      await route.fulfill({ json: devices });
    });
    const before = await page.locator(".tile .device-state").allTextContents();
    await page.evaluate(() => document.dispatchEvent(new Event("visibilitychange")));
    await page.waitForFunction((was) => [...document.querySelectorAll(".tile .device-state")][0].textContent !== was, before[0]);
    const after = await page.locator(".tile .device-state").allTextContents();
    assert.deepEqual(after, before.map((was) => (was === "Online" ? "Offline" : "Online")));
    assert.equal(await focused(page), "wallToggle");
    assert.equal(await page.getByRole("button", { name: "Stop all video" }).count(), 0);
  }));

test("Home asks them to sign in when the session has ended", () =>
  open(screen("dashboard"), PHONE, async (page) => {
    for (const path of ["home", "session", "devices"]) {
      await page.route(`**/api/${path}`, (route) => route.fulfill({ status: 401, json: { error: "not authenticated" } }));
    }
    await page.evaluate(() => document.dispatchEvent(new Event("visibilitychange")));
    await page.getByRole("heading", { name: "Sign in" }).waitFor();
    await page.getByText("You've been signed out").waitFor();
    assert.equal(await focused(page), "sessionEnded");
  }));

test("Home checks the doorbell again while it stays open", () =>
  open(screen("dashboard", { before: (page) => page.clock.install() }), PHONE, async (page) => {
    const asked = ["devices", "session"].map((path) => page.waitForRequest(`**/api/${path}`));
    await page.clock.runFor(61_000);
    await Promise.all(asked);
  }));

test("Home doesn't say DoorCheck is ready without a plan", () =>
  open(screen("dashboard, ready"), PHONE, async (page) => {
    await page.route("**/api/subscription", (route) => route.fulfill({ json: { state: "NONE", until: null, paused: true } }));
    await page.reload();
    await page.locator("#planBanner").getByText("DoorCheck is paused").waitFor();
    await page.getByRole("heading", { name: "Next steps" }).waitFor();
    assert.equal(await page.getByText("DoorCheck is ready").count(), 0);
  }));

test("hidden steps stay hidden, and today's visits stay", () =>
  open(screen("dashboard"), PHONE, async (page) => {
    await page.getByRole("button", { name: "Hide these steps" }).click();
    assert.equal(await page.getByText("Next steps").count(), 0);
    assert.equal(await focused(page), "Home");
    await page.reload();
    await page.getByText("Expected: Home aide").waitFor();
    assert.equal(await page.getByText("Next steps").count(), 0);
  }));

test("being offline doesn't look like being signed out, and it recovers by itself", () =>
  open(screen("offline"), PHONE, async (page) => {
    assert.equal(await page.locator("#email").count(), 0);
    await page.route("**/api/session", (route) => route.fulfill({ json: { authenticated: true } }));
    await page.evaluate(() => window.dispatchEvent(new Event("online")));
    await page.getByRole("heading", { name: "Home" }).waitFor();
  }));

test("a common visitor fills in who's coming", () =>
  open(screen("visitors"), PHONE, async (page) => {
    await page.getByRole("button", { name: "Meal delivery" }).click();
    assert.equal(await page.inputValue("#label"), "Meal delivery");
  }));

/** Count what the page sends to a path. */
function calls(page, method, path) {
  const sent = [];
  page.on("request", (r) => r.method() === method && new URL(r.url()).pathname === path && sent.push(r.postData()));
  return sent;
}

test("photos are only deleted after the owner confirms", () =>
  open(screen("settings, keep for 7 days"), PHONE, async (page) => {
    const sent = calls(page, "PUT", "/api/settings/photos");
    await page.getByRole("button", { name: "Cancel" }).click();
    await page.getByText("How long should").waitFor();
    assert.ok(await page.getByLabel("30 days").isChecked());
    assert.deepEqual(sent, []);
    await page.getByText("7 days", { exact: true }).click();
    await page.getByRole("button", { name: "Save" }).click();
    await page.getByRole("button", { name: "Delete older photos" }).click();
    await page.getByText("Saved. Older photos are deleted").waitFor();
    assert.deepEqual(sent, ['{"days":7}']);
    assert.equal(await focused(page), "settingsStatus");
    assert.ok(await page.getByLabel("7 days").isChecked());
  }));

test("the account is only deleted after the owner confirms, and a failure says so", () =>
  open(screen("settings, delete account"), PHONE, async (page) => {
    const sent = calls(page, "DELETE", "/api/account");
    await page.getByRole("button", { name: "Keep my account" }).click();
    await page.getByRole("button", { name: "Delete my account and data" }).click();
    assert.deepEqual(sent, []);
    await page.route("**/api/account", (route) => route.fulfill({ status: 500, json: { error: "delete_failed" } }));
    await page.getByRole("button", { name: "Delete everything" }).click();
    await page.getByText("We couldn't finish deleting your account").waitFor();
    assert.equal(await page.getByText("Your account is deleted").count(), 0);
    assert.equal(sent.length, 1);
  }));

test("nothing else can be selected while the account is being deleted", () =>
  open(screen("settings, delete account"), PHONE, async (page) => {
    let finish;
    const deleted = new Promise((resolve) => (finish = resolve));
    await page.route("**/api/account", async (route) => {
      await deleted;
      await route.fulfill({ json: { status: "deleted", reference: "KTRW-4N7P" } });
    });
    await page.getByRole("button", { name: "Delete everything" }).click();
    await page.getByRole("button", { name: "Keep my account" }).click({ force: true });
    assert.equal(await page.getByRole("heading", { name: "Delete your account?" }).count(), 1);
    assert.equal(await page.getByText("Deleting…").count(), 1);
    finish();
    await page.getByRole("heading", { name: "Your account is deleted" }).waitFor();
    await page.getByText("KTRW-4N7P").waitFor();
  }));

for (const [status, message] of [[500, "We couldn't finish deleting"], [200, "Your DoorCheck account is deleted"]]) {
  test(`leaving during a deletion still says how it went (${status})`, () =>
    open(screen("settings, delete account"), PHONE, async (page) => {
      let finish;
      const answered = new Promise((resolve) => (finish = resolve));
      await page.route("**/api/account", async (route) => {
        await answered;
        await route.fulfill({ status, json: status === 200 ? { status: "deleted", reference: "KTRW-4N7P" } : { error: "delete_failed" } });
      });
      const said = new Promise((resolve) => page.on("dialog", async (d) => { resolve(d.message()); await d.accept(); }));
      await page.getByRole("button", { name: "Delete everything" }).click();
      await page.getByRole("link", { name: "Home", exact: true }).click();
      await page.getByRole("heading", { name: "Home", exact: true }).waitFor();
      if (status === 200) await page.route("**/api/session", (route) => route.fulfill({ status: 401, json: {} }));
      finish();
      assert.ok((await said).startsWith(message));
      assert.equal((await said).includes("KTRW-4N7P"), status === 200);
      if (status === 200) await page.getByRole("heading", { name: "Sign in", exact: true }).waitFor();
    }));
}

test("after a save with no answer, the old choice can be saved again", () =>
  open(screen("settings, saved as 7 days"), PHONE, async (page) => {
    await page.route("**/api/settings/photos", (route) => route.abort());
    await page.getByText("30 days", { exact: true }).click();
    await page.getByRole("button", { name: "Save" }).click();
    await page.getByText("That didn't work").waitFor();
    await page.getByText("7 days", { exact: true }).click();
    await page.getByRole("button", { name: "Save" }).click();
    await page.getByRole("heading", { name: "Keep photos for 7 days?" }).waitFor();
  }));

test("changing your mind about deleting doesn't look like losing the setup", () =>
  open(screen("settings, not loaded"), PHONE, async (page) => {
    await page.getByRole("button", { name: "Delete my account and data" }).click();
    await page.getByRole("button", { name: "Keep my account" }).click();
    await page.getByText("We couldn't load your settings").waitFor();
    assert.equal(await page.getByText("Set up DoorCheck").count(), 0);
  }));

test("signing out from Settings shows the sign-in page", () =>
  open(screen("settings"), PHONE, async (page) => {
    await page.route("**/api/session", (route) => route.fulfill({ status: 401, json: { error: "not authenticated" } }));
    await page.getByRole("button", { name: "Sign out", exact: true }).click();
    await page.getByRole("heading", { name: "Sign in", exact: true }).waitFor();
  }));

test("signing out on all devices asks first, then shows the sign-in page", () =>
  open(screen("settings, sign out everywhere"), PHONE, async (page) => {
    await page.route("**/api/session", (route) => route.fulfill({ status: 401, json: { error: "not authenticated" } }));
    const ended = page.waitForRequest("**/api/auth/logout-everywhere");
    await page.getByRole("button", { name: "Sign out on all devices" }).click();
    await ended;
    await page.getByRole("heading", { name: "Sign in", exact: true }).waitFor();
  }));

test("older visits are added below and get the focus", () =>
  open(screen("past visits"), PHONE, async (page) => {
    await page.route("**/api/past-visits?after=1%23a", (route) =>
      route.fulfill({ json: { parent: "Mom", timeZone: "America/New_York", photoDays: 7, next: null, visits: [{ at: 0, rings: 1, outcome: "Alerts were paused", watchedBy: [], photo: null }] } }));
    await page.getByRole("button", { name: "Show older visits" }).click();
    await page.getByText("Alerts were paused").waitFor();
    assert.equal(await page.locator("#visits > li").count(), 4);
    assert.match(await page.evaluate(() => document.activeElement.textContent), /Alerts were paused/);
    assert.equal(await page.getByRole("button", { name: "Show older visits" }).count(), 0);
  }));

test("the doorbell demo works from the keyboard", () =>
  open(screen("landing page"), PHONE, async (page) => {
    const alert = page.getByRole("group", { name: "Example alert" });
    assert.equal(await alert.isVisible(), false);
    await page.getByRole("button", { name: "Ring the doorbell" }).press("Enter");
    assert.equal(await focused(page), "title");
    await alert.getByRole("button", { name: "Don't open" }).press("Enter");
    await alert.getByText("You answered: Don't open").waitFor();
    await alert.getByText("Now call Mom and tell her not to open.").waitFor();
    await alert.getByRole("button", { name: "Start again" }).press("Enter");
    assert.equal(await focused(page), "bell");
    assert.equal(await alert.isVisible(), false);
  }));

test("a wrong waitlist address puts you back in the field", () =>
  open(screen("landing page, wrong email"), PHONE, async (page) => assert.equal(await focused(page), "email")));

describe("accessibility", AT_ONCE, () => {
  for (const screen of screens) {
    test(screen.name, async () => {
      const found = [
        ...(await open(screen, PHONE, async (page) => [...(await sizes(page)), ...(await title(page)), ...(await axe(page)), ...(await bigText(page))])),
        ...(await open(screen, DESKTOP, async (page) => [...(await axe(page)), ...(await dark(page)), ...(await keyboard(page))])),
        ...(await open(screen, ZOOMED, reflow)),
      ];
      assert.equal([...new Set(found)].join("\n"), "");
    });
  }
});

test("a link that expires while it's open still says who to call", () =>
  open(screen("visit, expired while open"), PHONE, async (page) => {
    await page.getByText("If you're worried, call Mom now.").waitFor();
    assert.match(await page.getByRole("link", { name: "Call Mom" }).getAttribute("href"), /^tel:/);
    assert.equal(await page.getByRole("button", { name: "OK to open" }).isVisible(), false);
  }));

test("the owner can remove a family member, and the focus stays on the page", () =>
  open(screen("family, removing someone"), PHONE, async (page) => {
    assert.equal(await focused(page), "keep");
    await page.keyboard.press("Enter");
    assert.equal(await page.evaluate(() => document.activeElement.dataset.ask), "maya");
    await page.keyboard.press("Enter");
    await page.getByRole("button", { name: "Remove Maya", exact: true }).click();
    await page.getByText("Maya was removed.").waitFor();
    assert.equal(await page.getByRole("heading", { name: "Maya" }).count(), 0);
    assert.equal(await focused(page), "Family");
  }));

test("notifications can be turned off everywhere else", () =>
  open(screen("notifications, on elsewhere"), PHONE, async (page) => {
    let sent;
    await page.route("**/api/notifications", (route) => {
      sent = route.request().postDataJSON();
      return route.fulfill({ json: { status: "off" } });
    });
    await page.getByRole("button", { name: "Turn off everywhere else" }).click();
    await page.getByText("Notifications are off everywhere else.").waitFor();
    assert.equal(sent.others, true);
    assert.equal(await page.locator("#others").isVisible(), false);
    assert.equal(await focused(page), "setup");
  }));

test("a family member can leave from their own link, but the owner can't", async () => {
  await open(screen("notifications, leaving"), PHONE, async (page) => {
    assert.equal(await focused(page), "stay");
    await page.getByRole("button", { name: "Leave", exact: true }).click();
    await page.getByRole("heading", { name: "You've left" }).waitFor();
    assert.equal(await focused(page), "setup");
    assert.equal(await page.locator("#settings").isVisible(), false);
  });
  const { settings, ...info } = defaults["GET /api/notifications"];
  const owner = { ...screen("notifications"), api: { "GET /api/notifications": { ...info, settings: { ...settings, ownEmail: false } } } };
  await open(owner, PHONE, async (page) => assert.equal(await page.locator("#leave").isVisible(), false));
});
