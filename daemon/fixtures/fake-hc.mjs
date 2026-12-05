#!/usr/bin/env node
/**
 * A fake `hc connect` for tests: herdr-core's JSON-RPC lines over stdio, its
 * terminals read from the JSON file FAKE_HC_STATE (re-read on every call, so a
 * test changes the world by rewriting it; see world-file.mjs for how it is
 * written), every call appended to FAKE_HC_LOG.
 * `events.subscribe` answers with a snapshot, then reports each change of a
 * terminal it sees in the file as an event, with a heartbeat.
 * `hello` with `framed` switches to herdr's frames: `terminal.attach` opens a
 * channel whose input is logged as `input` (its frame kind and text).
 * The terminal's screen answers a paste and Ctrl+U as omp's composer would
 * (`╰─ …` its last line), by `pasteAs[t]`: "image" (default: one image chip
 * per pasted path), "text" (the paths stay as text, with omp's status), or
 * "nothing" (no change). `keepOnCtrlU` leaves the composer as it is; `ctrlUShows`
 * is what Ctrl+U leaves on it (omp's prediction coming back). As on a loaded
 * machine: `slowPaste` (ms) takes a paste that much later, `lingerOnKill` (ms)
 * keeps a killed connection going that long before it exits.
 * Never talks to a real herdr-core.
 */
import { appendFileSync } from "node:fs";
import { readWorld, writeWorld } from "./world-file.mjs";

if (process.argv[2] !== "connect") {
  process.stderr.write("fake hc: only `connect`\n");
  process.exit(2);
}
const stateFile = process.env.FAKE_HC_STATE;
const logFile = process.env.FAKE_HC_LOG;
const METHODS = ["hello", "terminal.list", "terminal.get", "terminal.read", "terminal.send", "terminal.keys", "terminal.interrupt", "terminal.put", "terminal.attach", "events.subscribe"];
const FEATURES = ["framed", "attach", "events", "status", "automatic_input"];

const world = () => readWorld(stateFile);
let framed = false;
const frame = (channel, kind, payload) => {
  const head = Buffer.alloc(9);
  head.writeUInt32LE(channel, 0);
  head.writeUInt8(kind, 4);
  head.writeUInt32LE(payload.length, 5);
  process.stdout.write(Buffer.concat([head, payload]));
};
const out = (value) => (framed ? frame(0, 0, Buffer.from(JSON.stringify(value))) : process.stdout.write(`${JSON.stringify(value)}\n`));
// Each call with the pid of the connection that took it: a test can wait for a connection it had killed to be gone.
const log = (value) => {
  if (logFile) appendFileSync(logFile, `${JSON.stringify({ ...value, pid: process.pid })}\n`);
};
const find = (name) => world().terminals.find((terminal) => terminal.address === name || terminal.name === name);

process.on("SIGTERM", () => {
  const linger = world().lingerOnKill;
  if (Number.isInteger(linger)) setTimeout(() => process.exit(143), linger);
  else process.exit(143);
});

/**
 * Replace the composer line (the screen's last `╰─` line) of terminal `address`, with `status` lines above it.
 * `onlyIfShown`: leave a screen without a composer line (a dialog) alone.
 */
function setComposer(address, composer, status = [], onlyIfShown = false) {
  const state = world();
  const lines = (state.screens?.[address] ?? "").split("\n");
  const at = lines.findLastIndex((line) => line.startsWith("╰─"));
  if (at === -1 && onlyIfShown) return;
  if (at !== -1) lines.splice(at, 1);
  state.screens = { ...state.screens, [address]: [...lines.filter((line) => line !== ""), ...status, `╰─ ${composer}`].join("\n") };
  writeWorld(stateFile, state);
}

