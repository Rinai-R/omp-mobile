/** How long a press must stay still to count as a long press that copies. */
export const COPY_HOLD_MS = 500;

/**
 * Whether a press copies, decided on release. Copying waits for the release
 * and not for the hold: a finger held still and then moved is a scroll, and a
 * scroll ends the press before any release (the scroll view takes it), so the
 * press never reports one. Copying at the hold would copy in the middle of a
 * slow drag. A native text selection starts from the hold alone, which is why
 * the release notes are not selectable.
 */
export function copiesOnRelease(pressedAt: number, releasedAt: number): boolean {
  return releasedAt - pressedAt >= COPY_HOLD_MS;
}
