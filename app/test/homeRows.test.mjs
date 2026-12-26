import assert from "node:assert/strict";
import { test } from "node:test";
import { homeRows, homeSessions, sessionPreview } from "../src/homeRows.ts";

const session = (id, extra = {}) => ({
  id, title: `Session ${id}`, cwd: "/w/mobile", origin: "daemon", status: "idle", createdAt: 0, updatedAt: 10, ...extra,
});
const marks = { pinned: new Set(), seen: new Map() };
const confirm = { id: "confirm", method: "confirm", title: "Publish branch?" };
const command = { id: "test", method: "select", title: "Allow tool: bash", message: "Command: npm test" };

test("only the oldest question expands and every other pending session survives local filters", () => {
  const oldest = session("oldest", { waiting: 2, request: confirm, updatedAt: 3 });
  const later = session("later", { waiting: 1, request: command, updatedAt: 4 });
  const legacy = session("legacy", { waiting: 1, updatedAt: 1 });
  const home = homeSessions([later, oldest, legacy, later, session("idle"), session("active", { status: "streaming" })]);
  assert.equal(home.expanded, oldest);
  assert.deepEqual(home.waiting, [legacy, oldest, later]);
  assert.equal(home.running, 1);
  const filtered = homeRows(home, "terminal", "nothing", marks);
  assert.equal(filtered.hasMatches, false);
  assert.deepEqual(filtered.rows.map((row) => row.session), [legacy, later]);
  assert.deepEqual(filtered.rows.map((row) => [row.first, row.last]), [[true, false], [false, true]]);
  assert.equal(homeRows(home, "active", "oldest", marks).hasMatches, true);
  const all = homeRows(home, "all", "", marks).rows;
  assert.deepEqual(all.map((row) => row.key), ["session:legacy", "session:later", "group:running", "session:active", "group:earlier", "session:idle"]);
  assert.equal(homeSessions([legacy, later]).expanded, later);
});

test("count-only daemons keep a waiting group and a single waiting session is not an empty list", () => {
  const blocked = session("terminal", { origin: "omp", waiting: 1, status: "streaming" });
  const home = homeSessions([blocked]);
  assert.equal(home.terminal, 1);
  assert.equal(home.running, 0);
  assert.equal(home.expanded, undefined);
  const { rows, hasMatches } = homeRows(home, "active", "", marks);
  assert.equal(hasMatches, true);
  assert.deepEqual(rows.map((row) => row.key), ["group:waiting", "session:terminal"]);
  const only = homeSessions([session("question", { request: confirm })]);
  assert.deepEqual(homeRows(only, "all", "", marks), { rows: [], hasMatches: true });
});

test("a large group yields individual cells with stable session keys across pinning, completion and search", () => {
  const sessions = Array.from({ length: 300 }, (_, index) => session(String(index), { updatedAt: index + 1 }));
  const home = homeSessions(sessions);
  const { rows } = homeRows(home, "all", "", marks);
  assert.equal(rows.length, 301);
  assert.equal(rows[0].count, 300);
  assert.equal(rows[1].first, true);
  assert.equal(rows[300].last, true);
  assert.equal(new Set(rows.map((row) => row.key)).size, 301);
  const changed = { pinned: new Set(["42"]), seen: new Map([["43", 1]]) };
  const keys = homeRows(home, "all", "", changed).rows.map((row) => row.key);
  assert.deepEqual(keys.slice(0, 5), ["group:pinned", "session:42", "group:done", "session:43", "group:earlier"]);
  const filtered = homeRows(home, "all", "42 MOBILE", changed).rows;
  assert.equal(filtered[1].key, "session:42");
  assert.equal(filtered[1].first && filtered[1].last, true);
});

test("remote hits retain daemon rank and jump timestamps while pending questions stay accessible", () => {
  const question = session("ask", { waiting: 1, request: confirm });
  const other = session("other", { waiting: 1, request: command, updatedAt: 12 });
  const terminal = session("terminal", { origin: "omp", updatedAt: 99 });
  const home = homeSessions([question, other, terminal]);
  for (const results of [null, []]) {
    const { rows, hasMatches } = homeRows(home, "terminal", "no hit", marks, results);
    assert.equal(hasMatches, false);
    assert.deepEqual(rows.map((row) => row.key), ["session:other"]);
  }
  const match = { kind: "message", role: "assistant", timestamp: 123, snippet: "found it" };
  const hits = [{ session: other, match }, { session: terminal, match: { kind: "title" } }];
  const { rows } = homeRows(home, "all", "found", marks, hits);
  assert.deepEqual(rows.map((row) => row.key), ["session:other", "search", "hit:other", "hit:terminal"]);
  assert.equal(rows[2].match, match);
  assert.equal(rows[1].count, 2);
  assert.deepEqual(homeRows(home, "terminal", "found", marks, hits).rows.map((row) => row.key), ["session:other", "search", "hit:terminal"]);
});

test("previews prioritize search snippets and request summaries and omit absent or redundant text", () => {
  const pending = session("ask", { request: command, preview: "Previous message" });
  assert.equal(sessionPreview(pending, "Message hit"), "Message hit");
  assert.equal(sessionPreview(pending), "bash · npm test");
  assert.equal(sessionPreview(session("ask", { request: confirm })), "Publish branch?");
  assert.equal(sessionPreview(session("text", { preview: "  finished\n  running tests " })), "finished running tests");
  assert.equal(sessionPreview(session("md", { preview: "**标题** · `snake_case` [日志](https://example.org)" })), "标题 · snake_case 日志");
  for (const preview of [undefined, "", "   ", "Session A"]) {
    assert.equal(sessionPreview(session("A", { preview })), undefined);
  }
});
