import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { mkdirSync, mkdtempSync, realpathSync, renameSync, rmSync, symlinkSync, truncateSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import ompMobile from "../src/omp-extension.mjs";
import { Daemon, FEATURES, SessionEntry, phoneMessage } from "../src/server.mjs";
import { MAX_DIRECT_FILE_BYTES, SEND_TOOL, sessionFileCandidates } from "../src/session-files.mjs";

const TOKEN = "s".repeat(32);

/** Enough of omptype's zod builder for a tool's parameters: each call records what it was given. */
const zod = {
  object: (shape) => ({ kind: "object", shape }),
  string: () => {
    const schema = { kind: "string", describe: (text) => ({ ...schema, description: text }), optional: () => ({ ...schema, optional: true }) };
    return schema;
  },
};

/** The extension loaded into a fake omp: the tools it registered, by name. */
function loadExtension() {
  const tools = new Map();
  ompMobile({ zod, on() {}, registerCommand() {}, registerTool: (tool) => tools.set(tool.name, tool) });
  return tools;
}

let clock = 1;
const sendCall = (id, path) => ({ role: "assistant", timestamp: (clock += 1), stopReason: "toolUse", content: [{ type: "toolCall", id, name: SEND_TOOL, arguments: { path } }] });
const sendResult = (id, sentFile, isError = false) => ({
  role: "toolResult",
  timestamp: (clock += 1),
  toolCallId: id,
  toolName: SEND_TOOL,
  isError,
  content: [{ type: "text", text: isError ? "refused" : "sent" }],
  ...(sentFile === undefined ? {} : { details: { sentFile } }),
});
/** What a send that succeeded leaves in the session: the call and the result the tool returned for `file`. */
async function sent(tools, id, raw, cwd) {
  const result = await tools.get(SEND_TOOL).execute(id, { path: raw }, undefined, undefined, { cwd });
  return [sendCall(id, raw), sendResult(id, result.details.sentFile)];
}
const write = (id, path) => [
  { role: "assistant", timestamp: (clock += 1), stopReason: "toolUse", content: [{ type: "toolCall", id, name: "write", arguments: { path } }] },
  { role: "toolResult", timestamp: (clock += 1), toolCallId: id, toolName: "write", isError: false, content: [] },
];

async function liveSession(daemon, id, cwd, messages) {
  const rpc = Object.assign(new EventEmitter(), {
    extensionRequests: new Map(),
    getState: async () => ({ sessionId: id, isStreaming: false, sessionFile: join(cwd, `${id}.jsonl`) }),
    getMessages: async () => ({ messages }),
    close() {},
  });
  const entry = new SessionEntry(cwd, rpc);
  await entry.hydrate();
  daemon.sessions.set(entry.id, entry);
  return entry;
}

async function fixture() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "omp-mobile-send-")));
  const cwd = join(root, "project");
  const outside = join(root, "outside");
  mkdirSync(join(cwd, ".ssh"), { recursive: true });
  mkdirSync(outside, { recursive: true });
  const daemon = new Daemon({ host: "127.0.0.1", port: 0, cwd, ompHome: root, registryFile: join(root, "sessions.json") }, TOKEN);
  await daemon.listen();
  const base = `http://127.0.0.1:${daemon.server.address().port}`;
  const get = (path) => fetch(`${base}${path}`, { headers: { authorization: `Bearer ${TOKEN}` } });
  return {
    root,
    cwd,
    outside,
    daemon,
    get,
    file: (session, path) => get(`/sessions/${session}/file?path=${encodeURIComponent(path)}`),
    async close() {
      await daemon.close();
      rmSync(root, { recursive: true, force: true });
    },
  };
}

async function refusal(response, status, code) {
  const body = await response.json();
  assert.equal(response.status, status, JSON.stringify(body));
  assert.equal(body.code, code, JSON.stringify(body));
}

test("the extension registers send_to_phone as a top-level read tool that says when to use it", () => {
  const tool = loadExtension().get(SEND_TOOL);
  assert.ok(tool, "registered");
  assert.equal(tool.approval, "read", "sending a file asks no approval of a write or a command");
  assert.equal(tool.loadMode, "essential", "a top-level call, not a bash command the daemon would not recognise");
  assert.match(tool.description, /asks?/i, "only when the user asks for a file");
  assert.match(tool.description, /not .*every file|do not send/i, "not after every write");
  assert.deepEqual(Object.keys(tool.parameters.shape), ["path", "caption"]);
  assert.equal(tool.parameters.shape.caption.optional, true);
});

