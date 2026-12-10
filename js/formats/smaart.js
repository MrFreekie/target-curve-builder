// Smaart .crv adapters: TF (read + write) and spectrum (read only).
// Pure module: no DOM access. Rules are in docs/SPEC.md §5 and §6.
import { round6, visibleLayers } from "../curve.js";
import { FILTERS, LAYER_LIMITS } from "../layers.js";
import { WEIGHTINGS, SHAPES } from "../eq.js";

/** Known header keys (lower case) in canonical order. */
export const KNOWN = ["line", "color", "show", "type", "tolerance", "usetolerance", "offset"];
const CANONICAL_KEY = {
  line: "Line", color: "Color", show: "Show", type: "Type",
  tolerance: "Tolerance", usetolerance: "UseTolerance", offset: "Offset",
};
const BANDS = [1, 3, 6, 12, 24, 48];

/** Format a number with 6 decimals and never "-0.000000". */
export function fmt6(x) {
  return round6(x).toFixed(6).replace(/^-0\.000000$/, "0.000000");
}

/** Convert a colour picker value "#rrggbb" to Smaart "ffrrggbb" (AARRGGBB, assumed). */
export function pickerToSmaart(hex) {
  return `ff${String(hex).replace(/^#/, "").toLowerCase()}`;
}

/** Convert Smaart "aarrggbb" to a colour picker value "#rrggbb". */
export function smaartToPicker(color) {
  return `#${String(color).toLowerCase().slice(-6)}`;
}

