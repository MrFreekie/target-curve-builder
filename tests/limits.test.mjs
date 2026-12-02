// The editor and loadDoc share one set of limits (layerValueProblem, settingProblem), and autosave never overwrites a
// good save with a document that can't be opened again. Regression tests for the "autosave lost my curve" bug.
import { test, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { newDoc, newLayer, loadDoc, layerValueProblem, settingProblem, LAYER_PARAMS, LAYER_KINDS } from "../js/doc.js";
import * as P from "../js/presets.js";

const loads = (doc) => { try { loadDoc(JSON.parse(JSON.stringify(doc))); return true; } catch { return false; } };
const withLayer = (l) => { const d = newDoc(); d.layers.push(l); return d; };

test("the editor refuses a Bell Q of 100 and an LF tilt pivot of 0, with a readable reason", () => {
  const bell = newLayer("bell");
  assert.match(layerValueProblem(bell, "q", 100), /Q must be between 0\.1 and 50/);
  assert.equal(layerValueProblem(bell, "q", 10), null);
  const tilt = newLayer("lfTilt");
  assert.match(layerValueProblem(tilt, "pivot", 0), /[Pp]ivot must be greater than 0 Hz/);
  assert.equal(layerValueProblem(tilt, "floor", null), null, "an empty floor is fine");
  const mesa = newLayer("mesa");
  assert.match(layerValueProblem(mesa, "fLow", 500), /lower frequency must be below the upper/);
  assert.match(layerValueProblem(newLayer("rHpf"), "q", 30), /between 0\.1 and 20/);
});

test("every layer number: the editor accepts a value exactly when loadDoc would load it back", () => {
  const tries = [-1e6, -61, -60, -1, 0, 0.05, 0.1, 0.5, 0.99, 1, 10, 16, 17, 20, 21, 50, 51, 60, 61, 100, 1e6];
  assert.ok(Object.keys(LAYER_PARAMS).length >= 14);
  for (const kind of Object.keys(LAYER_KINDS)) {
    if (kind === "points" || kind === "weighting") continue;
    assert.ok(LAYER_PARAMS[kind], `${kind} has limits`);
    for (const key of Object.keys(LAYER_PARAMS[kind])) {
      for (const v of tries) {
        const l = newLayer(kind);
        const ok = layerValueProblem(l, key, v) === null;
        assert.equal(ok, loads(withLayer({ ...l, [key]: v })), `${kind}.${key} = ${v}`);
      }
    }
  }
});

test("document settings: the editor accepts a value exactly when loadDoc keeps it", () => {
  const cases = [
    ["tolerance", (d, v) => { d.props.tolerance = v; }, (d) => d.props.tolerance],
    ["offset", (d, v) => { d.props.offset = v; }, (d) => d.props.offset],
    ["normaliseAt", (d, v) => { d.normalise.at = v; }, (d) => d.normalise.at],
    ["epsilon", (d, v) => { d.grid.epsilon = v; }, (d) => d.grid.epsilon],
    ["trimLow", (d, v) => { d.grid.trimLow = v; }, (d) => d.grid.trimLow],
    ["trimHigh", (d, v) => { d.grid.trimHigh = v; }, (d) => d.grid.trimHigh],
  ];
  for (const [key, put, get] of cases) {
    for (const v of [-2000, -1000, -1, 0, 0.0005, 0.001, 0.5, 1, 12, 13, 1000, 1001, 100000, 100001]) {
      const d = newDoc();
      put(d, v);
      const kept = get(loadDoc(JSON.parse(JSON.stringify(d)))) === v;
      assert.equal(settingProblem(key, v, d.grid) === null, kept, `${key} = ${v}`);
    }
  }
  // a low trim at or above the high trim is dropped on reload, so the editor refuses it
  const d = newDoc();
  d.grid.trimHigh = 1000;
  assert.match(settingProblem("trimLow", 1000, d.grid), /below the high trim/);
  assert.equal(settingProblem("trimLow", 999, d.grid), null);
  assert.match(settingProblem("trimHigh", 50, { trimLow: 50 }), /above the low trim/);
});

// ---- autosave keeps the last good copy
function memoryStorage() {
  const m = new Map();
  return { getItem: (k) => (m.has(k) ? m.get(k) : null), setItem: (k, v) => void m.set(k, String(v)), removeItem: (k) => void m.delete(k) };
}
const had = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
beforeEach(() => Object.defineProperty(globalThis, "localStorage", { value: memoryStorage(), configurable: true, writable: true }));
afterEach(() => { delete globalThis.localStorage; if (had) Object.defineProperty(globalThis, "localStorage", had); });

test("autosave refuses a document that wouldn't load back, and the previous good autosave survives", () => {
  const good = newDoc();
  good.props.name = "Good one";
  assert.equal(P.autosave(JSON.stringify(good)), true);
  const bad = newDoc();
  bad.props.name = "Bad one";
  const bell = newLayer("bell");
  bell.q = 100; // what the editor used to accept
  bad.layers.push(bell);
  assert.equal(P.autosave(JSON.stringify(bad)), false);
  assert.equal(P.storageFailure(), "invalid");
  assert.match(P.storageProblemText(), /Q must be between/);
  const back = P.loadAutosave();
  assert.ok(back, "the good autosave still loads");
  assert.equal(back.props.name, "Good one");
  assert.equal(P.lastAutosaveProblem(), null);
  // a good save afterwards clears the failure
  assert.equal(P.autosave(JSON.stringify(good)), true);
  assert.equal(P.storageFailure(), null);
});
