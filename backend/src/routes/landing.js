import crypto from "crypto";
import express from "express";
import { isEmail } from "../doorcheck/household.js";
import { createLogger } from "../logger.js";
import { joinWaitlist } from "../waitlist.js";
import { contentPolicy } from "../webSafety.js";

const log = createLogger("landing");

/**
 * The public page about DoorCheck, and its waitlist:
 *   GET  /about     - the page. The doorbell demo needs JavaScript; the rest doesn't.
 *   POST /waitlist  - the form on it
 *
 * Ring doesn't allow promoting an app before it approves it, so search engines
 * are asked to leave this page out. Remove that once DoorCheck is approved.
 *
 * What it says must match what DoorCheck does, and follow Ring's marketing
 * guidelines (docs/RING_PLATFORM_NOTES.md). Until DoorCheck is listed, it can't
 * say it's in the Ring Appstore or show the badge.
 */
export function landingRouter({ supportEmail }) {
  const router = express.Router();
  // The demo is the only script this page may run.
  const policy = contentPolicy({ scripts: `'sha256-${crypto.createHash("sha256").update(DEMO).digest("base64")}'` });
  const send = (res, status, state) =>
    res.status(status).set({ "Cache-Control": "no-cache", "X-Robots-Tag": "noindex", "Content-Security-Policy": policy }).type("html").send(page({ supportEmail, ...state }));

  router.get("/about", (req, res) => send(res, 200, { joined: "joined" in req.query }));

  // Errors are shown at this address, so someone may reload or save it.
  router.get("/waitlist", (_req, res) => res.redirect(303, "/about#waitlist"));

  router.post("/waitlist", express.urlencoded({ extended: false, limit: "2kb" }), async (req, res) => {
    const email = String(req.body?.email ?? "").trim();
    // People can't see this field, so only a script fills it in.
    if (req.body?.website) return res.redirect(303, "/about?joined#waitlist");
    if (!isEmail(email)) {
      return send(res, 400, { email, error: "Check your email address. It should look like name@example.com." });
    }
    try {
      if (!(await joinWaitlist(email))) {
        return send(res, 429, { email, error: "Too many people signed up today. Try again tomorrow." });
      }
    } catch (err) {
      log.error("could not save a signup", { error: err.name });
      return send(res, 500, { email, error: "That didn't work. Try again in a few minutes." });
    }
    log.info("waitlist signup");
    return res.redirect(303, "/about?joined#waitlist");
  });

  return router;
}

const escapeHtml = (text) =>
  text.replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]);

