import assert from "node:assert/strict";
import { test } from "node:test";
import { foldClipped, foldInitial, foldLanded, foldMounted, foldTo, pinOffset } from "../src/fold.ts";

test("a body closed by a tap stays on screen, clipped, until it has folded away", () => {
  const closing = foldTo("open", false);
  assert.equal(closing, "closing");
  assert.equal(foldMounted(closing), true);
  assert.equal(foldClipped(closing), true);
  const closed = foldLanded(closing, false);
  assert.equal(closed, "closed");
  assert.equal(foldMounted(closed), false);
});

test("a body opened by a tap starts clipped (from no height), not at its full height", () => {
  const opening = foldTo("closed", true);
  assert.equal(opening, "opening");
  assert.equal(foldMounted(opening), true);
  assert.equal(foldClipped(opening), true);
  const open = foldLanded(opening, true);
  assert.equal(open, "open");
  // At rest it is in the row's flow: text streaming into it grows it.
  assert.equal(foldClipped(open), false);
});

test("a second tap reverses the fold mid-flight, and the first motion's landing is ignored", () => {
  assert.equal(foldTo("opening", false), "closing");
  assert.equal(foldTo("closing", true), "opening");
  // The open motion was cut short by a close: its late landing must not pop the body open.
  assert.equal(foldLanded("closing", true), "closing");
  assert.equal(foldLanded("opening", false), "opening");
});

test("what a row shows as it mounts is there at once, with no motion", () => {
  assert.equal(foldInitial(true), "open");
  assert.equal(foldInitial(false), "closed");
  assert.equal(foldClipped(foldInitial(true)), false);
  assert.equal(foldMounted(foldInitial(false)), false);
  // Asking for what it already is changes nothing.
  assert.equal(foldTo("open", true), "open");
  assert.equal(foldTo("closed", false), "closed");
});

test("the list moves by the height a tapped row gained since the tap, never past its newest end", () => {
  // Opening: 0 → 120 tall from offset 300.
  assert.equal(pinOffset(300, 0, 0), 300);
  assert.equal(pinOffset(300, 0, 45), 345);
  assert.equal(pinOffset(300, 0, 120), 420);
  // Turned around at 80 tall: closing gives the height back from where it was.
  assert.equal(pinOffset(380, 80, 20), 320);
  // Near the newest end the list stops there.
  assert.equal(pinOffset(10, 120, 0), 0);
});
