// Pure curve maths: frequency grids, octave positions, evaluation, rounding.
// No DOM access, no global state. See docs/SPEC.md §3, §4.6, §4.7.
import { layerDb, sortedPoints } from "./layers.js";
import { FIN_TIP_T } from "./eq.js";

/** Nominal ISO 1/3-octave labels, 20 Hz to 20 kHz. */
export const NOMINAL_3 = [20, 25, 31.5, 40, 50, 63, 80, 100, 125, 160, 200, 250, 315, 400, 500,
  630, 800, 1000, 1250, 1600, 2000, 2500, 3150, 4000, 5000, 6300, 8000, 10000, 12500, 16000, 20000];

/** Nominal octave labels. */
export const NOMINAL_1 = [31.5, 63, 125, 250, 500, 1000, 2000, 4000, 8000, 16000];

const INDEX_1K = NOMINAL_3.indexOf(1000);

/**
 * Octave position relative to 1 kHz. Nominal 1/3-octave labels snap to exact thirds
 * (63 Hz is exactly -4); any other frequency uses log2(f / 1000).
 * @param {number} f Frequency in Hz.
 * @returns {number} Position in octaves.
 */
export function pos(f) {
  for (let i = 0; i < NOMINAL_3.length; i++) {
    if (Math.abs(f - NOMINAL_3[i]) < 1e-9) return (i - INDEX_1K) / 3;
  }
  return Math.log2(f / 1000);
}

/**
 * Output frequencies for a resample grid.
 * @param {{fraction?: number, fmin?: number, fmax?: number}} grid
 * @returns {number[]}
 */
export function makeGrid(grid = {}) {
  const n = Number(grid.fraction ?? 3);
  const fmin = Number(grid.fmin ?? 20);
  const fmax = Number(grid.fmax ?? 20000);
  if (![1, 3, 6, 12, 24, 48].includes(n)) throw new RangeError(`Unsupported grid fraction ${grid.fraction}`);
  if (!(fmin > 0 && fmax >= fmin)) throw new RangeError(`Grid needs 0 < fmin <= fmax (got ${fmin}, ${fmax})`);
  if (n === 3 || n === 1) {
    const list = n === 3 ? NOMINAL_3 : NOMINAL_1;
    return list.filter((f) => f >= fmin - 1e-9 && f <= fmax + 1e-9);
  }
  const out = [];
  for (let k = Math.floor(n * Math.log2(fmin / 1000)) - 1; ; k++) {
    const f = 1000 * 2 ** (k / n);
    if (f > fmax * (1 + 1e-9)) break;
    if (f >= fmin * (1 - 1e-9)) out.push(round6(f));
  }
  return out;
}

/**
 * Round to 6 decimal places and never return -0.
 * @param {number} x
 * @returns {number}
 */
export function round6(x) {
  if (!Number.isFinite(x)) return x;
  // Exact 6-decimal ties are exactly the odd multiples of 1/128; round them half-to-even,
  // like Python's round(), so output matches reference/curve_ref.py byte for byte.
  const t = x * 128;
  let y;
  if (Number.isInteger(t) && t % 2 !== 0) {
    const lo = Math.floor(Math.abs(x) * 1e6);
    y = (Math.sign(x) * (lo % 2 === 0 ? lo : lo + 1)) / 1e6;
  } else {
    y = Number(x.toFixed(6));
  }
  return y + 0;
}

/**
 * Sum of all enabled layers at one frequency (no normalise, no rounding).
 * @param {number} f Frequency in Hz.
 * @param {object[]} layers
 * @returns {number} dB
 */
export function totalDb(f, layers) {
  let sum = 0;
  for (const layer of layers) if (layer.on === undefined || layer.on) sum += layerDb(f, layer);
  return sum;
}

/**
 * The frequency range the output and the plot cover: the trim when set (grid.trimLow / grid.trimHigh),
 * otherwise grid.fmin / grid.fmax (default 20 Hz to 20 kHz).
 * @param {{fmin?: number, fmax?: number, trimLow?: number, trimHigh?: number}} [grid]
 * @returns {[number, number]} [low, high] in Hz
 */
