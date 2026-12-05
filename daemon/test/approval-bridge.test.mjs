/**
 * Answering an interactive omp's tool approvals from the phone: the omp-mobile plugin lists them beside the
 * session file and hands the phone's choice to OMP; the choices are OMP's own labels.
 */
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import {
  answerForChoice,
  answerPath,
  approvalChoices,
  approvalsPath,
  readApprovals,
  writeJson,
} from "../src/approval-bridge.mjs";
import ompMobile from "../src/omp-extension.mjs";

const dir = mkdtempSync(join(tmpdir(), "omp-mobile-bridge-"));
after(() => rmSync(dir, { recursive: true, force: true }));

const grants = [
  { scope: "folder", label: "Approve Directory: ~/src", alwaysLabel: "Always Approve Directory: ~/src" },
  { scope: "target", label: "Approve File: a.txt", alwaysLabel: "Always Approve File: a.txt" },
];

test("a prompt's choices are OMP's own labels, and each maps back to the answer it stands for", () => {
  const plain = { full: "Allow tool: bash" };
  assert.deepEqual(approvalChoices(plain), ["Approve", "Deny"]);
  assert.equal(answerForChoice(plain, "Approve"), "once");
  assert.equal(answerForChoice(plain, "Deny"), "deny");
  assert.equal(answerForChoice(plain, "Approve bash for this session"), undefined, "no session answer offered");

  const session = { full: "Allow tool: bash", session: "Approve bash for this session" };
  assert.deepEqual(approvalChoices(session), ["Approve", "Approve bash for this session", "Deny"]);
  assert.equal(answerForChoice(session, "Approve bash for this session"), "session");

  const cached = { full: "Allow tool: write", grants };
  assert.deepEqual(approvalChoices(cached), [
    "Approve Directory: ~/src",
    "Approve File: a.txt",
    "Always Approve Directory: ~/src",
    "Always Approve File: a.txt",
    "Approve Once",
    "Deny",
  ]);
  assert.equal(answerForChoice(cached, "Approve Once"), "once");
  assert.equal(answerForChoice(cached, "Approve"), undefined, "beside grants, approving this call only reads Approve Once");
  assert.deepEqual(answerForChoice(cached, "Approve Directory: ~/src"), { grant: "folder", always: false });
  assert.deepEqual(answerForChoice(cached, "Always Approve File: a.txt"), { grant: "target", always: true });
});

test("the list counts only for the omp process and session it names; an approval id names no other file", () => {
  const sessionFile = join(dir, "listed.jsonl");
  const approval = { approvalId: "a-1", toolName: "bash", toolCallId: "c1", prompt: { full: "Allow tool: bash" }, answerable: true };
  writeJson(approvalsPath(sessionFile), {
    pid: 41,
    sessionId: "s1",
    at: 0,
    approvals: [approval, { approvalId: "a-2" }, { ...approval, approvalId: "bad id!" }, { ...approval, approvalId: "../escape" }, { ...approval, approvalId: 7 }],
  });
  assert.deepEqual(readApprovals(sessionFile, 41, "s1"), [approval], "an entry without a prompt, or whose id names no answer file, is dropped");
  assert.deepEqual(readApprovals(sessionFile, 42, "s1"), [], "another process");
  assert.deepEqual(readApprovals(sessionFile, 41, "s2"), [], "another session");
  writeFileSync(approvalsPath(sessionFile), "{half");
  assert.deepEqual(readApprovals(sessionFile, 41, "s1"), []);
  assert.throws(() => answerPath(sessionFile, "../escape"), /not an approval id/);
});

