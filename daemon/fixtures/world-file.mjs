/**
 * The world file of the fake `hc` (fake-hc.mjs): written by the test and by
 * the fake's own connections, read by every connection on each call, all in
 * different processes at once. A write replaces the file whole (a new file
 * renamed over it), so a read sees the world before the write or after it,
 * never half of each; JSON cut short would kill the connection that read it
 * (`hc connect exited`).
 */
import { readFileSync, renameSync, writeFileSync } from "node:fs";

export const readWorld = (file) => JSON.parse(readFileSync(file, "utf8"));

export function writeWorld(file, world) {
  // One name per process: writes in one process do not overlap (they are synchronous).
  const next = `${file}.${process.pid}`;
  writeFileSync(next, JSON.stringify(world));
  renameSync(next, file);
}
