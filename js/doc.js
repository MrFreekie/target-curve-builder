// Document model: defaults, layer factories, validation of loaded documents, and import.
// Pure module: no DOM access, importable from Node.
import { FILTERS, LAYER_LIMITS, interpPoints } from "./layers.js";
import { WEIGHTINGS, SHAPES } from "./eq.js";
import { detectFormat } from "./formats/index.js";
import { sanitiseFileName, KNOWN, parseValue, readCrv, DECIMAL_COMMA_MESSAGE } from "./formats/smaart.js";
import { MAX_TRACE_POINTS, TRACE_SMOOTHINGS, TRACE_OFFSET_LIMIT, PEAK_BIAS, cleanTf } from "./trace.js";

export const LAYER_KINDS = {
  points: "Points",
  lfTilt: "LF tilt",
  hfTilt: "HF tilt",
  fullTilt: "Full-spectrum tilt",
  subBoost: "Low shelf (sub boost)",
  hiShelf: "High shelf",
  bell: "Bell (peak or notch)",
  hill: "Hill (haystack bump)",
  rHpf: "Resonant HPF (2nd order)",
  rLpf: "Resonant LPF (2nd order)",
  weighting: "Weighting (A, C, RIAA, FM)",
  shape: "Shape (pyramid, box, half circle...)",
  mesa: "Mesa-style asymmetric filter",
  hpf: "HPF",
  lpf: "LPF",
  gain: "Gain",
};

/** Most layers a document may hold, and most points in one Points layer: loadDoc refuses more, so the editor stops there too. */
export const MAX_LAYERS = 50;
export const MAX_POINTS = 5000;
/** Most points across every Points layer and the imported original together, so a hostile file can't make every edit slow. */
export const MAX_TOTAL_POINTS = 20000;

/** Points held by all Points layers and the imported original: the number MAX_TOTAL_POINTS limits. */
export function totalPoints(doc) {
  return (doc.layers ?? []).reduce((n, l) => n + (l.kind === "points" && Array.isArray(l.points) ? l.points.length : 0), 0) + (Array.isArray(doc.original) ? doc.original.length : 0);
}
const FRACTIONS = [1, 3, 6, 12, 24, 48];

let nextId = 1;
/** A fresh unique layer id. */
const newId = () => `L${nextId++}`;

/** A new document with the defaults from SPEC §4.5. */
export function newDoc() {
  return {
    version: 1,
    props: {
      name: "Target curve", format: "smaart-tf", line: 2, color: "ffff0000", show: 1,
      tolerance: 3, useTolerance: 0, offset: null, extraHeader: [], lineEnding: "\r\n", trailingNewline: true,
    },
    grid: { mode: "resample", fraction: 12, fmin: 20, fmax: 20000 },
    layers: [
      { id: newId(), kind: "points", on: true, group: 1, points: [[20, 0], [20000, 0]] },
      { id: newId(), kind: "lfTilt", on: false, group: 1, dbPerOct: 3, pivot: 1000, floor: null },
      { id: newId(), kind: "fullTilt", on: false, group: 1, dbPerOct: 1, pivot: 1000 },
      { id: newId(), kind: "hfTilt", on: false, group: 1, dbPerOct: 1.5, corner: 4000 },
      { id: newId(), kind: "hpf", on: false, group: 1, fc: 32, type: "LR", slope: 48 },
      { id: newId(), kind: "lpf", on: false, group: 1, fc: 16000, type: "LR", slope: 24 },
    ],
    normalise: { on: false, at: 1000 },
    original: null,
    originalProps: null,
    groups: defaultGroups(),
  };
}

/** Number of layer groups (SPEC §4.8). */
export const GROUP_COUNT = 3;

/** Three groups, named A, B and C, all shown. */
export function defaultGroups() {
  return ["A", "B", "C"].map((name) => ({ name, on: true }));
}

