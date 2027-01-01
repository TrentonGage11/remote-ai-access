const CACHE = "raa-shell-v11";
const SHELL = ["/", "/index.html", "/styles.css?v=20270101d", "/app.js?v=20270101d", "/api-auth.js?v=20260822a", "/filelab.js?v=20270101c", "/provider-selection.js", "/chat-job-recovery.js", "/offline-drafts.js", "/context-bundle.js", "/pwa.js", "/offline.html", "/manifest.webmanifest", "/icon.svg", "/vendor/katex/katex.min.css", "/vendor/katex/katex.mjs"];
const SHELL_PATHS = new Set(["/", "/index.html", "/styles.css", "/app.js", "/filelab.js", "/provider-selection.js", "/chat-job-recovery.js", "/offline-drafts.js", "/context-bundle.js", "/pwa.js", "/api-auth.js", "/sw.js", "/manifest.webmanifest", "/icon.svg", "/offline.html"]);
const SHELL_URLS = new Set(SHELL.map((item) => new URL(item, self.location.origin).href));
let cacheGeneration = 0;
function purgeAuthenticatedCache() {
  cacheGeneration += 1;
  return caches.open(CACHE).then((cache) => cache.keys().then((requests) => Promise.all(requests
    .filter((request) => new URL(request.url).pathname !== "/offline.html")
    .map((request) => cache.delete(request)))));
}
// A browser may not show its own password prompt for a service worker request,
// so a page that needs a session goes to the app's sign-in page.
function handleSignedOut(request, response) {
  // A request sent without cookies, such as a manifest, says nothing about the session.
  if (request.credentials === "omit") return response;
  const url = new URL(request.url);
  return purgeAuthenticatedCache().catch(() => {}).then(() => request.mode === "navigate"
    ? Response.redirect(`/basic-auth?next=${encodeURIComponent(url.pathname + url.search)}`, 303)
    : response);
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
  // Requests that sign in, call the API or open a public share go straight to the network.
  if (url.pathname.startsWith("/share/") || url.pathname.startsWith("/api/") || url.pathname === "/basic-auth") return;
  if (url.pathname === "/basic-auth/logout" || url.pathname === "/auth/tg11/logout") {
    event.respondWith(fetch(request).finally(() => purgeAuthenticatedCache().catch(() => {})));
    return;
  }
  if (request.method !== "GET") return;
  const cacheable = ["/", "/index.html", "/styles.css", "/app.js", "/filelab.js", "/provider-selection.js", "/chat-job-recovery.js", "/offline-drafts.js", "/context-bundle.js", "/pwa.js", "/api-auth.js", "/sw.js", "/manifest.webmanifest", "/icon.svg", "/offline.html"].includes(url.pathname) || url.pathname.startsWith("/vendor/");
  if (!cacheable) {
    if (request.mode === "navigate") {
      event.respondWith(fetch(request).then((response) => response.status === 401 ? handleSignedOut(request, response) : response).catch(() => caches.match("/offline.html")));
    }
    return;
  }
  const requestGeneration = cacheGeneration;
  event.respondWith(fetch(request).then((response) => {
    if (response.status === 401) return handleSignedOut(request, response);
    // Only an unreachable or failing server falls back to the cache. Redirects have status 0.
    if (response.status >= 500) throw new Error(`network ${response.status}`);
    if (!response.ok) return response;
    const copy = response.clone();
    if (requestGeneration === cacheGeneration) caches.open(CACHE).then((cache) => {
      if (requestGeneration !== cacheGeneration) return;
      return cache.put(request, copy);
    }).catch(() => {});
    return response;
  }).catch(() => caches.match(request, { ignoreSearch: request.mode === "navigate" }).then((response) => {
    if (response) return response;
    // The offline page is HTML, so it must never stand in for a script or style.
    return request.mode === "navigate" ? caches.match("/offline.html") : Response.error();
  })));
});