export function effectiveRange(grid = {}) {
  const lo = Number.isFinite(grid.trimLow) ? grid.trimLow : Number(grid.fmin ?? 20);
  const hi = Number.isFinite(grid.trimHigh) ? grid.trimHigh : Number(grid.fmax ?? 20000);
  return [lo, hi];
}

/**
 * The layers that count: those not hidden by their group (SPEC §4.8). A layer with no group, or a document
 * with no groups, is never hidden. The layers' own on/off switches are separate and are applied by the maths.
 * @param {{layers: object[], groups?: {on?: boolean}[]}} doc
 * @returns {object[]}
 */
export function visibleLayers(doc) {
  const groups = Array.isArray(doc.groups) ? doc.groups : [];
  // only groups 1 to 3 exist (SPEC 4.8); any other group number never hides a layer
  return doc.layers.filter((l) => !(Number.isInteger(l.group) && l.group >= 1 && l.group <= 3 && groups[l.group - 1] && groups[l.group - 1].on === false));
}

/**
 * The lowest and highest imported frequency.
 * @param {number[][]} original [[hz, db], ...]
 * @returns {[number, number]}
 */
export function originalSpan(original) {
  return [original.reduce((m, p) => Math.min(m, p[0]), Infinity), original.reduce((m, p) => Math.max(m, p[0]), -Infinity)];
}

/**
 * The point frequencies of the Points layers that are switched on (finite and above 0 Hz).
 * @param {object[]} layers
 * @returns {number[]}
 */
export function pointFrequencies(layers) {
  const out = [];
  for (const l of layers) {
    if (l.kind !== "points" || (l.on !== undefined && !l.on) || !Array.isArray(l.points)) continue;
    for (const p of l.points) out.push(Number(p[0]));
  }
  return out.filter((f) => Number.isFinite(f) && f > 0);
}

/**
 * The frequency range the exported points cover, for the drag handles: the trimmed range, and with the Keep-original
 * grid also no wider than the imported data (that grid ignores fmin and fmax, SPEC §3.3, §3.5).
 * @param {{grid?: object, original?: number[][]|null}} doc
 * @returns {[number, number]} [low, high] in Hz
 */
export function exportRange(doc) {
  const grid = doc.grid ?? {};
  if (grid.mode === "original" && Array.isArray(doc.original) && doc.original.length) {
    const [first, last] = originalSpan(doc.original);
    return [Math.max(first, Number.isFinite(grid.trimLow) ? grid.trimLow : -Infinity), Math.min(last, Number.isFinite(grid.trimHigh) ? grid.trimHigh : Infinity)];
  }
  return effectiveRange(grid);
}

/**
 * The next frequency on the 1/24 octave grid around 1 kHz (the one a Shift-drag snaps to) above or below `f`, stepping
 * over any in `taken` and stopping at the ends of the range. Returns `f` itself when there is nowhere to go.
 * @param {number} f
 * @param {1|-1} dir
 * @param {number[]} taken frequencies other points already have
 * @param {[number, number]} range lowest and highest frequency allowed
 * @returns {number}
 */
export function stepFrequency(f, dir, taken, [lo, hi]) {
  const at = 24 * Math.log2(f / 1000);
  // the small slack lets a frequency rounded to 1e-6 Hz count as being on the grid
  for (let k = dir > 0 ? Math.floor(at + 1e-4) + 1 : Math.ceil(at - 1e-4) - 1; ; k += dir) {
    const next = Math.min(hi, Math.max(lo, Math.round(1000 * 2 ** (k / 24) * 1e6) / 1e6));
    if ((next - f) * dir <= 0) return f;
    if (!taken.includes(next)) return next;
    if (next === lo || next === hi) return f;
  }
}

