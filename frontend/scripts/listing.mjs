// Checks the Appstore listing text against Ring's limits, then makes the listing
// images in docs/listing from the built app with made-up data. Run
// `npm run build` first, then `npm run listing`.

import { readFileSync, statSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { alertTitle, pushBody } from "../../backend/src/doorcheck/messages.js";
import { start } from "./listingScreens.mjs";

const at = (path) => fileURLToPath(new URL(path, import.meta.url));
const OUT = "../../docs/listing/";
const MAX_BYTES = 2 * 1024 * 1024;

const icon = readFileSync(at("../public/favicon.svg"), "utf8");
const text = readFileSync(at(`${OUT}LISTING.md`), "utf8").replaceAll("\r\n", "\n");
const fields = [...text.matchAll(/^## (.+) \((\d+)\)\n\n([\s\S]*?)(?=\n\n## )/gm)];
if (fields.length !== 7) throw new Error(`Expected 7 fields with a limit in LISTING.md, found ${fields.length}`);
for (const [, name, limit, written] of fields) {
  const value = written.replace(/^- /gm, ""); // the portal adds its own bullets
  console.log(`${name}: ${value.length} of ${limit}`);
  if (value.length > Number(limit)) throw new Error(`${name} is too long`);
}

async function fillNumbers(page) {
  const boxes = page.locator('input[id^="phone"]');
  for (let i = 0; i < (await boxes.count()); i += 1) await boxes.nth(i).fill(`(202) 555-01${43 + i}`);
}

// The notification for the visit in the first image, in the words the app sends.
const alert = { parent: "Mom", at: Date.parse("2027-01-12T14:14:00-05:00"), timeZone: "America/New_York", parentNotTold: true };
const NOTIFICATION = `<div class="notification">${icon}<div><strong>${alertTitle("FAMILY_ALERT", alert)}</strong><br>${pushBody("FAMILY_ALERT", alert)}</div></div>`;

const IMAGES = [
  { file: "1-alert", screen: "visit", extra: NOTIFICATION, headline: "Take a look, then answer", text: "Look at the photo or watch live. Choose OK to open or Don't open, then call." },
  { file: "2-setup", screen: "linked", headline: "Link your doorbell and set up", text: "Add your parent, your family, and the visits you expect." },
  { file: "3-home", screen: "dashboard", headline: "Know how each visit went", text: "Today's visits and the next one you're expecting.", act: (page) => page.getByRole("button", { name: "Hide these steps" }).click() },
  { file: "4-visitors", screen: "visitors", headline: "Quiet when the aide comes", text: "At the times you set, a ring doesn't raise the usual alert, whoever it is." },
  { file: "5-door-card", screen: "door card", scrollTo: ".door-card", act: fillNumbers, headline: "A card for your parent's door", text: "Print it in large type. Your parent doesn't need an app." },
];

const frame = ({ headline, text, body, extra = "" }) => `<!doctype html><style>
* { box-sizing: border-box; }
body { margin: 0; width: 1024px; height: 1024px; overflow: hidden; position: relative; background: #dfeae7; color: #11302c; font: 30px/1.4 system-ui, "Segoe UI", sans-serif; }
.words { position: absolute; left: 60px; top: 72px; width: 390px; }
h1 { margin: 0; font-size: 60px; line-height: 1.06; letter-spacing: -.025em; font-weight: 800; }
p { margin: 28px 0 0; }
.device { position: absolute; left: 490px; top: 72px; width: 474px; height: 1000px; border: 14px solid #0d3f3a; border-radius: 54px; overflow: hidden; background: #eaf1ef; }
.device img { display: block; width: 100%; }
.name { position: absolute; left: 60px; bottom: 60px; display: flex; align-items: center; gap: 16px; font-weight: 800; font-size: 34px; }
.name svg { width: 64px; height: 64px; }
.notification { position: absolute; left: 40px; top: 500px; width: 420px; display: flex; gap: 18px; padding: 24px; border: 3px solid #0d3f3a; border-radius: 26px; background: #fff; font-size: 25px; line-height: 1.35; }
.notification svg { flex: none; width: 52px; height: 52px; }
</style><div class="words"><h1>${headline}</h1><p>${text}</p></div>${body}${extra}<div class="name">${icon}DoorCheck</div>`;

const { browser, origin, open, close } = await start();

async function save(html, file) {
  const page = await browser.newPage({ viewport: { width: 1024, height: 1024 } });
  await page.setContent(html);
  const path = at(`${OUT}${file}.png`);
  await page.screenshot({ path });
  await page.close();
  const { size } = statSync(path);
  if (size > MAX_BYTES) throw new Error(`${file}.png is over 2 MB`);
  console.log(`${file}.png: ${Math.round(size / 1024)} KB`);
}

async function capture({ screen, scrollTo, act }) {
  const page = await open(screen, { width: 390, height: 830 });
  await act?.(page);
  if (scrollTo) await page.locator(scrollTo).evaluate((el) => window.scrollTo(0, el.getBoundingClientRect().top + window.scrollY - 24));
  const shot = await page.screenshot();
  await page.close();
  return `<div class="device"><img src="data:image/png;base64,${shot.toString("base64")}"></div>`;
}

try {
  // Square corners, so the icon fills whatever shape the Appstore gives it.
  await save(`<style>body{margin:0}svg{display:block;width:1024px;height:1024px}</style>${icon.replace(' rx="14"', "")}`, "icon");

  const about = await browser.newPage();
  await about.goto(`${origin}/about`);
  const door = await about.locator("svg.door").evaluate((el) => el.outerHTML);
  await about.close();
  await save(
    frame({
      headline: "When Mom's doorbell rings, you can look too",
      text: "An alert for your family when nobody's expected.",
      body: `<style>.door { position: absolute; right: 56px; bottom: 0; width: 484px; height: 920px; }</style>${door}`,
    }),
    "main"
  );
  await Promise.all(IMAGES.map(async (image) => save(frame({ ...image, body: await capture(image) }), image.file)));
} finally {
  await close();
}
