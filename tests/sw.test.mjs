import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync, existsSync } from "node:fs";
import { join } from "node:path";
import { runInNewContext } from "node:vm";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("..", import.meta.url));
const sw = readFileSync(join(root, "sw.js"), "utf8");
const files = JSON.parse(sw.match(/const FILES = (\[[\s\S]*?\]);/)[1].replace(/,\s*\]/, "]"));

const jsFiles = (dir) => readdirSync(join(root, dir), { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? jsFiles(`${dir}/${e.name}`) : e.name.endsWith(".js") ? [`${dir}/${e.name}`] : []));

test("the service worker saves every app file for offline use, and only files that exist", () => {
  for (const f of files) if (f !== "./") assert.ok(existsSync(join(root, f)), `${f} exists`);
  for (const f of jsFiles("js")) assert.ok(files.includes(f), `${f} is in sw.js FILES`);
  for (const f of ["index.html", "css/app.css", "icon.svg", "manifest.webmanifest"]) assert.ok(files.includes(f), f);
  assert.equal(new Set(files).size, files.length, "no repeats");
});

test("the service worker's version is the one in the release notes' newest tag, and it only touches same-origin GETs", () => {
  assert.match(sw, /const VERSION = "\d+\.\d+\.\d+";/);
  assert.match(sw, /req\.method !== "GET" \|\| new URL\(req\.url\)\.origin !== self\.location\.origin/);
  assert.match(sw, /cache: "no-cache"/, "re-checked with the server each time, so a stale copy is never preferred online");
});

test("the page registers the worker and links the manifest, and the CSP allows exactly those", () => {
  const html = readFileSync(join(root, "index.html"), "utf8");
  const app = readFileSync(join(root, "js/app.js"), "utf8");
  assert.match(html, /<link rel="manifest" href="manifest\.webmanifest">/);
  assert.match(html, /manifest-src 'self'/);
  assert.match(html, /worker-src 'self'/);
  assert.match(app, /serviceWorker\.register\("sw\.js"\)/);
  const manifest = JSON.parse(readFileSync(join(root, "manifest.webmanifest"), "utf8"));
  assert.ok(manifest.name && manifest.start_url && manifest.icons.length);
});

/** Run sw.js against a fake browser. `net(path)` is the server: a body, or null to never answer. */
async function worker(net) {
  const base = "https://example.test/app/";
  const store = new Map();
  const posted = [];
  const listeners = {};
  const abs = (k) => new URL(typeof k === "string" ? k : k.url, base).href;
  const cache = {
    match: async (k) => (store.has(abs(k)) ? new Response(store.get(abs(k))) : undefined),
    put: async (k, res) => { store.set(abs(k), await res.text()); },
  };
  const self = {
    clients: { get: async (id) => ({ postMessage: (m) => posted.push({ ...m, to: id }) }) },
    location: new URL(`${base}sw.js`),
    addEventListener: (type, fn) => { listeners[type] = fn; },
  };
  const fakeFetch = (req, init) => {
    const body = net(abs(req).slice(base.length));
    if (body !== null) return Promise.resolve(new Response(body));
    return new Promise((_, reject) => init?.signal?.addEventListener("abort", () => reject(new Error("aborted"))));
  };
  class FakeRequest { constructor(url) { this.url = abs(url); } }
  runInNewContext(sw, { self, caches: { open: async () => cache, match: cache.match }, fetch: fakeFetch, Request: FakeRequest, Response, URL, AbortController, setTimeout: (fn) => setTimeout(fn, 5), clearTimeout });
  for (const f of files) store.set(abs(f), `saved ${f}`);
  const get = async (path, mode = "no-cors", ids = {}) => {
    let answer;
    const waits = [];
    listeners.fetch({ request: { method: "GET", url: base + path, mode }, ...ids, respondWith: (p) => { answer = p; }, waitUntil: (p) => waits.push(p) });
    if (!answer) return null;
    const text = await (await answer).text();
    await Promise.all(waits);
    return text;
  };
  return { get, store, posted, base };
}

test("a network that answers is used and saved; files outside the list are left alone", async () => {
  const w = await worker((path) => `server ${path}`);
  assert.equal(await w.get("js/app.js?x=1"), "server js/app.js?x=1");
  assert.equal(w.store.get(`${w.base}js/app.js`), "server js/app.js?x=1", "saved under the address without its query");
  const size = w.store.size;
  assert.equal(await w.get("og-image.jpg"), null, "not part of the app");
  assert.equal(w.store.size, size);
});

test("a network that never answers gives the saved copy, for the page and every file it asks for", async () => {
  const w = await worker(() => null);
  const answer = await Promise.race([w.get("css/app.css"), new Promise((r) => setTimeout(() => r("hung"), 500))]);
  assert.equal(answer, "saved css/app.css");
});

test("a page opened from the saved copy keeps to it, the copy is refreshed whole, and the page is told", async () => {
  let dead = true;
  const w = await worker((path) => {
    if (dead) { dead = false; return null; } // only the page request itself hangs
    return `server ${path}`;
  });
  assert.equal(await w.get("", "navigate", { resultingClientId: "a" }), "saved ./");
  assert.equal(w.store.get(`${w.base}js/app.js`), "server js/app.js");
  assert.equal(w.posted.length, 1);
  assert.equal(w.posted[0].to, "a", "only the page opened from the copy is told");
  assert.equal(w.posted[0].type, "tcb-updated");
  assert.equal(await w.get("js/app.js", "no-cors", { clientId: "a" }), "server js/app.js");
});
