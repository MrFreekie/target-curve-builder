import { test } from "node:test";
import assert from "node:assert/strict";
import { stepFrequency } from "../js/curve.js";

const near = (a, b) => assert.ok(Math.abs(a / b - 1) < 1e-6, `got ${a}, want ${b}`);
const RANGE = [20, 20000];

test("a step is 1/24 octave from a frequency on the grid, and to the next grid frequency from one between", () => {
  near(stepFrequency(1000, 1, [], RANGE), 1000 * 2 ** (1 / 24));
  near(stepFrequency(1000, -1, [], RANGE), 1000 * 2 ** (-1 / 24));
  near(stepFrequency(1005, -1, [], RANGE), 1000);
  near(stepFrequency(1005, 1, [], RANGE), 1000 * 2 ** (1 / 24));
});

test("24 steps up are exactly an octave, and 24 back return to the start, despite rounding", () => {
  let f = 1000;
  for (let i = 0; i < 24; i++) f = stepFrequency(f, 1, [], RANGE);
  assert.equal(f, 2000);
  for (let i = 0; i < 24; i++) f = stepFrequency(f, -1, [], RANGE);
  assert.equal(f, 1000);
});

test("a frequency another point already has is stepped over", () => {
  const next = stepFrequency(1000, 1, [], RANGE);
  near(stepFrequency(1000, 1, [next], RANGE), 1000 * 2 ** (2 / 24));
});

test("steps stop at the ends of the range, and stay put when the end is taken", () => {
  assert.equal(stepFrequency(20.1, -1, [], RANGE), 20);
  assert.equal(stepFrequency(20, -1, [], RANGE), 20);
  assert.equal(stepFrequency(19900, 1, [], RANGE), 20000);
  assert.equal(stepFrequency(20.1, -1, [20], RANGE), 20.1);
});
