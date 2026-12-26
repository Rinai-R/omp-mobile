import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:http";
import { registerHooks } from "node:module";
import { test } from "node:test";
import { setImmediate } from "node:timers/promises";
import { RemoteClientCore } from "@dsh-remote/client-core";
import { createEvent, createRpcResponse, decodeMessage, encodeMessage } from "@dsh-remote/protocol";
import { WebSocketServer } from "ws";
import { createTunnelRouter } from "../../daemon/src/relay.mjs";
import { RelayConnection } from "../src/relay/connection.ts";

const hooks = registerHooks({
  resolve(specifier, context, next) {
    if (specifier === "@react-native-async-storage/async-storage") {
      const source = "export default { async getItem() { return null; }, async setItem() {} }";
      return { url: `data:text/javascript,${encodeURIComponent(source)}`, shortCircuit: true };
    }
    if (context.parentURL?.includes("/src/relay/") && ["./connection", "./hosts", "./server"].includes(specifier)) {
      return next(`${specifier}.ts`, context);
    }
    return next(specifier, context);
  },
});
const { relayConnection, saveLogin, selectAccountRelay, onRelayClose } = await import("../src/relay/hosts.ts");
const { relayFetch, relayStream, RelaySocket } = await import("../src/relay/tunnel.ts");
hooks.deregister();

const serverUrl = "https://fixture.test";
const account = "fixture";
const link = { serverUrl, hostDeviceId: "first", account };
const other = { ...link, hostDeviceId: "second" };
await saveLogin(serverUrl, { deviceId: "phone" }, {
  account, tokens: { accessToken: "access-token-for-test", accessTokenExpiresAt: Date.now() + 86400000 },
});

// Replace only the directory and the encrypted carrier. Keep the real phone
// RPC codec, connection pool, tunnel client and (in the loopback test) router.
function carrier(t, handle) {
  selectAccountRelay(link);
  const dials = [];
  const requests = [];
  let receive;
  const deliver = (message) => receive(encodeMessage(message));
  t.mock.method(globalThis, "fetch", async (url) => Response.json({
    deviceId: new URL(url).pathname.split("/").at(-1), name: "Host", platform: "linux",
    role: "host", membershipId: "membership", identityKey: "a".repeat(43),
  }));
  t.mock.method(RelayConnection, "open", async (_api, _phone, host, onClose, signal, forceRelay) => {
    assert.equal(signal.aborted, false);
    const core = new RemoteClientCore({
      async connect() {}, async close() {},
      onMessage(handler) { receive = handler; return () => {}; },
      getStats() { return { mode: forceRelay ? "Relay" : "LAN" }; },
      async send(bytes) {
        const request = decodeMessage(bytes);
        requests.push(request.payload);
        const response = await handle(request);
        if (response) deliver(response);
      },
    }, 35_000);
    const connection = new RelayConnection(host, core);
    core.onClose(() => onClose(connection.directLost));
    await core.connect();
    dials.push({ connection, forceRelay, onClose });
    return connection;
  });
  t.after(async () => {
    selectAccountRelay(undefined);
    for (const { connection } of dials) await connection.close();
  });
  return { requests, dials, deliver, data: (part) => deliver(createEvent("omp.data", part)) };
}

test("the phone drains concurrent binary and Unicode socket responses through the negotiated window", { timeout: 5000 }, async (t) => {
  const file = Buffer.alloc(1024 * 1024 + 1, 0xa7);
  const snapshot = "x" + "\u{20000}測".repeat(100_000);
  const server = createServer((_request, response) => {
    response.writeHead(200, { "content-type": "application/octet-stream", "content-length": file.length }).end(file);
  });
  new WebSocketServer({ server }).on("connection", (socket) => socket.send(snapshot));
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const { requests, deliver } = carrier(t, (request) => router.handle(request));
  const router = createTunnelRouter({ port: server.address().port, token: "fixture" }, async (event) => deliver(event));
  t.after(() => {
    router.closePeerStreams();
    server.close();
  });
  const socket = new RelaySocket(link, "/session");
  const snapshotReceived = Promise.withResolvers();
  const messages = [];
  socket.onmessage = ({ data }) => {
    messages.push(data);
    snapshotReceived.resolve();
  };
  const [answer] = await Promise.all([relayFetch(link, "/file"), snapshotReceived.promise]);
  assert.deepEqual(messages, [snapshot]);
  assert.deepEqual(Buffer.from(answer.base64, "base64"), file);
  socket.close();
  assert.ok(requests.filter(({ method }) => method.endsWith(".open")).every(({ params }) => params.flow === true));
  const acks = requests.filter(({ method }) => method === "omp.ack").map(({ params }) => params.upto);
  assert.ok(acks.length > 10);
  assert.ok(acks.every((upto, i) => i === 0 || upto > acks[i - 1]));
});

