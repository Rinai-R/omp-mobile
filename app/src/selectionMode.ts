/**
 * Which release note the update sheet has in selection mode: its text can be
 * selected and copied in part. At most one at a time; null when none.
 */
export type Selecting = string | null;

/** How long a press must stay still to put a note into selection mode (Android's long-press time). */
export const SELECT_HOLD_MS = 500;

export type SelectionEvent =
  /** A finger lifted from a note after `heldMs` on it. A scroll never reports one: the scroll view takes the press first. */
  | { kind: "press"; version: string; heldMs: number }
  /** A press that no note took (the spacing, the releases link), lifted after `heldMs`. A long one selected words in the text; a short one ends the selection. */
  | { kind: "tap"; heldMs: number }
  /** The sheet's content began to scroll. */
  | { kind: "scroll" }
  /** The sheet is closing. */
  | { kind: "close" };

/**
 * The next selection mode. A still long press on a note selects it (a second
 * long press on another moves the selection); a shorter press, a scroll, or
 * closing the sheet leaves it.
 */
export function nextSelecting(current: Selecting, event: SelectionEvent): Selecting {
  switch (event.kind) {
    case "press":
      return event.heldMs >= SELECT_HOLD_MS ? event.version : null;
    case "tap":
      // Android turns a long press on selected text into a word selection; it is not a tap.
      return event.heldMs >= SELECT_HOLD_MS ? current : null;
    case "scroll":
    case "close":
      return null;
  }
}
