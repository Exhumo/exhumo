// coi-sw.js: makes the share bundle cross-origin isolated on hosts that send no COOP/COEP headers (GitHub Pages, most
// buckets). --smp capsules need it: the SMP kernel's memory is a SharedArrayBuffer, which a browser only gives to an
// isolated page. The viewer registers this worker (scope: the bundle's directory) and reloads once; every same-origin
// response then carries Cross-Origin-Opener-Policy: same-origin and Cross-Origin-Embedder-Policy: require-corp. The
// bundle loads nothing from other origins, so nothing else changes. Pages that are already isolated never load it.
self.addEventListener("install", () => self.skipWaiting());
self.addEventListener("activate", (e) => e.waitUntil(self.clients.claim()));
self.addEventListener("fetch", (e) => {
  const r = e.request;
  if (r.cache === "only-if-cached" && r.mode !== "same-origin") return;
  if (new URL(r.url).origin !== self.location.origin) return;
  e.respondWith((async () => {
    const res = await fetch(r);
    if (res.status === 0 || res.type === "opaque") return res;
    const h = new Headers(res.headers);
    h.set("Cross-Origin-Opener-Policy", "same-origin");
    h.set("Cross-Origin-Embedder-Policy", "require-corp");
    h.set("Cross-Origin-Resource-Policy", "same-origin");
    return new Response(res.body, { status: res.status, statusText: res.statusText, headers: h });
  })());
});
