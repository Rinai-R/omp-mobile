import { memo, useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { ActivityIndicator, Pressable, RefreshControl, StyleSheet, Text, TextInput, View } from "react-native";
import Reanimated, { type SharedValue } from "react-native-reanimated";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { FORK_FEATURE, answerRequest, createSession, daemonFeatures, deleteSession, forkSession, knownFeatures } from "../api";
import { ApprovalWidget } from "../components/ApprovalWidget";
import { LiveDot, PulseDot } from "../components/brand";
import { ChatGlyph, ChevronDownGlyph, PinGlyph, CloseGlyph, ForkGlyph, PlusGlyph, SearchGlyph } from "../components/icons";
import { PageBar, usePageScroll, usePageTop } from "../components/LargeTitle";
import { GlassPanel, GlassPressable } from "../components/Glass";
import { Segmented } from "../components/controls";
import { GlassTarget } from "../../modules/omp-glass/src";
import { TAB_BAR_HEIGHT } from "../components/TabBar";
import { SearchResults, SessionGroups, useMachineSessions, useSessionSearch, useTranscriptSync } from "../components/SessionList";
import { displayName, machineLabel } from "../machines";
import { Banner, Button, ConfirmSheet, Field, PressableScale, Sheet } from "../components/ui";
import { reasonText, type Probe } from "../probe";
import { attentionCount, folderOf, groupSessions } from "../sessionGroups";
import { noteSessions, togglePin, useSessionMarks } from "../sessionMarks";
import { MONO, SANS, radius, useColors, useStyles, type Palette } from "../theme";
import { dropTranscript } from "../transcripts";
import { clearDrafts, draftKeys, useDraft } from "../drafts";
import { useLanguage } from "../i18n/native.ts";
import { t } from "../i18n/index.ts";
import type { Machine, SessionSummary } from "../types";

/** The home's segments: every session, what runs or waits, and the terminal's. */
type Segment = "all" | "active" | "terminal";
const SEGMENTS: readonly Segment[] = ["all", "active", "terminal"];

function inSegment(session: SessionSummary, segment: Segment): boolean {
  if (segment === "active") return session.status === "streaming" || (session.waiting ?? 0) > 0;
  if (segment === "terminal") return session.origin === "omp";
  return true;
}

interface Props {
  machine: Machine;
  /** Every computer on the phone: one named like another is told apart by its address. */
  machines: readonly Machine[];
  probe: Probe | undefined;
  /** `at`: the timestamp of the message a search matched, for the chat to open on. */
  onOpen: (machine: Machine, session: SessionSummary, at?: number) => void;
  /** Open the computer picker (the computer card). */
  onPickMachine: () => void;
  /** How many sessions wait for an answer, for the tab bar's badge. */
  onWaiting: (count: number) => void;
  onRetry: (machine: Machine) => void;
  /** Ask the home to open the New session sheet (from the switcher); a changing nonce opens it again. */
  newRequest: number;
  /**
   * Whether the home is the screen in front. It stays mounted under a pushed
   * chat, so coming back to it (false → true) refreshes the list quietly.
   */
  active?: boolean;
  /** Where this page reports how much of it runs on under the tab bar. */
  under?: SharedValue<number>;
}

/** The app's home: the sessions of the computer used last, grouped by what needs attention. */
function HomeScreenImpl({ machine, machines, probe, onOpen, onPickMachine, onWaiting, onRetry, newRequest, active = true, under }: Props): ReactNode {
  // Memoized on its props: the language is read through t(), so subscribe to it here (the groups' titles too).
  const language = useLanguage();
  const styles = useStyles(createStyles);
  const colors = useColors();
  const insets = useSafeAreaInsets();
  const page = usePageScroll(under);
  const top = usePageTop();
  const { sessions, loading, error, refresh, setSessions } = useMachineSessions(machine);
  useTranscriptSync(machine, sessions, refresh);
  const wasActive = useRef(active);
  useEffect(() => {
    if (active && !wasActive.current) void refresh(true);
    wasActive.current = active;
  }, [active, refresh]);
  const [creating, setCreating] = useState(false);
  // Kept in the draft store: a sheet swiped away by accident, or a home rebuilt for another computer, keeps the folder.
  const [cwd, setCwd] = useDraft(draftKeys.newSession(machine.id));
  const [busy, setBusy] = useState(false);
  const [createError, setCreateError] = useState<string | null>(null);
  /** The session whose Close is being confirmed, and what the last close failed with. */
  const [closing, setClosing] = useState<SessionSummary | null>(null);
  const [closeError, setCloseError] = useState<string | null>(null);
  /** The session whose long-press actions are open (fork, close), and a fork in flight. */
  const [actions, setActions] = useState<SessionSummary | null>(null);
  const [forking, setForking] = useState(false);
  const [canFork, setCanFork] = useState(() => knownFeatures(machine).includes(FORK_FEATURE));
  // Asked again once the list loads: the computer may have been out of reach when the home opened.
  const listed = sessions !== undefined;
  useEffect(() => {
    let live = true;
    void daemonFeatures(machine).then((features) => {
      if (live && features.length > 0) setCanFork(features.includes(FORK_FEATURE));
    });
    return () => {
      live = false;
    };
    // A probe updates the machine object (lastSeen); only its address and the list's arrival matter here.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [machine.url, listed]);
  // Starts at 0, not at newRequest: a home opened with a request (New from the switcher) opens the sheet at once.
  const [lastRequest, setLastRequest] = useState(0);
  if (newRequest !== lastRequest) {
    setLastRequest(newRequest);
    if (newRequest > 0) {
      setCreateError(null);
      setCreating(true);
    }
  }

  // Memory only: kept while the app runs, so a home rebuilt for another computer and back keeps the search.
  const [query, setQuery] = useDraft(draftKeys.search(machine.id), false);
  // Pinned, and when each was last looked at: what makes a session "done".
  const marks = useSessionMarks(machine.id);
  useEffect(() => {
    if (sessions !== undefined) void noteSessions(machine.id, sessions);
  }, [machine.id, sessions]);
  const [segment, setSegment] = useState<Segment>("all");
  // Title and message text, asked of the computer; an older daemon leaves the local title filter below.
  const search = useSessionSearch(machine, query);
  const found = useMemo(() => (search.results ?? []).filter(({ session }) => inSegment(session, segment)), [search.results, segment]);
  const groups = useMemo(
    () => groupSessions((sessions ?? []).filter((session) => inSegment(session, segment)), Date.now(), query, marks),
    // eslint-disable-next-line react-hooks/exhaustive-deps -- `language` is read through t().
    [sessions, segment, query, marks, language],
  );
  const counts = useMemo(() => attentionCount(sessions ?? []), [sessions]);
  const segmentCounts = useMemo(
    () => ({ all: 0, active: (sessions ?? []).filter((item) => inSegment(item, "active")).length, terminal: (sessions ?? []).filter((item) => inSegment(item, "terminal")).length }),
    [sessions],
  );
  /** Sessions whose waiting question the home can show as a widget, oldest question first. */
  const asking = useMemo(
    () =>
      (sessions ?? [])
        .filter((session): session is SessionSummary & { request: NonNullable<SessionSummary["request"]> } => session.request !== undefined)
        .sort((a, b) => a.updatedAt - b.updatedAt),
    [sessions],
  );
  useEffect(() => onWaiting(counts.waiting), [counts.waiting, onWaiting]);
  /** Directories sessions ran in, newest first: one tap starts a new session there. */
  const recent = useMemo(() => {
    const seen: string[] = [];
    for (const session of [...(sessions ?? [])].sort((a, b) => b.updatedAt - a.updatedAt)) {
      if (session.cwd !== "" && !seen.includes(session.cwd)) seen.push(session.cwd);
      if (seen.length >= 4) break;
    }
    return seen;
  }, [sessions]);

  const reachable = sessions !== undefined && error === null;
  const down = probe?.state === "unreachable" && !reachable;
  // The card names the computer; a second line appears only for state worth reading: why it is down, what runs.
  const detail = down
    ? t("home.unreachable", { reason: reasonText(probe.reason) })
    : counts.running > 0
      ? t("common.running", { count: counts.running })
      : undefined;

  const create = useCallback(async () => {
    setBusy(true);
    setCreateError(null);
    try {
      const session = await createSession(machine, cwd.trim() === "" ? undefined : cwd.trim());
      setCreating(false);
      setCwd("");
      setSessions((current) => [session, ...(current ?? []).filter((item) => item.id !== session.id)]);
      onOpen(machine, session);
    } catch (cause) {
      setCreateError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setBusy(false);
    }
  }, [cwd, machine, onOpen, setCwd, setSessions]);

  /** A long press: the session's actions (pin, fork, close). */
  const longPress = useCallback(
    (session: SessionSummary) => {
      setActions(session);
    },
    [],
  );
  const fork = useCallback(
    (session: SessionSummary) => {
      setForking(true);
      setCloseError(null);
      void forkSession(machine, session.id)
        .then((forked) => {
          setActions(null);
          setSessions((current) => [forked, ...(current ?? []).filter((item) => item.id !== forked.id)]);
          onOpen(machine, forked);
        })
        .catch((cause: unknown) => {
          setActions(null);
          setCloseError(t("fork.failed", { error: cause instanceof Error ? cause.message : String(cause) }));
        })
        .finally(() => setForking(false));
    },
    [machine, onOpen, setSessions],
  );
  const closeSession = useCallback(
    (session: SessionSummary) => {
      setCloseError(null);
      void deleteSession(machine, session.id)
        .then(() => {
          dropTranscript(machine.id, session.id);
          clearDrafts(draftKeys.composer(machine.id, session.id));
          setSessions((current) => (current ?? []).filter((item) => item.id !== session.id));
        })
        .catch((cause: unknown) =>
          setCloseError(t("home.close.failed", { error: cause instanceof Error ? cause.message : String(cause) })),
        );
    },
    [machine, setSessions],
  );

  const openCreate = useCallback(() => {
    setCreateError(null);
    setCreating(true);
  }, []);

  const answer = useCallback(
    async (session: SessionSummary, id: string, value: { value?: string; confirmed?: boolean }) => {
      await answerRequest(machine, session.id, id, value);
      setSessions((current) =>
        (current ?? []).map((item) =>
          item.id === session.id ? { ...item, request: undefined, waiting: Math.max(0, (item.waiting ?? 1) - 1) } : item,
        ),
      );
      void refresh(true);
    },
    [machine, refresh, setSessions],
  );

  const name = machineLabel(machine, machines);

  return (
    <View style={styles.root}>
      <GlassTarget ref={page.target} style={styles.page}>
      <Reanimated.ScrollView
        {...page.props}
        contentContainerStyle={[styles.content, { paddingTop: top, paddingBottom: TAB_BAR_HEIGHT + 88 + insets.bottom }]}
        keyboardShouldPersistTaps="handled"
        refreshControl={
          <RefreshControl
            refreshing={loading && sessions !== undefined}
            onRefresh={() => {
              onRetry(machine);
              void refresh();
            }}
            tintColor={colors.fgFaint}
            colors={[colors.accent]}
            progressBackgroundColor={colors.overlay}
            progressViewOffset={top}
          />
        }
      >
        {/* The computer, search and the choice of sessions scroll away with the list; the computer's name stays, small, on the page bar. */}
      {/* The computer, centred over the list, its name over how it stands: tapping it switches computer. */}
      <PressableScale
        onPress={onPickMachine}
        scale={0.96}
        style={styles.machine}
        accessibilityRole="button"
        accessibilityLabel={t("home.machineA11y", { name, detail: detail ?? t(reachable ? "chat.status.live" : "chat.status.connecting") })}
      >
        <View style={styles.machineNameRow}>
          <Text style={styles.machineName} numberOfLines={1}>
            {name}
          </Text>
          <ChevronDownGlyph size={15} color={colors.fgFaint} />
        </View>
        <View style={styles.status}>
          {down ? (
            <LiveDot color={colors.err} size={7} />
          ) : reachable ? (
            <LiveDot color={colors.sysGreen} size={7} />
          ) : (
            <PulseDot color={colors.warn} size={7} />
          )}
          <Text style={down ? styles.statusDown : styles.statusText} numberOfLines={1}>
            {down ? detail : t(reachable ? "home.online" : "chat.status.connecting")}
            {!down && counts.running > 0 ? ` · ${t("common.running", { count: counts.running })}` : ""}
          </Text>
          {!down && counts.waiting > 0 ? (
            <Text style={styles.statusWait} numberOfLines={1}>
              · {t("home.waitingCount", { count: counts.waiting })}
            </Text>
          ) : null}
        </View>
      </PressableScale>
      {/* Search has its own row, the full width: it is how the list is found, not one of its filters. */}
      <View style={styles.barRow}>
        <View style={styles.searchField}>
          <View style={styles.searchInner}>
            <SearchGlyph size={16} color={colors.fgFaint} />
            <TextInput
              value={query}
              onChangeText={setQuery}
              placeholder={t("sessions.search")}
              placeholderTextColor={colors.fgFaint}
              selectionColor={colors.ring}
              cursorColor={colors.fg}
              style={styles.searchInput}
              returnKeyType="search"
              autoCorrect={false}
            />
            {query !== "" ? (
              <Pressable onPress={() => setQuery("")} hitSlop={10} accessibilityRole="button" accessibilityLabel={t("sessions.clearSearch")}>
                <View style={styles.clear}>
                  <CloseGlyph size={10} color={colors.bg} />
                </View>
              </Pressable>
            ) : null}
          </View>
        </View>
      </View>
      <View style={[styles.barRow, styles.segmentRow]}>
        <Segmented
          options={SEGMENTS.map((key) => ({ key, label: `${t(`home.segment.${key}`)}${segmentCounts[key] > 0 ? ` ${segmentCounts[key]}` : ""}` }))}
          value={segment}
          onChange={setSegment}
          style={styles.segmented}
        />
      </View>
        {asking.map((session) => (
          <ApprovalWidget
            key={`${session.id}:${session.request.id}`}
            session={session}
            onView={() => onOpen(machine, session)}
            onAnswer={(value) => answer(session, session.request.id, value)}
          />
        ))}

        {closeError !== null ? (
          <View style={styles.bannerWrap}>
            <Banner text={closeError} onPress={() => setCloseError(null)} />
          </View>
        ) : null}

        {error !== null && sessions !== undefined ? (
          <View style={styles.bannerWrap}>
            <Banner text={t("home.stale", { error })} action={{ label: t("common.retry"), onPress: () => void refresh() }} />
          </View>
        ) : null}

        {search.remote ? (
          search.results === null ? (
            <View style={styles.empty}>
              {search.error !== null ? <Text style={styles.emptyBody}>{search.error}</Text> : <ActivityIndicator color={colors.fgFaint} />}
            </View>
          ) : found.length === 0 ? (
            <View style={styles.empty}>
              <Text style={styles.emptyTitle}>{t("home.noMatch")}</Text>
            </View>
          ) : (
            <View style={styles.results}>
              <SearchResults results={found} onPress={(session, at) => onOpen(machine, session, at)} />
            </View>
          )
        ) : sessions === undefined ? (
          error !== null ? (
            <View style={styles.empty}>
              <Text style={styles.emptyTitle}>{t("home.cantReach", { name: displayName(machine) })}</Text>
              <Text style={styles.emptyBody}>{error}</Text>
              <View style={styles.emptyAction}>
                <Button label={t("common.tryAgain")} kind="plain" onPress={() => void refresh()} />
              </View>
            </View>
          ) : (
            <View style={styles.skeleton}>
              {[0, 1, 2].map((index) => (
                <View key={index} style={styles.skeletonRow} />
              ))}
            </View>
          )
        ) : groups.length === 0 ? (
          <View style={styles.empty}>
            <View style={styles.emptyTile}>
              <ChatGlyph size={22} color={colors.fgMuted} />
            </View>
            <Text style={styles.emptyTitle}>{sessions.length === 0 ? t("home.empty.title") : t("home.noMatch")}</Text>
          </View>
        ) : (
          <SessionGroups groups={groups} marks={marks} onPress={(session) => onOpen(machine, session)} onLongPress={longPress} />
        )}
      </Reanimated.ScrollView>
      </GlassTarget>
      <PageBar y={page.y} target={page.target} title={name} />
      {/* New session: a capsule of the tab bar's glass, over the page, saying what it does. */}
      <GlassPressable radius={22} onPress={openCreate} label={t("home.new")} style={[styles.fab, { bottom: TAB_BAR_HEIGHT + 16 + insets.bottom }]}>
        <GlassPanel target={page.target} radius={22}>
          <View style={styles.fabBody}>
            <PlusGlyph size={18} color={colors.fg} />
            <Text style={styles.fabText}>{t("home.new")}</Text>
          </View>
        </GlassPanel>
      </GlassPressable>

      <Sheet visible={creating} title={t("home.new")} onClose={() => setCreating(false)}>
        <Field label={t("home.newSheet.cwd")} value={cwd} onChangeText={setCwd} placeholder={machine.cwd} />
        {recent.length > 0 ? (
          <View style={styles.recent}>
            {recent.map((path) => (
              <Pressable
                key={path}
                onPress={() => setCwd(path)}
                style={({ pressed }) => [cwd === path ? styles.recentChipOn : styles.recentChip, pressed && styles.pressed]}
                accessibilityRole="button"
                accessibilityLabel={t("home.newSheet.use", { path })}
              >
                <Text style={cwd === path ? styles.recentTextOn : styles.recentText} numberOfLines={1}>
                  {folderOf(path)}
                </Text>
              </Pressable>
            ))}
          </View>
        ) : null}
        {createError !== null ? <Text style={styles.error}>{createError}</Text> : null}
        <Button label={t("home.newSheet.start")} onPress={() => void create()} busy={busy} />
      </Sheet>

      <Sheet visible={actions !== null} title={actions?.title ?? ""} onClose={() => setActions(null)}>
        <Button
          label={actions !== null && marks.pinned.has(actions.id) ? t("home.unpin") : t("home.pin")}
          kind={canFork ? "plain" : undefined}
          icon={<PinGlyph size={16} color={canFork ? colors.fgMuted : colors.accentFg} />}
          onPress={() => {
            if (actions !== null) void togglePin(machine.id, actions.id);
            setActions(null);
          }}
        />
        {canFork ? (
          <>
            <Text style={styles.actionsBody}>{t("fork.sessionBody")}</Text>
            <Button
              label={t("fork.session")}
              icon={<ForkGlyph size={16} color={colors.accentFg} />}
              busy={forking}
              onPress={() => {
                if (actions !== null) fork(actions);
              }}
            />
          </>
        ) : null}
        {actions?.origin === "daemon" ? (
          <Button
            label={t("home.close.action")}
            kind="plain"
            icon={<CloseGlyph size={14} color={colors.fgMuted} />}
            onPress={() => {
              const session = actions;
              setActions(null);
              setClosing(session);
            }}
          />
        ) : null}
      </Sheet>
      <ConfirmSheet
        visible={closing !== null}
        title={t("home.close.title")}
        body={t("home.close.body")}
        action={t("home.close.action")}
        danger
        onConfirm={() => {
          if (closing !== null) closeSession(closing);
        }}
        onClose={() => setClosing(null)}
      />
    </View>
  );
}

function createStyles(c: Palette) {
  const chip = {
    height: 30,
    maxWidth: 180,
    paddingHorizontal: 12,
    borderRadius: radius.pill,
    justifyContent: "center",
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: c.borderStrong,
  } as const;
  const chipText = { fontFamily: MONO, fontSize: 12, lineHeight: 16, color: c.fgMuted } as const;
  const status = { flexShrink: 1, fontFamily: SANS, fontSize: 13, lineHeight: 17, color: c.fgMuted } as const;
  return {
    root: { flex: 1, backgroundColor: c.bg },
    page: { flex: 1 },
    content: { width: "100%", maxWidth: 640, alignSelf: "center" },
    pressed: { opacity: 0.6 },
    // The computer, centred: its name over one line of how it stands.
    machine: { minHeight: 60, alignItems: "center", justifyContent: "center", paddingHorizontal: 16, maxWidth: "84%", alignSelf: "center", marginTop: -10 },
    machineNameRow: { flexDirection: "row", alignItems: "center", gap: 5, minWidth: 0, maxWidth: "100%" },
    machineName: { flexShrink: 1, fontFamily: SANS, fontSize: 20, lineHeight: 26, fontWeight: "600", letterSpacing: -0.45, color: c.fg },
    barRow: { flexDirection: "row", alignItems: "center", gap: 8, marginTop: 10, paddingHorizontal: 16 },
    // The segments sit a little above the first group, as a section switch above a list.
    segmentRow: { marginBottom: 16 },
    segmented: { flex: 1 },
    searchField: { flex: 1, height: 40, borderRadius: radius.pill, backgroundColor: c.search },
    searchInner: { flex: 1, flexDirection: "row", alignItems: "center", gap: 8, paddingHorizontal: 14 },
    status: { flexDirection: "row", alignItems: "center", gap: 6, minWidth: 0, marginTop: 3 },
    statusText: status,
    statusDown: { ...status, color: c.err },
    statusWait: { ...status, flexShrink: 0, color: c.warn },
    searchInput: { flex: 1, height: 36, paddingVertical: 0, fontFamily: SANS, fontSize: 15, color: c.fg },
    clear: { width: 16, height: 16, borderRadius: 8, alignItems: "center", justifyContent: "center", backgroundColor: c.fgFaint },
    bannerWrap: { marginBottom: 12, marginHorizontal: 16, borderRadius: radius.md, overflow: "hidden" },
    results: { marginHorizontal: 16, borderRadius: 14, overflow: "hidden", backgroundColor: c.group },
    skeleton: { marginTop: 24, marginHorizontal: 16, gap: 1, borderRadius: 14, overflow: "hidden" },
    skeletonRow: { height: 64, backgroundColor: c.group, opacity: 0.6 },
    empty: { alignItems: "center", paddingHorizontal: 36, paddingTop: 56 },
    emptyTile: { width: 52, height: 52, borderRadius: 14, alignItems: "center", justifyContent: "center", backgroundColor: c.group },
    emptyTitle: { fontFamily: SANS, fontSize: 17, lineHeight: 22, fontWeight: "600", letterSpacing: -0.3, color: c.fg, marginTop: 16, textAlign: "center" },
    emptyBody: { fontFamily: SANS, fontSize: 14, lineHeight: 20, color: c.fgFaint, marginTop: 6, textAlign: "center" },
    emptyAction: { marginTop: 18, minWidth: 180 },
    recent: { flexDirection: "row", flexWrap: "wrap", gap: 8, marginTop: -4 },
    recentChip: chip,
    recentChipOn: { ...chip, borderColor: c.accent, backgroundColor: c.accentMuted },
    recentText: chipText,
    recentTextOn: { ...chipText, color: c.fg },
    error: { fontFamily: MONO, fontSize: 12, lineHeight: 17, color: c.err, marginHorizontal: 2 },
    fab: { position: "absolute", right: 16 },
    fabBody: { flexDirection: "row", alignItems: "center", gap: 6, height: 44, paddingLeft: 14, paddingRight: 17 },
    fabText: { fontFamily: SANS, fontSize: 14, lineHeight: 18, fontWeight: "500", color: c.fg },
    actionsBody: { fontFamily: SANS, fontSize: 14, lineHeight: 20, color: c.fgMuted, marginTop: -4 },
  } as const;
}

/** A tab page: rendered again only when its own props change, not on every switch of tab. */
export const HomeScreen = memo(HomeScreenImpl);
