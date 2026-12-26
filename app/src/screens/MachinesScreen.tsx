import { memo, useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { RefreshControl, Text, View } from "react-native";
import Reanimated, { type SharedValue } from "react-native-reanimated";
import { AddComputerSheet, type AddStart } from "../components/AddComputerSheet";
import { CheckGlyph, ComputerGlyph, MoreGlyph, PlusGlyph, SettingsGlyph } from "../components/icons";
import { LargeTitle, PageBar, usePageScroll, usePageTop } from "../components/LargeTitle";
import { GlassTarget } from "../../modules/omp-glass/src";
import { TAB_BAR_HEIGHT } from "../components/TabBar";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { MachineSheet } from "../components/MachineSheet";
import { Button, ConfirmSheet, EmptyState, Group, IconButton, PressableScale, Row, SectionHeader, StateDot } from "../components/ui";
import { agoText, dotOf, summaryOf, type Probe } from "../probe";
import { SANS, radius, useColors, useStyles, type Palette } from "../theme";
import { displayName, machineLabel } from "../machines";
import type { Machine } from "../types";
import { useLanguage } from "../i18n/native.ts";
import { t } from "../i18n/index.ts";

/** A request to open the Add machine sheet, optionally pre-filled from a pairing link. */
export interface AddRequest {
  /** Distinguishes two requests for the same link. */
  nonce: number;
  /** An `omp-mobile://pair?...` link to pre-fill from; null opens the sheet empty. */
  link: string | null;
}

interface Props {
  machines: Machine[];
  /** The latest probe of each machine by id; missing until its first probe finished. */
  probes: ReadonlyMap<string, Probe>;
  onAdd: (machine: Machine) => void;
  /** Open the QR scanner. */
  onScan: () => void;
  /** Open the Add machine sheet; cleared with `onAddRequestHandled` once it is open. */
  addRequest: AddRequest | null;
  onAddRequestHandled: () => void;
  /** Open its sessions (the Sessions tab, or the first home while no computer is a tab yet). */
  onOpen: (machine: Machine) => void;
  onRemove: (machine: Machine) => void;
  onRename: (machine: Machine, label: string | undefined) => void;
  onSettings: () => void;
  refreshing: boolean;
  onRefresh: () => void;
  /** Shown as a tab under the tab bar; false while no computer is paired (this is the first screen then, settings behind a button). */
  tabbed: boolean;
  /** Where this page reports how much of it runs on under the tab bar; only as a tab. */
  under?: SharedValue<number>;
  /** The computer the Sessions tab shows: ticked in the list. */
  currentId?: string;
}

function MachinesScreenImpl({
  machines,
  probes,
  onAdd,
  onScan,
  addRequest,
  onAddRequestHandled,
  onOpen,
  onRemove,
  onRename,
  onSettings,
  refreshing,
  onRefresh,
  tabbed,
  under,
  currentId,
}: Props): ReactNode {
  // Memoized on its props: the language is read through t(), so subscribe to it here.
  useLanguage();
  const colors = useColors();
  const styles = useStyles(createStyles);
  const insets = useSafeAreaInsets();
  const page = usePageScroll(under);
  const top = usePageTop();
  /** How the Add computer sheet opened; null while it is closed. */
  const [adding, setAdding] = useState<AddStart | null>(null);
  const lastStart = useRef<AddStart>({ kind: "home" });
  if (adding !== null) lastStart.current = adding;
  const openAdd = useCallback(() => setAdding({ kind: "home" }), []);
  const closeAdd = useCallback(() => setAdding(null), []);

  /** The machine whose sheet is open. */
  const [sheet, setSheet] = useState<Machine | null>(null);
  const closeSheet = useCallback(() => setSheet(null), []);
  /** The machine whose removal is being confirmed. */
  const [removing, setRemoving] = useState<Machine | null>(null);
  // A pairing link opens the direct address filled in; the scanner's "Enter address" opens it empty.
  useEffect(() => {
    if (addRequest === null) return;
    onAddRequestHandled();
    setAdding({ kind: "direct", link: addRequest.link });
  }, [addRequest, onAddRequestHandled]);

  const confirmRemove = useCallback((machine: Machine) => setRemoving(machine), []);

  // "seen 5 min ago" is recomputed on each render; each probe round re-renders the list.
  const now = Date.now();
  const groups = { online: [] as Machine[], checking: [] as Machine[], down: [] as Machine[] };
  for (const machine of machines) groups[dotOf(probes.get(machine.id))].push(machine);
  const section = (title: string, items: Machine[]) => {
    if (!items.length) return null;
    return (
      <>
        <SectionHeader title={title} meta={String(items.length)} />
        <Group>
          {items.map((machine, index) => {
            const probe = probes.get(machine.id);
            const summary = summaryOf(probe, machine.lastSeen, now, machine);
            const chosen = machine.id === currentId;
            const pending = probe?.state === "online" && (chosen || machine.relay?.account === undefined) ? probe.waiting.length : 0;
            const checked = probe?.state === "online" && machine.lastSeen ? t("machines.checked", { ago: agoText(machine.lastSeen, now) }) : undefined;
            const label = machineLabel(machine, machines);
            const detail = [summary.text, machine.relay?.account, checked].filter(Boolean).join(" · ");
            return (
              <Row
                key={machine.id}
                title={label}
                dim={summary.dot === "down"}
                detail={
                  <View style={styles.state}>
                    <StateDot dot={summary.dot} />
                    <Text style={styles.detail} numberOfLines={2}>{detail}</Text>
                  </View>
                }
                leading={<ComputerGlyph size={20} color={summary.dot === "down" ? colors.fgFaint : colors.fg} />}
                trailing={
                  <View style={styles.trailing}>
                    {pending > 0 ? <Text style={styles.badge}>{pending}</Text> : null}
                    {chosen ? <CheckGlyph size={18} color={colors.accentV} /> : null}
                    <IconButton onPress={() => setSheet(machine)} label={t("machines.details", { name: label })}>
                      <MoreGlyph size={18} color={colors.fgMuted} />
                    </IconButton>
                  </View>
                }
                chevron={false}
                selected={tabbed ? chosen : undefined}
                last={index === items.length - 1}
                onPress={() => onOpen(machine)}
                onLongPress={() => setSheet(machine)}
                accessibilityLabel={[label, detail, pending > 0 && t("machines.waiting", { count: pending })].filter(Boolean).join(", ")}
              />
            );
          })}
        </Group>
      </>
    );
  };

  return (
    <View style={styles.root}>
      <GlassTarget ref={page.target} style={styles.page}>
      <Reanimated.ScrollView
        {...page.props}
        // A search typed on the Sessions tab keeps its keyboard up across a swipe here: the first tap is still a tap.
        keyboardShouldPersistTaps="handled"
        contentContainerStyle={[
          machines.length === 0 ? styles.emptyContent : styles.content,
          { paddingTop: top, paddingBottom: (tabbed ? TAB_BAR_HEIGHT : 0) + 24 + insets.bottom },
        ]}
        refreshControl={
          <RefreshControl
            refreshing={refreshing}
            onRefresh={onRefresh}
            tintColor={colors.fgMuted}
            colors={[colors.accent]}
            progressBackgroundColor={colors.overlay}
            progressViewOffset={top}
          />
        }
      >
        {machines.length === 0 ? (
          <EmptyState
            icon={<ComputerGlyph size={26} color={colors.fg} />}
            title={t("machines.empty.title")}
            body={t("machines.empty.body")}
            action={
              <View style={styles.emptyActions}>
                <Button label={t("machines.add")} onPress={openAdd} />
              </View>
            }
          />
        ) : (
          <>
            <View style={styles.bleed}><LargeTitle y={page.y} title={t("machines.title")} /></View>
            {section(t("machines.online"), groups.online)}
            {section(t("machines.checking"), groups.checking)}
            {section(t("machines.offline"), groups.down)}
            {tabbed ? <Text style={styles.hint}>{t("machines.hint")}</Text> : null}
            <PressableScale onPress={openAdd} style={styles.add} accessibilityRole="button" accessibilityLabel={t("machines.add")}>
              <PlusGlyph size={18} color={colors.fg} />
              <Text style={styles.addText}>{t("machines.add")}</Text>
            </PressableScale>
          </>
        )}
      </Reanimated.ScrollView>
      </GlassTarget>
      <PageBar
        y={page.y}
        target={page.target}
        title={t("machines.title")}
        right={
          machines.length > 0 || !tabbed ? (
            <>
              {machines.length > 0 ? (
                <IconButton onPress={openAdd} label={t("machines.add")}>
                  <PlusGlyph size={24} color={colors.fg} />
                </IconButton>
              ) : null}
              {tabbed ? null : (
                <IconButton onPress={onSettings} label={t("common.settings")}>
                  <SettingsGlyph size={22} color={colors.fg} />
                </IconButton>
              )}
            </>
          ) : undefined
        }
      />

      <MachineSheet
        machine={sheet}
        probe={sheet === null ? undefined : probes.get(sheet.id)}
        onOpen={onOpen}
        onRemove={confirmRemove}
        onRename={(machine, label) => {
          onRename(machine, label);
          setSheet((current) => (current === null || current.id !== machine.id ? current : { ...current, label }));
        }}
        onClose={closeSheet}
      />

      <ConfirmSheet
        visible={removing !== null}
        title={removing === null ? "" : t("machines.remove.title", { name: machineLabel(removing, machines) })}
        body={t("machines.remove.body")}
        action={t("common.remove")}
        danger
        onConfirm={() => {
          if (removing !== null) onRemove(removing);
        }}
        onClose={() => setRemoving(null)}
      />

      <AddComputerSheet
        visible={adding !== null}
        start={lastStart.current}
        machines={machines}
        onAdd={onAdd}
        onScan={() => {
          setAdding(null);
          onScan();
        }}
        onClose={closeAdd}
      />
    </View>
  );
}

function createStyles(c: Palette) {
  const detail = { flexShrink: 1, fontFamily: SANS, fontSize: 12.5, lineHeight: 17, color: c.fgMuted } as const;
  return {
    root: { flex: 1, backgroundColor: c.bg },
    page: { flex: 1 },
    content: { width: "100%", maxWidth: 600, alignSelf: "center", paddingHorizontal: 16 },
    bleed: { marginHorizontal: -16 },
    emptyContent: { flexGrow: 1 },
    emptyActions: { gap: 10 },
    trailing: { flexDirection: "row", alignItems: "center", gap: 2, marginRight: -8 },
    badge: { fontFamily: SANS, fontSize: 12, fontWeight: "600", lineHeight: 20, textAlign: "center", minWidth: 20, paddingHorizontal: 5, borderRadius: 10, color: "#fff", backgroundColor: c.badge },
    hint: { fontFamily: SANS, fontSize: 12.5, lineHeight: 17, color: c.fgFaint, marginTop: 8, marginHorizontal: 4 },
    add: { flexDirection: "row", alignItems: "center", justifyContent: "center", gap: 6, height: 44, marginTop: 16, borderRadius: radius.pill, backgroundColor: c.search },
    addText: { fontFamily: SANS, fontSize: 14, lineHeight: 18, fontWeight: "500", color: c.fg },
    detail,
    state: { flexDirection: "row", alignItems: "center", gap: 5 },
  } as const;
}

/** A tab page: rendered again only when its own props change, not on every switch of tab. */
export const MachinesScreen = memo(MachinesScreenImpl);
