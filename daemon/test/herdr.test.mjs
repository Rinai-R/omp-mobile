/**
 * The herdr backend against a fake `hc` (test/fixtures/fake-hc.mjs): finding
 * the herdr terminal that runs a session's omp, falling back when there is
 * none, input and interrupts, dialog keys only after checking the dialog is
 * still the same, and the session file followed for new messages.
 * No real herdr-core is involved: the fake reads its world from a JSON file.
 */
import assert from "node:assert/strict";
import { appendFileSync, chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { readWorld, writeWorld } from "../fixtures/world-file.mjs";
import { answerPath, approvalsPath, writeJson } from "../src/approval-bridge.mjs";
import { Herdr, MAX_PUT_BYTES } from "../src/herdr.mjs";
import { composerOf, freshReason, imageProblem } from "../src/terminal-session.mjs";
import { Daemon, SessionEntry } from "../src/server.mjs";
import { EventEmitter } from "node:events";

const FAKE_HC = join(dirname(fileURLToPath(import.meta.url)), "..", "fixtures", "fake-hc.mjs");

const omp = (address, pid, status = { app: "omp", state: "idle" }, extra = {}) => ({
  address,
  pid,
  foreground: { pid, name: "omp", argv: ["omp"], cwd: "/tmp" },
  status,
  status_ms: 100,
  turn: 3,
  title: "π > tmp",
  ...extra,
});
const shell = (address, pid) => ({ address, pid, foreground: { pid, name: "zsh", argv: ["zsh"], cwd: "/tmp" }, status: null, status_ms: null, turn: 0, title: "" });

/** A fake hc and the world it reports; `set` rewrites the world, `calls` reads what was asked of it. */
function fakeHerdr(terminals, screens = {}) {
  const dir = mkdtempSync(join(tmpdir(), "omp-mobile-herdr-"));
  const state = join(dir, "state.json");
  const log = join(dir, "calls.jsonl");
  const bin = join(dir, "hc");
  writeFileSync(bin, `#!/bin/sh\nexec "${process.execPath}" "${FAKE_HC}" "$@"\n`);
  chmodSync(bin, 0o755);
  writeFileSync(log, "");
  const world = { terminals, screens };
  const write = () => writeWorld(state, world);
  write();
  return {
    dir,
    bin,
    env: { ...process.env, FAKE_HC_STATE: state, FAKE_HC_LOG: log },
    world,
    set(change) {
      change(world);
      write();
    },
    /** The screen of terminal `address` as the fake has it now (a paste or a key may have changed it). */
    screen: (address) => readWorld(state).screens?.[address] ?? "",
    calls: (method) =>
      readFileSync(log, "utf8")
        .split("\n")
        .filter(Boolean)
        .map((line) => JSON.parse(line))
        .filter((call) => method === undefined || call.method === method),
  };
}

async function until(check, what, ms = 3_000) {
  const end = Date.now() + ms;
  for (;;) {
    const value = await check();
    if (value) return value;
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await new Promise((resolveWait) => setTimeout(resolveWait, 20));
  }
}

const message = (role, text, timestamp) => ({ type: "message", id: `m${timestamp}`, parentId: null, timestamp: new Date(timestamp).toISOString(), message: { role, content: [{ type: "text", text }], timestamp } });

/** A daemon whose registry names session `s1` (file with one message), held by `pid`, with herdr `mode` on the fake. */
function daemonHeldBy(fake, pid, mode = "auto", ompBin = "/bin/false") {
  const dir = mkdtempSync(join(tmpdir(), "omp-mobile-herdr-daemon-"));
  const sessionFile = join(dir, "s1.jsonl");
  writeFileSync(
    sessionFile,
    [
      JSON.stringify({ type: "session", version: 3, id: "s1", cwd: dir, timestamp: new Date(1).toISOString() }),
      JSON.stringify({ type: "model_change", id: "mc", parentId: null, model: "acme/fast-1" }),
      JSON.stringify(message("user", "hello", 1_000)),
    ].join("\n") + "\n",
  );
  mkdirSync(join(dir, "run", "session-owners"), { recursive: true });
  const daemon = new Daemon(
    { host: "127.0.0.1", port: 0, cwd: dir, omp: ompBin, ompHome: dir, registryFile: join(dir, "sessions.json"), log: () => undefined, herdr: mode, hc: fake.bin, hcEnv: fake.env },
    "herdr-token-0123456789",
  );
  daemon.registry.set("s1", { id: "s1", title: "one", cwd: dir, sessionFile, createdAt: 0, updatedAt: 0 });
  daemon.owners = () => Promise.resolve(new Map([["s1", pid]]));
  return { daemon, sessionFile, dir };
}

/**
 * An omp that only lists models, as the daemon asks a short-lived one: it writes how it was started to
 * `started.json` beside itself, so a test sees the session it was (not) given.
 */
function modelListingOmp() {
  const dir = mkdtempSync(join(tmpdir(), "omp-mobile-herdr-omp-"));
  const bin = join(dir, "omp");
  writeFileSync(
    bin,
    `#!${process.execPath}
const { writeFileSync } = require("node:fs");
writeFileSync(${JSON.stringify(join(dir, "started.json"))}, JSON.stringify({ argv: process.argv.slice(2), cwd: process.cwd() }));
const send = (value) => process.stdout.write(JSON.stringify(value) + "\\n");
send({ type: "ready", protocolVersion: 1 });
require("node:readline").createInterface({ input: process.stdin }).on("line", (line) => {
  const command = JSON.parse(line);
  if (command.type === "get_available_models") {
    send({ id: command.id, type: "response", command: command.type, success: true, data: { models: [
      { provider: "acme", id: "fast-1", name: "Fast", reasoning: true, input: ["text"], thinking: { efforts: ["low", "high"] } },
      { provider: "acme", id: "eyes/smart-2", name: "Smart", reasoning: true, input: ["text", "image"], thinking: { efforts: ["minimal", "low", "medium", "high", "xhigh"] } },
    ] } });
  } else if (command.id !== undefined) {
    send({ id: command.id, type: "response", command: command.type, success: false, error: "no" });
  }
});
`,
  );
  chmodSync(bin, 0o755);
  return { bin, started: () => JSON.parse(readFileSync(join(dir, "started.json"), "utf8")) };
}

test("an omp herdr terminal is found by its process; a shell, or omp not in the foreground, is not", async () => {
  const fake = fakeHerdr([omp("t1", 4242), shell("t2", 99), omp("t3", 77, { app: "omp", state: "idle" }, { foreground: { pid: 78, name: "zsh", argv: ["zsh"], cwd: "/" } })]);
  const herdr = new Herdr({ bin: fake.bin, env: fake.env });
  try {
    await herdr.start();
    assert.equal(herdr.online, true);
    assert.equal(herdr.ompTerminal(4242)?.address, "t1");
    assert.equal(herdr.ompTerminal(99), undefined, "a shell is never an omp terminal");
    assert.equal(herdr.ompTerminal(77), undefined, "omp is not what runs in t3 now");
    assert.equal(herdr.ompTerminal(5), undefined);
  } finally {
    herdr.close();
  }
});

test("a herdr that does not answer leaves the daemon offline, not failing", async () => {
  const fake = fakeHerdr([omp("t1", 4242)]);
  fake.set((world) => {
    world.down = true;
  });
  const herdr = new Herdr({ bin: fake.bin, env: fake.env });
  try {
    await herdr.start();
    assert.equal(herdr.online, false);
    assert.equal(herdr.ompTerminal(4242), undefined);
  } finally {
    herdr.close();
  }
  const lines = [];
  const missing = new Herdr({ bin: join(fake.dir, "no-such-hc"), env: fake.env, log: (line) => lines.push(line) });
  await missing.start();
  await missing.start();
  assert.equal(missing.online, false);
  assert.equal(lines.length, 1, "a herdr that stays away is logged once, not at every retry");
  missing.close();
});

test("the fake herdr's world is replaced whole: what reads it while it changes sees it before or after, never half", async () => {
  // A screen big enough that writing it takes a while: a write half done would be read here.
  const screen = (letter) => letter.repeat(1 << 20);
  const fake = fakeHerdr([omp("t1", 4242)], { t1: screen("a") });
  const herdr = new Herdr({ bin: fake.bin, env: fake.env });
  try {
    await herdr.start();
    assert.equal(herdr.online, true);
    // Each call's outcome as it lands, so a failed one waits for the assertions below.
    const settle = (promise) => promise.then((value) => ({ value }), (error) => ({ error }));
    // Every writer at once: pastes write their chip, reads write back what is left of `screenSeq`, the test rewrites it all.
    const pastes = [];
    let pasting = 0;
    const reads = [];
    const rounds = 64;
    // A paste every other round; on until the last is done (or a connection died: reads then fail at once, so each round yields).
    for (let round = 0; round < rounds || (pasting > 0 && herdr.online); round += 1) {
      if (round < rounds && round % 2 === 0) {
        pasting += 1;
        pastes.push(settle(herdr.paste("t1", [`/fake/files/t1/p${round}.png`])).finally(() => (pasting -= 1)));
      }
      const read = settle(herdr.screen("t1"));
      fake.set((world) => {
        const letter = round % 2 === 0 ? "b" : "a";
        world.screens.t1 = screen(letter);
        world.screenSeq = { t1: [screen(letter), screen(letter)] };
      });
      reads.push(await read);
      await new Promise((resolveWait) => setImmediate(resolveWait));
    }
    const outcomes = [...reads, ...(await Promise.all(pastes))];
    assert.deepEqual(outcomes.filter((outcome) => outcome.error !== undefined).map((outcome) => outcome.error.message), [], "no connection died reading the world");
    for (const { value: text } of reads) {
      const [body, ...composer] = text.split("\n");
      assert.ok(body === screen("a") || body === screen("b"), `a screen of one world, not ${body.length} bytes of two`);
      assert.ok(composer.length === 0 || (composer.length === 1 && composer[0] === "╰─ \uf03e #1"), composer.join("\n").slice(0, 80));
    }
    assert.equal(herdr.online, true);
  } finally {
    herdr.close();
    // Its fakes may still be dropping temp files there for a moment after `close`.
    rmSync(fake.dir, { recursive: true, force: true, maxRetries: 5 });
  }
});

test("a session held by an omp in herdr opens through herdr, without a takeover", async () => {
  const fake = fakeHerdr([omp("t1", 4242)]);
  const { daemon } = daemonHeldBy(fake, 4242);
  try {
    await daemon.herdr.start();
    const entry = await daemon.ensureLive("s1");
    assert.equal(entry.rpc.via, "herdr");
    assert.equal(entry.summary().via, "herdr");
    assert.deepEqual(entry.messages.map((item) => item.content[0].text), ["hello"]);
    assert.equal(entry.state.model.id, "fast-1");
    const listed = (await daemon.listSessions()).find((session) => session.id === "s1");
    assert.equal(listed.via, "herdr");
    assert.notEqual(listed.openElsewhere, true, "a herdr session is not offered as a takeover");
  } finally {
    await daemon.close();
  }
});

test("before it is opened, a herdr session is listed as one, running or waiting as herdr says", async () => {
  const fake = fakeHerdr([omp("t1", 4242, { app: "omp", state: "blocked", kind: "permission" })]);
  const { daemon } = daemonHeldBy(fake, 4242);
  daemon.scanOmpSessions = () => Promise.resolve([]);
  try {
    await daemon.herdr.start();
    const listed = (await daemon.listSessions()).find((session) => session.id === "s1");
    assert.equal(listed.via, "herdr");
    assert.equal(listed.herdrTerminal, "t1");
    assert.equal(listed.openElsewhere, undefined);
    assert.equal(listed.owner, undefined);
    assert.equal(listed.waiting, 1);
  } finally {
    await daemon.close();
  }
});

test("a herdr session whose herdr went away is listed as herdr says again, and its phones reconnect once herdr is back", async () => {
  const fake = fakeHerdr([omp("t1", 4242)]);
  const { daemon } = daemonHeldBy(fake, 4242);
  daemon.scanOmpSessions = () => Promise.resolve([]);
  try {
    await daemon.herdr.start();
    const entry = await daemon.ensureLive("s1");
    const closes = [];
    entry.clients.add({ readyState: 1, send: () => undefined, close: (code) => closes.push(code) });
    // herdr drops (restarting, gone quiet) while omp keeps running in its terminal.
    daemon.herdr.drop();
    assert.equal(daemon.sessions.has("s1"), false, "the dead entry is forgotten at once");
    assert.equal(closes.length, 0, "no reconnect while herdr is away: the reopen would meet the takeover answer");
    fake.set((world) => {
      world.terminals[0].status = { app: "omp", state: "working" };
    });
    await daemon.herdr.start();
    assert.deepEqual(closes, [1012], "herdr is back: the phone's socket closes, so it reconnects and opens the session again");
    const listed = (await daemon.listSessions()).find((session) => session.id === "s1");
    assert.equal(listed.status, "streaming", "running as herdr says, not as the dead entry last knew");
    const again = await daemon.ensureLive("s1");
    assert.notEqual(again, entry);
    assert.equal(again.state.isStreaming, true);
    // A late close of the old entry leaves the session opened since alone.
    entry.onClosed(entry);
    assert.equal(daemon.sessions.get("s1"), again);
  } finally {
    await daemon.close();
  }
});

test("a herdr session whose omp left its terminal is forgotten, and its phones are not sent to reopen it", async () => {
  const fake = fakeHerdr([omp("t1", 4242)]);
  const { daemon } = daemonHeldBy(fake, 4242);
  daemon.scanOmpSessions = () => Promise.resolve([]);
  try {
    await daemon.herdr.start();
    const entry = await daemon.ensureLive("s1");
    const closes = [];
    entry.clients.add({ readyState: 1, send: () => undefined, close: (code) => closes.push(code) });
    // The terminal's omp exits: a shell is in the foreground now.
    entry.rpc.end("omp is no longer running in that herdr terminal");
    assert.equal(daemon.sessions.has("s1"), false);
    daemon.herdr.emit("online");
    assert.equal(closes.length, 0, "nothing reconnects the phone: reopening would start an omp nobody asked for");
  } finally {
    await daemon.close();
  }
});

test("a session whose omp exited mid-turn is listed idle, not running forever", async () => {
  const rpc = Object.assign(new EventEmitter(), {
    getState: async () => ({ sessionId: "s", isStreaming: true }),
    getMessages: async () => ({ messages: [] }),
  });
  const entry = new SessionEntry("/tmp", rpc);
  await entry.hydrate();
  entry.bind();
  assert.equal(entry.summary().status, "streaming");
  rpc.emit("closed", { reason: "exited", stderr: "" });
  assert.equal(entry.summary().status, "idle");
});

test("held elsewhere, or herdr turned off, still means the takeover answer", async () => {
  const fake = fakeHerdr([omp("t1", 4242)]);
  const other = daemonHeldBy(fake, 555);
  try {
    await other.daemon.herdr.start();
    await assert.rejects(other.daemon.ensureLive("s1"), (error) => error.status === 409);
  } finally {
    await other.daemon.close();
  }
  const off = daemonHeldBy(fake, 4242, "off");
  try {
    assert.equal(off.daemon.herdr, undefined);
    await assert.rejects(off.daemon.ensureLive("s1"), (error) => error.status === 409);
  } finally {
    await off.daemon.close();
  }
});

/** The smallest file that passes as a whole PNG (its signature, then an IEND chunk), as base64. */
const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.from([0, 0, 0, 0]), Buffer.from("IEND"), Buffer.from([0xae, 0x42, 0x60, 0x82])]).toString("base64");
/** A JPEG of `bytes` bytes: start-of-image, filler, end-of-image. */
const jpegOf = (bytes) => {
  const data = Buffer.alloc(bytes);
  data.set([0xff, 0xd8, 0xff], 0);
  data.set([0xff, 0xd9], bytes - 2);
  return data;
};
const JPEG = jpegOf(16).toString("base64");
/** A GIF header and its trailer; a WebP's RIFF header whose length matches the file. */
const GIF = Buffer.concat([Buffer.from("GIF89a"), Buffer.alloc(6), Buffer.from([0x3b])]).toString("base64");
const WEBP = Buffer.concat([Buffer.from("RIFF"), Buffer.from([8, 0, 0, 0]), Buffer.from("WEBPVP8L")]).toString("base64");

