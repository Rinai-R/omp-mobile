/**
 * The Rex backend against a fake Rex server (fixtures/fake-rex.mjs): finding
 * the Rex block that runs a session's omp, falling back when Rex is missing,
 * input as Rex's paste and key events, dialog keys only after checking the
 * dialog is still the same, photos, model switches, and Rex going away.
 * What a terminal session does beyond its host (the session file, approvals
 * the plugin lists) is the same code as herdr's, tested in herdr.test.mjs.
 * No real Rex is involved.
 */
import assert from "node:assert/strict";
import { appendFileSync, chmodSync, mkdirSync, mkdtempSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { answerPath, approvalsPath, writeJson } from "../src/approval-bridge.mjs";
import { fakeRex, ompBlock } from "../fixtures/fake-rex.mjs";
import { Daemon } from "../src/server.mjs";

const B1 = "block:01a259ae-8f8b-71ff-8254-2ffb19b45ceb";
const shellBlock = (block, pid) => ({ ...ompBlock(block, pid), foreground: { pid, name: "zsh", cwd: "/tmp" }, records: [] });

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

/** A daemon whose registry names session `s1` (file with one message), held by `pid`, with Rex `mode` on the fake. */
function daemonHeldBy(fake, pid, mode = "auto") {
  const dir = mkdtempSync(join(tmpdir(), "omp-mobile-rex-daemon-"));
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
    { host: "127.0.0.1", port: 0, cwd: dir, omp: "/bin/false", ompHome: dir, registryFile: join(dir, "sessions.json"), log: () => undefined, rex: mode, rexSocket: fake?.socket, rexPhotoDir: join(dir, "photos") },
    "herdr-token-0123456789",
  );
  daemon.registry.set("s1", { id: "s1", title: "one", cwd: dir, sessionFile, createdAt: 0, updatedAt: 0 });
  daemon.owners = () => Promise.resolve(new Map([["s1", pid]]));
  daemon.scanOmpSessions = () => Promise.resolve([]);
  return { daemon, sessionFile, dir };
}

test("an omp Rex block is found by its process; a shell, a status an earlier omp left, or a child's status is not", async () => {
  const stale = { ...ompBlock("block:c", 77), foreground: { pid: 78, name: "omp", cwd: "/" } };
  const child = { ...ompBlock("block:d", 88), records: [{ id: "build", state: "working", app: "omp", updated_at: "2026-12-09T08:00:00Z", owner: { pid: 88, name: "omp" } }] };
  const other = { ...ompBlock("block:e", 66), session_id: "session:two" };
  const files = { ...ompBlock("block:f", 55), creator: "com.superlogical.fs" };
  const fake = await fakeRex([ompBlock(B1, 4242), shellBlock("block:b", 99), stale, child, other, files], {
    sessions: [
      { session_id: "session:one", label: "work" },
      { session_id: "session:two", label: "side" },
    ],
  });
  const { daemon } = daemonHeldBy(fake, 4242);
  try {
    await daemon.rex.start();
    assert.equal(daemon.rex.online, true);
    assert.equal(daemon.rex.ompTerminal(4242)?.address, B1);
    assert.equal(daemon.rex.ompTerminal(99), undefined, "a shell is never an omp terminal");
    assert.equal(daemon.rex.ompTerminal(78), undefined, "the status is the exited omp's, not this one's");
    assert.equal(daemon.rex.ompTerminal(77), undefined);
    assert.equal(daemon.rex.ompTerminal(88), undefined, "only the root record is the foreground program's own status");
    assert.equal(daemon.rex.ompTerminal(66)?.label, "side");
    assert.equal(daemon.rex.ompTerminal(55), undefined, "only terminal blocks are read");
    // The whole session goes: its blocks with it.
    fake.destroy("session:two");
    await until(() => daemon.rex.ompTerminal(66) === undefined, "the destroyed session's block to be forgotten");
    // A block whose closing was missed is forgotten once reading it fails.
    fake.vanish(B1);
    await until(() => daemon.rex.ompTerminal(4242) === undefined, "the vanished block to be forgotten");
    // omp starts in the shell block: Rex reports the new foreground and its status.
    fake.set("block:b", (block) => {
      block.foreground = { pid: 100, name: "omp", cwd: "/tmp" };
      block.records = [{ state: "working", app: "omp", updated_at: "2026-12-09T08:00:01Z", owner: { pid: 100, name: "omp" } }];
    });
    await until(() => daemon.rex.ompTerminal(100)?.status?.state === "working", "the new omp to be seen");
    fake.close("block:b");
    await until(() => daemon.rex.ompTerminal(100) === undefined, "the closed block to be forgotten");
  } finally {
    await daemon.close();
    await fake.stop();
  }
});