/** A fresh layer of the given kind, switched on. */
export function newLayer(kind) {
  const base = { id: newId(), kind, on: true, group: 1 }; // every layer belongs to a group; new ones start in A
  switch (kind) {
    case "points": return { ...base, points: [[20, 0], [20000, 0]] };
    case "lfTilt": return { ...base, dbPerOct: 3, pivot: 1000, floor: null };
    case "fullTilt": return { ...base, dbPerOct: 1, pivot: 1000 };
    case "hfTilt": return { ...base, dbPerOct: 1.5, corner: 4000 };
    case "subBoost": return { ...base, fc: 60, type: "LR", slope: 24, db: 6 };
    case "hiShelf": return { ...base, fc: 8000, type: "BW", slope: 12, db: -3 };
    case "bell": return { ...base, fc: 1000, q: 1, db: 3 };
    case "hill": return { ...base, fc: 60, width: 2, db: 6 };
    case "rHpf": return { ...base, fc: 40, q: 1 };
    case "rLpf": return { ...base, fc: 16000, q: 1 };
    case "weighting": return { ...base, curve: "A" };
    case "mesa": return { ...base, fLow: 80, fHigh: 400, wLow: 1, wHigh: 2, db: 6 };
    case "shape": return { ...base, shape: "pyramid", fc: 1000, width: 2, db: 6, flat: 0.5, count: 3 };
    case "hpf": return { ...base, fc: 32, type: "LR", slope: 48 };
    case "lpf": return { ...base, fc: 16000, type: "LR", slope: 24 };
    default: return { ...base, kind: "gain", db: 0 };
  }
}

/** Remove line breaks and other control characters (tabs are kept) so text can't inject header or data lines. */
const clean = (v) => String(v).replace(/[\u0000-\u0008\u000a-\u001f\u007f]/g, " ");

const isObj = (v) => v !== null && typeof v === "object" && !Array.isArray(v);

function num(v, what, { positive = false, nullable = false } = {}) {
  if ((v === null || v === undefined) && nullable) return null;
  const n = typeof v === "string" && v.trim() !== "" ? Number(v) : v;
  if (typeof n !== "number" || !Number.isFinite(n) || (positive && n <= 0)) throw new Error(`Invalid ${what}.`);
  return n;
}

/** A reference trace (SPEC §10) from untrusted data, or null when it is missing or unusable. */
function loadTemplate(t) {
  if (!isObj(t) || !Array.isArray(t.points) || t.points.length > MAX_TRACE_POINTS) return null;
  let points;
  try { points = loadPoints(t.points); } catch { return null; }
  const order = points.map((_, i) => i).sort((a, b) => points[a][0] - points[b][0]);
  const keep = order.filter((i, k) => k === 0 || points[i][0] !== points[order[k - 1]][0]);
  const saved = points.length;
  points = keep.map((i) => points[i]);
  if (points.length < 2) return null;
  const tf = cleanTf(t.tf, saved, keep);
  const offset = Number.isFinite(t.offset) ? Math.max(-TRACE_OFFSET_LIMIT, Math.min(TRACE_OFFSET_LIMIT, t.offset)) : 0;
  const name = typeof t.name === "string" ? clean(t.name).replace(/	/g, " ").trim().slice(0, 100) : "";
  return { name, points, offset, smooth: TRACE_SMOOTHINGS.includes(t.smooth) ? t.smooth : 0, normalise: t.normalise === true, show: t.show !== false,
    ...(t.normAvg === true ? { normAvg: true } : {}),
    ...(TRACE_SMOOTHINGS.includes(t.smoothLf) ? { smoothLf: t.smoothLf } : {}),
    ...(Number.isInteger(t.peak) && t.peak > 0 && t.peak < PEAK_BIAS.length ? { peak: t.peak } : {}),
    ...(tf && t.cohOn === true ? { cohOn: true } : {}),
    ...(tf && Number.isFinite(t.cohMin) ? { cohMin: Math.min(1, Math.max(0, t.cohMin)) } : {}),
    ...(tf ? { tf } : {}) };
}

/**
 * Largest level (± dB) a Points layer point, a gain or a shelf may have: far beyond any real target or SPL value, and small
 * enough that every writer prints it as a plain number. loadDoc refuses more, so the editor and import do too.
 */
export const LEVEL_LIMIT = 200;

/**
 * Why a value typed into a Points layer table can't be kept, or null when it can (the same rule loadDoc uses).
 * @param {0|1} idx 0 for the frequency, 1 for the level
 * @param {number} v a finite number
 * @returns {string|null}
 */
