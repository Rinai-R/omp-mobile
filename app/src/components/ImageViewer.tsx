import * as Clipboard from "expo-clipboard";
import * as Crypto from "expo-crypto";
import * as FileSystem from "expo-file-system/legacy";
import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { Image, Modal, Pressable, StyleSheet, Text, View, useWindowDimensions, type ViewStyle } from "react-native";
import { Gesture, GestureDetector, GestureHandlerRootView } from "react-native-gesture-handler";
import Reanimated, {
  Extrapolation,
  ReduceMotion,
  cancelAnimation,
  interpolate,
  useAnimatedStyle,
  useReducedMotion,
  useSharedValue,
  withDecay,
  withSpring,
  withTiming,
  type AnimatedStyle,
} from "react-native-reanimated";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { scheduleOnRN } from "react-native-worklets";
import { shareFile } from "../../modules/omp-share/src";
import { saveCopy, saveFailure, useFileDownload } from "../fileDownload";
import { fileName, mimeType, type SentFile } from "../files";
import { partKey, type GalleryItem } from "../gallery";
import { t } from "../i18n/index.ts";
import { imageUri, relayImageUri } from "../media";
import { EASE_OUT, SPRING_SETTLE, SPRING_SHEET, SPRING_SNAP, project, rubberband } from "../motion";
import { MAX_SCALE, clampPan, dismissCommits, doubleTapTarget, fitSize, pageTarget, panBounds } from "../zoom";
import type { ImagePart, Machine } from "../types";
import { Spinner } from "./brand";
import { ArrowDownGlyph, CheckGlyph, CloseGlyph, CopyGlyph, ShareGlyph } from "./icons";
import { bridgeContext } from "./Portal";

/**
 * The full-screen image viewer: every picture of the chat, swiped through
 * left and right (`gallery.ts`). The picture tracks the finger: pinch to zoom
 * about the fingers, double tap to zoom in on a point and back out, drag a
 * zoomed one around (it carries on with the flick and resists past its
 * edges), drag down to close (the backdrop clears as it goes; a short flick
 * is enough). Every move starts from where the picture is, so a settling one
 * can be caught. A single tap hides the bars; the bottom bar saves the
 * picture to the phone, shares it, and copies it.
 */

/** What the chat's pictures open: the viewer at one of them, with the rest beside it. */
interface GalleryValue {
  has: (key: string) => boolean;
  open: (key: string) => void;
}

const GalleryContext = createContext<GalleryValue | null>(null);
// A step's sheet is drawn above the chat: its pictures open the chat's viewer too.
bridgeContext(GalleryContext);

/** The chat's pictures under `children`, and the viewer they open. `sessionId`: where sent pictures download from. */
export function GalleryProvider({
  items,
  machine,
  sessionId,
  children,
}: {
  items: readonly GalleryItem[];
  machine: Machine;
  sessionId: string | undefined;
  children: ReactNode;
}): ReactNode {
  const [openKey, setOpenKey] = useState<string | null>(null);
  const keys = useRef(new Set<string>());
  keys.current = new Set(items.map((item) => item.key));
  const value = useMemo<GalleryValue>(() => ({ has: (key) => keys.current.has(key), open: (key) => setOpenKey(key) }), []);
  return (
    <GalleryContext.Provider value={value}>
      {children}
      <ImageViewer items={items} startKey={openKey} machine={machine} sessionId={sessionId} onClose={() => setOpenKey(null)} />
    </GalleryContext.Provider>
  );
}

/** Open `key` in the chat's viewer; false where there is none, or it does not hold that picture. */
export function useOpenInGallery(): (key: string) => boolean {
  const gallery = useContext(GalleryContext);
  return useCallback(
    (key: string) => {
      if (gallery === null || !gallery.has(key)) return false;
      gallery.open(key);
      return true;
    },
    [gallery],
  );
}

