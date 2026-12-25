// Browser regression tests: drives a real headless Chrome or Edge through the main flows, with no dependencies.
// Needs Node 22 or later (global WebSocket) and Chrome, Chromium or Edge. Run: node e2e/smoke.mjs
// Set CHROME to the browser's path if it isn't found. Not part of `node --test tests/` (that stays fast and offline).
import http from "node:http";
import { readFile, mkdtemp, rm } from "node:fs/promises";
import { existsSync } from "node:fs";
import { spawn } from "node:child_process";
import { tmpdir } from "node:os";
import { join, extname } from "node:path";
import { fileURLToPath } from "node:url";
import assert from "node:assert/strict";

const root = fileURLToPath(new URL("..", import.meta.url));
// never hang a build: give up (and fail) after three minutes
setTimeout(() => { console.log("FAIL the browser tests took longer than 3 minutes"); process.exit(1); }, 180_000).unref();
const TYPES = { ".html": "text/html", ".js": "text/javascript", ".css": "text/css", ".svg": "image/svg+xml", ".json": "application/json", ".webmanifest": "application/manifest+json", ".jpg": "image/jpeg", ".txt": "text/plain", ".xml": "application/xml", ".md": "text/markdown" };

function findBrowser() {
  const candidates = [
    process.env.CHROME,
    "C:/Program Files/Google/Chrome/Application/chrome.exe",
    "C:/Program Files (x86)/Google/Chrome/Application/chrome.exe",
    "C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe",
    "C:/Program Files/Microsoft/Edge/Application/msedge.exe",
    "/usr/bin/google-chrome",
    "/usr/bin/google-chrome-stable",
    "/usr/bin/chromium",
    "/usr/bin/chromium-browser",
    "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
  ].filter(Boolean);
  const found = candidates.find((c) => existsSync(c));
  if (!found) throw new Error("No Chrome, Chromium or Edge found. Set the CHROME environment variable to its path.");
  return found;
}

// for the dead-network test: leave the next request for the page unanswered, then serve a "newer" stylesheet
let hangPageOnce = false;
let newerCss = false;
let servedNewer = 0;
const hung = [];
const server = http.createServer(async (req, res) => {
  try {
    const path = new URL(req.url, "http://x").pathname;
    const file = join(root, path.endsWith("/") ? `${path}index.html` : path);
    if (!file.startsWith(root)) throw new Error("outside");
    if (hangPageOnce && path === "/") { hangPageOnce = false; hung.push(res); return; }
    let body = await readFile(file);
    if (newerCss && path === "/css/app.css") servedNewer++;
    if (newerCss && path === "/css/app.css") body = Buffer.concat([body, Buffer.from("/* newer */")]);
    res.writeHead(200, { "content-type": TYPES[extname(file)] ?? "application/octet-stream", etag: `"${body.length}"`, "cache-control": "no-cache" });
    res.end(body);
  } catch {
    res.writeHead(404);
    res.end("not found");
  }
});
await new Promise((r) => server.listen(0, "127.0.0.1", r));
const base = `http://127.0.0.1:${server.address().port}`;

const profile = await mkdtemp(join(tmpdir(), "tcb-e2e-"));
const browser = spawn(findBrowser(), [
  "--headless=new", "--remote-debugging-port=0", `--user-data-dir=${profile}`, "--no-first-run", "--no-default-browser-check",
  "--disable-extensions", "--no-sandbox", "--disable-gpu", "about:blank",
], { stdio: ["ignore", "ignore", "pipe"] });
let browserLog = "";
browser.stderr.on("data", (d) => { browserLog += d; });
let browserExit = null;
browser.on("exit", (code) => { browserExit = code; });

async function devtoolsPort() {
  for (let i = 0; i < 300; i++) { // up to 30 seconds: a cold CI machine can be slow
    try {
      const text = await readFile(join(profile, "DevToolsActivePort"), "utf8");
      return Number(text.split("\n")[0]);
    } catch {
      if (browserExit !== null && browserExit !== 0) break; // exit code 0 can be a launcher (Edge) handing over to the real browser
      await new Promise((r) => setTimeout(r, 100));
    }
  }
  throw new Error(`The browser didn't start${browserExit !== null ? ` (it exited with code ${browserExit})` : ""}. ${browserLog.slice(-1500)}`);
}
const port = await devtoolsPort();
const targets = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json();
const page = targets.find((t) => t.type === "page");
const ws = new WebSocket(page.webSocketDebuggerUrl);
await new Promise((r, j) => { ws.onopen = r; ws.onerror = j; });

let nextId = 1;
const pending = new Map();
const problems = [];
ws.onmessage = (m) => {
  const msg = JSON.parse(m.data);
  if (msg.id && pending.has(msg.id)) {
    const { resolve, reject } = pending.get(msg.id);
    pending.delete(msg.id);
    msg.error ? reject(new Error(msg.error.message)) : resolve(msg.result);
  } else if (msg.method === "Runtime.exceptionThrown") problems.push(msg.params.exceptionDetails.exception?.description ?? msg.params.exceptionDetails.text);
  else if (msg.method === "Runtime.consoleAPICalled" && msg.params.type === "error") problems.push(`console.error: ${msg.params.args.map((a) => a.value ?? a.description).join(" ")}`);
  else if (msg.method === "Log.entryAdded" && msg.params.entry.level === "error" && !/favicon|sw\.js|ERR_INTERNET_DISCONNECTED/.test(msg.params.entry.url ?? "") && !/Failed to load resource/.test(msg.params.entry.text)) problems.push(`log: ${msg.params.entry.text}`);
};
const send = (method, params = {}) => new Promise((resolve, reject) => {
  const id = nextId++;
  pending.set(id, { resolve, reject });
  ws.send(JSON.stringify({ id, method, params }));
});
await send("Page.enable");
await send("Runtime.enable");
await send("Log.enable");

/** Run JS in the page (top-level await works) and return its value. */
async function run(expression) {
  const r = await send("Runtime.evaluate", { expression: `(async () => { ${expression} })()`, awaitPromise: true, returnByValue: true });
  if (r.exceptionDetails) throw new Error(`page error: ${r.exceptionDetails.exception?.description ?? r.exceptionDetails.text}`);
  return r.result.value;
}
async function open(path) {
  await send("Page.navigate", { url: `${base}${path}` });
  for (let i = 0; i < 100; i++) {
    await new Promise((r) => setTimeout(r, 100));
    if (await run('return document.readyState === "complete" && !!document.querySelector("#layers li, #layers .empty")')) return;
  }
  throw new Error(`${path} did not finish loading`);
}
const settle = (ms = 300) => new Promise((r) => setTimeout(r, ms));

const results = [];
const only = process.argv[2] ? new RegExp(process.argv[2], "i") : null; // node e2e/smoke.mjs "drag|offline" runs only the tests whose names match
async function test(name, fn) {
  if (only && !only.test(name)) return;
  try {
    await fn();
    results.push([true, name]);
    console.log(`ok   ${name}`);
  } catch (e) {
    results.push([false, name]);
    console.log(`FAIL ${name}\n     ${e.message}`);
  }
}

const CRV = "Line:\t2\r\nColor:\tff00ff00\r\nShow:\t1\r\nType:\tTF\r\nTolerance:\t3.0000\r\nUseTolerance:\t0\r\n\r\n20.000000\t0.000000\r\n1000.000000\t3.000000\r\n20000.000000\t0.000000\r\n";

