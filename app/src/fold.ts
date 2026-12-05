/**
 * The life of a row's foldable body (a thought, a stretch of tool calls, one
 * call's output), apart from React so it can be tested:
 *
 * - `closed`: not in the tree.
 * - `opening` / `closing`: in the tree, laid out at full size under a clip
 *   whose height follows the motion; the body never shows at full height
 *   before the clip has it, nor leaves before the clip has folded it away.
 * - `open`: in the row's flow, so text streaming into it grows it.
 *
 * What a row shows as it mounts is simply there (`foldInitial`).
 */
export type FoldPhase = "closed" | "opening" | "open" | "closing";

export function foldInitial(open: boolean): FoldPhase {
  return open ? "open" : "closed";
}

/** The phase a body enters when its row asks for `open`; a motion under way turns around from where it is. */
export function foldTo(phase: FoldPhase, open: boolean): FoldPhase {
  if (open) return phase === "open" ? "open" : "opening";
  return phase === "closed" ? "closed" : "closing";
}

/** The phase once the motion toward `opened` lands. A motion that was turned around has landed nothing. */
export function foldLanded(phase: FoldPhase, opened: boolean): FoldPhase {
  if (opened && phase === "opening") return "open";
  if (!opened && phase === "closing") return "closed";
  return phase;
}

export function foldMounted(phase: FoldPhase): boolean {
  return phase !== "closed";
}

export function foldClipped(phase: FoldPhase): boolean {
  return phase === "opening" || phase === "closing";
}

/**
 * The inverted list's offset while a tapped row's body moves: where the list
 * was when the tap started it (`base`, with the body `from` tall), moved by
 * what the body has gained since, so the row's header stays where the finger
 * left it. Absolute rather than added up frame by frame: a scroll event that
 * reports an older offset cannot make it drift. Never past the newest end.
 */
export function pinOffset(base: number, from: number, height: number): number {
  "worklet";
  return Math.max(0, base + height - from);
}
