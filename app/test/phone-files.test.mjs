import assert from "node:assert/strict";
import { test } from "node:test";
import { applyEvent, localUserMessage, snapshotItems } from "../src/messages.ts";
import { FILES_HEADER, splitPhoneFiles } from "../src/phoneFiles.ts";
import { decodedBytes, knownSize, MAX_FILE_BYTES, tooLarge, unreadableFiles, uploadFile } from "../src/uploads.ts";

const note = (paths) => [FILES_HEADER, ...paths.map(([path, size, type]) => `- ${path} (${size} bytes, ${type})`)].join("\n");
const pdf = ["/Users/me/.omp-mobile/uploads/s1/20261205-143000-季度 报告.pdf", 2_400_000, "application/pdf"];
const docx = ["/Users/me/.omp-mobile/uploads/s1/20261205-143000-spec (v2).docx", 18_000, "application/vnd.openxmlformats-officedocument.wordprocessingml.document"];

test("a user message's file note shows as file cards, not as text", () => {
  const text = `compare these\n\n${note([pdf, docx])}`;
  assert.deepEqual(splitPhoneFiles(text), {
    text: "compare these",
    files: [
      { path: pdf[0], name: "季度 报告.pdf", size: pdf[1], mimeType: pdf[2] },
      { path: docx[0], name: "spec (v2).docx", size: docx[1], mimeType: docx[2] },
    ],
  });
  const [only] = snapshotItems([{ role: "user", content: [{ type: "text", text: note([pdf]) }], timestamp: 1 }]);
  assert.equal(only.text, "", "a message of only files is kept, with no text bubble");
  assert.equal(only.files[0].name, "季度 报告.pdf");
  // An assistant quoting the header is text, and so is a note that does not read as the daemon writes it.
  const [reply] = snapshotItems([{ role: "assistant", content: [{ type: "text", text }], timestamp: 2 }]);
  assert.equal(reply.text, text);
  assert.equal(reply.files, undefined);
  assert.deepEqual(splitPhoneFiles(`${FILES_HEADER}\nsee the files above`), { text: `${FILES_HEADER}\nsee the files above`, files: undefined });
});

test("the message shown on send takes OMP's copy, files and all, in its place", () => {
  const sent = localUserMessage("compare these", undefined, [{ name: "季度 报告.pdf", size: pdf[1], mimeType: pdf[2] }]);
  assert.equal(sent.files.length, 1);
  const echo = { role: "user", content: [{ type: "text", text: `compare these\n\n${note([pdf])}` }] };
  let items = applyEvent([sent], { type: "message_start", message: echo });
  assert.equal(items.length, 1, "not shown twice");
  assert.equal(items[0].id, sent.id);
  assert.equal(items[0].files[0].path, pdf[0], "OMP's copy says where it was saved");
  items = applyEvent(items, { type: "message_end", message: echo });
  assert.deepEqual(items.map((item) => [item.text, item.files?.length, item.local]), [["compare these", 1, undefined]]);
  // Only files, no text: the echo still takes the local copy's place.
  const bare = localUserMessage("", undefined, [{ name: "spec (v2).docx", size: docx[1], mimeType: docx[2] }]);
  const bareEcho = { role: "user", content: [{ type: "text", text: note([docx]) }] };
  assert.deepEqual(applyEvent([bare], { type: "message_end", message: bareEcho }).map((item) => [item.text, item.files?.[0].name, item.local]), [["", "spec (v2).docx", undefined]]);
});

test("files over the limit are named before anything is sent", () => {
  assert.equal(tooLarge([{ name: "a.pdf", size: MAX_FILE_BYTES, mimeType: "application/pdf" }]), undefined, "the limit itself is fine");
  const message = tooLarge([
    { name: "video.mp4", size: MAX_FILE_BYTES + 1, mimeType: "video/mp4" },
    { name: "ok.txt", size: 3, mimeType: "text/plain" },
    { name: "dump.zip", size: 2 * MAX_FILE_BYTES, mimeType: "application/zip" },
  ]);
  assert.match(message, /^video\.mp4, dump\.zip: larger than 100 MB/);
  assert.equal(decodedBytes(Buffer.from("abcd").toString("base64")), 4);
  assert.equal(decodedBytes(Buffer.from("abcde").toString("base64")), 5);
  assert.equal(decodedBytes(Buffer.from("abcdef").toString("base64")), 6);
});

