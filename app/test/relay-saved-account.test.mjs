import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { test } from "node:test";

function mockRelayStorage(t) {
  const storage = new Map();
  const connectionModule = "data:text/javascript," + encodeURIComponent(`
    export class RelayConnection {
      static async open(_api, _phone, host, onClose) {
        return { host, onClose, closes: 0, async close() { this.closes++; } };
      }
    }
  `);
  const storageModule = "data:text/javascript," + encodeURIComponent(`
    export default {
      getItem: (...args) => globalThis.__relayTestStorage.getItem(...args),
      setItem: (...args) => globalThis.__relayTestStorage.setItem(...args),
    };
  `);
  globalThis.__relayTestStorage = {
    async getItem(key) { return storage.get(key) ?? null; },
    async setItem(key, value) { storage.set(key, value); },
  };
  t.after(() => { delete globalThis.__relayTestStorage; });
  const hooks = registerHooks({
    resolve(specifier, context, next) {
      if (specifier === "@react-native-async-storage/async-storage") return { url: storageModule, shortCircuit: true };
      if (specifier === "./connection" && context.parentURL.includes("/relay/hosts.ts")) {
        return { url: connectionModule, shortCircuit: true };
      }
      if (context.parentURL?.endsWith("/relay/pair.ts")) {
        if (specifier === "./tunnel") return { url: "data:text/javascript,export const relayFetch = null", shortCircuit: true };
        if (specifier === "../../app.json") return { url: "data:text/javascript,export default { expo: { version: '0.8.4' } }", shortCircuit: true };
        if (["./account", "./hosts", "./pairing", "./server"].includes(specifier)) return next(`${specifier}.ts`, context);
      }
      if (specifier === "./server" && context.parentURL.includes("/relay/hosts.ts")) return next("./server.ts", context);
      return next(specifier, context);
    },
  });
  t.after(() => hooks.deregister());
  return storage;
}

test("saved account discovery refreshes credentials, survives reload and preserves them on failures", async (t) => {
  const storage = mockRelayStorage(t);
  const { saveLogin, saveCredentials, savedAccountRelays, relayHosts } = await import("../src/relay/hosts.ts");
  const phone = { deviceId: "saved-phone", name: "Phone", publicKey: "public", privateKey: "private" };
  const tokens = {
    accessToken: "old-access-token-123456",
    accessTokenExpiresAt: 1,
    refreshToken: "refresh-token-123456",
    refreshTokenExpiresAt: Date.now() + 86400000,
  };
  await saveLogin("https://account.test", phone, { account: "user@example.test", tokens });
  await saveCredentials("https://anonymous.test", phone, { account: "anonymous", tokens });
  assert.deepEqual(await savedAccountRelays([]), [{ serverUrl: "https://account.test", account: "user@example.test" }]);
  const renewed = { ...tokens, accessToken: "new-access-token-123456", accessTokenExpiresAt: Date.now() + 3600000 };
  const host = { deviceId: "new-host", name: "Computer B", platform: "linux", role: "host", membershipId: "membership", online: true };
  const requests = [];
  const fetchMock = t.mock.method(globalThis, "fetch", async (url, options) => {
    requests.push(url);
    if (url.endsWith("/api/v1/auth/refresh")) {
      assert.deepEqual(JSON.parse(options.body), { deviceId: phone.deviceId, refreshToken: tokens.refreshToken });
      return Response.json(renewed);
    }
    assert.equal(url, "https://account.test/api/v1/devices");
    assert.equal(options.headers.authorization, "Bearer " + renewed.accessToken);
    return Response.json({ items: [host] });
  });
  assert.deepEqual(await relayHosts("https://account.test"), [host]);
  assert.equal(requests.length, 2);
  assert.equal(JSON.parse(storage.get("omp.relay.v1"))["https://account.test"].tokens.accessToken, renewed.accessToken);

  // A fresh module instance reads the persisted login after an App restart.
  const reloaded = await import("../src/relay/hosts.ts?restart");
  assert.deepEqual(await reloaded.savedAccountRelays([]), [{ serverUrl: "https://account.test", account: "user@example.test" }]);
  // An older account login has no method marker, but its machine carries the account.
  const legacyStore = JSON.parse(storage.get("omp.relay.v1"));
  delete legacyStore["https://account.test"].authorizationMethod;
  storage.set("omp.relay.v1", JSON.stringify(legacyStore));
  const legacy = await import("../src/relay/hosts.ts?legacy");
  assert.deepEqual(await legacy.savedAccountRelays([{
    relay: { serverUrl: "https://account.test", hostDeviceId: "existing-host", account: "user@example.test" },
  }]), [{ serverUrl: "https://account.test", account: "user@example.test" }]);
  assert.equal(JSON.parse(storage.get("omp.relay.v1"))["https://anonymous.test"].authorizationMethod, undefined);
  const saved = storage.get("omp.relay.v1");
  fetchMock.mock.mockImplementation(async () => { throw new TypeError("Network unavailable"); });
  await assert.rejects(reloaded.relayHosts("https://account.test"), /Network unavailable/);
  assert.equal(storage.get("omp.relay.v1"), saved);
  fetchMock.mock.mockImplementation(async () => Response.json({}, { status: 401 }));
  await assert.rejects(reloaded.relayHosts("https://account.test"), { name: "RemoteServerError", status: 401 });
  assert.equal(storage.get("omp.relay.v1"), saved);
  fetchMock.mock.mockImplementation(async (url) => Response.json({}, { status: url.endsWith("/auth/refresh") ? 404 : 401 }));
  await assert.rejects(reloaded.relayHosts("https://account.test"), { name: "RemoteServerError", status: 401 });
  assert.equal(storage.get("omp.relay.v1"), saved);
  fetchMock.mock.mockImplementation(async () => Response.json({ items: [host] }));
  assert.deepEqual(await reloaded.relayHosts("https://account.test"), [host]);
  assert.deepEqual(await reloaded.savedAccountRelays([]), [{ serverUrl: "https://account.test", account: "user@example.test" }]);
});