export function pointProblem(idx, v) {
  if (idx === 0) return v > 0 ? null : "Frequency must be greater than 0 Hz.";
  return Math.abs(v) <= LEVEL_LIMIT ? null : `Level must be between -${LEVEL_LIMIT} and ${LEVEL_LIMIT} dB.`;
}

/**
 * Points from untrusted data, in their saved order. `levelLimit` makes a level beyond ±LEVEL_LIMIT dB an error (Points
 * layers); the imported original and a reference trace are drawn only, so they don't use it.
 */
function loadPoints(list, { levelLimit = false } = {}) {
  if (!Array.isArray(list) || list.length > MAX_POINTS) throw new Error("Invalid points list.");
  return list.map((p) => {
    if (!Array.isArray(p) || p.length < 2) throw new Error("Invalid point.");
    const point = [num(p[0], "point frequency", { positive: true }), num(p[1], "point level")];
    if (levelLimit && pointProblem(1, point[1])) throw new Error(`A point level must be between -${LEVEL_LIMIT} and ${LEVEL_LIMIT} dB.`);
    return point;
  });
}

/**
 * The numbers each layer kind holds, in the order they are checked, and what loadDoc accepts for each. The layer editor
 * checks typed values through the same code (layerValueProblem), so it can never keep a value a reload would refuse.
 * `what` names the value in messages; `hz`: must be above 0 Hz; `range`: [lo, hi] inclusive, with `unit`;
 * `nullable`: may be empty (null); `def`: the value used when it is missing.
 */
const hz = (what) => ({ what, hz: true });
const SLOPE = { what: "tilt slope" };
const GAIN60 = { what: "gain", range: LAYER_LIMITS.db, unit: " dB" };
const LEVEL = (what) => ({ what, range: [-LEVEL_LIMIT, LEVEL_LIMIT], unit: " dB" });
const WIDTH = (what) => ({ what, range: LAYER_LIMITS.width, unit: " octaves" });
export const LAYER_PARAMS = {
  lfTilt: { dbPerOct: SLOPE, pivot: hz("pivot"), floor: { ...hz("floor"), nullable: true } },
  fullTilt: { dbPerOct: SLOPE, pivot: hz("pivot") },
  hfTilt: { dbPerOct: SLOPE, corner: hz("corner") },
  gain: { db: LEVEL("gain") },
  bell: { fc: hz("centre frequency"), q: { what: "Q", range: LAYER_LIMITS.q }, db: GAIN60 },
  hill: { fc: hz("centre frequency"), width: WIDTH("width"), db: GAIN60 },
  mesa: { fLow: hz("lower frequency"), fHigh: hz("upper frequency"), wLow: WIDTH("lower width"), wHigh: WIDTH("upper width"), db: GAIN60 },
  shape: {
    fc: hz("centre frequency"), width: WIDTH("width"), db: { ...GAIN60, what: "height" },
    flat: { what: "flat top", range: LAYER_LIMITS.flat, def: 0.5 }, count: { what: "cycles or steps", range: LAYER_LIMITS.count, def: 3 },
  },
  rHpf: { fc: hz("corner frequency"), q: { what: "Q", range: LAYER_LIMITS.resonantQ } },
  rLpf: { fc: hz("corner frequency"), q: { what: "Q", range: LAYER_LIMITS.resonantQ } },
  subBoost: { db: LEVEL("shelf gain"), fc: hz("corner frequency") },
  hiShelf: { db: LEVEL("shelf gain"), fc: hz("corner frequency") },
  hpf: { fc: hz("corner frequency") },
  lpf: { fc: hz("corner frequency") },
};

const capital = (s) => s[0].toUpperCase() + s.slice(1);

/** One layer number from untrusted data, checked against its rule in LAYER_PARAMS; throws a readable Error. */
function loadParam(v, rule) {
  if (v === undefined && rule.def !== undefined) return rule.def;
  const n = num(v, rule.what, { nullable: rule.nullable === true });
  if (n === null) return null;
  if (rule.hz && !(n > 0)) throw new Error(`${capital(rule.what)} must be greater than 0 Hz.`);
  if (rule.range && !(n >= rule.range[0] && n <= rule.range[1])) {
    throw new Error(`${capital(rule.what)} must be between ${rule.range[0]} and ${rule.range[1]}${rule.unit ?? ""}.`);
  }
  return n;
}