/** Default maximum error (dB) for the "simplified" grid; the allowed range is 0.001 to 12. */
export const DEFAULT_EPSILON = 0.1;

/**
 * Frequencies where an enabled layer has a corner: point frequencies, tilt pivots, corners and floors,
 * and filter corners.
 * @param {object[]} layers
 * @returns {number[]}
 */
export function keyFrequencies(layers) {
  const out = [];
  for (const l of layers) {
    if (l.on !== undefined && !l.on) continue;
    if (l.kind === "points") for (const p of l.points) out.push(p[0]);
    else {
      for (const k of ["pivot", "corner", "floor", "fc"]) if (l[k] != null) out.push(l[k]);
      if (l.kind === "mesa") {
        // the half-gain points and both ends of each raised-cosine flank
        for (const [fc, w] of [[l.fLow, l.wLow], [l.fHigh, l.wHigh]]) {
          if (Number(fc) > 0 && Number(w) > 0) out.push(fc * 2 ** (-w / 2), fc * 2 ** (w / 2));
        }
        if (Number(l.fLow) > 0) out.push(l.fLow);
        if (Number(l.fHigh) > 0) out.push(l.fHigh);
      }
      if (l.kind === "shape" && Number(l.fc) > 0 && Number(l.width) > 0) {
        // the corners of a shape: its edges, and for a trapezoid the ends of the flat top
        const half = Number(l.width) / 2;
        const spans = l.shape === "trapezoid" ? [half, half * Math.min(0.99, Math.max(0, Number(l.flat ?? 0.5)))] : [half];
        // The edges are rounded inward to 6 decimals (as the output frequencies are), so a rounded edge never falls
        // just outside the shape, where its value would be 0.
        const lowEdge = (f) => Math.ceil(f * 1e6) / 1e6;
        const highEdge = (f) => Math.floor(f * 1e6) / 1e6;
        out.push(lowEdge(l.fc * 2 ** -half), highEdge(l.fc * 2 ** half));
        if (spans.length > 1) out.push(l.fc * 2 ** -spans[1], l.fc * 2 ** spans[1]);
        // the tip of the shark fin is a corner
        if (l.shape === "fin") out.push(l.fc * 2 ** (half * (2 * FIN_TIP_T - 1)));
        // the jumps of the square wave and the staircase are corners too
        const n = Number(l.count ?? 3);
        const jumps = l.shape === "square" ? Math.ceil(2 * n) : l.shape === "stairs" ? Math.max(2, Math.round(n)) : 0;
        for (let k = 1; k < jumps; k++) {
          const t = l.shape === "square" ? k / (2 * n) : k / jumps;
          out.push(l.fc * 2 ** (half * (2 * t - 1)));
        }
      }
    }
  }
  return out.map(Number).filter((f) => Number.isFinite(f) && f > 0);
}

/**
 * Keep only the points needed so that straight lines between them (against octave position) stay within
 * `epsilon` dB of the full curve. The first and last points are always kept (Ramer-Douglas-Peucker).
 * @param {number[][]} points [[hz, db], ...] in ascending frequency
 * @param {number} epsilon Maximum vertical error in dB.
 * @returns {number[][]}
 */
export function simplify(points, epsilon) {
  const n = points.length;
  if (n <= 2) return points.map((p) => [...p]);
  const x = points.map(([f]) => pos(f));
  const keep = new Uint8Array(n);
  keep[0] = keep[n - 1] = 1;
  const stack = [[0, n - 1]];
  while (stack.length) {
    const [a, b] = stack.pop();
    let worst = -1;
    let at = -1;
    for (let i = a + 1; i < b; i++) {
      const t = x[b] === x[a] ? 0 : (x[i] - x[a]) / (x[b] - x[a]);
      const err = Math.abs(points[i][1] - (points[a][1] + t * (points[b][1] - points[a][1])));
      if (err > worst) { worst = err; at = i; }
    }
    if (at >= 0 && worst > epsilon) {
      keep[at] = 1;
      stack.push([a, at], [at, b]);
    }
  }
  return points.filter((_, i) => keep[i]).map((p) => [...p]);
}

