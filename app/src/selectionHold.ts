/**
 * Whether the transcript holds still for a text selection. Android starts a
 * selection on a long press and keeps it after the finger lifts, and React
 * Native tells nothing about it; what the list does see is the finger. A
 * press held still for a long press holds the list. The hold ends when the
 * user is done with it: a tap (it dismisses the selection) or a scroll. A
 * long press with nothing to select (a resting finger) would hold it too, so
 * a hold nothing ends lets go after `HOLD_CAP_MS`.
 *
 * The selection's handles and its menu are windows of their own: touching
 * them does not reach the list and does not end the hold.
 */
export interface Hold {
  held: boolean;
  /** When it became held (a second long press renews it). */
  heldAt: number;
  /** The finger on the list, if one is down; `long` once it has been still for a long press. */
  press: { x: number; y: number; at: number; long: boolean } | null;
}

/** Android's default long-press timeout, when a selection starts. */
export const LONG_PRESS_MS = 400;
/** How far a finger may drift and still be a press (Android's touch slop is 8 dp). */
export const SLOP = 10;
export const HOLD_CAP_MS = 20_000;
export const IDLE: Hold = { held: false, heldAt: 0, press: null };

export function holdStart(state: Hold, x: number, y: number, at: number): Hold {
  return { ...state, press: { x, y, at, long: false } };
}

/** A finger that drifts past the slop scrolls: not a press, and the end of a hold. */
export function holdMove(state: Hold, x: number, y: number): Hold {
  const press = state.press;
  if (press === null || Math.hypot(x - press.x, y - press.y) <= SLOP) return state;
  return { held: false, heldAt: 0, press: null };
}

/** Time passing: a still press becomes long and holds the list; a hold past its cap lets go. */
export function holdTick(state: Hold, at: number): Hold {
  const press = state.press;
  if (press !== null && !press.long && at - press.at >= LONG_PRESS_MS) {
    return { held: true, heldAt: at, press: { ...press, long: true } };
  }
  if (state.held && press === null && at - state.heldAt >= HOLD_CAP_MS) return IDLE;
  return state;
}

/**
 * The list index the hold keeps in place (`maintainVisibleContentPosition.minIndexForVisible`): the
 * row the long press landed on. The native side counts mounted rows, and only the newest `rendered`
 * are mounted for sure (the list's initial render region); a row older than those is held through
 * the oldest of them, which stays put as well, as only the newest rows change while a turn runs.
 * A row that is gone holds the newest.
 */
export function holdAnchor(index: number, rendered: number): number {
  if (index < 0) return 0;
  return Math.min(index, rendered - 1);
}

/** The finger lifts: after a long press the hold stays; a short tap ends it. */
export function holdEnd(state: Hold): Hold {
  const press = state.press;
  if (press === null) return state;
  if (press.long) return { ...state, press: null };
  return { held: false, heldAt: 0, press: null };
}
