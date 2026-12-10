// Regression tests for six reported problems: the Keep-original grid dropping edits, imported values bypassing the
// saved-document checks (and numbers too large to print), the autosave backup, unsorted points, the trace download, and
// (in e2e/smoke.mjs) drag performance. Expectations come from docs/SPEC.md §3.3, §4, §5, §8 and §10.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { evaluate, exportRange, round6 } from "../js/curve.js";
import { interpPoints } from "../js/layers.js";
import { buildCrv, outsideOriginal } from "../js/build.js";
import { docFromImport, loadDoc, newDoc, newLayer, layerValueProblem, pointProblem, LEVEL_LIMIT, addImportedLayer } from "../js/doc.js";
import { parseTrace, traceWithTarget, traceDownloadMessage, traceSteps } from "../js/trace.js";
import * as presets from "../js/presets.js";

const samplesDir = new URL("../reference/samples/", import.meta.url);
const sample = (n) => readFileSync(new URL(n, samplesDir), "utf8");
const CRLF = "\r\n";
const HEAD = ["Line:\t3", "Color:\tffff0000", "Show:\t1", "Type:\tTF", "Tolerance:\t3.0000", "UseTolerance:\t0"];
const crv = (rows, head = HEAD) => [...head, "", ...rows].join(CRLF) + CRLF;
const rowAt = (text, hz) => text.split(CRLF).find((l) => l.startsWith(`${hz.toFixed(6)}\t`));

// ---------------------------------------------------------------- 1. Keep-original grid keeps edits

test("Keep original: an unedited import of every sample still exports byte for byte, with no warning", () => {
  for (const name of readdirSync(samplesDir).filter((n) => n.endsWith(".crv"))) {
    const text = sample(name);
    const { doc } = docFromImport(text, name);
    const r = buildCrv(doc);
    assert.equal(r.text, text, name);
    assert.deepEqual(r.issues, [], name);
  }
});

test("Keep original: a point added off the imported grid (2 kHz +3 dB) is exported, and the handle agrees with it", () => {
  const { doc } = docFromImport(sample("user_LA_7dB_at_315k.crv"), "LA.crv");
  const before = buildCrv(doc).text;
  doc.layers[0].points.push([2000, 3]);
  doc.layers[0].points.sort((a, b) => a[0] - b[0]);
  const r = buildCrv(doc);
  assert.ok(r.ok);
  assert.notEqual(r.text, before, "the edit changes the export");
  assert.equal(rowAt(r.text, 2000), "2000.000000\t3.000000");
  // the 20 kHz row now follows the new segment from 2 kHz
  assert.deepEqual(r.points.map((p) => p[0]), [63, 315, 2000, 20000]);
  // the drag handle is evaluated at the point's own frequency: the same value as the exported row
  const [[, handle]] = evaluate(doc, [2000]);
  assert.equal(handle, r.points.find((p) => p[0] === 2000)[1]);
  const [lo, hi] = exportRange(doc);
  assert.ok(lo <= 2000 && 2000 <= hi, "the handle is shown");
});

test("Keep original: moving a point's frequency exports the new frequency too (the imported row stays, interpolated)", () => {
  const { doc } = docFromImport(sample("user_LA_7dB_at_315k.crv"), "LA.crv");
  doc.layers[0].points[1][0] = 400; // 315 Hz moved to 400 Hz
  const r = buildCrv(doc);
  assert.equal(rowAt(r.text, 400), "400.000000\t0.000000");
  assert.ok(rowAt(r.text, 315), "the imported 315 Hz row is still there");
  assert.notEqual(rowAt(r.text, 315), "315.000000\t0.000000", "and now shows the new slope");
});

