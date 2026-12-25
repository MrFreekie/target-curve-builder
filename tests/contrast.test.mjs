// The colours in css/app.css: control outlines, text and the focus ring stand out enough in both themes (WCAG 2.2: 3:1 for
// the edge of a control, 4.5:1 for text).
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const css = readFileSync("css/app.css", "utf8");
const tokens = (selector) => {
  const at = css.indexOf(`${selector} {`);
  assert.ok(at >= 0, selector);
  return Object.fromEntries([...css.slice(at, css.indexOf("}", at)).matchAll(/--([\w-]+):\s*(#[0-9a-f]{6})/g)].map((m) => [m[1], m[2]]));
};
const themes = { dark: tokens(":root"), "light (chosen)": tokens(':root[data-theme="light"]'), "light (auto)": tokens(':root:not([data-theme="dark"])') };

const luminance = (hex) => {
  const [r, g, b] = [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255).map((c) => (c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4));
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
};
const contrast = (a, b) => {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return (hi + 0.05) / (lo + 0.05);
};

for (const [name, t] of Object.entries(themes)) {
  test(`${name}: control outlines are at least 3:1 against the page, the panels and their own fill`, () => {
    assert.ok(t.control, "a --control colour");
    for (const bg of ["bg", "panel", "panel2"]) assert.ok(contrast(t.control, t[bg]) >= 3, `--control on --${bg}: ${contrast(t.control, t[bg]).toFixed(2)}`);
  });
  test(`${name}: the focus ring is at least 3:1 and text at least 4.5:1`, () => {
    for (const bg of ["bg", "panel", "panel2"]) {
      assert.ok(contrast(t.focus, t[bg]) >= 3, `--focus on --${bg}: ${contrast(t.focus, t[bg]).toFixed(2)}`);
      for (const text of ["text", "muted"]) assert.ok(contrast(t[text], t[bg]) >= 4.5, `--${text} on --${bg}: ${contrast(t[text], t[bg]).toFixed(2)}`);
    }
  });
}

test("the two light themes (chosen, and followed from the system) are the same colours", () => {
  assert.deepEqual(themes["light (auto)"], themes["light (chosen)"]);
});

test("buttons, lists, boxes and the colour box use the control outline", () => {
  for (const rule of ['button, select, input[type="text"] { font', 'input[type="color"] {', "a.bmc {"]) {
    const at = css.indexOf(rule);
    assert.ok(at >= 0, rule);
    assert.match(css.slice(at, css.indexOf("}", at)), /border: 1px solid var\(--control\)/, rule);
  }
});
