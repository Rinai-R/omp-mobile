/**
 * herdr-core, seen from the daemon: which terminals run omp, how each stands
 * (omp reports idle / working / blocked through herdr), and the few calls the
 * daemon makes into one (type a prompt, press keys, interrupt, read the screen,
 * put a photo beside it and paste its path).
 *
 * Two `hc connect` processes speak herdr's JSON-RPC lines: one for calls, one
 * for `events.subscribe` (a subscription takes its connection over). Any event
 * about a terminal is answered by reading that terminal again, so the daemon
 * never depends on the shape of an event's data. A herdr that is not there, or
 * goes away, leaves the daemon offline: sessions then open the way they always
 * did, and a retry looks again later. A paste opens a third, short-lived one in
 * herdr's framed mode, the only way to type into a terminal without Enter.
 */
import { spawn } from "node:child_process";
import { EventEmitter } from "node:events";
import { createInterface } from "node:readline";
import { ompTerminalOf } from "./terminal-session.mjs";

/** The protocol generation this client speaks, and the calls it needs. */
const GENERATION = 1;
const NEEDED = ["terminal.list", "terminal.get", "terminal.read", "terminal.send", "terminal.keys", "terminal.interrupt", "events.subscribe"];
const CALL_TIMEOUT_MS = 15_000;
/** `terminal.send` waits for the owner's draft (up to a minute) before typing: it gets longer. */
const SEND_TIMEOUT_MS = 90_000;
/** A photo goes to herdr as base64 in one `terminal.put` call: at most 8 MB (herdr's limit; TerminalSession refuses more). */
const PUT_TIMEOUT_MS = 60_000;
/** herdr's `terminal.put` takes at most this many bytes per file (herdr-core `put.rs` `MAX_BYTES`, 8 << 20). */
export const MAX_PUT_BYTES = 8 << 20;
const PASTE_TIMEOUT_MS = 10_000;
/** What pasting needs: a file beside the terminal, a stream into it, and input that is not a person's typing. */
const PASTE_METHODS = ["terminal.put", "terminal.attach"];
const PASTE_FEATURES = ["framed", "automatic_input"];
/** herdr's frame kinds (see its schema README): JSON-RPC or stream bytes, end of a channel, input that is no person's. */
const FRAME_DATA = 0;
const FRAME_CLOSE = 2;
const FRAME_AUTOMATIC_INPUT = 6;
/** herdr beats every 15 s; nothing for this long means the subscription is gone. */
const SILENCE_MS = 45_000;
const RETRY_MS = [2_000, 5_000, 15_000, 30_000, 60_000];

export class HerdrError extends Error {
  constructor(kind, message) {
    super(message);
    this.name = "HerdrError";
    this.kind = kind;
  }
}

/**
 * The environment for `hc`: without the variables that would make herdr take
 * the daemon for a program in one of its terminals (the daemon may itself have
 * been started from one).
 */
function clientEnv(env) {
  const clean = { ...env };
  for (const name of ["HC_TERMINAL_ID", "HC_SCOPE", "HC_TERMINAL_SOCKET"]) delete clean[name];
  return clean;
}

/** One `hc connect`: JSON-RPC requests out, answers and notifications in. */
class Connection extends EventEmitter {
  constructor(bin, env) {
    super();
    this.nextId = 0;
    /** @type {Map<number, {resolve: (value: any) => void, reject: (error: Error) => void, timer: NodeJS.Timeout}>} */
    this.pending = new Map();
    this.closed = false;
    this.child = spawn(bin, ["connect"], { env, stdio: ["pipe", "pipe", "ignore"] });
    this.child.on("error", (error) => this.end(error));
    this.child.on("exit", () => this.end(new HerdrError("closed", "hc connect exited")));
    this.child.stdin.on("error", () => undefined);
    createInterface({ input: this.child.stdout, crlfDelay: Infinity }).on("line", (line) => this.onLine(line));
  }