test("Keep original: points outside the imported range, off layers and hidden groups add no rows; outside ones are named", () => {
  const { doc } = docFromImport(sample("user_LA_7dB_at_315k.crv"), "LA.crv");
  const base = buildCrv(doc).points.map((p) => p[0]);
  const off = newLayer("points");
  off.on = false;
  off.points = [[1500, 2]];
  const hidden = newLayer("points");
  hidden.group = 2;
  hidden.points = [[1600, 2]];
  doc.groups[1].on = false;
  doc.layers.push(off, hidden);
  assert.deepEqual(buildCrv(doc).points.map((p) => p[0]), base);
  doc.layers[0].points.push([25000, 0], [30, 1]);
  const r = buildCrv(doc);
  assert.ok(r.ok, "a warning doesn't block export");
  assert.deepEqual(r.points.map((p) => p[0]), base);
  const warn = r.issues.find((i) => i.level === "warn");
  assert.match(warn.message, /30 Hz, 25000 Hz are outside the imported range \(63 to 20000 Hz\)/);
  assert.deepEqual(outsideOriginal({ ...doc, grid: { ...doc.grid, mode: "resample" } }), [], "only for Keep original");
  // the handles outside the export range are hidden: the range is the imported data, not 20 Hz to 20 kHz
  assert.deepEqual(exportRange(doc), [63, 20000]);
});

test("Keep original: a trim still limits the added points, and Breakpoints only is unchanged by the edit rule", () => {
  const { doc } = docFromImport(sample("user_LA_7dB_at_315k.crv"), "LA.crv");
  doc.layers[0].points.push([2000, 3], [8000, 3]);
  doc.layers[0].points.sort((a, b) => a[0] - b[0]);
  doc.grid.trimHigh = 4000;
  assert.deepEqual(buildCrv(doc).points.map((p) => p[0]), [63, 315, 2000]);
  assert.deepEqual(exportRange(doc), [63, 4000]);
  delete doc.grid.trimHigh;
  doc.grid.simplify = true;
  doc.grid.epsilon = 0.02;
  const pts = buildCrv(doc).points.map((p) => p[0]);
  assert.ok(pts.includes(2000) && pts.includes(8000), "the point frequencies are corners there too");
});

// ---------------------------------------------------------------- 2. imported values go through the loadDoc checks