/** A daemon's upload API as fetch sees it, recording what was asked. */
function fakeDaemon({ failPart } = {}) {
  const calls = [];
  const received = [];
  globalThis.fetch = async (url, init = {}) => {
    const path = new URL(url).pathname;
    const body = init.body === undefined ? undefined : JSON.parse(init.body);
    calls.push([init.method, path, body]);
    const answer = (status, data) => ({ status, ok: status < 300, text: async () => JSON.stringify(data), json: async () => data });
    if (init.method === "POST" && path === "/sessions/s1/uploads") return answer(201, { id: "u1", chunkBytes: 4 });
    if (init.method === "POST" && path === "/sessions/s1/uploads/u1") {
      if (failPart !== undefined && body.offset === failPart) return answer(409, { error: `expected offset ${body.offset - 1}` });
      received.push(Buffer.from(body.data, "base64"));
      return answer(200, { received: Buffer.concat(received).length });
    }
    if (init.method === "DELETE") return answer(200, { ok: true });
    return answer(404, { error: "not found" });
  };
  return { calls, received };
}

test("a file goes to the computer in parts of the size it asks for, in order", async (t) => {
  const realFetch = globalThis.fetch;
  t.after(() => {
    globalThis.fetch = realFetch;
  });
  const machine = { url: "http://100.64.0.1:7395", token: "t" };
  const bytes = Buffer.from("0123456789");
  const read = async (position, length) => bytes.subarray(position, position + length).toString("base64");

  const ok = fakeDaemon();
  const progress = [];
  const id = await uploadFile(machine, "s1", { name: "n.txt", size: bytes.length, mimeType: "text/plain" }, read, (value) => progress.push(value));
  assert.equal(id, "u1");
  assert.deepEqual(ok.calls[0], ["POST", "/sessions/s1/uploads", { name: "n.txt", size: 10, mimeType: "text/plain" }]);
  assert.deepEqual(ok.calls.slice(1).map((call) => call[2].offset), [0, 4, 8]);
  assert.equal(Buffer.concat(ok.received).toString(), "0123456789");
  assert.deepEqual(progress, [4, 8, 10]);

  // Refused half-way: the error says why, and what was sent is removed there.
  const refused = fakeDaemon({ failPart: 4 });
  await assert.rejects(uploadFile(machine, "s1", { name: "n.txt", size: 10, mimeType: "text/plain" }, read, () => undefined), /expected offset 3/);
  await new Promise((resolveWait) => setTimeout(resolveWait, 0));
  assert.deepEqual(refused.calls.at(-1).slice(0, 2), ["DELETE", "/sessions/s1/uploads/u1"]);

  // The file got shorter since it was picked: not sent as if whole.
  fakeDaemon();
  await assert.rejects(uploadFile(machine, "s1", { name: "n.txt", size: 20, mimeType: "text/plain" }, read, () => undefined), /changed while it was being sent/);

  // A daemon that answers the start with no upload id: nothing is read or sent.
  globalThis.fetch = async () => ({ status: 201, ok: true, text: async () => "{}" });
  let reads = 0;
  await assert.rejects(
    uploadFile(machine, "s1", { name: "n.txt", size: 10, mimeType: "text/plain" }, async () => ((reads += 1), ""), () => undefined),
    /did not start the upload/,
  );
  assert.equal(reads, 0);

  // Removed from the message while it uploads: no more parts, and what was sent is removed there.
  const stopped = fakeDaemon();
  const controller = new AbortController();
  await assert.rejects(
    uploadFile(machine, "s1", { name: "n.txt", size: 10, mimeType: "text/plain" }, read, (value) => value >= 4 && controller.abort(), controller.signal),
    /cancelled|abort/i,
  );
  await new Promise((resolveWait) => setTimeout(resolveWait, 0));
  assert.deepEqual(stopped.calls.filter((call) => call[1] === "/sessions/s1/uploads/u1").map((call) => call[0]), ["POST", "DELETE"]);
});

test("a file whose size the phone cannot read is not attached, and the phone says so", () => {
  assert.equal(knownSize(1234, undefined), 1234, "the picker's size");
  assert.equal(knownSize(0, undefined), 0, "a real empty file goes");
  assert.equal(knownSize(undefined, { exists: true, size: 99 }), 99, "else the file system's");
  assert.equal(knownSize(undefined, { exists: false }), undefined);
  assert.equal(knownSize(undefined, { exists: true }), undefined);
  assert.equal(knownSize(undefined, undefined), undefined, "the file system could not tell: not sent as 0 bytes");
  assert.equal(unreadableFiles([]), undefined);
  assert.match(unreadableFiles(["a.pdf", "b.zip"]), /^a\.pdf, b\.zip: the phone could not read its size/);
});
