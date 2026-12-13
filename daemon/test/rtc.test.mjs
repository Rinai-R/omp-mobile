import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeEach, test } from "node:test";
import { RelayHost } from "../src/relay.mjs";
import { loadRtcFactoryProvider } from "../src/rtc.mjs";
import { HostServerConnection, IdentityStore } from "../vendor/dsh-remote-host.mjs";

beforeEach((t) => {
  const original = process.env.OMP_MOBILE_FORCE_RELAY;
  delete process.env.OMP_MOBILE_FORCE_RELAY;
  t.after(() => {
    if (original === undefined) delete process.env.OMP_MOBILE_FORCE_RELAY;
    else process.env.OMP_MOBILE_FORCE_RELAY = original;
  });
});

test("forced relay skips loading the native module", (t) => {
  process.env.OMP_MOBILE_FORCE_RELAY = "1";
  const load = t.mock.fn();
  assert.equal(loadRtcFactoryProvider(console, load), undefined);
  assert.equal(load.mock.callCount(), 0);
});

test("a missing native binary disables the provider before capability negotiation", (t) => {
  const logger = { warn: t.mock.fn() };
  const provider = loadRtcFactoryProvider(logger, () => { throw new Error("binary unavailable"); });
  assert.equal(provider, undefined);
  assert.equal(logger.warn.mock.callCount(), 1);
});

test("rejected ICE URLs still allow local candidates without logging credentials", async () => {
  class RTCPeerConnection {
    constructor({ iceServers }) {
      if (iceServers) throw new Error(iceServers[0].credential);
    }
  }
  const logs = [];
  const provider = loadRtcFactoryProvider({ warn: (line) => logs.push(line) }, () => ({ RTCPeerConnection }));
  const factory = await provider();
  const peer = factory.create({ iceServers: [{ urls: "bad:url", credential: "secret" }] });
  assert.ok(peer instanceof RTCPeerConnection);
  assert.equal(logs.length, 1);
  assert.doesNotMatch(logs[0], /secret/);
});

test("host status describes active phone transports, including simultaneous paths", async () => {
  const host = new RelayHost({ serverUrl: "http://127.0.0.1:9" });
  assert.equal((await host.status()).mode, "Disconnected");
  const peers = [{ mode: "LAN" }];
  host.connections = {
    connectionCount: () => peers.length,
    connectionMode: () => peers[0].mode,
    connectedPeers: () => peers,
  };
  assert.equal((await host.status()).mode, "LAN");
  peers.push({ mode: "LAN" });
  assert.equal((await host.status()).mode, "LAN");
  peers[1].mode = "Relay";
  assert.equal((await host.status()).mode, "Mixed");
});

test("a local WebRTC offer reaches the vendored responder but still requires Noise", { timeout: 15_000 }, async (t) => {
  const provider = loadRtcFactoryProvider(console);
  if (!provider) return t.skip("optional WebRTC binding unavailable");
  const dir = await mkdtemp(join(tmpdir(), "omp-rtc-"));
  const host = new RelayHost({ serverUrl: "http://127.0.0.1:9", name: "host", dir, log() {} });
  const client = (await provider()).create({ iceServers: [] });
  t.after(async () => {
    await host.close();
    client.close();
    await rm(dir, { recursive: true, force: true });
  });
  // Substitute only the signaling service. Both peers exchange real ICE candidates.
  t.mock.method(HostServerConnection.prototype, "run", async () => {});
  await host.start();
  host.connect();
  const connection = host.connection;
  connection.negotiatedCapabilities = ["transport.lan", "transport.p2p", "transport.relay"];
  const phone = await new IdentityStore({ directory: join(dir, "phone"), role: "client" }).loadOrCreate("phone");
  t.mock.method(host.api, "deviceFor", async () => ({
    deviceId: phone.deviceId, identityKey: phone.publicKey, name: phone.name, platform: "ios", role: "client", membershipId: "paired",
  }));
  t.mock.method(host.api, "turnCredentials", async () => []);
  const target = { connectionId: "test-connection", targetDeviceId: host.identity.deviceId };
  const selected = Promise.withResolvers();
  const answer = Promise.withResolvers();
  t.mock.method(connection, "sendControl", (type, payload) => {
    if (type === "signal.answer") answer.resolve(client.setRemoteDescription({ type: "answer", sdp: payload.sdp }));
    if (type === "signal.ice") answer.promise.then(() => client.addIceCandidate(payload.candidate.toJSON())).catch(selected.reject);
    if (type === "transport.selected") selected.resolve(payload.transport);
  });
  await connection.handleConnectIncoming({
    connectionId: target.connectionId, clientDeviceId: phone.deviceId, clientIdentityKey: phone.publicKey, preferredTransports: ["lan", "p2p", "relay"],
  });
  client.onicecandidate = ({ candidate }) => {
    if (candidate) connection.handleSignalIce({ ...target, candidate: candidate.toJSON() });
  };
  client.createDataChannel("dsh", { ordered: true });
  const offer = await client.createOffer();
  await client.setLocalDescription(offer);
  await connection.handleSignalOffer({ ...target, sdp: offer.sdp });
  await answer.promise;
  assert.ok(["lan", "p2p"].includes(await selected.promise));
  assert.equal((await host.status()).mode, "Disconnected", "ICE connectivity alone cannot authorize a tunnel");
});