for (const rejected of [false, true]) {
  test(rejected ? "account login registers again after saved credentials return 401" : "account login reuses valid device credentials without registering again", async (t) => {
    const storage = mockRelayStorage(t);
    const { saveLogin } = await import("../src/relay/hosts.ts");
    const { loginRelay } = await import("../src/relay/pair.ts");
    const serverUrl = rejected ? "https://expired.test" : "https://valid.test";
    const account = "user@example.test";
    const phone = { deviceId: "saved-phone", name: "Phone", publicKey: "public", privateKey: "private" };
    const tokens = {
      accessToken: "saved-access-token-123456",
      accessTokenExpiresAt: Date.now() + 3600000,
      refreshToken: "saved-refresh-token-123456",
      refreshTokenExpiresAt: Date.now() + 86400000,
    };
    const replacement = { ...tokens, accessToken: "replacement-access-token-123456" };
    const host = { deviceId: "computer-b", name: "Computer B", platform: "linux", role: "host", membershipId: "membership", online: true };
    await saveLogin(serverUrl, phone, { account, tokens });

    const requests = [];
    t.mock.method(globalThis, "fetch", async (url, options) => {
      const path = new URL(url).pathname;
      requests.push(path);
      switch (path) {
        case "/api/v1/auth/login":
          return Response.json({ account, token: "account-token-123456" });
        case "/api/v1/auth/refresh":
          return Response.json({}, { status: 401 });
        case "/api/v1/devices/register":
          assert.equal(options.headers.authorization, "Bearer account-token-123456");
          assert.equal(JSON.parse(options.body).device.deviceId, phone.deviceId);
          return Response.json(replacement);
        case "/api/v1/devices":
          if (rejected && options.headers.authorization === `Bearer ${tokens.accessToken}`) {
            return Response.json({}, { status: 401 });
          }
          assert.equal(options.headers.authorization, `Bearer ${(rejected ? replacement : tokens).accessToken}`);
          return Response.json({ items: [host] });
        default:
          assert.fail(`Unexpected request: ${url}`);
      }
    });

    const result = await loginRelay(serverUrl, account, "test-password", []);
    assert.deepEqual(result.candidates.map(({ deviceId }) => deviceId), [host.deviceId]);
    assert.deepEqual(requests, rejected
      ? ["/api/v1/auth/login", "/api/v1/devices", "/api/v1/auth/refresh", "/api/v1/devices/register", "/api/v1/devices"]
      : ["/api/v1/auth/login", "/api/v1/devices"]);
    assert.deepEqual(JSON.parse(storage.get("omp.relay.v1"))[serverUrl].tokens, rejected ? replacement : tokens);
  });
}

