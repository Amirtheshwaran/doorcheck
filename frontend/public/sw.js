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
      icon: "/apple-touch-icon.png",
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
<body style="margin:0;padding:15vh 24px;background:#0e1116;color:#e6e9ef;font:18px/1.5 system-ui,sans-serif;text-align:center">
<main><h1 style="font-size:26px">You're offline</h1>
<p>DoorCheck needs the internet to show the door. If you're worried about someone, call them now.</p>
<button onclick="location.reload()" style="min-height:48px;padding:11px 20px;border:0;border-radius:8px;background:#2563eb;color:#fff;font:600 18px system-ui">Try again</button></main>
<script>addEventListener("online", () => location.reload())</script></body></html>`;

self.addEventListener("fetch", (event) => {
  if (event.request.mode !== "navigate") return;
  event.respondWith(
    fetch(event.request).catch(() => new Response(OFFLINE, { headers: { "Content-Type": "text/html; charset=utf-8" } }))
  );
});