const STYLES = `
:root { --paint: #155e57; --paint-dark: #0d3f3a; --lamp: #f2b544; --wall: #dfeae7; --paper: #fff; --ink: #11302c; --soft: #3c5a55; }
* { box-sizing: border-box; }
html { scroll-behavior: smooth; }
@supports (-webkit-touch-callout: none) { html { font: -apple-system-body; } }
body { margin: 0; background: var(--paper); color: var(--ink); font: 1.1875rem/1.55 system-ui, -apple-system, "Segoe UI", Roboto, sans-serif; overflow-wrap: break-word; }
a { color: var(--paint); }
a:focus-visible, button:focus-visible, input:focus-visible { outline: 3px solid var(--ink); outline-offset: 3px; }
.wrap { width: 100%; max-width: 1120px; margin: 0 auto; padding: 0 24px; }
h1, h2 { line-height: 1.08; letter-spacing: -0.025em; font-weight: 800; text-wrap: balance; margin: 0; }
h1 { font-size: clamp(2.5rem, 6.2vw, 4.5rem); }
h2 { font-size: clamp(1.875rem, 4vw, 2.875rem); }
p { margin: 18px 0 0; max-width: 36em; }
.button { display: inline-flex; align-items: center; justify-content: center; min-height: 52px; padding: 12px 24px; border: 2px solid transparent; border-radius: 10px; background: var(--paint); color: #fff; font: inherit; font-weight: 700; text-decoration: none; cursor: pointer; }
.button.quiet { background: transparent; border-color: var(--paint); color: var(--paint); }

.porch { background: var(--wall); overflow: hidden; }
.site { display: flex; flex-wrap: wrap; justify-content: space-between; align-items: center; padding-top: 14px; }
.site a { display: inline-flex; align-items: center; gap: 10px; min-width: 48px; min-height: 48px; color: var(--ink); }
.site .name { font-weight: 800; font-size: 1.375rem; text-decoration: none; }
.hero { display: grid; grid-template-columns: minmax(0, 1fr) 440px; gap: 48px; align-items: end; }
.hero > div:first-child { align-self: center; padding: 40px 0 72px; }
.hero .button { margin-top: 30px; }

.scene { position: relative; height: 620px; }
.door { position: absolute; right: 0; bottom: 0; width: 310px; height: 590px; }
.visitor { opacity: 0; transform: translateX(46px); transition: opacity .5s, transform .7s ease-out; }
.rung .visitor { opacity: 1; transform: none; }
.bell { position: absolute; left: 0; top: 150px; width: 112px; padding: 0; border: 0; background: none; color: var(--ink); font: inherit; font-weight: 700; line-height: 1.25; cursor: pointer; }
.bell span { display: block; width: 76px; height: 76px; margin: 0 auto 12px; border-radius: 50%; background: var(--lamp); border: 14px solid var(--paint-dark); }
.bell:active span { background: #fff; }
.phone { position: absolute; left: 0; right: 24px; bottom: 28px; padding: 20px; border-radius: 18px; background: var(--paper); border: 3px solid var(--paint-dark); }
.phone p { margin: 0; }
.phone .title { font-weight: 800; font-size: 1.3125rem; }
.phone p + p { margin-top: 4px; }
.answers { display: flex; flex-wrap: wrap; gap: 10px; margin-top: 16px; }
.answers .button { flex: 1 1 130px; padding: 8px 12px; }
[hidden] { display: none !important; }

section { padding: 88px 0; }
.split { display: grid; grid-template-columns: minmax(0, 1fr) minmax(0, 1fr); gap: 64px; align-items: center; }
.steps { margin: 40px 0 0; padding: 0; list-style: none; counter-reset: step; display: grid; grid-template-columns: repeat(4, minmax(0, 1fr)); gap: 32px; }
.steps li { counter-increment: step; padding-top: 16px; border-top: 4px solid var(--paint); }
.steps li::before { content: counter(step); display: block; font-weight: 800; font-size: 1.75rem; color: var(--paint); }
.steps strong { font-size: 1.3125rem; }
.card-side { background: var(--wall); }
.sheet { justify-self: center; width: 100%; max-width: 430px; padding: 36px 32px; background: var(--paper); color: #000; transform: rotate(-1.5deg); border: 1px solid #a9bfba; }
.sheet p { margin: 0; font-size: 1.3125rem; line-height: 1.35; }
.sheet p:first-child { font-size: 2.0625rem; font-weight: 800; line-height: 1.15; }
.sheet p + p { margin-top: 18px; }
.facts { padding: 0; margin: 22px 0 0; list-style: none; }
.facts li { padding: 14px 0; border-top: 1px solid #a9bfba; }
.facts li:last-child { border-bottom: 1px solid #a9bfba; }
.facts + h2 { margin-top: 0; }

.waitlist { background: var(--paint); color: #fff; }
.waitlist a { color: #fff; }
.waitlist a:focus-visible, .waitlist button:focus-visible, .waitlist input:focus-visible { outline-color: var(--lamp); }
.waitlist form { margin-top: 28px; max-width: 560px; }
.waitlist label { display: block; font-weight: 700; margin-bottom: 8px; }
.row { display: flex; flex-wrap: wrap; gap: 12px; }
.waitlist input[type=email] { flex: 1 1 260px; min-width: 0; min-height: 52px; padding: 12px 14px; border: 2px solid #fff; border-radius: 10px; background: #fff; color: #000; font: inherit; }
.waitlist .button { background: var(--lamp); color: #102b28; }
.problem { margin: 0 0 14px; padding: 12px 16px; background: #fff; color: #9b1c1c; font-weight: 700; border-radius: 10px; }
.done { font-size: 1.4375rem; font-weight: 700; }
.trap { display: none; }

footer { background: var(--paint-dark); color: #fff; padding: 28px 0 48px; }
footer a { color: #fff; display: inline-flex; align-items: center; justify-content: center; min-width: 48px; min-height: 48px; margin-right: 24px; }

@media (max-width: 940px) {
  .hero, .split { grid-template-columns: minmax(0, 1fr); }
  .hero { gap: 0; }
  .hero > div:first-child { padding: 28px 0 32px; }
  .scene { width: 100%; max-width: 440px; margin: 0 auto; }
  .steps { grid-template-columns: repeat(2, minmax(0, 1fr)); }
  section { padding: 64px 0; }
  .split { gap: 40px; }
}
@media (max-width: 560px) {
  .steps { grid-template-columns: minmax(0, 1fr); }
  .scene { height: 560px; }
  .door { width: min(236px, 64vw); height: 530px; }
  .bell { width: 88px; top: 96px; }
  .phone { right: 0; }
  .sheet { padding: 28px 22px; }
}
/* A phone with its text set large: the alert no longer fits over the door. */
@media (max-width: 19em) {
  .scene { display: grid; gap: 24px; justify-items: center; height: auto; padding-bottom: 28px; }
  .bell, .door, .phone { position: static; }
  .bell { order: -1; width: auto; }
  .door { width: auto; height: 380px; }
}
@media (prefers-reduced-motion: reduce) {
  html { scroll-behavior: auto; }
  .visitor { transition: none; }
}`;

