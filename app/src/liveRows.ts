import { galleryOf, type GalleryItem } from "./gallery.ts";
import { gapBefore, layoutRows, type Row } from "./rows.ts";
import { isAgentCall } from "./subagents.ts";
import type { ChatItem } from "./types";

/**
 * How a chat's rows change when more of the transcript arrives under what is
 * on screen, without losing what live events added there: the reply that is
 * streaming, the prompt just sent, a tool that is still running. Rows from
 * snapshot messages alone know none of those until the turn ends.
 */

/** A row only live events know of: a message still being written, or a tool still running. */
function isLive(item: ChatItem): boolean {
  return (item.kind === "message" && item.open === true) || (item.kind === "tool" && item.status === "running");
}

/** A message the phone sent that the transcript does not hold yet (matched by text). */
function unechoed(item: ChatItem, rebuilt: readonly ChatItem[]): boolean {
  if (item.kind !== "message" || item.local !== true) return false;
  const text = item.text.trim();
  return !rebuilt.some((entry) => entry.kind === "message" && entry.role === "user" && entry.local !== true && entry.text.trim() === text);
}

/**
 * The older part of the copy (the rows of the messages before the tail) put
 * above the rows on screen. The rows on screen stay exactly as they are,
 * live ones included; an older row with the id of one on screen is left out.
 */
export function prependHistory(current: readonly ChatItem[], older: readonly ChatItem[]): ChatItem[] {
  if (older.length === 0) return [...current];
  const ids = new Set(current.map((item) => item.id));
  return [...older.filter((item) => !ids.has(item.id)), ...current];
}

/**
 * The rows a snapshot rebuilds, with what is still live on screen kept while
 * the session is mid-turn: a running tool keeps the output it has streamed so
 * far, and an open message or running tool the snapshot does not hold yet
 * stays at the end. When the session is not streaming the snapshot is the
 * whole truth (a turn that ended while the link was down must not stay open).
 */
export function keepLive(rebuilt: readonly ChatItem[], current: readonly ChatItem[], streaming: boolean): ChatItem[] {
  // What the user just sent stays until the transcript has it, streaming or not.
  const sent = current.filter((item) => unechoed(item, rebuilt));
  return [...keepRunning(rebuilt, current, streaming), ...sent];
}

function keepRunning(rebuilt: readonly ChatItem[], current: readonly ChatItem[], streaming: boolean): ChatItem[] {
  if (!streaming) return [...rebuilt];
  const live = new Map(current.filter(isLive).map((item) => [item.id, item]));
  if (live.size === 0) return [...rebuilt];
  const ids = new Set(rebuilt.map((item) => item.id));
  const merged = rebuilt.map((item) => {
    const shown = live.get(item.id);
    return item.kind === "tool" && item.status === "running" && shown?.kind === "tool" ? shown : item;
  });
  return [...merged, ...[...live.values()].filter((item) => !ids.has(item.id))];
}

/** A local prompt held by OMP is marked on its bubble. Only prompts from elsewhere go above the composer. */
function markQueued(items: readonly ChatItem[], queued: readonly string[]) {
  if (queued.length === 0) return { shown: items, queuedElsewhere: queued };
  const left = [...queued];
  const shown = items.map((item) => {
    if (item.kind !== "message" || item.local !== true) return item;
    const at = left.findIndex((text) => text.trim() === item.text.trim());
    if (at === -1) return item;
    left.splice(at, 1);
    return { ...item, queued: true };
  });
  return { shown, queuedElsewhere: left.length === queued.length ? queued : left };
}

interface ChatIndex {
  agentCalls: { any: boolean; running: boolean };
  firstPrompt: string | undefined;
  gallery: GalleryItem[];
}

function indexChat(items: readonly ChatItem[], rows: readonly Row[]): ChatIndex {
  let any = false;
  let running = false;
  let firstPrompt: string | undefined;
  for (const item of items) {
    if (item.kind === "tool" && isAgentCall(item.name)) {
      any = true;
      if (item.status === "running") running = true;
    }
    if (firstPrompt === undefined && item.kind === "message" && item.role === "user" && item.text.trim() !== "") firstPrompt = item.text;
  }
  return { agentCalls: { any, running }, firstPrompt, gallery: galleryOf(rows).reverse() };
}

/** One cache per chat. A user message is a hard boundary in layoutRows. Compare
 * immutable item references so a prepend, a snapshot or even a late tool result
 * in an older turn always invalidates the affected history. */
export function createChatLayout() {
  let previous: readonly ChatItem[] = [];
  let history: Row[] = [];
  let split = 0;
  let index: ChatIndex | undefined;
  return (items: readonly ChatItem[], streaming: boolean, queued: readonly string[]) => {
    const { shown, queuedElsewhere } = markQueued(items, queued);
    let common = 0;
    while (common < shown.length && shown[common] === previous[common]) common += 1;
    let start = Math.max(0, shown.length - 1);
    while (start > 0) {
      const item = shown[start];
      if (item?.kind === "message" && item.role === "user") break;
      start -= 1;
    }
    if (start !== split || common < split) {
      history = layoutRows(shown.slice(0, start)).reverse();
      split = start;
    }
    const turn = layoutRows(start === 0 ? shown : shown.slice(start), streaming);
    const first = turn[0];
    if (first !== undefined && start > 0) first.gap = gapBefore(first.kind, history[0]?.kind);
    turn.reverse();
    const rows = history.length === 0 ? turn : turn.concat(history);

    // Text/thinking deltas cannot change the gallery, the prompt or subagent subscriptions.
    const before = previous[common];
    const after = shown[common];
    const writing = common === shown.length - 1 && previous.length === shown.length &&
      before?.kind === "message" && before.role === "assistant" && after?.kind === "message" &&
      after.role === "assistant" && before.images === after.images;
    const unchanged = common === shown.length && previous.length === shown.length;
    if (index === undefined || (!writing && !unchanged)) index = indexChat(shown, rows);
    previous = shown;
    return { rows, queuedElsewhere, ...index };
  };
}
