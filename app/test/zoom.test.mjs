import assert from "node:assert/strict";
import { test } from "node:test";
import { DOUBLE_TAP_SCALE, MAX_SCALE, clampPan, dismissCommits, doubleTapTarget, fitSize, pageTarget, panBounds, zoomAround } from "../src/zoom.ts";

const near = (actual, expected, message) => assert.ok(Math.abs(actual - expected) < 1e-9, `${message ?? ""} ${actual} ≠ ${expected}`);

test("an image fits the screen whole, keeping its aspect ratio", () => {
  assert.deepEqual(fitSize(4000, 3000, 400, 800), { width: 400, height: 300 }, "landscape: as wide as the screen");
  assert.deepEqual(fitSize(1000, 4000, 400, 800), { width: 200, height: 800 }, "tall: as high as the screen");
  assert.deepEqual(fitSize(0, 0, 400, 800), { width: 400, height: 800 }, "unknown size: the whole box");
});

test("a zoomed image pans only as far as its edges reach the screen's", () => {
  assert.deepEqual(panBounds({ width: 400, height: 300 }, 1, 400, 800), { x: 0, y: 0 });
  assert.deepEqual(panBounds({ width: 200, height: 800 }, 1, 400, 800), { x: 0, y: 0 }, "narrower than the screen: no sideways room, not a negative one");
  assert.deepEqual(panBounds({ width: 400, height: 300 }, 2, 400, 800), { x: 200, y: 0 }, "300 × 2 is still shorter than the screen");
  assert.deepEqual(panBounds({ width: 400, height: 300 }, 4, 400, 800), { x: 600, y: 200 });
  assert.deepEqual(clampPan(900, -900, { x: 600, y: 200 }), { x: 600, y: -200 });
});

test("pinching keeps the point under the fingers where it is", () => {
  // Content point under the focus (relative to the centre) before: (f - t) / s.
  const focus = { x: 100, y: -50 };
  const start = { scale: 1.5, x: 20, y: 10 };
  const next = zoomAround(focus.x, focus.y, start.scale, 3, start.x, start.y);
  near((focus.x - next.x) / 3, (focus.x - start.x) / start.scale, "x");
  near((focus.y - next.y) / 3, (focus.y - start.y) / start.scale, "y");
});

test("a double tap zooms in on the tapped point, and out again when zoomed", () => {
  const fit = { width: 400, height: 300 };
  const into = doubleTapTarget(100, -40, 1, fit, 400, 800);
  assert.equal(into.scale, DOUBLE_TAP_SCALE);
  near(into.x, -100 * (DOUBLE_TAP_SCALE - 1), "the tapped point stays put");
  near(into.y, 0, "no room to pan vertically at this scale: centred");
  const edge = doubleTapTarget(200, 0, 1, fit, 400, 800);
  assert.equal(edge.x, -panBounds(fit, DOUBLE_TAP_SCALE, 400, 800).x, "clamped: no empty band beside the image");
  assert.deepEqual(doubleTapTarget(10, 10, 2, fit, 400, 800), { scale: 1, x: 0, y: 0 });
  assert.ok(MAX_SCALE > DOUBLE_TAP_SCALE);
});

test("a downward drag closes by distance or by a flick, not by a nudge or an upward drag", () => {
  assert.equal(dismissCommits(200, 0, 800), true, "far enough");
  assert.equal(dismissCommits(30, 0, 800), false, "a nudge springs back");
  assert.equal(dismissCommits(30, 1600, 800), true, "a short flick still closes");
  assert.equal(dismissCommits(200, -1200, 800), false, "flung back up: stays");
  assert.equal(dismissCommits(-300, 0, 800), false);
});

test("a horizontal swipe pages by its projected end, one image at a time", () => {
  assert.equal(pageTarget(1, 3, -50, 400), 1, "short: back to the same image");
  assert.equal(pageTarget(1, 3, -250, 400), 2, "past half: the next");
  assert.equal(pageTarget(1, 3, 250, 400), 0, "the previous");
  assert.equal(pageTarget(0, 3, -2000, 400), 1, "a hard fling still moves one");
  assert.equal(pageTarget(2, 3, -400, 400), 2, "nothing after the last");
  assert.equal(pageTarget(0, 1, 400, 400), 0);
});
