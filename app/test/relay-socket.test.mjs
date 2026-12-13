import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { test } from "node:test";
import ts from "typescript";
import { installRelayTransport } from "../src/link.ts";

test("a long relay snapshot stays connected while parts arrive and times out when they stop", async (t) => {
  const hosts = "data:text/javascript," + encodeURIComponent(`
    export let receive;
    export const onRelayClose = () => () => {};
    export async function relayConnection() {
      return {
        open(handler) { receive = handler; return { id: 'chat', release() {} }; },
        async call() {}
      };
    }
  `);
  const hooks = registerHooks({
    resolve(specifier, context, next) {
      if (specifier === "./hosts" && context.parentURL.endsWith("/relay/tunnel.ts")) return { url: hosts, shortCircuit: true };
      return next(specifier, context);
    },
    load(url, context, next) {
      if (!url.endsWith("/src/api.ts")) return next(url, context);
      const source = ts.transpileModule(readFileSync(new URL(url), "utf8"), {
        compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 },
      }).outputText;
      return { format: "module", source, shortCircuit: true };
    },
  });
  t.after(() => hooks.deregister());
  const { SessionSocket } = await import("../src/api.ts");
  const { relayTransport } = await import("../src/relay/tunnel.ts");
  const peer = await import(hosts);
  installRelayTransport(relayTransport);
  t.mock.timers.enable({ apis: ["Date", "setInterval", "setTimeout"], now: 1000 });
  const linked = Promise.withResolvers();
  const received = [];
  let closed = 0;
  const session = new SessionSocket({ relay: {} }, "s1", (frame) => received.push(frame), () => {}, () => closed++, () => {}, linked.resolve);
  t.after(() => session.close());
  session.connect();
  session.watchSilence();
  await linked.promise;
  t.mock.timers.tick(40_000);
  peer.receive({ text: '{"type":"snap', more: true });
  t.mock.timers.tick(30_000);
  assert.equal(closed, 0);
  assert.deepEqual(received, []);
  peer.receive({ text: 'shot"}', more: false });
  assert.deepEqual(received, [{ type: "snapshot" }]);
  peer.receive({ text: '{"type":"', more: true });
  t.mock.timers.tick(70_000);
  assert.equal(closed, 1);
});
