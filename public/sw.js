const CACHE = "raa-shell-v4";
const SHELL = ["/", "/index.html", "/styles.css?v=20261031b", "/app.js?v=20261031h", "/offline.html", "/manifest.webmanifest", "/icon.svg"];
self.addEventListener("install", (event) => {
  event.waitUntil(caches.open(CACHE).then((cache) => cache.addAll(SHELL)).then(() => self.skipWaiting()));
});
self.addEventListener("activate", (event) => {
  event.waitUntil(caches.keys().then((keys) => Promise.all(keys.filter((key) => key !== CACHE).map((key) => caches.delete(key))))
    .then(() => caches.open(CACHE))
    .then((cache) => cache.keys().then((requests) => Promise.all(requests
      .filter((request) => !SHELL.includes(new URL(request.url).pathname + (new URL(request.url).search || "")))
      .map((request) => cache.delete(request)))))
    .then(() => self.clients.claim()));
});
self.addEventListener("fetch", (event) => {
  const request = event.request;
  if (request.method !== "GET") return;
  const url = new URL(request.url);
  if (url.origin !== self.location.origin) return;
  if (url.pathname === "/basic-auth/logout") {
    event.respondWith(fetch(request).finally(() => caches.delete(CACHE)));
    return;
  }
  const cacheable = ["/", "/index.html", "/styles.css", "/app.js", "/filelab.js", "/provider-selection.js", "/chat-job-recovery.js", "/api-auth.js", "/sw.js", "/manifest.webmanifest", "/icon.svg", "/offline.html"].includes(url.pathname) || url.pathname.startsWith("/vendor/");
  if (!cacheable) {
    if (request.mode === "navigate") {
      event.respondWith(fetch(request).catch(() => caches.match("/offline.html")));
    }
    return;
  }
  if (url.pathname.startsWith("/share/") || url.pathname === "/basic-auth") return;
  if (url.pathname.startsWith("/api/")) return;
  event.respondWith(fetch(request).then((response) => {
    if (response.status === 401 || response.status === 403) return response;
    if (!response.ok) throw new Error(`network ${response.status}`);
    const copy = response.clone();
    caches.open(CACHE).then((cache) => cache.put(request, copy)).catch(() => {});
    return response;
  }).catch(() => caches.match(request, { ignoreSearch: request.mode === "navigate" }).then((response) => response || caches.match("/offline.html"))));
});
