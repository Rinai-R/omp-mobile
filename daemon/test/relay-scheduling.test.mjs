import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:http";
import { test } from "node:test";
import { setImmediate } from "node:timers/promises";
import { createTunnelRouter } from "../src/relay.mjs";

const block = Buffer.alloc(512 * 1024, 0x36);

async function fixture(t, send, onStall) {
  const server = createServer((request, response) => {
    if (request.url === "/hello") response.writeHead(200, { "content-type": "application/json" }).end('{"ok":true}');
    else response.writeHead(200, { "content-type": "application/octet-stream" }).end(block);
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const frames = [];
  const router = createTunnelRouter({ port: server.address().port, token: "fixture", onStall }, async ({ payload: { data } }) => {
    frames.push(data);
    await send(data, frames);
  });
  t.after(() => {
    router.closePeerStreams();
    server.close();
  });
  let next = 0;
  const call = async (method, params) => {
    const result = await router.handle({ type: "rpc.request", id: `r${++next}`, payload: { method, params } });
    if (result.type === "rpc.error") throw Object.assign(new Error(result.payload.message), { code: result.payload.code });
  };
  return {
    frames,
    open: (id, path, flow) => call("omp.http.open", { id, path, flow }),
    cancel: (id) => call("omp.close", { id }),
    ack: (upto) => call("omp.ack", { upto }),
  };
}

test("short replies pass downloads without starving them or reviving cancelled handles", { timeout: 5000 }, async (t) => {
  const start = Promise.withResolvers();
  const gate = Promise.withResolvers();
  const end = Promise.withResolvers();
  let active = 0;
  let peak = 0;
  let finished = 0;
  const { open, cancel, frames } = await fixture(t, async (data, sent) => {
    peak = Math.max(peak, ++active);
    if (sent.length === 1) {
      start.resolve();
      await gate.promise;
    }
    if (data.done && ++finished === 14) end.resolve();
    active--;
  });
  t.after(gate.resolve);
  await open("first", "/file");
  await start.promise;
  await open("cancel", "/file");
  await open("second", "/file");
  for (let i = 0; i < 12; i++) await open(`probe-${i}`, "/hello");
  await cancel("cancel");
  await setImmediate();
  gate.resolve();
  await end.promise;
  assert.equal(peak, 1);
  assert.match(frames[1].id, /^probe-/);
  assert.equal(frames.findIndex((f) => f.id === "second"), 5, "at most four short parts ahead of waiting bulk");
  assert.ok(frames.every((f) => f.id !== "cancel"));
  assert.ok(frames.every((f) => f.upto === undefined), "old phones need no acknowledgements");
  for (const id of ["first", "second"]) {
    const file = frames.filter((f) => f.id === id);
    assert.ok(file.at(-1).done);
    assert.deepEqual(Buffer.from(file.map((f) => f.data).join(""), "base64"), block);
  }
  for (let i = 0; i < 12; i++) {
    assert.deepEqual(frames.filter((f) => f.id === `probe-${i}`).map((f) => f.text ?? f.done), ['{"ok":true}', true]);
  }
});

test("one shared bulk window, even across cancellation, leaves the link free for probes", { timeout: 5000 }, async (t) => {
  const full = Promise.withResolvers();
  const probe = Promise.withResolvers();
  const resumed = Promise.withResolvers();
  const { frames, open, cancel, ack } = await fixture(t, (data) => {
    if (data.upto === 192 * 1024) full.resolve();
    if (data.id === "probe" && data.done) probe.resolve();
    if (data.id === "second" && data.data) resumed.resolve();
  });
  await open("first", "/file", true);
  await full.promise;
  await open("second", "/file", true);
  await cancel("first");
  await open("probe", "/hello", true);
  await probe.promise;
  await setImmediate();
  assert.deepEqual(frames.map((f) => f.upto), [32768, 65536, 98304, 131072, 163840, 196608, undefined, undefined]);
  for (const invalid of [null, 0, -1, 1.5, "196608", 196609]) await assert.rejects(ack(invalid), { code: "INVALID_MESSAGE" });
  await ack(32768);
  await resumed.promise;
  await ack(32768);
  await setImmediate();
  assert.equal(frames.length, 9, "repeated acknowledgements cannot mint credit");
  assert.equal(frames.at(-1).upto, 229376);
});

test("missing feedback closes stalled streams and stale acknowledgements do not postpone the deadline", { timeout: 5000 }, async (t) => {
  const full = Promise.withResolvers();
  let stalled = 0;
  const { open, ack } = await fixture(t, (data) => {
    if (data.upto === 192 * 1024) full.resolve();
  }, () => stalled++);
  t.mock.timers.enable({ apis: ["setTimeout"] });
  await open("file", "/file", true);
  await full.promise;
  t.mock.timers.tick(29_000);
  await ack(32768);
  t.mock.timers.tick(29_000);
  assert.equal(stalled, 0);
  await ack(32768);
  t.mock.timers.tick(1_000);
  assert.equal(stalled, 1);
  t.mock.timers.tick(30_000);
  assert.equal(stalled, 1);
});