/** The plugin loaded into a fake OMP; `emit` runs its handlers, `tick` its timers. */
function loadPlugin() {
  const handlers = new Map();
  // Enough of OMP's zod builder for the tool the plugin registers; the tool itself is tested in send-to-phone.test.mjs.
  const schema = { describe: () => schema, optional: () => schema };
  ompMobile({
    zod: { object: () => schema, string: () => schema },
    registerTool: () => undefined,
    on: (type, handler) => handlers.set(type, [...(handlers.get(type) ?? []), handler]),
    registerCommand: () => undefined,
  });
  const timers = [];
  const answers = [];
  const ctx = (sessionFile, overrides = {}) => ({
    mode: "tui",
    sessionManager: { getSessionFile: () => sessionFile, getSessionId: () => "s1" },
    setInterval: (callback) => timers.push(callback),
    clearTimer: () => undefined,
    isIdle: () => true,
    ui: { notify: () => undefined, setWidget: () => undefined },
    resolveToolApproval: (approvalId, answer) => {
      answers.push([approvalId, answer]);
      return true;
    },
    ...overrides,
  });
  return {
    ctx,
    answers,
    emit: async (type, event, context) => {
      for (const handler of handlers.get(type) ?? []) await handler(event, context);
    },
    tick: async () => {
      for (const timer of timers) await timer();
    },
  };
}

const requested = (approvalId, extra = {}) => ({
  type: "tool_approval_requested",
  sessionId: "s1",
  approvalId,
  toolCallId: `call-${approvalId}`,
  toolName: "write",
  approvalMode: "always-ask-cached",
  prompt: { full: "Allow tool: write\nPath: a.txt", compact: "Allow tool: write", grants },
  safetyChecks: false,
  answerable: true,
  signal: new AbortController().signal,
  ...extra,
});

test("the plugin lists an interactive omp's approvals and hands the phone's choice to OMP", async () => {
  const sessionFile = join(dir, "plugin.jsonl");
  const plugin = loadPlugin();
  const ctx = plugin.ctx(sessionFile);
  await plugin.emit("session_start", { type: "session_start" }, ctx);
  await plugin.emit("tool_approval_requested", requested("a-1"), ctx);
  const [listed] = readApprovals(sessionFile, process.pid, "s1");
  assert.equal(listed.approvalId, "a-1");
  assert.equal(listed.answerable, true);
  assert.deepEqual(listed.prompt.grants, grants);
  assert.equal("signal" in listed, false, "the live signal stays in omp");

  // Another process's answer, or one for another session, is not this omp's.
  writeJson(answerPath(sessionFile, "a-1"), { pid: process.pid + 1, sessionId: "s1", approvalId: "a-1", choice: "Approve Once" });
  await plugin.tick();
  writeJson(answerPath(sessionFile, "a-1"), { pid: process.pid, sessionId: "s2", approvalId: "a-1", choice: "Approve Once" });
  await plugin.tick();
  assert.deepEqual(plugin.answers, []);

  writeJson(answerPath(sessionFile, "a-1"), {
    pid: process.pid,
    sessionId: "s1",
    approvalId: "a-1",
    choice: "Always Approve Directory: ~/src",
  });
  await plugin.tick();
  assert.deepEqual(plugin.answers, [["a-1", { grant: "folder", always: true }]]);
  assert.equal(existsSync(answerPath(sessionFile, "a-1")), false, "an answer is taken once");
  await plugin.tick();
  assert.equal(plugin.answers.length, 1);

  await plugin.emit("tool_approval_resolved", { type: "tool_approval_resolved", approvalId: "a-1", approved: true, by: "extension" }, ctx);
  assert.equal(existsSync(approvalsPath(sessionFile)), false, "nothing waits any more");
});

test("an approval only the terminal may answer is listed but never answered from the phone", async () => {
  const sessionFile = join(dir, "host-only.jsonl");
  const plugin = loadPlugin();
  const ctx = plugin.ctx(sessionFile);
  await plugin.emit("session_start", { type: "session_start" }, ctx);
  await plugin.emit("tool_approval_requested", requested("a-2", { answerable: false, safetyChecks: true }), ctx);
  assert.equal(readApprovals(sessionFile, process.pid, "s1")[0].answerable, false);
  writeJson(answerPath(sessionFile, "a-2"), { pid: process.pid, sessionId: "s1", approvalId: "a-2", choice: "Approve Once" });
  await plugin.tick();
  assert.deepEqual(plugin.answers, []);
});

