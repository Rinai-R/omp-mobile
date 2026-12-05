/**
 * Files a phone sends with a message (`uploads.mjs`): the names they are kept
 * under, never over another file, the note that tells omp where they are, and
 * what is cleared away when.
 */
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { test } from "node:test";
import { promptTitle } from "../src/omp-sessions.mjs";
import { FILES_HEADER, UPLOAD_MAX_AGE_MS, Uploads, cleanName, splitFiles, withFiles } from "../src/uploads.mjs";

const base64 = (text) => Buffer.from(text).toString("base64");

/** A finished upload of `text` named `name` for session `s1`. */
function uploaded(uploads, name, text, sessionId = "s1") {
  const { id } = uploads.open(sessionId, { name, size: Buffer.byteLength(text), mimeType: "text/plain" });
  if (text !== "") uploads.append(sessionId, id, { offset: 0, data: base64(text) });
  return id;
}

test("a name from the phone is one readable file name here", () => {
  assert.equal(cleanName("../../etc/passwd"), "passwd", "only its last segment: no way out of the session's directory");
  assert.equal(cleanName("..\\..\\boot.ini"), "boot.ini");
  assert.equal(cleanName(".."), "file");
  assert.equal(cleanName(".bashrc"), "bashrc", "not a hidden file");
  assert.equal(cleanName("report. "), "report");
  assert.equal(cleanName("季度 报告 v2.docx"), "季度 报告 v2.docx", "letters of any script stay");
  assert.equal(cleanName("a<b>:c|d?.txt"), "a_b__c_d_.txt");
  assert.equal(cleanName("in\u0000voice\n.pdf"), "in_voice_.pdf");
  assert.equal(cleanName("photo\u202Egnp.exe"), "photo_gnp.exe", "no right-to-left override to hide the real extension");
  assert.equal(cleanName(""), "file");
  assert.equal(cleanName(undefined), "file");
  const long = cleanName(`${"长".repeat(200)}.xlsx`);
  assert.ok(Buffer.byteLength(long) <= 200 - "00000000-000000-".length - 3, `${Buffer.byteLength(long)} bytes`);
  assert.ok(long.endsWith(".xlsx") && long.startsWith("长"), "cut from the stem; the extension stays");
});

test("a file is never placed over another one: the same name in the same second gets -2", () => {
  const root = mkdtempSync(join(tmpdir(), "omp-mobile-uploads-"));
  const now = new Date(2026, 11, 5, 14, 30, 0).getTime();
  const uploads = new Uploads(root, { now: () => now });
  mkdirSync(join(root, "s1"), { recursive: true });
  writeFileSync(join(root, "s1", "20261205-143000-data.csv"), "someone else's");
  const first = uploads.claim("s1", [uploaded(uploads, "data.csv", "a,b")]);
  const second = uploads.claim("s1", [uploaded(uploads, "data.csv", "c,d")]);
  assert.deepEqual([basename(first.files[0].path), basename(second.files[0].path)], ["20261205-143000-data-2.csv", "20261205-143000-data-3.csv"]);
  assert.equal(readFileSync(join(root, "s1", "20261205-143000-data.csv"), "utf8"), "someone else's");
  assert.equal(readFileSync(second.files[0].path, "utf8"), "c,d");
  const bare = uploads.claim("s1", [uploaded(uploads, "Makefile", "all:")]);
  assert.equal(basename(bare.files[0].path), "20261205-143000-Makefile");
});

