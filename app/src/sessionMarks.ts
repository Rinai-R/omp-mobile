import AsyncStorage from "@react-native-async-storage/async-storage";
import { useEffect, useState } from "react";
import type { SessionSummary } from "./types";

/**
 * What the phone remembers about a computer's sessions: the ones pinned to the top, and when each was last looked
 * at. A session that ran since it was last looked at and has stopped is
 * done: it says so until it is opened.
 */
export interface SessionMarks {
  pinned: ReadonlySet<string>;
  /**
   * The session's `updatedAt` (the computer's clock) when it was last seen: first listed, or opened.
   * `SEEN_NEXT`: it is open, or was just left; the next list's `updatedAt` is what was seen.
   * `updatedAt` past it means new work.
   */
  seen: ReadonlyMap<string, number>;
}

interface Stored {
  pinned: string[];
  seen: Record<string, number>;
}

/** Seen up to whatever the next list says: the phone's own clock is never compared with the computer's. */
export const SEEN_NEXT = -1;

const EMPTY: SessionMarks = { pinned: new Set(), seen: new Map() };
const keyOf = (machineId: string) => `omp-mobile.marks.${machineId}`;
const cache = new Map<string, SessionMarks>();
const loading = new Map<string, Promise<SessionMarks>>();
const listeners = new Map<string, Set<(marks: SessionMarks) => void>>();

function load(machineId: string): Promise<SessionMarks> {
  const cached = cache.get(machineId);
  if (cached !== undefined) return Promise.resolve(cached);
  let pending = loading.get(machineId);
  if (pending === undefined) {
    pending = AsyncStorage.getItem(keyOf(machineId))
      .then((raw) => {
        const stored = raw === null ? null : (JSON.parse(raw) as Partial<Stored>);
        return {
          pinned: new Set(Array.isArray(stored?.pinned) ? stored.pinned.filter((id) => typeof id === "string") : []),
          seen: new Map(Object.entries(stored?.seen ?? {}).filter((entry): entry is [string, number] => typeof entry[1] === "number")),
        };
      })
      .catch(() => EMPTY)
      .then((marks) => {
        cache.set(machineId, cache.get(machineId) ?? marks);
        loading.delete(machineId);
        return cache.get(machineId) ?? marks;
      });
    loading.set(machineId, pending);
  }
  return pending;
}

function commit(machineId: string, marks: SessionMarks): void {
  cache.set(machineId, marks);
  for (const listener of listeners.get(machineId) ?? []) listener(marks);
  const stored: Stored = { pinned: [...marks.pinned], seen: Object.fromEntries(marks.seen) };
  void AsyncStorage.setItem(keyOf(machineId), JSON.stringify(stored)).catch(() => undefined);
}

/** A computer's marks, kept current as they change anywhere in the app. */
export function useSessionMarks(machineId: string | undefined): SessionMarks {
  const [marks, setMarks] = useState<SessionMarks>(() => (machineId === undefined ? EMPTY : (cache.get(machineId) ?? EMPTY)));
  useEffect(() => {
    if (machineId === undefined) return undefined;
    let live = true;
    setMarks(cache.get(machineId) ?? EMPTY);
    void load(machineId).then((loaded) => {
      if (live) setMarks(loaded);
    });
    const set = listeners.get(machineId) ?? new Set();
    set.add(setMarks);
    listeners.set(machineId, set);
    return () => {
      live = false;
      set.delete(setMarks);
    };
  }, [machineId]);
  return marks;
}

/** Pin a session to the top of its computer's list, or unpin it. */
export async function togglePin(machineId: string, sessionId: string): Promise<void> {
  const marks = await load(machineId);
  const pinned = new Set(marks.pinned);
  if (!pinned.delete(sessionId)) pinned.add(sessionId);
  commit(machineId, { ...marks, pinned });
}

/** The session is being looked at, or was just left: whatever it did until the next list is no longer news. */
export async function markSeen(machineId: string, sessionId: string): Promise<void> {
  const marks = await load(machineId);
  if (marks.seen.get(sessionId) === SEEN_NEXT) return;
  const seen = new Map(marks.seen);
  seen.set(sessionId, SEEN_NEXT);
  commit(machineId, { ...marks, seen });
}

/**
 * A fresh list from the computer: a session the phone has not seen before,
 * or one just looked at (`SEEN_NEXT`), is seen at its current state (only
 * work after this counts as new), and marks of sessions gone from the
 * computer are dropped.
 */
export async function noteSessions(machineId: string, sessions: readonly SessionSummary[]): Promise<void> {
  const marks = await load(machineId);
  const ids = new Set(sessions.map((session) => session.id));
  let changed = false;
  const seen = new Map<string, number>();
  for (const [id, at] of marks.seen) {
    if (ids.has(id)) seen.set(id, at);
    else changed = true;
  }
  for (const session of sessions) {
    if (!seen.has(session.id) || seen.get(session.id) === SEEN_NEXT) {
      seen.set(session.id, session.updatedAt);
      changed = true;
    }
  }
  const pinned = new Set([...marks.pinned].filter((id) => ids.has(id)));
  if (pinned.size !== marks.pinned.size) changed = true;
  if (changed) commit(machineId, { pinned, seen });
}
