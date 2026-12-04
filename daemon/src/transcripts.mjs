/**
 * The daemon's saved transcripts: the slim messages of each session it had
 * open, written when the session's omp exits (the reaper, the daemon
 * stopping, omp leaving on its own), so a phone can read a recent session
 * without the daemon starting an omp for it.
 *
 * A record is valid while the session file it was read from has the same
 * modification time and size: anything that wrote the session since (a
 * terminal omp, a resume elsewhere) makes it stale, and it is not served.
 * Records are kept while their session was active in the last
 * {@link RECENT_MS}; nothing is evicted by count.
 */
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, readdirSync, renameSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";

/** How long after its last activity a session's transcript is kept, on the computer and on the phone. */
export const RECENT_MS = 24 * 60 * 60_000;
const VERSION = 1;
const NAME = /^[A-Za-z0-9_-]{1,140}\.json$/;
/** A temporary file left by a write that never finished (a crash) is dropped after this long. */
const TEMP_MAX_AGE_MS = 60_000;
let writes = 0;

/**
 * What identifies one message well enough to line a phone's copy up with the
 * daemon's: OMP stamps every message, and tool results and replies carry ids.
 * The app computes the same string (`app/src/cache.ts`).
 * @param {any} message
 */
export function fingerprint(message) {
  if (message === null || typeof message !== "object") return "";
  const id = typeof message.toolCallId === "string" ? message.toolCallId : typeof message.responseId === "string" ? message.responseId : "";
  return `${String(message.role ?? "")}:${String(message.timestamp ?? "")}:${id}`;
}

/**
 * Where a phone that holds the first `since` messages (the last of them
 * fingerprinted `last`) can continue: `since` when its copy lines up with
 * `messages` there, else 0 (send everything). Indices are the transcript's:
 * `messages` start at `base`, the count a long session dropped from its front.
 * @param {readonly any[]} messages
 * @param {number} since
 * @param {string} last
 * @param {number} [base]
 */
export function deltaFrom(messages, since, last, base = 0) {
  if (!Array.isArray(messages) || !Number.isSafeInteger(since) || since <= base || since > base + messages.length) return 0;
  if (typeof last !== "string" || last === "") return 0;
  return fingerprint(messages[since - 1 - base]) === last ? since : 0;
}

/**
 * The `since` and `last` query parameters, as a phone sends them; anything
 * malformed reads as "nothing held" (a whole transcript).
 * @param {URLSearchParams} searchParams
 */
export function deltaQuery(searchParams) {
  const count = (name) => {
    const raw = searchParams.get(name) ?? "";
    return /^\d{1,9}$/.test(raw) ? Number(raw) : 0;
  };
  return { since: count("since"), last: searchParams.get("last") ?? "", start: count("start") };
}

/**
 * The body of a snapshot frame or a `/transcript` answer: the messages after
 * what the phone holds when its copy lines up, else all of them. `from` is the
 * index of the first message sent (0: the whole transcript), `total` how many
 * the transcript has. A session past the daemon's cap holds only its last
 * messages, from index `base` on: a delta is still cut at the phone's `since`,
 * and everything is sent as a whole transcript of what is held, with `base`
 * saying where in the session it starts.
 * @param {{session: any, state: any, messages: any[], base?: number}} transcript
 * @param {{since: number, last: string, start?: number}} [held] `start`: where the phone's copy begins
 */
export function deltaBody({ session, state, messages, base = 0 }, held = { since: 0, last: "" }) {
  const start = Number.isSafeInteger(base) && base > 0 ? base : 0;
  // A copy that starts later than what is held here (saved while the session was past the cap) gets
  // the whole transcript: a delta would only extend it forward, and its front would never come back.
  const from = (held.start ?? 0) > start ? 0 : deltaFrom(messages, held.since, held.last, start);
  if (from > 0) return { session, state, from, total: start + messages.length, messages: messages.slice(from - start) };
  return { session, state, from: 0, total: messages.length, messages, ...(start > 0 ? { base: start } : {}) };
}

function fileState(path) {
  try {
    const info = statSync(path);
    return info.isFile() ? { mtimeMs: info.mtimeMs, size: info.size } : undefined;
  } catch {
    return undefined;
  }
}

/** A record that still describes its session file as it is now. */
function current(record) {
  if (typeof record?.sessionFile !== "string") return false;
  const now = fileState(record.sessionFile);
  return now !== undefined && now.mtimeMs === record.file?.mtimeMs && now.size === record.file?.size;
}

