// Makes local/setup.mp4, the Appstore video: 30 seconds, no sound, with
// every word on the screen. Run `npm run build` first, then `npm run listing:video`.
//
// The video stays out of the repo: its badge says DoorCheck is in the Appstore,
// and Ring asks to see videos before they're published.
//
// It needs two things that aren't in the repo either:
// - ffmpeg, on the PATH or named in FFMPEG
// - Ring's badge, saved as local/Ring_Appstore_Badge_US_EN.svg. The link is in
//   Ring's Marketing Guidelines, which also say not to change or animate it.

import { spawn } from "node:child_process";
import { once } from "node:events";
import { readFileSync, statSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { alertTitle, pushBody } from "../../backend/src/doorcheck/messages.js";
import { defaults } from "../test/screens.js";
import { start } from "./listingScreens.mjs";

const at = (path) => fileURLToPath(new URL(path, import.meta.url));
const FPS = 30;
const MAX_SECONDS = 30;
const MAX_BYTES = 5 * 1024 * 1024;
const PHONE = { width: 390, height: 790 };

const icon = readFileSync(at("../public/favicon.svg"), "utf8");
const badge = readFileSync(at("../../local/Ring_Appstore_Badge_US_EN.svg"), "utf8");
const { browser, origin, open, close } = await start();

/** A picture of a screen, and where it gets tapped: the end of the button, so its label stays readable. */
async function shoot(page, { tap, fullPage = false } = {}) {
  const box = tap && (await tap.boundingBox());
  const scrolled = await page.evaluate(() => window.scrollY);
  const image = `data:image/png;base64,${(await page.screenshot({ fullPage })).toString("base64")}`;
  return { image, tap: box && { x: box.x + box.width - 14, y: box.y + box.height / 2 + (fullPage ? scrolled : 0) } };
}
const button = (page, name) => page.getByRole("button", { name, exact: true });

async function shootAll() {
  const linked = await open("linked", PHONE);
  const setup = await open("setup", PHONE, {
    "GET /api/household": { household: null },
    "GET /api/household/devices": { doorbells: [{ id: "d1", name: "Front Door", online: true, timeZone: "America/New_York" }], others: [] },
  });
  await setup.getByLabel("Front Door").check();
  await setup.fill("#parentName", "Rose");
  await setup.fill("#nickname", "Mom");
  await setup.fill("#phone", "(202) 555-0143");
  await setup.fill("#yourName", "Priya");
  await setup.evaluate(() => document.activeElement.blur());
  const settings = { ...defaults["GET /api/notifications"].settings, email: "priya@example.com", pendingEmail: null };
  const notify = await open("notifications", PHONE, {
    "GET /api/notifications": { ...defaults["GET /api/notifications"], member: "Priya", settings },
  });
  const visit = await open("visit", PHONE);
  const about = await browser.newPage();
  await about.goto(`${origin}/about`);

  const shots = {
    linked: await shoot(linked, { tap: linked.getByText("Set up DoorCheck") }),
    setup: await shoot(setup, { fullPage: true, tap: button(setup, "Save") }),
    notify: await shoot(notify, { tap: button(notify, "Turn on notifications") }),
    visit: await shoot(visit, { tap: button(visit, "OK to open") }),
    door: await about.locator("svg.door").evaluate((el) => el.outerHTML),
  };
  await button(visit, "OK to open").click();
  await visit.getByText("OK to open", { exact: false }).first().waitFor();
  await visit.waitForTimeout(400);
  await visit.evaluate(() => {
    document.activeElement.blur();
    window.scrollTo(0, 0);
  });
  shots.answered = await shoot(visit);
  return shots;
}

const ring = { parent: "Mom", at: Date.parse("2027-01-12T14:14:00-05:00"), timeZone: "America/New_York", parentNotTold: true };
const shots = await shootAll();

const brand = (heading, text) =>
  `<div class="words wide"><div class="name">${icon}DoorCheck</div><h1>${heading}</h1><p>${text}</p><div class="badge">${badge}</div></div>`;
const words = (heading, text) => `<div class="words"><h1>${heading}</h1><p>${text}</p></div>`;
const phone = ({ image, tap }, { to = 0 } = {}) =>
  `<div class="device"><div class="screen" data-to="${to}"><img src="${image}">${tap ? `<i class="tap" style="left:${tap.x}px;top:${tap.y}px"></i>` : ""}</div></div>`;

// `tap` is when the finger comes down, in seconds from the start of the scene.
// Each copy of the door needs its own IDs, or the later ones lose their window frame.
const door = (id) => shots.door.replaceAll(/(id="|url\(#)(glass|frost)/g, `$1${id}-$2`);

const SCENES = [
  { seconds: 3, html: `${brand("When Mom's doorbell rings, you can look too", "Compatible with Ring Video Doorbells")}${door("open")}` },
  { seconds: 3.6, tap: 2.8, html: words("Link your doorbell", "Add DoorCheck in the Ring app and share the doorbell.") + phone(shots.linked) },
  { seconds: 5.4, tap: 4.6, scroll: [1.2, 4], html: words("Add your details", "Pick the doorbell and say who lives there. It takes about two minutes.") + phone(shots.setup, { to: Math.max(0, shots.setup.tap.y - 560) }) },
  { seconds: 3.4, tap: 2.6, html: words("Turn on alerts", "Then invite your family, up to five people in all.") + phone(shots.notify) },
  {
    seconds: 4.8,
    html: `${words("Someone rings, and nobody's expected", "Your family gets an alert.")}<div class="notification">${icon}<div><strong>${alertTitle("FAMILY_ALERT", ring)}</strong><br>${pushBody("FAMILY_ALERT", ring)}</div></div>${door("ring")}`,
  },
  { seconds: 3.6, tap: 2.8, html: words("Look, then answer", "See the photo or watch live. Choose OK to open or Don't open.") + phone(shots.visit) },
  { seconds: 2.6, html: words("Then call", "DoorCheck doesn't speak to your parent. You do.") + phone(shots.answered) },
  { seconds: 3.4, html: `${brand("Look before the door opens", "Alerts can be late or missed. In an emergency, call 911.")}${door("end")}` },
];
const total = SCENES.reduce((sum, s) => sum + s.seconds, 0);
if (total > MAX_SECONDS) throw new Error(`The video is ${total} seconds long`);

const page = await browser.newPage({ viewport: { width: 1280, height: 720 }, deviceScaleFactor: 1.5 });
await page.setContent(`<!doctype html><style>
* { box-sizing: border-box; }
body { margin: 0; width: 1280px; height: 720px; overflow: hidden; background: #dfeae7; color: #11302c; font: 34px/1.35 system-ui, "Segoe UI", sans-serif; }
section { position: absolute; inset: 0; display: none; }
.words { position: absolute; left: 80px; top: 96px; width: 620px; }
h1 { margin: 0; font-size: 64px; line-height: 1.06; letter-spacing: -.025em; font-weight: 800; text-wrap: balance; }
p { margin: 24px 0 0; }
.name { display: flex; align-items: center; gap: 16px; margin-bottom: 34px; font-weight: 800; font-size: 36px; }
.name svg { width: 60px; height: 60px; }
.wide { top: 64px; }
section:has(.device) .words { top: 50%; transform: translateY(-50%); }
.badge { margin-top: 44px; }
.badge svg { display: block; width: 246px; height: 90px; }
.device { position: absolute; right: 110px; top: 48px; width: 378px; height: 720px; border: 11px solid #0d3f3a; border-radius: 46px; overflow: hidden; background: #0e1116; }
.screen { position: absolute; left: 0; top: 0; width: 390px; transform-origin: 0 0; zoom: ${356 / 390}; }
.screen img { display: block; width: 390px; }
.tap { position: absolute; width: 64px; height: 64px; margin: -32px; border-radius: 50%; border: 4px solid #0d3f3a; background: #f2b544cc; visibility: hidden; }
.door { position: absolute; right: 110px; bottom: 0; width: 350px; height: 640px; }
.notification { position: absolute; left: 80px; top: 372px; width: 600px; display: flex; gap: 20px; padding: 24px; border: 3px solid #0d3f3a; border-radius: 26px; background: #fff; font-size: 27px; }
.notification svg { flex: none; width: 56px; height: 56px; }
</style>${SCENES.map((s) => `<section>${s.html}</section>`).join("")}`);

/** Show the moment `time` of a scene. Returns what's on screen, so equal frames are drawn once. */
function look(index, time) {
  const scene = SCENES[index];
  const [from, until] = scene.scroll ?? [0, 0];
  const part = until ? Math.min(1, Math.max(0, (time - from) / (until - from))) : 0;
  return { index, scrolled: part * part * (3 - 2 * part), tapped: Boolean(scene.tap) && time >= scene.tap - 0.25 };
}
const draw = ({ index, scrolled, tapped }) =>
  page.evaluate(
    ([i, amount, tap]) => {
      document.querySelectorAll("section").forEach((el, n) => (el.style.display = n === i ? "block" : "none"));
      const el = document.querySelectorAll("section")[i];
      const screen = el.querySelector(".screen");
      if (screen) screen.style.top = `${-amount * screen.dataset.to}px`;
      const dot = el.querySelector(".tap");
      if (dot) dot.style.visibility = tap ? "visible" : "hidden";
    },
    [index, scrolled, tapped]
  );

const out = at("../../local/setup.mp4");
const ffmpeg = spawn(
  process.env.FFMPEG || "ffmpeg",
  ["-y", "-loglevel", "error", "-f", "image2pipe", "-framerate", FPS, "-c:v", "png", "-i", "-", "-c:v", "libx264", "-preset", "slow", "-crf", "20", "-pix_fmt", "yuv420p", "-movflags", "+faststart", out].map(String),
  { stdio: ["pipe", "inherit", "inherit"] }
);
const finished = once(ffmpeg, "close");

try {
  let last;
  let image;
  for (const [index, scene] of SCENES.entries()) {
    for (let f = 0; f < Math.round(scene.seconds * FPS); f += 1) {
      const now = look(index, f / FPS);
      if (JSON.stringify(now) !== last) {
        await draw(now);
        image = await page.screenshot();
        last = JSON.stringify(now);
      }
      if (!ffmpeg.stdin.write(image)) await once(ffmpeg.stdin, "drain");
    }
  }
  ffmpeg.stdin.end();
  const [code] = await finished;
  if (code) throw new Error(`ffmpeg stopped with code ${code}`);
} finally {
  await close();
}
const { size } = statSync(out);
if (size > MAX_BYTES) throw new Error("setup.mp4 is over 5 MB");
console.log(`setup.mp4: ${total.toFixed(1)} seconds, ${Math.round(size / 1024)} KB`);
