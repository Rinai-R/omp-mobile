import type { SessionSummary } from "./types";
import { t, type Key } from "./i18n/index.ts";

/**
 * How the session lists group a computer's sessions: what needs an answer first, then the pinned, what is running,
 * what is done (stopped since last looked at), then today's and earlier
 * ones. Terminal sessions stay where their time puts them (their row says
 * so). A session appears in exactly one group.
 */
export type GroupKey = "waiting" | "pinned" | "running" | "done" | "today" | "earlier";

export interface SessionGroup {
  key: GroupKey;
  title: string;
  sessions: SessionSummary[];
}

const TITLES: Record<GroupKey, Key> = {
  waiting: "group.waiting",
  pinned: "group.pinned",
  running: "group.running",
  done: "group.done",
  today: "group.today",
  earlier: "group.earlier",
};
const ORDER: readonly GroupKey[] = ["waiting", "pinned", "running", "done", "today", "earlier"];

/** What the phone remembers of a computer's sessions (`sessionMarks.ts`): the pinned, and when each was last seen. */
export interface Marks {
  pinned: ReadonlySet<string>;
  seen: ReadonlyMap<string, number>;
}

/**
 * Done: it stopped after working since it was last seen, and nothing waits on the user. `seen` holds the
 * computer's own `updatedAt` as it was then (a negative one: being looked at now), so no two clocks meet.
 */
export function isDone(session: SessionSummary, seen: ReadonlyMap<string, number>): boolean {
  const at = seen.get(session.id);
  return at !== undefined && at >= 0 && session.status !== "streaming" && (session.waiting ?? 0) === 0 && session.updatedAt > at;
}

function startOfDay(now: number): number {
  const date = new Date(now);
  date.setHours(0, 0, 0, 0);
  return date.getTime();
}

/** Whether `session` matches a search: every word of `query` in its title, directory or model. */
export function matches(session: SessionSummary, query: string): boolean {
  const words = query.toLowerCase().split(/\s+/).filter(Boolean);
  if (words.length === 0) return true;
  const haystack = `${session.title}\n${session.cwd}\n${session.model ?? ""}`.toLowerCase();
  return words.every((word) => haystack.includes(word));
}

/**
 * The groups for `sessions`, newest first inside each, empty groups left out.
 * The daemon lists the same OMP session once; a repeated id is shown once.
 */
export function groupSessions(sessions: readonly SessionSummary[], now = Date.now(), query = "", marks?: Marks): SessionGroup[] {
  const today = startOfDay(now);
  const buckets: Record<GroupKey, SessionSummary[]> = { waiting: [], pinned: [], running: [], done: [], today: [], earlier: [] };
  const seen = new Set<string>();
  for (const session of sessions) {
    if (seen.has(session.id) || !matches(session, query)) continue;
    seen.add(session.id);
    const key: GroupKey =
      (session.waiting ?? 0) > 0
        ? "waiting"
        : marks?.pinned.has(session.id) === true
          ? "pinned"
          : session.status === "streaming"
            ? "running"
            : marks !== undefined && isDone(session, marks.seen)
              ? "done"
              : session.updatedAt >= today
                ? "today"
                : "earlier";
    buckets[key].push(session);
  }
  return ORDER
    .filter((key) => buckets[key].length > 0)
    .map((key) => ({ key, title: t(TITLES[key]), sessions: buckets[key].sort((a, b) => b.updatedAt - a.updatedAt) }));
}

/** "now", "5m", "3h", "2d", "Oct 3": a compact age for list rows. */
export function age(timestamp: number, now = Date.now()): string {
  if (!Number.isFinite(timestamp) || timestamp <= 0) return "";
  const seconds = Math.max(0, Math.round((now - timestamp) / 1000));
  if (seconds < 60) return t("age.now");
  if (seconds < 3_600) return t("age.minutes", { count: Math.floor(seconds / 60) });
  if (seconds < 86_400) return t("age.hours", { count: Math.floor(seconds / 3_600) });
  if (seconds < 7 * 86_400) return t("age.days", { count: Math.floor(seconds / 86_400) });
  const date = new Date(timestamp);
  const months = t("age.months").split(" ");
  return t("age.date", { month: months[date.getMonth()] ?? String(date.getMonth() + 1), day: date.getDate() });
}

/** The last segment of a path: the folder a session runs in. */
export function folderOf(path: string): string {
  return path.split("/").filter(Boolean).at(-1) ?? path;
}

/** Running sessions and those waiting for an answer, for a machine's badge. */
export function attentionCount(sessions: readonly SessionSummary[]): { waiting: number; running: number } {
  let waiting = 0;
  let running = 0;
  for (const session of sessions) {
    if ((session.waiting ?? 0) > 0) waiting += 1;
    else if (session.status === "streaming") running += 1;
  }
  return { waiting, running };
}
