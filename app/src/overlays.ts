/**
 * Which overlay a screen reader sees: the last opened of those still up
 * (`modal`). One leaving takes no touches and hides nothing. Undefined when
 * none is up: the app is all there is.
 */
export function modalTop(overlays: readonly { key: string; modal: boolean }[]): string | undefined {
  for (let at = overlays.length - 1; at >= 0; at -= 1) {
    const overlay = overlays[at];
    if (overlay?.modal === true) return overlay.key;
  }
  return undefined;
}