/** The viewer over everything, at `startKey` (closed while null). */
export function ImageViewer({
  items,
  startKey,
  machine,
  sessionId,
  onClose,
}: {
  items: readonly GalleryItem[];
  startKey: string | null;
  machine: Machine;
  sessionId: string | undefined;
  onClose: () => void;
}): ReactNode {
  return (
    <Modal visible={startKey !== null} transparent animationType="none" statusBarTranslucent navigationBarTranslucent onRequestClose={onClose}>
      {startKey !== null ? (
        <GestureHandlerRootView style={styles.fill}>
          <Viewer key={startKey} items={items} startKey={startKey} machine={machine} sessionId={sessionId} onClose={onClose} />
        </GestureHandlerRootView>
      ) : null}
    </Modal>
  );
}

const OPEN = { duration: 240, easing: EASE_OUT, reduceMotion: ReduceMotion.Never } as const;
const CLOSE = { duration: 180, easing: EASE_OUT, reduceMotion: ReduceMotion.Never } as const;
const CHROME = { duration: 200, easing: EASE_OUT, reduceMotion: ReduceMotion.System } as const;
/** How far the drag-to-close shrinks the picture, at a full screen's drag. */
const DISMISS_SHRINK = 0.25;

type Mode = 0 | 1 | 2 | 3;
/** What a one-finger drag turned out to be once it moved: move the zoomed picture, page, or close. */
const UNDECIDED: Mode = 0;
const MOVE: Mode = 1;
const PAGE: Mode = 2;
const DISMISS: Mode = 3;

