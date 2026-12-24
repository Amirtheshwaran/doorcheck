import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { createApp } from "../src/app.js";
import { listen } from "./lambdaServer.js";

let server;
const get = async (path) => {
  const res = await fetch(`http://127.0.0.1:${server.address().port}${path}`);
  return { status: res.status, type: res.headers.get("Content-Type"), html: await res.text() };
};

before(async () => {
  process.env.SUPPORT_EMAIL = 'help+door"<b>@example.com';
  server = listen(createApp());
  await new Promise((resolve) => server.once("listening", resolve));
});
after(() => server.close());

test("the privacy, terms, and support pages open without signing in", async () => {
  for (const [path, title] of [["/privacy", "Privacy policy"], ["/terms", "Terms of use"], ["/support", "Support"]]) {
    const { status, type, html } = await get(path);
    assert.equal(status, 200);
    assert.match(type, /^text\/html/);
    assert.ok(html.includes(`<h1>${title}</h1>`));
    assert.ok(html.includes("help+door&quot;&lt;b&gt;@example.com"), "shows the contact address, escaped");
    assert.ok(html.includes('href="mailto:help%2Bdoor%22%3Cb%3E@example.com'));
    assert.doesNotMatch(html, /undefined|\[object|<b>/);
  }
});

test("links between the pages lead somewhere", async () => {
  for (const path of ["/privacy", "/terms", "/support"]) {
    const { html } = await get(path);
    for (const [, target, id] of html.matchAll(/href="(\/(?:privacy|terms|support))(?:#(\w+))?"/g)) {
      const page = await get(target);
      assert.equal(page.status, 200);
      if (id) assert.ok(page.html.includes(`id="${id}"`), `${target}#${id}`);
    }
  }
});

test("the pages have what Ring asks for", async () => {
  const [privacy, terms, support] = await Promise.all(["/privacy", "/terms", "/support"].map(get));
  for (const part of ["What we collect", "How we use it", "Who else handles it", "How long we keep it", "Deleting your data"]) {
    assert.ok(privacy.html.includes(`>${part}</h2>`), part);
  }
  assert.ok(support.html.includes('id="abuse"'));
  for (const { html } of [terms, support]) {
    assert.match(html, /not a security system.*call 911/);
    assert.match(html, /Cancel the subscription instead of removing DoorCheck/);
  }
});
