import { memo, useEffect, useMemo, useState, type ReactNode, type Ref, type RefObject } from "react";
import { BackHandler, Image, Pressable, StyleSheet, Text, TextInput, View, type StyleProp, type ViewStyle } from "react-native";
import Reanimated, { ReduceMotion, useAnimatedStyle, useReducedMotion, useSharedValue, withTiming } from "react-native-reanimated";
import Svg, { Circle } from "react-native-svg";
import type { Attachment, FileAttachment } from "../attachments";
import { humanSize, progressLabel } from "../files";
import { QUICK, QUICK_CSS, popIn, popOut } from "../motion";
import { levelLabel } from "../ompText";
import { t } from "../i18n/index.ts";
import { useDraft } from "../drafts";
import { MONO, SANS, radius, useColors, useStyles, type Palette } from "../theme";
import { BrandMark, Spinner } from "./brand";
import { CameraGlyph, CloseGlyph, FileGlyph, ImageGlyph, PlusGlyph, SendGlyph, StopGlyph } from "./icons";
import { GlassPanel } from "./Glass";
import { PressableScale } from "./ui";

/** The field's least height: one line, with `+` and send inside it. */
const ROW = 48;

/**
 * The message box as separate pieces of the app's glass over `glass` (the
 * transcript): two small chips of session facts (model and thinking, context
 * use), then the field, one capsule holding `+` for photos, attached photos,
 * the text and send or stop. Messages OMP holds for its next step
 * sit on their own glass above.
 */