test("a browser sign-in keeps the account token for computer codes; the wait finds only the computer that joined", async (t) => {
  const storage = mockRelayStorage(t);
  const { savedAccountToken } = await import("../src/relay/hosts.ts");
  const { loginRelayWithToken, waitForNewComputer } = await import("../src/relay/pair.ts");
  const serverUrl = "https://oauth.test";
  const host = (deviceId, extra = {}) => ({ deviceId, name: deviceId, platform: "darwin", role: "host", membershipId: `m-${deviceId}`, online: true, ...extra });
  let listings = [[host("already-here")]];
  t.mock.method(globalThis, "fetch", async (url, options) => {
    const path = new URL(url).pathname;
    if (path === "/api/v1/auth/me") {
      assert.equal(options.headers.authorization, "Bearer {{SECRET_nyovfb7t}}");
      return Response.json({ account: "rinai", isAdmin: false });
    }
    if (path === "/api/v1/devices/register") {
      return Response.json({ accessToken: "{{SECRET_w2xq6zvn}}", accessTokenExpiresAt: Date.now() + 3600000, refreshToken: "{{SECRET_4aqqhmab}}", refreshTokenExpiresAt: Date.now() + 86400000 });
    }
    if (path === "/api/v1/devices") return Response.json({ items: listings.length > 1 ? listings.shift() : listings[0] });
    assert.fail(`Unexpected request: ${url}`);
  });

  const signedIn = await loginRelayWithToken(serverUrl, "{{SECRET_nyovfb7t}}", []);
  assert.equal(signedIn.account, "rinai");
  assert.deepEqual(signedIn.candidates.map((item) => item.deviceId), ["already-here"]);
  assert.equal(await savedAccountToken(serverUrl), "{{SECRET_nyovfb7t}}");
  assert.ok(!storage.get("omp.relay.v1").includes("password"));

  // Nothing new on the first look; then the computer that used the code shows up.
  listings = [[host("already-here")], [host("already-here"), host("joined")]];
  const joined = await waitForNewComputer(serverUrl, "rinai", new Set(["already-here"]), [], () => false, 1);
  assert.equal(joined?.deviceId, "joined");

  let polls = 0;
  const cancelled = await waitForNewComputer(serverUrl, "rinai", new Set(["already-here", "joined"]), [], () => ++polls > 3, 1);
  assert.equal(cancelled, undefined);
});

const relay = { serverUrl: "https://recovery.test", hostDeviceId: "alpha" };
const phone = { deviceId: "phone", name: "Phone", publicKey: "public", privateKey: "private" };
const tokens = {
  accessToken: "access-token-123456",
  accessTokenExpiresAt: Date.now() + 3600000,
  refreshToken: "refresh-token-123456",
  refreshTokenExpiresAt: Date.now() + 86400000,
};
const host = { deviceId: "alpha", name: "Computer", platform: "linux", role: "host", membershipId: "membership", identityKey: "a".repeat(43) };

test("an unresponsive host lookup releases the paired connection for retry and revocation", async (t) => {
  mockRelayStorage(t);
  const { saveCredentials, relayConnection, forgetRelay, savedRelayAccount } = await import("../src/relay/hosts.ts?lookup");
  await saveCredentials(relay.serverUrl, phone, { account: "anonymous", tokens });
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const pending = Promise.withResolvers();
  const fetch = t.mock.method(globalThis, "fetch", (_url, { signal }) => {
    pending.resolve(signal);
    return new Promise(() => {}); // This fetch ignores cancellation.
  });
  const opening = relayConnection(relay);
  assert.equal(relayConnection(relay), opening);
  const signal = await pending.promise;
  t.mock.timers.tick(10_000);
  await assert.rejects(opening, { name: "TimeoutError" });
  assert.equal(signal.aborted, true);

  fetch.mock.mockImplementation(async () => Response.json(host));
  const connection = await relayConnection(relay);
  assert.equal(connection.host.deviceId, relay.hostDeviceId);
  const deletions = [];
  fetch.mock.mockImplementation(async (url, init) => {
    deletions.push([url, init.method, init.headers.authorization]);
    return new Response(null, { status: 204 });
  });
  await forgetRelay(relay, []);
  assert.deepEqual(deletions, [[`${relay.serverUrl}/api/v1/device-memberships/alpha`, "DELETE", `Bearer ${tokens.accessToken}`]]);
  assert.equal(connection.closes, 1);
  assert.equal(await savedRelayAccount(relay.serverUrl), undefined);
});

