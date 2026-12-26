import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { setImmediate } from "node:timers/promises";
import { AttentionTracker } from "../src/attention.mjs";
import { AutomationScheduler } from "../src/automations.mjs";
import { Daemon } from "../src/server.mjs";

const HOUR = 3_600_000;

function harness(t) {
  const cwd = mkdtempSync(join(tmpdir(), "omp-automation-"));
  const file = join(cwd, "jobs.json");
  const attention = new AttentionTracker();
  const prompts = [];
  const errors = [];
  let now = Date.now();
  const setup = () => {
    const scheduler = new AutomationScheduler({
      file, attention, now: () => now, log: (error) => errors.push(error),
      createSession: async () => {
        const id = randomUUID();
        const rpc = new EventEmitter();
        rpc.prompt = async (prompt) => prompts.push({ id, prompt, rpc });
        return { id, rpc };
      },
    });
    scheduler.start();
    return scheduler;
  };
  const scheduler = setup();
  t.after(() => {
    scheduler.stop();
    rmSync(cwd, { recursive: true, force: true });
  });
  const draft = { id: randomUUID(), cwd, prompt: "summarize", at: now + 60_000, repeat: "once", confirmed: true };
  return { file, scheduler, setup, draft, attention, prompts, errors, advance: (ms) => { now += ms; } };
}

test("confirmed schedules persist privately, retry once and claim the occurrence before launch", async (t) => {
  const { file, scheduler, draft, advance, prompts, attention, setup } = harness(t);
  assert.deepEqual(scheduler.list(), []);
  assert.equal(existsSync(file), false);
  for (const change of [{ confirmed: false }, { prompt: " " }, { id: "abc" }, { cwd: "relative" }, { at: 0 }, { repeat: "secondly" }]) {
    assert.throws(() => scheduler.create({ ...draft, ...change }), { status: 400 });
  }
  scheduler.create(draft);
  scheduler.create(draft);
  assert.throws(() => scheduler.create({ ...draft, prompt: "another" }), { status: 409 });
  assert.equal(scheduler.list().length, 1);
  assert.equal(statSync(file).mode & 0o777, 0o600);
  assert.equal(readdirSync(draft.cwd).some((name) => name.endsWith(".tmp")), false);
  scheduler.tick();
  assert.equal(prompts.length, 0);
  advance(60_000);
  scheduler.tick();
  assert.equal(JSON.parse(readFileSync(file, "utf8"))[0].nextAt, null);
  scheduler.tick();
  await setImmediate();
  assert.equal(prompts.length, 1);
  assert.equal(prompts[0].prompt, draft.prompt);
  const job = scheduler.list()[0];
  assert.equal(job.last.status, "running");
  attention.observe(prompts[0], { type: "event", event: { type: "agent_end", messages: [{ role: "assistant", stopReason: "error" }] } });
  assert.equal(job.last.status, "failed");
  scheduler.stop();
  const restarted = setup();
  restarted.tick();
  assert.deepEqual(restarted.list(), [job]);
  restarted.stop();
  await setImmediate();
  assert.equal(prompts.length, 1);
});

test("repeat anchors survive slow turns, pauses and downtime without overlaps or catch-up", async (t) => {
  const { scheduler, draft, advance, prompts, setup } = harness(t);
  scheduler.create({ ...draft, repeat: "hourly" });
  advance(60_000);
  scheduler.tick();
  await setImmediate();
  advance(HOUR);
  scheduler.tick();
  await setImmediate();
  assert.equal(prompts.length, 1);
  prompts[0].rpc.emit("closed");
  assert.equal(scheduler.list()[0].last.status, "interrupted");
  scheduler.setEnabled(draft.id, { enabled: false });
  advance(2 * HOUR);
  scheduler.tick();
  assert.equal(scheduler.list()[0].nextAt, null);
  assert.throws(() => scheduler.setEnabled(draft.id, { enabled: true }), { status: 400 });
  scheduler.setEnabled(draft.id, { enabled: true, confirmed: true });
  assert.equal(scheduler.list()[0].nextAt, draft.at + 4 * HOUR);
  advance(HOUR);
  scheduler.tick();
  await setImmediate();
  assert.equal(prompts.length, 2);
  scheduler.create({ ...draft, id: randomUUID(), at: draft.at + 5 * HOUR });
  scheduler.stop();
  advance(3 * HOUR + 1);
  const restarted = setup();
  restarted.tick();
  await setImmediate();
  assert.equal(prompts.length, 2);
  const [missed, repeat] = restarted.list();
  assert.equal(missed.last.status, "missed");
  assert.equal(missed.nextAt, null);
  assert.equal(repeat.last.status, "interrupted");
  assert.equal(repeat.nextAt, draft.at + 8 * HOUR);
  restarted.remove(repeat.id);
  advance(HOUR);
  restarted.tick();
  restarted.stop();
  await setImmediate();
  assert.equal(prompts.length, 2);
});

test("a second listener or broken store cannot replay prompts or overwrite schedules", (t) => {
  const { scheduler, draft, setup, file, errors } = harness(t);
  scheduler.create(draft);
  const other = setup();
  assert.throws(() => other.list(), { status: 503 });
  scheduler.stop();
  writeFileSync(file, "broken JSON with private prompt");
  const broken = setup();
  assert.throws(() => broken.create(draft), { status: 503 });
  assert.equal(readFileSync(file, "utf8"), "broken JSON with private prompt");
  assert.doesNotMatch(String(errors), /private prompt/);
});