test("a prompt is sent and a stop is an interrupt; never to a terminal that stopped being omp", async () => {
  const fake = fakeHerdr([omp("t1", 4242)]);
  const { daemon } = daemonHeldBy(fake, 4242);
  try {
    await daemon.herdr.start();
    const entry = await daemon.ensureLive("s1");
    await entry.rpc.prompt("run the tests");
    assert.deepEqual(fake.calls("terminal.send").map((call) => [call.params.terminal, call.params.text, call.params.force]), [["t1", "run the tests", undefined]]);
    await entry.rpc.abort();
    assert.deepEqual(fake.calls("terminal.interrupt").map((call) => call.params.terminal), ["t1"]);
    await entry.rpc.prompt("look", [{ type: "image", data: PNG, mimeType: "image/png" }]);
    assert.equal(fake.calls("terminal.put").length, 1, "a photo goes beside the terminal");

    fake.set((world) => {
      world.terminals[0].foreground = { pid: 4300, name: "zsh", argv: ["zsh"], cwd: "/tmp" };
    });
    await until(() => entry.closed, "the session to close once omp left the terminal");
    await assert.rejects(entry.rpc.prompt("rm -rf"), /not running omp/);
    assert.equal(fake.calls("terminal.send").length, 2, "nothing typed into the shell");
  } finally {
    await daemon.close();
  }
});