test("a Rex that is not installed, not running, or too old leaves the daemon offline, not failing", async () => {
  const fake = await fakeRex([ompBlock(B1, 4242)], { revision: 23 });
  const foreign = await fakeRex([ompBlock(B1, 4242)], { protocol: "rex.control.v2" });
  const silent = await fakeRex([ompBlock(B1, 4242)], { silent: true });
  const dir = mkdtempSync(join(tmpdir(), "omp-mobile-rex-missing-"));
  const { Rex } = await import("../src/rex.mjs");
  try {
    for (const options of [{ bin: join(dir, "no-such-rex") }, { socket: join(dir, "no-such-socket") }, { socket: fake.socket }, { socket: foreign.socket }, { socket: silent.socket, timeoutMs: 200 }]) {
      const rex = new Rex(options);
      await rex.start();
      assert.equal(rex.online, false, JSON.stringify(options));
      assert.equal(rex.ompTerminal(4242), undefined);
      rex.close();
    }
    assert.equal(fake.calls("hello").length, 1, "the old server was asked, and closed the connection");
    assert.equal(foreign.calls("session.attach_all").length, 0, "nothing is asked of a server that speaks another protocol");
  } finally {
    await fake.stop();
    await foreign.stop();
    await silent.stop();
  }
});

test("a Rex that stays away is logged once, not at every retry; again only after it was back and went", async () => {
  const fake = await fakeRex([ompBlock(B1, 4242)]);
  const dir = mkdtempSync(join(tmpdir(), "omp-mobile-rex-quiet-"));
  const { Rex } = await import("../src/rex.mjs");
  const lines = [];
  const rex = new Rex({ socket: join(dir, "no-such-socket"), log: (line) => lines.push(line) });
  const missing = new Rex({ bin: join(dir, "no-such-rex"), log: (line) => lines.push(line) });
  try {
    await rex.start();
    await rex.start();
    await rex.start();
    assert.equal(lines.length, 1, lines.join("\n"));
    assert.match(lines[0], /^rex: not available/);
    rex.socket = fake.socket;
    await rex.start();
    assert.equal(rex.online, true);
    rex.socket = join(dir, "no-such-socket");
    fake.drop();
    await until(() => !rex.online, "the drop to be seen");
    await rex.start();
    await rex.start();
    assert.equal(lines.length, 2, "logged again once it went away after being back");
    await missing.start();
    await missing.start();
    assert.equal(lines.length, 3);
    assert.match(lines[2], /no rex CLI at .*no-such-rex/);
  } finally {
    rex.close();
    missing.close();
    await fake.stop();
  }
});