test("legacy events need no ACK and a released handle's final part is acknowledged once", async (t) => {
  const { requests, data } = carrier(t, ({ id }) => createRpcResponse(id, {}));
  const connection = await relayConnection(link);
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const parts = [];
  const handle = connection.open((part) => parts.push(part));
  data({ id: handle.id, text: "a".repeat(8192) });
  t.mock.timers.tick(100);
  assert.equal(requests.length, 0);
  handle.release();
  data({ id: handle.id, text: "late", upto: 4096 });
  data({ id: handle.id, text: "late", upto: 8192 });
  t.mock.timers.tick(12);
  assert.equal(parts.length, 1);
  assert.deepEqual(requests, [{ method: "omp.ack", params: { upto: 8192 } }]);
});

test("an unanswered write drops the silent direct carrier once without replaying it or reopening a deselected host", async (t) => {
  const { requests, dials } = carrier(t, () => undefined);
  const first = await relayConnection(link);
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: Date.now() });
  const write = first.call("omp.ws.send", { id: "session", text: "action" });
  t.mock.timers.tick(35_000);
  await assert.rejects(write, { code: "RPC_TIMEOUT" });
  const [retry, same] = await Promise.all([relayConnection(link), relayConnection(link)]);
  assert.equal(retry, same);
  assert.equal(retry.mode, "Relay");
  let staleClosed = 0;
  onRelayClose(link, () => staleClosed++, first);
  assert.equal(staleClosed, 1);
  await retry.close();
  const direct = await relayConnection(link);
  assert.equal(direct.mode, "LAN");
  selectAccountRelay(other);
  const replacement = await relayConnection(other);
  dials[2].onClose(true);
  await assert.rejects(relayConnection(link), /Select this computer/);
  assert.equal(await relayConnection(other), replacement);
  assert.deepEqual(dials.map((dial) => dial.forceRelay), [false, true, false, false]);
  assert.equal(requests.length, 1);
});

test("a slow response times out independently while another handle keeps receiving heartbeats", async (t) => {
  const { data, requests } = carrier(t, ({ id }) => createRpcResponse(id, { status: 200, headers: {} }));
  const connection = await relayConnection(link);
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: Date.now() });
  const stop = new AbortController();
  const opened = Promise.withResolvers();
  const stream = relayStream(link, "/events", { onOpen: opened.resolve, onText() {} }, stop.signal);
  await opened.promise;
  const stalled = relayFetch(link, "/stalled");
  await setImmediate();
  t.mock.timers.tick(50_000);
  data({ id: requests[0].params.id, text: ": ping\n\n" });
  t.mock.timers.tick(10_000);
  await assert.rejects(stalled, /No reply/);
  assert.equal(await relayConnection(link), connection);
  assert.equal(requests.at(-1).method, "omp.close");
  data({ id: requests[0].params.id, text: ": ping\n\n" });
  t.mock.timers.tick(60_000);
  await assert.rejects(stream, /No reply/);
  assert.notEqual(await relayConnection(link), connection);
});

test("aborting during the HTTP or socket open releases one handle and ignores late frames", async (t) => {
  const { requests, data } = carrier(t, ({ payload, id }) => payload.method === "omp.close" ? createRpcResponse(id, {}) : undefined);
  const stop = new AbortController();
  const seen = [];
  const stream = relayStream(link, "/events", { onOpen: () => seen.push("open"), onText: (part) => seen.push(part) }, stop.signal);
  await setImmediate();
  stop.abort();
  await stream;
  const socket = new RelaySocket(link, "/session");
  socket.onmessage = () => seen.push("message");
  socket.onopen = () => seen.push("socket open");
  socket.onerror = () => seen.push("socket error");
  socket.onclose = () => seen.push("closed");
  await setImmediate();
  socket.close();
  socket.close();
  await setImmediate();
  assert.deepEqual(requests.map(({ method }) => method), ["omp.http.open", "omp.close", "omp.ws.open", "omp.close"]);
  for (const { params } of requests.filter(({ method }) => method.endsWith(".open"))) {
    data({ id: params.id, text: "late" });
  }
  assert.deepEqual(seen, ["closed"]);
});