export class TranscriptStore {
  /** @param {string} dir */
  constructor(dir) {
    this.dir = dir;
  }

  /** @param {string} id */
  path(id) {
    const safe = id.replace(/[^A-Za-z0-9_-]/g, "_").slice(0, 120);
    // Two ids that differ only in characters a file name cannot carry must not share a file.
    const name = safe === id ? safe : `${safe}-${createHash("sha256").update(id).digest("hex").slice(0, 16)}`;
    return join(this.dir, `${name}.json`);
  }

  /**
   * Save a session's slim messages against the current state of its file:
   * call it once omp has exited, when the file is final. Best effort: a full
   * disk only loses the shortcut.
   * @param {string} id
   * @param {{sessionFile?: string, messages: any[], state: any, session: any, base?: number}} record
   * @returns {boolean} whether it was saved
   */
  write(id, { sessionFile, messages, state, session, base = 0 }) {
    if (typeof id !== "string" || id === "" || typeof sessionFile !== "string" || !Array.isArray(messages)) return false;
    const file = fileState(sessionFile);
    if (file === undefined) return false;
    const path = this.path(id);
    writes += 1;
    const temporary = `${path}.${process.pid}-${writes}.tmp`;
    // No omp runs for it any more: nothing streams and nothing waits for an answer.
    const record = {
      v: VERSION,
      id,
      sessionFile,
      file,
      savedAt: Date.now(),
      // When the session was last used: omp rewrites its file as it exits, so the file's time is not that.
      activeAt: Number(session?.updatedAt) || file.mtimeMs,
      base: Number.isSafeInteger(base) && base > 0 ? base : 0,
      messages,
      state: state !== null && typeof state === "object" ? { ...state, isStreaming: false } : state,
      session: { ...session, status: "idle", waiting: 0, request: undefined },
    };
    try {
      mkdirSync(this.dir, { recursive: true, mode: 0o700 });
      writeFileSync(temporary, JSON.stringify(record), { mode: 0o600 });
      renameSync(temporary, path);
      return true;
    } catch {
      try {
        unlinkSync(temporary);
      } catch {
        // Never written.
      }
      return false;
    }
  }

  /**
   * A saved transcript that still matches its session file, else undefined.
   * Its session is dated by its last activity, not by the file: the file was
   * last written by the omp exiting.
   * @param {string} id
   * @param {string | undefined} sessionFile the file the session is known by now, when known
   */
  read(id, sessionFile) {
    let record;
    try {
      record = JSON.parse(readFileSync(this.path(id), "utf8"));
    } catch {
      return undefined;
    }
    if (record?.v !== VERSION || record.id !== id || !Array.isArray(record.messages)) return undefined;
    if (sessionFile !== undefined && record.sessionFile !== sessionFile) return undefined;
    if (!current(record)) return undefined;
    const session = record.session !== null && typeof record.session === "object" ? record.session : { id };
    return { ...record, session: { ...session, updatedAt: Number(session.updatedAt) || record.file.mtimeMs } };
  }

  /** @param {string} id */
  remove(id) {
    try {
      unlinkSync(this.path(id));
    } catch {
      // Never saved.
    }
  }

  /**
   * Drop transcripts whose session has been quiet longer than
   * {@link RECENT_MS}, and those that can never be served again (their
   * session file changed or is gone, or the record is unreadable).
   */
  prune(now = Date.now()) {
    let names;
    try {
      names = readdirSync(this.dir);
    } catch {
      return 0;
    }
    let dropped = 0;
    for (const name of names) {
      const path = join(this.dir, name);
      if (name.endsWith(".tmp")) {
        try {
          if (now - statSync(path).mtimeMs > TEMP_MAX_AGE_MS) unlinkSync(path);
        } catch {
          // Gone already.
        }
        continue;
      }
      if (!NAME.test(name)) continue;
      let record;
      try {
        record = JSON.parse(readFileSync(path, "utf8"));
      } catch {
        record = undefined;
      }
      const activeAt = Number(record?.activeAt) || 0;
      if (record?.v === VERSION && now - activeAt <= RECENT_MS && current(record)) continue;
      try {
        unlinkSync(path);
        dropped += 1;
      } catch {
        // Gone already.
      }
    }
    return dropped;
  }
}