function Viewer({
  items,
  startKey,
  machine,
  sessionId,
  onClose,
}: {
  items: readonly GalleryItem[];
  startKey: string;
  machine: Machine;
  sessionId: string | undefined;
  onClose: () => void;
}): ReactNode {
  const { width, height } = useWindowDimensions();
  const insets = useSafeAreaInsets();
  const reduced = useReducedMotion();
  const [currentKey, setCurrentKey] = useState(startKey);
  const found = items.findIndex((item) => item.key === currentKey);
  const index = found < 0 ? 0 : found;
  const count = items.length;
  const item = items[index];

  const current = useSharedValue(index);
  const pages = useSharedValue(count);
  const pagerX = useSharedValue(-index * width);
  const scale = useSharedValue(1);
  const tx = useSharedValue(0);
  const ty = useSharedValue(0);
  const dismissY = useSharedValue(0);
  const appear = useSharedValue(0);
  const chrome = useSharedValue(1);
  /** The bars are up: a single tap hides them, and they take no touches while hidden. */
  const [barsOn, setBarsOn] = useState(true);
  const toggleBars = useCallback(() => setBarsOn((on) => !on), []);
  useEffect(() => {
    chrome.set(withTiming(barsOn ? 1 : 0, CHROME));
  }, [barsOn, chrome]);
  /** The current picture's fitted size, for how far a zoomed one may move. */
  const fitW = useSharedValue(width);
  const fitH = useSharedValue(height);
  const sizes = useRef(new Map<string, { width: number; height: number }>());

  // Where a gesture started: scale, translation, focal point, pager, and the pan's own offset at that moment.
  const startScale = useSharedValue(1);
  const startX = useSharedValue(0);
  const startY = useSharedValue(0);
  const focusX = useSharedValue(0);
  const focusY = useSharedValue(0);
  const startPager = useSharedValue(0);
  const anchorX = useSharedValue(0);
  const anchorY = useSharedValue(0);
  const mode = useSharedValue<Mode>(UNDECIDED);
  const pinching = useSharedValue(false);

  useEffect(() => {
    appear.set(withTiming(1, OPEN));
  }, [appear]);

  // The list may grow while the viewer is open (a new picture in the chat), and the screen may turn.
  useEffect(() => {
    pages.set(count);
    current.set(index);
    if (mode.get() !== PAGE) pagerX.set(-index * width);
  }, [count, current, index, mode, pagerX, pages, width]);

  const fitOf = useCallback(
    (key: string) => {
      const size = sizes.current.get(key);
      return fitSize(size?.width ?? 0, size?.height ?? 0, width, height);
    },
    [height, width],
  );
  useEffect(() => {
    const fit = fitOf(currentKey);
    fitW.set(fit.width);
    fitH.set(fit.height);
  }, [currentKey, fitH, fitOf, fitW]);
  const [, setMeasured] = useState(0);
  const onSize = useCallback(
    (key: string, w: number, h: number) => {
      if (w <= 0 || h <= 0) return;
      const known = sizes.current.get(key);
      if (known?.width === w && known.height === h) return;
      sizes.current.set(key, { width: w, height: h });
      if (key === currentKey) {
        const fit = fitSize(w, h, width, height);
        fitW.set(fit.width);
        fitH.set(fit.height);
      }
      setMeasured((value) => value + 1);
    },
    [currentKey, fitH, fitW, height, width],
  );

  const close = useCallback(() => {
    appear.set(withTiming(0, CLOSE, (finished) => finished && scheduleOnRN(onClose)));
  }, [appear, onClose]);
  const turnTo = useCallback(
    (to: number) => {
      const next = items[to];
      if (next !== undefined) setCurrentKey(next.key);
    },
    [items],
  );

  const gesture = useMemo(() => {
    const settleZoom = () => {
      "worklet";
      const s = scale.get();
      const to = Math.min(MAX_SCALE, Math.max(1, s));
      if (to === 1) {
        scale.set(withSpring(1, SPRING_SETTLE));
        tx.set(withSpring(0, SPRING_SETTLE));
        ty.set(withSpring(0, SPRING_SETTLE));
        return;
      }
      const ratio = to / s;
      const at = clampPan(tx.get() * ratio, ty.get() * ratio, panBounds({ width: fitW.get(), height: fitH.get() }, to, width, height));
      scale.set(withSpring(to, SPRING_SETTLE));
      tx.set(withSpring(at.x, SPRING_SETTLE));
      ty.set(withSpring(at.y, SPRING_SETTLE));
    };

    const pinch = Gesture.Pinch()
      .onStart((e) => {
        if (mode.get() === PAGE || mode.get() === DISMISS) return;
        cancelAnimation(scale);
        cancelAnimation(tx);
        cancelAnimation(ty);
        pinching.set(true);
        startScale.set(scale.get());
        startX.set(tx.get());
        startY.set(ty.get());
        focusX.set(e.focalX - width / 2);
        focusY.set(e.focalY - height / 2);
      })
      .onUpdate((e) => {
        if (!pinching.get()) return;
        const raw = startScale.get() * e.scale;
        // Past either end it resists instead of stopping: out below the fit, in beyond the most.
        const s = raw < 1 ? 1 - rubberband(1 - raw, 1) : raw > MAX_SCALE ? MAX_SCALE + rubberband(raw - MAX_SCALE, MAX_SCALE) : raw;
        // The point that was under the fingers stays under them, wherever they move.
        const ratio = s / startScale.get();
        scale.set(s);
        tx.set(e.focalX - width / 2 - (focusX.get() - startX.get()) * ratio);
        ty.set(e.focalY - height / 2 - (focusY.get() - startY.get()) * ratio);
      })
      .onFinalize(() => {
        if (!pinching.get()) return;
        pinching.set(false);
        settleZoom();
      });

    const pan = Gesture.Pan()
      .minDistance(8)
      .averageTouches(true)
      .onStart(() => {
        // Measured from where the finger went down: by now it has moved the 8 pt that tell a drag from a tap.
        mode.set(UNDECIDED);
        anchorX.set(0);
        anchorY.set(0);
      })
      .onUpdate((e) => {
        if (pinching.get()) {
          // Two fingers zoom; when one lifts, the other moves the picture on from where it is.
          anchorX.set(e.translationX);
          anchorY.set(e.translationY);
          startX.set(tx.get());
          startY.set(ty.get());
          return;
        }
        const dx = e.translationX - anchorX.get();
        const dy = e.translationY - anchorY.get();
        if (mode.get() === UNDECIDED) {
          // Which drag this is follows from its direction once it has one (also after a pinch, from where the last finger is).
          if (Math.hypot(dx, dy) < 8) return;
          mode.set(scale.get() > 1.01 ? MOVE : Math.abs(dy) > Math.abs(dx) ? DISMISS : PAGE);
          if (mode.get() === MOVE) {
            cancelAnimation(tx);
            cancelAnimation(ty);
            startX.set(tx.get() - dx);
            startY.set(ty.get() - dy);
          } else {
            cancelAnimation(pagerX);
            cancelAnimation(dismissY);
            startPager.set(pagerX.get() - (mode.get() === PAGE ? dx : 0));
            startY.set(dismissY.get() - (mode.get() === DISMISS ? dy : 0));
          }
        }
        if (mode.get() === MOVE) {
          const bounds = panBounds({ width: fitW.get(), height: fitH.get() }, scale.get(), width, height);
          const x = startX.get() + dx;
          const y = startY.get() + dy;
          tx.set(x > bounds.x ? bounds.x + rubberband(x - bounds.x, width) : x < -bounds.x ? -bounds.x - rubberband(-bounds.x - x, width) : x);
          ty.set(y > bounds.y ? bounds.y + rubberband(y - bounds.y, height) : y < -bounds.y ? -bounds.y - rubberband(-bounds.y - y, height) : y);
        } else if (mode.get() === PAGE) {
          const x = startPager.get() + dx;
          const last = -(pages.get() - 1) * width;
          pagerX.set(x > 0 ? rubberband(x, width) : x < last ? last - rubberband(last - x, width) : x);
        } else if (mode.get() === DISMISS) {
          const y = startY.get() + dy;
          dismissY.set(y >= 0 ? y : -rubberband(-y, height));
        }
      })
      .onFinalize((e) => {
        const was = mode.get();
        mode.set(UNDECIDED);
        if (was === MOVE) {
          const bounds = panBounds({ width: fitW.get(), height: fitH.get() }, scale.get(), width, height);
          const x = tx.get();
          const y = ty.get();
          // Inside its edges it carries on with the flick and stops at them; dragged past one, it springs back.
          tx.set(Math.abs(x) > bounds.x ? withSpring(Math.sign(x) * bounds.x, { ...SPRING_SNAP, velocity: e.velocityX }) : withDecay({ velocity: e.velocityX, clamp: [-bounds.x, bounds.x] }));
          ty.set(Math.abs(y) > bounds.y ? withSpring(Math.sign(y) * bounds.y, { ...SPRING_SNAP, velocity: e.velocityY }) : withDecay({ velocity: e.velocityY, clamp: [-bounds.y, bounds.y] }));
        } else if (was === PAGE) {
          const from = current.get();
          const to = pageTarget(from, pages.get(), pagerX.get() + from * width + project(e.velocityX), width);
          pagerX.set(withSpring(-to * width, { ...SPRING_SHEET, velocity: e.velocityX, overshootClamping: true }));
          if (to !== from) {
            current.set(to);
            scale.set(1);
            tx.set(0);
            ty.set(0);
            scheduleOnRN(turnTo, to);
          }
        } else if (was === DISMISS) {
          if (dismissCommits(dismissY.get(), e.velocityY, height)) {
            // On the way it came in: the backdrop clears with it, then the viewer is gone.
            dismissY.set(withSpring(height, { ...SPRING_SHEET, velocity: e.velocityY, overshootClamping: true }));
            appear.set(withTiming(0, CLOSE, (finished) => finished && scheduleOnRN(onClose)));
          } else {
            dismissY.set(withSpring(0, { ...SPRING_SNAP, velocity: e.velocityY }));
          }
        }
      });

    // A tap is a touch that stays put: a quick flick or swipe must not also count as one.
    const doubleTap = Gesture.Tap()
      .numberOfTaps(2)
      .maxDelay(260)
      .maxDistance(12)
      .onEnd((e, success) => {
        if (!success) return;
        const to = doubleTapTarget(e.x - width / 2, e.y - height / 2, scale.get(), { width: fitW.get(), height: fitH.get() }, width, height);
        scale.set(withSpring(to.scale, SPRING_SETTLE));
        tx.set(withSpring(to.x, SPRING_SETTLE));
        ty.set(withSpring(to.y, SPRING_SETTLE));
      });
    const singleTap = Gesture.Tap().maxDistance(12).onEnd((_e, success) => {
      if (success) scheduleOnRN(toggleBars);
    });

    return Gesture.Simultaneous(pinch, pan, Gesture.Exclusive(doubleTap, singleTap));
  }, [
    anchorX,
    anchorY,
    appear,
    current,
    dismissY,
    fitH,
    fitW,
    focusX,
    focusY,
    height,
    mode,
    onClose,
    pagerX,
    pages,
    pinching,
    scale,
    startPager,
    startScale,
    startX,
    startY,
    toggleBars,
    turnTo,
    tx,
    ty,
    width,
  ]);

  /** 0 at rest, 1 once dragged half a screen down. */
  const dragged = (y: number) => {
    "worklet";
    return interpolate(Math.abs(y), [0, height * 0.5], [0, 1], Extrapolation.CLAMP);
  };
  const backdrop = useAnimatedStyle(() => ({ opacity: appear.get() * (1 - dragged(dismissY.get())) }));
  const pager = useAnimatedStyle(() => ({ transform: [{ translateX: pagerX.get() }] }));
  const lift = useAnimatedStyle(() => {
    const shrink = 1 - DISMISS_SHRINK * dragged(dismissY.get());
    return {
      opacity: reduced ? appear.get() : 1,
      transform: [{ translateY: dismissY.get() }, { scale: shrink * (reduced ? 1 : 0.94 + 0.06 * appear.get()) }],
    };
  }, [reduced]);
  const zoom = useAnimatedStyle(() => ({ transform: [{ translateX: tx.get() }, { translateY: ty.get() }, { scale: scale.get() }] }));
  const bars = useAnimatedStyle(() => {
    const shown = chrome.get() * appear.get() * (1 - dragged(dismissY.get()));
    return { opacity: shown };
  });

  if (item === undefined) return null;
  return (
    <View style={styles.fill}>
      <Reanimated.View style={[StyleSheet.absoluteFill, styles.backdrop, backdrop]} />
      <GestureDetector gesture={gesture}>
        <Reanimated.View style={[StyleSheet.absoluteFill, styles.clip]} collapsable={false}>
          <Reanimated.View style={[styles.pager, { width: width * Math.max(1, count), height }, pager]}>
            {items.map((page, at) =>
              Math.abs(at - index) > 1 ? null : (
                <View key={page.key} style={[styles.page, { left: at * width, width, height }]}>
                  <Page
                    item={page}
                    machine={machine}
                    sessionId={sessionId}
                    fit={fitOf(page.key)}
                    onSize={onSize}
                    lift={at === index ? lift : undefined}
                    zoom={at === index ? zoom : undefined}
                  />
                </View>
              ),
            )}
          </Reanimated.View>
        </Reanimated.View>
      </GestureDetector>
      <Reanimated.View style={[styles.top, { paddingTop: insets.top + 8 }, bars]} pointerEvents={barsOn ? "box-none" : "none"}>
        <Pressable onPress={close} hitSlop={10} style={styles.round} accessibilityRole="button" accessibilityLabel={t("transcript.closeImage")}>
          <CloseGlyph size={18} color="#ffffff" />
        </Pressable>
        {count > 1 ? <Text style={styles.counter}>{t("viewer.counter", { index: index + 1, count })}</Text> : null}
        <View style={styles.round} />
      </Reanimated.View>
      <Reanimated.View style={[styles.bottom, { paddingBottom: insets.bottom + 12 }, bars]} pointerEvents={barsOn ? "box-none" : "none"}>
        {item.kind === "sent" ? (
          <SentBar key={item.key} file={item.file} machine={machine} sessionId={sessionId} />
        ) : (
          <PartBar key={item.key} part={item.part} machine={machine} />
        )}
      </Reanimated.View>
    </View>
  );
}

