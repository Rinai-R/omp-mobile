import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { test } from "node:test";
import WebSocket from "ws";
import { RpcSession } from "../src/rpc-session.mjs";
import * as server from "../src/server.mjs";

const { Daemon } = server;

/**
 * A fake omp that frames its output the way OMP 18's RPC mode does: one JSON
 * line per frame, at most 1 MiB under protocol v1 (a larger response becomes a
 * transport-limit error, a larger event an `rpc_frame_error`), and after
 * `negotiate_protocol` v2 a larger frame split into base64 `rpc_chunk` lines.
 * It keeps a long, uncompacted session: 120 messages of about 20 KB.
 *
 * Environment: FAKE_PID_FILE records the pid; FAKE_FAIL=get_state makes that
 * command fail; FAKE_PROMPTS appends each prompt command as a JSON line.
 */
const fake = `#!${process.execPath}
const fs = require("node:fs");
const readline = require("node:readline");
const MAX_FRAME = 1024 * 1024, MAX_REASSEMBLED = 64 * 1024 * 1024, CHUNK = 256 * 1024, PAGE_BYTES = 768 * 1024;
if (process.env.FAKE_PID_FILE) fs.writeFileSync(process.env.FAKE_PID_FILE, String(process.pid));
let version = 1, chunks = 0;
const write = (frame) => {
  const json = JSON.stringify(frame);
  const bytes = Buffer.from(json, "utf8");
  if (bytes.byteLength + 1 <= MAX_FRAME) return process.stdout.write(json + "\\n");
  if (version === 1) {
    const overflow = frame.type === "response"
      ? { id: frame.id, type: "response", command: frame.command, success: false, error: "RPC response exceeded the transport limit" }
      : { type: "rpc_frame_error", originalType: frame.type, error: "RPC frame exceeded the transport limit" };
    return process.stdout.write(JSON.stringify(overflow) + "\\n");
  }
  const chunkId = "rpc-" + (++chunks), count = Math.ceil(bytes.byteLength / CHUNK);
  let out = "";
  for (let index = 0; index < count; index++) {
    out += JSON.stringify({ type: "rpc_chunk", chunkId, index, count, byteLength: bytes.byteLength, data: bytes.subarray(index * CHUNK, (index + 1) * CHUNK).toString("base64") }) + "\\n";
  }
  process.stdout.write(out);
};
const messages = Array.from({ length: 120 }, (_, i) => ({ role: i % 2 ? "assistant" : "user", content: [{ type: "text", text: "m" + i + " " + "x".repeat(20000) }], timestamp: i }));
const state = { sessionId: "big-session", isStreaming: false, sessionFile: process.env.FAKE_SESSION_FILE || "/tmp/big.jsonl", model: { provider: "fake", id: "m" } };
write({ type: "ready", protocolVersion: 1, supportedProtocolVersions: [1, 2], maxFrameBytes: MAX_FRAME, maxReassembledFrameBytes: MAX_REASSEMBLED });
const ok = (command, data) => write(data === undefined ? { id: command.id, type: "response", command: command.type, success: true } : { id: command.id, type: "response", command: command.type, success: true, data });
readline.createInterface({ input: process.stdin }).on("line", (line) => {
  const command = JSON.parse(line);
  if (process.env.FAKE_FAIL === command.type) return write({ id: command.id, type: "response", command: command.type, success: false, error: "fake failure" });
  switch (command.type) {
    case "negotiate_protocol":
      ok(command, { protocolVersion: 2 });
      version = 2;
      return;
    case "get_state": return ok(command, state);
    case "get_messages": return ok(command, { messages });
    case "get_messages_page": {
      const offset = command.cursor ? Number(Buffer.from(command.cursor, "base64url").toString()) : 0;
      const page = [];
      let bytes = 0;
      for (let at = offset; at < messages.length && page.length < (command.limit || 100); at++) {
        const size = Buffer.byteLength(JSON.stringify(messages[at]));
        if (page.length > 0 && bytes + size > PAGE_BYTES) break;
        page.push(messages[at]);
        bytes += size;
      }
      const next = offset + page.length;
      return ok(command, { messages: page, totalMessages: messages.length, ...(next < messages.length ? { nextCursor: Buffer.from(String(next)).toString("base64url") } : {}) });
    }
    case "prompt":
      if (process.env.FAKE_PROMPTS) fs.appendFileSync(process.env.FAKE_PROMPTS, JSON.stringify(command) + "\\n");
      ok(command, { agentInvoked: true });
      // A tool result far above one frame, as a big file read produces.
      write({ type: "tool_execution_end", toolCallId: "t1", toolName: "read", result: { content: [{ type: "text", text: "y".repeat(2 * 1024 * 1024) }] } });
      return;
    case "abort": return ok(command);
  }
});
`;