test("a photo goes beside the terminal and its path is pasted into omp as no person's typing, then the text is sent", async () => {
  const fake = fakeHerdr([omp("t1", 4242, { app: "omp", state: "done" }, { cols: 120, rows: 40 })]);
  const { daemon } = daemonHeldBy(fake, 4242);
  try {
    await daemon.herdr.start();
    const entry = await daemon.ensureLive("s1");
    assert.equal(entry.state.capabilities.images, true, "the phone offers photos");
    assert.equal(entry.summary().capabilities.images, true);
    await entry.rpc.prompt("what is this?", [
      { type: "image", data: PNG, mimeType: "image/png" },
      { type: "image", data: JPEG, mimeType: "image/jpeg" },
    ]);
    const puts = fake.calls("terminal.put");
    assert.deepEqual(
      puts.map((call) => [call.params.terminal, call.params.name.replace(/\d{6,}/, "N"), call.params.data]),
      [
        ["t1", "omp-mobile-N-1.png", PNG],
        ["t1", "omp-mobile-N-2.jpg", JPEG],
      ],
    );
    // Attached without taking the terminal over: its own size, joining passively.
    const attach = fake.calls("terminal.attach")[0].params;
    assert.deepEqual([attach.terminal, attach.cols, attach.rows, attach.resumed], ["t1", 120, 40, true]);
    const paths = puts.map((call) => `/fake/files/t1/${call.params.name}`);
    assert.deepEqual(fake.calls("input").map((call) => [call.params.terminal, call.params.kind, call.params.text]), [
      ["t1", 6, paths.map((path) => `\x1b[200~${path}\x1b[201~`).join("")],
    ]);
    // The paths went in before the text: the log is in the order herdr saw it.
    const order = fake.calls().map((call) => call.method).filter((method) => method === "input" || method === "terminal.send");
    assert.deepEqual(order, ["input", "terminal.send"]);
    assert.equal(fake.calls("terminal.send")[0].params.text, "what is this?");

    // A photo alone: Enter sends what waits in the composer.
    await entry.rpc.prompt("  ", [{ type: "image", data: WEBP, mimeType: "image/webp" }]);
    assert.deepEqual(fake.calls("terminal.keys").map((call) => call.params.keys), [["enter"]]);
    assert.equal(fake.calls("terminal.send").length, 1, "no empty text typed");
  } finally {
    await daemon.close();
  }
});

test("a photo is not pasted into a dialog, and a herdr that cannot paste is said so up front", async () => {
  const fake = fakeHerdr([omp("t1", 4242, { app: "omp", state: "blocked", kind: "permission" })]);
  const { daemon } = daemonHeldBy(fake, 4242);
  try {
    await daemon.herdr.start();
    const entry = await daemon.ensureLive("s1");
    await assert.rejects(entry.rpc.prompt("see", [{ type: "image", data: PNG, mimeType: "image/png" }]), /answer it first/);
    assert.equal(fake.calls("terminal.put").length + fake.calls("input").length + fake.calls("terminal.send").length, 0, "nothing reached the dialog");
    // Text alone goes to herdr, which refuses a blocked terminal: the phone is told to answer first.
    await assert.rejects(entry.rpc.prompt("hi"), /answer it first/);
  } finally {
    await daemon.close();
  }

  // herdr-core before automatic input, or without put: no photos offered, and one sent anyway is refused with what to do.
  for (const change of [(world) => (world.features = ["framed", "attach", "events", "status"]), (world) => (world.methods = ["hello", "terminal.list", "terminal.get", "terminal.read", "terminal.send", "terminal.keys", "terminal.interrupt", "terminal.attach", "events.subscribe"])]) {
    const old = fakeHerdr([omp("t1", 4242)]);
    old.set(change);
    const held = daemonHeldBy(old, 4242);
    try {
      await held.daemon.herdr.start();
      const entry = await held.daemon.ensureLive("s1");
      assert.equal(entry.state.capabilities.images, false);
      await assert.rejects(entry.rpc.prompt("see", [{ type: "image", data: PNG, mimeType: "image/png" }]), /hc update/);
      assert.equal(old.calls("terminal.put").length + old.calls("terminal.send").length, 0);
    } finally {
      await held.daemon.close();
    }
  }
});

test("a photo herdr cannot take in one put (over 8 MB) is refused before anything goes in; one at the limit goes", async () => {
  const fake = fakeHerdr([omp("t1", 4242)]);
  const { daemon } = daemonHeldBy(fake, 4242);
  try {
    await daemon.herdr.start();
    const entry = await daemon.ensureLive("s1");
    const sized = (bytes) => ({ type: "image", data: jpegOf(bytes).toString("base64"), mimeType: "image/jpeg" });
    await assert.rejects(entry.rpc.prompt("big", [sized(10), sized(MAX_PUT_BYTES + 1)]), /photo 2: herdr takes photos up to 8 MB/);
    assert.equal(fake.calls("terminal.put").length + fake.calls("input").length + fake.calls("terminal.send").length, 0, "nothing half sent");
    await entry.rpc.prompt("fits", [sized(MAX_PUT_BYTES)]);
    assert.equal(fake.calls("terminal.put").length, 1);
  } finally {
    await daemon.close();
  }
});

test("a paste herdr does not take, or takes only as typing, fails without sending the text", async () => {
  const fake = fakeHerdr([omp("t1", 4242)]);
  const { daemon } = daemonHeldBy(fake, 4242);
  // Short only while herdr hangs: the other two fail on their own. The whole paste has this long, `hc connect` starting
  // and attaching too, which a slow machine can take longer than: the other two then failed as a timeout instead.
  const pasteTimeoutMs = daemon.herdr.pasteTimeoutMs;
  daemon.herdr.pasteTimeoutMs = 300;
  try {
    await daemon.herdr.start();
    const entry = await daemon.ensureLive("s1");
    // The hung paste's `hc connect` is killed at the timeout, and a killed one can still log its input and write the
    // world for a while on a loaded machine (`slowPaste` and `lingerOnKill` make it do so): count and change the world
    // only once it is gone. Only "no such process" means gone: a call logged without its pid fails rather than not waiting.
    const gone = (pid) => {
      try {
        process.kill(pid, 0);
        return false;
      } catch (error) {
        if (error.code === "ESRCH") return true;
        throw error;
      }
    };
    fake.set((world) => {
      world.hangPaste = true;
      world.slowPaste = 400;
      world.lingerOnKill = 600;
    });
    const started = Date.now();
    await assert.rejects(entry.rpc.prompt("what is it", [{ type: "image", data: PNG, mimeType: "image/png" }]), /did not take the paste/);
    // Its own timeout, not the default 10 s.
    assert.ok(Date.now() - started < 5_000, `the paste gave up after ${Date.now() - started} ms`);
    await until(() => fake.calls("terminal.attach").every((call) => gone(call.pid)), "the hung paste's hc connect to end");
    daemon.herdr.pasteTimeoutMs = pasteTimeoutMs;
    // Whether the hung paste got in before the timeout depends on how fast `hc connect` started; if it did, herdr took
    // its CLOSE right away and its input `slowPaste` later, before that connection ended.
    const hung = fake.calls("input").length;
    assert.ok(hung <= 1);
    assert.equal(hung, fake.calls("close").length, "the hung paste's input is counted, however late it came");
    fake.set((world) => {
      world.hangPaste = false;
      world.slowPaste = undefined;
      world.lingerOnKill = undefined;
      world.attachAutomaticInput = false;
    });
    await assert.rejects(entry.rpc.prompt("what is it", [{ type: "image", data: PNG, mimeType: "image/png" }]), /without typing as its owner/);
    assert.equal(fake.calls("input").length, hung, "nothing pasted into a terminal herdr would only type into");
    fake.set((world) => {
      world.attachAutomaticInput = undefined;
      world.exitOnPaste = true;
    });
    await assert.rejects(entry.rpc.prompt("what is it", [{ type: "image", data: PNG, mimeType: "image/png" }]), /hc connect exited/);
    fake.set((world) => {
      world.exitOnPaste = false;
    });
    assert.equal(fake.calls("input").length, hung + 1, "the paste went in before the connection went away");
    assert.equal(fake.calls("terminal.send").length, 0, "no text goes without its photo");
    // The terminal takes input again after a failed paste.
    await entry.rpc.prompt("plain text");
    assert.deepEqual(fake.calls("terminal.send").map((call) => call.params.text), ["plain text"]);
  } finally {
    await daemon.close();
  }
});

test("files the phone sent reach a herdr terminal's omp as their paths in the text, not as pastes", async () => {
  const fake = fakeHerdr([omp("t1", 4242)]);
  const { daemon, dir } = daemonHeldBy(fake, 4242);
  const frames = [];
  const ws = { send: (text) => frames.push(JSON.parse(text)) };
  try {
    await daemon.herdr.start();
    const entry = await daemon.ensureLive("s1");
    const { id } = daemon.uploads.open("s1", { name: "spec.docx", size: 4, mimeType: "application/vnd.openxmlformats-officedocument.wordprocessingml.document" });
    daemon.uploads.append("s1", id, { offset: 0, data: Buffer.from("PK\x03\x04").toString("base64") });
    await daemon.handleClientMessage(entry, ws, JSON.stringify({ type: "prompt", text: "review this", files: [id] }));
    assert.deepEqual(frames.at(-1), { type: "accepted", command: "prompt" });
    const [sent] = fake.calls("terminal.send").map((call) => call.params.text);
    const path = /\n- (.+) \(4 bytes, application\/vnd\.openxmlformats-officedocument\.wordprocessingml\.document\)$/.exec(sent)?.[1];
    assert.ok(sent.startsWith("review this\n\nFiles sent from the phone") && path !== undefined, sent);
    assert.ok(path.startsWith(join(dir, "uploads", "s1", "")), path);
    assert.equal(readFileSync(path, "latin1"), "PK\x03\x04");
    assert.equal(fake.calls("terminal.put").length, 0, "no file goes through herdr's 8 MB put: the terminal's omp runs on this computer");
    assert.equal(fake.calls("input").length, 0, "nothing is pasted");
  } finally {
    await daemon.close();
  }
});