export const Composer = memo(function Composer({
  draftKey,
  attachments,
  onRemoveAttachment,
  onAttach,
  canAttach,
  canFiles,
  streaming,
  connected,
  offline = false,
  readOnly,
  onSend,
  onStop,
  model,
  level,
  contextPercent,
  queued,
  onModel,
  inputRef,
  glass,
}: {
  /** Where the typed text lives (`drafts.ts`): it outlives this screen, and a keystroke renders only the composer. */
  draftKey: string;
  attachments: readonly Attachment[];
  onRemoveAttachment: (id: string) => void;
  onAttach: (source: "library" | "camera" | "file") => void;
  /** The computer accepts photos; when false `+` explains instead of opening the menu. */
  canAttach: boolean;
  /** The computer accepts any file (`prompt-files`): the menu offers one. */
  canFiles: boolean;
  streaming: boolean;
  connected: boolean;
  /** The computer has not been reached for a while: nothing can be sent until it is. */
  offline?: boolean;
  /** The session cannot take messages (it failed to open). */
  readOnly: boolean;
  onSend: () => void;
  onStop: () => void;
  model: string;
  level: string | undefined;
  contextPercent: number | undefined;
  /** Messages OMP holds for its next step (steers, then follow-ups), as sent. */
  queued: readonly string[];
  onModel: () => void;
  /** The text field, measured on send so the message flies from where it was typed. */
  inputRef?: Ref<TextInput>;
  /** What the glass shows: the transcript, a `GlassTarget` beside the composer. */
  glass: RefObject<View | null>;
}): ReactNode {
  const styles = useStyles(createStyles);
  const colors = useColors();
  const [menu, setMenu] = useState(false);
  const [draft, setDraft] = useDraft(draftKey);
  const hasContent = draft.trim() !== "" || attachments.length > 0;
  const mode: "send" | "stop" | "idle" = hasContent ? "send" : streaming ? "stop" : "idle";
  // A file the computer does not have whole yet holds the message back.
  const waiting = attachments.some((item) => item.kind === "file" && item.upload.phase !== "done");
  const disabled = readOnly || !connected || mode === "idle" || (mode === "send" && waiting);
  const action = mode === "stop" ? onStop : onSend;
  const reduced = useReducedMotion();
  // The menu grows out of the `+` it hangs over and shrinks back into it.
  const menuIn = useMemo(() => popIn(reduced), [reduced]);
  const menuOut = useMemo(() => popOut(reduced), [reduced]);
  // Back closes the open menu first, as it would a popover; it must not leave the chat under it.
  // Registered while open only: the newest handler runs first, ahead of the app's pop.
  useEffect(() => {
    if (!menu) return undefined;
    const subscription = BackHandler.addEventListener("hardwareBackPress", () => {
      setMenu(false);
      return true;
    });
    return () => subscription.remove();
  }, [menu]);
  const pick = (source: "library" | "camera" | "file") => {
    setMenu(false);
    onAttach(source);
  };
  return (
    <View style={styles.root}>
      {queued.length > 0 ? (
        <GlassPanel target={glass} radius={18}>
          <View style={styles.queue} accessibilityLabel={t("composer.queued", { count: queued.length })}>
            {queued.slice(0, MAX_QUEUED).map((text, index) => (
              <View key={index} style={styles.queueRow}>
                <Text style={styles.queueLabel} maxFontSizeMultiplier={1.2}>
                  {t("composer.queuedLabel")}
                </Text>
                <Text style={styles.queueText} numberOfLines={1} maxFontSizeMultiplier={1.2}>
                  {text.replace(/\s+/g, " ").trim()}
                </Text>
              </View>
            ))}
            {queued.length > MAX_QUEUED ? (
              <Text style={styles.queueLabel} maxFontSizeMultiplier={1.2}>
                {t("composer.queuedMore", { count: queued.length - MAX_QUEUED })}
              </Text>
            ) : null}
          </View>
        </GlassPanel>
      ) : null}
      <View style={styles.meta}>
        <PressableScale
          onPress={onModel}
          scale={0.94}
          accessibilityRole="button"
          accessibilityLabel={level !== undefined ? t("composer.modelLevelA11y", { model, level: levelLabel(level) }) : t("composer.modelA11y", { model })}
          hitSlop={6}
          style={styles.chipModel}
        >
          <GlassPanel target={glass} radius={CHIP / 2}>
            <View style={styles.chip}>
              <BrandMark size={10} />
              <Text style={styles.chipStrong} numberOfLines={1} maxFontSizeMultiplier={1.2}>
                {model}
              </Text>
              {level !== undefined ? (
                <Text style={styles.chipLevel} maxFontSizeMultiplier={1.2}>
                  · {levelLabel(level)}
                </Text>
              ) : null}
            </View>
          </GlassPanel>
        </PressableScale>
        {contextPercent !== undefined ? (
          <GlassPanel target={glass} radius={CHIP / 2}>
            <View style={styles.chip} accessible accessibilityLabel={t("composer.contextA11y", { percent: Math.round(contextPercent) })}>
              <Ring percent={contextPercent} />
              <Text style={styles.chipText} maxFontSizeMultiplier={1.2}>
                {Math.round(contextPercent)}%
              </Text>
            </View>
          </GlassPanel>
        ) : null}
      </View>
      <View>
      {menu ? (
        <Reanimated.View entering={menuIn} exiting={menuOut} style={styles.menu}>
          <GlassPanel target={glass} radius={radius.xl}>
            <View style={styles.menuBody}>
              <MenuItem icon={<ImageGlyph size={18} color={colors.fg} />} label={t("composer.library")} onPress={() => pick("library")} />
              <View style={styles.menuDivider} />
              <MenuItem icon={<CameraGlyph size={18} color={colors.fg} />} label={t("composer.camera")} onPress={() => pick("camera")} />
              {canFiles ? (
                <>
                  <View style={styles.menuDivider} />
                  <MenuItem icon={<FileGlyph size={18} color={colors.fg} />} label={t("composer.file")} onPress={() => pick("file")} />
                </>
              ) : null}
            </View>
          </GlassPanel>
        </Reanimated.View>
      ) : null}
      <View style={styles.row}>
        <GlassPanel target={glass} radius={ROW / 2} style={[styles.field, readOnly && styles.off]}>
          {attachments.length > 0 ? (
            <View style={styles.attachments}>
              {attachments.map((item) => (
                <View key={item.id} style={item.kind === "file" ? styles.fileChip : styles.attachment}>
                  {item.kind === "file" ? <FileChip file={item} /> : <Image source={{ uri: item.uri }} style={styles.attachmentImage} />}
                  <Pressable
                    onPress={() => onRemoveAttachment(item.id)}
                    hitSlop={8}
                    style={styles.attachmentRemove}
                    accessibilityRole="button"
                    accessibilityLabel={item.kind === "file" ? t("composer.removeFile", { name: item.name }) : t("composer.removePhoto")}
                  >
                    <CloseGlyph size={10} color={colors.fg} />
                  </Pressable>
                </View>
              ))}
            </View>
          ) : null}
          <View style={styles.inputRow}>
            {/* `+` sits inside the field at its left, on the last line when the text grows. */}
            <PressableScale
              onPress={() => (canAttach ? setMenu((open) => !open) : onAttach("library"))}
              disabled={readOnly}
              scale={0.92}
              hitSlop={6}
              style={styles.plus}
              accessibilityRole="button"
              accessibilityLabel={t("composer.attach")}
              accessibilityState={{ expanded: menu }}
            >
              {/* Open, the `+` is solid: the menu over it is what it holds. */}
              <Reanimated.View style={[styles.plusFill, menu && styles.plusFillOn]} />
              <Reanimated.View style={[styles.plusGlyph, menu && styles.plusTurned]}>
                <PlusGlyph size={20} color={menu ? colors.fgInverse : colors.fg} />
              </Reanimated.View>
            </PressableScale>
            <TextInput
              ref={inputRef}
              value={draft}
              onChangeText={setDraft}
              onFocus={() => setMenu(false)}
              editable={!readOnly}
              placeholder={
                readOnly
                  ? t("composer.placeholder.closed")
                  : offline
                    ? t("composer.placeholder.offline")
                    : streaming
                      ? t("composer.placeholder.steer")
                      : t("composer.placeholder")
              }
              placeholderTextColor={colors.fgFaint}
              selectionColor={colors.ring}
              cursorColor={colors.tint}
              multiline
              style={styles.input}
            />
            <PressableScale
              onPress={action}
              disabled={disabled && mode !== "stop"}
              accessibilityRole="button"
              accessibilityLabel={mode === "stop" ? t("composer.stop") : t("composer.send")}
              hitSlop={6}
              style={styles.action}
              scale={0.94}
            >
              {/* All three faces stay mounted and crossfade, so send ↔ stop morphs instead of swapping. */}
              <Face active={mode === "send" && !disabled} reduced={reduced} style={styles.faceSend}>
                <SendGlyph size={16} color={colors.bg} />
              </Face>
              <Face active={mode !== "stop" && disabled} reduced={reduced} style={styles.faceOff}>
                <SendGlyph size={16} color={colors.fgGhost} />
              </Face>
              <Face active={mode === "stop"} reduced={reduced} style={styles.faceStop}>
                <StopGlyph size={11} color={colors.fabFg} />
              </Face>
            </PressableScale>
          </View>
        </GlassPanel>
      </View>
      </View>
    </View>
  );
});

