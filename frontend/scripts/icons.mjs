// Makes the app's PNG icons and favicon.ico from public/favicon.svg.
// Run `npm run icons` after changing the drawing, then `npm run listing`.

import { readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright-core";

const at = (file) => fileURLToPath(new URL(`../public/${file}`, import.meta.url));
const rounded = readFileSync(at("favicon.svg"), "utf8");
const square = rounded.replace(' rx="14"', ""); // phones cut their own shape

// Android draws this small mark next to a notification in one color, so only its outline counts.
const badge = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="8 6 48 58"><path fill="#fff" fill-rule="evenodd" d="M12 62V29a20 20 0 0 1 40 0v33zM20.5 29a11.5 11.5 0 0 0 23 0a11.5 11.5 0 0 0-23 0zM41.4 50a3.6 3.6 0 0 0 7.2 0a3.6 3.6 0 0 0-7.2 0z"/><circle fill="#fff" cx="32" cy="29" r="5.5"/></svg>`;

const browser = await chromium.launch({ channel: "chrome" });
try {
  const page = await browser.newPage();
  const draw = async (svg, size) => {
    await page.setViewportSize({ width: size, height: size });
    await page.setContent(`<style>body{margin:0}svg{display:block;width:${size}px;height:${size}px}</style>${svg}`);
    return page.screenshot({ omitBackground: true });
  };
  const small = [
    { size: 16, png: await draw(rounded, 16) },
    { size: 32, png: await draw(rounded, 32) },
  ];
  for (const { size, png } of small) writeFileSync(at(`favicon-${size}.png`), png);
  writeFileSync(at("favicon.ico"), ico(small));
  writeFileSync(at("apple-touch-icon.png"), await draw(square, 180));
  writeFileSync(at("icon-192.png"), await draw(square, 192));
  writeFileSync(at("icon-512.png"), await draw(square, 512));
  writeFileSync(at("badge.png"), await draw(badge, 96));
} finally {
  await browser.close();
}

/** An .ico file is a short table of contents followed by the PNGs. */
function ico(images) {
  const header = Buffer.alloc(6 + 16 * images.length);
  header.writeUInt16LE(1, 2);
  header.writeUInt16LE(images.length, 4);
  let offset = header.length;
  images.forEach(({ size, png }, i) => {
    const entry = 6 + 16 * i;
    header.writeUInt8(size, entry);
    header.writeUInt8(size, entry + 1);
    header.writeUInt16LE(1, entry + 4);
    header.writeUInt16LE(32, entry + 6);
    header.writeUInt32LE(png.length, entry + 8);
    header.writeUInt32LE(offset, entry + 12);
    offset += png.length;
  });
  return Buffer.concat([header, ...images.map((i) => i.png)]);
}
