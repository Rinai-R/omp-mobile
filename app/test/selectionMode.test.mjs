import assert from "node:assert/strict";
import { test } from "node:test";
import { SELECT_HOLD_MS, nextSelecting } from "../src/selectionMode.ts";

const press = (version, heldMs) => ({ kind: "press", version, heldMs });
const tap = (heldMs) => ({ kind: "tap", heldMs });

test("a press held still for the long-press time puts that note into selection mode", () => {
  assert.equal(nextSelecting(null, press("0.9.2", SELECT_HOLD_MS)), "0.9.2");
  assert.equal(nextSelecting(null, press("0.9.2", 1_500)), "0.9.2");
});

test("a press shorter than the long-press time does not enter selection mode", () => {
  assert.equal(nextSelecting(null, press("0.9.2", SELECT_HOLD_MS - 1)), null);
  assert.equal(nextSelecting(null, press("0.9.2", 40)), null);
});

test("a long press on another note moves the selection to it", () => {
  assert.equal(nextSelecting("0.9.1", press("0.9.2", SELECT_HOLD_MS)), "0.9.2");
});

test("a short tap that no note took leaves selection mode", () => {
  assert.equal(nextSelecting("0.9.2", tap(40)), null);
});

test("a long press on the selected text selects words and keeps the selection", () => {
  assert.equal(nextSelecting("0.9.2", tap(SELECT_HOLD_MS)), "0.9.2");
  assert.equal(nextSelecting("0.9.2", tap(1_200)), "0.9.2");
});

test("scrolling leaves selection mode", () => {
  assert.equal(nextSelecting("0.9.2", { kind: "scroll" }), null);
});

test("closing the sheet leaves selection mode", () => {
  assert.equal(nextSelecting("0.9.2", { kind: "close" }), null);
});

test("scrolling or closing with nothing selected stays with nothing selected", () => {
  assert.equal(nextSelecting(null, { kind: "scroll" }), null);
  assert.equal(nextSelecting(null, { kind: "close" }), null);
});
