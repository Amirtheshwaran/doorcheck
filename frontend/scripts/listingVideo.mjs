// Makes local/setup.mp4, the Appstore video: 30 seconds, captions on screen.
// Run `npm run build` first, then `npm run listing:video`. Add `-- 12.5` to
// save one moment as local/still.png instead.
//
// The video stays out of the repo: its badge says DoorCheck is in the Appstore,
// and Ring asks to see videos before they're published.
//
// It needs things that aren't in the repo either:
// - ffmpeg, on the PATH or named in FFMPEG
// - Ring's badge, saved as local/Ring_Appstore_Badge_US_EN.svg. The link is in
//   Ring's Marketing Guidelines, which also say not to change or animate it.
// - optionally, the voice: local/voice/1.wav to 8.wav, one for each line below

import { spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { alertTitle, pushBody } from "../../backend/src/doorcheck/messages.js";
import { defaults } from "../test/screens.js";
import { soundtrack } from "./listingSound.mjs";
import { start } from "./listingScreens.mjs";

const at = (path) => fileURLToPath(new URL(path, import.meta.url));
const LOCAL = "../../local/";
const FPS = 30;
const SECONDS = 29.8; // Ring's limit is 30
const MAX_BYTES = 5 * 1024 * 1024;
const PAGES = 6; // frames are drawn on this many pages at once

// When each line is said, and when its caption leaves. The second is on the
// screen in big letters, so it has no caption.
const LINES = [
  [1.7, 5.1, "Mom's doorbell rings. She isn't expecting anyone."],
  [5.7, 5.7, "And you're an hour away."],
  [8.9, 10.7, "Meet DoorCheck."],
  [11.3, 14.6, "When nobody's expected, your family gets an alert."],
  [15.1, 17.6, "See a photo, or watch live."],
  [18.1, 21.4, "Say if it's OK to open. Then call her."],
  [22, 25.5, "Link your Ring doorbell, add your family, and you're ready."],
  [26.4, 29.6, "DoorCheck. Look before the door opens."],
];
const DOORBELL = 0.5;
const PING = 11.5;
const LIFT = 8.4;

const icon = readFileSync(at("../public/favicon.svg"), "utf8");
const badge = readFileSync(at(`${LOCAL}Ring_Appstore_Badge_US_EN.svg`), "utf8");
const { browser, open, close } = await start();

const SCREEN = { width: 390, height: 844 };
async function shoot(page) {
  await page.evaluate(() => {
    document.activeElement.blur();
    window.scrollTo(0, 0);
  });
  const image = `data:image/png;base64,${(await page.screenshot({ scale: "device" })).toString("base64")}`;
  await page.close();
  return image;
}

async function shootAll() {
  const [visit, answered, linked, setup, family] = await Promise.all([
    open("visit", SCREEN),
    open("visit", SCREEN),
    open("linked", SCREEN),
    open("setup", SCREEN, {
      "GET /api/household": { household: null },
      "GET /api/household/devices": { doorbells: [{ id: "d1", name: "Front Door", online: true, timeZone: "America/New_York" }], others: [] },
    }),
    open("family", SCREEN, {
      "GET /api/family": { ...defaults["GET /api/family"], invites: defaults["GET /api/family"].invites.slice(0, 1) },
    }),
  ]);
  const button = await visit.getByRole("button", { name: "OK to open", exact: true }).boundingBox();
  await answered.getByRole("button", { name: "OK to open", exact: true }).click();
  await answered.getByText("Call Mom now").first().waitFor();
  await setup.getByLabel("Front Door").check();
  await setup.fill("#parentName", "Rose");
  await setup.fill("#nickname", "Mom");
  const [v, a, l, s, f] = await Promise.all([visit, answered, linked, setup, family].map(shoot));
  return { visit: v, answered: a, linked: l, setup: s, family: f, button };
}
const shots = await shootAll();

const ring = { parent: "Mom", at: Date.parse("2027-01-12T14:14:00-05:00"), timeZone: "America/New_York", parentNotTold: true };
const phone = (id, inside) => `<div class="phone" id="${id}"><div class="glass">${inside}</div></div>`;
const screen = (image, id = "") => `<img ${id && `id="${id}"`} src="${image}" alt="">`;

const HALL = `<svg id="hall" viewBox="0 0 1280 720"><defs>
<radialGradient id="wall" cx="50%" cy="50%" r="50%"><stop offset="0" stop-color="#17302c"/><stop offset=".45" stop-color="#0a1715"/><stop offset="1" stop-color="#030706"/></radialGradient>
<linearGradient id="wood" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#1b5a52"/><stop offset=".6" stop-color="#113f39"/><stop offset="1" stop-color="#0a2623"/></linearGradient>
<radialGradient id="day" cx="50%" cy="38%" r="75%"><stop offset="0" stop-color="#ffe9bd"/><stop offset=".5" stop-color="#f2b544"/><stop offset="1" stop-color="#9a6420"/></radialGradient>
<linearGradient id="spill" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#f2b544" stop-opacity=".5"/><stop offset="1" stop-color="#f2b544" stop-opacity="0"/></linearGradient>
<radialGradient id="brass"><stop offset="0" stop-color="#ffe2a0"/><stop offset="1" stop-color="#a8701c"/></radialGradient>
<filter id="soft" x="-60%" y="-60%" width="220%" height="220%"><feGaussianBlur stdDeviation="9"/></filter><filter id="glow" x="-100%" y="-100%" width="300%" height="300%"><feGaussianBlur stdDeviation="46"/></filter>
<clipPath id="pane"><rect x="546" y="124" width="188" height="250" rx="4"/></clipPath></defs>
<rect x="-2000" y="-2000" width="5280" height="4720" fill="#030706"/><rect width="1280" height="720" fill="url(#wall)"/>
<rect id="halo" x="520" y="96" width="240" height="300" fill="#f2b544" filter="url(#glow)" opacity=".4"/>
<rect x="484" y="62" width="312" height="580" rx="4" fill="#0b2421"/><rect x="498" y="76" width="284" height="566" rx="3" fill="url(#wood)"/>
<rect x="534" y="112" width="212" height="274" rx="6" fill="#0a2320"/><rect x="546" y="124" width="188" height="250" rx="4" fill="url(#day)"/>
<g clip-path="url(#pane)"><g id="visitor" fill="#33200c"><g filter="url(#soft)"><circle cx="640" cy="222" r="37"/><path d="M566 400C566 306 594 274 640 274S714 306 714 400Z"/></g></g></g>
<path d="M640 124V374M546 249H734" stroke="#0a2320" stroke-width="7"/>
<g fill="none" stroke="#0a2623" stroke-width="5"><rect x="534" y="424" width="96" height="176" rx="4"/><rect x="650" y="424" width="96" height="176" rx="4"/></g><g fill="none" stroke="#2b7369" stroke-width="1.5" opacity=".6"><rect x="538" y="428" width="88" height="168" rx="3"/><rect x="654" y="428" width="88" height="168" rx="3"/></g>
<circle cx="764" cy="404" r="9" fill="url(#brass)"/>
<path id="light" d="M520 642H760L900 760H380Z" fill="url(#spill)" filter="url(#soft)"/></svg>`;

const HTML = `<!doctype html><style>
* { box-sizing: border-box; }
body { margin: 0; width: 1280px; height: 720px; overflow: hidden; background: #030706; color: #f4f1e8; font-family: "Segoe UI Variable Display", "Segoe UI", system-ui, sans-serif; }
.layer { position: absolute; inset: 0; opacity: 0; }
#hall { position: absolute; inset: 0; width: 1280px; height: 720px; overflow: visible; }
#away { display: grid; place-items: center; font-size: 62px; font-weight: 300; letter-spacing: -.01em; padding-top: 250px; }
#logo { display: grid; place-content: center; justify-items: center; gap: 26px; }
#logo svg { width: 118px; height: 118px; }
#logo b { font-size: 92px; font-weight: 600; letter-spacing: -.035em; line-height: 1; }
.lit { background: radial-gradient(60% 70% at 62% 42%, #14302c 0, #081311 55%, #030706 100%); }
.stage { position: absolute; inset: 0; perspective: 1700px; }
.phone { position: absolute; left: 50%; top: 50%; width: 414px; height: 868px; margin: -434px -207px; border-radius: 62px; padding: 12px; background: linear-gradient(135deg, #48605c, #121d1b 30%, #0a1210 70%, #33504b); box-shadow: 0 50px 120px #000c, 0 0 110px #f2b5441c; }
.glass { position: relative; width: 390px; height: 844px; border-radius: 51px; overflow: hidden; background: #eaf1ef; }
.glass img { position: absolute; inset: 0; width: 390px; height: 844px; }
.lock { position: absolute; inset: 0; background: radial-gradient(90% 60% at 50% 12%, #1f5a52, #0b211e 60%, #06110f); text-align: center; }
.clock { margin-top: 118px; font-size: 94px; font-weight: 300; line-height: 1; letter-spacing: -.03em; }
.date { font-size: 20px; opacity: .8; margin-top: 74px; margin-bottom: -106px; }
#note { position: absolute; left: 14px; right: 14px; top: 290px; display: flex; gap: 14px; padding: 18px; border-radius: 24px; background: #f4f1e8; color: #10211f; text-align: left; font: 17px/1.36 "Segoe UI", system-ui, sans-serif; }
#note svg { flex: none; width: 42px; height: 42px; }
.copy { position: absolute; left: 96px; top: 50%; width: 470px; transform: translateY(-50%); font-size: 58px; line-height: 1.08; font-weight: 300; letter-spacing: -.02em; }
.press { position: absolute; border-radius: 10px; border: 3px solid #f2b544; }
#end { display: block; }
#end .side { position: absolute; left: 96px; top: 168px; width: 480px; }
#end .brand { display: flex; align-items: center; gap: 20px; font-size: 62px; font-weight: 600; letter-spacing: -.035em; }
#end .brand svg { width: 76px; height: 76px; }
#end p { margin: 22px 0 0; font-size: 31px; font-weight: 300; line-height: 1.3; }
#end small { display: block; margin-top: 18px; font-size: 19px; line-height: 1.4; color: #c2cfcb; }
.badge { position: absolute; left: 96px; width: 205px; height: 75px; opacity: 0; }
.badge svg { display: block; width: 205px; height: 75px; }
#shade { position: absolute; inset: 0; background: radial-gradient(75% 85% at 50% 45%, transparent 55%, #000a 100%); }
#caption { position: absolute; left: 0; right: 0; bottom: 34px; text-align: center; font-size: 25px; font-weight: 500; }
#caption span { display: inline-block; padding: 7px 16px; border-radius: 8px; background: #030706d9; }
</style>
<div class="layer" id="door">${HALL}</div>
<div class="layer" id="away">You're an hour away.</div>
<div class="layer" id="logo">${icon}<b>DoorCheck</b></div>
<div class="layer lit" id="alert"><div class="copy">Nobody's expected.<br>Your family knows.</div><div class="stage">${phone("p1", `<div class="lock"><div class="date">Tuesday, January 12</div><div class="clock">2:14</div><div id="note">${icon}<div><b>${alertTitle("FAMILY_ALERT", ring)}</b><br>${pushBody("FAMILY_ALERT", ring)}</div></div></div>`)}</div></div>
<div class="layer lit" id="look"><div class="stage">${phone("p2", `${screen(shots.visit)}${screen(shots.answered, "answered")}<div class="press" id="press" style="left:${shots.button.x - 5}px;top:${shots.button.y - 5}px;width:${shots.button.width + 10}px;height:${shots.button.height + 10}px"></div>`)}</div></div>
<div class="layer lit" id="setup"><div class="stage">${phone("p3", screen(shots.linked))}${phone("p4", screen(shots.setup))}${phone("p5", screen(shots.family))}</div></div>
<div class="layer" id="end"><div class="side"><div class="brand">${icon}DoorCheck</div><p>Look before the door opens.</p><small>Alerts can be late or missed.<br>In an emergency, call 911.</small></div></div>
<div id="shade"></div>
<div class="badge" id="badge1" style="top:560px">${badge}</div><div class="badge" id="badge2" style="top:470px">${badge}</div>
<div id="caption"><span></span></div>`;

/** Runs in the page: put everything where it is at `t` seconds. */
function pose(t, lines) {
  const $ = (id) => document.getElementById(id);
  const part = (a, b) => Math.min(1, Math.max(0, (t - a) / (b - a)));
  const ease = (a, b) => ((x) => x * x * x * (x * (6 * x - 15) + 10))(part(a, b));
  const mix = (a, b, x) => a + (b - a) * x;
  const during = (a, b, fade = 0.45) => Math.min(ease(a, a + fade), 1 - ease(b - fade, b));
  const set = (id, opacity, transform) => {
    const el = $(id);
    el.style.opacity = opacity;
    el.style.visibility = opacity ? "visible" : "hidden";
    if (transform !== undefined) el.style.transform = transform;
  };

  // The hallway: a slow push in, then the door falls away into the dark. It's back at the end.
  const last = t >= 25.4;
  const push = mix(1.02, 1.16, part(0, 5.4));
  const fall = ease(5, 8.2);
  const size = last ? mix(1.1, 1.17, part(25.4, 29.8)) : Math.exp(mix(Math.log(push), Math.log(0.085), fall));
  set("door", last ? ease(25.4, 26.2) : 1 - ease(8.1, 8.6), `translate(${last ? 290 : 0}px, ${last ? 10 : mix(0, -46, fall)}px) scale(${size})`);
  const arrive = last ? 0 : ease(0.1, 1.5);
  $("visitor").setAttribute("transform", `translate(${mix(70, 0, arrive)} ${mix(8, 0, arrive)})`);
  $("visitor").style.opacity = last ? 0 : arrive;
  $("halo").style.opacity = mix(0.4, 0.62, last ? 1 : ease(0.4, 0.8) * (1 - ease(1, 3)));

  set("away", during(5.9, 8.4, 0.6), `translateY(${mix(14, 0, ease(5.9, 6.9))}px)`);
  set("logo", during(8.3, 11, 0.5), `scale(${mix(0.93, 1.03, part(8.3, 11))})`);

  // The alert arrives on a locked phone.
  set("alert", during(10.8, 15, 0.5));
  $("p1").style.transform = `translate3d(270px, ${mix(150, 96, ease(10.8, 14.8))}px, 0) rotateY(${mix(-24, -11, ease(10.8, 14.8))}deg) rotateX(4deg) scale(${mix(0.94, 1.06, part(10.8, 15))})`;
  $("note").style.opacity = ease(11.4, 11.75);
  $("note").style.transform = `translateY(${mix(-34, 0, ease(11.4, 11.95))}px) scale(${mix(0.94, 1, ease(11.4, 11.95))})`;
  document.querySelector(".copy").style.opacity = ease(12, 12.8);

  // The visit: close on the photo, down to the buttons, a press, and what to do next.
  set("look", during(14.6, 21.9, 0.5));
  const down = ease(17.5, 18.7);
  const back = ease(19.9, 21);
  const zoom = mix(mix(mix(1.25, 1.62, part(14.6, 17.6)), 1.75, down), 1.3, back);
  const y = mix(mix(mix(-200, -300, part(14.6, 17.6)), -345, down), -150, back);
  $("p2").style.transform = `translateY(${y}px) rotateY(${mix(mix(9, 3, part(14.6, 17.6)), -5, ease(17.5, 21.9))}deg) scale(${zoom})`;
  $("press").style.opacity = during(19, 19.75, 0.2);
  $("press").style.transform = `scale(${mix(1.08, 1, ease(19, 19.35))})`;
  $("answered").style.opacity = ease(19.7, 20);

  // Setting up: three screens glide past.
  set("setup", during(21.5, 25.6, 0.4));
  ["p3", "p4", "p5"].forEach((id, n) => {
    const inn = ease(21.5 + n * 0.45, 22.7 + n * 0.45);
    const drift = mix(26, -26, part(21.5, 25.9));
    $(id).style.transform = `translate3d(${(n - 1) * 372 + drift}px, ${mix(330, 62 + Math.abs(n - 1) * 26, inn)}px, ${-Math.abs(n - 1) * 130}px) rotateY(${(1 - n) * 17}deg) scale(.82)`;
    $(id).style.opacity = inn;
  });

  set("end", ease(26, 26.7));
  // Ring's badge doesn't move or fade.
  $("badge1").style.opacity = t < 5 ? 1 : 0;
  $("badge2").style.opacity = t >= 26 ? 1 : 0;

  const line = lines.find(([from, until]) => t >= from && t < until);
  $("caption").style.opacity = line ? Math.min(1, (t - line[0]) / 0.15, (line[1] - t) / 0.15) : 0;
  if (line) $("caption").firstElementChild.textContent = line[2];
}

async function newPage() {
  const page = await browser.newPage({ viewport: { width: 1280, height: 720 }, deviceScaleFactor: 1.5 });
  await page.setContent(HTML);
  await page.evaluate(() => Promise.all([...document.images].map((i) => i.decode())));
  await page.evaluate(`window.pose = ${pose}`);
  return page;
}
const draw = async (page, t, options) => {
  await page.evaluate(([time, lines]) => window.pose(time, lines), [t, LINES]);
  return page.screenshot(options);
};

const only = process.argv.slice(2).map(Number);
try {
  mkdirSync(at(LOCAL), { recursive: true });
  if (only.length) {
    const page = await newPage();
    for (const t of only) writeFileSync(at(`${LOCAL}still${only.length > 1 ? `-${t}` : ""}.png`), await draw(page, t, {}));
  } else {
    await makeVideo();
  }
} finally {
  await close();
}

async function makeVideo() {
  const music = at(`${LOCAL}music.wav`);
  writeFileSync(music, soundtrack(SECONDS, { doorbell: DOORBELL, ping: PING, lift: LIFT }));
  const voices = LINES.map(([from], n) => ({ from, file: at(`${LOCAL}voice/${n + 1}.wav`) })).filter(({ file }) => existsSync(file));
  const mix = voices.map(({ from }, n) => `[${n + 2}:a]aresample=48000,aformat=channel_layouts=stereo,adelay=${Math.round(from * 1000)}:all=1[v${n}]`);
  const filters = [...mix, `[1:a]volume=${voices.length ? 0.7 : 1.3}[m]`, `[m]${voices.map((_, n) => `[v${n}]`).join("")}amix=inputs=${voices.length + 1}:duration=first:normalize=0,volume=${voices.length ? 4.5 : 0}dB,alimiter=limit=0.85:level=0[a]`];

  const out = at(`${LOCAL}setup.mp4`);
  const ffmpeg = spawn(
    process.env.FFMPEG || "ffmpeg",
    ["-y", "-loglevel", "error", "-f", "image2pipe", "-framerate", FPS, "-c:v", "mjpeg", "-i", "-", "-i", music, ...voices.flatMap(({ file }) => ["-i", file]),
      "-filter_complex", filters.join(";"), "-vf", "scale=out_color_matrix=bt709:out_range=tv,format=yuv420p", "-colorspace", "bt709", "-color_primaries", "bt709", "-color_trc", "bt709", "-map", "0:v", "-map", "[a]", "-c:v", "libx264", "-preset", "slow", "-crf", "21", "-maxrate", "1150k", "-bufsize", "2300k",
      "-c:a", "aac", "-b:a", "128k", "-t", SECONDS, "-movflags", "+faststart", out].map(String),
    { stdio: ["pipe", "inherit", "inherit"] }
  );
  const finished = once(ffmpeg, "close");

  const pages = await Promise.all(Array.from({ length: PAGES }, newPage));
  const frames = Math.round(SECONDS * FPS);
  for (let f = 0; f < frames; f += PAGES) {
    const images = await Promise.all(pages.slice(0, frames - f).map((page, n) => draw(page, (f + n) / FPS, { type: "jpeg", quality: 95 })));
    for (const image of images) if (!ffmpeg.stdin.write(image)) await once(ffmpeg.stdin, "drain");
  }
  ffmpeg.stdin.end();
  const [code] = await finished;
  if (code) throw new Error(`ffmpeg stopped with code ${code}`);
  const { size } = statSync(out);
  if (size > MAX_BYTES) throw new Error("setup.mp4 is over 5 MB");
  console.log(`setup.mp4: ${SECONDS} seconds, ${Math.round(size / 1024)} KB, ${voices.length ? "with" : "without"} a voice`);
}
