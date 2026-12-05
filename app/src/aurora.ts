/**
 * The aurora (magenta → violet → cyan) at a point along it, for text that
 * takes the gradient glyph by glyph: React Native text has no gradient fill,
 * and a mask would draw the whole label offscreen again on every frame of a
 * moving highlight.
 */

function channels(hex: string): [number, number, number] {
  const value = hex.replace("#", "").slice(0, 6);
  return [0, 2, 4].map((at) => parseInt(value.slice(at, at + 2), 16)) as [number, number, number];
}

function mix(from: string, to: string, t: number): string {
  const a = channels(from);
  const b = channels(to);
  return `#${a.map((value, i) => Math.round(value + ((b[i] ?? value) - value) * t).toString(16).padStart(2, "0")).join("")}`;
}

/** The colour at `t` (0 the first stop, 1 the last) of a gradient through `stops`, evenly spaced. */
export function gradientAt(stops: readonly string[], t: number): string {
  if (stops.length === 0) return "#000000";
  if (stops.length === 1) return stops[0] as string;
  const clamped = Math.min(1, Math.max(0, t));
  const span = clamped * (stops.length - 1);
  const at = Math.min(stops.length - 2, Math.floor(span));
  return mix(stops[at] as string, stops[at + 1] as string, span - at);
}

/** One colour per glyph of `text`, the gradient laid across the label from its first glyph to its last. */
export function glyphColors(text: string, stops: readonly string[]): string[] {
  const glyphs = Array.from(text);
  return glyphs.map((_, index) => gradientAt(stops, glyphs.length <= 1 ? 0.5 : index / (glyphs.length - 1)));
}