test("import: header values loadDoc wouldn't keep are replaced, counted in a warning, and the same after a reload", () => {
  const head = ["Line:\t7", "Color:\tzz", "Show:\t2", "Type:\tTF", "Tolerance:\t5000", "UseTolerance:\t0", "Offset:\t-2000"];
  const { doc, warnings } = docFromImport(crv(["63\t7", "315\t0", "20000\t0"], head), "Odd.crv");
  assert.deepEqual([doc.props.line, doc.props.color, doc.props.show, doc.props.tolerance, doc.props.offset], [2, "ffff0000", 1, 3, null]);
  const w = warnings.find((x) => /header value/.test(x));
  assert.match(w, /^5 header values couldn't be used/);
  assert.match(w, /Line 7 \(allowed: a whole number from 1 to 5; now 2\)/);
  assert.match(w, /Offset -2000 \(allowed: -1000 to 1000 dB; now none\)/);
  const reloaded = loadDoc(JSON.parse(JSON.stringify(doc)));
  assert.deepEqual(reloaded.props, doc.props, "the autosave gives the same values");
  assert.equal(buildCrv(reloaded).text, buildCrv(doc).text);
  assert.match(buildCrv(doc).text, /^Line:\t2\r\n/);
  // a file with good values gets no such warning
  assert.deepEqual(docFromImport(sample("user_LA_7dB_at_315k.crv"), "x.crv").warnings, []);
});

test("gain and shelf levels have a limit (±200 dB) that loadDoc and the editor share", () => {
  assert.equal(LEVEL_LIMIT, 200);
  for (const kind of ["gain", "subBoost", "hiShelf"]) {
    const l = newLayer(kind);
    assert.equal(layerValueProblem(l, "db", 200), null, kind);
    assert.equal(layerValueProblem(l, "db", -200), null, kind);
    assert.match(layerValueProblem(l, "db", 1e21), /between -200 and 200 dB/, kind);
    const d = newDoc();
    d.layers.push({ ...l, db: 1e21 });
    assert.throws(() => loadDoc(JSON.parse(JSON.stringify(d))), /between -200 and 200 dB/, kind);
  }
});

test("point levels: a row beyond ±200 dB is skipped on import with a warning, and loadDoc and the table refuse it", () => {
  const { doc, warnings } = docFromImport(crv(["20\t1e22", "63\t7", "315\t0", "20000\t0"]), "Loud.crv");
  assert.deepEqual(doc.layers[0].points, [[63, 7], [315, 0], [20000, 0]]);
  assert.ok(warnings.includes("Skipped 1 row with a level beyond ±200 dB."));
  assert.doesNotMatch(buildCrv(doc).text, /e\+/);
  const d = newDoc();
  d.layers[0].points = [[20, 1e22], [20000, 0]];
  assert.throws(() => loadDoc(d), /point level must be between -200 and 200 dB/);
  assert.match(pointProblem(1, 201), /between -200 and 200 dB/);
  assert.equal(pointProblem(1, -200), null);
  assert.match(pointProblem(0, 0), /greater than 0 Hz/);
  // a spectrum file added as a layer that would go past the limit once shifted to 0 dB at 1 kHz is refused
  const spectrum = ["Line:\t2", "Color:\tffff0000", "Show:\t1", "Band:\t3", "", "20\t-150", "1000\t150", "20000\t0", ""].join(CRLF);
  assert.throws(() => addImportedLayer(newDoc(), spectrum, "S.crv"), /beyond ±200 dB/);
});

test("validation refuses any value of 1e15 or more, with a clear message", () => {
  const d = newDoc();
  d.layers.push({ ...newLayer("gain"), db: 1e21 }); // as if loadDoc had been bypassed
  const r = buildCrv(d);
  assert.equal(r.ok, false);
  assert.equal(r.text, null);
  assert.ok(r.issues.some((i) => /too large to write as a plain number/.test(i.message)));
  const t = newDoc();
  t.props.tolerance = 1e21;
  assert.ok(buildCrv(t).issues.some((i) => i.message === "Tolerance is too large to write."));
  t.props.tolerance = 3;
  t.props.offset = -1e21;
  assert.ok(buildCrv(t).issues.some((i) => i.message === "Offset is too large to write."));
});

test("no writer (Smaart TF, ASCII, plain text, GLOBCON CSV) emits exponent notation for finite user input", () => {
  const docs = [];
  const add = (edit) => { const d = newDoc(); edit(d); docs.push(d); };
  for (const v of [1e21, -1e21, 1e16, 1e15, -9.99e14, 1e7, -1e7, 9.99e6, 1e6, 1e-30, -1e-9]) {
    add((d) => d.layers.push({ ...newLayer("gain"), db: v }));
    add((d) => { d.layers[0].points = [[20, v], [20000, 0]]; });
    add((d) => d.layers.push({ ...newLayer("fullTilt"), dbPerOct: v }));
    add((d) => d.layers.push({ ...newLayer("subBoost"), db: v }));
    add((d) => { d.props.tolerance = v; });
    add((d) => { d.props.offset = v; });
    add((d) => { d.grid.mode = "original"; d.original = [[20, 0], [Math.abs(v) + 30000, 0]]; d.layers[0].points = d.original.map((p) => [...p]); });
  }
  let written = 0;
  for (const d of docs) {
    for (const format of ["smaart-tf", "smaart-ascii", "plain-text", "globcon-csv"]) {
      let r;
      try { r = buildCrv(d, format); } catch (e) { assert.fail(`${format} threw ${e.message}`); }
      if (r.text === null) continue; // refused, with a message
      written++;
      // GLOBCON writes levels below 0.001 as Java does ("-5.6E-4", SPEC §6): only a positive exponent is wrong there
      const exponent = format === "globcon-csv" ? /\dE\+?\d/ : /\d[eE][-+]?\d/;
      assert.doesNotMatch(r.text, exponent, `${format}: ${JSON.stringify(d.layers.at(-1))} ${d.props.tolerance} ${d.props.offset}`);
    }
  }
  assert.ok(written > 50, "plenty of the documents were written, not all refused");
});

// ---------------------------------------------------------------- 3. the autosave is backed up before it is forgotten

test("backupAutosave copies the raw autosave text (overwriting the last copy) and copes with blocked storage", () => {
  const store = new Map();
  globalThis.localStorage = { getItem: (k) => store.get(k) ?? null, setItem: (k, v) => { store.set(k, String(v)); }, removeItem: (k) => { store.delete(k); } };
  try {
    assert.equal(presets.backupAutosave(), false, "nothing to keep");
    store.set("tcb-autosave", "{not json");
    assert.equal(presets.backupAutosave(), true);
    presets.clearAutosave();
    assert.equal(store.get("tcb-autosave"), undefined);
    assert.equal(store.get(presets.AUTOSAVE_BACKUP_KEY), "{not json");
    store.set("tcb-autosave", "second");
    presets.backupAutosave();
    assert.equal(store.get("tcb-autosave-bad"), "second", "the newest copy replaces the old one");
    assert.match(presets.BACKUP_NOTE, /tcb-autosave-bad/);
    globalThis.localStorage = { getItem() { throw new Error("blocked"); }, setItem() { throw new Error("blocked"); }, removeItem() { throw new Error("blocked"); } };
    assert.equal(presets.backupAutosave(), false);
    store.set("tcb-autosave", "x");
    globalThis.localStorage = { getItem: (k) => store.get(k) ?? null, setItem() { throw new Error("full"); }, removeItem() {} };
    assert.equal(presets.backupAutosave(), false);
  } finally {
    delete globalThis.localStorage;
  }
});

// ---------------------------------------------------------------- 4. points are sorted once, on load

test("a reversed 5000-point layer is sorted once on load: the same curve, and evaluating is fast", () => {
  // the slow case: a reversed layer on a 5000-frequency Keep-original grid (each frequency used to sort the list)
  const asc = Array.from({ length: 5000 }, (_, i) => [20 * 2 ** (i / 500), Math.sin(i / 50) * 6]);
  const d = newDoc();
  d.layers[0].points = asc.slice().reverse();
  d.grid.mode = "original";
  d.original = asc.map((p) => [p[0], 0]);
  const reversed = d.layers[0].points.map((p) => [...p]);
  const loaded = loadDoc(JSON.parse(JSON.stringify(d)));
  const pts = loaded.layers[0].points;
  assert.ok(pts.every((p, i) => i === 0 || p[0] >= pts[i - 1][0]), "ascending");
  // exactly what the old code gave: interpPoints on the unsorted list (which sorts it), at many frequencies
  const freqs = [...asc.filter((_, i) => i % 25 === 0).map((p) => p[0]), 17, 63, 1000, 25000];
  assert.deepEqual(evaluate(loaded, freqs), freqs.map((f) => [f, round6(interpPoints(f, reversed))]));
  assert.deepEqual(evaluate(d, freqs), evaluate(loaded, freqs), "evaluating the unsorted layer gives the same too");
  // Timing, against the same layer given in order (so a slow machine slows both): the reversed layer used to take about
  // five times as long, because every frequency sorted the 5000 points again.
  const inOrder = { ...d, layers: [{ ...d.layers[0], points: asc.map((p) => [...p]) }, ...d.layers.slice(1)] };
  const best = (doc) => {
    let ms = Infinity;
    for (let k = 0; k < 3; k++) {
      const t0 = performance.now();
      evaluate(doc);
      ms = Math.min(ms, performance.now() - t0);
    }
    return ms;
  };
  const base = best(inOrder);
  for (const [doc, what] of [[loaded, "loaded"], [d, "unsorted"]]) {
    const ms = best(doc);
    assert.ok(ms < 2 * base + 50, `${what}: evaluate took ${ms.toFixed(1)} ms against ${base.toFixed(1)} ms for the layer in order`);
  }
});

test("sorting on load is stable and leaves other lists alone", () => {
  const d = newDoc();
  d.layers[0].points = [[100, 1], [50, 0], [100, 2]];
  assert.deepEqual(loadDoc(d).layers[0].points, [[50, 0], [100, 1], [100, 2]]);
  // a trace keeps its own order handling (its saved layout lines up with its saved rows)
  const t = parseTrace("100 1\n50 2\n");
  assert.deepEqual(loadDoc({ version: 1, layers: [], template: { ...t, name: "t", show: true, offset: 0, smooth: 0, normalise: false } }).template.points, [[50, 2], [100, 1]]);
});

// ---------------------------------------------------------------- 5. the trace download is honest

const TF_HEAD = ["\tMic\t\t", "Frequency (Hz)\tMagnitude (dB)\tPhase (degrees)\tCoherence"];
const tfTrace = (rows) => {
  const r = parseTrace([...TF_HEAD, ...rows].join(CRLF) + CRLF);
  return { points: r.points, tf: r.tf, offset: 0, smooth: 0, normalise: false };
};

test("trace download: a repeated-frequency row gets the same change as the first row there, so they stay 9 dB apart", () => {
  const t = tfTrace(["100.0\t-1.0\t0.00\t0.90", "200.0\t-4.0\t10.00\t0.90", "200.0\t5.0\t11.00\t0.80", "1000.0\t0.0\t20.00\t0.90"]);
  assert.equal(traceWithTarget(t, [0, 0, 0]).split(CRLF)[4], "200.0\t5.0\t11.00\t0.80", "0 dB target: the row as read");
  t.offset = 2;
  const out = traceWithTarget(t, [1, 3, 1], true).split(CRLF);
  assert.equal(out[3], "200.0\t-5.0\t10.00\t0.90"); // -4 + 2 offset - 3 target
  assert.equal(out[4], "200.0\t4.0\t11.00\t0.80"); // 5 + 2 - 3: still 9 dB above, phase and coherence as read
});

test("trace download message: names exactly the steps in force, and says the other columns are copied unchanged", () => {
  const rows = [];
  for (let i = 0; i <= 30; i++) rows.push(`${(20 * 2 ** (i / 3)).toFixed(6)}\t${(-5 + Math.sin(i)).toFixed(2)}\t0.00\t${i % 5 ? "0.90" : "0.20"}`);
  const t = tfTrace(rows);
  const target = t.points.map(() => 0);
  assert.match(traceDownloadMessage(t, target, true), /Magnitude: as measured, minus the target\. The frequency, phase and coherence columns are copied unchanged\.$/);
  assert.doesNotMatch(traceDownloadMessage(t, target, true), /smoothing|offset|0 dB at/);
  Object.assign(t, { cohOn: true, cohMin: 0.5 });
  assert.deepEqual(traceSteps(t), ["7 of 31 bins below coherence 0.5 filled in from their neighbours"]);
  Object.assign(t, { smooth: 3, smoothLf: 1, peak: 3, normalise: true, offset: -2 });
  const msg = traceDownloadMessage(t, target, false);
  assert.match(msg, /^Downloaded the trace plus the target \(the target runs from 0\.0 dB to 0\.0 dB across the trace\)\./);
  assert.match(msg, /Magnitude: 7 of 31 bins below coherence 0\.5 left out of the smoothing, smoothing from 1\/1 octave at 20 Hz to 1\/3 octave at 20 kHz, peak bias: strong, shifted to 0 dB at 1 kHz, offset -2 dB, then plus the target\./);
  t.normAvg = true;
  assert.ok(traceSteps(t).includes("shifted so its 1 kHz to 4 kHz average is 0 dB"));
  // normalise on a trace that doesn't reach 1 kHz does nothing, so it isn't mentioned; peak bias without smoothing neither
  const low = tfTrace(["20.0\t1.0\t0\t1", "500.0\t2.0\t0\t1"]);
  Object.assign(low, { normalise: true, peak: 3 });
  assert.deepEqual(traceSteps(low), []);
  const rep = tfTrace(["100.0\t-1.0\t0\t1", "100.0\t-2.0\t0\t1", "1000.0\t0.0\t0\t1"]);
  assert.match(traceDownloadMessage(rep, [0, 0], true), /1 row repeating a frequency got the same change/);
});
