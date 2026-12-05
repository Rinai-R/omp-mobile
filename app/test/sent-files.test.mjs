import assert from "node:assert/strict";
import { test } from "node:test";
import { SEND_TOOL, isImageFile, sentFileOf } from "../src/files.ts";
import { galleryOf, partKey, sentKey } from "../src/gallery.ts";
import { snapshotItems, applyEvent } from "../src/messages.ts";
import { layoutRows } from "../src/rows.ts";

const user = (id, text) => ({ kind: "message", id, role: "user", text });
const reply = (id, text) => ({ kind: "message", id, role: "assistant", text });
const tool = (id, name, args, extra = {}) => ({ kind: "tool", id, name, args, status: "done", ...extra });
const sentFile = { path: "/Users/me/shots/login.png", name: "login.png", size: 2048, caption: "the login page" };
const send = (id, extra = {}) => tool(id, SEND_TOOL, { path: "shots/login.png" }, { result: { content: [{ type: "text", text: "Sent" }], details: { sentFile } }, ...extra });

test("only a send_to_phone call becomes a file in the chat, at its own place in the turn", () => {
  const rows = layoutRows([
    user("u1", "Write the report and send me the screenshot"),
    tool("t1", "write", { path: "report.md" }),
    tool("t2", "edit", { input: "[src/a.ts#ABCD]\n" }),
    send("t3"),
    tool("t4", "bash", { command: "ls" }),
    reply("r1", "Wrote report.md and src/a.ts; sent login.png."),
  ]);
  assert.deepEqual(
    rows.map((row) => `${row.kind}:${row.id}`),
    ["user:u1", "turn:turn:u1", "activity:act:t1", "sent:sent:t3", "activity:act:t4", "reply:r1", "tail:tail:turn:u1"],
    "the send splits the work around it; writes and names in the reply make no file row",
  );
  const sent = rows.find((row) => row.kind === "sent");
  assert.equal(sent.tool.id, "t3");
  assert.equal(sent.turn, "turn:u1");
  assert.equal(rows[1].members, 2, "folding the turn hides its work, not what was sent");
  assert.equal("written" in rows.at(-1), false, "the tail offers no files");
});

test("a send still running, or refused, keeps its place as a sent row", () => {
  const running = layoutRows([user("u1", "send it"), send("t1", { status: "running", result: undefined })]);
  assert.deepEqual(running.map((row) => row.kind), ["user", "turn", "sent"]);
  const failed = layoutRows([user("u1", "send it"), send("t1", { status: "error", isError: true, result: { content: [{ type: "text", text: "secret" }] } })]);
  assert.deepEqual(failed.map((row) => row.kind), ["user", "turn", "sent"]);
});

test("the sent file is read from the result's details: live, and from a reopened chat", () => {
  assert.deepEqual(sentFileOf(send("t1")), sentFile);
  assert.equal(sentFileOf(send("t1", { status: "running", result: undefined })), undefined);
  assert.equal(sentFileOf(send("t1", { status: "error", isError: true })), undefined, "a refused send names no file");
  assert.equal(sentFileOf(tool("t1", "write", { path: "/a.png" }, { result: { details: { sentFile } } })), undefined, "only send_to_phone sends");
  assert.equal(sentFileOf(send("t1", { result: { details: { sentFile: { ...sentFile, path: "shots/login.png" } } } })), undefined, "a path the daemon cannot serve");
  assert.equal("size" in sentFileOf(send("t1", { result: { details: { sentFile: { path: "/a/b.pdf", size: -1 } } } })), false, "no size it cannot have");
  assert.deepEqual(sentFileOf(send("t1", { result: { details: { sentFile: { path: "/a/b.pdf" } } } })), { path: "/a/b.pdf", name: "b.pdf" });

  const stored = snapshotItems([
    { role: "user", content: "send it", timestamp: 1 },
    { role: "assistant", timestamp: 2, content: [{ type: "toolCall", id: "c1", name: SEND_TOOL, arguments: { path: "shots/login.png" } }] },
    { role: "toolResult", timestamp: 3, toolCallId: "c1", toolName: SEND_TOOL, isError: false, content: [{ type: "text", text: "Sent" }], details: { sentFile } },
  ]);
  const call = stored.find((item) => item.kind === "tool");
  assert.deepEqual(sentFileOf(call), sentFile);

  const live = applyEvent(
    applyEvent([], { type: "tool_execution_start", toolCallId: "c2", toolName: SEND_TOOL, args: { path: "a.pdf" } }),
    { type: "tool_execution_end", toolCallId: "c2", isError: false, result: { content: [{ type: "text", text: "Sent" }], details: { sentFile: { path: "/w/a.pdf", name: "a.pdf", size: 3 } } } },
  );
  assert.deepEqual(sentFileOf(live.find((item) => item.kind === "tool")), { path: "/w/a.pdf", name: "a.pdf", size: 3 });
});

test("images preview inline; anything else is a file card", () => {
  for (const name of ["a.png", "b.JPG", "c.jpeg", "d.webp", "e.gif"]) assert.equal(isImageFile(name), true, name);
  for (const name of ["report.pdf", "icon.svg", "notes.md", "png", "archive.png.zip"]) assert.equal(isImageFile(name), false, name);
});

test("the viewer swipes through every picture of the chat in order: the user's, the replies', the steps' and the sent ones", () => {
  const png = { data: "blob:sha256:" + "a".repeat(64), mimeType: "image/png" };
  const shot = { data: "blob:sha256:" + "b".repeat(64) };
  const rows = layoutRows([
    { ...user("u1", "look"), images: [png] },
    tool("t1", "browser", {}, { images: [shot] }),
    send("t2"),
    tool("t3", SEND_TOOL, { path: "a.pdf" }, { result: { details: { sentFile: { path: "/w/a.pdf", name: "a.pdf" } } } }),
    { ...reply("r1", "here"), images: [png] },
  ]);
  assert.deepEqual(
    galleryOf(rows).map((item) => item.key),
    [partKey(png), partKey(shot), sentKey(sentFile.path)],
    "a PDF is not a picture; the same picture twice is one page",
  );
});
