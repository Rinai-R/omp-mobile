import assert from "node:assert/strict";
import { test } from "node:test";
import { HOLD_CAP_MS, IDLE, LONG_PRESS_MS, holdAnchor, holdEnd, holdMove, holdStart, holdTick } from "../src/selectionHold.ts";

function longPress(at = 1_000) {
  let state = holdStart(IDLE, 200, 600, at);
  state = holdMove(state, 203, 598);
  state = holdTick(state, at + LONG_PRESS_MS);
  return holdEnd(state);
}

test("a press held still for a long press holds the list, and it stays held after the finger lifts", () => {
  let state = holdStart(IDLE, 200, 600, 1_000);
  state = holdTick(state, 1_000 + LONG_PRESS_MS - 1);
  assert.equal(state.held, false);
  state = holdMove(state, 204, 603);
  state = holdTick(state, 1_000 + LONG_PRESS_MS);
  assert.equal(state.held, true);
  // The selection outlives the finger: the list stays as it is until the user is done.
  state = holdEnd(state);
  assert.equal(state.held, true);
});

test("a scroll or a tap is not a hold", () => {
  let drag = holdStart(IDLE, 200, 600, 1_000);
  drag = holdMove(drag, 200, 640);
  drag = holdTick(drag, 1_000 + LONG_PRESS_MS);
  assert.equal(drag.held, false);

  let tap = holdStart(IDLE, 200, 600, 1_000);
  tap = holdEnd(tap);
  tap = holdTick(tap, 1_000 + LONG_PRESS_MS);
  assert.equal(tap.held, false);
});

test("a tap that dismisses the selection, or a scroll, lets the list go", () => {
  let tapped = holdStart(longPress(), 500, 300, 5_000);
  // Still held while that finger is down: it may become a new long press.
  assert.equal(tapped.held, true);
  tapped = holdEnd(tapped);
  assert.equal(tapped.held, false);

  let scrolled = holdStart(longPress(), 500, 300, 5_000);
  scrolled = holdMove(scrolled, 500, 360);
  assert.equal(scrolled.held, false);
});

test("a second long press keeps the list held", () => {
  let state = holdStart(longPress(), 300, 900, 5_000);
  state = holdTick(state, 5_000 + LONG_PRESS_MS);
  state = holdEnd(state);
  assert.equal(state.held, true);
});

test("a hold that nothing ends lets go after its cap, so a resting finger cannot stop the transcript for good", () => {
  const state = longPress(1_000);
  assert.equal(holdTick(state, 1_000 + LONG_PRESS_MS + HOLD_CAP_MS - 1).held, true);
  assert.equal(holdTick(state, 1_000 + LONG_PRESS_MS + HOLD_CAP_MS).held, false);
});

test("the list holds the row the long press landed on, within the rows it always keeps mounted", () => {
  assert.equal(holdAnchor(3, 14), 3);
  assert.equal(holdAnchor(0, 14), 0);
  // Older than the always-mounted rows: held through the oldest of them.
  assert.equal(holdAnchor(40, 14), 13);
  // The row is gone (the list changed under the hold): the newest.
  assert.equal(holdAnchor(-1, 14), 0);
});

test("a move or a lift without a finger down changes nothing", () => {
  const held = longPress(1_000);
  // A move the list hears after the selection's own handle took the finger.
  assert.deepEqual(holdMove(held, 900, 100), held);
  assert.deepEqual(holdEnd(held), held);
});

test("a long press holds once: time passing with the finger still down does not renew it", () => {
  let state = holdStart(IDLE, 200, 600, 1_000);
  state = holdTick(state, 1_000 + LONG_PRESS_MS);
  const heldAt = state.heldAt;
  state = holdTick(state, 1_000 + LONG_PRESS_MS + 5_000);
  assert.equal(state.heldAt, heldAt);
});

test("the cap waits while a finger is down: a hold being pressed on again is not dropped under it", () => {
  let state = holdStart(longPress(1_000), 300, 900, 2_000);
  // The new press turns long first (a second selection), then the old hold's cap passes: still held.
  state = holdTick(state, 2_000 + LONG_PRESS_MS);
  const renewed = state.heldAt;
  state = holdTick(state, 1_000 + LONG_PRESS_MS + HOLD_CAP_MS + 1);
  assert.equal(state.held, true);
  assert.equal(state.heldAt, renewed);
  // A finger resting since before the cap, still short of a long press, keeps the hold too.
  let resting = longPress(1_000);
  resting = holdStart(resting, 300, 900, 1_000 + LONG_PRESS_MS + HOLD_CAP_MS - 10);
  resting = holdTick({ ...resting, press: { ...resting.press, long: true } }, 1_000 + LONG_PRESS_MS + HOLD_CAP_MS + 1);
  assert.equal(resting.held, true);
});
