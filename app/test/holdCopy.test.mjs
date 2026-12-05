import assert from "node:assert/strict";
import { test } from "node:test";
import { COPY_HOLD_MS, copiesOnRelease } from "../src/holdCopy.ts";

test("a press held still for the long-press time copies on release", () => {
  assert.equal(copiesOnRelease(1_000, 1_000 + COPY_HOLD_MS), true);
  assert.equal(copiesOnRelease(1_000, 1_000 + 3_000), true);
});

test("a tap, or a press let go just before the long-press time, does not copy", () => {
  assert.equal(copiesOnRelease(1_000, 1_000), false);
  assert.equal(copiesOnRelease(1_000, 1_000 + COPY_HOLD_MS - 1), false);
});