function fakeOmp(dir) {
  const path = join(dir, "omp");
  writeFileSync(path, fake, { mode: 0o755 });
  chmodSync(path, 0o755);
  return path;
}

function alive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function until(check, ms = 4_000) {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    if (await check()) return true;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  return check();
}

/** A daemon whose one known session is the fake's, with env for the fake set per test. */
function daemonWith(dir, env = {}) {
  Object.assign(process.env, { FAKE_PID_FILE: "", FAKE_FAIL: "", FAKE_PROMPTS: "" }, env);
  const sessionFile = join(dir, "big.jsonl");
  writeFileSync(sessionFile, "");
  process.env.FAKE_SESSION_FILE = sessionFile;
  mkdirSync(join(dir, "run", "session-owners"), { recursive: true });
  const daemon = new Daemon(
    { host: "127.0.0.1", port: 0, cwd: dir, omp: fakeOmp(dir), ompHome: dir, registryFile: join(dir, "sessions.json"), log: () => undefined },
    "secret-token-0123456789",
  );
  daemon.registry.set("big-session", { id: "big-session", title: "big", cwd: dir, sessionFile, createdAt: 0, updatedAt: 0 });
  return daemon;
}

test("a long session whose messages exceed one RPC frame still loads, in pages over protocol v2", async () => {
  const dir = mkdtempSync(join(tmpdir(), "omp-mobile-big-"));
  const rpc = new RpcSession({ cwd: dir, ompBin: fakeOmp(dir) });
  await rpc.start();
  try {
    assert.equal(rpc.protocolVersion, 2);
    const { messages } = await rpc.getMessages();
    assert.equal(messages.length, 120);
    assert.match(messages[119].content[0].text, /^m119 /);
  } finally {
    rpc.close();
  }
});

test("an event larger than one frame arrives whole, reassembled from chunks", async () => {
  const dir = mkdtempSync(join(tmpdir(), "omp-mobile-big-"));
  const rpc = new RpcSession({ cwd: dir, ompBin: fakeOmp(dir) });
  const events = [];
  const errors = [];
  rpc.on("event", (event) => events.push(event));
  rpc.on("protocol-error", (error) => errors.push(error));
  await rpc.start();
  try {
    await rpc.prompt("read the big file");
    assert.ok(await until(() => events.some((event) => event.type === "tool_execution_end")));
    const end = events.find((event) => event.type === "tool_execution_end");
    assert.equal(end.result.content[0].text.length, 2 * 1024 * 1024);
    assert.deepEqual(errors, []);
  } finally {
    rpc.close();
  }
});

test("a resume that fails closes the omp it started, so the session is not held by a leaked child", async () => {
  const dir = mkdtempSync(join(tmpdir(), "omp-mobile-leak-"));
  const pidFile = join(dir, "pid");
  const daemon = daemonWith(dir, { FAKE_PID_FILE: pidFile, FAKE_FAIL: "get_state" });
  await assert.rejects(daemon.ensureLive("big-session"), /fake failure/);
  assert.ok(existsSync(pidFile), "the fake omp was started");
  const pid = Number(readFileSync(pidFile, "utf8"));
  assert.ok(await until(() => !alive(pid)), `omp ${pid} still runs after the failed resume`);
  assert.equal(daemon.sessions.size, 0);
});

test("a live session whose omp exited is resumed afresh, not served dead", async () => {
  const dir = mkdtempSync(join(tmpdir(), "omp-mobile-dead-"));
  const daemon = daemonWith(dir);
  const first = await daemon.ensureLive("big-session");
  assert.equal(first.messages.length, 120);
  first.rpc.child.kill("SIGKILL");
  assert.ok(await until(() => first.closed));
  const second = await daemon.ensureLive("big-session");
  assert.notEqual(second, first);
  assert.equal(second.closed, false);
  second.close();
});