test("a Rex closed while it was still looking for the server connects to nothing", async () => {
  const fake = await fakeRex([ompBlock(B1, 4242)]);
  const dir = mkdtempSync(join(tmpdir(), "omp-mobile-rex-closed-"));
  const bin = join(dir, "rex");
  // A slow `rex whoami`: the daemon closes before it answers.
  writeFileSync(bin, `#!/bin/sh\nsleep 0.3\nprintf '%s' '${JSON.stringify({ endpoint: `unix://${fake.socket.split("/").map(encodeURIComponent).join("/")}` })}'\n`);
  chmodSync(bin, 0o755);
  const { Rex } = await import("../src/rex.mjs");
  const rex = new Rex({ bin });
  try {
    const starting = rex.start();
    rex.close();
    await starting;
    assert.equal(rex.online, false);
    assert.equal(fake.calls("hello").length, 0, "no connection is opened after close: it would keep the process alive");
    // Closed while the blocks are being read: not online either.
    fake.world.slow = 200;
    const reading = new Rex({ socket: fake.socket });
    const started = reading.start();
    await until(() => fake.calls("block.method").length > 0, "the blocks to be read");
    reading.close();
    await started;
    assert.equal(reading.online, false);
  } finally {
    rex.close();
    await fake.stop();
  }
});

test("a call Rex has not answered when it goes away fails at once, not at its timeout", async () => {
  const fake = await fakeRex([ompBlock(B1, 4242)]);
  const { daemon } = daemonHeldBy(fake, 4242);
  try {
    await daemon.rex.start();
    fake.world.hang = "format";
    const reading = daemon.rex.screen(B1);
    await until(() => fake.calls("block.method").some((call) => call.payload.method === "format"), "the read to be asked");
    const started = Date.now();
    fake.drop();
    await assert.rejects(reading, /rex went away/);
    assert.ok(Date.now() - started < 1_000);
  } finally {
    await daemon.close();
    await fake.stop();
  }
});

test("a block that closes while it is being read again is not brought back", async () => {
  const fake = await fakeRex([ompBlock(B1, 4242)]);
  const { daemon } = daemonHeldBy(fake, 4242);
  try {
    await daemon.rex.start();
    fake.world.slow = 150;
    fake.report(B1, "working");
    await until(() => fake.calls("block.method").length >= 4, "the block to be read again");
    fake.close(B1);
    await until(() => daemon.rex.ompTerminal(4242) === undefined, "the closed block to be forgotten");
    await new Promise((resolveWait) => setTimeout(resolveWait, 300));
    assert.equal(daemon.rex.terminal(B1), undefined, "the late answer does not bring it back");
  } finally {
    await daemon.close();
    await fake.stop();
  }
});

test("where the server listens is what rex whoami says, its socket path decoded", async () => {
  const fake = await fakeRex([ompBlock(B1, 4242)]);
  const dir = mkdtempSync(join(tmpdir(), "omp-mobile-rex-cli-"));
  const bin = join(dir, "rex");
  writeFileSync(bin, `#!/bin/sh\n[ "$1 $2 $3" = "whoami --json --autostart=false" ] || exit 2\nprintf '%s' '${JSON.stringify({ endpoint: `unix://${fake.socket.split("/").map(encodeURIComponent).join("/")}` })}'\n`);
  chmodSync(bin, 0o755);
  const { Rex } = await import("../src/rex.mjs");
  const rex = new Rex({ bin });
  try {
    await rex.start();
    assert.equal(rex.online, true);
    assert.equal(rex.ompTerminal(4242)?.address, B1);
  } finally {
    rex.close();
    await fake.stop();
  }
});

test("a session held by an omp in a Rex block is listed as Rex's and opens through it, without a takeover", async () => {
  const fake = await fakeRex([ompBlock(B1, 4242, "blocked", { records: [{ state: "blocked", kind: "permission", app: "omp", updated_at: "2026-12-09T08:00:00Z", owner: { pid: 4242, name: "omp" } }] })]);
  const { daemon } = daemonHeldBy(fake, 4242);
  try {
    await daemon.rex.start();
    const listed = (await daemon.listSessions()).find((session) => session.id === "s1");
    assert.equal(listed.via, "rex");
    assert.equal(listed.terminal, "work", "named by its Rex session");
    assert.equal(listed.herdrTerminal, undefined);
    assert.equal(listed.openElsewhere, undefined, "not offered as a takeover");
    assert.equal(listed.waiting, 1);
    const entry = await daemon.ensureLive("s1");
    assert.equal(entry.rpc.via, "rex");
    assert.equal(entry.summary().via, "rex");
    assert.equal(entry.state.terminal, "work");
    assert.deepEqual(entry.messages.map((item) => item.content[0].text), ["hello"]);
    assert.equal(entry.state.model.id, "fast-1");
    assert.equal(entry.state.capabilities.images, true);
    assert.equal(entry.state.capabilities.models, true);
    fake.relabel("session:one", "renamed");
    await until(() => entry.summary().terminal === "renamed", "the new label");
    const hello = await (await fetch(`http://127.0.0.1:${(await listening(daemon)).port}/hello`)).json();
    assert.ok(hello.features.includes("rex"));
  } finally {
    await daemon.close();
    await fake.stop();
  }
});

/** The daemon listening on a free port. */
async function listening(daemon) {
  await new Promise((resolveListen) => daemon.server.listen(0, "127.0.0.1", resolveListen));
  return daemon.server.address();
}

test("held elsewhere, Rex turned off, or Rex down with --rex on: the takeover answer, or a 503", async () => {
  const fake = await fakeRex([ompBlock(B1, 4242)]);
  const other = daemonHeldBy(fake, 555);
  const off = daemonHeldBy(fake, 4242, "off");
  const on = daemonHeldBy(undefined, 4242, "on");
  on.daemon.rex.socket = join(on.dir, "no-such-socket");
  try {
    await other.daemon.rex.start();
    await assert.rejects(other.daemon.ensureLive("s1"), (error) => error.status === 409);
    assert.equal(off.daemon.rex, undefined);
    await assert.rejects(off.daemon.ensureLive("s1"), (error) => error.status === 409);
    await on.daemon.rex.start();
    await assert.rejects(on.daemon.ensureLive("s1"), (error) => error.status === 503 && /Rex is not reachable/.test(error.message));
  } finally {
    await other.daemon.close();
    await off.daemon.close();
    await on.daemon.close();
    await fake.stop();
  }
});

test("a prompt is pasted and Enter pressed; a stop is Escape; never into a block that stopped being omp", async () => {
  const fake = await fakeRex([ompBlock(B1, 4242)]);
  const { daemon } = daemonHeldBy(fake, 4242);
  try {
    await daemon.rex.start();
    const entry = await daemon.ensureLive("s1");
    await entry.rpc.prompt("run the tests\nand report");
    await entry.rpc.abort();
    assert.deepEqual(fake.inputs(), [
      [B1, "paste", { text: "run the tests\nand report" }],
      [B1, "key", { key: "enter" }],
      [B1, "key", { key: "escape" }],
    ]);
    fake.set(B1, (block) => {
      block.foreground = { pid: 4300, name: "zsh", cwd: "/tmp" };
    });
    await until(() => entry.closed, "the session to close once omp left the block");
    await assert.rejects(entry.rpc.prompt("rm -rf"), /not running omp/);
    assert.equal(fake.inputs().length, 3, "nothing typed into the shell");
  } finally {
    await daemon.close();
    await fake.stop();
  }
});

/** The smallest file that passes as a whole PNG (its signature, then an IEND chunk), as base64. */
const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.from([0, 0, 0, 0]), Buffer.from("IEND"), Buffer.from([0xae, 0x42, 0x60, 0x82])]).toString("base64");