/** Small, so the face that leaves and the one that arrives overlap without either reading as a pop. */
const FACE_SCALE = 0.8;

/** One face of the send/stop button, faded and scaled in while `active`, out otherwise. */
function Face({ active, reduced, style, children }: { active: boolean; reduced: boolean; style?: StyleProp<ViewStyle>; children: ReactNode }): ReactNode {
  const styles = useStyles(createStyles);
  const shown = useSharedValue(active ? 1 : 0);
  useEffect(() => {
    // Under reduced motion the crossfade stays (it explains the change) and the scale goes.
    shown.set(withTiming(active ? 1 : 0, { ...QUICK, reduceMotion: ReduceMotion.Never }));
  }, [active, shown]);
  const animated = useAnimatedStyle(() => {
    const v = shown.get();
    return { opacity: v, transform: [{ scale: reduced ? 1 : FACE_SCALE + (1 - FACE_SCALE) * v }] };
  }, [reduced]);
  return (
    <Reanimated.View style={[styles.face, style, animated]} pointerEvents="none">
      {children}
    </Reanimated.View>
  );
}

function MenuItem({ icon, label, onPress }: { icon: ReactNode; label: string; onPress: () => void }): ReactNode {
  const styles = useStyles(createStyles);
  return (
    <Pressable onPress={onPress} style={({ pressed }) => [styles.menuItem, pressed && styles.menuItemPressed]} accessibilityRole="button">
      {icon}
      <Text style={styles.menuText}>{label}</Text>
    </Pressable>
  );
}