  onLine(line) {
    let message;
    try {
      message = JSON.parse(line);
    } catch {
      return;
    }
    if (message.id !== undefined && message.id !== null) {
      const pending = this.pending.get(message.id);
      if (pending === undefined) return;
      this.pending.delete(message.id);
      clearTimeout(pending.timer);
      if (message.error !== undefined) pending.reject(new HerdrError(message.error.kind ?? "error", message.error.message ?? String(message.error.kind)));
      else pending.resolve(message.result);
      return;
    }
    if (typeof message.method === "string") this.emit("notification", message.method, message.params ?? {});
  }

  call(method, params = {}, timeoutMs = CALL_TIMEOUT_MS) {
    if (this.closed) return Promise.reject(new HerdrError("closed", "herdr is not connected"));
    const id = ++this.nextId;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new HerdrError("timeout", `herdr ${method} timed out`));
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      this.child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
    });
  }

  end(error) {
    if (this.closed) return;
    this.closed = true;
    for (const pending of this.pending.values()) {
      clearTimeout(pending.timer);
      pending.reject(error);
    }
    this.pending.clear();
    try {
      this.child.kill();
    } catch {
      // Already gone.
    }
    this.emit("closed", error);
  }
}

/**
 * Paste into a terminal: `hc connect` in framed mode, attached to the terminal
 * without taking it over (`resumed`: it neither sizes the terminal nor counts
 * as active), each text bracketed as a terminal pastes it, sent as herdr's
 * automatic input. As that, it is not taken for the owner typing: herdr's own
 * sends still wait for the owner's draft, not for this paste.
 * @param {string} bin
 * @param {NodeJS.ProcessEnv} env
 * @param {string} address
 * @param {string[]} texts
 * @param {number} timeoutMs
 */
async function pasteInto(bin, env, address, texts, timeoutMs) {
  const child = spawn(bin, ["connect"], { env, stdio: ["pipe", "pipe", "ignore"] });
  child.stdin.on("error", () => undefined);
  let framed = false;
  let buffered = Buffer.alloc(0);
  let nextId = 0;
  /** Answers by id. */
  const waiting = new Map();
  /** The stream's end: herdr's CLOSE once the paste went in, or the connection failing first. */
  let ending;
  const frame = (channel, kind, payload) => {
    const head = Buffer.alloc(9);
    head.writeUInt32LE(channel, 0);
    head.writeUInt8(kind, 4);
    head.writeUInt32LE(payload.length, 5);
    child.stdin.write(Buffer.concat([head, payload]));
  };
  const answer = (message) => {
    const pending = waiting.get(message?.id);
    if (pending === undefined) return;
    waiting.delete(message.id);
    if (message.error !== undefined) pending.reject(new HerdrError(message.error.kind ?? "error", message.error.message ?? String(message.error.kind)));
    else pending.resolve(message.result);
  };
  const parse = (text) => {
    try {
      return JSON.parse(text);
    } catch {
      return undefined;
    }
  };
  const call = (method, params) =>
    new Promise((resolve, reject) => {
      const id = ++nextId;
      waiting.set(id, { resolve, reject });
      const text = JSON.stringify({ jsonrpc: "2.0", id, method, params });
      if (framed) frame(0, FRAME_DATA, Buffer.from(text));
      else child.stdin.write(`${text}\n`);
    });
  const fail = (error) => {
    for (const pending of waiting.values()) pending.reject(error);
    waiting.clear();
    ending?.reject(error);
  };
  child.on("error", fail);
  child.on("exit", () => fail(new HerdrError("closed", "hc connect exited")));
  child.stdout.on("data", (chunk) => {
    buffered = Buffer.concat([buffered, chunk]);
    for (;;) {
      if (!framed) {
        const end = buffered.indexOf(10);
        if (end === -1) return;
        const message = parse(buffered.subarray(0, end).toString("utf8"));
        buffered = buffered.subarray(end + 1);
        // The reply to `hello` is the last line: framed from the next byte on.
        if (message?.result?.framed === true) framed = true;
        answer(message);
        continue;
      }
      if (buffered.length < 9) return;
      const length = buffered.readUInt32LE(5);
      if (buffered.length < 9 + length) return;
      const channel = buffered.readUInt32LE(0);
      const kind = buffered.readUInt8(4);
      const payload = buffered.subarray(9, 9 + length);
      buffered = buffered.subarray(9 + length);
      if (kind === FRAME_CLOSE) ending?.resolve();
      else if (channel === 0) answer(parse(payload.toString("utf8")));
    }
  });
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new HerdrError("timeout", "herdr did not take the paste in time")), timeoutMs);
  });
  try {
    await Promise.race([
      (async () => {
        await call("hello", { generation: GENERATION, framed: true });
        const terminal = await call("terminal.get", { terminal: address });
        const attached = await call("terminal.attach", { terminal: address, cols: terminal.cols, rows: terminal.rows, resumed: true });
        if (attached?.automatic_input !== true) throw new HerdrError("unsupported", "herdr cannot paste into that terminal without typing as its owner; update herdr-core");
        const bytes = texts.map((text) => `\x1b[200~${text}\x1b[201~`).join("");
        // herdr answers the CLOSE once everything before it went in.
        const done = new Promise((resolve, reject) => {
          ending = { resolve, reject };
        });
        frame(attached.channel, FRAME_AUTOMATIC_INPUT, Buffer.from(bytes));
        frame(attached.channel, FRAME_CLOSE, Buffer.alloc(0));
        await done;
      })(),
      timeout,
    ]);
  } finally {
    clearTimeout(timer);
    child.kill();
  }
}