test("a photo is written where the block's omp reads it, its path pasted, then the text sent", async () => {
  const fake = await fakeRex([ompBlock(B1, 4242, "done")]);
  const { daemon, dir } = daemonHeldBy(fake, 4242);
  // A photo folder an earlier run left open to others is closed to the owner first.
  mkdirSync(join(dir, "photos"), { mode: 0o755 });
  try {
    await daemon.rex.start();
    const entry = await daemon.ensureLive("s1");
    await entry.rpc.prompt("what is this?", [{ type: "image", data: PNG, mimeType: "image/png" }]);
    const [paste, ...rest] = fake.inputs();
    const path = paste[2].text;
    assert.match(path, new RegExp(`^${join(dir, "photos")}/omp-mobile-\\d+-1\\.png$`));
    assert.equal(readFileSync(path).toString("base64"), PNG);
    assert.equal(statSync(path).mode & 0o777, 0o600, "only the owner reads the photo");
    assert.equal(statSync(join(dir, "photos")).mode & 0o777, 0o700);
    assert.deepEqual(rest, [
      [B1, "paste", { text: "what is this?" }],
      [B1, "key", { key: "enter" }],
    ]);

    // A path omp takes as text: cleared with Ctrl+U, nothing sent.
    fake.world.pasteAs = "text";
    const before = fake.inputs().length;
    await assert.rejects(entry.rpc.prompt("and this?", [{ type: "image", data: PNG, mimeType: "image/png" }]), /could not attach the photo: Pasted path is not a supported image/);
    assert.deepEqual(fake.inputs().slice(before).map(([, type, payload]) => (type === "key" ? payload : type)), ["paste", { key: "key_u", mods: "ctrl" }]);
  } finally {
    await daemon.close();
    await fake.stop();
  }
});