function loadLayer(l) {
  if (!isObj(l) || typeof l.kind !== "string" || !Object.hasOwn(LAYER_KINDS, l.kind)) throw new Error("Unknown layer type.");
  const out = { id: newId(), kind: l.kind, on: l.on !== false && l.on !== 0 };
  if (l.invert === true) out.invert = true; // any layer can be flipped upside down
  out.group = Number.isInteger(l.group) && l.group >= 1 && l.group <= GROUP_COUNT ? l.group : 1; // see §4.8: no or unusable group means group A
  if (l.kind === "shape") {
    if (typeof l.shape !== "string" || !Object.hasOwn(SHAPES, l.shape)) throw new Error(`Unknown shape ${l.shape}.`);
    out.shape = l.shape;
  }
  for (const [key, rule] of Object.entries(LAYER_PARAMS[l.kind] ?? {})) out[key] = loadParam(l[key], rule);
  switch (l.kind) {
    case "points":
      // Sorted (stably, so equal frequencies keep their order) once here, so evaluating doesn't sort for every frequency.
      // The curve is the same: interpolation reads the points in frequency order anyway.
      out.points = loadPoints(l.points, { levelLimit: true }).sort((a, b) => a[0] - b[0]);
      // an optional name for the layer, such as the file it was added from
      if (typeof l.label === "string" && l.label.trim()) out.label = clean(l.label).replace(/	/g, " ").trim().slice(0, 100);
      break;
    case "mesa":
      if (!(out.fLow < out.fHigh)) throw new Error("The lower frequency must be below the upper frequency.");
      break;
    case "weighting":
      if (typeof l.curve !== "string" || !Object.hasOwn(WEIGHTINGS, l.curve)) throw new Error(`Unknown weighting curve ${l.curve}.`);
      out.curve = l.curve;
      break;
    case "hpf":
    case "lpf":
    case "subBoost":
    case "hiShelf": {
      const shelf = l.kind === "subBoost" || l.kind === "hiShelf";
      const filter = typeof l.type === "string" && Object.hasOwn(FILTERS, l.type) ? FILTERS[l.type] : undefined;
      if (!filter) throw new Error(`Unknown filter type ${l.type}.`);
      if (shelf && filter.shelfSafe === false) throw new Error(`${filter.label} can't be used for a shelf: its passband ripples.`);
      out.type = l.type;
      out.slope = num(l.slope, "filter slope");
      if (!filter.allowedSlopes.includes(out.slope)) throw new Error(`${filter.label} doesn't allow ${out.slope} dB/oct.`);
    }
  }
  return out;
}

/**
 * Why a value typed into a layer's editor can't be kept, or null when it can. The candidate layer goes through the same
 * checks loadDoc uses, so a value the editor keeps always loads back from the autosave (including cross checks such as
 * the Mesa lower frequency being below the upper one).
 * @param {object} layer the layer as it is now
 * @param {string} key the property being typed
 * @param {number|null} value
 * @returns {string|null} a readable reason, or null
 */
export function layerValueProblem(layer, key, value) {
  try {
    loadLayer({ ...layer, [key]: value });
    return null;
  } catch (e) {
    return e.message;
  }
}

/** Largest tolerance and offset (± dB) a saved document keeps. */
const PROP_DB_LIMIT = 1000;
/** Range of the Breakpoints-only max error (dB) and of each trim (Hz) that a saved document keeps. */
const EPSILON_RANGE = [0.001, 12];
const TRIM_RANGE = [1, 100000];

/**
 * Why a document setting can't be kept, or null when it can: loadDoc keeps a setting only when this is null (otherwise
 * it falls back to the default on reload), and the editor refuses the same values.
 * @param {"tolerance"|"offset"|"normaliseAt"|"epsilon"|"trimLow"|"trimHigh"} key
 * @param {number} n a finite number
 * @param {object} [grid] for a trim: the grid, so the low trim must stay below the high trim
 * @returns {string|null}
 */
