import { bridgeContext } from "./Portal";
import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { Image, Pressable, StyleSheet, Text, View, useWindowDimensions } from "react-native";
import { listSessionFiles } from "../api";
import { useFileDownload, type DownloadState, type FileActions } from "../fileDownload";
import { MAX_PREVIEW_BYTES, humanSize, isImageFile, progressLabel, sentFileOf, writtenFiles, writtenPaths, type FileRef, type SentFile } from "../files";
import { resultText } from "../messages";
import { sentKey } from "../gallery";
import { t } from "../i18n/index.ts";
import { shortPath } from "../rows";
import { age } from "../sessionGroups";
import { MONO, SANS, radius, useColors, useStyles, type Palette } from "../theme";
import type { Machine, SessionFile, ToolItem } from "../types";
import { Spinner } from "./brand";
import { ArrowDownGlyph, CheckGlyph, FileGlyph, ShareGlyph } from "./icons";
import { useOpenInGallery } from "./ImageViewer";
import { Sheet, SheetScrollView } from "./ui";

/**
 * A chat's files on the computer (`files`): the daemon's list of what the
 * agent sent to the phone (null until fetched; on a daemon without
 * `sent-files`, not asked for), the directory it resolved paths in, and where
 * to download from. Null on a daemon without `files`. `own` is false in a
 * subagent's transcript: the session did not write its files itself, so a
 * step there offers only files the daemon lists.
 */
export interface FileLinksValue {
  machine: Machine;
  sessionId: string;
  cwd: string;
  list: SessionFile[] | null;
  own: boolean;
}

export const FileLinksContext = createContext<FileLinksValue | null>(null);
// Sheets draw above every screen: what this chat offers reaches into them.
bridgeContext(FileLinksContext);

/**
 * The files the agent sent in this session, fetched when the chat opens on a
 * daemon with `sent-files`, again after each turn (`turns` changes) and on
 * `refresh`. The directory is the daemon's (it may resolve links), else the
 * session's. `files` without `sent-files` still downloads what a step wrote.
 */
