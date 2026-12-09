/**
 * The Rex server, seen from the daemon: which terminal blocks run omp, how
 * each stands (omp reports idle / working / blocked to Rex with OSC 7501), and
 * the calls the daemon makes into one (paste a prompt and press Enter, press
 * keys, read the screen), the same as `herdr.mjs` offers for herdr.
 *
 * One WebSocket to the server's control API (`/api/control`, `rex.control.v1`)
 * over its Unix socket carries every call and, after `session.attach_all`, every
 * block's events. An event about a terminal block is answered by reading that
 * block again, so the daemon never depends on the shape of an event's data.
 * The socket is where `rex whoami` says the server listens; a Rex that is not
 * installed, not running, or too old leaves the daemon offline: sessions then
 * open the way they always did, and a retry looks again later.
 */
import { execFile } from "node:child_process";
import { EventEmitter } from "node:events";
import { chmodSync, mkdirSync, writeFileSync } from "node:fs";
import { connect } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import WebSocket from "ws";
import { ompTerminalOf } from "./terminal-session.mjs";

/** The control API revision this client is written against (Rex 0.1.0-preview.25); an older server closes the connection. */
const API_REVISION = 24;
const PROTOCOL = "rex.control.v1";
const TERMINAL = "com.superlogical.terminal";
/** Where Rex.app keeps its CLI when it is not on PATH. */
const APP_BIN = "/Applications/Rex.app/Contents/Helpers/Rex Server.rex/Contents/MacOS/rex";
const CALL_TIMEOUT_MS = 15_000;
const WHOAMI_TIMEOUT_MS = 5_000;
const RETRY_MS = [2_000, 5_000, 15_000, 30_000, 60_000];
/** The block events after which a block may run another program or report another status. */
const CHANGES = new Set(["process_changed", "program_status_changed", "program_status_removed", "child_exited"]);

/** The key names the daemon presses (dialog keys, Enter, Ctrl+U), as Rex's key events name them. */
const KEYS = {
  enter: { key: "enter" },
  esc: { key: "escape" },
  up: { key: "arrow_up" },
  down: { key: "arrow_down" },
  left: { key: "arrow_left" },
  right: { key: "arrow_right" },
  tab: { key: "tab" },
  "shift+tab": { key: "tab", mods: "shift" },
  space: { key: "space", text: " " },
  backspace: { key: "backspace" },
  "ctrl+u": { key: "key_u", mods: "ctrl" },
};
for (const letter of "yn") KEYS[letter] = { key: `key_${letter}`, text: letter };
for (const digit of "123456789") KEYS[digit] = { key: `digit_${digit}`, text: digit };

export class RexError extends Error {
  constructor(kind, message) {
    super(message);
    this.name = "RexError";
    this.kind = kind;
  }
}

/**
 * Where the server listens: the Unix socket in `rex whoami`'s `endpoint`, asked of the first of `bins` that answers.
 * @param {string[]} bins
 * @param {NodeJS.ProcessEnv} env
 */
async function serverSocket(bins, env) {
  let lastError;
  let missing = 0;
  for (const bin of bins) {
    try {
      const output = await new Promise((resolveRun, rejectRun) => {
        execFile(bin, ["whoami", "--json", "--autostart=false"], { env, timeout: WHOAMI_TIMEOUT_MS }, (error, stdout) => (error ? rejectRun(error) : resolveRun(stdout)));
      });
      return fileURLToPath(`file://${JSON.parse(output).endpoint.slice("unix://".length)}`);
    } catch (error) {
      if (error?.code === "ENOENT") missing += 1;
      lastError = error;
    }
  }
  // Rex is not installed: say so, not which spawn failed last.
  if (missing === bins.length) throw new RexError("missing", `no rex CLI at ${bins.join(" or ")}`);
  throw lastError;
}

/** The root record of a block's program status: the one its foreground program reports without an id. */
const rootRecord = (records) => (Array.isArray(records) ? records.find((record) => record?.id === undefined || record.id === "") : undefined);

/**
 * A terminal block in the shape the daemon reads a terminal in (herdr's): its foreground process, the status its
 * program reported, and when it last did. A status reported by an earlier program in the block is none.
 */