/** omp's screen with a dialog: output above, the dialog box, then the footer. */
const dialogScreen = (choice = "> Approve") => ["╭─ Allow tool: bash ──", "│ Command: date", `│ ${choice}`, "│   Deny", "╰──────────", "⠙ 3s  Opus · tmp ── 4% ──", "╰─"].join("\n");

test("dialog keys are Rex key events, and go in only while the same dialog is up", async () => {
  const fake = await fakeRex([ompBlock(B1, 4242, "working", { screen: dialogScreen() })]);
  const { daemon } = daemonHeldBy(fake, 4242);
  try {
    await daemon.rex.start();
    const entry = await daemon.ensureLive("s1");
    const asked = new Promise((resolveAsk) => entry.rpc.once("approval", resolveAsk));
    fake.report(B1, "blocked", { kind: "permission", msg: "Allow tool: bash Command: date" });
    const request = await asked;
    assert.equal(request.method, "keys");
    assert.equal(request.title, "Allow tool: bash Command: date");
    assert.match(request.screen, /Allow tool: bash/);

    // omp reported again (another dialog in the same place): the phone's copy is stale, no keys go in.
    const reported = entry.rpc.terminal.status_ms;
    await new Promise((resolveWait) => setTimeout(resolveWait, 5));
    fake.report(B1, "blocked", { kind: "permission" });
    await until(() => entry.rpc.terminal.status_ms !== reported, "the new report");
    await assert.rejects(entry.rpc.respondExtension(request.id, { keys: ["enter"] }), /changed|unknown|answered/);
    assert.equal(fake.inputs().length, 0);

    const current = await until(() => entry.openRequests().find((open) => open.method === "keys" && open.id !== request.id), "the dialog offered again");
    await entry.rpc.respondExtension(current.id, { keys: ["down", "shift+tab", "y", "2", "esc", "space", "enter"] });
    assert.deepEqual(fake.inputs().map(([, , payload]) => payload), [
      { key: "arrow_down" },
      { key: "tab", mods: "shift" },
      { key: "key_y", text: "y" },
      { key: "digit_2", text: "2" },
      { key: "escape" },
      { key: "space", text: " " },
      { key: "enter" },
    ]);
    await assert.rejects(entry.rpc.respondExtension(current.id, { keys: ["enter"] }), /unknown|answered/);
  } finally {
    await daemon.close();
    await fake.stop();
  }
});

test("an approval the plugin lists in a Rex block's omp is answered natively, not with keys", async () => {
  const fake = await fakeRex([ompBlock(B1, 4242, "working", { screen: dialogScreen() })]);
  const { daemon, sessionFile } = daemonHeldBy(fake, 4242);
  try {
    await daemon.rex.start();
    const entry = await daemon.ensureLive("s1");
    const prompt = { full: "Allow tool: bash\nCommand: date", compact: "Allow tool: bash", session: "Approve bash for this session" };
    writeJson(approvalsPath(sessionFile), { pid: 4242, sessionId: "s1", at: Date.now(), approvals: [{ approvalId: "a-1", toolName: "bash", toolCallId: "c1", prompt, answerable: true }] });
    fake.report(B1, "blocked", { kind: "permission" });
    await until(() => entry.openRequests().length === 1 && entry.openRequests()[0].method === "select", "the listed approval");
    await entry.rpc.respondExtension("a-1", { value: "Approve" });
    assert.equal(JSON.parse(readFileSync(answerPath(sessionFile, "a-1"), "utf8")).choice, "Approve");
    assert.equal(fake.inputs().length, 0, "nothing is typed into the block");
  } finally {
    await daemon.close();
    await fake.stop();
  }
});