/** One picture, fitted; the current one moves with the drag-to-close (`lift`) and the zoom. */
function Page({
  item,
  machine,
  sessionId,
  fit,
  onSize,
  lift,
  zoom,
}: {
  item: GalleryItem;
  machine: Machine;
  sessionId: string | undefined;
  fit: { width: number; height: number };
  onSize: (key: string, width: number, height: number) => void;
  lift: AnimatedStyle<ViewStyle> | undefined;
  zoom: AnimatedStyle<ViewStyle> | undefined;
}): ReactNode {
  const source = item.kind === "sent" ? <SentSource file={item.file} machine={machine} sessionId={sessionId} /> : <PartSource part={item.part} machine={machine} />;
  return (
    <Reanimated.View style={[styles.center, lift]}>
      <Reanimated.View style={[{ width: fit.width, height: fit.height }, zoom]}>
        <PageSource.Provider value={{ onSize: (width, height) => onSize(item.key, width, height) }}>{source}</PageSource.Provider>
      </Reanimated.View>
    </Reanimated.View>
  );
}

const PageSource = createContext<{ onSize: (width: number, height: number) => void }>({ onSize: () => undefined });

function Picture({ uri, headers }: { uri: string; headers?: Record<string, string> }): ReactNode {
  const { onSize } = useContext(PageSource);
  return (
    <Image
      source={{ uri, headers }}
      style={styles.picture}
      resizeMode="contain"
      onLoad={(event) => onSize(event.nativeEvent.source.width, event.nativeEvent.source.height)}
      accessibilityIgnoresInvertColors
    />
  );
}

