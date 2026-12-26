import { randomUUID } from "expo-crypto";
import { memo, useEffect, useRef, useState, type ReactNode } from "react";
import { Alert, Keyboard, RefreshControl, Text, TextInput, View } from "react-native";
import Reanimated, { type SharedValue } from "react-native-reanimated";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { GlassTarget } from "../../modules/omp-glass/src";
import {
  createAutomation, HttpError, listAutomations, removeAutomation, setAutomationEnabled,
  type Automation, type AutomationDraft, type AutomationList,
} from "../api";
import { localMinute, parseLocalMinute, scheduleTime } from "../automationTime";
import { Segmented } from "../components/controls";
import { AutomationGlyph, PlusGlyph } from "../components/icons";
import { LargeTitle, PageBar, usePageScroll, usePageTop } from "../components/LargeTitle";
import { TAB_BAR_HEIGHT } from "../components/TabBar";
import { Button, EmptyState, Group, IconButton, Sheet } from "../components/ui";
import { t } from "../i18n/index.ts";
import { useLanguage } from "../i18n/native.ts";
import { displayName } from "../machines";
import { MONO, SANS, useColors, useStyles, type Palette } from "../theme";
import type { Machine, SessionSummary } from "../types";

interface Props {
  machine: Machine;
  active: boolean;
  under: SharedValue<number>;
  onOpen: (machine: Machine, session: SessionSummary) => void;
}

const STARTS = ["minute", "hour", "custom"] as const;
const REPEATS = ["once", "hourly", "daily", "weekly"] as const;

function NewAutomation({ name, cwd, busy, onSubmit }: {
  name: string;
  cwd: string;
  busy: boolean;
  onSubmit: (draft: AutomationDraft) => void;
}): ReactNode {
  const colors = useColors();
  const styles = useStyles(createStyles);
  const [prompt, setPrompt] = useState("");
  const [directory, setDirectory] = useState(cwd);
  const [start, setStart] = useState<typeof STARTS[number]>("minute");
  const [custom, setCustom] = useState(() => localMinute(Date.now() + 3_600_000));
  const [repeat, setRepeat] = useState<AutomationDraft["repeat"]>("once");
  const [draft, setDraft] = useState<AutomationDraft>();

  function review() {
    Keyboard.dismiss();
    const now = Date.now();
    const at = start === "custom" ? parseLocalMinute(custom) : now + (start === "minute" ? 60_000 : 3_600_000);
    if (at === undefined || at <= now) {
      Alert.alert(t("automation.future"));
      return;
    }
    setDraft({ id: randomUUID().toLowerCase(), cwd: directory.trim(), prompt: prompt.trim(), at, repeat });
  }

  if (draft) {
    return (
      <>
        <Text accessibilityRole="header" style={styles.title}>{t("automation.confirm", { name })}</Text>
        <Text style={styles.body}>{t(`automation.${draft.repeat}`)} · {scheduleTime(draft.at)}</Text>
        <Text style={styles.path}>{draft.cwd}</Text>
        <Text style={styles.quote}>{draft.prompt}</Text>
        <Text style={styles.body}>{t("automation.policy")}</Text>
        <Text style={styles.body}>{t("automation.how")}</Text>
        <View style={styles.actions}>
          <View style={styles.flex}><Button kind="plain" label={t("common.back")} onPress={() => setDraft(undefined)} disabled={busy} /></View>
          <View style={styles.flex}><Button label={t("automation.schedule")} onPress={() => onSubmit(draft)} busy={busy} /></View>
        </View>
      </>
    );
  }
  return (
    <>
      <Text style={styles.label}>{t("automation.prompt")}</Text>
      <TextInput
        value={prompt} onChangeText={setPrompt} multiline maxLength={4096} accessibilityLabel={t("automation.prompt")}
        placeholder={t("automation.example")} placeholderTextColor={colors.fgFaint} style={[styles.input, styles.prompt]}
      />
      <Text style={styles.label}>{t("automation.cwd", { name })}</Text>
      <TextInput
        value={directory} onChangeText={setDirectory} accessibilityLabel={t("automation.cwd", { name })}
        autoCorrect={false} autoCapitalize="none" style={styles.input} maxLength={4096}
      />
      <Text style={styles.label}>{t("automation.start")}</Text>
      <Segmented options={STARTS.map((key) => ({ key, label: t(`automation.${key}`) }))} value={start} onChange={setStart} />
      {start === "custom" ? (
        <>
          <Text style={styles.label}>{t("automation.date")}</Text>
          <TextInput
            value={custom} onChangeText={setCustom} accessibilityLabel={t("automation.date")}
            autoCorrect={false} autoCapitalize="none" style={styles.input} selectTextOnFocus
          />
        </>
      ) : null}
      <Text style={styles.label}>{t("automation.repeat")}</Text>
      <Segmented options={REPEATS.map((key) => ({ key, label: t(`automation.${key}`) }))} value={repeat} onChange={setRepeat} />
      <Button label={t("automation.review")} disabled={!prompt.trim() || !directory.trim()} onPress={review} />
    </>
  );
}

