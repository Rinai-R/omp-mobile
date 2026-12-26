import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmdirSync, rmSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, join } from "node:path";
import { alive } from "./state.mjs";

const HOUR = 3_600_000;
const INTERVAL = { once: 0, hourly: HOUR, daily: 24 * HOUR, weekly: 168 * HOUR };
const MAX_JOBS = 32;
const UUID = /^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/;

function problem(status, message) {
  return Object.assign(new Error(message), { status });
}

function valid(job) {
  return typeof job?.id === "string" && UUID.test(job.id) &&
    typeof job.prompt === "string" && job.prompt.trim() !== "" && job.prompt.length <= 4096 &&
    typeof job.cwd === "string" && isAbsolute(job.cwd) && job.cwd.length <= 4096 && !job.cwd.includes("\0") &&
    Number.isSafeInteger(job.at) && job.at > 0 && job.at < 8_640_000_000_000_000 &&
    typeof job.repeat === "string" && Object.hasOwn(INTERVAL, job.repeat);
}

/** Fixed durations, anchored to the user's first instant. Never queue missed occurrences. */
function after(job, now) {
  if (job.at > now) return job.at;
  const step = INTERVAL[job.repeat];
  return step === 0 ? null : job.at + (Math.floor((now - job.at) / step) + 1) * step;
}

/** One scheduler per registry, even if a second daemon listens on another port. */
export class AutomationScheduler {
  constructor({ file, createSession, attention, log, now = Date.now }) {
    this.file = file;
    this.lock = `${file}.lock`;
    this.createSession = createSession;
    this.attention = attention;
    this.log = log;
    this.now = now;
    this.jobs = [];
    this.active = false;
  }

  start() {
    if (this.active) return;
    try {
      mkdirSync(dirname(this.file), { recursive: true, mode: 0o700 });
      try {
        // Reclaim only a dead owner's marker. Concurrent starters cannot
        // accidentally unlink a new owner's lock while cleaning up the old.
        const [owner] = readdirSync(this.lock);
        if (owner !== undefined) {
          const pid = Number(owner);
          if (!Number.isSafeInteger(pid) || pid <= 0 || alive(pid)) throw new Error("automation registry in use");
          unlinkSync(join(this.lock, owner));
        }
        rmdirSync(this.lock);
      } catch (error) {
        if (error.code !== "ENOENT") throw error;
      }
      // Publish a populated directory atomically. A concurrent winner's
      // nonempty directory cannot be replaced by rename.
      const candidate = mkdtempSync(`${this.lock}.`);
      try {
        writeFileSync(join(candidate, String(process.pid)), "", { mode: 0o600, flag: "wx" });
        renameSync(candidate, this.lock);
      } catch (error) {
        rmSync(candidate, { recursive: true, force: true });
        throw error;
      }
      this.active = true;
      let jobs;
      try {
        jobs = JSON.parse(readFileSync(this.file, "utf8"));
      } catch (error) {
        if (error.code === "ENOENT") return;
        throw error;
      }
      if (!Array.isArray(jobs) || jobs.length > MAX_JOBS || new Set(jobs.map((job) => job.id)).size !== jobs.length) throw new Error();
      const now = this.now();
      let changed = false;
      for (const job of jobs) {
        if (!valid(job) || (job.nextAt !== null && (!Number.isSafeInteger(job.nextAt) || job.nextAt < job.at ||
          (job.nextAt !== job.at && (job.nextAt - job.at) % INTERVAL[job.repeat] !== 0)))) throw new Error();
        if (job.last?.status === "running") {
          job.last.status = "interrupted";
          changed = true;
        }
        if (job.nextAt !== null && job.nextAt <= now) {
          if (!job.last) job.last = { at: job.nextAt, status: "missed" };
          job.nextAt = after(job, now);
          changed = true;
        }
      }
      this.jobs = jobs;
      if (changed) this.#save();
      this.#arm();
    } catch {
      this.stop();
      this.log("Automations unavailable. Check the schedule file and whether another daemon owns the registry.");
    }
  }

  stop() {
    clearTimeout(this.timer);
    if (!this.active) return;
    this.active = false;
    try {
      unlinkSync(join(this.lock, String(process.pid)));
      rmdirSync(this.lock);
    } catch {
      this.log("Could not release the automation registry lock.");
    }
  }

  list() {
    if (!this.active) throw problem(503, "automation registry unavailable");
    return this.jobs;
  }