/** A picked file in the field: its name, then how its upload stands (size once the computer has it, why it failed). */
function FileChip({ file }: { file: FileAttachment }): ReactNode {
  const styles = useStyles(createStyles);
  const colors = useColors();
  const { upload } = file;
  const status =
    upload.phase === "uploading" ? t("attachments.uploading", { progress: progressLabel(upload.received, file.size) }) : upload.phase === "failed" ? upload.message : humanSize(file.size);
  return (
    <View style={[styles.fileBody, upload.phase === "failed" && styles.fileFailed]} accessible accessibilityLabel={`${file.name}, ${status}`}>
      {upload.phase === "uploading" ? <Spinner size={12} color={colors.accentB} /> : <FileGlyph size={16} color={upload.phase === "failed" ? colors.err : colors.fgMuted} />}
      <View style={styles.fileText}>
        <Text style={styles.fileName} numberOfLines={1} ellipsizeMode="middle" maxFontSizeMultiplier={1.2}>
          {file.name}
        </Text>
        <Text style={upload.phase === "failed" ? styles.fileError : styles.fileMeta} numberOfLines={upload.phase === "failed" ? 2 : 1} maxFontSizeMultiplier={1.2}>
          {status}
        </Text>
      </View>
    </View>
  );
}

/** Context used, as a thin ring: cyan, warn above 80 %. */
function Ring({ percent }: { percent: number }): ReactNode {
  const colors = useColors();
  const size = 13;
  const stroke = 2;
  const r = (size - stroke) / 2;
  const length = 2 * Math.PI * r;
  const shown = Math.max(0, Math.min(100, percent));
  return (
    <Svg width={size} height={size} style={{ transform: [{ rotate: "-90deg" }] }}>
      <Circle cx={size / 2} cy={size / 2} r={r} stroke={colors.well} strokeWidth={stroke} fill="none" />
      <Circle
        cx={size / 2}
        cy={size / 2}
        r={r}
        stroke={shown >= 80 ? colors.warn : colors.cyan}
        strokeWidth={stroke}
        fill="none"
        strokeLinecap="round"
        strokeDasharray={`${(length * shown) / 100} ${length}`}
      />
    </Svg>
  );
}

/** Queued messages listed above the field; more are counted. */
const MAX_QUEUED = 3;

const ACTION = 36;
/** A chip of session facts over the field: its least height. */
const CHIP = 26;
/** Six lines of 21 px text plus padding. */
const INPUT_MAX = 21 * 6 + 16;

