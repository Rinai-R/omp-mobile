/**
 * Files the phone sent with a message (not photos): the daemon saves them on
 * the computer and adds a note to the prompt saying where (`daemon/src/uploads.mjs`
 * `withFiles`). The chat shows that note as file cards under the user's own text.
 */
import type { PhoneFile } from "./types";

/** The line before the paths, exactly as the daemon writes it. */
export const FILES_HEADER = "Files sent from the phone (saved on this computer; read them with your tools):";
/** One file under the header: `- <path> (<bytes> bytes, <type>)`. */
const FILE_LINE = /^- (\S.*) \((\d+) bytes, ([^\s,()]+)\)$/;

/** The name the phone gave a file, from where the daemon saved it: the time in front goes. */
export function storedName(path: string): string {
  const name = path.split(/[/\\]/).pop() ?? path;
  return name.replace(/^\d{8}-\d{6}-/, "") || name;
}

/**
 * A user message's own text and the files its note names. Text without a note
 * (or with one that does not read as the daemon writes it) is the text whole.
 */
export function splitPhoneFiles(text: string): { text: string; files: PhoneFile[] | undefined } {
  const at = text.startsWith(`${FILES_HEADER}\n`) ? 0 : text.lastIndexOf(`\n\n${FILES_HEADER}\n`);
  if (at === -1) return { text, files: undefined };
  const lines = text.slice(at === 0 ? FILES_HEADER.length + 1 : at + FILES_HEADER.length + 3).split("\n");
  const files: PhoneFile[] = [];
  for (const line of lines) {
    const match = FILE_LINE.exec(line);
    if (match === null) return { text, files: undefined };
    const [, path = "", size = "", type = ""] = match;
    files.push({ path, name: storedName(path), size: Number(size), mimeType: type });
  }
  return { text: text.slice(0, at), files };
}