test("send_to_phone records the file it sends: its real path, name and size, and the caption", async () => {
  const f = await fixture();
  try {
    const tools = loadExtension();
    mkdirSync(join(f.cwd, "out"));
    writeFileSync(join(f.cwd, "out", "shot.png"), "png!");
    symlinkSync(join(f.cwd, "out", "shot.png"), join(f.outside, "latest.png"));
    const tool = tools.get(SEND_TOOL);
    const result = await tool.execute("c1", { path: "out/shot.png", caption: " the login page " }, undefined, undefined, { cwd: f.cwd });
    assert.deepEqual(result.details, { sentFile: { path: join(f.cwd, "out", "shot.png"), name: "shot.png", size: 4, caption: "the login page" } });
    assert.match(result.content[0].text, /shot\.png/);
    // A link is sent as the file it points to: that is what the phone downloads.
    const linked = await tool.execute("c2", { path: join(f.outside, "latest.png") }, undefined, undefined, { cwd: f.cwd });
    assert.equal(linked.details.sentFile.path, join(f.cwd, "out", "shot.png"));
    assert.equal("caption" in linked.details.sentFile, false);
  } finally {
    await f.close();
  }
});

test("send_to_phone refuses secrets, links to secrets, directories, missing and oversized files", async () => {
  const f = await fixture();
  try {
    const tool = loadExtension().get(SEND_TOOL);
    const send = (path) => tool.execute("c", { path }, undefined, undefined, { cwd: f.cwd });
    writeFileSync(join(f.cwd, ".env"), "SECRET=1");
    writeFileSync(join(f.cwd, ".ssh", "config"), "Host x");
    writeFileSync(join(f.outside, "server.key"), "key");
    symlinkSync(join(f.outside, "server.key"), join(f.cwd, "notes.txt"));
    const huge = join(f.cwd, "huge.bin");
    writeFileSync(huge, "");
    truncateSync(huge, MAX_DIRECT_FILE_BYTES + 1);
    await assert.rejects(send(".env"), /secret/i);
    await assert.rejects(send(".env.production"), /secret/i, "refused by name, before the disk says whether it exists");
    await assert.rejects(send(".ssh/config"), /secret/i);
    await assert.rejects(send("notes.txt"), /secret/i, "the name it resolves to counts");
    await assert.rejects(send("."), /not a regular file/i);
    await assert.rejects(send("missing.pdf"), /no such file/i);
    await assert.rejects(send("huge.bin"), /too large/i);
    await assert.rejects(send(""), /path/i);
  } finally {
    await f.close();
  }
});

test("the daemon serves a sent file wherever it lies, and lists it as sent only to a phone that asks", async () => {
  const f = await fixture();
  try {
    assert.ok(FEATURES.includes("sent-files"));
    const tools = loadExtension();
    writeFileSync(join(f.outside, "report.pdf"), "%PDF-1.7");
    writeFileSync(join(f.cwd, "edited.ts"), "x");
    writeFileSync(join(f.cwd, "refused.txt"), "the send failed");
    await liveSession(f.daemon, "s1", f.cwd, [
      ...write("w1", join(f.cwd, "edited.ts")),
      ...(await sent(tools, "c1", join(f.outside, "report.pdf"), f.cwd)),
      sendCall("c2", "refused.txt"),
      sendResult("c2", { path: join(f.cwd, "refused.txt"), name: "refused.txt", size: 15 }, true),
    ]);

    const pdf = await f.file("s1", join(f.outside, "report.pdf"));
    assert.equal(pdf.status, 200, "a sent file need not lie in the session's directory");
    assert.equal(await pdf.text(), "%PDF-1.7");
    await refusal(await f.file("s1", join(f.cwd, "refused.txt")), 403, "not_session_file");

    const only = await (await f.get("/sessions/s1/files?source=sent")).json();
    assert.deepEqual(
      only.files.map((file) => [file.name, file.source, file.exists, file.size]),
      [["report.pdf", "sent", true, 8]],
      "only what the agent sent; not what it edited, not a failed send",
    );
    const legacy = await (await f.get("/sessions/s1/files")).json();
    assert.deepEqual(
      legacy.files.map((file) => [file.name, file.source]),
      [
        ["report.pdf", "written"],
        ["edited.ts", "written"],
      ],
      "an older phone knows only written and mentioned files: a sent one reads as written there",
    );
  } finally {
    await f.close();
  }
});

