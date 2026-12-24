import express from "express";

/**
 * Public pages: /privacy, /terms, and /support. They're plain HTML from the
 * server, so they open without signing in and work without JavaScript.
 *
 * What /privacy says must match what DoorCheck does. Check it whenever the app
 * stores, shares, or keeps something new.
 */

const UPDATED = "December 23, 2026";

const escapeHtml = (text) =>
  text.replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]);

const page = (title, body) => `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${title} - DoorCheck</title>
<link rel="icon" type="image/svg+xml" href="/favicon.svg">
<style>
:root { color-scheme: light dark; }
@supports (-webkit-touch-callout: none) { html { font: -apple-system-body; } }
body { margin: 0; background: #fff; color: #11302c; font: 1.125rem/1.6 system-ui, -apple-system, "Segoe UI", Roboto, sans-serif; overflow-wrap: break-word; }
main { max-width: 720px; margin: 0 auto; padding: 0 20px; }
nav { display: flex; flex-wrap: wrap; gap: 0 24px; padding: 8px max(20px, 50% - 360px); background: #0d3f3a; }
nav a { color: #fff; }
nav a:focus-visible { outline-color: #f2b544; }
nav a { display: inline-flex; align-items: center; justify-content: center; min-width: 48px; min-height: 44px; }
main { padding-bottom: 64px; }
h1 { font-size: 2rem; line-height: 1.25; }
h2 { font-size: 1.375rem; margin: 40px 0 8px; }
li { margin: 6px 0; }
a { color: #0f544d; }
a:focus-visible { outline: 3px solid #0f544d; outline-offset: 3px; }
.updated { color: #3c5a55; }
.note { border-left: 4px solid #9b1c1c; padding: 4px 16px; }
@media (prefers-color-scheme: dark) {
  body { background: #12201d; color: #eef4f2; }
  main a { color: #9ed6cb; }
  main a:focus-visible { outline-color: #9ed6cb; }
  .updated { color: #bccbc7; }
  .note { border-color: #ffb4a9; }
}
</style>
</head>
<body>
<nav aria-label="DoorCheck"><a href="/">DoorCheck</a><a href="/about">About</a><a href="/privacy">Privacy</a><a href="/terms">Terms</a><a href="/support">Support</a></nav>
<main>
<h1>${title}</h1>
${body}
</main>
</body>
</html>`;

const EMERGENCY =
  '<p class="note">DoorCheck is not a security system, an alarm, or an emergency service. If you feel unsafe, call 911.</p>';

const deleting = (contact) => `
<ul>
<li><strong>In DoorCheck:</strong> sign in, open the menu at the top right, and choose <em>Settings</em>, then <em>Delete my account and data</em>. DoorCheck tells you when it's done.</li>
<li><strong>In the Ring app:</strong> remove DoorCheck in the Ring Appstore, under My Apps. That deletes your data too.</li>
<li><strong>By email:</strong> write to ${contact}. We may ask you to confirm that the account is yours.</li>
</ul>
<p>Deleting from DoorCheck doesn't end a Ring Appstore subscription. Remove DoorCheck in the Ring app as well.</p>`;