function pasted(address, text) {
  const paths = [...text.matchAll(/\x1b\[200~(.*?)\x1b\[201~/gs)].map((match) => match[1]);
  const as = world().pasteAs?.[address] ?? "image";
  if (as === "image") setComposer(address, paths.map((_, index) => `\uf03e #${index + 1}`).join(" "));
  if (as === "text") setComposer(address, paths.join(" "), [" Pasted path is not a supported image"]);
}
let seq = 0;
let watching;
/** Attached channels: the terminal each one is for. */
const channels = new Map();

let pending = Buffer.alloc(0);
process.stdin.on("data", (chunk) => {
  pending = Buffer.concat([pending, chunk]);
  for (;;) {
    if (!framed) {
      const end = pending.indexOf(10);
      if (end === -1) return;
      const line = pending.subarray(0, end).toString("utf8");
      pending = pending.subarray(end + 1);
      if (line.trim() !== "") onCall(line);
      continue;
    }
    if (pending.length < 9) return;
    const length = pending.readUInt32LE(5);
    if (pending.length < 9 + length) return;
    const channel = pending.readUInt32LE(0);
    const kind = pending.readUInt8(4);
    const payload = pending.subarray(9, 9 + length);
    pending = pending.subarray(9 + length);
    if (channel === 0) onCall(payload.toString("utf8"));
    else if (kind === 2) {
      log({ method: "close", params: { terminal: channels.get(channel) } });
      channels.delete(channel);
      // `hangPaste`: a herdr that never finishes the paste; `exitOnPaste`: a connection that dies before it does.
      if (world().exitOnPaste === true) process.exit(1);
      if (world().hangPaste !== true) frame(channel, 2, Buffer.alloc(0));
    } else {
      const terminal = channels.get(channel);
      const text = payload.toString("utf8");
      const take = () => {
        log({ method: "input", params: { terminal, kind, text } });
        pasted(terminal, text);
      };
      const slow = world().slowPaste;
      if (Number.isInteger(slow)) setTimeout(take, slow);
      else take();
    }
  }
});

function onCall(line) {
  const { id, method, params = {} } = JSON.parse(line);
  log({ method, params });
  const ok = (result) => out({ jsonrpc: "2.0", id, result });
  const fail = (kind, message) => out({ jsonrpc: "2.0", id, error: { kind, message } });
  const state = world();
  if (state.down === true) {
    process.exit(1);
  }
  switch (method) {
    case "hello":
      ok({ generation: state.generation ?? 1, methods: state.methods ?? METHODS, features: state.features ?? FEATURES, framed: params.framed === true, core: { id: "fake", name: "fake" } });
      if (params.framed === true) framed = true;
      return undefined;
    case "terminal.list":
      return ok({ terminals: state.terminals, machines: [], hidden_finished: 0 });
    case "terminal.get": {
      const terminal = find(params.terminal);
      return terminal ? ok(terminal) : fail("not_found", `no terminal ${params.terminal}`);
    }
    case "terminal.read": {
      // `screenSeq[t]`: the next reads of t, one each, before `screens[t]` (a screen omp is still drawing).
      const queue = state.screenSeq?.[params.terminal];
      if (Array.isArray(queue) && queue.length > 0) {
        const text = queue.shift();
        writeWorld(stateFile, state);
        return ok({ text, complete: true, how: "screen" });
      }
      return ok({ text: state.screens?.[params.terminal] ?? "", complete: true, how: "screen" });
    }
    case "terminal.send": {
      const terminal = find(params.terminal);
      if (terminal?.status?.state === "blocked" && params.force !== true) return fail("blocked", "it is blocked");
      if (typeof params.if === "string" && terminal?.status?.state !== params.if) return fail("status_mismatch", `it is ${terminal?.status?.state}`);
      // omp submits the composer: what was pasted and the text go out together.
      setComposer(terminal?.address, "", [], true);
      return ok({ turn: terminal?.turn ?? 0, status: terminal?.status?.state ?? null, started: true });
    }
    case "terminal.put":
      if (!find(params.terminal)) return fail("not_found", `no terminal ${params.terminal}`);
      return ok({ path: `/fake/files/${params.terminal}/${params.name}`, bytes: Buffer.from(params.data, "base64").length });
    case "terminal.attach": {
      const terminal = find(params.terminal);
      if (!terminal) return fail("not_found", `no terminal ${params.terminal}`);
      const channel = channels.size + 1;
      channels.set(channel, terminal.address);
      return ok({ channel, terminal, resize_notifications: false, automatic_input: state.attachAutomaticInput ?? (state.features ?? FEATURES).includes("automatic_input") });
    }
    case "terminal.keys":
      // Ctrl+U clears the composer; Enter submits it.
      // `ctrlUShows`: what omp puts back on the emptied line (its prediction).
      if (params.keys?.includes("ctrl+u") && state.keepOnCtrlU !== true) setComposer(find(params.terminal)?.address, state.ctrlUShows ?? "", [], true);
      if (params.keys?.includes("enter")) setComposer(find(params.terminal)?.address, "", [], true);
      return ok({ turn: find(params.terminal)?.turn ?? 0, status: find(params.terminal)?.status?.state ?? null });
    case "terminal.interrupt":
      return ok({ key: "esc", outcome: "stopped" });
    case "events.subscribe": {
      ok({ seq: ++seq, channel: null, terminals: state.terminals });
      let last = new Map(state.terminals.map((terminal) => [terminal.address, JSON.stringify(terminal)]));
      clearInterval(watching);
      watching = setInterval(() => {
        const now = world();
        if (now.down === true) process.exit(1);
        const next = new Map(now.terminals.map((terminal) => [terminal.address, JSON.stringify(terminal)]));
        for (const [address, text] of next) {
          if (last.get(address) !== text) out({ jsonrpc: "2.0", method: "event", params: { seq: ++seq, terminal: address, type: last.has(address) ? "status" : "created", data: JSON.parse(text).status ?? null } });
        }
        for (const address of last.keys()) {
          if (!next.has(address)) out({ jsonrpc: "2.0", method: "event", params: { seq: ++seq, terminal: address, type: "removed", data: null } });
        }
        last = next;
      }, 30);
      return undefined;
    }
    default:
      return fail("unknown_method", method);
  }
}