export function settingProblem(key, n, grid = {}) {
  switch (key) {
    case "tolerance":
    case "offset":
      return Math.abs(n) <= PROP_DB_LIMIT ? null : `${capital(key)} must be between -${PROP_DB_LIMIT} and ${PROP_DB_LIMIT} dB.`;
    case "normaliseAt":
      return n > 0 ? null : "The normalise frequency must be greater than 0 Hz.";
    case "epsilon":
      return n >= EPSILON_RANGE[0] && n <= EPSILON_RANGE[1] ? null : `Max error must be between ${EPSILON_RANGE[0]} and ${EPSILON_RANGE[1]} dB.`;
    case "trimLow":
    case "trimHigh": {
      const label = key === "trimLow" ? "Low trim" : "High trim";
      if (!(n >= TRIM_RANGE[0] && n <= TRIM_RANGE[1])) return `${label} must be between ${TRIM_RANGE[0]} and ${TRIM_RANGE[1]} Hz.`;
      if (key === "trimLow" && Number.isFinite(grid.trimHigh) && !(n < grid.trimHigh)) return "The low trim must be below the high trim.";
      if (key === "trimHigh" && Number.isFinite(grid.trimLow) && !(n > grid.trimLow)) return "The high trim must be above the low trim.";
      return null;
    }
    default:
      return null;
  }
}

/** Validate untrusted file properties (name, colour, header lines...) on top of the defaults. */
function loadProps(raw) {
  const base = newDoc();
  const p = isObj(raw) ? raw : {};
  const props = { ...base.props };
  if (typeof p.name === "string") props.name = clean(p.name).replace(/\t/g, " ").slice(0, 200);
  if (p.format === "smaart-tf" || p.format === "smaart-spectrum") props.format = p.format;
  if (Number.isInteger(p.line) && p.line >= 1 && p.line <= 5) props.line = p.line;
  if (typeof p.color === "string" && /^[0-9a-fA-F]{8}$/.test(p.color)) props.color = p.color.toLowerCase();
  if (p.show === 0 || p.show === 1) props.show = p.show;
  if (Number.isFinite(p.tolerance) && settingProblem("tolerance", p.tolerance) === null) props.tolerance = p.tolerance;
  if (p.useTolerance === 0 || p.useTolerance === 1) props.useTolerance = p.useTolerance;
  if (p.offset === null || (Number.isFinite(p.offset) && settingProblem("offset", p.offset) === null)) props.offset = p.offset ?? null;
  if (p.lineEnding === "\n" || p.lineEnding === "\r\n") props.lineEnding = p.lineEnding;
  if (typeof p.trailingNewline === "boolean") props.trailingNewline = p.trailingNewline;
  if (typeof p.bom === "boolean") props.bom = p.bom;
  if (Array.isArray(p.extraHeader)) props.extraHeader = p.extraHeader.filter((x) => typeof x === "string").slice(0, 100).map(clean);
  if (Array.isArray(p.rawHeader)) {
    props.rawHeader = p.rawHeader.slice(0, 100).map((h) => {
      if (!isObj(h) || typeof h.key !== "string" || typeof h.raw !== "string") throw new Error("Invalid header.");
      const key = clean(h.key).trim().toLowerCase();
      const raw = clean(h.raw);
      // A header line must really be "key:" then a value, or it could shadow a canonical line.
      const colon = raw.indexOf(":");
      if (!/^[a-z][a-z0-9_ ]*$/.test(key) || colon < 0 || raw.slice(0, colon).trimEnd().toLowerCase() !== key) throw new Error("Invalid header.");
      // Work out what the line says from the line itself: the writer puts the line back as it is only when this
      // matches the current setting, so a doctored "parsed" can't smuggle a bad value into an export.
      return { key, raw, parsed: KNOWN.includes(key) ? parseValue(key, raw.slice(colon + 1)) : null };
    });
  }
  if (Number.isFinite(p.band)) props.band = p.band;
  return props;
}

