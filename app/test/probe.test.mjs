import assert from "node:assert/strict";
import { afterEach, describe, it } from "node:test";
import { linkText, probeMachine, reasonText, summaryOf } from "../src/probe.ts";

const MACHINE = { url: "http://100.64.0.1:7390", token: "secret" };
const HELLO = { name: "studio", os: "darwin", version: "0.1.0", protocol: 1, sessionCount: 2, cwd: "/work" };
const realFetch = globalThis.fetch;

function reply(status, body) {
  return new Response(typeof body === "string" ? body : JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

/** Stub fetch with one handler per path; records each call. */
function stub(routes) {
  const calls = [];
  globalThis.fetch = async (input, init = {}) => {
    const url = new URL(String(input));
    calls.push({ path: url.pathname, init });
    const route = routes[url.pathname];
    if (route === undefined) throw new Error(`unexpected ${url.pathname}`);
    return route(init);
  };
  return calls;
}

afterEach(() => {
  globalThis.fetch = realFetch;
});

describe("probeMachine", () => {
  it("is online with the session count, the running ones and the hello's name", async () => {
    let clock = 1_000;
    const calls = stub({
      "/hello": () => {
        clock += 34;
        return reply(200, HELLO);
      },
      "/sessions": () =>
        reply(200, {
          sessions: [
            { id: "a", status: "streaming" },
            { id: "b", status: "idle" },
          ],
        }),
    });
    const probe = await probeMachine(MACHINE, { now: () => clock });
    assert.deepEqual(probe, {
      state: "online",
      latencyMs: 34,
      sessionCount: 2,
      running: 1,
      waiting: [],
      name: "studio",
      version: "0.1.0",
    });
    assert.deepEqual(
      calls.map((call) => call.path),
      ["/hello", "/sessions"],
    );
    assert.equal(calls[1].init.headers.authorization, "Bearer secret");
  });

  it("keeps a single link per waiting session, including blocked terminals without a structured request", async () => {
    const terminal = { id: "terminal", title: "Review", waiting: 1, status: "idle" };
    const asking = { id: "ask", title: "Build", waiting: 2, status: "streaming" };
    stub({
      "/hello": () => reply(200, HELLO),
      "/sessions": () => reply(200, { sessions: [terminal, { id: "other", waiting: 0 }, asking] }),
    });
    const result = await probeMachine(MACHINE);
    assert.deepEqual(result.waiting, [terminal, asking]);
    assert.equal(result.running, 1);
  });

  it("is a timeout when fetch rejects with an AbortError", async () => {
    stub({
      "/hello": () => {
        throw new DOMException("The operation was aborted.", "AbortError");
      },
    });
    assert.deepEqual(await probeMachine(MACHINE), { state: "unreachable", reason: "timeout" });
  });

  it("aborts a hello that never answers after the timeout", async () => {
    stub({
      "/hello": (init) =>
        new Promise((_resolve, reject) => {
          init.signal.addEventListener("abort", () => reject(new Error("aborted by signal")));
        }),
    });
    const started = Date.now();
    assert.deepEqual(await probeMachine(MACHINE, { timeoutMs: 30 }), { state: "unreachable", reason: "timeout" });
    assert.ok(Date.now() - started < 2_000);
  });

  it("is unauthorized when /sessions answers 401", async () => {
    stub({ "/hello": () => reply(200, HELLO), "/sessions": () => reply(401, { error: "unauthorized" }) });
    assert.deepEqual(await probeMachine(MACHINE), { state: "unreachable", reason: "unauthorized" });
  });

  it("is not-omp when /hello answers another shape or protocol", async () => {
    for (const body of [{ hello: "world" }, { ...HELLO, protocol: 2 }, "<html>nginx</html>"]) {
      const calls = stub({ "/hello": () => reply(200, body), "/sessions": () => reply(200, { sessions: [] }) });
      assert.deepEqual(await probeMachine(MACHINE), { state: "unreachable", reason: "not-omp" }, JSON.stringify(body));
      // The token is not sent to something that is not the daemon.
      assert.equal(calls.length, 1);
    }
  });

  it("is not-omp when /hello is not 200", async () => {
    stub({ "/hello": () => reply(404, "not found") });
    assert.deepEqual(await probeMachine(MACHINE), { state: "unreachable", reason: "not-omp" });
  });

  it("is network when fetch throws otherwise", async () => {
    stub({
      "/hello": () => {
        throw new TypeError("Network request failed");
      },
    });
    assert.deepEqual(await probeMachine(MACHINE), { state: "unreachable", reason: "network" });
  });
});

describe("summaryOf", () => {
  const NOW = 10 * 60 * 60_000;
  const online = { state: "online", latencyMs: 34, sessionCount: 2, running: 0, name: "s", version: "0.1.0" };

  it("says Checking… before the first probe", () => {
    assert.deepEqual(summaryOf(undefined, NOW - 1_000, NOW), { dot: "checking", text: "Checking…" });
  });

  it("names the link and the sessions when online", () => {
    assert.deepEqual(summaryOf(online, NOW, NOW), { dot: "online", text: "Tailscale · 2 sessions" });
    assert.equal(summaryOf({ ...online, sessionCount: 1 }, undefined, NOW).text, "Tailscale · 1 session");
    assert.equal(summaryOf({ ...online, sessionCount: 0 }, undefined, NOW).text, "Tailscale · no sessions");
  });

  it("uses the negotiated path for a paired computer after each probe", () => {
    const machine = { url: "https://relay.example#host", relay: { serverUrl: "https://relay.example", hostDeviceId: "host" } };
    for (const mode of ["LAN", "P2P", "Relay"]) {
      assert.equal(summaryOf({ ...online, mode }, NOW, NOW, machine).text.split(" · ")[0], mode);
    }
  });

  it("prefers running sessions over the count", () => {
    assert.equal(summaryOf({ ...online, running: 1 }, undefined, NOW).text, "Tailscale · 1 running");
  });

  it("says why it is unreachable and when it was last seen", () => {
    const down = { state: "unreachable", reason: "timeout" };
    assert.deepEqual(summaryOf(down, NOW - 5 * 60_000, NOW), { dot: "down", text: "No reply · seen 5 min ago" });
    assert.equal(summaryOf(down, NOW - 10_000, NOW).text, "No reply · seen just now");
    assert.equal(summaryOf(down, NOW - 3 * 60 * 60_000, NOW).text, "No reply · seen 3 h ago");
    assert.equal(summaryOf({ state: "unreachable", reason: "network" }, undefined, NOW).text, "Can't connect");
  });

  it("has a word for every reason", () => {
    assert.equal(reasonText("timeout"), "No reply");
    assert.equal(reasonText("unauthorized"), "Token rejected");
    assert.equal(reasonText("not-omp"), "Not omp-mobile");
    assert.equal(reasonText("network"), "Can't connect");
  });

  it("gives the sheet's link line", () => {
    assert.equal(linkText(online), "Online · 34 ms");
    assert.equal(linkText({ state: "unreachable", reason: "timeout" }), "Unreachable: No reply");
    assert.equal(linkText(undefined), "Checking…");
  });
});

describe("one /sessions request at a time", () => {
  it("a probe and the home's list asked at once share one request", async () => {
    const { fetchSessions } = await import("../src/sessionsFetch.ts");
    let release;
    const calls = stub({
      "/hello": () => reply(200, HELLO),
      "/sessions": () => new Promise((resolve) => (release = () => resolve(reply(200, { sessions: [{ id: "a", status: "idle" }] })))),
    });
    const probe = probeMachine(MACHINE);
    const list = (async () => {
      while (release === undefined) await new Promise((wait) => setTimeout(wait, 1));
      return fetchSessions(MACHINE);
    })();
    while (release === undefined) await new Promise((wait) => setTimeout(wait, 1));
    await new Promise((wait) => setTimeout(wait, 5));
    release();
    assert.equal((await probe).state, "online");
    assert.equal(JSON.parse((await list).text).sessions.length, 1);
    assert.equal(calls.filter((call) => call.path === "/sessions").length, 1);
    // Settled: the next one asks again.
    release = undefined;
    const again = fetchSessions(MACHINE);
    while (release === undefined) await new Promise((wait) => setTimeout(wait, 1));
    release();
    await again;
    assert.equal(calls.filter((call) => call.path === "/sessions").length, 2);
  });
});

describe("linkName", () => {
  it("calls a tailnet address Tailscale and any other address LAN", async () => {
    const { linkName } = await import("../src/probe.ts");
    assert.equal(linkName({ url: "http://100.68.127.23:7390" }), "Tailscale");
    assert.equal(linkName({ url: "http://box.tail1234.ts.net:7390" }), "Tailscale");
    assert.equal(linkName({ url: "http://10.0.2.2:7395" }), "LAN", "the emulator's host");
    assert.equal(linkName({ url: "http://192.168.1.20:7390" }), "LAN");
    assert.equal(linkName(undefined), "Tailscale");
    const online = { state: "online", latencyMs: 3, sessionCount: 2, running: 0, name: "a", version: "1" };
    assert.equal(summaryOf(online, undefined, 0, { url: "http://10.0.2.2:7395" }).text, "LAN · 2 sessions");
  });
});