test("a prompt carries the phone's images to omp; malformed images are refused whole", async () => {
  const dir = mkdtempSync(join(tmpdir(), "omp-mobile-images-"));
  const prompts = join(dir, "prompts.jsonl");
  const daemon = daemonWith(dir, { FAKE_PROMPTS: prompts });
  const entry = await daemon.ensureLive("big-session");
  const frames = [];
  const ws = { send: (text) => frames.push(JSON.parse(text)) };
  const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).toString("base64");
  try {
    await daemon.handleClientMessage(entry, ws, JSON.stringify({ type: "prompt", text: "", images: [{ data: png, mimeType: "image/png" }] }));
    assert.deepEqual(frames.at(-1), { type: "accepted", command: "prompt" });
    const sent = readFileSync(prompts, "utf8").trim().split("\n").map((line) => JSON.parse(line));
    assert.deepEqual(sent[0].images, [{ type: "image", data: png, mimeType: "image/png" }]);
    assert.equal(sent[0].message, "");

    await daemon.handleClientMessage(entry, ws, JSON.stringify({ type: "prompt", text: "hi", images: [{ data: "not base64!", mimeType: "image/png" }] }));
    assert.equal(frames.at(-1).type, "error");
    assert.equal(readFileSync(prompts, "utf8").trim().split("\n").length, 1, "nothing was sent for the bad image");
  } finally {
    entry.close();
  }
  assert.throws(() => server.promptImages([{ data: png, mimeType: "text/html" }]), /unsupported type/);
  assert.throws(() => server.promptImages(Array.from({ length: 9 }, () => ({ data: png, mimeType: "image/png" }))), /at most 8/);
  assert.deepEqual(server.promptImages(undefined), []);
});

