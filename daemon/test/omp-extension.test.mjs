import assert from "node:assert/strict";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { inboxPath, resultPath, takeResult, withdrawPrompt, writePrompt } from "../src/prompt-bridge.mjs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { pairingContent, pairingWidget, savedRelay } from "../src/omp-extension.mjs";
import { readState, tokenOf } from "../src/state.mjs";
import { Daemon, parseArgs } from "../src/server.mjs";

const dir = mkdtempSync(join(tmpdir(), "omp-mobile-ext-"));
after(() => rmSync(dir, { recursive: true, force: true }));

const pair = `omp-mobile://pair?url=${encodeURIComponent("http://100.64.0.5:7390")}&token=${"a".repeat(48)}`;
const state = { pid: process.pid, version: "0.0.0", url: "http://100.64.0.5:7390", pair, startedAt: 0 };

test("the state file counts only while its daemon process is alive", () => {
  const file = join(dir, "daemon.json");
  writeFileSync(file, JSON.stringify(state));
  assert.equal(readState(file)?.pid, process.pid);
  // A pid far above any real one: the daemon that wrote it is gone.
  writeFileSync(file, JSON.stringify({ ...state, pid: 2 ** 30 }));
  assert.equal(readState(file), undefined);
  writeFileSync(file, "{not json");
  assert.equal(readState(file), undefined);
  assert.equal(readState(join(dir, "missing.json")), undefined);
});

test("the pairing link's token is what /mobile authenticates with", () => {
  assert.equal(tokenOf(pair), "a".repeat(48));
});

test("/mobile serves through the relay this computer signed in to, and none before it did", () => {
  const relayDir = join(dir, "relay");
  assert.equal(savedRelay(relayDir), undefined);
  mkdirSync(relayDir, { recursive: true });
  writeFileSync(join(relayDir, "server-credentials.json"), "{not json");
  assert.equal(savedRelay(relayDir), undefined);
  writeFileSync(join(relayDir, "server-credentials.json"), JSON.stringify({ serverUrl: "https://relay.example", refreshToken: "r" }));
  assert.equal(savedRelay(relayDir), "https://relay.example");
});

test("the widget draws the whole code when it fits and never cuts it", () => {
  const content = pairingContent(state);
  const render = pairingWidget(content)().render;
  const codeWidth = Math.max(...content.code.map((line) => line.length)) + 1;
  const wide = render(codeWidth);
  assert.ok(wide.length > content.code.length, "title, code and notes");
  assert.ok(content.code.every((line) => wide.includes(` ${line}`)), "every code row intact");
  assert.ok(wide.every((line) => line.length <= codeWidth), "nothing wider than the terminal");
  const narrow = render(codeWidth - 1);
  assert.equal(narrow.length, 1);
  assert.match(narrow[0], /widen the terminal/);
  assert.ok(narrow[0].length <= codeWidth - 1);
});

test("/status reports a phone only for requests that are not /mobile's own probe", async () => {
  const options = { ...parseArgs(["--port", "0", "--registry-file", join(dir, "registry.json"), "--omp-home", dir]) };
  const daemon = new Daemon(options, "t".repeat(24));
  await daemon.listen();
  const { port } = daemon.server.address();
  const status = (headers = {}) =>
    fetch(`http://127.0.0.1:${port}/status`, { headers: { authorization: `Bearer ${"t".repeat(24)}`, ...headers } }).then((r) =>
      r.json(),
    );
  try {
    assert.equal((await status({ "x-omp-mobile-probe": "1" })).lastPhone, null);
    await fetch(`http://127.0.0.1:${port}/sessions`, { headers: { authorization: `Bearer ${"t".repeat(24)}` } });
    const seen = await status({ "x-omp-mobile-probe": "1" });
    assert.equal(seen.lastPhone.address, "127.0.0.1");
    assert.equal(seen.pid, process.pid);
    // A wrong token is not a phone.
    const before = seen.lastPhone.at;
    await fetch(`http://127.0.0.1:${port}/sessions`, { headers: { authorization: "Bearer nope" } });
    assert.equal((await status({ "x-omp-mobile-probe": "1" })).lastPhone.at, before);
  } finally {
    await daemon.close();
  }
});

