/**
 * Downloading a session's file to the phone, then sharing it, opening it in
 * the app the phone uses for its type, or saving a copy to the phone's own
 * storage. Over the tailnet the file streams to the cache with the token;
 * through a relay it arrives whole as base64 and is written there. Every card
 * for one file (in the chat, in a step's sheet, in the files sheet, the image
 * viewer) shows the same download: its state lives here, keyed by machine,
 * session and path.
 */
import * as FileSystem from "expo-file-system/legacy";
import { useCallback, useMemo, useSyncExternalStore } from "react";
import { NoAppError, StorageDeniedError, openFile, saveToPhone, shareFile } from "../modules/omp-share/src";
import { downloadError, downloadErrorMessage, downloadTarget, isImageFile, mimeType, progressLabel } from "./files";
import { t } from "./i18n/index.ts";
import { relayDownload } from "./link";
import type { Machine } from "./types";

export type DownloadState =
  | { phase: "idle" }
  | { phase: "downloading"; received: number; total: number | undefined }
  /** `uri`: a copy already on the phone, when only what came after the download failed. */
  | { phase: "failed"; message: string; uri?: string }
  /** `note`: what the last action did with the copy ("Saved to Download/OMP"). */
  | { phase: "done"; uri: string; note?: string };

const IDLE: DownloadState = { phase: "idle" };

/**
 * Download `path` of the session into its own directory under the cache;
 * resolves to the local `file://` URI. `expected`: the size the daemon listed,
 * the whole for progress when the answer does not say.
 */
export async function downloadSessionFile(
  machine: Machine,
  sessionId: string,
  path: string,
  expected: number | undefined,
  onProgress: (received: number, total: number | undefined) => void,
): Promise<string> {
  const cache = FileSystem.cacheDirectory;
  if (cache === null) throw new Error("No cache directory.");
  const route = `/sessions/${encodeURIComponent(sessionId)}/file?path=${encodeURIComponent(path)}`;
  const target = downloadTarget(cache, path, `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`);
  const directory = target.slice(0, target.lastIndexOf("/") + 1);
  await FileSystem.makeDirectoryAsync(directory, { intermediates: true });
  try {
    if (machine.relay !== undefined) {
      const answer = await relayDownload(machine.relay, route, (received, total) => onProgress(received, total ?? expected));
      if (!answer.ok) throw downloadError(answer.status, await answer.text());
      await FileSystem.writeAsStringAsync(target, answer.base64, { encoding: FileSystem.EncodingType.Base64 });
      return target;
    }
    const task = FileSystem.createDownloadResumable(
      `${machine.url}${route}`,
      target,
      { headers: { authorization: `Bearer ${machine.token}` } },
      (progress) => onProgress(progress.totalBytesWritten, progress.totalBytesExpectedToWrite > 0 ? progress.totalBytesExpectedToWrite : expected),
    );
    const result = await task.downloadAsync();
    if (result === undefined) throw new Error("The download stopped.");
    // A refusal is written to the target like a file: it is the daemon's JSON reason.
    if (result.status < 200 || result.status >= 300) throw downloadError(result.status, await FileSystem.readAsStringAsync(target).catch(() => ""));
    return result.uri;
  } catch (error) {
    await FileSystem.deleteAsync(directory, { idempotent: true }).catch(() => undefined);
    throw error;
  }
}

const states = new Map<string, DownloadState>();
const listeners = new Map<string, Set<() => void>>();
/** Downloads in flight, set before the first await: a second tap, or the viewer and the chat at once, wait for the same one. */
const running = new Map<string, Promise<string | undefined>>();

function setState(key: string, state: DownloadState): void {
  states.set(key, state);
  for (const listener of listeners.get(key) ?? []) listener();
}