const privacy = (contact) => `
<p class="updated">Last updated ${UPDATED}</p>
<p>DoorCheck alerts a family when someone unexpected rings an older relative's Ring doorbell. This page says what we collect to do that, who else handles it, and how to delete it. We don't sell personal data, show ads, or use your data or your visitors' photos for marketing.</p>

<h2>What we collect</h2>
<ul>
<li><strong>From Ring, after you add DoorCheck:</strong> your Ring account's email address and ID, your devices' names, IDs, settings, and online status, the state and country they're in, your DoorCheck subscription status, and keys that let DoorCheck reach your Ring account. We never get your Ring password.</li>
<li><strong>When someone rings:</strong> the time, motion during the visit, a photo from the doorbell if Ring has one, who was alerted, what your family answered, and which family members watched live video or tapped the call button from an alert.</li>
<li><strong>When live video can't play for the account owner:</strong> the newest picture that camera recorded in the last 24 hours. We pass it from Ring to your browser and don't keep it.</li>
<li><strong>From you:</strong> your relative's name, nickname, phone number, and time zone, the visits you're expecting, and the name and, if you enter it, email address of anyone you invite.</li>
<li><strong>About each family member:</strong> first name, how to refer to them, email address, alert settings, and, for each browser with notifications on, the address its push service gives us.</li>
<li><strong>If you join the waitlist:</strong> your email address and when you joined.</li>
<li><strong>How far you got:</strong> the dates you first linked Ring, finished setup, had a test ring and a visit, answered one, and started or ended a plan. We use them to count how many homes reach each step.</li>
<li><strong>Technical logs:</strong> what the service did and any errors. They can include random IDs, but we keep names, email addresses, phone numbers, and photos out of them.</li>
</ul>
<p>We use one cookie, to keep you signed in until you haven't opened DoorCheck for 7 days. Your browser also remembers that you've seen the introduction, and any alert choices you make before setup is finished. We don't use tracking or advertising cookies.</p>

<h2>What we don't do</h2>
<ul>
<li>We don't identify visitors. There's no facial recognition and no list of people.</li>
<li>We don't record or store video or sound. Live view goes from Ring to your browser.</li>
<li>We don't call or text your relative.</li>
</ul>

<h2>How we use it</h2>
<p>Only to run DoorCheck: to tell whether a ring was expected, alert your family, show them who's there, pass on their answer, email them a weekly summary, sign you in, fix problems, and count how many homes get through each step, so we can see where people get stuck. If you join the waitlist, we email you once, when DoorCheck is ready.</p>

<h2>Who else handles it</h2>
<ul>
<li><strong>Your family circle.</strong> People you invite see alerts, photos, live view without sound while a visit is open, your relative's name and phone number, who answered, who watched live video, and a weekly summary that includes the visits you're expecting and when the doorbell was offline. The account owner can also look back at the last 30 days of visits, with their photos, and sees each member's name, email address, and alert settings, and can change those settings.</li>
<li><strong>The account owner</strong> can watch and hear live video at any time from every camera they share with DoorCheck, not only the doorbell.</li>
<li><strong>Anyone with your links.</strong> For 30 minutes, whoever opens an alert link can see that visit, watch live while it's open, and answer as you. For 7 days, whoever opens your setup link, which is also in the weekly summary, can get your alerts, change your settings, and take you out of the family. Also for 7 days, the first person to use an invitation link can join your family circle, so send it only to the person you're inviting. Don't forward the other two.</li>
<li><strong>Ring</strong> provides the doorbell events, photos, live view, and billing. When you watch live, your browser connects to Ring, so Ring sees your internet address.</li>
<li><strong>Amazon Web Services</strong> stores our data in the United States and sends our email.</li>
<li><strong>Your browser's push service</strong>, such as Apple, Google, Mozilla, or Microsoft, delivers notifications. The content is encrypted on the way to your device.</li>
<li><strong>Google</strong> runs a connection service that live view uses. It sees your internet address, but not the video.</li>
</ul>
<p>We'd also share data if the law required it. Nobody, including the police, has standing access to your doorbell through DoorCheck.</p>

<h2>Who agrees, and how to stop</h2>
<ul>
<li><strong>The Ring account owner</strong> connects DoorCheck on Ring's own screen and picks which devices to share. If your relative owns the account, they do this, or give you permission to.</li>
<li><strong>The person who lives there.</strong> Before you set up DoorCheck, ask them if it's OK that their family sees photos and live video from the doorbell. If they change their mind, remove DoorCheck in the Ring app.</li>
<li><strong>Each family member</strong> gets their own invitation from the account owner and joins by opening it. Nobody is added automatically. The owner can remove one person on the Family page without affecting the others, and that person's links stop working right away.</li>
<li><strong>Visitors.</strong> DoorCheck doesn't tell visitors that the doorbell took a photo. If you think you're in one, write to ${contact}.</li>
</ul>

<h2>How long we keep it</h2>
<ul>
<li>Photos: 30 days, or 7 if the account owner chooses that in Settings. It can take up to 2 days more until they're deleted. Switching to 7 days deletes older photos right away.</li>
<li>Waitlist addresses: until we've sent that one email, and never longer than 6 months. They're kept apart from DoorCheck accounts. To leave the list sooner, write to ${contact}.</li>
<li>Technical logs: 30 days.</li>
<li>When a doorbell was offline for half an hour or more: 45 days, and up to 2 days more until it's deleted. The weekly summary lists these times.</li>
<li>Records of requests to delete an account: 2 years. They hold the dates, whether you asked in DoorCheck or in the Ring app, and a reference number. They don't say who you are.</li>
<li>Records of when our timers ran: 90 days. They hold a random ID and times, and nothing about you.</li>
<li>Sign-in codes: they stop working after 10 minutes and are removed soon after. How many we emailed you that day is kept for up to 4 days, or until you sign in.</li>
<li>When you last chose <em>Sign out on all devices</em>: up to 9 days.</li>
<li>Doorbell events waiting to be handled: up to 5 days, and usually seconds.</li>
<li>Totals, such as how many homes linked in a week, finished setup, or removed DoorCheck: we keep these. They're only numbers, and don't say who.</li>
<li>Everything else, including your visit history: until you delete it.</li>
</ul>

<h2 id="delete">Deleting your data</h2>
${deleting(contact)}
<p>This permanently deletes your household, your family's details, visits, photos, and Ring keys right away. If the email address on your account is on our waitlist, it's deleted too. We don't keep backups of them. The totals above stay, because they don't say who. Technical logs, timer records, and any waiting events go within the times above. When you delete from DoorCheck or the Ring app, we keep a record of the request, without your name, email address, or Ring account. If you delete from DoorCheck, you'll see its reference number at the end.</p>
<p>If you're in someone's family circle, you can block notifications in your browser at any time, and turn off alert emails or the summary email from your setup link. That link works for 7 days. Every summary email also has a link that stops it, which works for 90 days. To leave, open your setup link and choose <em>Leave this family</em>. The account owner can also remove you on the Family page. Either way, your name, email address, alert settings, and notification addresses are deleted right away. Past visits then say "Someone" instead of your name. If your setup link has expired, ask the person who invited you for a new one, or write to ${contact}. The weekly summary has a new link in it too.</p>

<h2>Your choices</h2>
<p>You can change your household's details in DoorCheck, and stop sharing Ring data at any time by removing DoorCheck in the Ring app. For a copy of your data or a correction, or if you think you're in a photo and have a question, write to ${contact}.</p>

<h2>How we protect it</h2>
<p>Data is encrypted when it's sent and stored, and the keys to your Ring account are encrypted again before we save them. No system is perfectly safe. If something goes wrong that affects your data, we'll tell you.</p>

<h2>Children</h2>
<p>DoorCheck is for adults and isn't meant for anyone under 18.</p>

<h2>Changes and contact</h2>
<p>If this policy changes in a way that matters, we'll email account owners before it takes effect. Questions? Write to ${contact}.</p>`;