/**
 * The plugin started for `sessionFile` in an omp of `mode`; `sent` is what it handed to OMP. `send: false`:
 * an OMP without `sendUserMessage`. `resume(file)` opens another session in the same omp.
 */
async function startPlugin(sessionFile, mode = "tui", answer = () => Promise.resolve(), send = true) {
  const { default: ompMobile } = await import("../src/omp-extension.mjs");
  const handlers = new Map();
  const sent = [];
  const ticks = [];
  let current = sessionFile;
  ompMobile({
    on: (event, handler) => handlers.set(event, handler),
    registerCommand: () => undefined,
    ...(send
      ? {
          sendUserMessage: (content) => {
            sent.push(content);
            return answer(content);
          },
        }
      : {}),
  });
  const ctx = {
    mode,
    sessionManager: { getSessionFile: () => current, getSessionId: () => "s1" },
    // The test turns the plugin's timer by hand.
    setInterval: (fn) => ticks.push(fn),
    clearTimer: () => undefined,
    isIdle: () => true,
    ui: { notify: () => undefined },
  };
  handlers.get("session_start")({}, ctx);
  return {
    sent,
    tick: () => Promise.all(ticks.map((fn) => fn())),
    started: () => handlers.get("agent_start")({}, ctx),
    resume: (file) => {
      current = file;
      handlers.get("session_start")({}, ctx);
    },
  };
}

test("the plugin sends each message for its omp and session once, and answers it; others are left alone or refused", async () => {
  const sessionDir = mkdtempSync(join(dir, "inbox-"));
  const sessionFile = join(sessionDir, "s1.jsonl");
  writeFileSync(sessionFile, "");
  const plugin = await startPlugin(sessionFile);
  assert.deepEqual(JSON.parse(readFileSync(inboxPath(sessionFile), "utf8")).pid, process.pid, "it says it takes messages");

  const image = { type: "image", data: "AAAA", mimeType: "image/png" };
  writePrompt(sessionFile, { pid: process.pid, sessionId: "s1", id: "m1", text: "look", images: [image] });
  writePrompt(sessionFile, { pid: process.pid + 1, sessionId: "s1", id: "m2", text: "not ours", images: [image] });
  writePrompt(sessionFile, { pid: process.pid, sessionId: "other", id: "m3", text: "not this session", images: [image] });
  writePrompt(sessionFile, { pid: process.pid, sessionId: "s1", id: "m4", text: "bad", images: [{ type: "image", data: "AAAA", mimeType: "text/html" }] });
  await plugin.tick();
  await plugin.tick();
  assert.deepEqual(plugin.sent, [[{ type: "text", text: "look" }, image]], "sent once, as one message");
  await new Promise((resolveWait) => setImmediate(resolveWait));
  assert.deepEqual(takeResult(sessionFile, "m1"), { ok: true, error: undefined });
  assert.deepEqual(takeResult(sessionFile, "m4"), { ok: false, error: "not a message omp can send" });
  // Another omp's messages stay for it, unanswered.
  assert.equal(takeResult(sessionFile, "m2"), undefined);
  assert.ok(readdirSync(sessionDir).includes(".s1.jsonl.omp-mobile-prompt-m2"));
  assert.ok(readdirSync(sessionDir).includes(".s1.jsonl.omp-mobile-prompt-m3"));
  // Withdrawn before the plugin looked: never sent.
  writePrompt(sessionFile, { pid: process.pid, sessionId: "s1", id: "m5", text: "late", images: [image] });
  assert.equal(withdrawPrompt(sessionFile, "m5"), true);
  await plugin.tick();
  assert.equal(plugin.sent.length, 1);
  // Taken by the plugin first: the daemon can no longer withdraw it.
  writePrompt(sessionFile, { pid: process.pid, sessionId: "s1", id: "m6", text: "taken", images: [image] });
  await plugin.tick();
  assert.equal(withdrawPrompt(sessionFile, "m6"), false);
  assert.equal(plugin.sent.length, 2);
});

