// Service worker: lets the app open with no network (a venue with poor Wi-Fi), and keeps a stale copy from ever
// being used while the network is there. Everything is same-origin; nothing is sent anywhere.
//
// Strategy: network first, re-checked with the server every time (cache: "no-cache"), falling back to the last
// good copy when offline, or when the network hasn't answered in NETWORK_TIMEOUT_MS (venue Wi-Fi that is joined
// but dead). A page opened from that copy takes all its files from it, so old and new modules are never mixed;
// meanwhile the whole app is fetched again, and the page is told if anything changed. Only the files in FILES
// are ever cached. The first visit also saves the whole app, so a second visit works with no network at all.
// When you change any file below or add a module, add it to FILES (tests/sw.test.mjs checks the list is complete)
// and change VERSION for a release.
const VERSION = "1.2.0";
const CACHE = `tcb-${VERSION}`;
const NETWORK_TIMEOUT_MS = 3000;
const FILES = [
  "./",
  "index.html",
  "css/app.css",
  "icon.svg",
  "manifest.webmanifest",
  "js/app.js",
  "js/bandwidth.js",
  "js/build.js",
  "js/colour.js",
  "js/curve.js",
  "js/doc.js",
  "js/eq.js",
  "js/formats/globcon-csv.js",
  "js/formats/index.js",
  "js/formats/plain-text.js",
  "js/formats/smaart-ascii.js",
  "js/formats/smaart.js",
  "js/history.js",
  "js/import-ui.js",
  "js/layers-ui.js",
  "js/layers.js",
  "js/naming.js",
  "js/parse.js",
  "js/pitch.js",
  "js/plot.js",
  "js/prefs.js",
  "js/presets-ui.js",
  "js/presets.js",
  "js/share.js",
  "js/trace.js",
];

self.addEventListener("install", (event) => {
  event.waitUntil(
    caches.open(CACHE)
      .then((cache) => cache.addAll(FILES.map((f) => new Request(f, { cache: "reload" }))))
      .then(() => self.skipWaiting()),
  );
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys.filter((k) => k.startsWith("tcb-") && k !== CACHE).map((k) => caches.delete(k))))
      .then(() => self.clients.claim()),
  );
});

const PATHS = new Set(FILES.map((f) => new URL(f, self.location).pathname));
const openedFromCopy = new Set(); // ids of pages that were opened from the saved copy

/** Replace the saved copy with the server's, all files or none. True if anything changed. */
async function refresh() {
  try {
    const cache = await caches.open(CACHE);
    const fresh = await Promise.all(FILES.map(async (f) => {
      // "no-store": don't queue behind a request for the same file that may still be stuck in the browser
      const res = await fetch(new Request(f), { cache: "no-store" });
      if (!res.ok) throw new Error(f);
      return [f, res];
    }));
    let changed = false;
    for (const [f, res] of fresh) {
      const old = await cache.match(f);
      if (!old || (await old.text()) !== (await res.clone().text())) changed = true;
    }
    for (const [f, res] of fresh) await cache.put(f, res);
    return changed;
  } catch {
    return false; // still no good network: keep the copy we have
  }
}

/** Tell that page there is something newer. It may still be opening, and so not listed yet: look again for a while. */
async function tell(id) {
  for (let tries = 0; tries < 40; tries++) {
    const page = await self.clients.get(id);
    if (page) { page.postMessage({ type: "tcb-updated" }); return; }
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
}

/** One of the app's own files: the server's copy if it answers in time, otherwise the saved one. */
async function appFile(event, req, key) {
  const cache = await caches.open(CACHE);
  const saved = await cache.match(key);
  const page = req.mode === "navigate";
  if (saved && !page && openedFromCopy.has(event.clientId)) return saved;
  if (!saved) return fetch(req, { cache: "no-cache" }).catch(() => Response.error());
  // give up on a server that hasn't started to answer in time, and drop the request so nothing waits behind it
  const stop = new AbortController();
  const timer = setTimeout(() => stop.abort(), NETWORK_TIMEOUT_MS);
  try {
    const res = await fetch(req, { cache: "no-cache", signal: stop.signal });
    clearTimeout(timer);
    if (res.ok) cache.put(key, res.clone()).catch(() => {});
    return res;
  } catch {
    clearTimeout(timer);
    if (page) {
      const id = event.resultingClientId;
      openedFromCopy.add(id);
      event.waitUntil(refresh().then((changed) => changed && tell(id)));
    }
    return saved;
  }
}

self.addEventListener("fetch", (event) => {
  const req = event.request;
  if (req.method !== "GET" || new URL(req.url).origin !== self.location.origin) return;
  const url = new URL(req.url);
  if (PATHS.has(url.pathname)) {
    event.respondWith(appFile(event, req, url.origin + url.pathname));
  } else if (req.mode === "navigate") {
    // some other address under the app: never cached, and the app itself stands in when offline
    event.respondWith(fetch(req).catch(() => caches.match("index.html")));
  }
});
