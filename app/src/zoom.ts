/**
 * The image viewer's geometry, as pure functions the gestures call on the UI
 * thread ("worklet") and node:test loads. Positions are relative to the
 * screen's centre; an image is drawn fitted (`fitSize`), then scaled about the
 * centre by `scale` and moved by a translation (x, y):
 * on screen = translation + scale × (point at scale 1).
 */

/** How far a pinch zooms in, and where a double tap lands. */
export const MAX_SCALE = 5;
export const DOUBLE_TAP_SCALE = 2.5;

export interface Size {
  width: number;
  height: number;
}

/** The image drawn whole inside the box, keeping its aspect ratio; the whole box while its size is unknown. */
export function fitSize(imageWidth: number, imageHeight: number, boxWidth: number, boxHeight: number): Size {
  "worklet";
  if (imageWidth <= 0 || imageHeight <= 0) return { width: boxWidth, height: boxHeight };
  const ratio = Math.min(boxWidth / imageWidth, boxHeight / imageHeight);
  return { width: imageWidth * ratio, height: imageHeight * ratio };
}

/** How far a fitted image at `scale` may move before an edge leaves the screen's edge: none along a side it does not fill. */
export function panBounds(fit: Size, scale: number, boxWidth: number, boxHeight: number): { x: number; y: number } {
  "worklet";
  return { x: Math.max(0, (fit.width * scale - boxWidth) / 2), y: Math.max(0, (fit.height * scale - boxHeight) / 2) };
}

export function clampPan(x: number, y: number, bounds: { x: number; y: number }): { x: number; y: number } {
  "worklet";
  return { x: Math.min(bounds.x, Math.max(-bounds.x, x)), y: Math.min(bounds.y, Math.max(-bounds.y, y)) };
}

/** The translation that keeps the point under the focus (fx, fy) in place as the scale goes from `from` to `to`. */
export function zoomAround(fx: number, fy: number, from: number, to: number, x: number, y: number): { x: number; y: number } {
  "worklet";
  const ratio = to / from;
  return { x: fx - (fx - x) * ratio, y: fy - (fy - y) * ratio };
}

/** A double tap at (fx, fy) on the image at `scale`: zoom in on that point, or back out when already zoomed. */
export function doubleTapTarget(fx: number, fy: number, scale: number, fit: Size, boxWidth: number, boxHeight: number): { scale: number; x: number; y: number } {
  "worklet";
  if (scale > 1.01) return { scale: 1, x: 0, y: 0 };
  const to = DOUBLE_TAP_SCALE;
  const at = clampPan(fx * (1 - to), fy * (1 - to), panBounds(fit, to, boxWidth, boxHeight));
  return { scale: to, x: at.x, y: at.y };
}

/**
 * Whether a downward drag closes the viewer: released far enough, or flicked.
 * `velocity` is projected (scroll deceleration, a snappy 0.99) onto the release
 * point, so a short fast flick commits and a flick back up cancels.
 */
export function dismissCommits(dy: number, velocity: number, boxHeight: number): boolean {
  "worklet";
  const projected = dy + ((velocity / 1000) * 0.99) / (1 - 0.99);
  return projected > Math.min(160, boxHeight * 0.2);
}

/** The page a horizontal swipe lands on, from where it would come to rest (`projectedDx`): the nearest, at most one away. */
export function pageTarget(index: number, count: number, projectedDx: number, pageWidth: number): number {
  "worklet";
  const step = Math.max(-1, Math.min(1, -Math.round(projectedDx / pageWidth)));
  return Math.max(0, Math.min(count - 1, index + step));
}