const DOOR = `<svg class="door" viewBox="0 0 310 590" preserveAspectRatio="xMidYMin slice" aria-hidden="true">
<defs><clipPath id="glass"><rect x="62" y="66" width="186" height="236" rx="6"/></clipPath><filter id="frost" x="-20%" y="-20%" width="140%" height="140%"><feGaussianBlur stdDeviation="7"/></filter></defs>
<path d="M0 590V20A20 20 0 0 1 20 0H290A20 20 0 0 1 310 20V590Z" fill="#0d3f3a"/>
<path d="M16 590V30A14 14 0 0 1 30 16H280A14 14 0 0 1 294 30V590Z" fill="#155e57"/>
<rect x="54" y="58" width="202" height="252" rx="10" fill="#0d3f3a"/>
<rect x="62" y="66" width="186" height="236" rx="6" fill="#c5ded8"/>
<g clip-path="url(#glass)"><g class="visitor"><g filter="url(#frost)"><circle cx="156" cy="152" r="37" fill="#47706a"/><path d="M84 320c0-84 26-122 72-122s72 38 72 122z" fill="#47706a"/></g></g></g>
<path d="M155 66V302M62 184H248" stroke="#0d3f3a" stroke-width="7"/>
<rect x="54" y="346" width="90" height="190" rx="8" fill="none" stroke="#0d3f3a" stroke-width="7"/><rect x="166" y="346" width="90" height="190" rx="8" fill="none" stroke="#0d3f3a" stroke-width="7"/>
<circle cx="276" cy="330" r="10" fill="#f2b544"/></svg>`;

// Everything is on the page without it. This turns the alert into a demo.
const DEMO = `
const $ = (id) => document.getElementById(id);
const scene = $("scene"), bell = $("bell"), phone = $("phone"), title = $("title"), text = $("text"), answers = $("answers"), again = $("again");
function start() {
  scene.classList.remove("rung");
  phone.hidden = true;
  bell.hidden = false;
}
bell.addEventListener("click", () => {
  scene.classList.add("rung");
  title.textContent = "Someone's at Mom's door";
  text.textContent = "Nobody's expected. You look at the photo, then answer.";
  answers.hidden = false;
  again.hidden = true;
  phone.hidden = false;
  title.focus();
});
answers.addEventListener("click", (event) => {
  const choice = event.target.dataset.say;
  if (!choice) return;
  title.textContent = "You answered: " + event.target.textContent;
  text.textContent = "Now call Mom and tell her " + choice + " Family members with notifications on are told you answered.";
  answers.hidden = true;
  again.hidden = false;
  title.focus();
});
again.addEventListener("click", () => { start(); bell.focus(); });
start();`;