/**
 * Validate and normalise an untrusted document (preset file, autosave).
 * Always returns a fresh object with fresh layer ids; throws Error with a readable message.
 * @param {unknown} obj
 * @returns {object}
 */
export function loadDoc(obj) {
  if (!isObj(obj) || obj.version !== 1) throw new Error("This isn't a Target Curve Builder document.");
  const base = newDoc();
  const props = loadProps(obj.props);

  const g = isObj(obj.grid) ? obj.grid : {};
  const grid = { ...base.grid };
  if (FRACTIONS.includes(Number(g.fraction))) grid.fraction = Number(g.fraction);
  if (Number.isFinite(g.fmin) && g.fmin >= 1) grid.fmin = g.fmin;
  if (Number.isFinite(g.fmax) && g.fmax >= grid.fmin && g.fmax <= 100000) grid.fmax = g.fmax; // same limit as the trim
  if (grid.fmax < grid.fmin) { grid.fmin = base.grid.fmin; grid.fmax = base.grid.fmax; } // fmin above the default fmax
  // Trim (SPEC §3.5): optional low and high limits for the output and the plot; both kept only if they make sense.
  const okTrim = (key) => Number.isFinite(g[key]) && settingProblem(key, g[key]) === null;
  const lowT = okTrim("trimLow") ? g.trimLow : undefined;
  const highT = okTrim("trimHigh") ? g.trimHigh : undefined;
  if (!(lowT !== undefined && highT !== undefined && lowT >= highT)) {
    if (lowT !== undefined) grid.trimLow = lowT;
    if (highT !== undefined) grid.trimHigh = highT;
  }
  const originalProps = isObj(obj.originalProps) ? loadProps(obj.originalProps) : null;
  const original = obj.original === null || obj.original === undefined ? null : loadPoints(obj.original);
  // The older mode "simplified" (1/48-octave candidates) becomes breakpoints-only on the 1/48 grid.
  grid.mode = g.mode === "original" && original ? "original" : "resample";
  if (g.mode === "simplified") { grid.fraction = 48; grid.simplify = true; }
  else if (g.simplify === true) grid.simplify = true;
  if (Number.isFinite(g.epsilon) && settingProblem("epsilon", g.epsilon) === null) grid.epsilon = g.epsilon;

  if (!Array.isArray(obj.layers) || obj.layers.length > MAX_LAYERS) throw new Error("Invalid layer list.");
  const n = isObj(obj.normalise) ? obj.normalise : {};
  const groups = defaultGroups().map((def, i) => {
    const g = Array.isArray(obj.groups) && isObj(obj.groups[i]) ? obj.groups[i] : {};
    const name = typeof g.name === "string" ? clean(g.name).replace(/	/g, " ").trim().slice(0, 24) : "";
    return { name: name || def.name, on: g.on !== false };
  });
  const template = loadTemplate(obj.template);
  const layers = obj.layers.map(loadLayer);
  if (totalPoints({ layers, original }) > MAX_TOTAL_POINTS) throw new Error(`Too many points in total (more than ${MAX_TOTAL_POINTS}).`);
  return {
    version: 1,
    props,
    grid,
    layers,
    normalise: { on: n.on === true, at: Number.isFinite(n.at) && settingProblem("normaliseAt", n.at) === null ? n.at : 1000 },
    original,
    originalProps: original ? originalProps : null,
    groups,
    ...(template ? { template } : {}),
  };
}

/**
 * Read a detected file and tidy its points: at least 2 and at most MAX_POINTS, sorted by frequency, and a repeated
 * frequency dropped (the first row wins), because export needs strictly ascending frequencies. A file that was
 * already in order is returned unchanged.
 * @returns {{props: object, points: number[][], warnings: string[]}}
 */