/**
 * Candidate frequencies for "breakpoints only": the resample grid of 1/`fraction` octave (default 1/48, the densest)
 * plus fmin, fmax and every layer corner.
 * @param {{grid?: object, layers: object[]}} doc
 * @param {number} [fraction] 1, 3, 6, 12, 24 or 48.
 * @returns {number[]}
 */
export function denseGrid(doc, fraction = 48) {
  const n = Number(fraction);
  if (![1, 3, 6, 12, 24, 48].includes(n)) throw new RangeError(`Unsupported grid fraction ${fraction}`);
  const g = doc.grid ?? {};
  const fmin = Number(g.fmin ?? 20);
  const fmax = Number(g.fmax ?? 20000);
  // Corners, deduplicated only when they are exactly the same after rounding to 6 decimals.
  const keys = [...new Set([fmin, fmax, ...keyFrequencies(doc.layers).filter((f) => f >= fmin && f <= fmax)].map(round6))];
  const keyPos = keys.map(pos);
  // The grid from the exact (unrounded) frequencies; 1/1 and 1/3 use the nominal labels. A grid point is dropped when
  // a corner sits at the same octave position (62.5 Hz and 63 Hz are both -4 octaves) or within 1e-6 relative of it,
  // so the corner keeps the frequency the user typed. The comparison is in grid-index space so that 6-decimal
  // rounding of the grid frequency can't make a twin look different.
  const grid = [];
  const twin = (index, f) => keys.some((key, i) => Math.abs(n * keyPos[i] - index) < 1e-6 || Math.abs(key - f) <= 1e-6 * f);
  if (n === 1 || n === 3) {
    for (const f of makeGrid({ fraction: n, fmin, fmax })) if (!twin(n * pos(f), f)) grid.push(f);
  } else {
    for (let k = Math.floor(n * Math.log2(fmin / 1000)) - 1; ; k++) {
      const f = 1000 * 2 ** (k / n);
      if (f > fmax * (1 + 1e-9)) break;
      if (f < fmin * (1 - 1e-9)) continue;
      if (!twin(k, f)) grid.push(round6(f));
    }
  }
  return [...grid, ...keys].sort((p, q) => p - q).filter((f, i, all) => i === 0 || f !== all[i - 1]);
}

/**
 * Evaluate a document to [hz, db] pairs, rounded to 6 decimals.
 * With no `freqs`: grid.mode "original" uses the imported frequencies in order, otherwise the resample grid is used.
 * With grid.simplify (or the older mode "simplified", which means 1/48 octave) only the points needed to stay within
 * grid.epsilon dB (default 0.1) of the curve are kept, chosen from that grid plus the layer corners.
 * @param {{grid?: object, layers: object[], normalise?: {on: boolean, at: number}, original?: number[][]|null}} doc
 * @param {number[]} [freqs]
 * @returns {number[][]}
 */