/** Remove characters Windows and macOS don't allow in file names. */
export function sanitiseFileName(name) {
  // A file name is never longer than 255 characters, and the trimming below is quadratic on very long input.
  let s = String(name ?? "").slice(0, 255).replace(/[\\/:*?"<>|\x00-\x1f]/g, "");
  const trimEnd = () => {
    let prev;
    do {
      prev = s;
      s = s.replace(/[\s.]+$/, "").replace(/\.(crv|txt)$/i, "");
    } while (s !== prev);
  };
  trimEnd();
  s = s.replace(/^[\s.]+/, "");
  trimEnd();
  return s;
}

/** Download file name for a document, or "" if the name is empty after sanitising. */
export function crvFileName(name) {
  return exportFileName(name, ".crv");
}

/** Download file name for a document with the given extension (e.g. ".txt"), or "" if the name is empty. */
export function exportFileName(name, ext) {
  const clean = sanitiseFileName(name);
  return clean ? `${clean}${ext}` : "";
}

/**
 * Parse the value of a known header key to a comparable form. Type is compared without case, as the reader decides
 * TF or spectrum, so an unchanged "Type: tf" line is written back as read (SPEC 5.3).
 */
export function parseValue(key, value) {
  const v = String(value).trim();
  if (key === "color") return v.toLowerCase();
  if (key === "type") return v.toUpperCase();
  return Number(v);
}

/** The canonical header line (without line ending) for a known key. */
function canonicalLine(key, value) {
  const k = CANONICAL_KEY[key];
  switch (key) {
    case "color": return `${k}:\t${String(value).toLowerCase()}`;
    case "type": return `${k}:\tTF`;
    case "tolerance":
    case "offset": return `${k}:\t${Number(value).toFixed(4)}`;
    default: return `${k}:\t${value}`;
  }
}

const PLAIN_NUMBER = /^[-+]?(\d+\.?\d*|\.\d+)([eE][-+]?\d+)?$/;
const COMMA_NUMBER = /^[-+]?\d+,\d+$/; // digits on both sides, so "100 ,0" (a space before a comma separator) is not mistaken for one

/**
 * Do the first two cells of a row (split on its other separators: tabs, spaces, semicolons) look like numbers written
 * with decimal commas, such as "20,5" and "-3,25"? Such a row must not be read with the comma as a column separator
 * (that would give 20 Hz and 5 dB). A row like "63,7" (one cell) is a comma-separated pair and is not matched.
 * @param {string} a
 * @param {string} b
 * @returns {boolean}
 */
export function isDecimalCommaPair(a, b) {
  const numeric = (s) => PLAIN_NUMBER.test(s) || COMMA_NUMBER.test(s);
  return numeric(a) && numeric(b) && (COMMA_NUMBER.test(a) || COMMA_NUMBER.test(b));
}

/** What to tell someone whose file uses decimal commas (the app doesn't convert locales). */
export const DECIMAL_COMMA_MESSAGE = "This file seems to use decimal commas (such as 20,5). Export it with full stops as the decimal mark (20.5) and import it again.";

/** Is this line a header line ("Key: value") rather than a data row? */
function isHeaderLine(line) {
  // Split at the first colon and test the key on its own. (One regex over the whole line backtracked
  // quadratically on a long run of spaces, which is a way to freeze the page with a crafted file.)
  const colon = line.indexOf(":");
  if (colon < 1) return false;
  return /^[A-Za-z][A-Za-z0-9_ ]*$/.test(line.slice(0, colon).trimEnd());
}

/**
 * Lenient reader shared by both Smaart adapters.
 * Keeps raw header text so an unchanged import can be written back byte for byte.
 * @param {string} text
 * @returns {{props: object, points: number[][], extraHeader: string[], lineEnding: string,
 *            trailingNewline: boolean, warnings: string[], kind: "tf"|"spectrum", decimalCommas: number}}
 *   `decimalCommas` counts the data rows skipped because they use decimal commas.
 */
export function readCrv(text) {
  const warnings = [];
  let bom = false;
  if (text.charCodeAt(0) === 0xfeff) { bom = true; text = text.slice(1); }
  // CRLF, LF, a mix of the two, or lone CR (old Mac files). CRLF and LF files keep their endings on export; a file
  // with lone CR endings is written back with CRLF, the Smaart default (a saved document holds only CRLF or LF).
  const lineEnding = text.includes("\r\n") || (text.includes("\r") && !text.includes("\n")) ? "\r\n" : "\n";
  const trailingNewline = /[\r\n]$/.test(text);
  const lines = text.split(/\r\n|\r|\n/);
  if (trailingNewline) lines.pop();

  const rawHeader = [];
  let i = 0;
  for (; i < lines.length; i++) {
    const line = lines[i];
    if (line.trim() === "") { i++; break; }
    if (!isHeaderLine(line)) break;
    const idx = line.indexOf(":");
    rawHeader.push({ key: line.slice(0, idx).trim().toLowerCase(), value: line.slice(idx + 1).trim(), raw: line });
  }

  const points = [];
  let skipped = 0;
  let decimalCommas = 0;
  for (; i < lines.length; i++) {
    const line = lines[i].trim();
    if (!line) continue;
    const cells = line.split(/[\t ]+/);
    if (cells.length >= 2 && isDecimalCommaPair(cells[0], cells[1])) { skipped++; decimalCommas++; continue; } // "20,5<TAB>-3,25"
    const parts = line.split(/[\t ,]+/);
    const f = Number(parts[0]);
    const g = Number(parts[1]);
    if (parts.length >= 2 && parts[0] !== "" && parts[1] !== "" && Number.isFinite(f) && Number.isFinite(g)) {
      points.push([f, g]);
    } else skipped++;
  }
  if (skipped) {
    const commas = !decimalCommas ? "" : ` (${decimalCommas === skipped ? (skipped === 1 ? "it seems" : "they seem") : `${decimalCommas} seem`} to use decimal commas, such as 20,5: export the file with full stops as the decimal mark)`;
    warnings.push(`Skipped ${skipped} data row${skipped === 1 ? "" : "s"} that could not be read${commas}.`);
  }

  const found = {};
  const extraHeader = [];
  for (const h of rawHeader) {
    if (KNOWN.includes(h.key)) found[h.key] = h.value;
    else extraHeader.push(h.raw);
  }
  const bandLine = rawHeader.find((h) => h.key === "band");
  const type = found.type ?? null;
  const kind = type !== null && type.toUpperCase() === "TF" ? "tf" : "spectrum";
  const numOr = (k, d) => (found[k] !== undefined && Number.isFinite(Number(found[k])) ? Number(found[k]) : d);

  const props = {
    line: numOr("line", 2),
    color: (found.color ?? "ffff0000").toLowerCase(),
    show: numOr("show", 1),
    tolerance: numOr("tolerance", 3),
    useTolerance: numOr("usetolerance", 0),
    offset: found.offset !== undefined && Number.isFinite(Number(found.offset)) ? Number(found.offset) : null,
    band: bandLine && Number.isFinite(Number(bandLine.value)) ? Number(bandLine.value) : null,
    extraHeader,
    lineEnding,
    trailingNewline,
    bom,
    rawHeader: rawHeader.map((h) => ({ key: h.key, raw: h.raw, parsed: KNOWN.includes(h.key) ? parseValue(h.key, h.value) : null })),
  };
  // "band" is unknown to the TF writer but is kept in rawHeader/extraHeader for spectrum files.
  return { props, points, extraHeader, lineEnding, trailingNewline, warnings, kind, decimalCommas };
}

/**
 * Current value of a known property from doc.props, in the same form as parseValue().
 * Type is always TF on output.
 */
function currentValue(key, props) {
  switch (key) {
    case "line": return Number(props.line ?? 2);
    case "color": return String(props.color ?? "ffff0000").toLowerCase();
    case "show": return Number(props.show ?? 1);
    case "type": return "TF";
    case "tolerance": return Number(props.tolerance ?? 0);
    case "usetolerance": return Number(props.useTolerance ?? 0);
    case "offset": return props.offset === null || props.offset === undefined ? null : Number(props.offset);
    default: return null;
  }
}

/**
 * Build the header lines. Unchanged imported lines are written back as read; changed or new
 * known properties use the canonical format; unknown lines are kept in place.
 */
function buildHeader(props) {
  const out = [];
  const written = new Set();
  const raw = Array.isArray(props.rawHeader) ? props.rawHeader : [];
  for (const h of raw) {
    if (!KNOWN.includes(h.key)) {
      if (h.key === "band") continue; // spectrum-only key: dropped because the output is TF
      out.push(h.raw);
      continue;
    }
    if (written.has(h.key)) continue;
    written.add(h.key);
    const now = currentValue(h.key, props);
    if (h.key === "offset" && now === null) continue; // offset cleared by the user
    out.push(now === h.parsed ? h.raw : canonicalLine(h.key, now));
  }
  // Known properties not in the original header: canonical lines at the end
  // ("Type: TF" is added here if the original had none).
  for (const key of KNOWN) {
    if (written.has(key)) continue;
    const now = currentValue(key, props);
    if (key === "offset" && now === null) continue;
    out.push(canonicalLine(key, now));
  }
  return out;
}

/**
 * Write a Smaart TF curve.
 * @param {{props: object}} doc
 * @param {number[][]} points [[hz, db], ...]
 * @returns {string}
 */
export function writeTf(doc, points) {
  const props = doc.props ?? {};
  const nl = props.lineEnding ?? "\r\n";
  const header = buildHeader(props);
  const rows = points.map(([f, g]) => `${fmt6(f)}\t${fmt6(g)}`);
  const trailing = props.trailingNewline === false ? "" : nl;
  return (props.bom ? "﻿" : "") + header.join(nl) + nl + nl + rows.join(nl) + (rows.length ? trailing : "");
}

/**
 * Every number a writer prints must stay below this size. toFixed() switches to exponent notation ("1e+21") at 1e21, and
 * Smaart (and the other readers) would not read that as the number; 1e15 also keeps 6 decimals meaningful.
 */
export const MAX_WRITABLE = 1e15;

/** Can this finite number be written as a plain decimal? */
const writable = (x) => Math.abs(x) < MAX_WRITABLE;

/**
 * Check a document and its output points. Export is blocked while any error is returned.
 * @returns {{level: "error"|"warn", message: string}[]}
 */
export function validateTf(doc, points) {
  const out = [];
  const err = (message) => out.push({ level: "error", message });
  const props = doc.props ?? {};

  if (points.length < 2) err("A curve needs at least 2 points.");
  let bad = false;
  for (const [f, g] of points) {
    if (!Number.isFinite(f) || !Number.isFinite(g)) { err("A point has a value that is not a number."); bad = true; break; }
    if (!writable(f) || !writable(g)) {
      err(`A point (${f} Hz, ${g} dB) is too large to write as a plain number. Check the layers for an extreme gain, slope or point.`);
      bad = true;
      break;
    }
  }
  if (!bad) {
    if (points.some(([f]) => f <= 0)) err("Frequencies must be greater than 0 Hz.");
    for (let i = 1; i < points.length; i++) {
      if (points[i][0] === points[i - 1][0]) { err(`Duplicate frequency ${points[i][0]} Hz.`); break; }
      if (points[i][0] < points[i - 1][0]) { err("Frequencies must be in ascending order."); break; }
    }
  }
  const line = Number(props.line ?? 2);
  if (!Number.isInteger(line) || line < 1 || line > 5) err("Line width must be a whole number from 1 to 5.");
  const show = Number(props.show ?? 1);
  if (show !== 0 && show !== 1) err("Show must be 0 or 1.");
  if (!/^[0-9a-fA-F]{8}$/.test(String(props.color ?? "ffff0000"))) err("Colour must be 8 hex digits.");
  if (!Number.isFinite(Number(props.tolerance ?? 0))) err("Tolerance must be a number.");
  else if (!writable(Number(props.tolerance ?? 0))) err("Tolerance is too large to write.");
  if (props.offset !== null && props.offset !== undefined && !Number.isFinite(Number(props.offset))) err("Offset must be a number.");
  else if (props.offset !== null && props.offset !== undefined && !writable(Number(props.offset))) err("Offset is too large to write.");
  if (!crvFileName(props.name)) err("Give the curve a file name.");

  for (const layer of visibleLayers({ layers: doc.layers ?? [], groups: doc.groups })) {
    if ((layer.kind === "hpf" || layer.kind === "lpf" || layer.kind === "subBoost" || layer.kind === "hiShelf") && layer.on !== false) {
      const filter = Object.hasOwn(FILTERS, layer.type) ? FILTERS[layer.type] : undefined;
      const label = { subBoost: "Low shelf", hiShelf: "High shelf" }[layer.kind] ?? layer.kind.toUpperCase();
      if (!filter) err(`${label}: unknown filter type "${layer.type}".`);
      else if ((layer.kind === "subBoost" || layer.kind === "hiShelf") && filter.shelfSafe === false) {
        err(`${label}: ${filter.label} can't be used for a shelf (its passband ripples). Use Butterworth, Linkwitz-Riley or Bessel.`);
      } else if (!filter.allowedSlopes.includes(Number(layer.slope))) {
        err(`${label}: ${filter.label} allows ${filter.allowedSlopes.join(", ")} dB/oct (got ${layer.slope}).`);
      }
      if (!(Number(layer.fc) > 0)) err(`${label}: corner frequency must be greater than 0 Hz.`);
    }
    if (layer.kind === "weighting" && layer.on !== false && !(typeof layer.curve === "string" && Object.hasOwn(WEIGHTINGS, layer.curve))) {
      err(`Weighting: unknown curve "${layer.curve}".`);
    }
    if (layer.kind === "mesa" && layer.on !== false) {
      const [wlo, whi] = LAYER_LIMITS.width;
      if (!(Number(layer.fLow) > 0 && Number(layer.fHigh) > 0)) err("Mesa: frequencies must be greater than 0 Hz.");
      else if (!(Number(layer.fLow) < Number(layer.fHigh))) err("Mesa: the lower frequency must be below the upper frequency.");
      for (const [key, label] of [["wLow", "lower"], ["wHigh", "upper"]]) {
        if (!(Number(layer[key]) >= wlo && Number(layer[key]) <= whi)) err(`Mesa: ${label} width must be between ${wlo} and ${whi} octaves.`);
      }
      if (!(Math.abs(Number(layer.db)) <= LAYER_LIMITS.db[1])) err(`Mesa: gain must be between ${LAYER_LIMITS.db[0]} and +${LAYER_LIMITS.db[1]} dB.`);
    }
    if (layer.kind === "shape" && layer.on !== false) {
      if (!(typeof layer.shape === "string" && Object.hasOwn(SHAPES, layer.shape))) err(`Shape: unknown shape "${layer.shape}".`);
      if (!(Number(layer.fc) > 0)) err("Shape: centre frequency must be greater than 0 Hz.");
      const [wlo, whi] = LAYER_LIMITS.width;
      if (!(Number(layer.width) >= wlo && Number(layer.width) <= whi)) err(`Shape: width must be between ${wlo} and ${whi} octaves.`);
      if (!(Math.abs(Number(layer.db)) <= LAYER_LIMITS.db[1])) err(`Shape: height must be between ${LAYER_LIMITS.db[0]} and +${LAYER_LIMITS.db[1]} dB.`);
      if (layer.count !== undefined && !(Number(layer.count) >= LAYER_LIMITS.count[0] && Number(layer.count) <= LAYER_LIMITS.count[1])) {
        err(`Shape: cycles or steps must be between ${LAYER_LIMITS.count[0]} and ${LAYER_LIMITS.count[1]}.`);
      }
      if (layer.shape === "trapezoid" && !(Number(layer.flat ?? 0.5) >= LAYER_LIMITS.flat[0] && Number(layer.flat ?? 0.5) <= LAYER_LIMITS.flat[1])) {
        err(`Shape: flat top must be between ${LAYER_LIMITS.flat[0]} and ${LAYER_LIMITS.flat[1]}.`);
      }
    }
    const extra = { bell: ["Bell", "q", LAYER_LIMITS.q], hill: ["Hill", "width", LAYER_LIMITS.width], rHpf: ["Resonant HPF", "q", LAYER_LIMITS.resonantQ], rLpf: ["Resonant LPF", "q", LAYER_LIMITS.resonantQ] }[layer.kind];
    if (extra && layer.on !== false) {
      const [name, key, [lo, hi]] = extra;
      if (!(Number(layer.fc) > 0)) err(`${name}: frequency must be greater than 0 Hz.`);
      if (!(Number(layer[key]) >= lo && Number(layer[key]) <= hi)) err(`${name}: ${key === "q" ? "Q" : key} must be between ${lo} and ${hi}.`);
      if (layer.db !== undefined && !(Math.abs(Number(layer.db)) <= LAYER_LIMITS.db[1])) err(`${name}: gain must be between ${LAYER_LIMITS.db[0]} and +${LAYER_LIMITS.db[1]} dB.`);
    }
  }
  return out;
}

/** Smaart transfer-function target curve adapter. */
export const smaartTf = {
  id: "smaart-tf",
  label: "Smaart TF target (.crv)",
  ext: ".crv",
  mime: "application/octet-stream",
  canExport: true,
  detect(text) {
    const r = readCrv(text);
    return r.kind === "tf" && r.points.length ? 1 : 0;
  },
  read(text) {
    const { kind, ...rest } = readCrv(text);
    return rest;
  },
  write: writeTf,
  validate: validateTf,
};

/** Smaart spectrum target curve adapter (read only in v1). */
export const smaartSpectrum = {
  id: "smaart-spectrum",
  label: "Smaart spectrum target (.crv)",
  ext: ".crv",
  canExport: false,
  detect(text) {
    const r = readCrv(text);
    // A .crv always has a header; text with none (for example a Smaart ASCII trace) isn't one.
    if (r.kind !== "spectrum" || !r.points.length || !r.props.rawHeader.length) return 0;
    return r.props.band !== null && BANDS.includes(r.props.band) ? 1 : 0.5;
  },
  read(text) {
    const { kind, ...rest } = readCrv(text);
    if (rest.props.band === null) rest.warnings.push("No Band line found: treating this as a spectrum curve.");
    return rest;
  },
  write() {
    throw new Error("Spectrum export arrives in a later version.");
  },
  validate() {
    return [{ level: "error", message: "Spectrum curve: export as Spectrum arrives in a later version." }];
  },
};