test("a stale owner is reclaimed and an old listener cannot unlock a replacement", (t) => {
  const { scheduler, setup, file, draft } = harness(t);
  scheduler.create(draft);
  scheduler.stop();
  const lock = `${file}.lock`;
  assert.equal(existsSync(lock), false);
  mkdirSync(lock);
  writeFileSync(join(lock, "2147483647"), "");
  const replacement = setup();
  assert.equal(replacement.list()[0].id, draft.id);
  scheduler.stop();
  const blocked = setup();
  assert.throws(() => blocked.list(), { status: 503 });
  replacement.stop();
  assert.equal(existsSync(lock), false);
});

// Synthetic rpc-ui process. A scheduled prompt must cross the same interactive
// approval path as a prompt sent by a phone with the session socket open.
const fixture = `#!${process.execPath}
const send = (value) => console.log(JSON.stringify(value));
const state = {sessionId: "scheduled", isStreaming: false};
send({type: "ready", protocolVersion: 1});
require("node:readline").createInterface({input: process.stdin}).on("line", (line) => {
  const cmd = JSON.parse(line);
  if (cmd.type === "extension_ui_response") {
    state.isStreaming = false;
    const message = {role: "assistant", content: "Finished", stopReason: cmd.confirmed ? "stop" : "aborted"};
    send({type: "message_end", message});
    send({type: "agent_end", messages: [message]});
    return;
  }
  if (cmd.type === "prompt") {
    state.isStreaming = true;
    send({type: "agent_start"});
    send({type: "message_end", message: {role: "user", content: cmd.message}});
    send({type: "extension_ui_request", method: "confirm", id: "check", title: "Confirm?"});
  }
  send({type: "response", id: cmd.id, command: cmd.type, success: true, data: cmd.type === "get_state" ? state : {messages: []}});
});
`;

test("authenticated routes schedule an actual daemon session, keep approvals interactive and return its result", { timeout: 10_000 }, async (t) => {
  const cwd = mkdtempSync(join(tmpdir(), "omp-automation-rpc-"));
  const omp = join(cwd, "omp.cjs");
  writeFileSync(omp, fixture, { mode: 0o755 });
  const token = randomUUID();
  const options = { host: "127.0.0.1", port: 0, cwd, omp, ompHome: cwd, registryFile: join(cwd, "sessions.json"), approvalMode: "always-ask" };
  const daemon = new Daemon(options, token);
  await daemon.listen();
  t.after(async () => {
    await daemon.close();
    rmSync(cwd, { recursive: true, force: true });
  });
  const base = `http://127.0.0.1:${daemon.server.address().port}`;
  const request = async (path, method = "GET", body, status = 200) => {
    const res = await fetch(base + path, { method, headers: { authorization: `Bearer ${token}` }, body: JSON.stringify(body) });
    assert.equal(res.status, status);
    return res.json();
  };
  const hello = await (await fetch(`${base}/hello`)).json();
  assert.ok(hello.features.includes("automations"));
  const id = randomUUID();
  const path = `/automations/${id}`;
  for (const [url, method] of [["/automations", "GET"], ["/automations", "POST"], [path, "POST"], [path, "DELETE"]]) {
    assert.equal((await fetch(base + url, { method })).status, 401);
  }
  assert.deepEqual(await request("/automations"), { cwd, automations: [] });
  const draft = { id, cwd, prompt: "literal $(touch unexpected)\nsecond line", repeat: "daily", at: Date.now() + 60_000 };
  await request("/automations", "POST", draft, 400);
  await request("/automations", "POST", { ...draft, confirmed: true }, 201);
  assert.equal((await request(path, "POST", { enabled: false })).automations[0].nextAt, null);
  await request(path, "POST", { enabled: true, confirmed: true });
  const question = new Promise((resolve) => daemon.attention.subscribe((frame) => { if (frame.kind === "question") resolve(frame); }));
  daemon.automations.now = () => draft.at;
  daemon.automations.tick();
  await question;
  const [job] = (await request("/automations")).automations;
  assert.equal(job.session.id, "scheduled");
  assert.equal(job.session.waiting, 1);
  assert.equal(job.last.status, "running");
  assert.equal(job.nextAt, draft.at + 24 * HOUR);
  const entry = daemon.sessions.get(job.session.id);
  assert.deepEqual(entry.rpc.extraArgs, ["--approval-mode", "always-ask"]);
  assert.equal(entry.rpc.autoApprove, false);
  assert.equal(entry.messages[0].content, draft.prompt);
  assert.equal(existsSync(join(cwd, "unexpected")), false);
  const done = new Promise((resolve) => daemon.attention.subscribe((frame) => { if (frame.kind === "done") resolve(frame); }));
  await request("/sessions/scheduled/answer", "POST", { id: "check", confirmed: true });
  await done;
  assert.equal((await request("/automations")).automations[0].last.status, "done");
  assert.deepEqual((await request(path, "DELETE")).automations, []);
  assert.equal(daemon.sessions.has("scheduled"), true);
});