export function evaluate(doc, freqs) {
  const grid = doc.grid ?? {};
  // Breakpoints only: the old mode "simplified" (1/48 candidates), or the grid.simplify switch on any resolution.
  const legacySimplified = grid.mode === "simplified";
  const simplified = !freqs && (legacySimplified || grid.simplify === true);
  if (!freqs) {
    // Trim (SPEC §3.5): the output covers only [lo, hi]. For the resample and simplified grids that is just the
    // grid range; for "original" the imported points outside it are dropped (and only when a trim is set).
    const [lo, hi] = effectiveRange(grid);
    const ranged = { ...grid, fmin: lo, fmax: hi };
    if (!(lo <= hi)) freqs = []; // an empty range (a trim past the other end of the grid) holds no points
    else if (grid.mode === "original" && doc.original) {
      const inTrim = (f) => (!Number.isFinite(grid.trimLow) || f >= grid.trimLow) && (!Number.isFinite(grid.trimHigh) || f <= grid.trimHigh);
      freqs = doc.original.map((p) => p[0]).filter(inTrim);
      if (freqs.length) {
        const [first, last] = originalSpan(doc.original);
        // Edits show up (SPEC §3.3): every point of a counted Points layer inside the imported range (and the trim) is a
        // row too, so a point added or moved off the imported frequencies is exported. An unedited import adds nothing.
        const extra = pointFrequencies(visibleLayers(doc)).filter((f) => f >= first && f <= last && inTrim(f)).map(round6);
        if (simplified) {
          // Breakpoints on the imported points also keep every layer corner inside the imported range, and the trim ends
          // (SPEC §3.4, §3.5), so the straight lines between the kept points can't cut a corner the layers put in.
          extra.push(...keyFrequencies(visibleLayers(doc)).filter((f) => f >= first && f <= last && inTrim(f)).map(round6));
          // a trim end only counts where there is imported data: a trim past the imported range doesn't widen the export
          for (const t of [grid.trimLow, grid.trimHigh]) if (Number.isFinite(t) && t >= first && t <= last) extra.push(round6(t));
        }
        // one row per 6-decimal frequency, the imported frequency winning over a corner that rounds to the same value
        const seen = new Set(freqs.map(round6));
        let added = false;
        for (const f of extra) if (!seen.has(f)) { seen.add(f); freqs.push(f); added = true; }
        if (added || simplified) freqs.sort((a, b) => a - b); // nothing added: the imported order is kept exactly
      }
    } else if (simplified) freqs = denseGrid({ ...doc, grid: ranged, layers: visibleLayers(doc) }, legacySimplified ? 48 : Number(grid.fraction ?? 3));
    else freqs = makeGrid(ranged);
  }
  // Each Points layer is put in frequency order once for this call (a private copy), not once per frequency.
  const layers = visibleLayers(doc).map((l) => (l.kind === "points" && Array.isArray(l.points) ? { ...l, points: sortedPoints(l.points) } : l));
  let out = freqs.map((f) => [f, totalDb(f, layers)]);
  const nm = doc.normalise;
  if (nm && nm.on) {
    const ref = totalDb(nm.at ?? 1000, layers);
    out = out.map(([f, g]) => [f, g - ref]);
  }
  if (simplified) {
    const eps = Number(grid.epsilon);
    const limit = eps >= 0.001 && eps <= 12 ? eps : DEFAULT_EPSILON;
    // Search with 1 µdB to spare so that rounding the output to 6 decimals can't push it past the limit.
    out = simplify(out, limit - 1e-6);
  }
  return out.map(([f, g]) => [f, round6(g)]);
}

/**
 * Each enabled layer's own contribution (the "ghost" of that layer) over the plot range, 20 Hz to 20 kHz on the
 * dense grid of SPEC §3.4 (so every layer corner is included). Inversion applies, normalise does not.
 * Layers that are switched off, or that fail to evaluate, are skipped.
 * @param {{layers: object[]}} doc
 * @returns {{id: string, index: number, kind: string, points: number[][]}[]} `index` is the layer's position in the list
 */
export function layerGhosts(doc) {
  let freqs;
  try {
    freqs = denseGrid({ grid: { fmin: 20, fmax: 20000 }, layers: visibleLayers(doc) });
  } catch {
    return []; // a layer too broken to list its corners: the export check reports it
  }
  const out = [];
  const shown = new Set(visibleLayers(doc));
  doc.layers.forEach((layer, index) => {
    if (!shown.has(layer)) return; // hidden by its group
    if (layer.on !== undefined && !layer.on) return;
    try {
      const points = freqs.map((f) => [f, layerDb(f, layer) + 0]);
      if (points.every((p) => Number.isFinite(p[1]))) out.push({ id: layer.id, index, kind: layer.kind, points });
    } catch {
      /* an invalid layer has no ghost; the export check reports it */
    }
  });
  return out;
}