  create(body) {
    const jobs = this.list();
    if (!valid(body) || body.confirmed !== true) throw problem(400, "invalid or unconfirmed schedule");
    const { id, prompt, cwd, at, repeat } = body;
    const existing = jobs.find((job) => job.id === id);
    // A lost HTTP response must not turn a retry into a second automation.
    if (existing) {
      if (existing.at === at && existing.prompt === prompt && existing.cwd === cwd && existing.repeat === repeat) return;
      throw problem(409, "schedule id in use");
    }
    if (jobs.length >= MAX_JOBS) throw problem(409, "automation limit reached");
    if (at <= this.now()) throw problem(400, "schedule must be in the future");
    if (!statSync(cwd, { throwIfNoEntry: false })?.isDirectory()) throw problem(400, "cwd is not a directory");
    jobs.unshift({ id, prompt, cwd, at, repeat, nextAt: at });
    this.#save();
    this.#arm();
  }

  setEnabled(id, body) {
    const job = this.list().find((item) => item.id === id);
    if (!job) throw problem(404, "automation not found");
    if (job.repeat === "once" || typeof body?.enabled !== "boolean" || (body.enabled && body.confirmed !== true)) {
      throw problem(400, "expected a confirmed repeat schedule");
    }
    if ((job.nextAt !== null) === body.enabled) return;
    job.nextAt = body.enabled ? after(job, Math.max(this.now(), job.last?.at ?? 0)) : null;
    this.#save();
    this.#arm();
  }

  remove(id) {
    this.jobs = this.list().filter((job) => job.id !== id);
    this.#save();
    this.#arm();
  }

  #save() {
    const temp = `${this.file}.${randomUUID()}.tmp`;
    try {
      writeFileSync(temp, JSON.stringify(this.jobs), { flag: "wx", mode: 0o600, flush: true });
      renameSync(temp, this.file);
    } catch {
      try { unlinkSync(temp); } catch { /* The temporary file may not exist. */ }
      this.stop();
      throw problem(503, "could not persist automations");
    }
  }

  #arm() {
    clearTimeout(this.timer);
    const first = this.jobs.reduce((next, job) => Math.min(next, job.nextAt ?? Infinity), Infinity);
    if (first === Infinity) return;
    // Recheck wall time after clock changes, including a computer waking from sleep.
    this.timer = setTimeout(() => this.tick(), Math.max(0, Math.min(60_000, first - this.now())));
    this.timer.unref?.();
  }

  tick() {
    if (!this.active) return;
    const now = this.now();
    const due = this.jobs.filter((job) => job.nextAt !== null && job.nextAt <= now);
    const launch = [];
    for (const job of due) {
      const at = job.nextAt;
      job.nextAt = after(job, now);
      if (job.last?.status === "running") continue;
      if (now - at >= 60_000) {
        if (!job.last) job.last = { at, status: "missed" };
        continue;
      }
      job.last = { at: now, status: "running" };
      launch.push(job);
    }
    // Claim every occurrence on disk before starting even one omp. A crash can
    // lose a run but can never cause the same occurrence to run again.
    if (due.length) {
      try { this.#save(); } catch (error) { this.log(error); return; }
    }
    this.#arm();
    for (const job of launch) void this.#run(job);
  }

  async #run(job) {
    const run = job.last;
    let entry;
    let unsubscribe;
    const finish = (status) => {
      unsubscribe?.();
      entry?.rpc.off("closed", closed);
      if (!this.active || !this.jobs.includes(job) || job.last !== run || run.status !== "running") return;
      run.status = status;
      try { this.#save(); } catch (error) { this.log(error); }
    };
    const closed = () => finish("interrupted");
    try {
      entry = await this.createSession(job.cwd);
      if (!this.active || !this.jobs.includes(job)) {
        await entry.close();
        return;
      }
      run.sessionId = entry.id;
      this.#save();
      // Reuse normal approvals, error classification and notifications. An RPC
      // acknowledgement alone does not mean the agent has finished its turn.
      unsubscribe = this.attention.subscribe((frame) => {
        if (frame.sessionId === entry.id && (frame.kind === "done" || frame.kind === "failed")) finish(frame.kind);
      });
      entry.rpc.once("closed", closed);
      await entry.rpc.prompt(job.prompt);
    } catch {
      finish("failed");
    }
  }
}
