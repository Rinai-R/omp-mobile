import assert from "node:assert/strict";
import { test } from "node:test";
import { glyphColors, gradientAt } from "../src/aurora.ts";

const AURORA = ["#f84fcc", "#9362f4", "#00dbe4"];

test("the aurora runs magenta, through violet at its middle, to cyan", () => {
  assert.equal(gradientAt(AURORA, 0), "#f84fcc");
  assert.equal(gradientAt(AURORA, 0.5), "#9362f4");
  assert.equal(gradientAt(AURORA, 1), "#00dbe4");
  assert.equal(gradientAt(AURORA, 0.25), "#c659e0");
  // Out of range clamps to the ends.
  assert.equal(gradientAt(AURORA, -1), "#f84fcc");
  assert.equal(gradientAt(AURORA, 2), "#00dbe4");
});

test("a running label takes the gradient glyph by glyph, first glyph magenta, last cyan", () => {
  assert.deepEqual(glyphColors("运行中", AURORA), ["#f84fcc", "#9362f4", "#00dbe4"]);
  assert.equal(glyphColors("running", AURORA).length, 7);
  assert.deepEqual(glyphColors("x", AURORA), ["#9362f4"]);
});