function Waiting({ failed }: { failed?: string }): ReactNode {
  return <View style={styles.waiting}>{failed !== undefined ? <Text style={styles.failed}>{failed}</Text> : <Spinner size={18} color="#ffffff" />}</View>;
}

/** An image part of a message or a step: straight from its data or the computer's store, or fetched through the relay. */
function PartSource({ part, machine }: { part: ImagePart; machine: Machine }): ReactNode {
  const direct = imageUri(machine, part);
  const [fetched, setFetched] = useState<string | null | undefined>(undefined);
  useEffect(() => {
    if (direct !== undefined) return undefined;
    let live = true;
    void (relayImageUri(machine, part) ?? Promise.resolve(undefined)).then((uri) => live && setFetched(uri ?? null));
    return () => {
      live = false;
    };
  }, [direct, machine, part]);
  const uri = direct ?? fetched;
  if (uri === null) return <Waiting failed={t("viewer.loadFailed")} />;
  if (uri === undefined) return <Waiting />;
  return <Picture uri={uri} headers={{ authorization: `Bearer ${machine.token}` }} />;
}

/** A picture the agent sent: downloaded once to the phone (the chat's card shares the same copy). */
function SentSource({ file, machine, sessionId }: { file: SentFile; machine: Machine; sessionId: string | undefined }): ReactNode {
  const { state, fetch } = useFileDownload(machine, sessionId ?? "", file.path, file.name, file.size);
  useEffect(() => {
    if (sessionId !== undefined) void fetch();
  }, [fetch, sessionId]);
  if (sessionId === undefined) return <Waiting failed={t("files.needsUpdate")} />;
  if (state.phase === "done" || (state.phase === "failed" && state.uri !== undefined)) return <Picture uri={state.uri ?? ""} />;
  if (state.phase === "failed") return <Waiting failed={state.message} />;
  return <Waiting />;
}

