// The built app with made-up data, for the listing's images and video.

import { fileURLToPath } from "node:url";
import express from "express";
import { chromium } from "playwright-core";
import { landingRouter } from "../../backend/src/routes/landing.js";
import { defaults, screens } from "../test/screens.js";

// Drawn, so no real person or home is in the listing.
const PORCH = `data:image/svg+xml,${encodeURIComponent(`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 640 360">
<rect width="640" height="360" fill="#bcd9e6"/><path d="M0 190C120 160 230 178 330 170S540 150 640 178V360H0Z" fill="#87a878"/>
<path d="M282 172H346L470 360H150Z" fill="#cfc7b8"/><path d="M40 184V112L104 66L168 112V184Z" fill="#e9e2d3"/><path d="M28 118L104 58L180 118" fill="none" stroke="#7d4f43" stroke-width="12"/><rect x="88" y="136" width="32" height="48" fill="#7d4f43"/>
<rect x="528" y="96" width="14" height="86" fill="#6f5746"/><circle cx="535" cy="80" r="48" fill="#5f8a5c"/>
<path d="M222 360C222 268 262 226 322 226S422 268 422 360Z" fill="#35556f"/><path d="M300 200H344V240Q322 256 300 240Z" fill="#c79a78"/><ellipse cx="322" cy="166" rx="41" ry="48" fill="#d8ab88"/><path d="M276 154Q278 104 322 104T368 154Z" fill="#2c4257"/><path d="M270 156Q322 140 374 156" fill="none" stroke="#2c4257" stroke-width="9" stroke-linecap="round"/>
<rect x="366" y="290" width="104" height="70" rx="3" fill="#b98a58"/><path d="M418 290V360" stroke="#a07545" stroke-width="10"/>
<path d="M0 0H640V26H0Z" fill="#f4efe4"/><path d="M0 0H22V360H0Z" fill="#f4efe4"/></svg>`)}`;

const home = defaults["GET /api/home"].home;
const camera = defaults["GET /api/devices"].devices[0];
const visitors = defaults["GET /api/visitors"];
const visit = defaults["GET /api/visit"];
const ring = { ...visit, rings: 1, photo: { status: "ready", url: PORCH } };
const api = {
  "GET /api/devices": { devices: [camera] },
  "GET /api/home": {
    home: {
      ...home,
      today: [
        { time: "9:41 AM", rings: 1, isTest: false, outcome: "Expected: Home aide" },
        { time: "2:14 PM", rings: 1, isTest: false, outcome: "Priya answered: OK to open" },
      ],
      next: { label: "Home aide", startsAt: new Date("2027-01-13T09:30:00-05:00").getTime() },
      steps: { notifications: true, family: true, visitors: true, test: true },
    },
  },
  "GET /api/visitors": {
    ...visitors,
    windows: visitors.windows.map((w) => (w.type === "once" ? { ...w, start: "13:00", end: "15:00" } : w)),
  },
  "GET /api/visit": ring,
  "POST /api/visit/answer": { ...ring, answer: { byYou: true, by: "Priya", label: "OK to open" } },
};

/** Serve the app and start Chrome. `open` gives a page showing a screen from test/screens.js. */
export async function start() {
  const app = express();
  app.use(landingRouter({ supportEmail: "help@example.com" }));
  app.use(express.static(fileURLToPath(new URL("../dist", import.meta.url))));
  const server = await new Promise((resolve) => {
    const listening = app.listen(0, "127.0.0.1", () => resolve(listening));
  });
  const origin = `http://127.0.0.1:${server.address().port}`;
  const browser = await chromium.launch({ channel: "chrome" });

  async function open(name, viewport, extra = {}) {
    const screen = screens.find((s) => s.name === name);
    const answers = { ...defaults, ...api, ...screen.api, ...(name === "linked" && { "GET /api/devices": api["GET /api/devices"] }), ...extra };
    const page = await browser.newPage({ viewport, deviceScaleFactor: 2, reducedMotion: "reduce" });
    await page.addInitScript(() => localStorage.setItem("doorcheck.tutorialSeen", "1"));
    await page.route("**/api/**", (route) => {
      const answer = answers[`${route.request().method()} ${new URL(route.request().url()).pathname}`];
      return route.fulfill(answer?.status ? { status: answer.status, json: answer.body } : { json: answer ?? {} });
    });
    await page.goto(origin + screen.path);
    await page.locator(screen.ready ?? "h2").first().waitFor();
    await page.waitForTimeout(300);
    return page;
  }

  return {
    browser,
    origin,
    open,
    async close() {
      await browser.close();
      server.close();
    },
  };
}