const page = ({ supportEmail, joined = false, email = "", error = "" }) => `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${error ? "Problem: " : ""}Look before your parent opens the door - DoorCheck</title>
<meta name="description" content="When someone rings your parent's doorbell and nobody's expected, DoorCheck alerts your family so you can look and call. Compatible with Ring Video Doorbells.">
<meta property="og:title" content="DoorCheck">
<meta property="og:description" content="When Mom's doorbell rings, you can look too.">
<link rel="icon" type="image/svg+xml" href="/favicon.svg">
<style>${STYLES}</style>
</head>
<body>
<header class="porch"><div class="wrap site"><a class="name" href="/about"><img src="/favicon.svg" alt="" width="36" height="36">DoorCheck</a><a href="/">Sign in</a></div></header>
<main>
<div class="porch"><div class="wrap hero">
<div>
<h1>When Mom's doorbell rings, you can look too</h1>
<p>DoorCheck is for families with an older parent at home. When someone rings and nobody's expected, it alerts you, shows you the door, and asks you to call. It's compatible with Ring Video Doorbells.</p>
<a class="button" href="#waitlist">Tell me when it's ready</a>
</div>
<div class="scene rung" id="scene">
${DOOR}
<button class="bell" id="bell" type="button" hidden><span></span>Ring the doorbell</button>
<div class="phone" id="phone" role="group" aria-label="Example alert">
<p class="title" id="title" tabindex="-1">Someone's at Mom's door</p>
<p id="text">Nobody's expected. You look at the photo, answer, and call Mom.</p>
<div class="answers" id="answers" hidden><button class="button" type="button" data-say="it's OK to open.">OK to open</button><button class="button quiet" type="button" data-say="not to open.">Don't open</button></div>
<div class="answers" id="again" hidden><button class="button quiet" type="button">Start again</button></div>
</div>
</div>
</div>
</div>

<section><div class="wrap">
<h2>What happens after a ring</h2>
<ol class="steps">
<li><strong>You get an alert.</strong><br>It comes to your phone, with email as a backup.</li>
<li><strong>You look.</strong><br>See a photo from the doorbell, if there is one, or watch live.</li>
<li><strong>You answer.</strong><br>Choose OK to open or Don't open. If you don't answer within a minute, the next person in your family is alerted.</li>
<li><strong>You call.</strong><br>Call your parent from the same page, if you've saved their number. Family members with notifications on are told who answered.</li>
</ol>
</div></section>

<section class="card-side"><div class="wrap split">
<div>
<h2>Your parent doesn't need an app</h2>
<p>DoorCheck doesn't speak to your parent. A card by the door does. You print it in large type with your family's names and numbers, and it reminds them to wait for your call.</p>
<p>So talk it over together first. It works when your parent wants the second look too.</p>
</div>
<div class="sheet" role="img" aria-label="Example door card: Not expecting anyone? Don't open yet. Wait for a call from Maya, or call them. A real bank, government office, or tech company will never send someone to collect cash or gold. If you feel unsafe, call 911.">
<p>Not expecting anyone? Don't open yet.</p>
<p>Wait for a call from Maya, or call them.</p>
<p>A real bank, government office, or tech company will never send someone to collect cash or gold.</p>
<p>If you feel unsafe, call 911.</p>
</div>
</div></section>

<section><div class="wrap">
<h2>Quiet when the aide comes at nine</h2>
<p>Add the visits you're expecting, like a home aide on weekday mornings or a plumber on Friday. A ring during those times doesn't raise an alert. You can also pause alerts while you're visiting.</p>
</div></section>

<section class="card-side"><div class="wrap split" style="align-items: start">
<div>
<h2>What it doesn't do</h2>
<ul class="facts">
<li>It doesn't identify visitors. There's no facial recognition.</li>
<li>It doesn't record video.</li>
<li>It doesn't lock or open the door.</li>
<li>It isn't an emergency service, and an alert can be late or missing. If anyone feels unsafe, call 911.</li>
</ul>
</div>
<div>
<h2>What you need</h2>
<ul class="facts">
<li>A Ring Video Doorbell at your parent's home in the US, with end-to-end encryption turned off</li>
<li>A Ring subscription for that doorbell, so there are photos to see</li>
<li>A phone or computer with a web browser for each family member, up to five people. On an iPhone, notifications need iOS 16.4 or later and DoorCheck added to the Home Screen.</li>
<li>The price we're planning: $7.99 a month per doorbell for the whole family, after a 7-day free trial. Ring charges the same for every camera you share with DoorCheck, so share only the doorbell.</li>
</ul>
</div>
</div></section>

<section class="waitlist" id="waitlist"><div class="wrap">
<h2>Be there when it's ready</h2>
${
  joined
    ? `<p class="done" role="status">You're on the list. We'll email you once, when DoorCheck is ready.</p>
<p>Changed your mind? Write to <a href="mailto:${encodeURIComponent(supportEmail).replace("%40", "@")}">${escapeHtml(supportEmail)}</a> and we'll take you off.</p>`
    : `<p>We're still testing DoorCheck. Leave your email address and we'll write once, when you can use it. Then we delete your address.</p>
<form method="post" action="/waitlist">
${error ? `<p class="problem" id="problem" role="alert">${escapeHtml(error)}</p>` : ""}
<label for="email">Your email address</label>
<div class="row"><input id="email" name="email" type="email" autocomplete="email" maxlength="254" required value="${escapeHtml(email)}"${error ? ' aria-invalid="true" aria-describedby="problem" autofocus' : ""}><button class="button">Tell me when it's ready</button></div>
<div class="trap"><label for="website">Leave this empty</label><input id="website" name="website" tabindex="-1" autocomplete="off"></div>
</form>
<p>We only use it for that email. <a href="/privacy">Read the privacy policy</a>.</p>`
}
</div></section>
</main>
<footer><div class="wrap">
<nav aria-label="More about DoorCheck"><a href="/privacy">Privacy</a><a href="/terms">Terms</a><a href="/support">Support</a></nav>
<p>DoorCheck is an independent app. It isn't made or endorsed by Ring or Amazon.</p>
</div></footer>
<script>${DEMO}</script>
</body>
</html>`;