test("a session the daemon runs, and an omp without the answer API, list nothing", async () => {
  for (const [name, overrides] of [
    ["rpc", { mode: "rpc" }],
    ["old-omp", { resolveToolApproval: undefined }],
  ]) {
    const sessionFile = join(dir, `${name}.jsonl`);
    const plugin = loadPlugin();
    const ctx = plugin.ctx(sessionFile, overrides);
    await plugin.emit("session_start", { type: "session_start" }, ctx);
    await plugin.emit("tool_approval_requested", requested("a-3"), ctx);
    assert.equal(existsSync(approvalsPath(sessionFile)), false, name);
  }
});

test("a new session drops the list of the last one", async () => {
  const first = join(dir, "first.jsonl");
  const second = join(dir, "second.jsonl");
  const plugin = loadPlugin();
  let file = first;
  const ctx = plugin.ctx(first, { sessionManager: { getSessionFile: () => file, getSessionId: () => "s1" } });
  await plugin.emit("session_start", { type: "session_start" }, ctx);
  await plugin.emit("tool_approval_requested", requested("a-4"), ctx);
  assert.equal(existsSync(approvalsPath(first)), true);
  file = second;
  await plugin.emit("session_start", { type: "session_start" }, ctx);
  assert.equal(existsSync(approvalsPath(first)), false);
  assert.equal(existsSync(approvalsPath(second)), false);
});

test("an approval whose id names no answer file is not listed", async () => {
  const sessionFile = join(dir, "bad-id.jsonl");
  const plugin = loadPlugin();
  const ctx = plugin.ctx(sessionFile);
  await plugin.emit("session_start", { type: "session_start" }, ctx);
  await plugin.emit("tool_approval_requested", requested("bad id!"), ctx);
  assert.equal(existsSync(approvalsPath(sessionFile)), false);
  await plugin.tick();
  assert.deepEqual(plugin.answers, []);
});

test("an answer for another approval, or with a label OMP does not offer, never reaches OMP", async () => {
  const sessionFile = join(dir, "foreign-answer.jsonl");
  const plugin = loadPlugin();
  const ctx = plugin.ctx(sessionFile);
  await plugin.emit("session_start", { type: "session_start" }, ctx);
  await plugin.emit("tool_approval_requested", requested("a-5"), ctx);
  // The file of a-5 holding an answer written for a-6.
  writeJson(answerPath(sessionFile, "a-5"), { pid: process.pid, sessionId: "s1", approvalId: "a-6", choice: "Approve Once" });
  await plugin.tick();
  assert.deepEqual(plugin.answers, [], "an answer is for the approval it names");

  writeJson(answerPath(sessionFile, "a-5"), { pid: process.pid, sessionId: "s1", approvalId: "a-5", choice: "Approve everything" });
  await plugin.tick();
  assert.deepEqual(plugin.answers, [], "a label OMP does not offer is no answer");
  assert.equal(existsSync(answerPath(sessionFile, "a-5")), false, "and it is not read again");
});

test("an approval answered in the terminal takes the phone's unread answer with it", async () => {
  const sessionFile = join(dir, "resolved.jsonl");
  const plugin = loadPlugin();
  const ctx = plugin.ctx(sessionFile);
  await plugin.emit("session_start", { type: "session_start" }, ctx);
  await plugin.emit("tool_approval_requested", requested("a-7"), ctx);
  // Written by the phone, not yet taken: the owner answered in the terminal first.
  writeJson(answerPath(sessionFile, "a-7"), { pid: process.pid, sessionId: "s1", approvalId: "a-7", choice: "Approve Once" });
  await plugin.emit("tool_approval_resolved", { type: "tool_approval_resolved", approvalId: "a-7", approved: false, by: "user" }, ctx);
  assert.equal(existsSync(answerPath(sessionFile, "a-7")), false);
  await plugin.tick();
  assert.deepEqual(plugin.answers, []);
});