test("the plugin answers a message once its turn starts, or with OMP's refusal; a daemon-run omp opens no inbox", async () => {
  const sessionDir = mkdtempSync(join(dir, "inbox-"));
  const sessionFile = join(sessionDir, "s1.jsonl");
  writeFileSync(sessionFile, "");
  const outcomes = [new Promise(() => undefined), Promise.reject(new Error("Prompt dropped"))];
  const plugin = await startPlugin(sessionFile, "tui", () => outcomes.shift());
  const image = { type: "image", data: "AAAA", mimeType: "image/png" };
  writePrompt(sessionFile, { pid: process.pid, sessionId: "s1", id: "a1", text: "", images: [image] });
  await plugin.tick();
  assert.deepEqual(plugin.sent, [[image]], "photos alone, no empty text");
  assert.equal(takeResult(sessionFile, "a1"), undefined, "no word before the turn starts");
  plugin.started();
  assert.deepEqual(takeResult(sessionFile, "a1"), { ok: true, error: undefined });
  plugin.started();
  assert.equal(takeResult(sessionFile, "a1"), undefined, "answered once");
  writePrompt(sessionFile, { pid: process.pid, sessionId: "s1", id: "a2", text: "x", images: [image] });
  await plugin.tick();
  await new Promise((resolveWait) => setImmediate(resolveWait));
  assert.deepEqual(takeResult(sessionFile, "a2"), { ok: false, error: "Prompt dropped" });

  const rpcDir = mkdtempSync(join(dir, "inbox-"));
  const rpcFile = join(rpcDir, "s1.jsonl");
  writeFileSync(rpcFile, "");
  await startPlugin(rpcFile, "rpc");
  assert.equal(readdirSync(rpcDir).includes(".s1.jsonl.omp-mobile-inbox"), false);
  // An OMP whose extensions cannot prompt: no inbox either, so the phone offers no photos.
  await startPlugin(rpcFile, "tui", undefined, false);
  assert.equal(readdirSync(rpcDir).includes(".s1.jsonl.omp-mobile-inbox"), false);
});

test("another session in the same omp: the inbox moves with it", async () => {
  const sessionDir = mkdtempSync(join(dir, "inbox-"));
  const first = join(sessionDir, "a.jsonl");
  const second = join(sessionDir, "b.jsonl");
  writeFileSync(first, "");
  writeFileSync(second, "");
  const plugin = await startPlugin(first);
  assert.ok(readdirSync(sessionDir).includes(".a.jsonl.omp-mobile-inbox"));
  plugin.resume(second);
  assert.deepEqual(readdirSync(sessionDir).filter((name) => name.endsWith("omp-mobile-inbox")), [".b.jsonl.omp-mobile-inbox"]);
});

test("a message is sent once: not after the daemon took it back, and its answer is not overwritten by a later settle", async () => {
  const sessionDir = mkdtempSync(join(dir, "inbox-"));
  const sessionFile = join(sessionDir, "s1.jsonl");
  writeFileSync(sessionFile, "");
  let settle;
  const plugin = await startPlugin(sessionFile, "tui", () => new Promise((_, reject) => (settle = reject)));
  const image = { type: "image", data: "AAAA", mimeType: "image/png" };

  // The plugin read it, but could not claim it (taken back meanwhile; here, a folder it cannot rename in): not sent.
  writePrompt(sessionFile, { pid: process.pid, sessionId: "s1", id: "r1", text: "race", images: [image] });
  chmodSync(sessionDir, 0o555);
  try {
    await plugin.tick();
  } finally {
    chmodSync(sessionDir, 0o755);
  }
  assert.deepEqual(plugin.sent, []);

  // Answered when the turn starts; OMP failing it afterwards does not change that answer.
  await plugin.tick();
  assert.equal(plugin.sent.length, 1);
  plugin.started();
  assert.deepEqual(takeResult(sessionFile, "r1"), { ok: true, error: undefined });
  settle(new Error("aborted later"));
  await new Promise((resolveWait) => setImmediate(resolveWait));
  assert.equal(takeResult(sessionFile, "r1"), undefined);

  // A result file whose content names another message is no answer for this one.
  writeFileSync(resultPath(sessionFile, "r2"), JSON.stringify({ id: "other", ok: true }));
  assert.equal(takeResult(sessionFile, "r2"), undefined);
});