test("a model switch is omp's /model pasted and entered, done once the session file says so; never while it works", async () => {
  const fake = await fakeRex([ompBlock(B1, 4242, "done")]);
  const { daemon, sessionFile } = daemonHeldBy(fake, 4242);
  try {
    await daemon.rex.start();
    const entry = await daemon.ensureLive("s1");
    const switching = entry.rpc.setModel("acme", "eyes/smart-2");
    await until(() => fake.inputs().length === 2, "the /model typed");
    assert.deepEqual(fake.inputs(), [
      [B1, "paste", { text: "/model acme/eyes/smart-2" }],
      [B1, "key", { key: "enter" }],
    ]);
    appendFileSync(sessionFile, `${JSON.stringify({ type: "model_change", id: "mc2", parentId: "mc", model: "acme/eyes/smart-2" })}\n`);
    const state = await switching;
    assert.deepEqual([state.model.provider, state.model.id], ["acme", "eyes/smart-2"]);
    fake.report(B1, "working");
    await until(() => entry.rpc.terminal.status.state === "working", "omp working");
    await assert.rejects(entry.rpc.setThinkingLevel("high"), /busy/);
    assert.equal(fake.inputs().length, 2);
  } finally {
    await daemon.close();
    await fake.stop();
  }
});

test("messages omp appends reach the phone, and its run state follows Rex's status", async () => {
  const fake = await fakeRex([ompBlock(B1, 4242)]);
  const { daemon, sessionFile } = daemonHeldBy(fake, 4242);
  try {
    await daemon.rex.start();
    const entry = await daemon.ensureLive("s1");
    const events = [];
    entry.rpc.on("event", (event) => events.push(event.type));
    fake.report(B1, "working");
    await until(() => events.includes("agent_start"), "agent_start");
    appendFileSync(sessionFile, `${JSON.stringify(message("assistant", "done here", 2_000))}\n`);
    await until(() => entry.messages.length === 2, "the message");
    fake.report(B1, "done");
    await until(() => events.includes("agent_end"), "agent_end");
    const listed = (await daemon.listSessions()).find((session) => session.id === "s1");
    assert.equal(listed.status, "idle");
  } finally {
    await daemon.close();
    await fake.stop();
  }
});

test("the screen is the last rows of what the block holds, read on in parts", async () => {
  const lines = Array.from({ length: 400 }, (_, index) => `line ${index} ${"─".repeat(30)}`);
  const fake = await fakeRex([ompBlock(B1, 4242, "idle", { screen: [...lines, "╰─ draft"].join("\n"), rows: 3, columns: 20 })]);
  const { daemon } = daemonHeldBy(fake, 4242);
  try {
    await daemon.rex.start();
    assert.equal(await daemon.rex.screen(B1), [lines[398], lines[399], "╰─ draft"].join("\n"));
    assert.ok(fake.calls("block.method").some((call) => call.payload.method === "blob_read"), "the tail is read past the first part");
  } finally {
    await daemon.close();
    await fake.stop();
  }
});

test("Rex going away ends its sessions; once it is back they are listed as it says, and phones reconnect", async () => {
  const fake = await fakeRex([ompBlock(B1, 4242)]);
  const { daemon } = daemonHeldBy(fake, 4242);
  try {
    await daemon.rex.start();
    const entry = await daemon.ensureLive("s1");
    const closes = [];
    entry.clients.add({ readyState: 1, send: () => undefined, close: (code) => closes.push(code) });
    fake.drop();
    await until(() => !daemon.sessions.has("s1"), "the dead entry to be forgotten");
    assert.equal(daemon.rex.online, false);
    assert.equal(closes.length, 0, "no reconnect while Rex is away");
    fake.world.blocks[0].records[0].state = "working";
    await daemon.rex.start();
    assert.deepEqual(closes, [1012], "Rex is back: the phone reconnects and opens the session again");
    const listed = (await daemon.listSessions()).find((session) => session.id === "s1");
    assert.equal(listed.status, "streaming");
    const again = await daemon.ensureLive("s1");
    assert.notEqual(again, entry);
    assert.equal(again.state.isStreaming, true);
  } finally {
    await daemon.close();
    await fake.stop();
  }
});