function MachineAutomations({ machine, active, under, onOpen }: Props): ReactNode {
  useLanguage();
  const name = displayName(machine);
  const title = t("home.tab.automations");
  const colors = useColors();
  const styles = useStyles(createStyles);
  const page = usePageScroll(under);
  const top = usePageTop();
  const insets = useSafeAreaInsets();
  const [data, setData] = useState<AutomationList | null>();
  const [failed, setFailed] = useState(false);
  const [refresh, setRefresh] = useState(0);
  const [refreshing, setRefreshing] = useState(false);
  const [adding, setAdding] = useState(false);
  const [busy, setBusy] = useState(false);
  const writing = useRef(false);

  // Only transport changes restart a load. Probes refresh lastSeen during relay requests.
  useEffect(() => {
    if (!active || busy) return;
    const controller = new AbortController();
    const { signal } = controller;
    let timer: ReturnType<typeof setTimeout>;
    async function load(negotiate: boolean) {
      try {
        const result = await listAutomations(machine, negotiate, signal);
        if (signal.aborted || writing.current) return;
        setFailed(false);
        setData(result);
        if (!result) return;
        const delay = result.automations.reduce((ms, job) => {
          if (job.last?.status === "running") return Math.min(ms, 4000);
          return job.nextAt === null ? ms : Math.min(ms, Math.max(2000, job.nextAt - Date.now() + 1000));
        }, 20_000);
        timer = setTimeout(() => void load(false), delay);
      } catch {
        if (!signal.aborted && !writing.current) setFailed(true);
      } finally {
        if (!signal.aborted) setRefreshing(false);
      }
    }
    void load(true);
    return () => {
      controller.abort();
      clearTimeout(timer);
    };
  }, [active, machine.url, machine.token, machine.relay?.serverUrl, machine.relay?.hostDeviceId, machine.relay?.account, busy, refresh]);

  async function save(write: () => Promise<AutomationList>) {
    if (writing.current) return;
    writing.current = true;
    setBusy(true);
    try {
      setData(await write());
      setFailed(false);
      setAdding(false);
    } catch (error) {
      const status = error instanceof HttpError ? error.status : 0;
      Alert.alert(t(status === 400 ? "automation.invalid" : status === 409 ? "automation.limit" : "automation.saveFailed"));
    } finally {
      writing.current = false;
      setBusy(false);
    }
  }

  function toggle(job: Automation) {
    if (job.nextAt !== null) {
      void save(() => setAutomationEnabled(machine, job.id, false));
      return;
    }
    Alert.alert(t("automation.resumeTitle", { name }), `${t(`automation.${job.repeat}`)} · ${job.cwd}\n\n${job.prompt}\n\n${t("automation.policy")}`, [
      { text: t("common.cancel"), style: "cancel" },
      { text: t("automation.resume"), onPress: () => void save(() => setAutomationEnabled(machine, job.id, true)) },
    ]);
  }

  function remove(job: Automation) {
    Alert.alert(t("automation.remove"), `${job.prompt}\n\n${t("automation.removeBody")}`, [
      { text: t("common.cancel"), style: "cancel" },
      { text: t("common.remove"), style: "destructive", onPress: () => void save(() => removeAutomation(machine, job.id)) },
    ]);
  }

  const reload = () => { setRefreshing(true); setRefresh((value) => value + 1); };
  const add = () => setAdding(true);
  const icon = <AutomationGlyph size={28} color={colors.fg} />;
  return (
    <View style={styles.root}>
      <GlassTarget ref={page.target} style={styles.flex}>
        <Reanimated.ScrollView
          {...page.props}
          refreshControl={<RefreshControl refreshing={refreshing} onRefresh={reload} progressViewOffset={top} tintColor={colors.fg} />}
          contentContainerStyle={[styles.content, { paddingTop: top, paddingBottom: TAB_BAR_HEIGHT + 24 + insets.bottom }]}
        >
          <View style={styles.bleed}><LargeTitle y={page.y} title={title} /></View>
          <Text style={styles.machine}>{name}</Text>
          {failed || data === null ? (
            <EmptyState icon={icon} title={t(failed ? "automation.loadFailed" : "automation.upgrade")}
              action={<Button kind="plain" label={t("common.retry")} onPress={reload} busy={refreshing} />} />
          ) : !data ? (
            <Text style={styles.body}>{t("automation.loading")}</Text>
          ) : !data.automations.length ? (
            <EmptyState icon={icon} title={t("automation.empty")} body={t("automation.how")}
              action={<Button label={t("automation.new")} onPress={add} />} />
          ) : (
            <View style={styles.list}>
              {data.automations.map((job) => {
                const { session, last, nextAt } = job;
                const paused = nextAt === null && job.repeat !== "once";
                return (
                  <Group key={job.id}>
                    <View style={styles.card}>
                      <Text style={styles.label}>{t(`automation.${job.repeat}`)}{paused ? ` · ${t("automation.paused")}` : ""}</Text>
                      <Text style={styles.title} selectable>{job.prompt}</Text>
                      <Text style={styles.path} numberOfLines={2}>{job.cwd}</Text>
                      {nextAt === null ? null : <Text style={styles.body}>{t("automation.next", { time: scheduleTime(nextAt) })}</Text>}
                      {last ? (
                        <Text accessibilityLiveRegion="polite" style={[styles.body, last.status === "failed" && styles.error]}>
                          {last.status === "running" && session?.waiting ? t("automation.waiting") : t(`automation.${last.status}`)} · {scheduleTime(last.at)}
                        </Text>
                      ) : null}
                      {session ? <Button label={t("automation.open")} onPress={() => onOpen(machine, session)} /> : null}
                      <View style={styles.actions}>
                        {job.repeat !== "once" ? (
                          <View style={styles.flex}>
                            <Button label={t(paused ? "automation.resume" : "automation.pause")} disabled={busy} kind="plain" onPress={() => toggle(job)} />
                          </View>
                        ) : null}
                        <View style={styles.flex}><Button label={t("common.remove")} disabled={busy} kind="danger" onPress={() => remove(job)} /></View>
                      </View>
                    </View>
                  </Group>
                );
              })}
              <Text style={styles.body}>{t("automation.how")}</Text>
            </View>
          )}
        </Reanimated.ScrollView>
      </GlassTarget>
      <PageBar y={page.y} target={page.target} title={title} right={data && !failed ? (
        <IconButton label={t("automation.new")} onPress={add} disabled={busy}><PlusGlyph color={colors.fg} /></IconButton>
      ) : undefined} />
      <Sheet visible={adding} title={t("automation.new")} onClose={() => setAdding(false)}>
        {adding && data ? (
          <NewAutomation name={name} cwd={data.cwd} busy={busy} onSubmit={(draft) => void save(() => createAutomation(machine, draft))} />
        ) : null}
      </Sheet>
    </View>
  );
}