/**
 * herdr's terminals and the calls into them. Emits `terminal` (address, the
 * terminal as read now) on every change, `gone` (address) when one ends, and
 * `online` / `offline`.
 */
export class Herdr extends EventEmitter {
  /** @param {{bin?: string, env?: NodeJS.ProcessEnv, log?: (line: string) => void, pasteTimeoutMs?: number}} [options] */
  constructor(options = {}) {
    super();
    this.kind = "herdr";
    this.name = "herdr";
    this.maxPhotoBytes = MAX_PUT_BYTES;
    this.bin = options.bin ?? "hc";
    this.env = clientEnv(options.env ?? process.env);
    this.log = options.log ?? (() => undefined);
    this.pasteTimeoutMs = options.pasteTimeoutMs ?? PASTE_TIMEOUT_MS;
    this.online = false;
    /** @type {Map<string, any>} */
    this.terminals = new Map();
    this.stopped = false;
    this.failures = 0;
    /** @type {Connection | undefined} */
    this.control = undefined;
    /** @type {Connection | undefined} */
    this.events = undefined;
    this.retry = undefined;
    this.silence = undefined;
    /** Why the last try failed, once logged: a herdr that stays away is logged once, not every retry. */
    this.problem = undefined;
    /** What the connected herdr offers, from its `hello`. */
    this.methods = [];
    this.features = [];
  }

  /** Whether photos can be pasted into its terminals: herdr-core 0.1.23 and later. */
  get canPaste() {
    return PASTE_METHODS.every((method) => this.methods.includes(method)) && PASTE_FEATURES.every((feature) => this.features.includes(feature));
  }

  /** Connect and subscribe. Resolves either way: `online` says how it went. */
  async start() {
    if (this.stopped) return;
    try {
      const control = new Connection(this.bin, this.env);
      this.control = control;
      const hello = await control.call("hello", { generation: GENERATION });
      const methods = Array.isArray(hello?.methods) ? hello.methods : [];
      const missing = NEEDED.filter((method) => !methods.includes(method));
      if (hello?.generation !== GENERATION || missing.length > 0) {
        throw new HerdrError("unsupported", `herdr speaks generation ${hello?.generation}${missing.length > 0 ? `, without ${missing.join(", ")}` : ""}`);
      }
      this.methods = methods;
      this.features = Array.isArray(hello?.features) ? hello.features : [];
      const events = new Connection(this.bin, this.env);
      this.events = events;
      await events.call("hello", { generation: GENERATION });
      const snapshot = await events.call("events.subscribe", {});
      this.terminals = new Map((snapshot?.terminals ?? []).map((terminal) => [terminal.address, terminal]));
      // `terminal.list` leaves out a terminal's foreground; one `get` each fills it in.
      await Promise.all([...this.terminals.keys()].map((address) => this.refresh(address)));
      events.on("notification", (method, params) => this.onNotification(method, params));
      const lost = () => this.drop();
      events.on("closed", lost);
      control.on("closed", lost);
      this.armSilence();
      this.online = true;
      this.failures = 0;
      this.problem = undefined;
      this.emit("online");
    } catch (error) {
      const problem = error instanceof Error ? error.message : String(error);
      if (problem !== this.problem) this.log(`herdr: not available (${problem}); sessions open without it`);
      this.problem = problem;
      this.drop();
    }
  }