export function terminalOf(block, session, label, process, status) {
  const foreground = process?.foreground;
  const record = rootRecord(status?.records);
  const current = record !== undefined && foreground != null && record.owner?.pid === foreground.pid;
  return {
    address: block,
    session,
    label,
    foreground: foreground == null ? undefined : { pid: foreground.pid, name: foreground.name, cwd: foreground.cwd },
    status: current ? { app: record.effective_app ?? record.app, state: record.state, kind: record.kind, msg: record.msg } : null,
    status_ms: current ? Date.parse(record.updated_at) : null,
  };
}

/**
 * Rex's terminal blocks and the calls into them. Emits `terminal` (address, the terminal as read now) on every
 * change, `gone` (address) when one ends, and `online` / `offline`.
 */
export class Rex extends EventEmitter {
  /**
   * @param {{bin?: string, socket?: string, env?: NodeJS.ProcessEnv, photoDir?: string, log?: (line: string) => void, timeoutMs?: number}} [options]
   * `socket` skips asking `rex` where the server listens; `timeoutMs` is how long a welcome or a call may take.
   */
  constructor(options = {}) {
    super();
    this.kind = "rex";
    this.name = "Rex";
    this.bins = options.bin !== undefined ? [options.bin] : ["rex", APP_BIN];
    this.socket = options.socket;
    this.env = options.env ?? process.env;
    this.photoDir = options.photoDir ?? join(tmpdir(), "omp-mobile-rex-photos");
    this.log = options.log ?? (() => undefined);
    this.timeoutMs = options.timeoutMs ?? CALL_TIMEOUT_MS;
    /** Photos are written beside the server (it listens on a local socket) and pasted as paths. */
    this.canPaste = true;
    this.maxPhotoBytes = undefined;
    this.online = false;
    /** @type {Map<string, any>} block id → terminal */
    this.terminals = new Map();
    /** @type {Map<string, string>} block id → session id, for every terminal block seen */
    this.sessionOf = new Map();
    /** @type {Map<string, string>} session id → its label, which names a block's session on the phone */
    this.labels = new Map();
    this.stopped = false;
    this.failures = 0;
    /** @type {WebSocket | undefined} */
    this.ws = undefined;
    this.nextId = 0;
    /** @type {Map<string, {resolve: (value: any) => void, reject: (error: Error) => void, timer: NodeJS.Timeout}>} */
    this.pending = new Map();
    this.retry = undefined;
    /** Why the last try failed, once logged: a Rex that stays away is logged once, not every retry. */
    this.problem = undefined;
  }

  /** Connect and attach to every session. Resolves either way: `online` says how it went. */
  async start() {
    if (this.stopped) return;
    try {
      const socket = this.socket ?? (await serverSocket(this.bins, this.env));
      // Closed while `rex whoami` answered: a connection now would outlive the daemon's close.
      if (this.stopped) return;
      await this.open(socket);
      const attached = await this.call("session.attach_all", { event_scope: "all" });
      const sessions = Array.isArray(attached?.sessions) ? attached.sessions : [];
      for (const session of sessions) this.labels.set(session.session_id, session.label);
      const lists = await Promise.all(sessions.map((session) => this.call("session.list_blocks", { session_id: session.session_id })));
      const blocks = lists.flatMap((list, index) =>
        (list?.blocks ?? []).filter((block) => block.creator_name === TERMINAL).map((block) => [block.block_id, sessions[index].session_id]),
      );
      await Promise.all(blocks.map(([block, session]) => this.refresh(block, session)));
      // Closed, or Rex went away, while the blocks were read: not online after all.
      if (this.ws === undefined) throw new RexError("closed", "rex went away");
      this.online = true;
      this.failures = 0;
      this.problem = undefined;
      this.emit("online");
    } catch (error) {
      const problem = error instanceof Error ? error.message : String(error);
      if (problem !== this.problem) this.log(`rex: not available (${problem}); sessions open without it`);
      this.problem = problem;
      this.drop();
    }
  }

