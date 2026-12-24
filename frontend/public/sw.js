// Shows DoorCheck alerts, even when no DoorCheck page is open, and a page that
// explains itself when there's no internet.

self.addEventListener("install", () => self.skipWaiting());
self.addEventListener("activate", (event) => event.waitUntil(self.clients.claim()));

self.addEventListener("push", (event) => {
  const { title, body, tag, url } = event.data.json();
  event.waitUntil(
    self.registration.showNotification(title, {
      body,
      tag, // a visit's newer message replaces its older one
      renotify: true,
      icon: "/icon-192.png",
      badge: "/badge.png",
      data: { url },
    })
  );
});

self.addEventListener("notificationclick", (event) => {
  event.notification.close();
  const { url } = event.notification.data;
  if (url) event.waitUntil(self.clients.openWindow(url));
});

const OFFLINE = `<!doctype html><html lang="en"><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1"><title>You're offline - DoorCheck</title>
<style>
:root { color-scheme: light dark; }
@supports (-webkit-touch-callout: none) { html { font: -apple-system-body; } }
body { margin: 0; padding: 15vh 24px; background: #eaf1ef; color: #11302c; font: 1.125rem/1.5 system-ui, sans-serif; text-align: center; }
h1 { font-size: 1.625rem; }
button { min-height: 48px; padding: 11px 20px; border: 0; border-radius: 8px; background: #155e57; color: #fff; font: 600 1.125rem system-ui; }
@media (prefers-color-scheme: dark) {
  body { background: #12201d; color: #eef4f2; }
  button { background: #26766c; }
}
</style>
<body>
<main><h1>You're offline</h1>
<p>DoorCheck needs the internet to show the door. If you're worried about someone, call them now.</p>
<button onclick="location.reload()">Try again</button></main>
<script>addEventListener("online", () => location.reload())</script></body></html>`;

self.addEventListener("fetch", (event) => {
  if (event.request.mode !== "navigate") return;
  event.respondWith(
    fetch(event.request).catch(() => new Response(OFFLINE, { headers: { "Content-Type": "text/html; charset=utf-8" } }))
  );
});
