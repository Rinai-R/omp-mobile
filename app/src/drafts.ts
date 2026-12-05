import AsyncStorage from "@react-native-async-storage/async-storage";
import { useCallback, useSyncExternalStore } from "react";
import { AppState } from "react-native";

/**
 * Text the user typed and has not sent: kept apart from the screens, so a
 * screen rebuilt (left and opened again, another session, a font change)
 * finds it again. Each draft has a key naming its field (`composer:<machine>:<session>`).
 * Persisted drafts are saved a moment after the last keystroke and at once
 * when the app leaves the foreground, so a killed app still has them; the
 * rest (anything that can hold a token) live only while the app runs.
 */

const PREFIX = "omp-mobile.draft.";
/** How long after the last keystroke a draft is written. */
const SAVE_AFTER_MS = 400;
/** Saved drafts older than this are dropped when the app starts. */
const MAX_AGE_MS = 7 * 24 * 60 * 60_000;

interface Stored {
  value: string;
  at: number;
}

const values = new Map<string, string>();
const persisted = new Set<string>();
const listeners = new Map<string, Set<() => void>>();
/** Keys with a change not yet on disk. */
const dirty = new Set<string>();
let timer: ReturnType<typeof setTimeout> | undefined;
let loaded: Promise<void> | undefined;

function notify(key: string): void {
  for (const listener of listeners.get(key) ?? []) listener();
}

function flush(): void {
  clearTimeout(timer);
  timer = undefined;
  if (dirty.size === 0) return;
  const set: [string, string][] = [];
  const remove: string[] = [];
  const now = Date.now();
  for (const key of dirty) {
    const value = values.get(key) ?? "";
    if (value === "") remove.push(PREFIX + key);
    else set.push([PREFIX + key, JSON.stringify({ value, at: now } satisfies Stored)]);
  }
  dirty.clear();
  if (set.length > 0) void AsyncStorage.multiSet(set).catch(() => undefined);
  if (remove.length > 0) void AsyncStorage.multiRemove(remove).catch(() => undefined);
}

/**
 * Read the saved drafts once, at start. A field that was typed into before
 * they arrived keeps what was typed; the others show what was saved.
 */
export function loadDrafts(): Promise<void> {
  loaded ??= (async () => {
    const keys = (await AsyncStorage.getAllKeys().catch(() => [] as readonly string[])).filter((key) => key.startsWith(PREFIX));
    if (keys.length === 0) return;
    const entries = await AsyncStorage.multiGet(keys).catch(() => [] as readonly [string, string | null][]);
    const stale: string[] = [];
    const now = Date.now();
    for (const [storageKey, raw] of entries) {
      const key = storageKey.slice(PREFIX.length);
      let stored: Partial<Stored> | undefined;
      try {
        stored = raw === null ? undefined : (JSON.parse(raw) as Partial<Stored>);
      } catch {
        stored = undefined;
      }
      if (typeof stored?.value !== "string" || typeof stored.at !== "number" || now - stored.at > MAX_AGE_MS) {
        stale.push(storageKey);
        continue;
      }
      persisted.add(key);
      if (values.has(key)) continue;
      values.set(key, stored.value);
      notify(key);
    }
    if (stale.length > 0) void AsyncStorage.multiRemove(stale).catch(() => undefined);
  })();
  return loaded;
}

AppState.addEventListener("change", (state) => {
  if (state !== "active") flush();
});

export function readDraft(key: string): string {
  return values.get(key) ?? "";
}

/** `persist`: save it to disk too. Off for fields that can hold a token or a password. */
export function writeDraft(key: string, value: string, persist = true): void {
  if (values.get(key) === value) return;
  if (value === "") values.delete(key);
  else values.set(key, value);
  notify(key);
  if (!persist && !persisted.has(key)) return;
  if (persist) persisted.add(key);
  dirty.add(key);
  clearTimeout(timer);
  timer = setTimeout(flush, SAVE_AFTER_MS);
}

/** Drop every draft whose key starts with `prefix` (a closed session, a removed computer). */
export function clearDrafts(prefix: string): void {
  for (const key of [...values.keys(), ...persisted]) {
    if (!key.startsWith(prefix)) continue;
    values.delete(key);
    notify(key);
    if (persisted.delete(key)) dirty.add(key);
  }
  flush();
}

/** A draft as React state: the field renders again when it changes anywhere (cleared on send, restored on a refusal). */
export function useDraft(key: string, persist = true): [string, (value: string) => void] {
  const subscribe = useCallback(
    (listener: () => void) => {
      const set = listeners.get(key) ?? new Set();
      set.add(listener);
      listeners.set(key, set);
      return () => {
        set.delete(listener);
        if (set.size === 0) listeners.delete(key);
      };
    },
    [key],
  );
  const value = useSyncExternalStore(subscribe, () => readDraft(key), () => readDraft(key));
  const set = useCallback((next: string) => writeDraft(key, next, persist), [key, persist]);
  return [value, set];
}

/** Keys, in one place so a clear finds every field of a session or computer. */
export const draftKeys = {
  composer: (machineId: string, sessionId: string) => `composer:${machineId}:${sessionId}`,
  newSession: (machineId: string) => `newSession:${machineId}`,
  search: (machineId: string) => `search:${machineId}`,
  rename: (machineId: string) => `rename:${machineId}`,
  switcherSearch: "switcherSearch",
  modelSearch: (machineId: string, sessionId: string) => `modelSearch:${machineId}:${sessionId}`,
  /** Adding a computer: the address typed, the relay account; never a token or a password. */
  directAddress: "add:direct",
  relayAccount: (serverUrl: string) => `add:account:${serverUrl}`,
  relayServer: "add:server",
  machine: (machineId: string) => [`composer:${machineId}:`, `newSession:${machineId}`, `search:${machineId}`, `rename:${machineId}`, `modelSearch:${machineId}:`],
};
