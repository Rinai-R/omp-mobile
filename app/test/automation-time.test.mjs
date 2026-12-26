import assert from "node:assert/strict";
import { test } from "node:test";
import { localMinute, parseLocalMinute, scheduleTime } from "../src/automationTime.ts";

test("schedules accept exact local minutes and reject dates that would silently roll forward", () => {
  const at = new Date(2028, 1, 29, 8, 5).getTime();
  assert.equal(localMinute(at), "2028-02-29 08:05");
  assert.equal(parseLocalMinute(" 2028-02-29 08:05 "), at);
  for (const text of ["", "2027-02-29 08:05", "2028-02-29 24:00", "2028-02-29 10:60", "2028-02-29 08:05Z"]) {
    assert.equal(parseLocalMinute(text), undefined);
  }
});

test("review shows the offset at execution time including DST and fractional-hour zones", () => {
  const original = process.env.TZ;
  try {
    process.env.TZ = "America/New_York";
    assert.equal(parseLocalMinute("2026-03-08 02:30"), undefined);
    assert.equal(scheduleTime(Date.UTC(2026, 10, 1, 5, 30)), "2026-11-01 01:30:00 UTC-04:00");
    assert.equal(scheduleTime(Date.UTC(2026, 10, 1, 6, 30)), "2026-11-01 01:30:00 UTC-05:00");
    process.env.TZ = "Asia/Kathmandu";
    assert.equal(scheduleTime(Date.UTC(2026, 0, 1, 8, 15, 42)), "2026-01-01 14:00:42 UTC+05:45");
  } finally {
    if (original === undefined) delete process.env.TZ;
    else process.env.TZ = original;
  }
});