test("a stalled refresh body releases both presence and connection callers and cannot overwrite a retry", async (t) => {
  const storage = mockRelayStorage(t);
  const { saveLogin, relayConnection, relayHost, selectAccountRelay } = await import("../src/relay/hosts.ts?refresh");
  const link = { ...relay, account: "user" };
  await saveLogin(link.serverUrl, phone, { account: link.account, tokens: { ...tokens, accessTokenExpiresAt: 1 } });
  selectAccountRelay(link);
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const pending = Promise.withResolvers();
  const body = Promise.withResolvers();
  const fetch = t.mock.method(globalThis, "fetch", async (_url, { signal }) => ({
    ok: true,
    json() { pending.resolve(signal); return body.promise; },
  }));
  const opening = relayConnection(link);
  const listing = relayHost(link);
  const signal = await pending.promise;
  assert.equal(fetch.mock.callCount(), 1);
  t.mock.timers.tick(10_000);
  await Promise.all([opening, listing].map((request) => assert.rejects(request, { name: "TimeoutError" })));
  assert.equal(signal.aborted, true);

  fetch.mock.mockImplementation(async (url) => {
    if (url.endsWith("/auth/refresh")) return Response.json(tokens);
    return Response.json(url.endsWith("/devices") ? { items: [host] } : host);
  });
  const [connection, presence] = await Promise.all([relayConnection(link), relayHost(link)]);
  assert.equal(connection.host.deviceId, presence.deviceId);
  assert.equal(fetch.mock.callCount(), 4);
  body.resolve({ ...tokens, accessToken: "stale-access-token-123456" });
  await new Promise(setImmediate);
  assert.deepEqual(JSON.parse(storage.get("omp.relay.v1"))[link.serverUrl].tokens, tokens);
});

test("switching account hosts cancels a pending lookup and late closes only reach their own sockets", async (t) => {
  mockRelayStorage(t);
  const { saveLogin, relayConnection, selectAccountRelay, onRelayClose } = await import("../src/relay/hosts.ts?selection");
  const first = { ...relay, account: "user" };
  const second = { ...first, hostDeviceId: "beta" };
  await saveLogin(first.serverUrl, phone, { account: first.account, tokens });
  await assert.rejects(relayConnection(first), /Select this computer/);
  selectAccountRelay(first);
  const pending = Promise.withResolvers();
  const fetch = t.mock.method(globalThis, "fetch", async (_url, { signal }) => ({
    ok: true,
    json() { pending.resolve(signal); return new Promise(() => {}); },
  }));
  const opening = relayConnection(first);
  const signal = await pending.promise;
  selectAccountRelay(second);
  assert.equal(signal.aborted, true);
  await assert.rejects(opening);
  fetch.mock.mockImplementation(async (url) => Response.json({ ...host, deviceId: url.split("/").pop() }));
  const old = await relayConnection(second);
  let previousClosed = 0;
  onRelayClose(second, () => previousClosed++);
  selectAccountRelay(first);
  const active = await relayConnection(first);
  assert.equal(old.closes, 1);
  selectAccountRelay(second);
  const replacement = await relayConnection(second);
  assert.equal(active.closes, 1);
  let closed = 0;
  onRelayClose(second, () => closed++);
  old.onClose();
  assert.equal(previousClosed, 1);
  assert.equal(closed, 0);
  assert.equal(await relayConnection(second), replacement);
  replacement.onClose();
  assert.equal(closed, 1);
  assert.notEqual(await relayConnection(second), replacement);
});