/** An image part written to the cache as a file: what saving, sharing and copying take. */
async function partFile(machine: Machine, part: ImagePart): Promise<{ uri: string; name: string }> {
  const cache = FileSystem.cacheDirectory;
  if (cache === null) throw new Error("No cache directory.");
  const blob = /^blob:sha256:([0-9a-f]{64})$/.exec(part.data);
  const hash = blob?.[1] ?? (await Crypto.digestStringAsync(Crypto.CryptoDigestAlgorithm.SHA256, part.data));
  const inline = /^data:(image\/[a-z0-9.+-]+);base64,/i.exec(part.data);
  const type = inline?.[1] ?? part.mimeType ?? "image/png";
  const extension = type.split("/")[1]?.replace("jpeg", "jpg").replace(/[^a-z0-9]/gi, "") || "png";
  const name = `omp-${hash.slice(0, 10)}.${extension}`;
  const directory = `${cache.replace(/\/+$/, "")}/images/${hash}/`;
  const target = `${directory}${name}`;
  if ((await FileSystem.getInfoAsync(target)).exists) return { uri: target, name };
  await FileSystem.makeDirectoryAsync(directory, { intermediates: true });
  const direct = imageUri(machine, part);
  if (direct !== undefined && !direct.startsWith("data:")) {
    const result = await FileSystem.downloadAsync(direct, target, { headers: { authorization: `Bearer ${machine.token}` } });
    if (result.status < 200 || result.status >= 300) {
      await FileSystem.deleteAsync(directory, { idempotent: true });
      throw new Error(`HTTP ${result.status}`);
    }
    return { uri: target, name };
  }
  const data = direct ?? (await relayImageUri(machine, part));
  if (data === undefined) throw new Error("The image could not be fetched.");
  await FileSystem.writeAsStringAsync(target, data.slice(data.indexOf(",") + 1), { encoding: FileSystem.EncodingType.Base64 });
  return { uri: target, name };
}