  /** The control connection: open once the server's welcome, its first message, speaks our protocol. */
  open(socket) {
    return new Promise((resolveOpen, rejectOpen) => {
      const ws = new WebSocket("ws://localhost/api/control", PROTOCOL, { createConnection: () => connect(socket) });
      this.ws = ws;
      let welcomed = false;
      const refuse = (error) => {
        clearTimeout(silence);
        rejectOpen(error);
        ws.terminate();
      };
      const silence = setTimeout(() => refuse(new RexError("timeout", "rex did not welcome the connection")), this.timeoutMs);
      ws.on("open", () => ws.send(JSON.stringify({ type: "hello", api_revision: API_REVISION, api_min_revision: API_REVISION, client: { kind: "other", name: "omp-mobile" } })));
      ws.on("message", (data) => {
        let message;
        try {
          message = JSON.parse(data.toString());
        } catch {
          return;
        }
        if (!welcomed) {
          if (message?.type !== "welcome" || message.protocol !== PROTOCOL) {
            refuse(new RexError("unsupported", `rex answered ${message?.type} ${message?.protocol ?? ""}, not a ${PROTOCOL} welcome`));
            return;
          }
          welcomed = true;
          clearTimeout(silence);
          resolveOpen();
          return;
        }
        this.onMessage(message);
      });
      ws.on("error", (error) => {
        if (!welcomed) refuse(error);
      });
      ws.on("close", (code, reason) => {
        if (!welcomed) refuse(new RexError("closed", `rex closed the connection (${code}${reason.length > 0 ? ` ${reason}` : ""})`));
        if (this.ws === ws) this.drop();
      });
    });
  }

  onMessage(message) {
    if (message.type === "response") {
      const pending = this.pending.get(message.id);
      if (pending === undefined) return;
      this.pending.delete(message.id);
      clearTimeout(pending.timer);
      if (message.error != null) pending.reject(new RexError(message.error.code ?? "error", message.error.message ?? String(message.error.code)));
      else pending.resolve(message.payload);
      return;
    }
    if (message.type !== "event") return;
    const event = message.payload;
    if (event?.type === "session_created") {
      this.labels.set(event.payload?.session?.session_id, event.payload?.session?.label);
      return;
    }
    if (event?.type === "session_destroyed") {
      const session = event.payload?.session_id;
      this.labels.delete(session);
      for (const [block, owner] of [...this.sessionOf]) if (owner === session) this.forget(block);
      return;
    }
    if (event?.type !== "session_event") return;
    const session = event.payload?.session_id;
    const inner = event.payload?.event;
    if (inner?.type === "session_label_changed" && typeof inner.payload?.label === "string") {
      this.labels.set(session, inner.payload.label);
      for (const [block, owner] of this.sessionOf) if (owner === session) void this.refresh(block, session);
      return;
    }
    const block = inner?.payload?.block_id;
    if (typeof session !== "string" || typeof block !== "string") return;
    if (inner.type === "block_closed") this.forget(block);
    else if (inner.type === "block_event" && inner.payload.creator_name === TERMINAL && CHANGES.has(inner.payload.name)) void this.refresh(block, session);
  }

