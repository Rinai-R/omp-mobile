/**
 * A fake Rex server for tests: the control API (`rex.control.v1`) over a
 * WebSocket on a Unix socket, in the test's own process. Its world is plain
 * objects the test changes with `set` (each change is reported as the block
 * event a real server sends: `process_changed` and `program_status_changed`),
 * and every request is kept in `calls`.
 *
 * A block's screen answers input as omp's composer would (`╰─ …` its last
 * line): a paste of an image path becomes one image chip (`pasteAs`: "image",
 * the default, or "text": the path stays as text with omp's status), Ctrl+U
 * clears it, Enter submits it. `format` gives the screen (as if all of it were
 * scrollback and screen) in parts of `max_bytes`, read on with `blob_read`.
 * As a slow or broken server: `world.slow` (ms) answers block methods that
 * much later (worked out when asked), `world.hang` names a block method it
 * never answers, `options.protocol` is the protocol its welcome names, and
 * `options.silent` never sends one.
 * Never talks to a real Rex.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { WebSocketServer } from "ws";

const TERMINAL = "com.superlogical.terminal";

/** An omp in block `block`, process `pid`, that reported `state` (its owner is that omp). */
export function ompBlock(block, pid, state = "idle", extra = {}) {
  return {
    block_id: block,
    session_id: "session:one",
    foreground: { pid, name: "omp", cwd: "/tmp" },
    records: [{ state, app: "omp", effective_app: "omp", updated_at: "2026-12-09T08:00:00.100+08:00", owner: { pid, name: "omp" } }],
    screen: "╰─",
    rows: 24,
    columns: 80,
    ...extra,
  };
}

/**
 * @param {any[]} blocks
 * @param {{revision?: number, sessions?: {session_id: string, label: string}[]}} [options] `revision`: the newest API
 *   revision the server speaks (a client that needs a newer one is closed with 1008, as Rex does).
 */
