// Reading files with unusual line endings and decimal commas, and keeping the lines we read as written.
import test from "node:test";
import assert from "node:assert/strict";
import { docFromImport, loadDoc } from "../js/doc.js";
import { readCrv, writeTf } from "../js/formats/smaart.js";
import { parseTrace, traceWithTarget } from "../js/trace.js";
import { buildCrv } from "../js/build.js";

const HEAD = ["Line:\t2", "Color:\tffff0000", "Show:\t1", "Type:\tTF", "Tolerance:\t3.0000", "UseTolerance:\t0", ""];
const DATA = ["20.000000\t1.000000", "1000.000000\t0.000000", "20000.000000\t-2.000000"];
const crv = (eol, rows = DATA) => [...HEAD, ...rows].join(eol) + eol;

// ---- line endings (.crv)
test(".crv with lone CR line endings (old Mac) imports, and is written back with CRLF", () => {
  const { doc, warnings } = docFromImport(crv("\r"), "Mac.crv");
  assert.deepEqual(doc.layers[0].points, [[20, 1], [1000, 0], [20000, -2]]);
  assert.deepEqual(warnings, []);
  assert.equal(doc.props.lineEnding, "\r\n");
  assert.equal(doc.props.trailingNewline, true);
  assert.equal(buildCrv(doc).text, crv("\r\n"));
  // and it survives the autosave check unchanged
  assert.equal(loadDoc(JSON.parse(JSON.stringify(doc))).props.lineEnding, "\r\n");
});

test(".crv with mixed CRLF and LF line endings imports every row", () => {
  const text = [...HEAD, ...DATA].map((l, i) => l + (i % 2 ? "\n" : "\r\n")).join("");
  const { doc, warnings } = docFromImport(text, "Mixed.crv");
  assert.deepEqual(doc.layers[0].points, [[20, 1], [1000, 0], [20000, -2]]);
  assert.deepEqual(warnings, []);
});

test("CRLF and LF .crv files still round trip byte for byte", () => {
  for (const eol of ["\r\n", "\n"]) {
    const text = crv(eol);
    assert.equal(buildCrv(docFromImport(text, "x.crv").doc).text, text);
  }
});

// ---- decimal commas
test(".crv rows written with decimal commas are skipped and counted, never misread", () => {
  const rows = ["20.000000\t1.000000", "20,5\t-3,25", "1000.000000\t0.000000", "4000\t-1,5", "20000.000000\t-2.000000"];
  const r = readCrv(crv("\r\n", rows));
  assert.deepEqual(r.points, [[20, 1], [1000, 0], [20000, -2]], "20,5 is not read as 20 Hz and 5 dB");
  assert.equal(r.warnings.length, 1);
  assert.match(r.warnings[0], /Skipped 2 data rows/);
  assert.match(r.warnings[0], /decimal commas/);
  // a comma between two numbers is still a column separator (SPEC 5.3)
  assert.deepEqual(readCrv(crv("\r\n", ["63,7", "315, 0", "20000,0"])).points, [[63, 7], [315, 0], [20000, 0]]);
  // a file written entirely with decimal commas is refused with the reason, not "doesn't look like a .crv"
  assert.throws(() => docFromImport(crv("\r\n", ["20,5\t1,5", "1000,0\t0,0", "20000,0\t-2,25"]), "eu.crv"), /decimal commas.*full stops/);
});

test("a trace written with decimal commas is refused with a clear message, never misread", () => {
  const eu = "Freq;SPL\n20,5;-3,2\n100,0;-1,5\n1000,0;0,0\n";
  assert.throws(() => parseTrace(eu), (e) => /decimal commas/.test(e.message) && /full stops/.test(e.message));
  assert.throws(() => parseTrace("20,5\t-3,25\n1000,25\t0,5\n"), /decimal commas/);
  // a few such rows among good ones are left out (with a warning), not read as other numbers
  const r = parseTrace("20 70\n50,5;71,5\n100 72\n1000 75\n");
  assert.deepEqual(r.points, [[20, 70], [100, 72], [1000, 75]]);
  assert.ok(r.warnings.some((w) => /decimal commas/.test(w)));
  // comma-separated columns still work
  assert.deepEqual(parseTrace("20,70\n100, 72\n1000,75,3\n").points, [[20, 70], [100, 72], [1000, 75]]);
});

// ---- line endings (trace)
const TF_HEAD = ["\tMy Mic\t\t", "Frequency (Hz)\tMagnitude (dB)\tPhase (degrees)\tCoherence"];
const TF_ROWS = ["20.000000\t-10.50\t12.30\t0.90", "100.000000\t-3.25\t-45.00\t0.80", "1000.000000\t0.00\t90.50\t0.95", "4000.000000\t2.75\t-170.00\t0.50"];
const tfText = (eol, rows = TF_ROWS) => [...TF_HEAD, ...rows].join(eol) + eol;
const asTrace = (text) => { const r = parseTrace(text); return { points: r.points, tf: r.tf, offset: 0, smooth: 0, normalise: false }; };