/** The bottom bar for a picture of a message or a step. */
function PartBar({ part, machine }: { part: ImagePart; machine: Machine }): ReactNode {
  const local = useCallback(() => partFile(machine, part), [machine, part]);
  return <Actions local={local} />;
}

/** The bottom bar for a picture the agent sent, with its caption. */
function SentBar({ file, machine, sessionId }: { file: SentFile; machine: Machine; sessionId: string | undefined }): ReactNode {
  const { fetch } = useFileDownload(machine, sessionId ?? "", file.path, file.name, file.size);
  const local = useCallback(async () => {
    const uri = sessionId === undefined ? undefined : await fetch();
    if (uri === undefined) throw new Error(t("files.needsUpdate"));
    return { uri, name: file.name };
  }, [fetch, file.name, sessionId]);
  return <Actions local={local} caption={file.caption ?? fileName(file.path)} />;
}

type Busy = "save" | "share" | "copy" | null;

/** Save, share and copy the picture on screen; what happened shows above them for a moment. */
function Actions({ local, caption }: { local: () => Promise<{ uri: string; name: string }>; caption?: string }): ReactNode {
  const [busy, setBusy] = useState<Busy>(null);
  const [note, setNote] = useState<{ text: string; error: boolean } | null>(null);
  const [copied, setCopied] = useState(false);
  useEffect(() => {
    if (note === null) return undefined;
    const timer = setTimeout(() => setNote(null), 2400);
    return () => clearTimeout(timer);
  }, [note]);
  const run = (kind: Exclude<Busy, null>, act: (file: { uri: string; name: string }) => Promise<string | undefined>, failure: (error: unknown) => string) => {
    if (busy !== null) return;
    setBusy(kind);
    void local()
      .then(act)
      .then((text) => setNote(text === undefined ? null : { text, error: false }))
      .catch((error: unknown) => setNote({ text: failure(error), error: true }))
      .finally(() => setBusy(null));
  };
  const save = () => run("save", (file) => saveCopy(file.uri, file.name), saveFailure);
  const share = () =>
    run(
      "share",
      async (file) => {
        await shareFile(file.uri, mimeType(file.name), t("files.shareTitle", { name: file.name }));
        return undefined;
      },
      () => t("files.error.share"),
    );
  const copy = () =>
    run(
      "copy",
      async (file) => {
        await Clipboard.setImageAsync(await FileSystem.readAsStringAsync(file.uri, { encoding: FileSystem.EncodingType.Base64 }));
        setCopied(true);
        setTimeout(() => setCopied(false), 1600);
        return t("viewer.copied");
      },
      () => t("viewer.copyFailed"),
    );
  return (
    <View style={styles.actionsWrap}>
      {note !== null ? <Text style={[styles.note, note.error && styles.noteError]}>{note.text}</Text> : caption !== undefined ? <Text style={styles.caption} numberOfLines={2}>{caption}</Text> : null}
      <View style={styles.actions}>
        <Action label={t("viewer.save")} busy={busy === "save"} onPress={save} glyph={<ArrowDownGlyph size={18} color="#ffffff" />} />
        <Action label={t("viewer.share")} busy={busy === "share"} onPress={share} glyph={<ShareGlyph size={18} color="#ffffff" />} />
        <Action
          label={t("viewer.copy")}
          busy={busy === "copy"}
          onPress={copy}
          glyph={copied ? <CheckGlyph size={18} color="#ffffff" /> : <CopyGlyph size={18} color="#ffffff" />}
        />
      </View>
    </View>
  );
}

