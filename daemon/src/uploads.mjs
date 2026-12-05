/**
 * Files a phone sends with a message (a PDF, a spreadsheet, a zip, code): not
 * put into the model's content, but saved on this computer, where the agent
 * reads them with its own tools. The message says where they are.
 *
 * A file arrives in parts (`POST /sessions/:id/uploads`, then one
 * `POST /sessions/:id/uploads/:upload` per part): through a relay one message
 * is at most 4 MiB, and a phone should not hold a large file in memory whole.
 * Parts are appended to `<root>/.partial/<upload>`. The prompt that names the
 * finished uploads links each to `<root>/<session>/<time>-<name>` (never over
 * an existing file) and adds the paths to its text; once omp took the prompt
 * the partial goes. A prompt omp refused unlinks what it linked and keeps the
 * upload, so the phone can send the same message again.
 *
 * Both kinds of session take the same path: a herdr terminal's omp runs on
 * this computer too (the daemon reads its session file and finds it by pid
 * here), so the path in the message is one it can read.
 */
import { randomBytes } from "node:crypto";
import { appendFileSync, closeSync, linkSync, mkdirSync, openSync, readdirSync, rmSync, rmdirSync, statSync, unlinkSync } from "node:fs";
import { join } from "node:path";

/** The largest file a phone may send: what `send_to_phone` sends the other way. */
export const MAX_UPLOAD_BYTES = 100 * 1024 * 1024;
/** Files one message may carry. */
export const MAX_PROMPT_FILES = 8;
/** Decoded bytes per part: as base64 in JSON, well under the relay's 4 MiB message. */
export const UPLOAD_CHUNK_BYTES = 1024 * 1024;
/** A part's request body at most: the chunk as base64 and its JSON around it. */
export const UPLOAD_BODY_BYTES = Math.ceil(UPLOAD_CHUNK_BYTES / 3) * 4 + 1024;
/** Uploads not yet sent with a message, at most, across sessions. */
const MAX_PENDING = 32;
/** An upload untouched this long is dropped (the phone went away mid-file, or never sent its message). */
const UPLOAD_IDLE_MS = 60 * 60_000;
/** Files sent this long ago are deleted when the daemon starts; a deleted session's go with it. */
export const UPLOAD_MAX_AGE_MS = 30 * 24 * 60 * 60_000;
/** A stored name at most this many UTF-8 bytes (file systems take 255), the time in front included. */
const NAME_BYTES = 200;
const PARTIAL = ".partial";
/** A session's directory name: its id, which omp and this daemon make of these characters. */
const SESSION_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;
const UPLOAD_ID = /^[a-f0-9]{24}$/;
/** A MIME type as the phone's picker reports it; anything else is sent as octet-stream. */
const MIME = /^[A-Za-z0-9][\w.+-]{0,63}\/[A-Za-z0-9][\w.+-]{0,127}$/;

/** The line before the paths in a prompt: the app finds the files after it (`phoneFiles.ts`). */
export const FILES_HEADER = "Files sent from the phone (saved on this computer; read them with your tools):";
/** One file under the header: `- <path> (<bytes> bytes, <type>)`. */
const FILE_LINE = /^- (\S.*) \((\d+) bytes, ([^\s,()]+)\)$/;

function refused(status, message) {
  return Object.assign(new Error(message), { status });
}

/**
 * A name the phone sent, safe as one file name here and still readable: only
 * its last path segment; control, bidi-override and reserved characters as
 * `_`; no leading dot (a hidden file, `..`) and no trailing dot or space; at
 * most {@link NAME_BYTES} bytes, extension kept. Letters of any script stay.
 * @param {unknown} name
 */
