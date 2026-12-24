// רגע לנשום – service worker: shows the reminder when a push arrives,
// and keeps the app working offline.
const CACHE = "rega-v1";
const FILES = ["./", "index.html", "chime.mp3", "manifest.json", "icons/icon-192.png", "icons/apple-touch-icon.png"];

self.addEventListener("install", (e) => {
  e.waitUntil(caches.open(CACHE).then((c) => c.addAll(FILES)).catch(() => {}));
  self.skipWaiting();
});

self.addEventListener("activate", (e) => {
  e.waitUntil((async () => {
    for (const k of await caches.keys()) if (k !== CACHE) await caches.delete(k);
    await self.clients.claim();
  })());
});

// Network first for the app itself, so updates show up right away; cache when offline.
self.addEventListener("fetch", (e) => {
  const url = new URL(e.request.url);
  if (e.request.method !== "GET" || url.origin !== location.origin || url.pathname.startsWith("/api/")) return;
  e.respondWith((async () => {
    try {
      const res = await fetch(e.request);
      if (res.ok) (await caches.open(CACHE)).put(e.request, res.clone());
      return res;
    } catch {
      return (await caches.match(e.request)) || (await caches.match("index.html")) || Response.error();
    }
  })());
});

self.addEventListener("push", (e) => {
  e.waitUntil(self.registration.showNotification("רגע לנשום", {
    body: "נשימה אחת מודעת.",
    icon: "icons/icon-192.png",
    badge: "icons/icon-192.png",
    tag: "rega-breath",
    renotify: true,
    lang: "he",
    dir: "rtl",
  }));
});

self.addEventListener("notificationclick", (e) => {
  e.notification.close();
  e.waitUntil((async () => {
    const all = await self.clients.matchAll({ type: "window", includeUncontrolled: true });
    for (const c of all) if ("focus" in c) return c.focus();
    return self.clients.openWindow("./");
  })());
});