const terms = (contact) => `
<p class="updated">Last updated ${UPDATED}</p>
<p>By using DoorCheck, you agree to these terms.</p>
${EMERGENCY}

<h2>What DoorCheck does</h2>
<p>When someone rings the doorbell and nobody is expected, DoorCheck alerts the family so they can look and call. It doesn't speak to your relative, lock or open doors, or check who a visitor is.</p>

<h2>What it can't promise</h2>
<p>DoorCheck depends on the doorbell, Ring, the internet, email, and your phone's settings. Alerts, photos, and live view can be late, wrong, or missing. Don't rely on DoorCheck as the only way to keep someone safe, or anywhere a failure could lead to injury or damage.</p>

<h2>Using it fairly</h2>
<ul>
<li>You must be 18 or older, and own the Ring account or have its owner's permission.</li>
<li>Tell the people who live there that their family can see the doorbell's photos and live view, and that you can watch and hear every camera you share with DoorCheck.</li>
<li>Only invite people you trust, and only with their agreement.</li>
<li>Don't use DoorCheck to stalk, harass, shame, or secretly watch anyone, or to break the law.</li>
</ul>
<p>We can suspend an account that breaks these rules. <a href="/support#abuse">Report misuse here</a>.</p>

<h2>Paying and cancelling</h2>
<p>The price and any free trial are shown in the Ring Appstore, which handles all payments. The price is for each doorbell or camera you share with DoorCheck, so share only the doorbell if that's all you need. A trial becomes a paid monthly subscription unless you cancel it first. You can cancel at any time in the Ring app, under My Apps, and DoorCheck keeps working until the end of the period you've paid for. If you cancel during a free trial, it stops right away. Without an active plan DoorCheck is paused: nobody is alerted, and rings aren't saved. Cancel the subscription instead of removing DoorCheck: removing it stops alerts and deletes your data right away.</p>

<h2>Legal details</h2>
<p>DoorCheck is an independent app. It isn't made by Ring or Amazon. As far as the law allows, it's provided as is, without warranties, and we aren't responsible for indirect losses. Nothing here limits rights the law gives you.</p>
<p>You can stop using DoorCheck and <a href="/privacy#delete">delete your data</a> at any time. If these terms change in a way that matters, we'll email account owners first. Questions? Write to ${contact}.</p>`;