test("one prompt's photos and text go in before the next prompt's", async () => {
  const fake = fakeHerdr([omp("t1", 4242)]);
  const { daemon } = daemonHeldBy(fake, 4242);
  try {
    await daemon.herdr.start();
    const entry = await daemon.ensureLive("s1");
    await Promise.all([
      entry.rpc.prompt("first", [{ type: "image", data: PNG, mimeType: "image/png" }]),
      entry.rpc.prompt("second"),
      entry.rpc.prompt("third", [{ type: "image", data: GIF, mimeType: "image/gif" }]),
    ]);
    const order = fake
      .calls()
      .filter((call) => call.method === "input" || call.method === "terminal.send")
      .map((call) => (call.method === "input" ? call.params.text.replace(/.*-1\.(\w+).*/s, "photo.$1") : call.params.text));
    assert.deepEqual(order, ["photo.png", "first", "second", "photo.gif", "third"]);
  } finally {
    await daemon.close();
  }
});

test("bytes that are not a whole image of their type are refused before anything goes in", async () => {
  const fake = fakeHerdr([omp("t1", 4242)]);
  const { daemon } = daemonHeldBy(fake, 4242);
  try {
    await daemon.herdr.start();
    const entry = await daemon.ensureLive("s1");
    const as = (bytes, mimeType) => [{ type: "image", data: Buffer.from(bytes).toString("base64"), mimeType }];
    await assert.rejects(entry.rpc.prompt("x", as("I-notimage", "image/png")), /photo 1: not a PNG image/);
    // A JPEG sent as PNG: omp would find a JPEG, but the phone said PNG.
    await assert.rejects(entry.rpc.prompt("x", as(jpegOf(16), "image/png")), /not a PNG image/);
    await assert.rejects(entry.rpc.prompt("x", as(Buffer.from(PNG, "base64").subarray(0, 12), "image/png")), /the PNG image is cut short/);
    await assert.rejects(entry.rpc.prompt("x", as(jpegOf(16).subarray(0, 10), "image/jpeg")), /the JPEG image is cut short/);
    await assert.rejects(entry.rpc.prompt("x", as(Buffer.from(GIF, "base64").subarray(0, 8), "image/gif")), /the GIF image is cut short/);
    await assert.rejects(entry.rpc.prompt("x", as(Buffer.from(WEBP, "base64").subarray(0, 14), "image/webp")), /the WebP image is cut short/);
    for (const mimeType of ["image/jpeg", "image/gif", "image/webp"]) {
      await assert.rejects(entry.rpc.prompt("x", as("I-notimage-at-all", mimeType)), /not a (JPEG|GIF|WebP) image/);
    }
    assert.equal(fake.calls("terminal.put").length + fake.calls("input").length + fake.calls("terminal.send").length, 0, "nothing reached the terminal");
    // JPEG data padded after its end marker is still whole.
    assert.equal(imageProblem(Buffer.concat([jpegOf(16), Buffer.alloc(4)]), "image/jpeg"), undefined);
    // PNG's whole signature counts, not only its first bytes; a PNG of fair length must still end in IEND.
    const png = Buffer.from(PNG, "base64");
    assert.equal(imageProblem(Buffer.concat([png.subarray(0, 4), Buffer.from("xxxx"), png.subarray(8)]), "image/png"), "not a PNG image");
    assert.equal(imageProblem(Buffer.concat([png, Buffer.alloc(8)]), "image/png"), "the PNG image is cut short");
  } finally {
    await daemon.close();
  }
});