export const AutomationsScreen = memo(MachineAutomations);

function createStyles(c: Palette) {
  return {
    root: { flex: 1, backgroundColor: c.bg },
    flex: { flex: 1 },
    content: { width: "100%", maxWidth: 600, alignSelf: "center", paddingHorizontal: 16 },
    bleed: { marginHorizontal: -16 },
    machine: { marginLeft: 4, marginBottom: 18, fontFamily: SANS, fontSize: 16, color: c.fgMuted },
    list: { gap: 16 },
    card: { gap: 10, padding: 16 },
    actions: { flexDirection: "row", gap: 10 },
    title: { fontFamily: SANS, fontSize: 17, lineHeight: 23, fontWeight: "600", color: c.fg },
    label: { fontFamily: SANS, fontWeight: "600", fontSize: 14, color: c.fgMuted },
    body: { fontFamily: SANS, fontSize: 14, lineHeight: 20, color: c.fgMuted },
    path: { fontFamily: MONO, fontSize: 13, color: c.fgMuted },
    quote: { fontFamily: SANS, fontSize: 16, lineHeight: 22, color: c.fg, padding: 12, backgroundColor: c.well, borderRadius: 12 },
    input: { fontFamily: SANS, fontSize: 16, color: c.fg, backgroundColor: c.well, borderRadius: 12, padding: 12, minHeight: 46 },
    prompt: { minHeight: 84, maxHeight: 168, textAlignVertical: "top" },
    error: { color: c.err },
  } as const;
}
