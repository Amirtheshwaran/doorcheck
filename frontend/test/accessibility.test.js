import { after, before, describe, test } from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { readFileSync } from "node:fs";
import { availableParallelism } from "node:os";
import express from "express";
import { chromium } from "playwright-core";
import { policiesRouter } from "../../backend/src/routes/policies.js";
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
  app.use(policiesRouter({ supportEmail: "help@example.com" }));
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
    ...[...window.toReach].map((el) => `Tab can't reach: ${describeElement(el)}`),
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
      await page.getByRole("link", { name: "Dashboard" }).press("Enter");
      await page.locator("#menu").waitFor();
      assert.equal(await focused(page), "Your cameras");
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

test("all video can be stopped and started again", () =>
  open(screen("dashboard"), DESKTOP, async (page) => {
    await page.getByRole("button", { name: "Stop all video" }).click();
    assert.equal(await page.getByText("Video stopped").count(), 2); // the third had nothing to stop
    await page.waitForTimeout(500);
    assert.equal(await page.getByText("Video stopped").count(), 2, "a camera started again by itself");
    await page.getByRole("button", { name: "Start all video" }).click();
    await page.getByText("Live view isn't available").first().waitFor();
    assert.equal(await page.getByText("Video stopped").count(), 0);
  }));

// Stands in for a camera: connects as soon as it has Ring's answer.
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
    async setRemoteDescription() { this.to("connected"); }
    to(state) { this.connectionState = state; this.onconnectionstatechange?.(); }
    close() { this.closed = true; }
  };
};
const oneCamera = {
  before: (page) => page.addInitScript(fakeCamera),
  ready: '.tile[data-state="live"]',
  api: {
    "GET /api/devices": { devices: [{ id: "d1", name: "Front Door", online: true }] },
    "POST /api/devices/d1/stream": { status: 201, body: "answer" },
  },
};

test("a camera that drops and can't reconnect says so, and can be tried again", () =>
  open(screen("dashboard", oneCamera), PHONE, async (page) => {
    await page.evaluate(() => {
      window.cameras[0].to("disconnected");
      document.querySelector(".still").hidden = false; // the picture it froze on
    });
    await page.route("**/api/devices/d1/stream", (route) => route.fulfill({ status: 503, json: {} }));
    await page.getByRole("button", { name: "Reconnect Front Door" }).click();
    await page.getByText("Live view isn't available right now").waitFor();
    await page.getByRole("button", { name: "Reconnect Front Door" }).click({ timeout: 2000 });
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
    await page.getByRole("button", { name: "Stop all video" }).click();
    assert.equal(await page.evaluate(() => window.cameras[0].closed), true);
    await page.getByRole("button", { name: "Start Front Door" }).click();
    await page.getByRole("button", { name: "Stop all video" }).waitFor();
    await page.locator("#tileNews", { hasText: "Front Door: live." }).waitFor({ state: "attached" });
  }));

test("a camera still connecting is closed when the page changes", () => {
  let answer;
  const answered = new Promise((resolve) => (answer = resolve));
  return open(screen("dashboard", { ...oneCamera, ready: '.tile[data-state="connecting"]', slowStream: answered }), PHONE, async (page) => {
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

describe("accessibility", AT_ONCE, () => {
  for (const screen of screens) {
    test(screen.name, async () => {
      const found = [
        ...(await open(screen, PHONE, async (page) => [...(await sizes(page)), ...(await title(page)), ...(await axe(page))])),
        ...(await open(screen, DESKTOP, async (page) => [...(await axe(page)), ...(await keyboard(page))])),
        ...(await open(screen, ZOOMED, reflow)),
      ];
      assert.equal([...new Set(found)].join("\n"), "");
    });
  }
});