test("a claim names only finished uploads of its own session, each once", () => {
  const uploads = new Uploads(mkdtempSync(join(tmpdir(), "omp-mobile-uploads-")));
  const done = uploaded(uploads, "a.txt", "abc");
  const { id: partial } = uploads.open("s1", { name: "b.txt", size: 10 });
  assert.throws(() => uploads.claim("s1", [partial]), /file 1: still uploading/);
  assert.throws(() => uploads.claim("s2", [done]), /file 1: not uploaded to this session/);
  assert.throws(() => uploads.claim("s1", [done, done]), /listed twice/);
  assert.throws(() => uploads.claim("s1", "abc"), /list of upload ids/);
  assert.throws(() => uploads.claim("s1", [42]), /file 1: not uploaded to this session/, "an id that is not a string matches no upload");
  assert.throws(() => uploads.claim("s1", Array.from({ length: 9 }, (_, index) => `${index}`)), /at most 8 files/);
  assert.deepEqual(uploads.claim("s1", undefined).files, []);
  assert.throws(() => uploads.open("../s1", { name: "x", size: 1 }), /invalid session id/);
  assert.throws(() => uploads.open("s1", { name: "x", size: -1 }), /byte count/);
  assert.throws(() => uploads.append("s1", partial, { offset: 0, data: "not base64!" }), /not base64/);
  assert.throws(() => uploads.append("s1", partial, { offset: 0, data: base64("x".repeat(11)) }), /more data than the file's size/);
  assert.equal(uploads.upload("s1", done).mimeType, "text/plain");
  const { id: odd } = uploads.open("s1", { name: "x", size: 0, mimeType: "evil\ntype/x" });
  assert.equal(uploads.upload("s1", odd).mimeType, "application/octet-stream");
});

test("released, an upload goes again; committed, it is gone", () => {
  const root = mkdtempSync(join(tmpdir(), "omp-mobile-uploads-"));
  const uploads = new Uploads(root);
  const id = uploaded(uploads, "a.txt", "abc");
  const refused = uploads.claim("s1", [id]);
  refused.release();
  assert.equal(existsSync(refused.files[0].path), false, "omp was not told about it: it is not left there");
  const taken = uploads.claim("s1", [id]);
  taken.commit();
  assert.equal(readFileSync(taken.files[0].path, "utf8"), "abc");
  assert.deepEqual(readdirSync(join(root, ".partial")), []);
  assert.throws(() => uploads.claim("s1", [id]), /not uploaded/);
});

test("a cancelled upload's partial goes at once", () => {
  const root = mkdtempSync(join(tmpdir(), "omp-mobile-uploads-"));
  const uploads = new Uploads(root);
  const { id } = uploads.open("s1", { name: "big.bin", size: 10 });
  uploads.append("s1", id, { offset: 0, data: base64("12345") });
  const { partial } = uploads.upload("s1", id);
  assert.equal(existsSync(partial), true);
  assert.throws(() => uploads.cancel("s2", id), /unknown upload/, "only its own session cancels it");
  uploads.cancel("s1", id);
  assert.equal(existsSync(partial), false, "not left on disk until the daemon restarts");
  assert.throws(() => uploads.upload("s1", id), /unknown upload/);
});

test("what phones send is the owner's alone: folders 0700, files 0600", () => {
  const root = join(mkdtempSync(join(tmpdir(), "omp-mobile-uploads-")), "uploads");
  const uploads = new Uploads(root);
  const id = uploaded(uploads, "a.txt", "abc");
  const mode = (path) => statSync(path).mode & 0o777;
  assert.equal(mode(root), 0o700);
  assert.equal(mode(join(root, ".partial")), 0o700);
  assert.equal(mode(uploads.upload("s1", id).partial), 0o600);
  const claimed = uploads.claim("s1", [id]);
  assert.equal(mode(join(root, "s1")), 0o700);
  assert.equal(mode(claimed.files[0].path), 0o600);
});

test("an upload being sent, or sent again after a refusal, gets a fresh hour", () => {
  const root = mkdtempSync(join(tmpdir(), "omp-mobile-uploads-"));
  let now = Date.now();
  const uploads = new Uploads(root, { now: () => now });
  // A slow link: parts keep coming for longer than an hour in all.
  const { id: slow } = uploads.open("s1", { name: "slow.bin", size: 3 });
  for (const [offset, part] of ["a", "b", "c"].entries()) {
    now += 50 * 60_000;
    uploads.expire();
    uploads.append("s1", slow, { offset, data: base64(part) });
  }
  assert.equal(uploads.upload("s1", slow).received, 3, "still there after 150 minutes of sending");
  // Uploaded, then refused with its prompt: the phone may try again for another hour.
  now += 50 * 60_000;
  uploads.claim("s1", [slow]).release();
  now += 50 * 60_000;
  uploads.expire();
  assert.ok(uploads.pending.has(slow));
  now += 11 * 60_000;
  uploads.expire();
  assert.equal(uploads.pending.has(slow), false);
});

test("a claim that cannot place every file leaves none of them placed", () => {
  const root = mkdtempSync(join(tmpdir(), "omp-mobile-uploads-"));
  const uploads = new Uploads(root);
  const first = uploaded(uploads, "a.txt", "abc");
  const second = uploaded(uploads, "b.txt", "def");
  // Its partial vanished (someone cleared the folder): linking it fails after the first was linked.
  rmSync(uploads.upload("s1", second).partial);
  assert.throws(() => uploads.claim("s1", [first, second]), /ENOENT/);
  assert.deepEqual(readdirSync(join(root, "s1")), [], "half a message's files are not left for omp to find");
  assert.ok(uploads.pending.has(first), "the first can still be sent");
});

test("uploads are bounded: parts of at most 1 MiB, at most 32 waiting", () => {
  const uploads = new Uploads(mkdtempSync(join(tmpdir(), "omp-mobile-uploads-")));
  const { id } = uploads.open("s1", { name: "big.bin", size: 3 * 1024 * 1024 });
  assert.throws(() => uploads.append("s1", id, { offset: 0, data: Buffer.alloc(1024 * 1024 + 1).toString("base64") }), /a part is at most 1048576 bytes/);
  assert.equal(uploads.append("s1", id, { offset: 0, data: Buffer.alloc(1024 * 1024).toString("base64") }).received, 1024 * 1024);
  assert.throws(() => uploads.append("s1", id, { offset: 1024 * 1024, data: "" }), /not base64/);
  for (let n = 1; n < 32; n += 1) uploads.open("s1", { name: `f${n}`, size: 1 });
  assert.throws(() => uploads.open("s1", { name: "one too many", size: 1 }), (error) => error.status === 429);
});

test("forgetting a session removes only its own folder, whatever id it is asked for", () => {
  const parent = mkdtempSync(join(tmpdir(), "omp-mobile-uploads-"));
  const root = join(parent, "uploads");
  const uploads = new Uploads(root);
  uploads.claim("s1", [uploaded(uploads, "a.txt", "abc")]).commit();
  uploads.claim("s2", [uploaded(uploads, "b.txt", "def", "s2")]).commit();
  const waiting = uploaded(uploads, "c.txt", "ghi", "s2");
  const mine = uploaded(uploads, "d.txt", "jkl");
  uploads.forget("..");
  uploads.forget("");
  assert.ok(existsSync(join(root, "s1")) && existsSync(join(root, "s2")));
  uploads.forget("s1");
  assert.deepEqual(readdirSync(root).sort(), [".partial", "s2"]);
  assert.deepEqual([uploads.pending.has(waiting), uploads.pending.has(mine)], [true, false], "another session's waiting upload stays");
});

test("unsent uploads expire after an hour; files older than 30 days and old partials go at start", () => {
  const root = mkdtempSync(join(tmpdir(), "omp-mobile-uploads-"));
  let now = Date.now();
  const uploads = new Uploads(root, { now: () => now });
  const idle = uploaded(uploads, "idle.txt", "x");
  now += 61 * 60_000;
  uploads.expire();
  assert.equal(uploads.pending.has(idle), false);
  assert.deepEqual(readdirSync(join(root, ".partial")), []);

  const kept = uploads.claim("s1", [uploaded(uploads, "new.txt", "new")]);
  kept.commit();
  const old = uploads.claim("s2", [uploaded(uploads, "old.txt", "old", "s2")]);
  old.commit();
  const then = (now - UPLOAD_MAX_AGE_MS - 60_000) / 1000;
  utimesSync(old.files[0].path, then, then);
  uploaded(uploads, "left.txt", "partial from a previous run");
  // Not a session's folder (someone put it there): left alone, however old what is in it.
  mkdirSync(join(root, "my notes"));
  writeFileSync(join(root, "my notes", "old.md"), "mine");
  utimesSync(join(root, "my notes", "old.md"), then, then);
  const restarted = new Uploads(root, { now: () => now });
  assert.equal(restarted.prune(), 1);
  assert.equal(existsSync(kept.files[0].path), true);
  assert.equal(existsSync(join(root, "s2")), false, "an emptied session directory goes too");
  assert.equal(existsSync(join(root, ".partial")), false);
  assert.equal(existsSync(join(root, "my notes", "old.md")), true);
});

test("the note omp gets lists each file; a title shows the phone's text, or the file names", () => {
  const files = [
    { path: "/Users/me/.omp-mobile/uploads/s1/20261205-143000-q3 (final).pdf", name: "q3 (final).pdf", size: 1234, mimeType: "application/pdf" },
    { path: "/Users/me/.omp-mobile/uploads/s1/20261205-143000-data.csv", name: "data.csv", size: 0, mimeType: "text/csv" },
  ];
  const note = `${FILES_HEADER}\n- ${files[0].path} (1234 bytes, application/pdf)\n- ${files[1].path} (0 bytes, text/csv)`;
  assert.equal(withFiles("compare these", files), `compare these\n\n${note}`);
  assert.equal(withFiles("  ", files), note);
  assert.equal(withFiles("just text", []), "just text");
  assert.deepEqual(splitFiles(withFiles("compare these", files)), { text: "compare these", files: files.map(({ path, size, mimeType }) => ({ path, size, mimeType })) });
  const odd = `${FILES_HEADER}\nnot a file line`;
  assert.deepEqual(splitFiles(odd), { text: odd, files: [] }, "only a note as the daemon writes it");
  assert.equal(promptTitle([{ type: "text", text: withFiles("compare these", files) }]), "compare these");
  assert.equal(promptTitle(withFiles("", files)), "q3 (final).pdf, data.csv");
  const many = Array.from({ length: 6 }, (_, index) => ({ path: `/u/s1/20261205-143000-quarterly-report-${index}.pdf`, size: 1, mimeType: "application/pdf" }));
  assert.equal(promptTitle(withFiles("", many)).length, 80, "a title is one line of at most 80 characters");
});