/** The daemon's HTTP API on its port, with its token, JSON in and out. */
function apiOf(daemon) {
  const { port } = daemon.server.address();
  return async (method, path, body) => {
    const response = await fetch(`http://127.0.0.1:${port}${path}`, {
      method,
      headers: { authorization: "Bearer secret-token-0123456789", "content-type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    return { status: response.status, body: await response.json() };
  };
}

/** `size` bytes that are not all alike, so a part written twice or out of place shows. */
const bytesOf = (size) => Buffer.from(Array.from({ length: size }, (_, index) => index % 251));

test("a file the phone sends in parts is saved on the computer and its path told to omp", async () => {
  const dir = mkdtempSync(join(tmpdir(), "omp-mobile-files-"));
  const prompts = join(dir, "prompts.jsonl");
  const daemon = daemonWith(dir, { FAKE_PROMPTS: prompts });
  // A previous run's half-sent file: gone once the daemon starts.
  mkdirSync(join(dir, "uploads", ".partial"), { recursive: true });
  writeFileSync(join(dir, "uploads", ".partial", "0123456789abcdef01234567"), "half");
  await daemon.listen();
  const api = apiOf(daemon);
  const entry = await daemon.ensureLive("big-session");
  const frames = [];
  const ws = { send: (text) => frames.push(JSON.parse(text)) };
  const sent = () => (existsSync(prompts) ? readFileSync(prompts, "utf8").trim().split("\n").filter(Boolean).map((line) => JSON.parse(line)) : []);
  try {
    assert.equal(existsSync(join(dir, "uploads", ".partial", "0123456789abcdef01234567")), false, "a previous run's partial goes at start");
    const file = bytesOf(1_500_000);
    const opened = await api("POST", "/sessions/big-session/uploads", { name: "../../季度 报告.pdf", size: file.length, mimeType: "application/pdf" });
    assert.equal(opened.status, 201);
    const { id, chunkBytes } = opened.body;
    assert.equal(chunkBytes, 1024 * 1024);
    const part = (offset, end) => ({ offset, data: file.subarray(offset, end).toString("base64") });

    assert.equal((await api("POST", `/sessions/big-session/uploads/${id}`, part(5, 10))).status, 409, "a part must start where the file is so far");
    assert.equal((await api("POST", `/sessions/other-session/uploads/${id}`, part(0, 10))).status, 404, "an upload belongs to its session");
    assert.equal((await api("POST", `/sessions/big-session/uploads/${id}`, part(0, chunkBytes))).body.received, chunkBytes);

    // Not whole yet: the prompt is refused and nothing reaches omp.
    await daemon.handleClientMessage(entry, ws, JSON.stringify({ type: "prompt", text: "read it", files: [id] }));
    assert.match(frames.at(-1).error, /file 1: still uploading/);
    assert.equal(sent().length, 0);

    assert.equal((await api("POST", `/sessions/big-session/uploads/${id}`, part(chunkBytes, file.length))).body.received, file.length);
    assert.equal((await api("POST", `/sessions/big-session/uploads/${id}`, { offset: file.length, data: "AA==" })).status, 400, "no more than its size");

    await daemon.handleClientMessage(entry, ws, JSON.stringify({ type: "prompt", text: "summarize this", files: [id] }));
    assert.deepEqual(frames.at(-1), { type: "accepted", command: "prompt" });
    const message = sent()[0].message;
    const match = /^summarize this\n\nFiles sent from the phone \(saved on this computer; read them with your tools\):\n- (.+) \(1500000 bytes, application\/pdf\)$/.exec(message);
    assert.ok(match !== null, message);
    const path = match[1];
    assert.equal(dirname(path), join(dir, "uploads", "big-session"), "in the session's own directory, not where the name pointed");
    assert.match(basename(path), /^\d{8}-\d{6}-季度 报告\.pdf$/);
    assert.ok(readFileSync(path).equals(file), "the bytes the phone sent, in order");
    assert.deepEqual(readdirSync(join(dir, "uploads", ".partial")), [], "the partial copy goes once omp has the prompt");

    // Sent once: the same upload id does not go again.
    await daemon.handleClientMessage(entry, ws, JSON.stringify({ type: "prompt", text: "again", files: [id] }));
    assert.match(frames.at(-1).error, /file 1: not uploaded to this session/);
    assert.equal(sent().length, 1);

    assert.equal((await api("POST", "/sessions/big-session/uploads", { name: "huge.bin", size: 100 * 1024 * 1024 + 1 })).status, 413);
    const empty = await api("POST", "/sessions/big-session/uploads", { name: "empty.txt", size: 0, mimeType: "text/plain" });
    assert.equal(existsSync(join(dir, "uploads", ".partial", empty.body.id)), true);
    assert.equal((await api("DELETE", `/sessions/big-session/uploads/${empty.body.id}`)).status, 200);
    assert.equal(existsSync(join(dir, "uploads", ".partial", empty.body.id)), false, "the phone removed it: its partial goes");
    assert.equal((await api("DELETE", `/sessions/big-session/uploads/${empty.body.id}`)).status, 404, "a cancelled upload is gone");
    assert.equal((await api("POST", "/sessions/big%E0%A4%A/uploads", { name: "x", size: 1 })).status, 400, "a malformed escape is the request's fault, not a 500");

    // A deleted session's files go with it.
    assert.equal((await api("DELETE", "/sessions/big-session")).status, 200);
    assert.equal(existsSync(join(dir, "uploads", "big-session")), false);
  } finally {
    entry.close();
    await daemon.close();
  }
});

test("a prompt omp refuses leaves no file behind and keeps the upload for another try", async () => {
  const dir = mkdtempSync(join(tmpdir(), "omp-mobile-files-refused-"));
  const daemon = daemonWith(dir, { FAKE_FAIL: "prompt" });
  const entry = await daemon.ensureLive("big-session");
  const frames = [];
  const ws = { send: (text) => frames.push(JSON.parse(text)) };
  try {
    const { id } = daemon.uploads.open("big-session", { name: "notes.txt", size: 3, mimeType: "text/plain" });
    daemon.uploads.append("big-session", id, { offset: 0, data: Buffer.from("abc").toString("base64") });
    await daemon.handleClientMessage(entry, ws, JSON.stringify({ type: "prompt", text: "", files: [id] }));
    assert.equal(frames.at(-1).type, "error");
    assert.deepEqual(readdirSync(join(dir, "uploads", "big-session")), [], "the file omp was not told about is not left there");
    assert.ok(daemon.uploads.pending.has(id), "the phone may send the same message again");
    // Never sent after all: the idle-session sweep drops it after an hour.
    const later = Date.now() + 61 * 60_000;
    daemon.uploads.now = () => later;
    daemon.reapIdleSessions();
    assert.equal(daemon.uploads.pending.has(id), false);
  } finally {
    entry.close();
  }
});

test("a session socket that cannot open says why before it closes", async () => {
  const dir = mkdtempSync(join(tmpdir(), "omp-mobile-ws-"));
  const daemon = daemonWith(dir, { FAKE_FAIL: "get_state" });
  await daemon.listen();
  try {
    const { port } = daemon.server.address();
    const ws = new WebSocket(`ws://127.0.0.1:${port}/sessions/big-session/ws?token=secret-token-0123456789`);
    const outcome = await new Promise((resolve, reject) => {
      const frames = [];
      ws.on("message", (data) => frames.push(JSON.parse(String(data))));
      ws.on("close", (code) => resolve({ code, frames }));
      ws.on("error", reject);
    });
    assert.equal(outcome.code, 4000);
    const hello = await (await fetch(`http://127.0.0.1:${port}/hello`)).json();
    assert.deepEqual(
      hello.features,
      ["approval-forms", "approval-validation", "approval-snapshot", "prompt-images", "takeover", "heartbeat", "transcript-sync", "session-search", "fork", "subagents", "files", "sent-files", "prompt-files", "automations"],
      "the app offers only what the daemon does",
    );
    assert.deepEqual(outcome.frames, [{ type: "open_failed", status: 500, error: "fake failure" }]);
  } finally {
    await daemon.close();
  }
});
