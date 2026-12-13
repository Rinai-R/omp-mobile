import assert from "node:assert/strict";
import { test } from "node:test";
import { RemoteServerApi } from "../src/relay/server.ts";

const server = "https://relay.test";
const tokens = {
  accessToken: "access-token-123456",
  accessTokenExpiresAt: Date.now() + 3600000,
  refreshToken: "refresh-token-123456",
  refreshTokenExpiresAt: Date.now() + 86400000,
};

test("ICE uses device auth, strips TURN and credentials, and shares rotation with a late 401", async (t) => {
  const saved = [];
  const api = new RemoteServerApi(server, "phone", tokens, (next) => { saved.push(next); });
  const renewed = { ...tokens, accessToken: "renewed-access-token-123456" };
  const listing = Promise.withResolvers();
  const pending = Promise.withResolvers();
  const iceUrl = `${server}/api/v1/turn/credentials?connection_id=a%2Fb%20%26%20c`;
  t.mock.method(globalThis, "fetch", async (url, init) => {
    if (url === `${server}/api/v1/auth/refresh`) return Response.json(renewed);
    assert.equal(init.method, "GET");
    if (init.headers.authorization === `Bearer ${tokens.accessToken}`) {
      if (url === `${server}/api/v1/devices`) {
        pending.resolve();
        return listing.promise;
      }
      assert.equal(url, iceUrl);
      return new Response(null, { status: 401 });
    }
    assert.equal(init.headers.authorization, `Bearer ${renewed.accessToken}`);
    if (url === `${server}/api/v1/devices`) return Response.json({ items: [] });
    assert.equal(url, iceUrl);
    return Response.json({ iceServers: [
      { urls: "stun:one.test:3478", username: "user", credential: "password" },
      { urls: ["turn:relay.test", "stun:two.test", "turns:relay.test", "stun:user@three.test"], credential: "password" },
      { urls: "turn:relay.test" },
      { urls: "stuns:four.test" },
    ] });
  });
  const hosts = api.hosts();
  await pending.promise;
  assert.deepEqual(await api.iceServers("a/b & c"), [{ urls: "stun:one.test:3478" }, { urls: ["stun:two.test"] }]);
  listing.resolve(new Response(null, { status: 401 }));
  assert.deepEqual(await hosts, []);
  assert.deepEqual(saved, [renewed]);
});

test("ICE cancellation stops an unresponsive body and an already cancelled lookup sends nothing", async (t) => {
  const api = new RemoteServerApi(server, "phone", tokens, assert.fail);
  const controller = new AbortController();
  const pending = Promise.withResolvers();
  const fetch = t.mock.method(globalThis, "fetch", async (_url, { signal }) => ({
    ok: true,
    json() { pending.resolve(signal); return new Promise(() => {}); },
  }));
  const request = api.iceServers("id", controller.signal);
  const signal = await pending.promise;
  controller.abort();
  await assert.rejects(request, { name: "AbortError" });
  assert.equal(signal.aborted, true);
  await assert.rejects(api.iceServers("id", controller.signal), { name: "AbortError" });
  assert.equal(fetch.mock.callCount(), 1);
});

test("cancelling ICE during a shared refresh lets presence continue without sending a late ICE request", async (t) => {
  const saved = [];
  const api = new RemoteServerApi(server, "phone", { ...tokens, accessTokenExpiresAt: 1 }, (next) => { saved.push(next); });
  const controller = new AbortController();
  const refresh = Promise.withResolvers();
  const urls = [];
  t.mock.method(globalThis, "fetch", async (url) => {
    urls.push(url);
    if (url.endsWith("/auth/refresh")) return refresh.promise;
    return Response.json({ items: [] });
  });
  const request = api.iceServers("id", controller.signal);
  const hosts = api.hosts();
  controller.abort();
  await assert.rejects(request, { name: "AbortError" });
  refresh.resolve(Response.json(tokens));
  assert.deepEqual(await hosts, []);
  assert.deepEqual(saved, [tokens]);
  assert.deepEqual(urls, [`${server}/api/v1/auth/refresh`, `${server}/api/v1/devices`]);
});