export function useSessionFiles(
  machine: Machine,
  sessionId: string,
  sessionCwd: string,
  files: boolean,
  sent: boolean,
  turns: number,
): { value: FileLinksValue | null; refresh: () => void; error: string | null; loading: boolean } {
  const [answer, setAnswer] = useState<{ cwd: string; files: SessionFile[] } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [asked, setAsked] = useState(0);
  const machineRef = useRef(machine);
  machineRef.current = machine;
  useEffect(() => {
    if (!sent) return undefined;
    let cancelled = false;
    setLoading(true);
    listSessionFiles(machineRef.current, sessionId, true)
      .then((next) => {
        if (cancelled) return;
        setAnswer(next);
        setError(null);
      })
      .catch((cause: unknown) => {
        if (!cancelled) setError(cause instanceof Error ? cause.message : String(cause));
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [asked, sessionId, sent, turns]);
  const refresh = useCallback(() => setAsked((value) => value + 1), []);
  const cwd = answer !== null && answer.cwd !== "" ? answer.cwd : sessionCwd;
  const list = answer?.files ?? null;
  const value = useMemo(() => (files ? { machine, sessionId, cwd, list, own: true } : null), [cwd, files, list, machine, sessionId]);
  return { value, refresh, error, loading };
}

/** The status line of a file: how far its download is, why it failed, what the last action did, or its size. */
function statusOf(state: DownloadState, size: number | undefined, exists: boolean): { text: string; tone: "muted" | "err" | "ok" } {
  switch (state.phase) {
    case "downloading":
      return { text: t("files.downloading", { progress: progressLabel(state.received, state.total) }), tone: "muted" };
    case "failed":
      return { text: state.message, tone: "err" };
    case "done":
      return { text: state.note ?? t("files.downloaded"), tone: "ok" };
    default:
      if (!exists) return { text: t("files.gone"), tone: "muted" };
      return { text: size !== undefined ? humanSize(size) : t("files.tapToOpen"), tone: "muted" };
  }
}

function FileLead({ state }: { state: DownloadState }): ReactNode {
  const styles = useStyles(createStyles);
  const colors = useColors();
  return (
    <View style={styles.lead}>
      {state.phase === "downloading" ? (
        <Spinner size={12} color={colors.accentB} />
      ) : state.phase === "done" ? (
        <CheckGlyph size={14} color={colors.ok} />
      ) : (
        <FileGlyph size={15} color={state.phase === "failed" ? colors.err : colors.fgMuted} />
      )}
    </View>
  );
}

/**
 * One file as a card: a tap opens it in the app the phone uses for its type
 * (downloading it first); the buttons on its right share it and save a copy
 * to the phone's Download/OMP. `onOpen` replaces the tap (an image opens the viewer).
 */
function FileCardView({
  name,
  meta,
  caption,
  size,
  exists,
  actions,
  onOpen,
  row = false,
}: {
  name: string;
  meta?: string;
  caption?: string;
  size: number | undefined;
  exists: boolean;
  actions: FileActions;
  onOpen?: () => void;
  row?: boolean;
}): ReactNode {
  const styles = useStyles(createStyles);
  const colors = useColors();
  const { state } = actions;
  const gone = !exists && state.phase !== "done";
  const status = statusOf(state, size, exists);
  const busy = state.phase === "downloading";
  return (
    <View style={[row ? styles.row : styles.card, gone && styles.gone]}>
      <Pressable
        onPress={onOpen ?? actions.view}
        disabled={gone}
        style={({ pressed }) => [styles.cardMain, pressed && styles.pressed]}
        accessibilityRole="button"
        accessibilityState={{ disabled: gone, busy }}
        accessibilityLabel={t("files.cardA11y", { name, status: status.text })}
        accessibilityHint={t("files.openHint")}
      >
        <FileLead state={state} />
        <View style={styles.cardText}>
          <Text style={styles.name} numberOfLines={1} ellipsizeMode="middle">
            {name}
          </Text>
          {caption !== undefined ? (
            <Text style={styles.caption} numberOfLines={2}>
              {caption}
            </Text>
          ) : null}
          {meta !== undefined && meta !== "" ? (
            <Text style={styles.meta} numberOfLines={1} ellipsizeMode="head">
              {meta}
            </Text>
          ) : null}
          <Text style={[styles.status, { color: status.tone === "err" ? colors.err : status.tone === "ok" ? colors.ok : colors.fgFaint }]} numberOfLines={2}>
            {status.text}
          </Text>
        </View>
      </Pressable>
      {gone ? null : (
        <View style={styles.buttons}>
          <Pressable onPress={actions.share} disabled={busy} hitSlop={6} style={({ pressed }) => [styles.button, pressed && styles.pressed]} accessibilityRole="button" accessibilityLabel={t("files.share")}>
            <ShareGlyph size={16} color={colors.fgMuted} />
          </Pressable>
          <Pressable onPress={actions.save} disabled={busy} hitSlop={6} style={({ pressed }) => [styles.button, pressed && styles.pressed]} accessibilityRole="button" accessibilityLabel={t("files.save")}>
            <ArrowDownGlyph size={16} color={colors.fgMuted} />
          </Pressable>
        </View>
      )}
    </View>
  );
}

/** A file a step wrote, in that step's sheet. */
function FileCard({ file, links }: { file: FileRef; links: FileLinksValue }): ReactNode {
  const actions = useFileDownload(links.machine, links.sessionId, file.path, file.name, file.entry?.size);
  return <FileCardView name={file.name} size={file.entry?.size} exists={file.entry?.exists !== false} actions={actions} />;
}

/**
 * In a step's sheet: the files a write or edit call wrote, to download on
 * purpose. The chat itself shows none of them. A subagent's step (`own`
 * false) offers only files the daemon lists, since the session did not write
 * them itself.
 */
export function ToolFiles({ tool, own }: { tool: ToolItem; own: boolean }): ReactNode {
  const links = useContext(FileLinksContext);
  const styles = useStyles(createStyles);
  const files = useMemo(() => {
    if (links === null) return [];
    const refs = writtenFiles(writtenPaths(tool), links.cwd, links.list);
    return own && links.own ? refs : refs.filter((ref) => ref.entry !== undefined);
  }, [links, own, tool]);
  if (links === null || files.length === 0) return null;
  return (
    <View style={styles.sheetCards}>
      {files.map((file) => (
        <FileCard key={file.path} file={file} links={links} />
      ))}
    </View>
  );
}

/**
 * Where the agent called `send_to_phone`: the file it sent. A picture shows
 * inline (downloaded as it appears, up to a size) and opens the image viewer;
 * anything else is a card that opens, shares or saves it. While the call runs
 * it says so; a refused send says why.
 */
export function SentFileRow({ tool }: { tool: ToolItem }): ReactNode {
  const styles = useStyles(createStyles);
  const colors = useColors();
  const links = useContext(FileLinksContext);
  const file = sentFileOf(tool);
  if (tool.status === "running") {
    return (
      <View style={styles.sentLine}>
        <Spinner size={11} color={colors.accentB} />
        <Text style={styles.sentText} numberOfLines={1}>
          {t("sent.sending")}
        </Text>
      </View>
    );
  }
  if (tool.status === "error") {
    const reason = resultText(tool.result)?.trim();
    return (
      <View style={styles.sentLine}>
        <View style={styles.errorDot} />
        <Text style={styles.sentError} numberOfLines={3}>
          {reason !== undefined && reason !== "" ? t("sent.failedWhy", { reason }) : t("sent.failed")}
        </Text>
      </View>
    );
  }
  if (file === undefined || links === null) {
    // A daemon older than its omp's plugin drops what the call recorded; one without `files` cannot hand it over.
    return (
      <View style={styles.sentLine}>
        <FileGlyph size={14} color={colors.fgMuted} />
        <Text style={styles.sentText} numberOfLines={2}>
          {file === undefined ? t("files.needsUpdate") : t("files.needsUpdateNamed", { name: file.name })}
        </Text>
      </View>
    );
  }
  return isImageFile(file.name) ? <SentImage file={file} links={links} /> : <SentCard file={file} links={links} />;
}

function SentCard({ file, links }: { file: SentFile; links: FileLinksValue }): ReactNode {
  const styles = useStyles(createStyles);
  const actions = useFileDownload(links.machine, links.sessionId, file.path, file.name, file.size);
  return (
    <View style={styles.sentCard}>
      <FileCardView name={file.name} caption={file.caption === file.name ? undefined : file.caption} size={file.size} exists actions={actions} />
    </View>
  );
}

/** The widest an inline picture is, and the tallest. */
const PREVIEW_WIDTH = 240;
const PREVIEW_HEIGHT = 300;

function SentImage({ file, links }: { file: SentFile; links: FileLinksValue }): ReactNode {
  const styles = useStyles(createStyles);
  const colors = useColors();
  const actions = useFileDownload(links.machine, links.sessionId, file.path, file.name, file.size);
  const openInGallery = useOpenInGallery();
  const [aspect, setAspect] = useState<number | undefined>(undefined);
  const { state, fetch } = actions;
  const small = file.size === undefined || file.size <= MAX_PREVIEW_BYTES;
  useEffect(() => {
    if (small && state.phase === "idle") void fetch();
  }, [fetch, small, state.phase]);
  if (!small) return <SentCard file={file} links={links} />;
  const uri = state.phase === "done" ? state.uri : state.phase === "failed" ? state.uri : undefined;
  const ratio = aspect ?? 4 / 3;
  const width = Math.min(PREVIEW_WIDTH, PREVIEW_HEIGHT * ratio);
  const open = () => {
    if (!openInGallery(sentKey(file.path))) actions.view();
  };
  return (
    <View style={styles.sentImage}>
      <Pressable
        onPress={uri !== undefined ? open : () => void fetch()}
        style={({ pressed }) => [styles.preview, { width, height: width / ratio }, pressed && styles.pressed]}
        accessibilityRole="imagebutton"
        accessibilityLabel={t("sent.imageA11y", { name: file.name })}
      >
        {uri !== undefined ? (
          <Image
            source={{ uri }}
            style={StyleSheet.absoluteFill}
            resizeMode="cover"
            onLoad={(event) => {
              const { width: w, height: h } = event.nativeEvent.source;
              if (w > 0 && h > 0) setAspect(Math.max(0.5, Math.min(2, w / h)));
            }}
          />
        ) : state.phase === "failed" ? (
          <Text style={styles.previewError}>{state.message}</Text>
        ) : (
          <Spinner size={14} color={colors.accentB} />
        )}
      </Pressable>
      <Text style={styles.previewCaption} numberOfLines={2}>
        {file.caption ?? file.name}
      </Text>
    </View>
  );
}

/** What the agent sent in this session, from the chat header, newest first. */
export function SessionFilesSheet({
  visible,
  links,
  loading,
  error,
  onClose,
}: {
  visible: boolean;
  links: FileLinksValue | null;
  loading: boolean;
  error: string | null;
  onClose: () => void;
}): ReactNode {
  const styles = useStyles(createStyles);
  const { height } = useWindowDimensions();
  const list = links?.list ?? null;
  return (
    <Sheet visible={visible} title={t("files.title")} onClose={onClose} scroll={false}>
      <SheetScrollView style={{ maxHeight: height * 0.72 }} contentContainerStyle={styles.sheetList}>
        {links === null ? null : list === null || (list.length === 0 && loading) ? (
          <Text style={styles.note}>{error !== null ? t("files.loadFailed", { error }) : t("files.loading")}</Text>
        ) : list.length === 0 ? (
          <Text style={styles.note}>{t("files.empty")}</Text>
        ) : (
          list.map((entry) => <SessionFileRow key={entry.path} entry={entry} links={links} onClose={onClose} />)
        )}
        {list !== null && error !== null ? <Text style={styles.noteErr}>{t("files.loadFailed", { error })}</Text> : null}
      </SheetScrollView>
    </Sheet>
  );
}

function SessionFileRow({ entry, links, onClose }: { entry: SessionFile; links: FileLinksValue; onClose: () => void }): ReactNode {
  const actions = useFileDownload(links.machine, links.sessionId, entry.path, entry.name, entry.size);
  const openInGallery = useOpenInGallery();
  // The folder, relative to the session's; nothing for the session's own folder.
  const folder = entry.path.slice(0, entry.path.lastIndexOf("/")) || "/";
  const where = folder === links.cwd.replace(/\/+$/, "") ? "" : shortPath(folder, links.cwd);
  const meta = [where, entry.mtime !== undefined && entry.exists ? age(entry.mtime) : ""].filter((part) => part !== "").join(" · ");
  const image = isImageFile(entry.name);
  const open = image
    ? () => {
        // A picture opens over the chat in the viewer, where the chat still shows it; the sheet steps aside.
        if (openInGallery(sentKey(entry.path))) onClose();
        else actions.view();
      }
    : undefined;
  return <FileCardView row name={entry.name} meta={meta} size={entry.size} exists={entry.exists} actions={actions} onOpen={open} />;
}

function createStyles(c: Palette) {
  const card = {
    flexDirection: "row",
    alignItems: "center",
    borderRadius: radius.md,
    backgroundColor: c.well,
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: c.border,
  } as const;
  const line = { fontFamily: SANS, fontSize: 13, lineHeight: 18 } as const;
  return {
    sheetCards: { gap: 6 },
    card: { ...card, minHeight: 48, maxWidth: "100%" },
    row: { ...card, minHeight: 56 },
    cardMain: { flex: 1, flexDirection: "row", alignItems: "center", gap: 9, paddingLeft: 11, paddingRight: 4, paddingVertical: 8, minWidth: 0 },
    gone: { opacity: 0.55 },
    pressed: { opacity: 0.7 },
    lead: { width: 16, alignItems: "center" },
    cardText: { flexShrink: 1, minWidth: 0 },
    name: { fontFamily: SANS, fontSize: 13.5, lineHeight: 18, fontWeight: "600", color: c.fg },
    caption: { ...line, color: c.fgMuted },
    status: { fontFamily: MONO, fontSize: 11, lineHeight: 15 },
    meta: { fontFamily: MONO, fontSize: 11, lineHeight: 15, color: c.fgMuted },
    buttons: { flexDirection: "row", paddingRight: 4 },
    button: { width: 40, height: 44, alignItems: "center", justifyContent: "center" },
    sheetList: { gap: 6, paddingBottom: 8 },
    note: { fontFamily: SANS, fontSize: 14, lineHeight: 20, color: c.fgMuted, paddingVertical: 8 },
    noteErr: { fontFamily: SANS, fontSize: 13, lineHeight: 18, color: c.err, paddingVertical: 4 },
    sentLine: { flexDirection: "row", alignItems: "center", gap: 8, minHeight: 24 },
    sentText: { ...line, flex: 1, color: c.fgMuted },
    sentError: { ...line, flex: 1, color: c.err },
    errorDot: { width: 6, height: 6, borderRadius: 3, backgroundColor: c.err, marginHorizontal: 2 },
    sentCard: { maxWidth: 360 },
    sentImage: { alignSelf: "flex-start", gap: 6 },
    preview: { borderRadius: radius.lg, overflow: "hidden", backgroundColor: c.inset, alignItems: "center", justifyContent: "center" },
    previewError: { ...line, color: c.err, paddingHorizontal: 12, textAlign: "center" },
    previewCaption: { ...line, color: c.fgMuted, maxWidth: PREVIEW_WIDTH },
  } as const;
}