function readPoints(found, text) {
  if (!found) {
    // a .crv whose rows all use decimal commas has no readable rows, so nothing recognises it: say why
    throw new Error(readCrv(text).decimalCommas ? DECIMAL_COMMA_MESSAGE : "This doesn't look like a Smaart .crv file.");
  }
  const r = found.adapter.read(text);
  const warnings = [...r.warnings];
  // A frequency of 0 Hz or below can't be drawn, exported or saved (loadDoc refuses it), so such a row is skipped here.
  let points = r.points.filter((p) => p[0] > 0);
  const bad = r.points.length - points.length;
  if (bad) warnings.push(`Skipped ${bad} row${bad === 1 ? "" : "s"} with a frequency of 0 Hz or below.`);
  // A level a saved Points layer can't hold (loadDoc refuses it, and no writer could print it as a plain number) is skipped too.
  const inRange = points.filter((p) => pointProblem(1, p[1]) === null);
  const loud = points.length - inRange.length;
  if (loud) warnings.push(`Skipped ${loud} row${loud === 1 ? "" : "s"} with a level beyond ±${LEVEL_LIMIT} dB.`);
  points = inRange;
  if (points.length < 2) throw new Error(r.decimalCommas ? DECIMAL_COMMA_MESSAGE : "The file has fewer than 2 readable data rows.");
  if (points.length > MAX_POINTS) throw new Error(`The file has more than ${MAX_POINTS} points.`);
  if (points.some((p, i) => i > 0 && p[0] <= points[i - 1][0])) {
    const sorted = points.map((p, i) => [p, i]).sort((a, b) => a[0][0] - b[0][0] || a[1] - b[1]).map(([p]) => p);
    const before = sorted.length;
    points = sorted.filter((p, i) => i === 0 || p[0] !== sorted[i - 1][0]);
    warnings.push(`The rows weren't in ascending frequency order, so they were sorted${points.length < before ? ` and ${before - points.length} repeated frequenc${before - points.length === 1 ? "y was" : "ies were"} dropped` : ""}.`);
    if (points.length < 2) throw new Error("The file has fewer than 2 different frequencies.");
  }
  return { ...r, points, warnings };
}

/** The header values loadProps checks, as [key, name in the file, what is allowed]. */
const CHECKED_PROPS = [
  ["line", "Line", "a whole number from 1 to 5"],
  ["color", "Color", "8 hex digits"],
  ["show", "Show", "0 or 1"],
  ["tolerance", "Tolerance", `-${PROP_DB_LIMIT} to ${PROP_DB_LIMIT} dB`],
  ["useTolerance", "UseTolerance", "0 or 1"],
  ["offset", "Offset", `-${PROP_DB_LIMIT} to ${PROP_DB_LIMIT} dB`],
];

/**
 * The header values loadProps replaced, as readable phrases such as "Line 7 (allowed: a whole number from 1 to 5; now 2)".
 * @param {object} read the properties as read from the file
 * @param {object} kept the properties after loadProps
 * @returns {string[]}
 */
function replacedProps(read, kept) {
  const out = [];
  for (const [key, label, allowed] of CHECKED_PROPS) {
    const was = read[key] ?? null;
    const now = kept[key] ?? null;
    if (was !== now) out.push(`${label} ${String(was).slice(0, 24)} (allowed: ${allowed}; now ${now ?? "none"})`);
  }
  return out;
}

/**
 * Turn the text of a .crv file into a document.
 * TF files give a ready-to-edit document on the "original" grid. Spectrum files give a
 * document with format "smaart-spectrum" (view only) until convertToTf() is used.
 * @param {string} text
 * @param {string} [fileName] Used for the curve name.
 * @returns {{doc: object, warnings: string[]}}
 */
export function docFromImport(text, fileName = "") {
  const found = detectFormat(text);
  const r = readPoints(found, text);
  const doc = newDoc();
  const name = sanitiseFileName(fileName.replace(/\.[^.]*$/, "")) || "Imported curve";
  // The file's header goes through the same checks as a saved document, so the curve is the same after a reload; a value
  // those checks wouldn't keep is replaced by the default, and the warning says which.
  const read = { ...doc.props, ...r.props, name, format: found.adapter.id };
  doc.props = loadProps(read);
  const replaced = replacedProps(read, doc.props);
  if (replaced.length) {
    r.warnings.push(`${replaced.length} header value${replaced.length === 1 ? "" : "s"} couldn't be used, so ${replaced.length === 1 ? "it was" : "they were"} replaced: ${replaced.join("; ")}.`);
  }
  doc.layers = doc.layers.map((l) => (l.kind === "points" ? { ...l, on: true, points: r.points.map((p) => [...p]) } : { ...l, on: false }));
  doc.grid.mode = "original";
  doc.original = r.points.map((p) => [...p]);
  doc.originalProps = JSON.parse(JSON.stringify(doc.props)); // for "Reset to imported"
  return { doc, warnings: r.warnings };
}

