import assert from "node:assert/strict";
import { test } from "node:test";
import { modalTop } from "../src/overlays.ts";

test("a screen reader sees only the last opened overlay that is up", () => {
  assert.equal(modalTop([]), undefined);
  assert.equal(modalTop([{ key: "files", modal: true }]), "files");
  // A confirm over a sheet: the confirm.
  assert.equal(modalTop([{ key: "update", modal: true }, { key: "confirm", modal: true }]), "confirm");
});

test("an overlay that is leaving hides nothing: the one under it, or the app, is seen again", () => {
  assert.equal(modalTop([{ key: "update", modal: true }, { key: "confirm", modal: false }]), "update");
  assert.equal(modalTop([{ key: "files", modal: false }]), undefined);
});