export async function fakeRex(blocks, options = {}) {
  const dir = mkdtempSync(join(tmpdir(), "omp-mobile-rex-"));
  const socket = join(dir, "server sock");
  const world = { blocks, sessions: options.sessions ?? [{ session_id: "session:one", label: "work" }], pasteAs: "image" };
  const calls = [];
  const clients = new Set();
  const blobs = new Map();
  let nextBlob = 0;
  const http = createServer();
  const wss = new WebSocketServer({ server: http, handleProtocols: (protocols) => (protocols.has("rex.control.v1") ? "rex.control.v1" : false) });
  const find = (id) => world.blocks.find((block) => block.block_id === id);
  const send = (ws, message) => ws.send(JSON.stringify(message));
  let seq = 0;
  const event = (payload) => {
    seq += 1;
    for (const ws of clients) if (ws.attached) send(ws, { type: "event", seq, payload });
  };
  const blockEvent = (block, name, payload = {}) =>
    event({ type: "session_event", payload: { session_id: block.session_id, event: { type: "block_event", payload: { block_id: block.block_id, creator_name: TERMINAL, name, payload } } } });

  const setComposer = (block, text, status = []) => {
    const lines = block.screen.split("\n");
    const at = lines.findLastIndex((line) => line.startsWith("╰─"));
    if (at !== -1) lines.splice(at, 1);
    block.screen = [...lines.filter((line) => line !== ""), ...status, `╰─ ${text}`.trimEnd()].join("\n");
  };
  const chips = (block) => (block.screen.split("\n").findLast((line) => line.startsWith("╰─"))?.match(/#\d+/g) ?? []).length;

  const method = (block, name, args) => {
    switch (name) {
      case "process":
        return { last_exit: null, foreground: block.foreground };
      case "program_status":
        return { records: block.records };
      case "size":
        return { columns: block.columns, rows: block.rows, owner: null, desired: [] };
      case "format": {
        const content = block.screen;
        const total = Buffer.byteLength(content);
        if (!Number.isInteger(args.max_bytes) || args.max_bytes === 0 || total <= args.max_bytes) {
          return args.max_bytes ? { content, total, eof: true } : { content };
        }
        const id = ++nextBlob;
        blobs.set(id, Buffer.from(content));
        return { content: Buffer.from(content).subarray(0, args.max_bytes).toString(), id, total, eof: false };
      }
      case "blob_read": {
        const blob = blobs.get(args.id);
        if (blob === undefined) throw Object.assign(new Error("no such result"), { code: "not_found" });
        const end = Math.min(blob.length, args.offset + (args.max_bytes || 49_152));
        return { id: args.id, data: blob.subarray(args.offset, end).toString(), total: blob.length, eof: end === blob.length };
      }
      default:
        throw Object.assign(new Error(`no method ${name}`), { code: "method_not_found" });
    }
  };

  const input = (block, type, payload) => {
    if (type === "paste") {
      const text = payload.text;
      if (/\.(png|jpe?g|gif|webp)$/.test(text)) {
        if (world.pasteAs === "text") setComposer(block, text, [" Pasted path is not a supported image"]);
        else setComposer(block, `${Array.from({ length: chips(block) + 1 }, (_, index) => `\uf03e #${index + 1}`).join(" ")}`);
      } else {
        const composer = block.screen.split("\n").findLast((line) => line.startsWith("╰─")) ?? "╰─";
        setComposer(block, `${composer.slice("╰─".length).trim()} ${text}`.trim());
      }
    }
    if (type === "key" && payload.key === "enter") setComposer(block, "");
    if (type === "key" && payload.key === "key_u" && payload.mods === "ctrl") setComposer(block, "");
  };

  wss.on("connection", (ws) => {
    clients.add(ws);
    ws.on("close", () => clients.delete(ws));
    ws.on("message", (data) => {
      const message = JSON.parse(data.toString());
      if (message.type === "hello") {
        calls.push({ method: "hello", payload: message });
        if (options.silent === true) return;
        const revision = options.revision ?? 24;
        if ((message.api_min_revision ?? 0) > revision) {
          ws.close(1008, "update the server");
          return;
        }
        send(ws, { type: "welcome", protocol: options.protocol ?? "rex.control.v1", limits: { max_message_bytes: 1 << 20 }, api_revision: Math.min(revision, message.api_revision ?? 0) });
        return;
      }
      if (message.type !== "request") return;
      const { id, method: name, payload = {} } = message;
      calls.push({ method: name, payload });
      const reply = (result) => send(ws, { type: "response", id, seq, payload: result });
      const fail = (code, text) => send(ws, { type: "response", id, seq, error: { code, message: text } });
      try {
        if (name === "session.attach_all") {
          ws.attached = true;
          return reply({ sessions: world.sessions });
        }
        if (name === "session.list_blocks") {
          return reply({
            blocks: world.blocks.filter((block) => block.session_id === payload.session_id).map((block) => ({ block_id: block.block_id, label: "shell", creator_name: block.creator ?? TERMINAL, placement: "placed" })),
          });
        }
        const block = find(payload.block_id);
        if (block === undefined || block.session_id !== payload.session_id) return fail("not_found", `no block ${payload.block_id}`);
        if (name === "block.method") {
          if (payload.method === world.hang) return undefined;
          const result = method(block, payload.method, payload.args ?? {});
          if (Number.isInteger(world.slow)) setTimeout(() => reply(result), world.slow);
          else reply(result);
          return undefined;
        }
        if (name === "block.event") {
          input(block, payload.event.type, payload.event.payload ?? {});
          return reply({});
        }
        return fail("not_found", `no method ${name}`);
      } catch (error) {
        return fail(error.code ?? "internal", error.message);
      }
    });
  });
  await new Promise((resolveListen) => http.listen(socket, resolveListen));

  return {
    socket,
    world,
    calls: (name) => calls.filter((call) => name === undefined || call.method === name),
    /** The inputs into blocks, in order: `[block, type, payload]`. */
    inputs: () => calls.filter((call) => call.method === "block.event").map((call) => [call.payload.block_id, call.payload.event.type, call.payload.event.payload]),
    /** Change block `id` and tell the clients, as Rex does when its program or status changes. */
    set(id, change) {
      const block = find(id);
      change(block);
      blockEvent(block, "process_changed");
      blockEvent(block, "program_status_changed");
    },
    /** A status report from block `id`'s omp: its root record, reported now; Rex sends only program_status_changed. */
    report(id, state, extra = {}) {
      const block = find(id);
      const pid = block.foreground.pid;
      block.records = [{ state, app: "omp", effective_app: "omp", updated_at: new Date(Date.now()).toISOString(), owner: { pid, name: "omp" }, ...extra }];
      blockEvent(block, "program_status_changed", { id: "", record: block.records[0], reason: "report" });
    },
    close(id) {
      const block = find(id);
      world.blocks = world.blocks.filter((other) => other !== block);
      event({ type: "session_event", payload: { session_id: block.session_id, event: { type: "block_closed", payload: { block_id: id } } } });
    },
    /** Block `id` is gone without a `block_closed` (missed), and an event about it still arrives. */
    vanish(id) {
      const block = find(id);
      world.blocks = world.blocks.filter((other) => other !== block);
      blockEvent(block, "process_changed");
    },
    /** Session `id` is destroyed with every block in it. */
    destroy(id) {
      world.blocks = world.blocks.filter((block) => block.session_id !== id);
      world.sessions = world.sessions.filter((session) => session.session_id !== id);
      event({ type: "session_destroyed", payload: { session_id: id } });
    },
    relabel(session, label) {
      world.sessions.find((item) => item.session_id === session).label = label;
      event({ type: "session_event", payload: { session_id: session, event: { type: "session_label_changed", payload: { label } } } });
    },
    /** The server goes away: every connection drops. */
    drop() {
      for (const ws of clients) ws.terminate();
    },
    async stop() {
      for (const ws of clients) ws.terminate();
      wss.close();
      await new Promise((resolveClose) => http.close(resolveClose));
      rmSync(dir, { recursive: true, force: true });
    },
  };
}
