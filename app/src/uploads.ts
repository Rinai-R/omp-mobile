/**
 * Sending a file from the phone to a session's computer, in parts: through a
 * relay one message is at most 4 MiB, and a large file should not sit in the
 * phone's memory whole. The daemon keeps it until a prompt names it
 * (`daemon/src/uploads.mjs`). Nothing here needs React Native: the caller
 * passes how a part of the file is read.
 */
import { humanSize } from "./files.ts";
import { t } from "./i18n/index.ts";
import { machineFetch, type MachineAddress } from "./link.ts";

/** The largest file the daemon takes (its `MAX_UPLOAD_BYTES`). */
export const MAX_FILE_BYTES = 100 * 1024 * 1024;

/** A file attachment's upload: the bytes the computer has so far, its upload id once whole, or why it failed. */
export type UploadState =
  | { phase: "uploading"; received: number }
  | { phase: "done"; id: string }
  | { phase: "failed"; message: string };

export interface UploadFile {
  name: string;
  size: number;
  mimeType: string;
}

/** `length` bytes of the file from `position`, as base64 (fewer at its end). */
export type ReadPart = (position: number, length: number) => Promise<string>;

/** The bytes a base64 string holds. */
export function decodedBytes(base64: string): number {
  const padding = base64.endsWith("==") ? 2 : base64.endsWith("=") ? 1 : 0;
  return (base64.length / 4) * 3 - padding;
}

/** A picked file's size: the picker's, else the file system's; undefined when neither knows it (it is not sent). */
export function knownSize(picked: number | undefined, info: { exists: boolean; size?: number } | undefined): number | undefined {
  if (picked !== undefined) return picked;
  return info?.exists === true && typeof info.size === "number" ? info.size : undefined;
}

/** What the phone says of files whose size it could not read; undefined when there are none. */
export function unreadableFiles(names: readonly string[]): string | undefined {
  return names.length === 0 ? undefined : t("attachments.unreadableFile", { names: names.join(t("common.listSeparator")) });
}

/** The files of a pick the daemon would refuse for their size, as the message that names them; undefined when none. */
export function tooLarge(files: readonly UploadFile[]): string | undefined {
  const names = files.filter((file) => file.size > MAX_FILE_BYTES).map((file) => file.name);
  return names.length === 0 ? undefined : t("attachments.tooLarge", { names: names.join(t("common.listSeparator")), limit: humanSize(MAX_FILE_BYTES) });
}

async function post(machine: MachineAddress, path: string, body: unknown, signal: AbortSignal | undefined): Promise<Record<string, unknown>> {
  const response = await machineFetch(machine, path, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
    signal,
  });
  const text = await response.text();
  let data: Record<string, unknown> = {};
  try {
    data = JSON.parse(text) as Record<string, unknown>;
  } catch {
    // Not JSON: the status says it.
  }
  if (!response.ok) throw new Error(typeof data.error === "string" ? data.error : `HTTP ${response.status}`);
  return data;
}

/**
 * Send `file` to the session's computer part by part; resolves to its upload
 * id, which a `prompt` frame's `files` names. `onProgress` gets the bytes the
 * computer has. Aborted or failed, what was sent is removed there.
 */
export async function uploadFile(
  machine: MachineAddress,
  sessionId: string,
  file: UploadFile,
  read: ReadPart,
  onProgress: (received: number) => void,
  signal?: AbortSignal,
): Promise<string> {
  const base = `/sessions/${encodeURIComponent(sessionId)}/uploads`;
  const opened = await post(machine, base, { name: file.name, size: file.size, mimeType: file.mimeType }, signal);
  const id = opened.id;
  const chunk = opened.chunkBytes;
  if (typeof id !== "string" || typeof chunk !== "number" || chunk <= 0) throw new Error("The computer did not start the upload.");
  try {
    let offset = 0;
    while (offset < file.size) {
      if (signal?.aborted === true) throw new Error("The upload was cancelled.");
      const data = await read(offset, Math.min(chunk, file.size - offset));
      const bytes = decodedBytes(data);
      // The file is shorter than the picker said: it changed since.
      if (bytes === 0) throw new Error("The file changed while it was being sent.");
      await post(machine, `${base}/${id}`, { offset, data }, signal);
      offset += bytes;
      onProgress(offset);
    }
    return id;
  } catch (error) {
    void cancelUpload(machine, sessionId, id);
    throw error;
  }
}

/** Remove an upload the phone no longer sends (best effort: the computer drops it after an hour anyway). */
export async function cancelUpload(machine: MachineAddress, sessionId: string, id: string): Promise<void> {
  await machineFetch(machine, `/sessions/${encodeURIComponent(sessionId)}/uploads/${encodeURIComponent(id)}`, { method: "DELETE" }).catch(() => undefined);
}
