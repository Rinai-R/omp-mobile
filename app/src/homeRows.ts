import { t } from "./i18n/index.ts";
import { parseInline, plainText } from "./markdown.ts";
import { approvalText } from "./ompText.ts";
import { groupSessions, matches, type GroupKey, type Marks } from "./sessionGroups.ts";
import type { SearchMatch, SearchResult, SessionSummary } from "./types";

export type Segment = "all" | "active" | "terminal";
type Request = NonNullable<SessionSummary["request"]>;
type AskingSession = SessionSummary & { request: Request };

export interface HomeSessions {
  expanded?: AskingSession;
  waiting: readonly SessionSummary[];
  ordinary: readonly SessionSummary[];
  running: number;
  terminal: number;
}

function inSegment(session: SessionSummary, segment: Segment): boolean {
  if (segment === "active") return session.status === "streaming" || (session.waiting ?? 0) > 0 || session.request !== undefined;
  if (segment === "terminal") return session.origin === "omp";
  return true;
}

/** Keep the approval queue independent of search and filters, including older daemons that only report a count. */
export function homeSessions(sessions: readonly SessionSummary[]): HomeSessions {
  const waiting: SessionSummary[] = [];
  const ordinary: SessionSummary[] = [];
  const seen = new Set<string>();
  let running = 0;
  let terminal = 0;
  for (const session of sessions) {
    if (seen.has(session.id)) continue;
    seen.add(session.id);
    if (session.origin === "omp") terminal++;
    if ((session.waiting ?? 0) > 0 || session.request !== undefined) {
      waiting.push(session);
    } else {
      if (session.status === "streaming") running++;
      ordinary.push(session);
    }
  }
  // The protocol dates the session, not the request. Use the oldest session update first.
  waiting.sort((a, b) => a.updatedAt - b.updatedAt);
  const expanded = waiting.find((session): session is AskingSession => session.request !== undefined);
  return { expanded, waiting, ordinary, running, terminal };
}

export type HomeRow =
  | { kind: "heading"; key: string; group?: GroupKey; title: string; count: number }
  | { kind: "session"; key: string; session: SessionSummary; first: boolean; last: boolean; match?: SearchMatch };

/** One item per native cell, even for a single group with hundreds of rows. */
export function homeRows(
  home: HomeSessions,
  segment: Segment,
  query: string,
  marks: Marks,
  /** Undefined for local grouping, null while the remote search is pending. */
  results?: readonly SearchResult[] | null,
) {
  const rows: HomeRow[] = [];
  const compact = home.expanded === undefined ? home.waiting : home.waiting.filter((session) => session !== home.expanded);
  const append = (sessions: readonly SessionSummary[]) => {
    sessions.forEach((session, index) => {
      rows.push({ kind: "session", key: `session:${session.id}`, session, first: index === 0, last: index === sessions.length - 1 });
    });
  };
  if (home.expanded === undefined && compact.length > 0) {
    rows.push({ kind: "heading", key: "group:waiting", group: "waiting", title: t("group.waiting"), count: compact.length });
  }
  append(compact);
  if (results !== undefined) {
    // A search hit is a jump to a message, even if this session also has a pending question.
    const hits = results?.filter(({ session }) => inSegment(session, segment)) ?? [];
    if (hits.length) rows.push({ kind: "heading", key: "search", title: t("home.list.results"), count: hits.length });
    hits.forEach(({ session, match }, index) => {
      rows.push({ kind: "session", key: `hit:${session.id}`, session, match, first: index === 0, last: index === hits.length - 1 });
    });
    return { rows, hasMatches: hits.length > 0 };
  }
  const filtered = segment === "all" ? home.ordinary : home.ordinary.filter((session) => inSegment(session, segment));
  const groups = groupSessions(filtered, Date.now(), query, marks);
  for (const group of groups) {
    rows.push({ kind: "heading", key: `group:${group.key}`, group: group.key, title: group.title, count: group.sessions.length });
    append(group.sessions);
  }
  const hasMatches = groups.length > 0 || home.waiting.some((session) => inSegment(session, segment) && matches(session, query));
  return { rows, hasMatches };
}

/** The tool and its first detail, or the question itself. */
export function requestSubject(request: Request): string {
  const text = approvalText(request.title, request.message);
  const first = text.details[0]?.value.replace(/\s+/g, " ");
  return [text.tool ?? text.heading, first].filter(Boolean).join(" · ");
}

export function sessionPreview(session: SessionSummary, snippet?: string): string | undefined {
  if (snippet !== undefined) return snippet;
  if (session.request !== undefined) return requestSubject(session.request);
  if (!session.preview) return undefined;
  const preview = plainText(parseInline(session.preview)).trim().replace(/\s+/g, " ");
  return preview && preview !== session.title ? preview : undefined;
}