test("a sent file is refused once a link moved it, and listed gone once removed", async () => {
  const f = await fixture();
  try {
    const tools = loadExtension();
    mkdirSync(join(f.outside, "shots"));
    writeFileSync(join(f.outside, "shots", "a.png"), "a");
    writeFileSync(join(f.outside, "b.png"), "b");
    await liveSession(f.daemon, "s1", f.cwd, [
      ...(await sent(tools, "c1", join(f.outside, "shots", "a.png"), f.cwd)),
      ...(await sent(tools, "c2", join(f.outside, "b.png"), f.cwd)),
    ]);
    // The directory it was sent from is now a link to somewhere else.
    mkdirSync(join(f.root, "elsewhere"));
    writeFileSync(join(f.root, "elsewhere", "a.png"), "not the sent file");
    renameSync(join(f.outside, "shots"), join(f.outside, "shots-old"));
    symlinkSync(join(f.root, "elsewhere"), join(f.outside, "shots"));
    await refusal(await f.file("s1", join(f.outside, "shots", "a.png")), 404, "gone");
    rmSync(join(f.outside, "b.png"));
    await refusal(await f.file("s1", join(f.outside, "b.png")), 404, "gone");
    const list = await (await f.get("/sessions/s1/files?source=sent")).json();
    assert.deepEqual(
      list.files.map((file) => [file.name, file.exists]),
      [
        ["b.png", false],
        ["a.png", false],
      ],
    );
  } finally {
    await f.close();
  }
});

test("a sent file outranks a write of the same path, and a stored session keeps what was sent", async () => {
  const f = await fixture();
  try {
    const tools = loadExtension();
    writeFileSync(join(f.cwd, "chart.png"), "png");
    const messages = [...write("w1", join(f.cwd, "chart.png")), ...(await sent(tools, "c1", "chart.png", f.cwd)), ...write("w2", join(f.cwd, "chart.png"))];
    assert.equal(sessionFileCandidates(messages, f.cwd).get(join(f.cwd, "chart.png")), "sent");
    // A snapshot slims tool details to what the phone reads: the sent file is one of them.
    const slim = phoneMessage(messages[3], undefined);
    assert.deepEqual(slim.details, { sentFile: { path: join(f.cwd, "chart.png"), name: "chart.png", size: 3 } });

    const sessionFile = join(f.root, "old.jsonl");
    const lines = [
      { type: "session", version: 3, id: "old", timestamp: "2026-12-05T00:00:00.000Z", cwd: f.cwd },
      ...messages.map((message, index) => ({ type: "message", id: `m${index}`, parentId: null, message })),
    ];
    writeFileSync(sessionFile, `${lines.map((line) => JSON.stringify(line)).join("\n")}\n`);
    f.daemon.registry.set("old", { id: "old", title: "Old", cwd: f.cwd, sessionFile, createdAt: 1, updatedAt: 1 });
    assert.deepEqual((await (await f.get("/sessions/old/files?source=sent")).json()).files.map((file) => file.name), ["chart.png"]);
    assert.equal(await (await f.file("old", join(f.cwd, "chart.png"))).text(), "png");
  } finally {
    await f.close();
  }
});

test("a send result names a file only by a clean absolute path; anything else names none", () => {
  const cwd = "/w";
  const forged = (id, path) => [sendCall(id, "x"), sendResult(id, { path, name: "x", size: 1 })];
  const candidates = sessionFileCandidates(
    [...forged("a", "notes/x.png"), ...forged("b", "/w/../etc/x.png"), ...forged("c", "/w/x\0.png"), ...forged("d", 7), ...forged("e", "/w/ok.png"), sendCall("f", "y"), sendResult("f", undefined)],
    cwd,
  );
  assert.deepEqual([...candidates], [["/w/ok.png", "sent"]]);
});