function Action({ label, glyph, busy, onPress }: { label: string; glyph: ReactNode; busy: boolean; onPress: () => void }): ReactNode {
  return (
    <Pressable
      onPress={onPress}
      disabled={busy}
      style={({ pressed }) => [styles.action, pressed && styles.pressed]}
      accessibilityRole="button"
      accessibilityLabel={label}
      accessibilityState={{ busy }}
    >
      <View style={styles.actionGlyph}>{busy ? <Spinner size={14} color="#ffffff" /> : glyph}</View>
      <Text style={styles.actionLabel}>{label}</Text>
    </Pressable>
  );
}

/** A thumbnail's key in a gallery made of just its own pictures, where no chat gallery holds them. */
export function partsGallery(parts: readonly ImagePart[]): GalleryItem[] {
  return parts.map((part) => ({ key: partKey(part), kind: "part", part }));
}
// The viewer is always dark, whatever the app's theme: a picture reads best on black.
const styles = StyleSheet.create({
  fill: { flex: 1 },
  backdrop: { backgroundColor: "#000000" },
  clip: { overflow: "hidden" },
  pager: { position: "absolute", left: 0, top: 0 },
  page: { position: "absolute", top: 0 },
  center: { flex: 1, alignItems: "center", justifyContent: "center" },
  picture: { width: "100%", height: "100%" },
  waiting: { flex: 1, alignItems: "center", justifyContent: "center", paddingHorizontal: 32 },
  failed: { color: "#ffffffb3", fontSize: 14, lineHeight: 20, textAlign: "center" },
  top: { position: "absolute", left: 0, right: 0, top: 0, flexDirection: "row", alignItems: "center", justifyContent: "space-between", paddingHorizontal: 16 },
  round: { width: 40, height: 40, borderRadius: 20, alignItems: "center", justifyContent: "center", backgroundColor: "#ffffff1f" },
  counter: { color: "#ffffff", fontSize: 15, fontWeight: "600", fontVariant: ["tabular-nums"] },
  bottom: { position: "absolute", left: 0, right: 0, bottom: 0, paddingHorizontal: 16 },
  actionsWrap: { alignItems: "center", gap: 10 },
  caption: { color: "#ffffffd9", fontSize: 14, lineHeight: 19, textAlign: "center" },
  note: { color: "#ffffff", fontSize: 14, lineHeight: 19, textAlign: "center" },
  noteError: { color: "#ff8a8e" },
  actions: { flexDirection: "row", justifyContent: "center", gap: 28 },
  action: { alignItems: "center", gap: 4, minWidth: 64, minHeight: 56, justifyContent: "center" },
  actionGlyph: { width: 44, height: 44, borderRadius: 22, alignItems: "center", justifyContent: "center", backgroundColor: "#ffffff1f" },
  actionLabel: { color: "#ffffffd9", fontSize: 12 },
  pressed: { opacity: 0.6 },
});