test("a photo omp did not attach: the paste is cleared, nothing is sent, and the phone hears why", async () => {
  const fake = fakeHerdr([omp("t1", 4242)]);
  const { daemon } = daemonHeldBy(fake, 4242);
  try {
    await daemon.herdr.start();
    const entry = await daemon.ensureLive("s1");
    // omp keeps the path as text and says why (as for a file it cannot read as an image).
    fake.set((world) => {
      world.pasteAs = { t1: "text" };
    });
    await assert.rejects(entry.rpc.prompt("what is it?", [{ type: "image", data: PNG, mimeType: "image/png" }]), /could not attach the photo: Pasted path is not a supported image\.$/);
    assert.equal(fake.calls("terminal.send").length, 0, "no text sent");
    assert.deepEqual(fake.calls("terminal.keys").map((call) => call.params.keys), [["ctrl+u"]], "only the paste is cleared");
    assert.equal(composerOf(fake.screen("t1")), "");

    // No status for this paste (the one on screen is older) and no chip: not attached once the wait is over.
    fake.set((world) => {
      world.pasteAs = { t1: "nothing" };
      world.screens = { t1: " Pasted path is not a supported image\n╰─" };
    });
    entry.rpc.attachWaitMs = 300;
    await assert.rejects(entry.rpc.prompt("again", [{ type: "image", data: PNG, mimeType: "image/png" }]), /could not attach the photo: omp did not attach it in time\.$/);

    // The path shows as text, with no status at all.
    fake.set((world) => {
      world.screens = { t1: "╰─" };
    });
    entry.rpc.attachWaitMs = 30_000;
    const late = entry.rpc.prompt("path", [{ type: "image", data: PNG, mimeType: "image/png" }]);
    await until(() => fake.calls("input").length === 3, "the third paste");
    const path = fake.calls("terminal.put").at(-1).params.name;
    fake.set((world) => {
      world.screens = { t1: `╰─ /fake/files/t1/${path}` };
    });
    await assert.rejects(late, /could not attach the photo: omp took the photo's path as text\.$/);

    // One of two photos attached: still not the message the phone sent.
    fake.set((world) => {
      world.screens = { t1: "╰─" };
    });
    const partial = entry.rpc.prompt("two", [{ type: "image", data: PNG, mimeType: "image/png" }, { type: "image", data: PNG, mimeType: "image/png" }]);
    await until(() => fake.calls("input").length === 4, "the fourth paste");
    fake.set((world) => {
      // omp's own wording over SSH, ending in a full stop of its own.
      world.screens = { t1: " Image not found at /fake/files/t1/x.png. Over SSH this path is local to your terminal — paste the image directly to send its bytes.\n╰─ \uf03e #1" };
    });
    await assert.rejects(partial, /could not attach the photo: Image not found at \/fake\/files\/t1\/x\.png\. Over SSH .* to send its bytes\.$/);

    // One chip for two photos and no word from omp: not attached once the wait is over, not sent as one.
    fake.set((world) => {
      world.screens = { t1: "╰─" };
    });
    entry.rpc.attachWaitMs = 300;
    const oneOfTwo = entry.rpc.prompt("two", [{ type: "image", data: PNG, mimeType: "image/png" }, { type: "image", data: PNG, mimeType: "image/png" }]);
    await until(() => fake.calls("input").length === 5, "the fifth paste");
    fake.set((world) => {
      world.screens = { t1: "╰─ \uf03e #1" };
    });
    await assert.rejects(oneOfTwo, /omp did not attach it in time/);

    // The clear did not take: the phone is told the path is still there.
    fake.set((world) => {
      world.pasteAs = { t1: "text" };
      world.screens = { t1: "╰─" };
      world.keepOnCtrlU = true;
    });
    await assert.rejects(entry.rpc.prompt("stuck", [{ type: "image", data: PNG, mimeType: "image/png" }]), /still in the terminal's input box/);
    assert.equal(fake.calls("terminal.send").length, 0, "no text sent in any of them");
  } finally {
    await daemon.close();
  }
});

test("omp's prediction or hint on the input line does not stop a photo, and does not pass for its chip", async () => {
  const prediction = "╰─ D: 上下？";
  const fake = fakeHerdr([omp("t1", 4242)], { t1: prediction });
  const { daemon } = daemonHeldBy(fake, 4242);
  try {
    await daemon.herdr.start();
    const entry = await daemon.ensureLive("s1");
    // After a turn: omp shows its predicted next prompt on the input line; the paste replaces it.
    await entry.rpc.prompt("see", [{ type: "image", data: PNG, mimeType: "image/png" }]);
    assert.deepEqual(fake.calls("terminal.send").map((call) => call.params.text), ["see"]);
    // Just started: a hint on the right of the same line.
    fake.set((world) => {
      world.screens = { t1: "╰─                                              \uf0636 \uf0312 to change thinking effort" };
    });
    await entry.rpc.prompt("again", [{ type: "image", data: PNG, mimeType: "image/png" }]);
    assert.equal(fake.calls("terminal.send").length, 2);
    // The input line is the screen's last `╰─` line: an image preview's frame above it is not it.
    fake.set((world) => {
      world.screens = { t1: "│ preview │\n╰─ 200x200 ──╯\n status line\n╰─" };
    });
    await entry.rpc.prompt("third", [{ type: "image", data: PNG, mimeType: "image/png" }]);
    assert.equal(fake.calls("terminal.send").length, 3);

    // A prediction with `#n` in it, still there because omp has not taken the paste: not a chip.
    fake.set((world) => {
      world.pasteAs = { t1: "nothing" };
      world.screens = { t1: "╰─ D: fix #12 and #13" };
    });
    entry.rpc.attachWaitMs = 300;
    await assert.rejects(entry.rpc.prompt("two", [{ type: "image", data: PNG, mimeType: "image/png" }, { type: "image", data: PNG, mimeType: "image/png" }]), /did not attach it in time/);
    assert.equal(fake.calls("terminal.send").length, 3, "not sent");

    // A failure after a prediction: cleared, even if omp shows its prediction again.
    fake.set((world) => {
      world.pasteAs = { t1: "text" };
      world.screens = { t1: "╰─ D: fix #12" };
      world.ctrlUShows = "D: fix #12";
    });
    await assert.rejects(entry.rpc.prompt("bad", [{ type: "image", data: PNG, mimeType: "image/png" }]), /could not attach the photo: Pasted path is not a supported image\.$/);
    assert.equal(fake.calls("terminal.send").length, 3, "not sent");

    // Ctrl+U that leaves a chip this paste added behind: the phone is told to clear it there.
    fake.set((world) => {
      world.screens = { t1: "╰─ D: fix it" };
      world.ctrlUShows = "\uf03e #1";
    });
    await assert.rejects(entry.rpc.prompt("bad", [{ type: "image", data: PNG, mimeType: "image/png" }]), /clear it there\.$/);
    assert.equal(fake.calls("terminal.send").length, 3, "not sent");
  } finally {
    await daemon.close();
  }
});

test("the model list comes from an omp without a session; a switch is omp's /model, done once the session file says so", async () => {
  const fake = fakeHerdr([omp("t1", 4242, { app: "omp", state: "done" })]);
  const listing = modelListingOmp();
  const { daemon, sessionFile, dir } = daemonHeldBy(fake, 4242, "auto", listing.bin);
  try {
    await daemon.herdr.start();
    const entry = await daemon.ensureLive("s1");
    assert.equal(entry.state.capabilities.models, true, "the phone offers the model picker");
    const models = await entry.rpc.availableModels();
    assert.deepEqual(models.map((model) => `${model.provider}/${model.id}`), ["acme/fast-1", "acme/eyes/smart-2"]);
    assert.ok(listing.started().argv.includes("--no-session"), "the listing omp opens no session");
    assert.equal(realpathSync(listing.started().cwd), realpathSync(dir), "it runs where the session does");
    assert.deepEqual(await entry.rpc.availableThinkingLevels(), { levels: ["off", "low", "high"] });

    const switching = entry.rpc.setModel("acme", "eyes/smart-2");
    // The phone asks for the levels right after choosing: they are the new model's, once it is switched.
    const levels = entry.rpc.availableThinkingLevels();
    await until(() => fake.calls("terminal.send").length === 1, "the /model typed");
    assert.equal(fake.calls("terminal.send")[0].params.text, "/model acme/eyes/smart-2");
    appendFileSync(sessionFile, `${JSON.stringify({ type: "model_change", id: "mc2", parentId: "mc", model: "acme/eyes/smart-2", role: "temporary" })}\n`);
    const state = await switching;
    assert.deepEqual([state.model.provider, state.model.id], ["acme", "eyes/smart-2"]);
    assert.deepEqual(await levels, { levels: ["off", "minimal", "low", "medium", "high", "xhigh"] });

    const effort = entry.rpc.setThinkingLevel("high");
    await until(() => fake.calls("terminal.send").length === 2, "the /effort typed");
    assert.equal(fake.calls("terminal.send")[1].params.text, "/effort high");
    appendFileSync(sessionFile, `${JSON.stringify({ type: "thinking_level_change", id: "t1", parentId: "mc2", thinkingLevel: "high", configured: "high" })}\n`);
    assert.equal((await effort).thinkingLevel, "high");
    // The level it already has: nothing to type, and nothing would be recorded to wait for.
    assert.equal((await entry.rpc.setThinkingLevel("high")).thinkingLevel, "high");
    assert.equal(fake.calls("terminal.send").length, 2);
  } finally {
    await daemon.close();
  }
});

test("a switch omp refuses fails with its reason; none is typed while omp works, or as anything but one command", async () => {
  const fake = fakeHerdr([omp("t1", 4242)], { t1: "  ✗ Unknown model: acme/nope\n╰─" });
  // Before the first command the screen shows no refusal yet.
  fake.set((world) => {
    world.screenSeq = { t1: ["╰─"] };
  });
  const { daemon } = daemonHeldBy(fake, 4242);
  try {
    await daemon.herdr.start();
    const entry = await daemon.ensureLive("s1");
    entry.rpc.commandWaitMs = 300;
    await assert.rejects(entry.rpc.setModel("acme", "nope"), /did not switch the model: Unknown model: acme\/nope/);
    assert.equal(fake.calls("terminal.send").length, 1);
    await assert.rejects(entry.rpc.setThinkingLevel("max"), /did not change the thinking level; look at the terminal/);

    await assert.rejects(entry.rpc.setModel("acme", "x\n/quit"), /not a model/);
    await assert.rejects(entry.rpc.setThinkingLevel("high; rm"), /not a thinking level/);
    assert.equal(fake.calls("terminal.send").length, 2, "nothing else typed");

    fake.set((world) => {
      world.terminals[0].status = { app: "omp", state: "working" };
      world.terminals[0].status_ms = 300;
    });
    await until(() => entry.rpc.running, "omp working");
    await assert.rejects(entry.rpc.setModel("acme", "fast-1"), /busy in the terminal/);
    await assert.rejects(entry.rpc.setThinkingLevel("low"), /busy in the terminal/);
    assert.equal(fake.calls("terminal.send").length, 2, "nothing typed into a running turn");
    fake.set((world) => {
      world.terminals[0].status = { app: "omp", state: "blocked", kind: "permission" };
      world.terminals[0].status_ms = 400;
    });
    await until(() => entry.rpc.terminal?.status?.state === "blocked", "omp asking");
    await assert.rejects(entry.rpc.setModel("acme", "fast-1"), /busy in the terminal/);
    assert.equal(fake.calls("terminal.send").length, 2, "nothing typed into a dialog");
  } finally {
    await daemon.close();
  }
});

test("a refusal is the one omp showed after this command, not an older one still on screen", async () => {
  const screen = (...lines) => [...lines.map((line) => ` Error: ${line}`), "╰─"].join("\n");
  const fake = fakeHerdr([omp("t1", 4242)], { t1: "" });
  const { daemon } = daemonHeldBy(fake, 4242);
  // Each command reads the screen before it is typed and after omp did not switch.
  const shows = (before, after) =>
    fake.set((world) => {
      world.screenSeq = { t1: [before] };
      world.screens.t1 = after;
    });
  try {
    await daemon.herdr.start();
    const entry = await daemon.ensureLive("s1");
    entry.rpc.commandWaitMs = 200;
    shows(screen("Unknown model: acme/no-such"), screen("Unknown model: acme/no-such", "Unknown model: acme/bogus-x"));
    await assert.rejects(entry.rpc.setModel("acme", "bogus-x"), /did not switch the model: Unknown model: acme\/bogus-x$/);
    // The same refusal again is this command's too: one more copy than before.
    shows(screen("Unknown model: acme/bogus-x"), screen("Unknown model: acme/bogus-x", "Unknown model: acme/bogus-x"));
    await assert.rejects(entry.rpc.setModel("acme", "bogus-x"), /Unknown model: acme\/bogus-x$/);
    // Nothing new on screen: no reason, not the old one.
    shows(screen("Unknown model: acme/no-such"), screen("Unknown model: acme/no-such"));
    await assert.rejects(entry.rpc.setModel("acme", "gone"), /did not switch the model; look at the terminal\.$/);
    // A refusal that does not name the level (the model has none) still counts when it is new.
    shows(screen("Unknown model: acme/no-such"), screen("Unknown model: acme/no-such", "acme/fast-1 has no adjustable thinking level."));
    await assert.rejects(entry.rpc.setThinkingLevel("high"), /thinking level: acme\/fast-1 has no adjustable thinking level\.$/);
    // Of two new ones, the one naming this command's model.
    shows(screen(), screen("Unknown model: acme/bogus-x", "No API key for other/thing"));
    await assert.rejects(entry.rpc.setModel("acme", "bogus-x"), /Unknown model: acme\/bogus-x$/);
    // A screen herdr cannot read: the plain error, not a failure of its own.
    const screen0 = daemon.herdr.screen;
    daemon.herdr.screen = () => Promise.reject(new Error("herdr terminal.read failed"));
    await assert.rejects(entry.rpc.setModel("acme", "bogus-x"), /did not switch the model; look at the terminal\.$/);
    daemon.herdr.screen = screen0;
  } finally {
    await daemon.close();
  }
});

test("the refusal chosen: new copies beyond what was on screen, the one naming the command first", () => {
  assert.equal(freshReason(["a x"], ["a x", "b y"], "z"), "b y");
  assert.equal(freshReason(["a x"], ["a x"], "x"), undefined);
  assert.equal(freshReason(["a x"], ["a x", "a x"], "x"), "a x");
  assert.equal(freshReason([], ["a x", "b y"], "x"), "a x");
  // The screen before could not be read: only a refusal naming the command is trusted.
  assert.equal(freshReason(undefined, ["a x", "b y"], "x"), "a x");
  assert.equal(freshReason(undefined, ["b y"], "x"), undefined);
});

test("dialog keys go in only while the same dialog is up, once per dialog", async () => {
  const fake = fakeHerdr([omp("t1", 4242)], { t1: "Allow bash?\n> Yes\n  No" });
  const { daemon } = daemonHeldBy(fake, 4242);
  try {
    await daemon.herdr.start();
    const entry = await daemon.ensureLive("s1");
    const asked = new Promise((resolveAsk) => entry.rpc.once("approval", resolveAsk));
    fake.set((world) => {
      world.terminals[0].status = { app: "omp", state: "blocked", kind: "permission" };
      world.terminals[0].status_ms = 200;
    });
    const request = await asked;
    assert.equal(request.method, "keys");
    assert.match(request.screen, /Allow bash\?/);
    assert.equal(entry.openRequests().length, 1);

    // The screen moved on under the phone: no keys, and the old request is gone.
    fake.set((world) => {
      world.screens.t1 = "Allow edit?\n> Yes\n  No";
    });
    const fresh = new Promise((resolveAsk) => entry.rpc.once("approval", resolveAsk));
    await assert.rejects(entry.rpc.respondExtension(request.id, { keys: ["enter"] }), /changed/);
    assert.equal(fake.calls("terminal.keys").length, 0);
    await assert.rejects(entry.rpc.respondExtension(request.id, { keys: ["enter"] }), /unknown|answered/);

    // The phone answers the dialog as it is now, once.
    const current = await fresh;
    assert.match(current.screen, /Allow edit\?/);
    await entry.rpc.respondExtension(current.id, { keys: ["enter"] });
    assert.deepEqual(fake.calls("terminal.keys").map((call) => call.params.keys), [["enter"]]);
    await assert.rejects(entry.rpc.respondExtension(current.id, { keys: ["enter"] }), /unknown|answered/);
    assert.equal(fake.calls("terminal.keys").length, 1, "the panel works once");

    // Not blocked any more: no dialog is left open.
    fake.set((world) => {
      world.terminals[0].status = { app: "omp", state: "working" };
      world.terminals[0].status_ms = 300;
    });
    await until(() => entry.rpc.terminal?.status?.state === "working" && entry.openRequests().length === 0, "the dialog to close");
  } finally {
    await daemon.close();
  }
});

/** omp's screen with a dialog: output above, the dialog box, then the footer whose spinner and clock tick. */
const dialogScreen = (tick, choice = "> Approve") =>
  ["Warning: an extension failed to load", "╭─── $ date", "│ Tue", `╰─── elapsed ${tick}.0s ──`, "", "╭─ Allow tool: bash ──", "│ Command: date", `│ ${choice}`, "│   Deny", "╰──────────", `⠙ ${tick}s  Opus · tmp ── 4% ──`, "╰─"].join("\n");

test("the dialog box alone is shown and checked: a ticking footer does not block the keys", async () => {
  const fake = fakeHerdr([omp("t1", 4242)], { t1: dialogScreen(8) });
  const { daemon } = daemonHeldBy(fake, 4242);
  try {
    await daemon.herdr.start();
    const entry = await daemon.ensureLive("s1");
    const asked = new Promise((resolveAsk) => entry.rpc.once("approval", resolveAsk));
    fake.set((world) => {
      world.terminals[0].status = { app: "omp", state: "blocked", kind: "permission", msg: "Allow tool: bash Command: date" };
      world.terminals[0].status_ms = 200;
    });
    const request = await asked;
    assert.equal(request.screen, ["╭─ Allow tool: bash ──", "│ Command: date", "│ > Approve", "│   Deny", "╰──────────"].join("\n"));
    assert.equal(request.title, "Allow tool: bash Command: date");

    fake.set((world) => {
      world.screens.t1 = dialogScreen(9);
    });
    await entry.rpc.respondExtension(request.id, { keys: ["enter"] });
    assert.deepEqual(fake.calls("terminal.keys").map((call) => call.params.keys), [["enter"]]);
  } finally {
    await daemon.close();
  }
});

test("a different choice highlighted in the dialog is a changed dialog", async () => {
  const fake = fakeHerdr([omp("t1", 4242)], { t1: dialogScreen(8) });
  const { daemon } = daemonHeldBy(fake, 4242);
  try {
    await daemon.herdr.start();
    const entry = await daemon.ensureLive("s1");
    const asked = new Promise((resolveAsk) => entry.rpc.once("approval", resolveAsk));
    fake.set((world) => {
      world.terminals[0].status = { app: "omp", state: "blocked", kind: "permission" };
      world.terminals[0].status_ms = 200;
    });
    const request = await asked;
    fake.set((world) => {
      world.screens.t1 = dialogScreen(9, "  Approve").replace("│   Deny", "│ > Deny");
    });
    await assert.rejects(entry.rpc.respondExtension(request.id, { keys: ["enter"] }), /changed/);
    assert.equal(fake.calls("terminal.keys").length, 0);
  } finally {
    await daemon.close();
  }
});

test("messages omp appends to the session file reach the phone, and its run state follows herdr", async () => {
  const fake = fakeHerdr([omp("t1", 4242)]);
  const { daemon, sessionFile } = daemonHeldBy(fake, 4242);
  try {
    await daemon.herdr.start();
    const entry = await daemon.ensureLive("s1");
    const events = [];
    entry.rpc.on("event", (event) => events.push(event));
    fake.set((world) => {
      world.terminals[0].status = { app: "omp", state: "working" };
      world.terminals[0].status_ms = 400;
    });
    await until(() => events.some((event) => event.type === "agent_start"), "agent_start");
    appendFileSync(sessionFile, `${JSON.stringify(message("assistant", "done here", 2_000))}\n`);
    await until(() => events.some((event) => event.type === "message_end"), "message_end");
    assert.equal(events.find((event) => event.type === "message_end").message.content[0].text, "done here");
    await until(() => entry.messages.length === 2, "the message kept for later phones");
    // A tool call opens its card on the phone and its result closes it, as a live omp's
    // tool_execution_start and tool_execution_end do: the phone attaches a result only to a card it has.
    appendFileSync(
      sessionFile,
      `${JSON.stringify({ type: "message", id: "a2", parentId: null, timestamp: new Date(2_500).toISOString(), message: { role: "assistant", content: [{ type: "text", id: "part-1", text: "checking" }, { type: "toolCall", id: "call-1", name: "bash", arguments: { command: "date", i: "Reading the date" } }], timestamp: 2_500 } })}\n`,
    );
    const started = await until(() => events.find((event) => event.type === "tool_execution_start"), "tool_execution_start");
    assert.deepEqual([started.toolCallId, started.toolName, started.args, started.intent], ["call-1", "bash", { command: "date", i: "Reading the date" }, "Reading the date"]);
    appendFileSync(
      sessionFile,
      `${JSON.stringify({ type: "message", id: "r1", parentId: null, timestamp: new Date(3_000).toISOString(), message: { role: "toolResult", toolCallId: "call-1", toolName: "bash", content: [{ type: "text", text: "Tue" }], details: { sentFile: { path: "/tmp/x.txt", name: "x.txt", size: 3 } }, isError: false, timestamp: 3_000 } })}\n`,
    );
    const ended = await until(() => events.find((event) => event.type === "tool_execution_end"), "tool_execution_end");
    assert.deepEqual([ended.toolCallId, ended.toolName, ended.isError, ended.result.content[0].text, ended.result.details.sentFile.name], ["call-1", "bash", false, "Tue", "x.txt"]);
    assert.ok(events.indexOf(started) < events.indexOf(ended), "the card opens before its result arrives");
    // Only the tool call opens a card, not the message's other parts.
    assert.deepEqual(events.filter((event) => event.type === "tool_execution_start").map((event) => event.toolCallId), ["call-1"]);
    fake.set((world) => {
      world.terminals[0].status = { app: "omp", state: "idle" };
      world.terminals[0].status_ms = 500;
    });
    await until(() => events.some((event) => event.type === "agent_end"), "agent_end");
  } finally {
    await daemon.close();
  }
});

/** The screen as omp draws it a moment before its dialog: only the tool's preview box. */
const previewScreen = (tick) => ["Warning: an extension failed to load", "╭─── $ touch /tmp/FIRST │", "│ preparing", "╰──────────", "", `⠙ ${tick}s  Opus · tmp ── 4% ──`, "╰─"].join("\n");

/** Opens `s1` through herdr on a fake with terminal t1 = omp 4242, then puts it in `blocked` with `screens`. */
async function blockedSession(fake, status = { app: "omp", state: "blocked", kind: "permission" }) {
  const { daemon } = daemonHeldBy(fake, 4242);
  await daemon.herdr.start();
  const entry = await daemon.ensureLive("s1");
  const asked = new Promise((resolveAsk) => entry.rpc.once("approval", resolveAsk));
  fake.set((world) => {
    world.terminals[0].status = status;
    world.terminals[0].status_ms = 200;
  });
  return { daemon, entry, request: await asked };
}

test("a dialog read before omp drew it is read again: the phone gets the dialog, not the tool preview", async () => {
  const fake = fakeHerdr([omp("t1", 4242)], { t1: dialogScreen(9) });
  fake.set((world) => {
    world.screenSeq = { t1: [previewScreen(7), previewScreen(8)] };
  });
  const { daemon, entry, request } = await blockedSession(fake);
  try {
    assert.match(request.screen, /Allow tool: bash/, "the request shows the dialog");
    await entry.rpc.respondExtension(request.id, { keys: ["enter"] });
    assert.deepEqual(fake.calls("terminal.keys").map((call) => call.params.keys), [["enter"]]);
  } finally {
    await daemon.close();
  }
});

test("a dialog that no longer matches the phone's copy is sent again as a new request, and that one can be answered", async () => {
  const fake = fakeHerdr([omp("t1", 4242)], { t1: dialogScreen(8) });
  const { daemon, entry, request } = await blockedSession(fake);
  try {
    const again = new Promise((resolveAsk) => entry.rpc.once("approval", resolveAsk));
    fake.set((world) => {
      world.screens.t1 = dialogScreen(9).replace("Command: date", "Command: rm -rf build");
    });
    await assert.rejects(entry.rpc.respondExtension(request.id, { keys: ["enter"] }), /changed/);
    const fresh = await again;
    assert.notEqual(fresh.id, request.id);
    assert.match(fresh.screen, /rm -rf build/);
    await entry.rpc.respondExtension(fresh.id, { keys: ["enter"] });
    assert.equal(fake.calls("terminal.keys").length, 1);
  } finally {
    await daemon.close();
  }
});

test("another omp process in the same terminal is not this session's: nothing is typed and the session closes", async () => {
  const fake = fakeHerdr([omp("t1", 4242)]);
  const { daemon } = daemonHeldBy(fake, 4242);
  try {
    await daemon.herdr.start();
    const entry = await daemon.ensureLive("s1");
    fake.set((world) => {
      world.terminals[0].foreground = { pid: 9999, name: "omp", argv: ["omp"], cwd: "/tmp" };
      world.terminals[0].pid = 9999;
    });
    await until(() => entry.closed, "the session to close for another omp");
    await assert.rejects(entry.rpc.prompt("hello"), /not running omp/);
    assert.equal(fake.calls("terminal.send").length, 0);
  } finally {
    await daemon.close();
  }
});

test("omp's status with a shell in the foreground is not an omp terminal", async () => {
  const fake = fakeHerdr([omp("t1", 4242, { app: "omp", state: "idle" }, { foreground: { pid: 4242, name: "zsh", argv: ["zsh"], cwd: "/tmp" } })]);
  const herdr = new Herdr({ bin: fake.bin, env: fake.env });
  try {
    await herdr.start();
    assert.equal(herdr.ompTerminal(4242), undefined);
  } finally {
    herdr.close();
  }
});

test("a dialog whose status time changed is a new dialog, even with the same box", async () => {
  const fake = fakeHerdr([omp("t1", 4242)], { t1: dialogScreen(8) });
  const { daemon, entry, request } = await blockedSession(fake);
  try {
    // Answered in the terminal and asked again with the same words: the phone's answer was for the first one.
    entry.rpc.follow = () => undefined;
    fake.set((world) => {
      world.terminals[0].status_ms = 900;
    });
    await assert.rejects(entry.rpc.respondExtension(request.id, { keys: ["enter"] }), /changed/);
    assert.equal(fake.calls("terminal.keys").length, 0);
  } finally {
    await daemon.close();
  }
});

test("one dialog takes one answer, even when two arrive together", async () => {
  const fake = fakeHerdr([omp("t1", 4242)], { t1: dialogScreen(8) });
  const { daemon, entry, request } = await blockedSession(fake);
  try {
    const answers = await Promise.allSettled([
      entry.rpc.respondExtension(request.id, { keys: ["enter"] }),
      entry.rpc.respondExtension(request.id, { keys: ["enter"] }),
    ]);
    assert.deepEqual(answers.map((answer) => answer.status).sort(), ["fulfilled", "rejected"]);
    assert.equal(fake.calls("terminal.keys").length, 1);
  } finally {
    await daemon.close();
  }
});

test("only dialog keys are pressed: ctrl+c, letters or text are refused", async () => {
  const fake = fakeHerdr([omp("t1", 4242)], { t1: dialogScreen(8) });
  const { daemon, entry, request } = await blockedSession(fake);
  try {
    for (const keys of [["ctrl+c"], ["a"], ["rm -rf /"], [], ["enter", "enter", "enter", "enter", "enter", "enter", "enter", "enter", "enter"]]) {
      await assert.rejects(entry.rpc.respondExtension(request.id, { keys }), /a dialog takes keys/, JSON.stringify(keys));
    }
    assert.equal(fake.calls("terminal.keys").length, 0);
    await entry.rpc.respondExtension(request.id, { keys: ["down", "enter"] });
    assert.deepEqual(fake.calls("terminal.keys").map((call) => call.params.keys), [["down", "enter"]]);
  } finally {
    await daemon.close();
  }
});

/** The omp-mobile plugin's list of approvals in that omp, as it writes it beside the session file. */
const listApprovals = (sessionFile, approvals, pid = 4242) =>
  writeJson(approvalsPath(sessionFile), { pid, sessionId: "s1", at: Date.now(), approvals });
const bashPrompt = { full: "Allow tool: bash\nCommand: date", compact: "Allow tool: bash", session: "Approve bash for this session" };

test("an approval the plugin lists is answered natively, not with keys, until the list says it closed", async () => {
  const fake = fakeHerdr([omp("t1", 4242)], { t1: dialogScreen(8) });
  const { daemon, sessionFile } = daemonHeldBy(fake, 4242);
  try {
    await daemon.herdr.start();
    const entry = await daemon.ensureLive("s1");
    listApprovals(sessionFile, [{ approvalId: "a-1", toolName: "bash", toolCallId: "c1", prompt: bashPrompt, answerable: true }]);
    fake.set((world) => {
      world.terminals[0].status = { app: "omp", state: "blocked", kind: "permission" };
      world.terminals[0].status_ms = 200;
    });
    // Whatever came first, the phone ends up with OMP's own approval and no terminal keys for that same dialog.
    await until(
      () => entry.openRequests().length === 1 && entry.openRequests()[0].method === "select",
      "the listed approval to be the only open request",
    );
    const [request] = entry.openRequests();
    assert.equal(request.id, "a-1");
    assert.equal(request.title, bashPrompt.full);
    assert.deepEqual(request.options, ["Approve", "Approve bash for this session", "Deny"]);
    // The terminal draws a new frame of that same dialog: it is still the listed approval, not a keys dialog.
    fake.set((world) => {
      world.terminals[0].status_ms = 250;
    });
    await entry.rpc.openDialog(entry.rpc.terminal);
    assert.deepEqual(entry.openRequests().map((open) => open.method), ["select"]);

    await assert.rejects(entry.rpc.respondExtension("a-1", { value: "Approve everything" }), (error) => error.status === 400);
    const resolved = [];
    entry.rpc.on("approval-resolved", (event) => resolved.push(event));
    await entry.rpc.respondExtension("a-1", { value: "Approve bash for this session" });
    const answer = JSON.parse(readFileSync(answerPath(sessionFile, "a-1"), "utf8"));
    assert.deepEqual([answer.pid, answer.sessionId, answer.approvalId, answer.choice], [4242, "s1", "a-1", "Approve bash for this session"]);
    assert.equal(fake.calls("terminal.keys").length, 0, "nothing is typed into the terminal");
    assert.deepEqual(resolved, [{ id: "a-1", reason: "answered" }], "phones drop it once it is answered");
    assert.deepEqual(entry.openRequests(), []);

    // The plugin handed it over and dropped it from its list; the terminal now asks something else.
    fake.set((world) => {
      world.screens.t1 = dialogScreen(9, "> Option A");
      world.terminals[0].status_ms = 300;
    });
    listApprovals(sessionFile, []);
    await until(() => !entry.rpc.bridged.has("a-1"), "the session to see the list drop it");
    assert.deepEqual(resolved, [{ id: "a-1", reason: "answered" }], "phones are not told twice");
    assert.equal(existsSync(answerPath(sessionFile, "a-1")), false, "an answer nobody took is not left behind");
    await until(() => entry.openRequests()[0]?.method === "keys", "the terminal's next dialog to be offered as keys");
  } finally {
    await daemon.close();
  }
});

test("an approval only the terminal may answer, or a list another omp left, keeps the terminal's keys", async () => {
  const fake = fakeHerdr([omp("t1", 4242)], { t1: dialogScreen(8) });
  const { daemon, sessionFile } = daemonHeldBy(fake, 4242);
  try {
    await daemon.herdr.start();
    const entry = await daemon.ensureLive("s1");
    listApprovals(sessionFile, [{ approvalId: "a-2", toolName: "computer", toolCallId: "c2", prompt: bashPrompt, answerable: false, safetyChecks: true }]);
    const asked = new Promise((resolveAsk) => entry.rpc.once("approval", resolveAsk));
    fake.set((world) => {
      world.terminals[0].status = { app: "omp", state: "blocked", kind: "permission" };
      world.terminals[0].status_ms = 200;
    });
    await until(() => entry.openRequests().length > 0, "the terminal's dialog to be offered");
    entry.rpc.readBridge();
    assert.deepEqual(entry.openRequests().map((open) => open.method), ["keys"], "the host-only approval is not offered natively");

    listApprovals(sessionFile, [{ approvalId: "a-3", toolName: "bash", toolCallId: "c3", prompt: bashPrompt, answerable: true }], 9999);
    entry.rpc.readBridge();
    assert.deepEqual(entry.openRequests().map((open) => open.method), ["keys"], "another process's list is not this omp's");
  } finally {
    await daemon.close();
  }
});

test("a listed approval takes the first answer: a second one, from any phone or path, is refused and the first stays", async () => {
  for (const [first, second, choice, reason] of [
    [{ value: "Approve" }, { cancelled: true }, "Approve", "answered"],
    [{ value: "Deny" }, { value: "Approve" }, "Deny", "answered"],
    [{ cancelled: true }, { value: "Approve" }, "Deny", "cancelled"],
  ]) {
    const fake = fakeHerdr([omp("t1", 4242)], { t1: dialogScreen(8) });
    const { daemon, entry, sessionFile } = await listedSession(fake);
    try {
      const resolved = [];
      entry.rpc.on("approval-resolved", (event) => resolved.push(event));
      await entry.rpc.respondExtension("a-1", first);
      // The plugin has not taken it yet: the approval is still listed.
      await assert.rejects(entry.rpc.respondExtension("a-1", second), (error) => error.status === 409 && /already answered/.test(error.message));
      assert.equal(JSON.parse(readFileSync(answerPath(sessionFile, "a-1"), "utf8")).choice, choice);
      // Until the plugin takes it, the terminal's dialog is not offered as keys either.
      await entry.rpc.openDialog(entry.rpc.terminal);
      assert.deepEqual(entry.openRequests(), []);
      // Letting the session go does not tell the phones about it a second time.
      await entry.rpc.close();
      assert.deepEqual(resolved, [{ id: "a-1", reason }], JSON.stringify(first));
    } finally {
      await daemon.close();
    }
  }
});

test("over HTTP, the second answer to a listed approval is a 409", async () => {
  const fake = fakeHerdr([omp("t1", 4242)], { t1: dialogScreen(8) });
  const { daemon, sessionFile } = daemonHeldBy(fake, 4242);
  try {
    await daemon.listen();
    await until(() => daemon.herdr.online, "herdr to come online");
    const entry = await daemon.ensureLive("s1");
    listApprovals(sessionFile, [{ approvalId: "a-1", toolName: "bash", toolCallId: "c1", prompt: bashPrompt, answerable: true }]);
    await until(() => entry.openRequests()[0]?.method === "select", "the listed approval");
    const base = `http://127.0.0.1:${daemon.server.address().port}`;
    const answer = (body) =>
      fetch(`${base}/sessions/s1/answer`, { method: "POST", headers: { authorization: `Bearer ${daemon.token}`, "content-type": "application/json" }, body: JSON.stringify({ id: "a-1", ...body }) });
    assert.equal((await answer({ value: "Approve" })).status, 200);
    const second = await answer({ cancelled: true });
    assert.equal(second.status, 409);
    assert.match((await second.json()).error, /already answered/);
    assert.equal(JSON.parse(readFileSync(answerPath(sessionFile, "a-1"), "utf8")).choice, "Approve");
  } finally {
    await daemon.close();
  }
});

/** Opens `s1` with t1 blocked on a dialog and the plugin listing `a-1` for it: the phone holds OMP's own approval. */
async function listedSession(fake) {
  const { daemon, sessionFile } = daemonHeldBy(fake, 4242);
  await daemon.herdr.start();
  const entry = await daemon.ensureLive("s1");
  listApprovals(sessionFile, [{ approvalId: "a-1", toolName: "bash", toolCallId: "c1", prompt: bashPrompt, answerable: true }]);
  fake.set((world) => {
    world.terminals[0].status = { app: "omp", state: "blocked", kind: "permission" };
    world.terminals[0].status_ms = 200;
  });
  await until(
    () => entry.openRequests().length === 1 && entry.openRequests()[0].method === "select",
    "the listed approval to be the only open request",
  );
  return { daemon, entry, sessionFile };
}

test("once the listed approval closes and the terminal still asks with the same status, its keys are offered", async () => {
  const fake = fakeHerdr([omp("t1", 4242)], { t1: dialogScreen(8) });
  const { daemon, entry, sessionFile } = await listedSession(fake);
  try {
    // Another question in the same blocked status (herdr reports no change): only the list tells the daemon.
    fake.set((world) => {
      world.screens.t1 = dialogScreen(9, "> Option A");
    });
    listApprovals(sessionFile, []);
    await until(() => entry.openRequests().length === 1 && entry.openRequests()[0].method === "keys", "the terminal's keys to be offered again");
    assert.equal(entry.rpc.terminal.status_ms, 200, "herdr reported nothing new");
  } finally {
    await daemon.close();
  }
});

test("Cancel on a listed approval is a Deny", async () => {
  const fake = fakeHerdr([omp("t1", 4242)], { t1: dialogScreen(8) });
  const { daemon, entry, sessionFile } = await listedSession(fake);
  try {
    await entry.rpc.respondExtension("a-1", { cancelled: true });
    assert.equal(JSON.parse(readFileSync(answerPath(sessionFile, "a-1"), "utf8")).choice, "Deny");
  } finally {
    await daemon.close();
  }
});

test("a listed approval is not answered once the terminal no longer runs this omp", async () => {
  const fake = fakeHerdr([omp("t1", 4242)], { t1: dialogScreen(8) });
  const { daemon, entry, sessionFile } = await listedSession(fake);
  try {
    // herdr already knows; the session has not caught up yet.
    entry.rpc.follow = () => undefined;
    fake.set((world) => {
      world.terminals[0].foreground = { pid: 4300, name: "zsh", argv: ["zsh"], cwd: "/tmp" };
    });
    await until(() => daemon.herdr.terminal("t1")?.foreground.pid === 4300, "herdr to see the shell");
    await assert.rejects(entry.rpc.respondExtension("a-1", { value: "Approve" }), /not running omp/);
    assert.equal(existsSync(answerPath(sessionFile, "a-1")), false, "no answer written");
  } finally {
    await daemon.close();
  }
});

test("phones are told a listed approval closed when the session ends or is let go", async () => {
  for (const how of ["omp left", "let go"]) {
    const fake = fakeHerdr([omp("t1", 4242)], { t1: dialogScreen(8) });
    const { daemon, entry } = await listedSession(fake);
    try {
      const resolved = [];
      entry.rpc.on("approval-resolved", (event) => resolved.push(event));
      if (how === "omp left") {
        fake.set((world) => {
          world.terminals[0].foreground = { pid: 4300, name: "zsh", argv: ["zsh"], cwd: "/tmp" };
        });
        await until(() => entry.closed, "the session to close");
      } else {
        await entry.rpc.close();
      }
      assert.deepEqual(resolved, [{ id: "a-1", reason: "closed" }], how);
      assert.equal(entry.openRequests().length, 0, how);
    } finally {
      await daemon.close();
    }
  }
});

test("a listed approval whose id names no answer file never reaches the phone, and its going does not stop the daemon", async () => {
  const fake = fakeHerdr([omp("t1", 4242)], { t1: dialogScreen(8) });
  const { daemon, sessionFile } = daemonHeldBy(fake, 4242);
  try {
    await daemon.herdr.start();
    const entry = await daemon.ensureLive("s1");
    const seen = [];
    entry.rpc.on("approval", (request) => seen.push(request.id));
    const listed = (approvalId) => listApprovals(sessionFile, [{ approvalId, toolName: "bash", toolCallId: "c", prompt: bashPrompt, answerable: true }]);
    const ticks = () => new Promise((resolveWait) => setTimeout(resolveWait, 700));
    // Each change is followed by the session's own timer, as in the daemon; each is left long enough to be seen.
    listed("bad id!");
    await ticks();
    listed("a-8");
    await until(() => seen.includes("a-8"), "a good approval to reach the phone");
    listed("bad id!");
    await ticks();
    await until(() => !entry.rpc.bridged.has("a-8"), "the good one to close");
    listApprovals(sessionFile, []);
    listed("a-9");
    await until(() => seen.includes("a-9"), "the session to go on following the list");
    assert.deepEqual(seen, ["a-8", "a-9"], "the bad id never reached the phone");
    assert.equal(entry.closed, false);
  } finally {
    await daemon.close();
  }
});

test("a failure while following the files is logged and the session goes on, not thrown out of its timer", async () => {
  const fake = fakeHerdr([omp("t1", 4242)]);
  const { daemon, sessionFile } = daemonHeldBy(fake, 4242);
  try {
    await daemon.herdr.start();
    const entry = await daemon.ensureLive("s1");
    const logged = [];
    entry.rpc.log = (error) => logged.push(error);
    const readBridge = entry.rpc.readBridge;
    entry.rpc.readBridge = () => {
      throw new Error("disk went away");
    };
    await until(() => logged.length > 0, "the failure to be logged");
    assert.equal(logged[0].message, "disk went away");
    entry.rpc.readBridge = readBridge;
    const asked = new Promise((resolveAsk) => entry.rpc.once("approval", resolveAsk));
    listApprovals(sessionFile, [{ approvalId: "a-10", toolName: "bash", toolCallId: "c10", prompt: bashPrompt, answerable: true }]);
    assert.equal((await asked).id, "a-10");
  } finally {
    await daemon.close();
  }
});