export function cleanName(name) {
  const last = String(typeof name === "string" ? name : "").normalize("NFC").split(/[/\\]/).pop() ?? "";
  const cleaned = last
    .replace(/[\u0000-\u001f\u007f-\u009f\u200e\u200f\u202a-\u202e\u2066-\u2069<>:"|?*]/g, "_")
    .replace(/^[.\s]+/, "")
    .replace(/[.\s]+$/, "");
  return fitBytes(cleaned === "" ? "file" : cleaned, NAME_BYTES - "00000000-000000-".length - "-99".length);
}

/** `name` cut to `max` UTF-8 bytes, from the end of its stem so the extension stays. */
function fitBytes(name, max) {
  if (Buffer.byteLength(name) <= max) return name;
  const dot = name.lastIndexOf(".");
  const extension = dot > 0 && name.length - dot <= 16 ? name.slice(dot) : "";
  const room = max - Buffer.byteLength(extension);
  let stem = "";
  for (const char of name.slice(0, name.length - extension.length)) {
    if (Buffer.byteLength(stem + char) > room) break;
    stem += char;
  }
  return `${stem}${extension}`;
}

/** `20261205-143000`, local time: files of one session sort by when they came. */
function stampOf(now) {
  const date = new Date(now);
  const two = (value) => String(value).padStart(2, "0");
  return `${date.getFullYear()}${two(date.getMonth() + 1)}${two(date.getDate())}-${two(date.getHours())}${two(date.getMinutes())}${two(date.getSeconds())}`;
}

/** The text omp is sent: the phone's own, then where its files are. */
export function withFiles(text, files) {
  if (files.length === 0) return text;
  const note = [FILES_HEADER, ...files.map((file) => `- ${file.path} (${file.size} bytes, ${file.mimeType})`)].join("\n");
  return text.trim() === "" ? note : `${text}\n\n${note}`;
}

/**
 * A prompt's text without the files note {@link withFiles} added (for titles), and the files it named.
 * @param {string} text
 */
export function splitFiles(text) {
  const at = text.startsWith(`${FILES_HEADER}\n`) ? 0 : text.lastIndexOf(`\n\n${FILES_HEADER}\n`);
  if (at === -1) return { text, files: [] };
  const lines = text.slice(at === 0 ? FILES_HEADER.length + 1 : at + FILES_HEADER.length + 3).split("\n");
  const files = [];
  for (const line of lines) {
    const match = FILE_LINE.exec(line);
    if (match === null) return { text, files: [] };
    files.push({ path: match[1], size: Number(match[2]), mimeType: match[3] });
  }
  return { text: text.slice(0, at), files };
}

/** The name a phone gave a file, from where {@link Uploads.claim} put it: the time in front goes. */
export function storedName(path) {
  const name = path.split(/[/\\]/).pop() ?? path;
  return name.replace(/^\d{8}-\d{6}-/, "") || name;
}

/**
 * @typedef {object} Upload
 * @property {string} sessionId
 * @property {string} name the cleaned name
 * @property {string} mimeType
 * @property {number} size
 * @property {number} received
 * @property {string} partial
 * @property {number} touched
 */

export class Uploads {
  /**
   * @param {string} root where files are kept: `<root>/<session>/`
   * @param {{now?: () => number}} [options]
   */
  constructor(root, options = {}) {
    this.root = root;
    this.now = options.now ?? Date.now;
    /** @type {Map<string, Upload>} */
    this.pending = new Map();
  }

  /**
   * Start a file for `sessionId`.
   * @param {string} sessionId
   * @param {{name?: unknown, size?: unknown, mimeType?: unknown}} body
   */
  open(sessionId, body) {
    if (!SESSION_ID.test(sessionId)) throw refused(400, "invalid session id");
    const size = body?.size;
    if (typeof size !== "number" || !Number.isSafeInteger(size) || size < 0) throw refused(400, "size must be a byte count");
    if (size > MAX_UPLOAD_BYTES) throw refused(413, `larger than ${MAX_UPLOAD_BYTES / 1024 / 1024} MB`);
    this.expire();
    if (this.pending.size >= MAX_PENDING) throw refused(429, "too many files waiting to be sent");
    const mimeType = typeof body?.mimeType === "string" && MIME.test(body.mimeType) ? body.mimeType.toLowerCase() : "application/octet-stream";
    const id = randomBytes(12).toString("hex");
    const partial = join(this.root, PARTIAL, id);
    mkdirSync(join(this.root, PARTIAL), { recursive: true, mode: 0o700 });
    closeSync(openSync(partial, "wx", 0o600));
    this.pending.set(id, { sessionId, name: cleanName(body?.name), mimeType, size, received: 0, partial, touched: this.now() });
    return { id, chunkBytes: UPLOAD_CHUNK_BYTES };
  }

  /** An upload of `sessionId`, or a 404. */
  upload(sessionId, id) {
    const upload = UPLOAD_ID.test(id) ? this.pending.get(id) : undefined;
    if (upload === undefined || upload.sessionId !== sessionId) throw refused(404, "unknown upload");
    return upload;
  }

  /**
   * Add the next part: `offset` must be where the file is so far (a part sent twice is refused, not appended twice).
   * @param {string} sessionId
   * @param {string} id
   * @param {{offset?: unknown, data?: unknown}} body
   */
  append(sessionId, id, body) {
    const upload = this.upload(sessionId, id);
    if (body?.offset !== upload.received) throw refused(409, `expected offset ${upload.received}`);
    const data = typeof body?.data === "string" ? body.data : "";
    const bytes = Buffer.from(data, "base64");
    // Empty, or not base64 that round-trips (Buffer.from skips what it cannot read).
    if (bytes.byteLength === 0 || bytes.toString("base64") !== data) throw refused(400, "data is not base64");
    if (bytes.byteLength > UPLOAD_CHUNK_BYTES) throw refused(413, `a part is at most ${UPLOAD_CHUNK_BYTES} bytes`);
    if (upload.received + bytes.byteLength > upload.size) throw refused(400, "more data than the file's size");
    appendFileSync(upload.partial, bytes);
    upload.received += bytes.byteLength;
    upload.touched = this.now();
    return { received: upload.received };
  }

  /** The phone removed the file before sending it. */
  cancel(sessionId, id) {
    const upload = this.upload(sessionId, id);
    this.pending.delete(id);
    rmSync(upload.partial, { force: true });
  }

  /**
   * The finished uploads a prompt names, linked into the session's directory
   * under their own names. `commit()` once omp took the prompt; `release()`
   * when it did not (the links go, the uploads stay for another try).
   * @param {string} sessionId
   * @param {unknown} ids
   */
  claim(sessionId, ids) {
    if (ids === undefined || ids === null) return { files: [], commit() {}, release() {} };
    if (!Array.isArray(ids) || !ids.every((id) => typeof id === "string")) throw new Error("files must be a list of upload ids");
    if (ids.length > MAX_PROMPT_FILES) throw new Error(`at most ${MAX_PROMPT_FILES} files per message`);
    if (new Set(ids).size !== ids.length) throw new Error("a file is listed twice");
    const uploads = ids.map((id, index) => {
      const upload = this.pending.get(id);
      if (upload === undefined || upload.sessionId !== sessionId) throw new Error(`file ${index + 1}: not uploaded to this session (send it again)`);
      if (upload.received !== upload.size) throw new Error(`file ${index + 1}: still uploading`);
      return upload;
    });
    const directory = join(this.root, sessionId);
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    const stamp = stampOf(this.now());
    /** @type {{path: string, name: string, size: number, mimeType: string}[]} */
    const files = [];
    try {
      for (const upload of uploads) files.push({ path: this.place(directory, stamp, upload), name: upload.name, size: upload.size, mimeType: upload.mimeType });
    } catch (error) {
      for (const file of files) rmSync(file.path, { force: true });
      throw error;
    }
    return {
      files,
      commit: () => {
        for (const id of ids) {
          const upload = this.pending.get(id);
          this.pending.delete(id);
          if (upload !== undefined) rmSync(upload.partial, { force: true });
        }
      },
      release: () => {
        for (const file of files) rmSync(file.path, { force: true });
        for (const upload of uploads) upload.touched = this.now();
      },
    };
  }

  /** Link `upload` as `<stamp>-<name>` in `directory`, `-2`, `-3`… before the extension when that is taken: never over a file. */
  place(directory, stamp, upload) {
    const dot = upload.name.lastIndexOf(".");
    const stem = dot > 0 ? upload.name.slice(0, dot) : upload.name;
    const extension = dot > 0 ? upload.name.slice(dot) : "";
    for (let n = 1; n < 100; n += 1) {
      const path = join(directory, `${stamp}-${stem}${n === 1 ? "" : `-${n}`}${extension}`);
      try {
        linkSync(upload.partial, path);
        return path;
      } catch (error) {
        if (error?.code !== "EEXIST") throw error;
      }
    }
    throw new Error(`${upload.name}: too many files of that name this second`);
  }

  /** Drop uploads nobody touched for {@link UPLOAD_IDLE_MS}. */
  expire() {
    const now = this.now();
    for (const [id, upload] of this.pending) {
      if (now - upload.touched <= UPLOAD_IDLE_MS) continue;
      this.pending.delete(id);
      rmSync(upload.partial, { force: true });
    }
  }

  /** A deleted session's files go with it. */
  forget(sessionId) {
    if (!SESSION_ID.test(sessionId)) return;
    for (const [id, upload] of this.pending) {
      if (upload.sessionId !== sessionId) continue;
      this.pending.delete(id);
      rmSync(upload.partial, { force: true });
    }
    rmSync(join(this.root, sessionId), { recursive: true, force: true });
  }

  /**
   * At start: partials of a previous run, files older than {@link UPLOAD_MAX_AGE_MS}, and directories left empty.
   * @returns {number} files deleted
   */
  prune() {
    rmSync(join(this.root, PARTIAL), { recursive: true, force: true });
    let names;
    try {
      names = readdirSync(this.root);
    } catch {
      return 0;
    }
    const now = this.now();
    let dropped = 0;
    for (const name of names) {
      if (!SESSION_ID.test(name)) continue;
      const directory = join(this.root, name);
      let files;
      try {
        files = readdirSync(directory);
      } catch {
        continue;
      }
      for (const file of files) {
        const path = join(directory, file);
        try {
          if (now - statSync(path).mtimeMs > UPLOAD_MAX_AGE_MS) {
            unlinkSync(path);
            dropped += 1;
          }
        } catch {
          // Gone already.
        }
      }
      try {
        rmdirSync(directory);
      } catch {
        // Not empty: kept.
      }
    }
    return dropped;
  }
}