/**
 * Is this document still a blank "new" document: nothing imported, edited or switched on?
 * Used to decide whether importing a file can simply replace it without asking.
 * @param {object} doc
 * @returns {boolean}
 */
export function isBlank(doc) {
  const strip = (d) => JSON.stringify({ ...d, layers: (d.layers ?? []).map(({ id, ...rest }) => rest) });
  return strip(doc) === strip(newDoc());
}

/**
 * Add the points of a .crv file to a document as a new Points layer, keeping everything else (name, colour,
 * grid, other layers). A spectrum file holds absolute levels, so it is shifted to 0 dB at 1 kHz first.
 * @param {object} doc The current document (not changed).
 * @param {string} text The file text.
 * @param {string} [fileName] Shown as the layer's label.
 * @returns {{doc: object, layerId: string, warnings: string[], shifted: boolean}}
 */
export function addImportedLayer(doc, text, fileName = "") {
  const found = detectFormat(text);
  const r = readPoints(found, text);
  let points = r.points.map((p) => [...p]);
  const shifted = found.adapter.id === "smaart-spectrum";
  if (shifted) {
    const ref = interpPoints(1000, points);
    points = points.map(([f, g]) => [f, g - ref]);
    if (points.some((p) => pointProblem(1, p[1]))) throw new Error(`Shifted to 0 dB at 1 kHz, the file has a level beyond ±${LEVEL_LIMIT} dB, which a Points layer can't hold.`);
  }
  if (totalPoints(doc) + points.length > MAX_TOTAL_POINTS) throw new Error(`Adding this file would take the curve past ${MAX_TOTAL_POINTS} points in total. Delete a Points layer first.`);
  if ((doc.layers ?? []).length >= MAX_LAYERS) throw new Error(`A curve holds at most ${MAX_LAYERS} layers. Delete a layer first.`);
  const next = JSON.parse(JSON.stringify(doc));
  const layer = { id: newId(), kind: "points", on: true, group: 1, points };
  const label = clean(fileName).replace(/\t/g, " ").trim().slice(0, 100);
  if (label) layer.label = label;
  next.layers.push(layer);
  return { doc: next, layerId: layer.id, warnings: r.warnings, shifted };
}

/**
 * Convert a spectrum document to a TF document: the same points, normalised to 0 dB at 1 kHz.
 * @param {object} doc
 * @returns {object} a new document
 */
export function convertToTf(doc) {
  const out = JSON.parse(JSON.stringify(doc));
  out.props.format = "smaart-tf";
  out.normalise = { on: true, at: 1000 };
  if (out.original) {
    const ref = interpPoints(1000, out.original);
    out.original = out.original.map(([f, g]) => [f, g - ref]);
  }
  return out;
}

/**
 * The document as it was when the file was imported: the file's points in the points layer, every other
 * layer off, the "original" grid, no normalise, and the file's own properties and header lines.
 * Returns null for a document that wasn't imported. (A converted spectrum curve resets to its TF form.)
 * @param {object} doc
 * @returns {object|null} a new document
 */
export function resetToImport(doc) {
  if (!doc.original || !doc.original.length) return null;
  const fresh = newDoc();
  fresh.props = JSON.parse(JSON.stringify(doc.originalProps ?? doc.props));
  if (doc.originalProps && doc.props.format === "smaart-tf" && fresh.props.format === "smaart-spectrum") fresh.props.format = "smaart-tf";
  fresh.layers = fresh.layers.map((l) => (l.kind === "points" ? { ...l, on: true, points: doc.original.map((p) => [...p]) } : { ...l, on: false }));
  fresh.grid.mode = "original";
  fresh.original = doc.original.map((p) => [...p]);
  fresh.originalProps = doc.originalProps ? JSON.parse(JSON.stringify(doc.originalProps)) : null;
  return fresh;
}