function createStyles(c: Palette) {
  const action = {
    width: ACTION,
    height: ACTION,
    borderRadius: ACTION / 2,
    overflow: "hidden",
    alignItems: "center",
    justifyContent: "center",
  } as const;
  // State-driven changes with no finger on them: Reanimated CSS transitions, QUICK's curve and length.
  const quick = QUICK_CSS;
  const chip = {
    flexDirection: "row",
    alignItems: "center",
    gap: 5,
    // Grows with the system font size.
    minHeight: CHIP,
    paddingVertical: 3,
    paddingHorizontal: 10,
  } as const;
  const chipText = { fontFamily: SANS, fontSize: 11.5, lineHeight: 15, fontWeight: "500", color: c.fgMuted } as const;
  return {
    // Floats over the transcript's end: every piece is its own glass, nothing holds them.
    root: { gap: 8 },
    queue: { gap: 4, paddingHorizontal: 14, paddingVertical: 10 },
    queueRow: { flexDirection: "row", alignItems: "center", gap: 8, minWidth: 0 },
    queueLabel: { fontFamily: SANS, fontSize: 12, lineHeight: 17, fontWeight: "600", color: c.tint },
    queueText: { flex: 1, minWidth: 0, fontFamily: SANS, fontSize: 13, lineHeight: 18, color: c.fgMuted },
    row: { flexDirection: "row", alignItems: "flex-end", gap: 8 },
    plus: { width: ACTION, height: ACTION, alignItems: "center", justifyContent: "center" },
    plusFill: { ...StyleSheet.absoluteFill, borderRadius: ACTION / 2, backgroundColor: "transparent", transitionProperty: "backgroundColor", ...quick },
    plusFillOn: { backgroundColor: c.fg },
    plusGlyph: { transform: [{ rotate: "0deg" }], transitionProperty: "transform", ...quick },
    plusTurned: { transform: [{ rotate: "45deg" }] },
    field: { flex: 1, minHeight: ROW, justifyContent: "center" },
    off: { opacity: 0.5 },
    inputRow: { flexDirection: "row", alignItems: "flex-end", gap: 2, paddingHorizontal: 6, paddingVertical: 6 },
    input: {
      flex: 1,
      minHeight: ACTION,
      maxHeight: INPUT_MAX,
      paddingHorizontal: 10,
      paddingTop: 6,
      paddingBottom: 6,
      fontFamily: SANS,
      fontSize: 16,
      lineHeight: 21,
      color: c.fg,
      textAlignVertical: "top",
    },
    action,
    face: { ...StyleSheet.absoluteFill, alignItems: "center", justifyContent: "center" },
    // Send is solid ink: black on a light page, white on a dark one.
    faceSend: { backgroundColor: c.fg },
    faceOff: { backgroundColor: c.search },
    faceStop: { backgroundColor: c.fab },
    attachments: { flexDirection: "row", flexWrap: "wrap", gap: 8, paddingHorizontal: 3, paddingTop: 3 },
    attachment: { width: 58, height: 58 },
    attachmentImage: { width: 58, height: 58, borderRadius: 12, backgroundColor: c.inset },
    // As tall as a photo, wide enough for a name.
    fileChip: { width: 168, height: 58 },
    fileBody: {
      flex: 1,
      flexDirection: "row",
      alignItems: "center",
      gap: 8,
      paddingHorizontal: 10,
      borderRadius: 12,
      backgroundColor: c.inset,
      borderWidth: StyleSheet.hairlineWidth,
      borderColor: c.border,
    },
    fileFailed: { borderColor: c.err },
    fileText: { flex: 1, minWidth: 0 },
    fileName: { fontFamily: SANS, fontSize: 13, lineHeight: 17, fontWeight: "600", color: c.fg },
    fileMeta: { fontFamily: MONO, fontSize: 10.5, lineHeight: 14, color: c.fgMuted },
    fileError: { fontFamily: SANS, fontSize: 10.5, lineHeight: 13, color: c.err },
    attachmentRemove: {
      position: "absolute",
      top: -6,
      right: -6,
      width: 20,
      height: 20,
      borderRadius: 10,
      alignItems: "center",
      justifyContent: "center",
      backgroundColor: c.well,
      borderWidth: StyleSheet.hairlineWidth,
      borderColor: c.borderStrong,
    },
    menu: {
      position: "absolute",
      left: 0,
      bottom: "100%",
      marginBottom: 8,
      minWidth: 200,
      zIndex: 5,
      // Scales from its corner over the `+`, so it reads as coming out of the button.
      transformOrigin: "left bottom",
    },
    menuBody: { paddingVertical: 4 },
    menuItem: { flexDirection: "row", alignItems: "center", gap: 12, minHeight: 46, paddingHorizontal: 16 },
    menuItemPressed: { backgroundColor: c.hover },
    menuText: { fontFamily: SANS, fontSize: 15, lineHeight: 20, color: c.fg },
    menuDivider: { height: StyleSheet.hairlineWidth, backgroundColor: c.border, marginHorizontal: 12 },
    meta: { flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: 6, paddingLeft: 4 },
    chipModel: { flexShrink: 1, maxWidth: "70%" },
    chip,
    chipStrong: { ...chipText, flexShrink: 1, color: c.fgMuted },
    chipText,
    // The level never gives way to the model's name.
    chipLevel: { ...chipText, flexShrink: 0 },
    chipWarn: { ...chipText, color: c.warn },
  } as const;
}