  onNotification(method, params) {
    this.armSilence();
    if (method !== "event") return;
    const address = typeof params.terminal === "string" ? params.terminal : undefined;
    if (address === undefined) return;
    if (params.type === "removed") {
      this.forget(address);
      return;
    }
    void this.refresh(address);
  }

  /** Read one terminal again; one that is gone is forgotten. */
  async refresh(address) {
    let terminal;
    try {
      terminal = await this.control.call("terminal.get", { terminal: address });
    } catch (error) {
      if (error instanceof HerdrError && error.kind !== "timeout" && error.kind !== "closed") this.forget(address);
      return undefined;
    }
    if (terminal?.state !== undefined && terminal.state !== "live") {
      this.forget(address);
      return undefined;
    }
    this.terminals.set(address, terminal);
    this.emit("terminal", address, terminal);
    return terminal;
  }

  forget(address) {
    if (!this.terminals.delete(address)) return;
    this.emit("gone", address);
  }

  armSilence() {
    clearTimeout(this.silence);
    this.silence = setTimeout(() => this.drop(), SILENCE_MS);
    this.silence.unref?.();
  }

  /** Lost (or never had) herdr: offline now, every terminal gone, another try later. */
  drop() {
    clearTimeout(this.silence);
    const wasOnline = this.online;
    this.online = false;
    this.control?.end(new HerdrError("closed", "herdr went away"));
    this.events?.end(new HerdrError("closed", "herdr went away"));
    this.control = undefined;
    this.events = undefined;
    for (const address of [...this.terminals.keys()]) this.forget(address);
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

  /** The herdr terminal whose omp is process `pid`; undefined when there is none (or herdr is offline). */
  ompTerminal(pid) {
    return this.online ? ompTerminalOf(this.terminals.values(), pid) : undefined;
  }

  terminal(address) {
    return this.terminals.get(address);
  }

  /** The terminal as herdr has it now (not the copy the last event left). */
  read(address) {
    return this.call("terminal.get", { terminal: address });
  }

  /** What the phone is told about where the session runs (`herdrTerminal` for apps before Rex). */
  where(terminal) {
    return { terminal: terminal.address, herdrTerminal: terminal.address };
  }

  call(method, params, timeoutMs) {
    if (!this.online || this.control === undefined) return Promise.reject(new HerdrError("offline", "herdr is not connected"));
    return this.control.call(method, params, timeoutMs);
  }

  /** Paste `text` and press Enter, once the owner's draft is sent or cleared (herdr waits for it). */
  send(address, text) {
    return this.call("terminal.send", { terminal: address, text }, SEND_TIMEOUT_MS);
  }

  /** Write a file beside the terminal (on its machine); resolves to its path there. */
  async put(address, name, base64) {
    return (await this.call("terminal.put", { terminal: address, name, data: base64 }, PUT_TIMEOUT_MS)).path;
  }

  /** Paste each text into the terminal, without Enter (see `canPaste`). */
  paste(address, texts) {
    return pasteInto(this.bin, this.env, address, texts, this.pasteTimeoutMs);
  }

  keys(address, keys) {
    return this.call("terminal.keys", { terminal: address, keys });
  }

  interrupt(address) {
    return this.call("terminal.interrupt", { terminal: address });
  }

  /** The screen as text (no history: a dialog is on the screen). */
  async screen(address) {
    const read = await this.call("terminal.read", { terminal: address, lines: 0 });
    return typeof read?.text === "string" ? read.text : "";
  }

  close() {
    this.stopped = true;
    clearTimeout(this.retry);
    this.retry = undefined;
    this.drop();
  }
}