  call(method, payload = {}, timeoutMs = this.timeoutMs) {
    const ws = this.ws;
    if (ws === undefined || ws.readyState !== WebSocket.OPEN) return Promise.reject(new RexError("offline", "rex is not connected"));
    const id = String(++this.nextId);
    return new Promise((resolveCall, rejectCall) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        rejectCall(new RexError("timeout", `rex ${method} timed out`));
      }, timeoutMs);
      this.pending.set(id, { resolve: resolveCall, reject: rejectCall, timer });
      ws.send(JSON.stringify({ type: "request", id, method, payload }));
    });
  }

  /** A method of terminal block `address`. */
  method(address, method, args = {}) {
    const session = this.sessionOf.get(address);
    if (session === undefined) return Promise.reject(new RexError("not_found", `no Rex block ${address}`));
    return this.call("block.method", { session_id: session, block_id: address, method, args });
  }

  /** An input event (`key`, `paste`) into terminal block `address`; they go in in the order sent. */
  input(address, type, payload) {
    const session = this.sessionOf.get(address);
    if (session === undefined) return Promise.reject(new RexError("not_found", `no Rex block ${address}`));
    return this.call("block.event", { session_id: session, block_id: address, event: { type, payload } });
  }

  /** Read one block again; one that is gone is forgotten. */
  async refresh(address, session = this.sessionOf.get(address)) {
    if (session === undefined) return undefined;
    this.sessionOf.set(address, session);
    let terminal;
    try {
      terminal = await this.read(address);
    } catch (error) {
      if (error instanceof RexError && (error.kind === "not_found" || error.kind === "session_not_found")) this.forget(address);
      return undefined;
    }
    // Closed while it was being read.
    if (!this.sessionOf.has(address)) return undefined;
    this.terminals.set(address, terminal);
    this.emit("terminal", address, terminal);
    return terminal;
  }

  forget(address) {
    this.sessionOf.delete(address);
    if (!this.terminals.delete(address)) return;
    this.emit("gone", address);
  }

  /** Lost (or never had) Rex: offline now, every block gone, another try later. */
  drop() {
    const wasOnline = this.online;
    this.online = false;
    const ws = this.ws;
    this.ws = undefined;
    ws?.terminate();
    for (const pending of this.pending.values()) {
      clearTimeout(pending.timer);
      pending.reject(new RexError("closed", "rex went away"));
    }
    this.pending.clear();
    for (const address of [...this.terminals.keys()]) this.forget(address);
    this.sessionOf.clear();
    this.labels.clear();
    if (wasOnline) this.emit("offline");
    if (this.stopped || this.retry !== undefined) return;
    const wait = RETRY_MS[Math.min(this.failures, RETRY_MS.length - 1)];
    this.failures += 1;
    this.retry = setTimeout(() => {
      this.retry = undefined;
      void this.start();
    }, wait);
    this.retry.unref?.();
  }

  /** The Rex block whose omp is process `pid`; undefined when there is none (offline, Rex has none: they all went). */
  ompTerminal(pid) {
    return ompTerminalOf(this.terminals.values(), pid);
  }

  terminal(address) {
    return this.terminals.get(address);
  }

  /** The block as it is now, read from the server (not the copy the last event left). */
  async read(address) {
    const session = this.sessionOf.get(address);
    const [process, status] = await Promise.all([this.method(address, "process"), this.method(address, "program_status")]);
    return terminalOf(address, session, this.labels.get(session), process, status);
  }

  /** What the phone is told about where the session runs: the Rex session the block is in. */
  where(terminal) {
    return { terminal: terminal.label ?? terminal.address };
  }

  /** Paste `text` and press Enter. Rex has no draft to wait for: nobody types there while the phone drives it. */
  async send(address, text) {
    await this.input(address, "paste", { text });
    await this.keys(address, ["enter"]);
  }

  /** Write a photo where the terminal's omp can read it (the server is on this computer); resolves to its path. */
  async put(_address, name, base64) {
    mkdirSync(this.photoDir, { recursive: true });
    // Only the owner reads the phone's photos, also in a folder that was there already.
    chmodSync(this.photoDir, 0o700);
    const path = join(this.photoDir, name);
    writeFileSync(path, Buffer.from(base64, "base64"), { mode: 0o600 });
    return path;
  }

  /** Paste each text into the terminal, without Enter: one paste each, as a terminal brackets it. */
  async paste(address, texts) {
    for (const text of texts) await this.input(address, "paste", { text });
  }

  /** Key names as the daemon presses them (`KEYS`); dialogs allow only those (`TerminalSession`'s `DIALOG_KEYS`). */
  async keys(address, keys) {
    for (const name of keys) await this.input(address, "key", KEYS[name]);
  }

  /** omp's stop key: Escape. */
  interrupt(address) {
    return this.keys(address, ["esc"]);
  }

  /** The screen as text: the last rows of what the terminal holds (its screen and scrollback come as one text). */
  async screen(address) {
    const { rows, columns } = await this.method(address, "size");
    // Enough bytes for the screen at four bytes a cell; the tail is read from where they start.
    const want = Math.min(983_040, rows * (columns * 4 + 1));
    const first = await this.method(address, "format", { format: "text", trim: true, max_bytes: want });
    const text = first.id === undefined ? first.content : await this.tail(address, first.id, first.total, want);
    return text.split("\n").slice(-rows).join("\n");
  }

  /** The last `want` bytes (or a little more) of result `id`, `total` bytes long. */
  async tail(address, id, total, want) {
    const parts = [];
    let offset = Math.max(0, total - want);
    for (;;) {
      const part = await this.method(address, "blob_read", { id, offset, max_bytes: want });
      parts.push(part.data);
      offset += Buffer.byteLength(part.data);
      if (part.eof || part.data === "") return parts.join("");
    }
  }

  close() {
    this.stopped = true;
    clearTimeout(this.retry);
    this.retry = undefined;
    this.drop();
  }
}
