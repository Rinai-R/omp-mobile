import assert from "node:assert/strict";
import { test } from "node:test";
import { otherWaitingSessions } from "../src/inbox.ts";

test("waiting sessions are scoped to each paired host and stale account probes never expose actions", () => {
  const machines = [{ id: "a" }, { id: "b", relay: {} }, { id: "c", relay: { account: "work" } }, { id: "d" }];
  const online = (updatedAt) => ({ state: "online", waiting: [{ id: "same", updatedAt }] });
  const probes = new Map([["a", online(2)], ["b", online(1)], ["c", online(0)], ["d", { state: "unreachable" }], ["deleted", online(3)]]);
  const ids = current => otherWaitingSessions(machines, current, probes).map(entry => entry.machine.id);
  assert.deepEqual(ids("a"), ["b"]);
  assert.deepEqual(ids("c"), ["b", "a"]);
  probes.set("b", { state: "relay-online" });
  assert.deepEqual(ids("a"), []);
});
