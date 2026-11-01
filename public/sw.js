const CACHE = "raa-shell-v4";
const SHELL = ["/", "/index.html", "/styles.css?v=20261031b", "/app.js?v=20261031h", "/api-auth.js?v=20260822a", "/filelab.js?v=20261031c", "/offline.html", "/manifest.webmanifest", "/icon.svg", "/vendor/katex/katex.min.css"];
const SHELL_PATHS = new Set(["/", "/index.html", "/styles.css", "/app.js", "/filelab.js", "/provider-selection.js", "/chat-job-recovery.js", "/api-auth.js", "/sw.js", "/manifest.webmanifest", "/icon.svg", "/offline.html"]);
const SHELL_URLS = new Set(SHELL.map((item) => new URL(item, self.location.origin).href));
let cacheGeneration = 0;
function purgeAuthenticatedCache() {
  cacheGeneration += 1;
  return caches.open(CACHE).then((cache) => cache.keys().then((requests) => Promise.all(requests
    .filter((request) => new URL(request.url).pathname !== "/offline.html")
    .map((request) => cache.delete(request)))));
}
self.addEventListener("install", (event) => {
  event.waitUntil(caches.open(CACHE).then((cache) => cache.addAll(SHELL)).then(() => self.skipWaiting()));
});
self.addEventListener("activate", (event) => {
  event.waitUntil(caches.keys().then((keys) => Promise.all(keys.filter((key) => key !== CACHE).map((key) => caches.delete(key))))
    .then(() => caches.open(CACHE))
    .then((cache) => cache.keys().then((requests) => Promise.all(requests
      .filter((request) => !SHELL_URLS.has(request.url) && !new URL(request.url).pathname.startsWith("/vendor/"))
      .map((request) => cache.delete(request)))))
    .then(() => self.clients.claim()));
});
self.addEventListener("fetch", (event) => {
  const request = event.request;
  const url = new URL(request.url);
  if (url.origin !== self.location.origin) return;
  if (url.pathname === "/basic-auth/logout") {
    event.respondWith(fetch(request).finally(() => purgeAuthenticatedCache().catch(() => {})));
    return;
  }
  if (request.method !== "GET") return;
  const cacheable = ["/", "/index.html", "/styles.css", "/app.js", "/filelab.js", "/provider-selection.js", "/chat-job-recovery.js", "/api-auth.js", "/sw.js", "/manifest.webmanifest", "/icon.svg", "/offline.html"].includes(url.pathname) || url.pathname.startsWith("/vendor/");
  if (!cacheable) {
    if (request.mode === "navigate") {
      event.respondWith(fetch(request).then((response) => response.status === 401 ? purgeAuthenticatedCache().catch(() => {}).then(() => response) : response).catch(() => caches.match("/offline.html")));
    }
    return;
  }
  if (url.pathname.startsWith("/share/") || url.pathname === "/basic-auth") return;
  if (url.pathname.startsWith("/api/")) return;
  const requestGeneration = cacheGeneration;
  event.respondWith(fetch(request).then((response) => {
    if (response.status === 401) return purgeAuthenticatedCache().catch(() => {}).then(() => response);
    if (response.status === 403) return response;
    if (!response.ok) throw new Error(`network ${response.status}`);
    const copy = response.clone();
    if (requestGeneration === cacheGeneration) caches.open(CACHE).then((cache) => {
      if (requestGeneration !== cacheGeneration) return;
      return cache.put(request, copy);
    }).catch(() => {});
    return response;
  }).catch(() => caches.match(request, { ignoreSearch: request.mode === "navigate" }).then((response) => response || caches.match("/offline.html"))));
});