// ---- rows that aren't plain data are written back unchanged, in place (SPEC 10)
const ODD_ROWS = [
  "1.464844\t*\t*\t*", // the first bins: not measured yet
  "2.929688\t*\t*\t*",
  "0.000000\t-9.00\t0.00\t0.10", // 0 Hz
  "20.000000\t-10.50\t12.30\t0.90",
  "100.000000\t-3.25\t-45.00\t0.80",
  "100.000000\t-3.30\t-44.00\t0.70", // a repeated frequency
  "500.000000\t*\t*\t*", // an unmeasured bin in the middle
  "1000.000000\t0.00\t90.50\t0.95",
  "4000.000000\t2.75\t-170.00\t0.50",
];

test("a trace whose first bins are '*' rows still has the download layout", () => {
  const r = parseTrace(tfText("\r\n", ODD_ROWS));
  assert.ok(r.tf, "the download button is offered");
  assert.deepEqual(r.points, [[20, -10.5], [100, -3.25], [1000, 0], [4000, 2.75]]);
});

test("'*' rows and a 0 Hz row are passed through unchanged in their places, a repeated frequency gets the target too (CRLF, LF and CR)", () => {
  for (const eol of ["\r\n", "\n", "\r"]) {
    const text = tfText(eol, ODD_ROWS);
    const t = asTrace(text);
    assert.equal(traceWithTarget(t, [0, 0, 0, 0]), text, `0 dB target gives the same bytes (${JSON.stringify(eol)})`);
    const out = traceWithTarget(t, [1, 2, 3, 4], true).split(eol);
    const want = [...TF_HEAD, ...ODD_ROWS].slice();
    want[2 + 3] = "20.000000\t-11.50\t12.30\t0.90";
    want[2 + 4] = "100.000000\t-5.25\t-45.00\t0.80";
    want[2 + 5] = "100.000000\t-5.30\t-44.00\t0.70"; // the repeated 100 Hz row: the same 2 dB comes off it
    want[2 + 7] = "1000.000000\t-3.00\t90.50\t0.95";
    want[2 + 8] = "4000.000000\t-1.25\t-170.00\t0.50";
    assert.deepEqual(out, [...want, ""], "the data rows (repeats included) get trace minus target; the others are untouched");
    // the same after the autosave
    const back = loadDoc(JSON.parse(JSON.stringify({ version: 1, layers: [], template: { ...t, name: "m", show: true } }))).template;
    assert.equal(traceWithTarget(back, [0, 0, 0, 0]), text);
  }
});

test("pass-through rows from a saved document are checked like the rest of the layout", () => {
  const t = asTrace(tfText("\r\n", ODD_ROWS));
  const load = (edit) => {
    const tpl = JSON.parse(JSON.stringify({ ...t, name: "m", show: true }));
    edit(tpl.tf);
    return loadDoc({ version: 1, layers: [], template: tpl }).template;
  };
  assert.ok(load(() => {}).tf, "untouched, the layout stays");
  for (const edit of [
    (tf) => { tf.extra[0][1] = "a\nb"; },
    (tf) => { tf.extra[0][0] = 99; },
    (tf) => { tf.extra[1][0] = tf.extra[0][0]; },
    (tf) => { tf.extra[0] = "x"; },
    (tf) => { tf.extra[0][1] = "x".repeat(500); },
    (tf) => { tf.extra = new Array(2000).fill(0).map((_, i) => [i, "*"]); },
  ]) {
    const tpl = load(edit);
    assert.equal(tpl.points.length, 4, "the trace itself still loads");
    assert.equal(tpl.tf, undefined, "the layout is dropped");
  }
});

// ---- an unchanged header line is written back as read (SPEC 5.3), whatever the case of "TF"
test("'Type: tf' in lower case is written back as read, and a Type that isn't TF is still rewritten", () => {
  for (const typeLine of ["Type: tf", "Type:\ttf", "TYPE:\tTf"]) {
    const text = crv("\r\n").replace("Type:\tTF", typeLine);
    const { doc } = docFromImport(text, "x.crv");
    assert.equal(buildCrv(doc).text, text, `${JSON.stringify(typeLine)} round trips byte for byte`);
    // and after the autosave check, which works "parsed" out again from the line
    assert.equal(buildCrv(loadDoc(JSON.parse(JSON.stringify(doc)))).text, text);
  }
  // a file whose Type is something else is read as a spectrum; converted, its output is TF, so the line is rewritten
  const r = readCrv(crv("\r\n").replace("Type:\tTF", "Type:\tSpectrum"));
  assert.equal(r.kind, "spectrum");
  assert.ok(!r.props.rawHeader.some((h) => h.key === "type" && h.parsed === "TF"));
});

test("a transfer function text trace with lone CR endings downloads with CR endings", () => {
  const text = tfText("\r");
  const t = asTrace(text);
  assert.ok(t.tf, "the layout is recognised");
  assert.equal(traceWithTarget(t, t.points.map(() => 0)), text);
  // and the layout survives a reload
  const back = loadDoc({ version: 1, layers: [], template: { ...t, name: "m", show: true } });
  assert.equal(traceWithTarget(back.template, t.points.map(() => 0)), text);
});

test("a space before a comma separator is not mistaken for a decimal comma", () => {
  const { doc, warnings } = docFromImport(crv("\r\n", ["100 ,0", "1000 ,-3", "10000 ,2"]), "Spaced.crv");
  assert.deepEqual(doc.layers[0].points, [[100, 0], [1000, -3], [10000, 2]]);
  assert.deepEqual(warnings, []);
});