try {
  await test("loads cleanly: no errors, three group tabs, a curve and an enabled Export", async () => {
    await open("/?fresh");
    const r = await run(`await new Promise(r => setTimeout(r, 500));
      return { title: document.title, tabs: document.querySelectorAll(".tab").length, rows: document.querySelectorAll("#points-table tbody tr").length,
        export: !document.getElementById("btn-export").disabled, notice: document.getElementById("notice").hidden };`);
    assert.match(r.title, /Smaart/);
    assert.equal(r.tabs, 3);
    assert.ok(r.rows > 20);
    assert.ok(r.export);
    assert.deepEqual(problems, []);
  });

  await test("no sideways scrolling at phone, tablet-ish and desktop widths", async () => {
    for (const width of [375, 760, 1000, 1400]) {
      await send("Emulation.setDeviceMetricsOverride", { width, height: 800, deviceScaleFactor: 1, mobile: width < 600 });
      await settle(300);
      const w = await run("return { sw: document.documentElement.scrollWidth, cw: document.documentElement.clientWidth };");
      assert.ok(w.sw <= w.cw + 1, `${width}px wide: scrollWidth ${w.sw} > clientWidth ${w.cw}`);
    }
    await send("Emulation.clearDeviceMetricsOverride");
  });

  await test("importing a .crv fills the curve, and the table matches the file", async () => {
    await open("/?fresh");
    const r = await run(`const dt = new DataTransfer(); dt.items.add(new File([${JSON.stringify(CRV)}], "Room.crv"));
      const inp = document.getElementById("file-import"); inp.files = dt.files; inp.dispatchEvent(new Event("change"));
      await new Promise(r => setTimeout(r, 800));
      return { name: document.getElementById("p-name").value, rows: [...document.querySelectorAll("#points-table tbody tr")].map(t => t.textContent), colour: document.getElementById("p-color").value };`);
    assert.equal(r.name, "Room");
    assert.equal(r.rows.length, 3);
    assert.match(r.rows[1], /1000\.000000.*3\.000000/);
    assert.equal(r.colour, "#00ff00");
  });

  await test("editing a number, bad input, and Undo leave the box and the document in step", async () => {
    await open("/?fresh");
    const r = await run(`const tol = document.getElementById("p-tol");
      tol.value = "5"; tol.dispatchEvent(new Event("input", { bubbles: true })); await new Promise(r => setTimeout(r, 100));
      document.getElementById("btn-undo").click(); await new Promise(r => setTimeout(r, 200));
      const afterUndo = tol.value;
      tol.value = "abc"; tol.dispatchEvent(new Event("input", { bubbles: true })); const invalid = tol.getAttribute("aria-invalid");
      tol.dispatchEvent(new Event("blur"));
      return { afterUndo, invalid, afterBlur: tol.value };`);
    assert.deepEqual(r, { afterUndo: "3", invalid: "true", afterBlur: "3" });
  });

  await test("a layer value a reload would refuse (Bell Q 100, pivot 0) is refused with a reason, and the curve survives a reload", async () => {
    await open("/?fresh");
    const r = await run(`const wait = (ms) => new Promise(r => setTimeout(r, ms));
      const box = (start) => { const l = [...document.querySelectorAll("#layers label")].find(x => x.textContent.startsWith(start)); return document.getElementById(l.htmlFor); };
      const msg = (i) => { const m = i.dataset.msg && document.getElementById(i.dataset.msg); return m && !m.hidden ? m.textContent : ""; };
      document.getElementById("add-kind").value = "bell"; document.getElementById("btn-add").click(); await wait(150);
      const q = box("Q (0.1"); q.value = "100"; q.dispatchEvent(new Event("input", { bubbles: true })); await wait(100);
      const bellTitle = [...document.querySelectorAll("#layers .title")].map(t => t.textContent).find(t => /Bell/.test(t));
      const qState = { invalid: q.getAttribute("aria-invalid"), msg: msg(q), described: (q.getAttribute("aria-describedby") || "").includes(q.dataset.msg) };
      q.dispatchEvent(new Event("blur")); const qBack = q.value; const qMsgGone = msg(q) === "";
      document.getElementById("add-kind").value = "lfTilt"; document.getElementById("btn-add").click(); await wait(150);
      const pivots = [...document.querySelectorAll("#layers label")].filter(x => x.textContent === "Pivot (Hz)").map(l => document.getElementById(l.htmlFor));
      const pv = pivots.at(-1); pv.value = "0"; pv.dispatchEvent(new Event("input", { bubbles: true })); await wait(100);
      const pState = { invalid: pv.getAttribute("aria-invalid"), msg: msg(pv) };
      const tol = document.getElementById("p-tol"); tol.value = "5000"; tol.dispatchEvent(new Event("input", { bubbles: true }));
      const tState = { invalid: tol.getAttribute("aria-invalid"), msg: msg(tol) }; tol.dispatchEvent(new Event("blur"));
      const n = document.getElementById("p-name"); n.value = "Survives"; n.dispatchEvent(new Event("input", { bubbles: true })); await wait(600);
      return { bellTitle, qState, qBack, qMsgGone, pState, tState, notice: document.getElementById("notice").textContent };`);
    assert.match(r.bellTitle, /Q 1 /, "the stored Q is unchanged");
    assert.equal(r.qState.invalid, "true");
    assert.match(r.qState.msg, /Q must be between 0\.1 and 50/);
    assert.ok(r.qState.described, "the message is linked to the box");
    assert.deepEqual([r.qBack, r.qMsgGone], ["1", true]);
    assert.equal(r.pState.invalid, "true");
    assert.match(r.pState.msg, /greater than 0 Hz/);
    assert.equal(r.tState.invalid, "true");
    assert.match(r.tState.msg, /between -1000 and 1000/);
    assert.doesNotMatch(r.notice, /Autosave/);
    await open("/");
    const back = await run(`return { name: document.getElementById("p-name").value, titles: [...document.querySelectorAll("#layers .title")].map(t => t.textContent).join("|") };`);
    assert.equal(back.name, "Survives");
    assert.match(back.titles, /Bell .*Q 1 /);
    await open("/?fresh");
  });

  await test("a shared link opens on a blank page, and asks first when a curve is open", async () => {
    await open("/?fresh");
    const r = await run(`const share = await import("/js/share.js"); const doc = await import("/js/doc.js");
      const a = doc.newDoc(); a.props.name = "From link A"; const b = doc.newDoc(); b.props.name = "From link B";
      location.hash = "d=" + await share.encodeShare(a); await new Promise(r => setTimeout(r, 700));
      const first = { name: document.getElementById("p-name").value, hash: location.hash, dialog: document.getElementById("dlg-link").open };
      location.hash = "d=" + await share.encodeShare(b); await new Promise(r => setTimeout(r, 700));
      const second = { name: document.getElementById("p-name").value, dialog: document.getElementById("dlg-link").open };
      document.getElementById("link-keep").click(); await new Promise(r => setTimeout(r, 200));
      const kept = document.getElementById("p-name").value;
      location.hash = "d=" + await share.encodeShare(b); await new Promise(r => setTimeout(r, 700));
      document.getElementById("link-open").click(); await new Promise(r => setTimeout(r, 300));
      return { first, second, kept, opened: document.getElementById("p-name").value, bad: (location.hash = "d=%%%", 1) };`);
    assert.deepEqual(r.first, { name: "From link A", hash: "", dialog: false });
    assert.deepEqual(r.second, { name: "From link A", dialog: true });
    assert.equal(r.kept, "From link A");
    assert.equal(r.opened, "From link B");
  });

  await test("a broken autosave doesn't stop the page, a good one is restored, and ?fresh forgets it", async () => {
    // plant the bad value as each new page starts (the previous page writes its own autosave as it closes)
    const planted = await send("Page.addScriptToEvaluateOnNewDocument", { source: 'localStorage.setItem("tcb-autosave", "{not json")' });
    await open("/");
    await send("Page.removeScriptToEvaluateOnNewDocument", { identifier: planted.identifier });
    assert.equal(await run('return document.getElementById("p-name").value'), "Target curve");
    await run(`const n = document.getElementById("p-name"); n.value = "Saved one"; n.dispatchEvent(new Event("input", { bubbles: true })); await new Promise(r => setTimeout(r, 600));`);
    await open("/");
    assert.equal(await run('return document.getElementById("p-name").value'), "Saved one");
    await open("/?fresh");
    assert.equal(await run('return document.getElementById("p-name").value'), "Target curve");
  });

  await test("the hover readout shows the wavelength and the table never does", async () => {
    await open("/?fresh");
    const r = await run(`const svg = document.getElementById("plot"); const b = svg.getBoundingClientRect();
      for (const T of [PointerEvent, MouseEvent]) svg.dispatchEvent(new T(T === PointerEvent ? "pointermove" : "mousemove", { clientX: b.left + b.width / 2, clientY: b.top + b.height / 2, bubbles: true, pointerType: "mouse" }));
      await new Promise(r => setTimeout(r, 200));
      return { readout: [...svg.querySelectorAll("text")].map(t => t.textContent).find(t => /Hz.*dB.*\\b(m|cm|mm)$/.test(t)) ?? null, cols: [...document.querySelectorAll("#points-table th")].map(t => t.textContent) };`);
    assert.ok(r.readout, "a readout with a wavelength");
    assert.deepEqual(r.cols, ["Hz", "dB"]);
  });

  await test("every layer type can be added and opened, the tabs and eyes work, and ghosts and presets still respond", async () => {
    await open("/?fresh");
    const r = await run(`const kinds = [...document.querySelectorAll("#add-kind option")].map(o => o.value);
      for (const k of kinds) {
        document.getElementById("add-kind").value = k; document.getElementById("btn-add").click(); await new Promise(r => setTimeout(r, 60));
        const li = [...document.querySelectorAll("#layers li")].at(-1);
        if (!li.querySelector(".layer-head")) throw new Error("no row for " + k);
        if (!li.querySelector("input, select, button.wide, .field")) throw new Error("no editor for " + k);
      }
      const rows = document.querySelectorAll("#layers li.layer").length;
      document.getElementById("tab-2").click(); await new Promise(r => setTimeout(r, 100));
      const emptyTab = document.querySelector("#layers .empty") !== null;
      document.getElementById("eye-2").click(); const hidden = document.getElementById("tab-2").classList.contains("hiddengroup");
      document.getElementById("eye-2").click();
      document.getElementById("tab-1").click();
      document.getElementById("btn-ghosts").click(); await new Promise(r => setTimeout(r, 100));
      const ghosted = document.querySelectorAll("#layers li.ghosted").length;
      document.getElementById("btn-presets").click(); await new Promise(r => setTimeout(r, 150));
      const presetsOpen = document.getElementById("dlg-presets").open;
      document.getElementById("btn-presets-close").click();
      return { kinds: kinds.length, rows, emptyTab, hidden, ghosted: ghosted > 0, presetsOpen };`);
    assert.ok(r.kinds >= 15, "all layer types are offered");
    assert.equal(r.rows, 6 + r.kinds);
    assert.deepEqual([r.emptyTab, r.hidden, r.ghosted, r.presetsOpen], [true, true, true, true]);
  });

  await test("a reference trace imports, its boxes work, and it can become a layer; importing onto a curve asks replace or add", async () => {
    await open("/?fresh");
    const r = await run(`const rows = []; for (let i = 0; i <= 40; i++) rows.push((20 * 2 ** (i / 4)).toFixed(2) + " " + (70 + 3 * Math.sin(i)).toFixed(2));
      const dt = new DataTransfer(); dt.items.add(new File(["* test" + String.fromCharCode(10) + "Freq SPL" + String.fromCharCode(10) + rows.join(String.fromCharCode(10))], "Room test.txt"));
      const inp = document.getElementById("file-trace"); inp.files = dt.files; inp.dispatchEvent(new Event("change")); await new Promise(r => setTimeout(r, 600));
      const shown = !document.getElementById("trace-ctl").hidden && document.querySelectorAll(".plot .template").length === 1;
      const off = document.getElementById("tr-offset"); off.value = "abc"; off.dispatchEvent(new Event("input", { bubbles: true })); off.dispatchEvent(new Event("blur"));
      const offsetBack = off.value;
      document.getElementById("tr-norm").click(); document.getElementById("tr-show").click(); await new Promise(r => setTimeout(r, 200));
      const hidden = document.querySelectorAll(".plot .template").length === 0;
      const before = document.querySelectorAll("#layers li.layer").length;
      document.getElementById("tr-layer").click(); await new Promise(r => setTimeout(r, 200));
      const after = document.querySelectorAll("#layers li.layer").length;
      const lastTitle = [...document.querySelectorAll("#layers li.layer")].at(-1).querySelector("[aria-expanded]");
      const collapsed = lastTitle?.getAttribute("aria-expanded") === "false";
      // a file dropped on a curve that has been edited asks what to do
      document.getElementById("p-name").value = "Edited"; document.getElementById("p-name").dispatchEvent(new Event("input", { bubbles: true }));
      const dt2 = new DataTransfer(); dt2.items.add(new File([${JSON.stringify(CRV)}], "Other.crv"));
      const imp = document.getElementById("file-import"); imp.files = dt2.files; imp.dispatchEvent(new Event("change")); await new Promise(r => setTimeout(r, 500));
      const asked = document.getElementById("dlg-import").open;
      document.getElementById("imp-add").click(); await new Promise(r => setTimeout(r, 300));
      return { shown, offsetBack, hidden, layerAdded: after === before + 1, collapsed, asked, added: document.querySelectorAll("#layers li.layer").length === after + 1, name: document.getElementById("p-name").value };`);
    assert.deepEqual(r, { shown: true, offsetBack: "0", hidden: true, layerAdded: true, collapsed: true, asked: true, added: true, name: "Edited" });
  });

  await test("a transfer function text trace can be downloaded with the target taken off it (or added), layout unchanged", async () => {
    await open("/?fresh");
    const r = await run(`const wait = (ms) => new Promise(r => setTimeout(r, ms));
      const CRLF = String.fromCharCode(13, 10);
      const src = ["\\tMy Mic\\t\\t", "Frequency (Hz)\\tMagnitude (dB)\\tPhase (degrees)\\tCoherence"];
      for (let i = 0; i <= 30; i++) src.push((20 * 2 ** (i / 3)).toFixed(6) + "\\t" + (-5 + Math.sin(i)).toFixed(2) + "\\t" + (i * 3).toFixed(2) + "\\t0.90");
      const dt = new DataTransfer(); dt.items.add(new File([src.join(CRLF) + CRLF], "My Mic.txt"));
      const inp = document.getElementById("file-trace"); inp.files = dt.files; inp.dispatchEvent(new Event("change")); await wait(500);
      const shown = !document.getElementById("tr-export").hidden;
      const cohRow = !document.getElementById("tr-coh-row").hidden;
      const set = (id, v) => { const e = document.getElementById(id); e.value = v; e.dispatchEvent(new Event("change", { bubbles: true })); };
      const peakOff = document.getElementById("tr-peak").disabled;
      set("tr-smooth", "3"); set("tr-smooth-lf", "1"); set("tr-peak", "3"); set("tr-norm-at", "avg"); document.getElementById("tr-norm").click();
      document.getElementById("tr-coh-on").click(); await wait(200);
      const info = document.getElementById("trace-info").textContent;
      const peakOn = !document.getElementById("tr-peak").disabled;
      set("tr-smooth", "0"); set("tr-smooth-lf", "same"); set("tr-peak", "0"); set("tr-norm-at", "1k"); document.getElementById("tr-norm").click();
      document.getElementById("tr-coh-on").click(); await wait(200);
      document.getElementById("add-kind").value = "fullTilt"; document.getElementById("btn-add").click(); await wait(200);
      const grabbed = [];
      const real = URL.createObjectURL; URL.createObjectURL = (b) => { grabbed.push(b); return real.call(URL, b); };
      const name = []; const clk = HTMLAnchorElement.prototype.click; HTMLAnchorElement.prototype.click = function () { name.push(this.download); };
      const sub = document.getElementById("tr-subtract");
      if (!sub.checked) sub.click();
      document.getElementById("tr-download").click(); await wait(300);
      sub.click(); document.getElementById("tr-download").click(); await wait(300);
      HTMLAnchorElement.prototype.click = clk; URL.createObjectURL = real;
      const [a, b] = await Promise.all(grabbed.map(x => x.text()));
      const la = a.split(CRLF), lb = b.split(CRLF);
      let target = 0, same = true;
      for (let i = 2; i < la.length - 1; i++) {
        const x = la[i].split("\\t"), y = lb[i].split("\\t"), o = src[i].split("\\t");
        target = Math.max(target, Math.abs(Number(x[1]) - Number(y[1])));
        if (x[0] !== o[0] || y[0] !== o[0] || x[2] !== o[2] || x[3] !== o[3] || y[3] !== o[3]) same = false;
        if (Math.abs((Number(x[1]) + Number(y[1])) / 2 - Number(o[1])) > 0.011) same = false;
      }
      return { shown, cohRow, peakOff, peakOn, info: /Ignoring [0-9]+ of 31 bins/.test(info), name: name[0], head: la.slice(0, 2).join("|") === src.slice(0, 2).join("|"), rows: la.length === src.length + 1, same, differ: target > 0.5, subtractSaved: sub.checked === false };`);
    assert.deepEqual(r, { shown: true, cohRow: true, peakOff: true, peakOn: true, info: true, name: "My Mic with target.txt", head: true, rows: true, same: true, differ: true, subtractSaved: true });
  });

  await test("GLOBCON CSV can be chosen and exports its own 1024-point grid", async () => {
    await open("/?fresh");
    const r = await run(`const wait = (ms) => new Promise(r => setTimeout(r, ms));
      document.getElementById("add-kind").value = "fullTilt"; document.getElementById("btn-add").click(); await wait(200);
      const sel = document.getElementById("export-format");
      sel.value = "globcon-csv"; sel.dispatchEvent(new Event("change", { bubbles: true })); await wait(300);
      const note = !document.getElementById("export-note-globcon").hidden;
      const enabled = !document.getElementById("btn-export").disabled;
      const grabbed = []; const real = URL.createObjectURL; URL.createObjectURL = (b) => { grabbed.push(b); return real.call(URL, b); };
      const names = []; const clk = HTMLAnchorElement.prototype.click; HTMLAnchorElement.prototype.click = function () { names.push(this.download); };
      document.getElementById("btn-export").click(); await wait(300);
      HTMLAnchorElement.prototype.click = clk; URL.createObjectURL = real;
      const text = grabbed.length ? await grabbed[0].text() : "";
      const lines = text.split(String.fromCharCode(10));
      sel.value = "smaart-tf"; sel.dispatchEvent(new Event("change", { bubbles: true })); await wait(200);
      return { note, enabled, name: /[.]csv$/.test(names[0] || ""), head: lines[0], rows: lines.length, first: lines[1].slice(0, 5), last: lines[1024].startsWith("32000.0,"), noteGone: document.getElementById("export-note-globcon").hidden };`);
    assert.deepEqual(r, { note: true, enabled: true, name: true, head: "FREQUENCY,MAGNITUDE", rows: 1026, first: "10.0,", last: true, noteGone: true });
  });

  await test("presets: a built-in loads, a curve can be saved in the browser, listed and loaded back", async () => {
    await open("/?fresh");
    const r = await run(`const wait = (ms) => new Promise(r => setTimeout(r, ms));
      const btn = (text) => [...document.querySelectorAll("#presets-body button")].find(b => b.textContent.trim() === text);
      document.getElementById("btn-presets").click(); await wait(200);
      const builtIn = [...document.querySelectorAll("#presets-body button")].find(b => /^Load/.test(b.textContent.trim()) || b.textContent.trim() === "Load");
      const sawBuiltIns = document.querySelectorAll("#presets-body li").length > 3;
      builtIn.click(); await wait(300);
      const closed = !document.getElementById("dlg-presets").open;
      const loaded = document.getElementById("p-name").value;
      document.getElementById("p-name").value = "My saved curve"; document.getElementById("p-name").dispatchEvent(new Event("input", { bubbles: true }));
      document.getElementById("btn-presets").click(); await wait(200);
      document.getElementById("preset-name").value = "e2e preset"; btn("Save in browser").click(); await wait(200);
      const status = document.getElementById("presets-status").textContent;
      document.getElementById("btn-presets-close").click();
      document.getElementById("btn-new").click(); await wait(300);
      const afterNew = document.getElementById("p-name").value;
      document.getElementById("btn-presets").click(); await wait(200);
      const row = [...document.querySelectorAll("#presets-body li")].find(li => li.textContent.includes("e2e preset"));
      [...row.querySelectorAll("button")].find(b => /Load/.test(b.textContent)).click(); await wait(300);
      return { sawBuiltIns, closed, loaded, status, afterNew, back: document.getElementById("p-name").value };`);
    assert.ok(r.sawBuiltIns && r.closed);
    assert.match(r.status, /Saved/);
    assert.equal(r.afterNew, "Target curve");
    assert.equal(r.back, "My saved curve");
  });

  await test("Save preset as JSON downloads a file, and Copy as text copies the rows the table shows (GLOBCON too)", async () => {
    await open("/?fresh");
    const r = await run(`const wait = (ms) => new Promise(r => setTimeout(r, ms));
      const names = []; const clk = HTMLAnchorElement.prototype.click; HTMLAnchorElement.prototype.click = function () { names.push(this.download); };
      document.getElementById("btn-presets").click(); await wait(200);
      [...document.querySelectorAll("#presets-body button")].find(b => b.textContent.trim() === "Save preset as JSON").click(); await wait(200);
      HTMLAnchorElement.prototype.click = clk;
      document.getElementById("btn-presets-close").click();
      const copied = []; navigator.clipboard.writeText = async (t) => { copied.push(t); };
      const sel = document.getElementById("export-format");
      sel.value = "globcon-csv"; sel.dispatchEvent(new Event("change", { bubbles: true })); await wait(300);
      const tableRows = document.querySelectorAll("#points-table tbody tr").length;
      document.getElementById("btn-copy").click(); await wait(200);
      sel.value = "smaart-tf"; sel.dispatchEvent(new Event("change", { bubbles: true })); await wait(200);
      return { json: names[0] ?? null, tableRows, copiedRows: copied.length ? copied[0].split(String.fromCharCode(10)).length : 0 };`);
    assert.equal(r.json, "Target curve.json");
    assert.equal(r.tableRows, 1024);
    assert.equal(r.copiedRows, 1024);
  });

  await test("the editor stops at 50 layers (the most a saved curve can hold), and Add point copes with tiny frequencies", async () => {
    const { newDoc, newLayer } = await import("../js/doc.js");
    const full = newDoc();
    full.layers[0].points = [[0.01, 0], [0.02, 0]];
    while (full.layers.length < 50) full.layers.push(newLayer("gain"));
    const planted = await send("Page.addScriptToEvaluateOnNewDocument", { source: `localStorage.setItem("tcb-autosave", ${JSON.stringify(JSON.stringify(full))})` });
    await open("/");
    await send("Page.removeScriptToEvaluateOnNewDocument", { identifier: planted.identifier });
    const r = await run(`const wait = (ms) => new Promise(r => setTimeout(r, ms));
      const count = () => document.querySelectorAll("#layers li.layer").length;
      const before = count();
      document.getElementById("add-kind").value = "gain"; document.getElementById("btn-add").click(); await wait(200);
      const after = count();
      const notice = document.getElementById("notice").textContent;
      document.querySelector("#layers li.layer .title").click(); await wait(100);
      const addPoint = () => [...document.querySelectorAll("#layers li.layer button")].find(b => b.textContent === "Add point");
      addPoint().click(); await wait(100); addPoint().click(); await wait(100);
      const hz = [...document.querySelectorAll("#layers .pts-table input[aria-label$=' Hz']")].map(i => Number(i.value));
      return { before, after, notice: /at most 50 layers/.test(notice), hz };`);
    assert.deepEqual([r.before, r.after, r.notice], [50, 50, true]);
    assert.equal(r.hz.length, 4);
    assert.ok(r.hz.every((f) => f > 0) && new Set(r.hz).size === 4, `frequencies ${r.hz}`);
    // a Points layer stops at 5000 points, the most a saved layer can hold
    const big = newDoc();
    big.layers[0].points = Array.from({ length: 5000 }, (_, i) => [20 + i, 0]);
    const planted2 = await send("Page.addScriptToEvaluateOnNewDocument", { source: `localStorage.setItem("tcb-autosave", ${JSON.stringify(JSON.stringify(big))})` });
    await open("/");
    await send("Page.removeScriptToEvaluateOnNewDocument", { identifier: planted2.identifier });
    const p = await run(`const wait = (ms) => new Promise(r => setTimeout(r, ms));
      document.querySelector("#layers li.layer .title").click(); await wait(300);
      [...document.querySelectorAll("#layers li.layer button")].find(b => b.textContent === "Add point").click(); await wait(300);
      return { title: document.querySelector("#layers li.layer .title").textContent, notice: /at most 5000 points/.test(document.getElementById("notice").textContent) };`);
    assert.match(p.title, /Points \(5000\)/);
    assert.equal(p.notice, true);
    // a new Points layer brings 2 points, so a curve already at 20000 points in total takes no more
    const crowded = newDoc();
    crowded.layers[0].points = Array.from({ length: 5000 }, (_, i) => [20 + i, 0]);
    for (let k = 1; k < 4; k++) { const l = newLayer("points"); l.points = crowded.layers[0].points.map(([f, g]) => [f + k / 10, g]); crowded.layers.push(l); }
    const planted3 = await send("Page.addScriptToEvaluateOnNewDocument", { source: `localStorage.setItem("tcb-autosave", ${JSON.stringify(JSON.stringify(crowded))})` });
    await open("/");
    await send("Page.removeScriptToEvaluateOnNewDocument", { identifier: planted3.identifier });
    const t = await run(`const wait = (ms) => new Promise(r => setTimeout(r, ms));
      const before = document.querySelectorAll("#layers li.layer").length;
      const kind = document.getElementById("add-kind"); kind.value = "points"; kind.dispatchEvent(new Event("change"));
      document.getElementById("btn-add").click(); await wait(300);
      return { added: document.querySelectorAll("#layers li.layer").length - before, notice: /20000 points/.test(document.getElementById("notice").textContent) };`);
    assert.deepEqual(t, { added: 0, notice: true });
    await open("/?fresh");
  });

  await test("with a trim hiding the first point, a drag handle can still be reached with Tab", async () => {
    await open("/?fresh");
    const r = await run(`const lo = document.getElementById("trim-low"); lo.value = "40"; lo.dispatchEvent(new Event("input", { bubbles: true }));
      await new Promise(r => setTimeout(r, 200));
      const hs = [...document.querySelectorAll("#plot .handle")];
      return { handles: hs.length, tabbable: hs.filter(h => h.getAttribute("tabindex") === "0").length };`);
    assert.deepEqual(r, { handles: 1, tabbable: 1 });
  });

  await test("About opens as a pop-out and closes again", async () => {
    await open("/?fresh");
    const r = await run(`const d = document.getElementById("dlg-about"); const before = d.open;
      document.getElementById("btn-about").click(); const opened = d.open; const text = d.textContent.includes("Smaart target curve");
      document.getElementById("btn-about-close").click();
      return { before, opened, text, after: d.open };`);
    assert.deepEqual(r, { before: false, opened: true, text: true, after: false });
  });

  await test("works offline once loaded (service worker)", async () => {
    await open("/?fresh");
    const ready = await run(`const reg = await Promise.race([navigator.serviceWorker.ready, new Promise(r => setTimeout(() => r(null), 8000))]);
      if (!reg) return false;
      for (let i = 0; i < 50 && !(await caches.keys()).length; i++) await new Promise(r => setTimeout(r, 100));
      return (await caches.keys()).length > 0;`);
    assert.ok(ready, "service worker active with a cache");
    await send("Network.enable");
    await send("Network.emulateNetworkConditions", { offline: true, latency: 0, downloadThroughput: 0, uploadThroughput: 0 });
    await send("Page.reload", { ignoreCache: true });
    let loaded = false;
    for (let i = 0; i < 60 && !loaded; i++) {
      await settle(150);
      try { loaded = await run('return !!document.querySelector("#layers li") && document.getElementById("points-table").tBodies[0].rows.length > 5;'); } catch { /* still loading */ }
    }
    await send("Network.emulateNetworkConditions", { offline: false, latency: 0, downloadThroughput: -1, uploadThroughput: -1 });
    assert.ok(loaded, "the page loaded and drew a curve with no network");
  });

  await test("a network that doesn't answer opens the saved copy, then says a newer version is ready", async () => {
    await open("/?fresh");
    await run(`await navigator.serviceWorker.ready; if (!navigator.serviceWorker.controller) await new Promise(r => setTimeout(r, 500)); return true;`);
    hangPageOnce = true;
    newerCss = true;
    await send("Page.navigate", { url: `${base}/` });
    let told = false;
    for (let i = 0; i < 80 && !told; i++) {
      await settle(150);
      try { told = await run('return /newer version of the app is ready/i.test(document.getElementById("notice").textContent);'); } catch { /* still loading */ }
    }
    newerCss = false;
    for (const res of hung.splice(0)) res.destroy();
    assert.equal(hangPageOnce, false, "the page request did hang");
    assert.ok(told, `the page opened from the saved copy and showed the notice; ${JSON.stringify(await run('return { notice: document.getElementById("notice").textContent, controlled: !!navigator.serviceWorker.controller, ready: document.readyState };'))}, newer css served: ${servedNewer}`);
  });

  await test("Keep original grid: an added point is exported and its handle sits on it; a point past the import is named, not lost", async () => {
    await open("/?fresh");
    const r = await run(`const wait = (ms) => new Promise(r => setTimeout(r, ms));
      const dt = new DataTransfer(); dt.items.add(new File([${JSON.stringify(CRV)}], "Room.crv"));
      const inp = document.getElementById("file-import"); inp.files = dt.files; inp.dispatchEvent(new Event("change")); await wait(600);
      const rows = () => [...document.querySelectorAll("#points-table tbody tr")].map(t => [...t.cells].map(c => c.textContent));
      const before = rows().length;
      document.querySelector("#layers li.layer .title").click(); await wait(100);
      const type = (label, v) => { const i = document.querySelector('#layers .pts-table input[aria-label="' + label + '"]'); i.value = v; i.dispatchEvent(new Event("input", { bubbles: true })); };
      type("Point 2 dB", "3"); await wait(100); // 1 kHz up to +3 dB first, so the new point is off the straight line
      [...document.querySelectorAll("#layers li.layer button")].find(b => b.textContent === "Add point").click(); await wait(200);
      type("Point 3 Hz", "2000"); type("Point 3 dB", "-4"); await wait(200);
      const added = rows().find(r => r[0] === "2000.000000");
      const handle = [...document.querySelectorAll("#plot .handle")].find(h => Number(h.dataset.f) === 2000);
      const mid = { count: rows().length, added, handleG: handle ? Number(handle.dataset.g) : null };
      type("Point 3 Hz", "25000"); await wait(200);
      return { before, mid, warn: document.querySelector("#validation li.warn")?.textContent ?? "", exportOn: !document.getElementById("btn-export").disabled,
        after: rows().length, handle25k: [...document.querySelectorAll("#plot .handle")].some(h => Number(h.dataset.f) === 25000) };`);
    assert.equal(r.before, 3);
    assert.equal(r.mid.count, 4, "the new point is a row of its own");
    assert.deepEqual(r.mid.added, ["2000.000000", "-4.000000"]);
    assert.equal(r.mid.handleG, -4, "the handle's value is the exported value");
    assert.match(r.warn, /25000 Hz is outside the imported range \(20 to 20000 Hz\)/);
    assert.equal(r.exportOn, true, "a warning doesn't block export");
    assert.equal(r.after, 3);
    assert.equal(r.handle25k, false, "no handle off the exported curve");
  });

  await test("a drag redraws at most once per frame, and its release gives the exact final value as one undo step", async () => {
    await open("/?fresh");
    // Frames are held back for the whole drag, so only the flush on release can apply the moves.
    const h = await run(`window.__frames = []; window.__raf = window.requestAnimationFrame; window.__caf = window.cancelAnimationFrame;
      window.requestAnimationFrame = (cb) => window.__frames.push(cb); window.cancelAnimationFrame = () => {};
      const svg = document.getElementById("plot"); svg.scrollIntoView({ block: "center" }); await new Promise(r => setTimeout(r, 100));
      const c = svg.querySelector('.handle[data-handle="1"]'); const r = c.getBoundingClientRect(); const box = svg.getBoundingClientRect();
      return { x: r.left + r.width / 2, y: r.top + r.height / 2, boxH: box.height, yMin: Number(c.getAttribute("aria-valuemin")), yMax: Number(c.getAttribute("aria-valuemax")),
        g0: Number(c.dataset.g), curve: svg.querySelector(".curve").getAttribute("d"), undo: document.getElementById("btn-undo").disabled };`);
    assert.equal(h.undo, true, "nothing to undo on a fresh page");
    const mouse = (type, y, buttons) => send("Input.dispatchMouseEvent", { type, x: h.x, y, button: "left", buttons, clickCount: 1 });
    await mouse("mousePressed", h.y, 1);
    await mouse("mouseMoved", h.y - 20, 1); // A
    await mouse("mouseMoved", h.y - 47, 1); // B: the latest position wins
    const mid = await run(`return { curve: document.getElementById("plot").querySelector(".curve").getAttribute("d"), frames: window.__frames.length };`);
    assert.equal(mid.curve, h.curve, "no redraw yet: the moves wait for a frame");
    assert.equal(mid.frames, 1, "two moves asked for one frame");
    await mouse("mouseReleased", h.y - 47, 0);
    const PH = 440 - 16 - 36; // the plot's height in SVG units (plot.js H and margins)
    const dDb = Math.min(h.yMax - h.g0, Math.max(h.yMin - h.g0, ((47 / h.boxH) * 440 / PH) * (h.yMax - h.yMin)));
    const want = Math.round((h.g0 + dDb) * 100) / 100;
    const r = await run(`await new Promise(r => setTimeout(r, 100));
      const g = () => Number(document.querySelector('#plot .handle[data-handle="1"]').dataset.g); // the 20 kHz point's handle
      const after = { g: g(), undo: document.getElementById("btn-undo").disabled, valid: document.querySelector("#validation li.ok") !== null };
      document.getElementById("btn-undo").click(); await new Promise(r => setTimeout(r, 100));
      const back = { g: g(), undo: document.getElementById("btn-undo").disabled };
      window.requestAnimationFrame = window.__raf; window.cancelAnimationFrame = window.__caf;
      for (const cb of window.__frames) cb(performance.now()); // a frame left over from the drag must change nothing now
      await new Promise(r => setTimeout(r, 100));
      return { after, back, late: g() };`);
    assert.ok(Math.abs(want) > 1, `the drag moved the point (${want} dB)`);
    assert.equal(r.after.g, want, "the exact value of the last pointer position");
    assert.equal(r.after.undo, false);
    assert.equal(r.after.valid, true, "the export checks are listed again on release");
    assert.deepEqual(r.back, { g: h.g0, undo: true }, "one Undo restores the start, and there is nothing more to undo");
    assert.equal(r.late, h.g0, "a frame left over from the drag changes nothing");
  });

  await test("an autosave that fails to draw is copied to tcb-autosave-bad before it is forgotten, and the notice says so", async () => {
    const { newDoc } = await import("../js/doc.js");
    const saved = newDoc();
    saved.props.name = "Broken on draw";
    const text = JSON.stringify(saved);
    // the table body's first redraw throws, as a fault in drawing would
    const planted = await send("Page.addScriptToEvaluateOnNewDocument", { source: `localStorage.setItem("tcb-autosave", ${JSON.stringify(text)}); localStorage.removeItem("tcb-autosave-bad");
      { let n = 0; const real = HTMLTableSectionElement.prototype.replaceChildren;
        HTMLTableSectionElement.prototype.replaceChildren = function (...a) { if (n++ === 0) throw new Error("test fault"); return real.apply(this, a); }; }` });
    await open("/");
    await send("Page.removeScriptToEvaluateOnNewDocument", { identifier: planted.identifier });
    const r = await run(`return { name: document.getElementById("p-name").value, backup: localStorage.getItem("tcb-autosave-bad"), notice: document.getElementById("notice").textContent };`);
    assert.equal(r.name, "Target curve", "a new curve was started");
    assert.equal(r.backup, text, "the saved curve is kept, as it was");
    assert.match(r.notice, /test fault/);
    assert.match(r.notice, /tcb-autosave-bad/);
    await open("/?fresh");
    assert.equal(await run('return localStorage.getItem("tcb-autosave-bad")'), text, "?fresh doesn't touch the copy");
  });

  // ---- accessibility and touch
  const size = (width, height, mobile = false) => send("Emulation.setDeviceMetricsOverride", { width, height, deviceScaleFactor: 1, mobile });
  const press = async (key, modifiers = 0) => {
    const extra = key === "Enter" ? { text: "\r", windowsVirtualKeyCode: 13 } : key === "Tab" ? { windowsVirtualKeyCode: 9 } : {};
    await send("Input.dispatchKeyEvent", { type: "keyDown", key, code: key, modifiers, ...extra });
    await send("Input.dispatchKeyEvent", { type: "keyUp", key, code: key, modifiers, ...extra });
    await settle(60);
  };
  const SHIFT = 8;

  await test("touch targets are at least 44 px: every control, tick box and point handle, on an iPad and a phone", async () => {
    for (const [w, h] of [[1024, 768], [820, 1180], [375, 800]]) {
      await size(w, h, w < 600);
      await open("/?fresh");
      const small = await run(`const wait = (ms) => new Promise(r => setTimeout(r, ms)); const bad = [];
        const check = (host) => { for (const e of host.querySelectorAll("button, select, input:not([type=file]), a.bmc")) {
          const box = e.matches("[type=checkbox], [type=radio]") ? e.closest("label") ?? e : e;
          const r = box.getBoundingClientRect(); if (!r.width) continue; // not shown
          if (r.height < 43.9 || r.width < 43.9) bad.push((e.id || e.getAttribute("aria-label") || e.textContent || e.type) + " " + r.width.toFixed(0) + "x" + r.height.toFixed(0));
        } };
        for (const t of document.querySelectorAll("#layers .title")) if (/Points/.test(t.textContent)) { t.click(); break; }
        document.getElementById("g-simplify").click(); await wait(200);
        check(document.body);
        for (const c of document.querySelectorAll("#plot .handle")) { const r = c.getBoundingClientRect(); if (r.width < 43.9) bad.push("plot handle " + r.width.toFixed(1)); }
        document.getElementById("btn-presets").click(); await wait(350); check(document.getElementById("dlg-presets"));
        return bad;`);
      assert.deepEqual(small, [], `${w}px wide`);
    }
    await send("Emulation.clearDeviceMetricsOverride");
  });

  await test("a layer's delete button stands apart from its up and down buttons, and the name keeps its room", async () => {
    for (const w of [375, 1024, 1400]) {
      await size(w, 800, w < 600);
      await open("/?fresh");
      const r = await run(`const ghosts = document.getElementById("btn-ghosts"); if (ghosts.getAttribute("aria-pressed") !== "true") ghosts.click(); await new Promise(r => setTimeout(r, 100));
        const li = document.querySelector("#layers li.layer"); const b = (a) => li.querySelector('[data-action="' + a + '"]').getBoundingClientRect();
        const out = { gap: b("del").left - b("down").right, title: b("toggle").width }; // the tightest case: ghost numbers shown
        ghosts.click(); return out;`);
      assert.ok(r.gap >= 14, `${w}px wide: ${r.gap}px between down and delete`);
      assert.ok(r.title >= 80, `${w}px wide: the title is ${r.title}px`);
    }
    await send("Emulation.clearDeviceMetricsOverride");
  });

  await test("Shift+Left/Right moves a focused point's frequency by 1/24 octave, past its neighbour, with the focus following", async () => {
    await open("/?fresh");
    const state = `const pts = [...document.querySelectorAll("#layers .pts-table tbody tr")].map(t => Number(t.querySelector("input").value));
      const a = document.activeElement; return { pts, handle: a.dataset.handle, f: Number(a.dataset.f), g: Number(a.dataset.g), label: a.getAttribute("aria-label") };`;
    await run(`const wait = (ms) => new Promise(r => setTimeout(r, ms));
      document.querySelector("#layers li.layer .title").click(); await wait(100);
      const type = (label, v) => { const i = document.querySelector('#layers .pts-table input[aria-label="' + label + '"]'); i.value = v; i.dispatchEvent(new Event("input", { bubbles: true })); };
      type("Point 1 Hz", "1000"); type("Point 1 dB", "5"); type("Point 2 Hz", "1040"); await wait(100);
      document.querySelector('#plot .handle[data-handle="0"]').focus();`);
    await press("ArrowRight", SHIFT);
    let r = await run(state);
    assert.ok(Math.abs(r.f - 1000 * 2 ** (1 / 24)) < 0.01, `moved to ${r.f}`);
    assert.equal(r.handle, "0");
    await press("ArrowRight", SHIFT);
    r = await run(state);
    assert.deepEqual([r.handle, r.g, r.pts[0]], ["1", 5, 1040], "the same point is still focused after it passed its neighbour");
    assert.match(r.label, /Point 2, 1\.06 kHz/);
    await press("ArrowLeft", SHIFT); await press("ArrowLeft", SHIFT);
    r = await run(state);
    assert.deepEqual([r.handle, r.f], ["0", 1000]);
    // plain arrows still switch point and nudge the level
    await press("ArrowRight");
    assert.equal((await run(state)).handle, "1");
    await press("ArrowLeft"); await press("ArrowUp");
    assert.equal((await run(state)).g, 5.5);
    // a trim is as far as it goes, so the handle never disappears from under the keyboard
    await run(`const lo = document.getElementById("trim-low"); lo.value = "990"; lo.dispatchEvent(new Event("input", { bubbles: true })); await new Promise(r => setTimeout(r, 100)); document.querySelector('#plot .handle[data-handle="0"]').focus();`);
    await press("ArrowLeft", SHIFT); await press("ArrowLeft", SHIFT);
    assert.equal((await run(state)).f, 990);
  });

  await test("undo, redo, moving, deleting and notices are announced, and unchanged export checks are not read out again", async () => {
    await open("/?fresh");
    const r = await run(`const wait = (ms) => new Promise(r => setTimeout(r, ms)); const live = document.getElementById("announce"); await wait(300); // the notice from ?fresh is said first
      const said = async (fn) => { fn(); await wait(250); return live.textContent; };
      const ok = document.querySelector("#validation li"); const act = (i, a) => document.querySelectorAll("#layers li.layer")[i].querySelector('[data-action="' + a + '"]');
      const name = act(0, "toggle").textContent.slice(2);
      const out = { role: live.getAttribute("role"), name };
      out.moved = await said(() => act(0, "down").click());
      out.deleted = await said(() => act(1, "del").click());
      out.undo = await said(() => document.getElementById("btn-undo").click());
      const first = live.firstChild;
      out.undoAgain = await said(() => document.getElementById("btn-undo").click());
      out.fresh = live.firstChild !== first; // the same words again are a new node, so they are read again
      out.redo = await said(() => document.getElementById("btn-redo").click());
      out.sameNode = document.querySelector("#validation li") === ok;
      const dt = new DataTransfer(); dt.items.add(new File(["nonsense"], "bad.crv"));
      const inp = document.getElementById("file-import"); inp.files = dt.files;
      out.notice = await said(() => inp.dispatchEvent(new Event("change")));
      return out;`);
    assert.equal(r.role, "status");
    assert.equal(r.moved, `Moved ${r.name} down: layer 2 of 6.`);
    assert.equal(r.deleted, `Deleted ${r.name}.`);
    assert.deepEqual([r.undo, r.undoAgain, r.redo], ["Undone.", "Undone.", "Redone."]);
    assert.ok(r.fresh);
    assert.ok(r.sameNode, "the export checks weren't rebuilt");
    assert.match(r.notice, /Couldn't import bad\.crv/);
  });

  await test("the first Tab stop skips to the plot", async () => {
    await open("/?fresh");
    await press("Tab");
    const link = await run(`const a = document.activeElement; const r = a.getBoundingClientRect(); return { text: a.textContent, shown: r.width > 44 && r.top >= 0 };`);
    assert.deepEqual(link, { text: "Skip to the plot", shown: true });
    await press("Enter");
    assert.equal(await run("return document.activeElement.id"), "main");
    await press("Tab");
    assert.equal(await run("return document.activeElement.id"), "zoom-auto");
  });

  await test("on touch, a swipe over the plot scrolls the page and a drag on a point moves only the point", async () => {
    await size(1024, 700);
    await send("Emulation.setTouchEmulationEnabled", { enabled: true });
    try {
      await open("/?fresh");
      const at = await run(`window.scrollTo(0, 0); await new Promise(r => setTimeout(r, 100)); const b = document.getElementById("plot").getBoundingClientRect();
        const c = document.querySelector('#plot .handle[data-handle="1"]'); const h = c.getBoundingClientRect();
        return { bg: [b.left + b.width / 2, b.top + b.height * 0.8], handle: [h.left + h.width / 2 - 4, h.top + h.height / 2], g: Number(c.dataset.g) };`);
      const swipe = async ([x, y], dy) => {
        await send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x, y }] });
        for (let i = 1; i <= 8; i++) { await send("Input.dispatchTouchEvent", { type: "touchMove", touchPoints: [{ x, y: y + (dy * i) / 8 }] }); await settle(16); }
        await send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
        await settle(400);
        return run(`return { y: window.scrollY, g: Number(document.querySelector('#plot .handle[data-handle="1"]').dataset.g) };`);
      };
      const dragged = await swipe(at.handle, -80);
      assert.equal(dragged.y, 0, "the page stayed still");
      assert.ok(dragged.g > at.g + 3, `the point moved from ${at.g} to ${dragged.g} dB`);
      const scrolled = await swipe(at.bg, -160);
      assert.ok(scrolled.y > 60, `the page scrolled ${scrolled.y}px`);
      assert.equal(scrolled.g, dragged.g);
    } finally {
      await send("Emulation.setTouchEmulationEnabled", { enabled: false });
      await send("Emulation.clearDeviceMetricsOverride");
    }
  });

  await test("each layer ghost has a number on the plot that matches its row, inside the plot and clear of the others", async () => {
    await open("/?fresh");
    const r = await run(`for (const c of document.querySelectorAll("#layers [data-action=on]")) if (!c.checked) c.click();
      const ghosts = document.getElementById("btn-ghosts"); if (ghosts.getAttribute("aria-pressed") === "true") ghosts.click();
      const shown = () => [...document.querySelectorAll("#layers .ghost-no")].filter(e => e.getBoundingClientRect().width).map(e => e.textContent);
      const before = shown();
      ghosts.click(); await new Promise(r => setTimeout(r, 200));
      const rows = shown(); const marks = [...document.querySelectorAll("#plot .ghost-mark")];
      const labels = marks.map(m => m.textContent); const b = document.querySelector("#plot .frame").getBoundingClientRect(); const rs = marks.map(m => m.getBoundingClientRect());
      const inside = rs.every(r => r.left >= b.left - 1 && r.right <= b.right + 1 && r.top >= b.top - 1 && r.bottom <= b.bottom + 1);
      let overlaps = 0; rs.forEach((p, i) => rs.slice(i + 1).forEach(q => { if (p.left < q.right && q.left < p.right && p.top < q.bottom && q.top < p.bottom) overlaps++; }));
      ghosts.click();
      return { before, rows, labels, inside, overlaps };`);
    assert.deepEqual(r.before, []);
    assert.ok(r.rows.length >= 5, `${r.rows.length} ghosts`);
    assert.deepEqual(r.labels, r.rows);
    assert.deepEqual([r.inside, r.overlaps], [true, 0]);
  });

  await test("the top bar stays in view on a tablet or desktop, never hides the focused control, and scrolls away on a phone", async () => {
    for (const [w, h, stays] of [[1400, 900, true], [1024, 768, true], [768, 1024, true], [375, 800, false], [844, 390, false]]) {
      await size(w, h, !stays);
      await open("/?fresh");
      const r = await run(`const bar = document.querySelector(".topbar"); const frame = () => new Promise(r => setTimeout(r, 80));
        window.scrollTo(0, 600); await frame(); const top = bar.getBoundingClientRect().top;
        window.scrollTo(0, document.body.scrollHeight); await frame(); document.getElementById("p-name").focus(); await frame();
        return { top, height: bar.getBoundingClientRect().height, bar: bar.getBoundingClientRect().bottom, box: document.getElementById("p-name").getBoundingClientRect().top };`);
      if (stays) assert.equal(r.top, 0, `${w}x${h}`); else assert.ok(r.top < -100, `${w}x${h}: scrolled away`);
      assert.ok(r.box >= r.bar, `${w}x${h}: the focused box (${r.box}) is below the bar (${r.bar})`);
    }
    await send("Emulation.clearDeviceMetricsOverride");
  });

  await test("dialogs fit a short screen and scroll inside", async () => {
    await size(844, 390, true);
    await open("/?fresh");
    const r = await run(`const out = []; for (const id of ["about", "presets"]) { document.getElementById("btn-" + id).click(); await new Promise(r => setTimeout(r, 300));
      const d = document.getElementById("dlg-" + id); const b = d.getBoundingClientRect(); out.push([b.top >= 8 && b.bottom <= innerHeight - 8, d.scrollHeight > d.clientHeight, getComputedStyle(d).overflowY]); d.close(); } return out;`);
    assert.deepEqual(r, [[true, true, "auto"], [true, true, "auto"]]);
    await send("Emulation.clearDeviceMetricsOverride");
  });

  await test("nothing was logged as an error along the way", async () => {
    assert.deepEqual(problems, []);
  });
} finally {
  ws.close();
  browser.kill();
  server.close();
  await rm(profile, { recursive: true, force: true }).catch(() => {});
}

const failed = results.filter(([ok]) => !ok).length;
console.log(`\n${results.length - failed} of ${results.length} browser tests passed`);
process.exit(failed ? 1 : 0);