const support = (contact, mailto) => `
<p>Write to ${contact} and tell us what you expected and what happened. Please don't send passwords or sign-in codes.</p>
${EMERGENCY}

<h2>Common problems</h2>
<ul>
<li><strong>No sign-in code:</strong> check your spam folder, and that you typed the email address of your Ring account. We send at most 10 codes a day to one address, so if you've asked for that many, try again tomorrow.</li>
<li><strong>No alerts:</strong> check that alerts aren't paused on the Visitors page, that the ring wasn't during an expected visit, that notifications are on for your phone, and that your DoorCheck plan and your Ring plan are both active in the Ring app.</li>
<li><strong>Notifications on iPhone:</strong> you need iOS 16.4 or later. Open your setup link in Safari, tap Share, then Add to Home Screen. Open DoorCheck from the new icon and turn on notifications there. Account owners can find their link under Household details, as <em>Notifications on this device</em>. If yours has expired, ask the person who invited you for a new one.</li>
<li><strong>Few or no motion notes on a visit:</strong> DoorCheck lists motion only if the doorbell reports it. In the Ring app, check the doorbell's motion settings: Motion Detection, Motion Zones, and Smart Alerts. Rings don't depend on these.</li>
<li><strong>No photo:</strong> Ring only has a picture if the doorbell recorded one. That needs a Ring subscription, with the doorbell online.</li>
<li><strong>Your doorbell isn't listed:</strong> turn off end-to-end encryption for it in the Ring app, and check that you shared it when you added DoorCheck.</li>
<li><strong>Live view won't start:</strong> from an alert, it only works while the visit is open. Otherwise, check in the Ring app that the camera is online and that live view isn't turned off by the current Mode or in Privacy Settings. It also needs an active DoorCheck plan. On battery cameras, live video uses the battery, so it only starts when you ask for it.</li>
<li><strong>"Reconnect" message:</strong> add DoorCheck again from the Ring Appstore in the Ring app.</li>
</ul>

<h2>Billing</h2>
<p>Ring handles payments, and charges for each doorbell or camera you share with DoorCheck. Change or cancel your subscription in the Ring app, under My Apps. Cancel the subscription instead of removing DoorCheck: removing it stops alerts and deletes your data right away.</p>

<h2>Delete your data</h2>
${deleting(contact)}

<h2 id="abuse">Report misuse</h2>
<p>If someone is using DoorCheck to watch, harass, or shame a person, or you've been added without agreeing, <a href="${mailto}?subject=DoorCheck%20misuse%20report">email us a report</a>. You don't need an account. If anyone is in danger, call 911 first.</p>`;

export function policiesRouter({ supportEmail }) {
  const router = express.Router();
  const mailto = `mailto:${encodeURIComponent(supportEmail).replace("%40", "@")}`;
  const contact = `<a href="${mailto}">${escapeHtml(supportEmail)}</a>`;
  const pages = {
    "/privacy": page("Privacy policy", privacy(contact)),
    "/terms": page("Terms of use", terms(contact)),
    "/support": page("Support", support(contact, mailto)),
  };
  for (const [path, html] of Object.entries(pages)) {
    router.get(path, (_req, res) => res.set("Cache-Control", "no-cache").type("html").send(html));
  }
  return router;
}