/** Where a file is on the phone: the copy already there, else downloaded now (once at a time); undefined when it could not be (the state says why). */
function fetchCopy(key: string, machine: Machine, sessionId: string, path: string, size: number | undefined): Promise<string | undefined> {
  const inFlight = running.get(key);
  if (inFlight !== undefined) return inFlight;
  const task = (async () => {
    const current = states.get(key) ?? IDLE;
    const copy = current.phase === "done" || current.phase === "failed" ? current.uri : undefined;
    if (copy !== undefined && (await FileSystem.getInfoAsync(copy).catch(() => ({ exists: false }))).exists) return copy;
    setState(key, { phase: "downloading", received: 0, total: size });
    let shown = "";
    try {
      const uri = await downloadSessionFile(machine, sessionId, path, size, (received, total) => {
        // Only when the label changes: progress callbacks come far more often than the card can say anything new.
        const label = progressLabel(received, total);
        if (label === shown) return;
        shown = label;
        setState(key, { phase: "downloading", received, total });
      });
      setState(key, { phase: "done", uri });
      return uri;
    } catch (error) {
      setState(key, { phase: "failed", message: downloadErrorMessage(error) });
      return undefined;
    }
  })().finally(() => running.delete(key));
  running.set(key, task);
  return task;
}

/** Copy a file on the phone into its shared storage: an image to Pictures/OMP, anything else to Download/OMP. Answers what to tell the user. */
export async function saveCopy(uri: string, name: string): Promise<string> {
  const image = isImageFile(name);
  await saveToPhone(uri, mimeType(name), name, image);
  return t(image ? "files.savedImage" : "files.savedFile");
}

/** Why saving failed, in the app's language: the chat's cards and the image viewer say it alike. */
export function saveFailure(error: unknown): string {
  return error instanceof StorageDeniedError ? t("files.error.storageDenied") : t("files.error.save");
}

/** What one file offers: its download, and what can be done with it (each downloads it first when it is not on the phone yet). */
export interface FileActions {
  state: DownloadState;
  /** The download alone (an inline image's preview): the local URI, or undefined when it failed. */
  fetch: () => Promise<string | undefined>;
  share: () => void;
  /** Open it in the app the phone uses for its type. */
  view: () => void;
  save: () => void;
}

/** One file's download as every card for it shows it, and what its buttons do. */
export function useFileDownload(machine: Machine, sessionId: string, path: string, name: string, size: number | undefined): FileActions {
  const key = `${machine.id}\n${sessionId}\n${path}`;
  const subscribe = useCallback(
    (listener: () => void) => {
      let set = listeners.get(key);
      if (set === undefined) {
        set = new Set();
        listeners.set(key, set);
      }
      set.add(listener);
      return () => {
        set.delete(listener);
        if (set.size === 0) listeners.delete(key);
      };
    },
    [key],
  );
  const state = useSyncExternalStore(subscribe, () => states.get(key) ?? IDLE);
  const actions = useMemo(() => {
    /** Download if needed, then `act` on the copy: its answer is the card's note; a throw is the card's error, read by `failure`. */
    const run = (act: (uri: string) => Promise<string | undefined>, failure: (error: unknown) => string) =>
      void (async () => {
        const uri = await fetchCopy(key, machine, sessionId, path, size);
        if (uri === undefined) return;
        try {
          const note = await act(uri);
          setState(key, note === undefined ? { phase: "done", uri } : { phase: "done", uri, note });
        } catch (error) {
          setState(key, { phase: "failed", message: failure(error), uri });
        }
      })();
    return {
      fetch: () => fetchCopy(key, machine, sessionId, path, size),
      share: () =>
        run(
          async (uri) => {
            await shareFile(uri, mimeType(name), t("files.shareTitle", { name }));
            return undefined;
          },
          () => t("files.error.share"),
        ),
      view: () =>
        run(
          async (uri) => {
            await openFile(uri, mimeType(name));
            return undefined;
          },
          (error) => (error instanceof NoAppError ? t("files.error.noApp") : t("files.error.open")),
        ),
      save: () => run((uri) => saveCopy(uri, name), saveFailure),
    };
  }, [key, machine, sessionId, path, name, size]);
  return { state, ...actions };
}
