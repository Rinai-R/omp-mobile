import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { test } from "node:test";

const store = new Map();
globalThis.__draftStore = store;
globalThis.__appStateListeners = [];
const storageModule =
  "data:text/javascript," +
  encodeURIComponent(`
    const s = globalThis.__draftStore;
    export default {
      getAllKeys: async () => [...s.keys()],
      multiGet: async (keys) => keys.map((key) => [key, s.get(key) ?? null]),
      multiSet: async (pairs) => { for (const [key, value] of pairs) s.set(key, value); },
      multiRemove: async (keys) => { for (const key of keys) s.delete(key); },
    };
  `);
const rnModule =
  "data:text/javascript," +
  encodeURIComponent(`
    export const AppState = { addEventListener: (_type, listener) => { globalThis.__appStateListeners.push(listener); return { remove() {} }; } };
  `);
registerHooks({
  resolve(specifier, context, next) {
    if (specifier === "@react-native-async-storage/async-storage") return { url: storageModule, shortCircuit: true };
    if (specifier === "react-native") return { url: rnModule, shortCircuit: true };
    return next(specifier, context);
  },
});

const PREFIX = "omp-mobile.draft.";
store.set(`${PREFIX}composer:m1:s1`, JSON.stringify({ value: "half a sentence", at: Date.now() }));
store.set(`${PREFIX}composer:m1:old`, JSON.stringify({ value: "from last month", at: Date.now() - 30 * 24 * 60 * 60_000 }));
store.set(`${PREFIX}composer:m1:bad`, "{not json");

const { clearDrafts, draftKeys, loadDrafts, readDraft, writeDraft } = await import("../src/drafts.ts");

function background() {
  for (const listener of globalThis.__appStateListeners) listener("background");
}

test("a draft saved before the app was killed comes back; stale or broken ones are dropped", async () => {
  await loadDrafts();
  assert.equal(readDraft(draftKeys.composer("m1", "s1")), "half a sentence");
  assert.equal(readDraft(draftKeys.composer("m1", "old")), "");
  assert.equal(store.has(`${PREFIX}composer:m1:old`), false);
  assert.equal(store.has(`${PREFIX}composer:m1:bad`), false);
});

test("what is typed outlives the field, and reaches the disk when the app leaves the foreground", () => {
  writeDraft(draftKeys.composer("m1", "s2"), "draft in s2");
  // The chat screen is gone; a new one for the same session reads it back.
  assert.equal(readDraft(draftKeys.composer("m1", "s2")), "draft in s2");
  assert.equal(readDraft(draftKeys.composer("m1", "s3")), "");
  background();
  assert.equal(JSON.parse(store.get(`${PREFIX}composer:m1:s2`)).value, "draft in s2");
});

test("fields that can hold a secret are kept in memory only", () => {
  writeDraft(draftKeys.directAddress, "http://100.64.0.1:7395", false);
  background();
  assert.equal(readDraft(draftKeys.directAddress), "http://100.64.0.1:7395");
  assert.equal(store.has(`${PREFIX}${draftKeys.directAddress}`), false);
});

test("sending (an empty draft) and closing a session or removing a computer drop its drafts", () => {
  writeDraft(draftKeys.composer("m1", "s2"), "");
  background();
  assert.equal(store.has(`${PREFIX}composer:m1:s2`), false);

  writeDraft(draftKeys.composer("m2", "a"), "one");
  writeDraft(draftKeys.newSession("m2"), "~/code");
  writeDraft(draftKeys.composer("m3", "a"), "other computer");
  // On disk already (the app went to the background since): clearing must remove it there too.
  background();
  assert.equal(store.has(`${PREFIX}composer:m2:a`), true);
  for (const prefix of draftKeys.machine("m2")) clearDrafts(prefix);
  assert.equal(readDraft(draftKeys.composer("m2", "a")), "");
  assert.equal(readDraft(draftKeys.newSession("m2")), "");
  assert.equal(store.has(`${PREFIX}composer:m2:a`), false);
  assert.equal(readDraft(draftKeys.composer("m3", "a")), "other computer");
});

test("a field typed into before the saved drafts arrive keeps what was typed", async () => {
  store.set(`${PREFIX}composer:m9:s9`, JSON.stringify({ value: "saved earlier", at: Date.now() }));
  store.set(`${PREFIX}composer:m9:s8`, JSON.stringify({ value: "saved too", at: Date.now() }));
  // A fresh copy of the module: the app just started and has not read the disk yet.
  const fresh = await import("../src/drafts.ts?typed-first");
  fresh.writeDraft(fresh.draftKeys.composer("m9", "s9"), "typed while loading");
  await fresh.loadDrafts();
  assert.equal(fresh.readDraft(fresh.draftKeys.composer("m9", "s9")), "typed while loading");
  assert.equal(fresh.readDraft(fresh.draftKeys.composer("m9", "s8")), "saved too");
});
