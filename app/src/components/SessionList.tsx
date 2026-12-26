import { memo, useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { AppState, StyleSheet, Text, View, type FontVariant } from "react-native";
import { SEARCH_FEATURE, daemonFeatures, knownFeatures, listSessions, searchSessions } from "../api";
import { sessionPreview, type HomeRow } from "../homeRows.ts";
import { age, folderOf, isDone, type Marks, type SessionGroup } from "../sessionGroups";
import { SANS, useColors, useStyles, type Palette } from "../theme";
import { heldDetail } from "../takeover";
import { syncSessions } from "../sync";
import { loadSessionList, saveSessionList } from "../transcripts";
import type { Machine, SearchResult, SessionSummary } from "../types";
import { t } from "../i18n/index.ts";
import { RunClockScope, RunningMark, Spinner } from "./brand";
import { CheckGlyph, PinGlyph } from "./icons";
import { PressableScale } from "./ui";

/**
 * A computer's sessions, as the phone last saw them while the daemon answers,
 * then the daemon's own list. `refresh` asks again; `error` is the last failure
 * while no live list has come in.
 */
export function useMachineSessions(machine: Machine | undefined, active = true) {
  const [sessions, setSessions] = useState<SessionSummary[] | undefined>(undefined);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  /** The daemon has answered for this machine: a saved list arriving later must not replace it. */
  const fetched = useRef<string | null>(null);
  const machineId = machine?.id;
  // A probe or a rename hands in a new object for the same computer: follow it without starting over.
  const machineRef = useRef(machine);
  machineRef.current = machine;
  const link = machine === undefined ? "" : `${machine.id}\n${machine.url}\n${machine.token}`;

  /** Ask the daemon again; `quiet` (a background refresh) shows no spinner. */
  const refresh = useCallback(async (quiet = false) => {
    const machine = machineRef.current;
    if (machine === undefined) return;
    if (!quiet) setLoading(true);
    // An answer for a computer no longer shown (a tab switched while it was in flight) is dropped.
    const current = () => machineRef.current?.id === machine.id;
    try {
      const list = await listSessions(machine);
      saveSessionList(machine.id, list);
      if (!current()) return;
      fetched.current = machine.id;
      setSessions(list);
      setError(null);
    } catch (cause) {
      if (current()) setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      if (current() && !quiet) setLoading(false);
    }
    // `link` changes only when the computer or how to reach it does.
  }, [link]);

  useEffect(() => {
    if (machineId === undefined || !active) return undefined;
    let cancelled = false;
    fetched.current = null;
    setSessions(undefined);
    setError(null);
    void loadSessionList(machineId).then((saved) => {
      if (!cancelled && fetched.current !== machineId && saved !== undefined) setSessions(saved);
    });
    void refresh();
    return () => {
      cancelled = true;
    };
  }, [active, machineId, refresh]);

  return { sessions, loading, error, refresh, setSessions, live: machineId !== undefined && fetched.current === machineId && error === null };
}

/** How long typing pauses before the computer is searched, and the shortest query sent. */
const SEARCH_DELAY_MS = 300;
const SEARCH_MIN_CHARS = 2;

/**
 * Search a computer's sessions by title and message text (`session-search`).
 * `remote` is false when its daemon predates the feature or the query is too
 * short: then filter the list locally. `results` is null while the computer is asked.
 */
export function useSessionSearch(machine: Machine | undefined, query: string, active = true) {
  const [canSearch, setCanSearch] = useState(() => machine !== undefined && knownFeatures(machine).includes(SEARCH_FEATURE));
  useEffect(() => {
    if (!active || machine === undefined) return undefined;
    let live = true;
    setCanSearch(knownFeatures(machine).includes(SEARCH_FEATURE));
    void daemonFeatures(machine).then((features) => {
      if (live && features.length > 0) setCanSearch(features.includes(SEARCH_FEATURE));
    });
    return () => {
      live = false;
    };
    // A probe updates the machine object (lastSeen); only its address matters here.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [machine?.url, active]);
  const [results, setResults] = useState<SearchResult[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [revision, setRevision] = useState(0);
  const refreshSearch = useCallback(() => {
    setRevision((value) => value + 1);
  }, []);
  const remote = canSearch && query.trim().length >= SEARCH_MIN_CHARS;
  useEffect(() => {
    if (!active || !remote || machine === undefined) return undefined;
    let current = true;
    setResults(null);
    setError(null);
    const timer = setTimeout(() => {
      searchSessions(machine, query)
        .then((found) => {
          if (current) setResults(found);
        })
        .catch((cause: unknown) => {
          if (current) setError(cause instanceof Error ? cause.message : String(cause));
        });
    }, SEARCH_DELAY_MS);
    return () => {
      current = false;
      clearTimeout(timer);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [active, query, remote, machine?.id, machine?.url, revision]);
  return { remote, results, error, refreshSearch };
}

/** How often the home refreshes its list, and with it the cached transcripts, while the app is in the foreground. */
const SYNC_INTERVAL_MS = 60_000;

/**
 * Keep the cached transcripts of a computer's recent sessions current
 * (issue #43): after each session-list load, every 60 s while the app is in
 * the foreground (the list is asked again quietly first), and when the app
 * comes back to the foreground.
 */
export function useTranscriptSync(
  machine: Machine,
  sessions: readonly SessionSummary[] | undefined,
  refresh: (quiet?: boolean) => Promise<void>,
): void {
  const machineRef = useRef(machine);
  machineRef.current = machine;
  const link = `${machine.id}\n${machine.url}\n${machine.token}`;
  useEffect(() => {
    if (sessions === undefined) return undefined;
    let current = true;
    void syncSessions(machineRef.current, sessions, () => current && AppState.currentState !== "background");
    return () => {
      current = false;
    };
  }, [link, sessions]);
  useEffect(() => {
    const timer = setInterval(() => {
      if (AppState.currentState === "active") void refresh(true);
    }, SYNC_INTERVAL_MS);
    const subscription = AppState.addEventListener("change", (state) => {
      if (state === "active") void refresh(true);
    });
    return () => {
      clearInterval(timer);
      subscription.remove();
    };
  }, [refresh]);
}

export function SessionRow({
  session,
  current = false,
  busy = false,
  done = false,
  pinned = false,
  snippet,
  onPress,
  onLongPress,
}: {
  session: SessionSummary;
  current?: boolean;
  /** The session is being opened: a spinner replaces its age. */
  busy?: boolean;
  /** It stopped after working since it was last looked at: a check until it is opened. */
  done?: boolean;
  /** Pinned to the top of the list: a pin at the end of the row. */
  pinned?: boolean;
  /** A search's line from the message that matched, under the title. */
  snippet?: string;
  onPress: (session: SessionSummary) => void;
  onLongPress?: (session: SessionSummary) => void;
}): ReactNode {
  const styles = useStyles(createStyles);
  const colors = useColors();
  const running = session.status === "streaming";
  const waiting = (session.waiting ?? 0) > 0 || session.request !== undefined;
  const locked = session.openElsewhere === true;
  const when = age(session.updatedAt);
  const preview = sessionPreview(session, snippet);
  const folder = folderOf(session.cwd);
  const terminal = locked || session.origin === "omp" ? t("session.terminalTag") : undefined;
  const via = session.via === "herdr" ? t("session.viaHerdr") : session.via === "rex" ? t("session.viaRex") : undefined;
  return (
    <PressableScale
      onPress={() => onPress(session)}
      onLongPress={onLongPress === undefined ? undefined : () => onLongPress(session)}
      scale={0.985}
      style={[styles.row, current && styles.rowCurrent]}
      pressedStyle={styles.rowPressed}
      accessibilityRole="button"
      accessibilityLabel={t("common.pair", {
        label: session.title,
        value: [
          waiting ? t("session.waiting") : running ? t("session.running") : done ? t("session.done") : undefined,
          preview,
          folder,
          when,
          locked ? heldDetail(session.owner) : undefined,
          terminal,
          via,
          pinned ? t("session.pinned") : undefined,
        ]
          .filter(Boolean)
          .join(" · "),
      })}
      accessibilityState={{ selected: current }}
    >
      <View style={styles.titleRow}>
        <Text style={styles.title} numberOfLines={1}>{session.title}</Text>
        {pinned ? <PinGlyph size={13} color={colors.fgFaint} /> : null}
        {busy ? <Spinner size={11} color={colors.fgMuted} /> : <Text style={styles.age}>{when}</Text>}
      </View>
      {preview !== undefined ? (
        <Text style={styles.snippet} numberOfLines={snippet === undefined ? 1 : 2}>{preview}</Text>
      ) : null}
      <View style={styles.detailRow}>
        {waiting ? (
          <State dot={colors.warn} label={t("session.waitingTag")} />
        ) : running ? (
          <RunningMark label={t("session.running")} style={styles.stateText} />
        ) : done ? (
          <State check={colors.ok} label={t("session.done")} />
        ) : null}
        <Text style={styles.detail} numberOfLines={1}>
          {(waiting || running || done ? "· " : "") + [folder, terminal, via].filter(Boolean).join(" · ")}
        </Text>
      </View>
    </PressableScale>
  );
}

/** A dot (or a check) and its word, in the state's colour. */
function State({ dot, check, label }: { dot?: string; check?: string; label: string }): ReactNode {
  const styles = useStyles(createStyles);
  const color = dot ?? check ?? "";
  return (
    <View style={styles.state}>
      {check !== undefined ? <CheckGlyph size={12} color={check} /> : <View style={[styles.stateDot, { backgroundColor: dot }]} />}
      <Text style={[styles.stateText, { color }]} numberOfLines={1}>
        {label}
      </Text>
    </View>
  );
}

function GroupLabel({ group, title, count }: { group?: SessionGroup["key"]; title: string; count: number }): ReactNode {
  const styles = useStyles(createStyles);
  const label = group === "waiting" ? styles.labelAccent : group === "running" ? styles.labelLive : group === "done" ? styles.labelDone : styles.labelText;
  return (
    <View style={styles.label}>
      <Text style={label} accessibilityRole="header">{title}</Text>
      <Text style={styles.labelCount}>{count}</Text>
    </View>
  );
}

/** Home uses native cells. Only the two ends of each group need rounded corners. */
export const HomeListItem = memo(function HomeListItem({ item, marks, onPress, onLongPress }: {
  item: HomeRow;
  marks: Marks;
  onPress: (session: SessionSummary, at?: number) => void;
  onLongPress: (session: SessionSummary) => void;
}): ReactNode {
  const styles = useStyles(createStyles);
  if (item.kind === "heading") {
    return <View style={styles.heading}><GroupLabel group={item.group} title={item.title} count={item.count} /></View>;
  }
  const { session, match, first, last } = item;
  const message = match?.kind === "message" ? match : undefined;
  return (
    <View style={[styles.cell, first && styles.first, last && styles.last]}>
      {!first ? <View style={styles.divider} /> : null}
      <SessionRow
        session={session}
        done={isDone(session, marks.seen)}
        pinned={marks.pinned.has(session.id)}
        snippet={message?.snippet}
        onPress={message === undefined ? onPress : () => onPress(session, message.timestamp)}
        onLongPress={onLongPress}
      />
    </View>
  );
});

/** The switcher's sheet owns its scroll view, so its groups use ordinary views. */
export function SessionGroups({
  groups,
  marks,
  currentId,
  busyId,
  onPress,
  onLongPress,
}: {
  groups: readonly SessionGroup[];
  /** The pinned and the last seen times, so rows can say done and pinned. */
  marks?: Marks;
  currentId?: string;
  busyId?: string | null;
  onPress: (session: SessionSummary) => void;
  onLongPress?: (session: SessionSummary) => void;
}): ReactNode {
  const styles = useStyles(createStyles);
  return (
    <RunClockScope>
      {groups.map((group) => (
        <View key={group.key} style={styles.group}>
          <GroupLabel group={group.key} title={group.title} count={group.sessions.length} />
          <View style={styles.card}>
          {group.sessions.map((session, index) => (
            <View key={session.id}>
            {index > 0 ? <View style={styles.divider} /> : null}
            <SessionRow
              session={session}
              current={session.id === currentId}
              busy={session.id === busyId}
              done={marks !== undefined && isDone(session, marks.seen)}
              pinned={marks?.pinned.has(session.id) === true}
              onPress={onPress}
              onLongPress={onLongPress}
            />
            </View>
          ))}
          </View>
        </View>
      ))}
    </RunClockScope>
  );
}

/**
 * A computer-wide search's results (`session-search`), best first: the title
 * or the line of the message that matched. Tapping one opens the session at
 * that message.
 */
export function SearchResults({
  results,
  currentId,
  onPress,
}: {
  results: readonly SearchResult[];
  currentId?: string;
  onPress: (session: SessionSummary, at: number | undefined) => void;
}): ReactNode {
  return (
    <>
      {results.map(({ session, match }) => (
        <SessionRow
          key={session.id}
          session={session}
          current={session.id === currentId}
          snippet={match.kind === "message" ? match.snippet : undefined}
          onPress={() => onPress(session, match.kind === "message" ? match.timestamp : undefined)}
        />
      ))}
    </>
  );
}

function createStyles(c: Palette) {
  const meta = { fontFamily: SANS, fontSize: 12.5, lineHeight: 17, color: c.fgFaint } as const;
  const label = { fontFamily: SANS, fontSize: 13.5, lineHeight: 18, fontWeight: "600", color: c.fgMuted } as const;
  return {
    row: { gap: 2, justifyContent: "center", minHeight: 58, paddingVertical: 8, paddingHorizontal: 14 },
    rowCurrent: { backgroundColor: c.selected },
    rowPressed: { backgroundColor: c.hover },
    titleRow: { flexDirection: "row", alignItems: "center", gap: 8 },
    title: { flex: 1, fontFamily: SANS, fontSize: 16, lineHeight: 21, fontWeight: "500", letterSpacing: -0.2, color: c.fg },
    age: { ...meta, fontVariant: ["tabular-nums"] as FontVariant[] },
    detailRow: { flexDirection: "row", alignItems: "center", gap: 4, minWidth: 0 },
    state: { flexDirection: "row", alignItems: "center", gap: 5, flexShrink: 0 },
    stateDot: { width: 7, height: 7, borderRadius: 3.5 },
    stateText: { fontFamily: SANS, fontSize: 12.5, lineHeight: 17, fontWeight: "600" },
    detail: { ...meta, flexShrink: 1 },
    snippet: { fontFamily: SANS, fontSize: 14, lineHeight: 18, color: c.fgMuted },
    heading: { marginHorizontal: 16 },
    cell: { marginHorizontal: 16, overflow: "hidden", backgroundColor: c.group, borderColor: c.capsuleBorder, borderLeftWidth: StyleSheet.hairlineWidth, borderRightWidth: StyleSheet.hairlineWidth },
    first: { borderTopLeftRadius: 16, borderTopRightRadius: 16, borderTopWidth: StyleSheet.hairlineWidth },
    last: { borderBottomLeftRadius: 16, borderBottomRightRadius: 16, borderBottomWidth: StyleSheet.hairlineWidth, marginBottom: 10 },
    group: { marginHorizontal: 16, marginBottom: 20 },
    // The same card as a Settings group: solid, a hairline, rows split by inset hairlines.
    card: { borderRadius: 16, overflow: "hidden", backgroundColor: c.group, borderWidth: StyleSheet.hairlineWidth, borderColor: c.capsuleBorder },
    divider: { height: StyleSheet.hairlineWidth, marginLeft: 14, backgroundColor: c.separator },
    label: { flexDirection: "row", alignItems: "center", gap: 6, height: 32, paddingHorizontal: 4 },
    labelText: label,
    labelAccent: { ...label, color: c.warn },
    labelLive: { ...label, color: c.accentV },
    labelDone: { ...label, color: c.ok },
    labelCount: { ...label, fontWeight: "400", color: c.fgFaint },
  } as const;
}
