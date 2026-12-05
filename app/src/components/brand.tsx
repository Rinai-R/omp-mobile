import { createContext, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { Animated, Easing, StyleSheet, Text, View, type TextStyle, type ViewStyle } from "react-native";
import Reanimated, {
  Easing as REasing,
  cancelAnimation,
  interpolateColor,
  useAnimatedStyle,
  useReducedMotion,
  useSharedValue,
  withDelay,
  withRepeat,
  withSequence,
  withTiming,
  ReduceMotion,
  type SharedValue,
} from "react-native-reanimated";
import Svg, { Circle, Defs, LinearGradient, Path, Rect, Stop } from "react-native-svg";
import { EASE_OUT as EASE_OUT_UI } from "../motion";
import { glyphColors } from "../aurora";
import { EASE_OUT, GRADIENT, MONO, SANS, radius, useColors, useStyles, type Palette } from "../theme";
import { t } from "../i18n/index.ts";

/**
 * OMP's brand pieces and motion: the π mark in its magenta → violet → cyan
 * gradient, the wordmark, gradient and live dots, the tool spinner and the
 * streaming pulse. The gradient appears only here, so it stays rare on screen.
 */

/**
 * The three gradient stops, in the current scheme. LinearGradient reads its Stop
 * children directly, so they are returned as elements, not wrapped in a component.
 */
export function stops(c: Palette) {
  return [
    <Stop key="a" offset="0" stopColor={c.accentA} />,
    <Stop key="v" offset="0.5" stopColor={c.accentV} />,
    <Stop key="b" offset="1" stopColor={c.accentB} />,
  ];
}

/** OMP's π, as omp.sh draws it in a 64-unit box. */
export const PI_PATH = "M10 14h44v9H43v33h-9V23h-9v22h-9V23H10z";

/**
 * Whether the looping marks below (pulse, ping, spinner, orb, shimmer) run.
 * Off for a page that is not on screen: a tab beside the current one, the
 * home under a pushed chat. A loop there would still redraw every frame, and
 * every piece of glass over the pages would blur again with it.
 */
const MotionOn = createContext(true);

/** Runs the loops inside it only while `on`. */
export function MotionScope({ on, children }: { on: boolean; children: ReactNode }): ReactNode {
  return <MotionOn.Provider value={on}>{children}</MotionOn.Provider>;
}

/** A looping 0 → 1 → 0 value for a breathing opacity; still when `active` is false or motion is off here. */
export function usePulse(active = true, period = 1400): Animated.Value {
  const value = useRef(new Animated.Value(0)).current;
  const on = useContext(MotionOn);
  active = active && on;
  useEffect(() => {
    if (!active) {
      value.setValue(0);
      return undefined;
    }
    const half = { duration: period / 2, easing: Easing.inOut(Easing.ease), useNativeDriver: true };
    const loop = Animated.loop(
      Animated.sequence([Animated.timing(value, { toValue: 1, ...half }), Animated.timing(value, { toValue: 0, ...half })]),
    );
    loop.start();
    return () => loop.stop();
  }, [active, period, value]);
  return value;
}

/**
 * A value that plays 0 → 1 once on mount with the strong ease-out, on the UI
 * thread. `skip` starts at the end and is read once, so a row that stops
 * animating keeps its value.
 */
export function useEnter(duration = 220, skip = false): SharedValue<number> {
  const value = useSharedValue(skip ? 1 : 0);
  useEffect(() => {
    if (skip) return undefined;
    // Runs under reduced motion too: callers keep the fade and drop their travel.
    value.set(withTiming(1, { duration, easing: EASE_OUT_UI, reduceMotion: ReduceMotion.Never }));
    return () => cancelAnimation(value);
    // Only the first `skip` counts (see above).
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [duration, value]);
  return value;
}

/** The OMP mark: the π in the brand gradient, or in one `color`. */
export function BrandMark({ size = 22, color }: { size?: number; color?: string }): ReactNode {
  const c = useColors();
  return (
    <Svg width={size} height={size} viewBox="8 12 48 46">
      {color === undefined ? (
        <Defs>
          <LinearGradient id="mark" {...GRADIENT}>
            {stops(c)}
          </LinearGradient>
        </Defs>
      ) : null}
      <Path d={PI_PATH} fill={color ?? "url(#mark)"} />
    </Svg>
  );
}

/** `[mark] omp / {app}`: the brand line of a root screen. */
export function Wordmark({ app }: { app?: string }): ReactNode {
  const styles = useStyles(createStyles);
  return (
    <View style={styles.wordmark} accessible accessibilityRole="header" accessibilityLabel={app ?? "omp"}>
      <BrandMark size={24} />
      <Text style={styles.wordmarkText}>omp</Text>
      {app !== undefined ? (
        <>
          <Text style={styles.wordmarkSlash}>/</Text>
          <Text style={styles.wordmarkApp} numberOfLines={1}>
            {app}
          </Text>
        </>
      ) : null}
    </View>
  );
}

/** A small gradient dot that breathes: something is running. */
export function GradientDot({ size = 8, pulse = true }: { size?: number; pulse?: boolean }): ReactNode {
  const c = useColors();
  const value = usePulse(pulse, 1600);
  const opacity = value.interpolate({ inputRange: [0, 1], outputRange: [1, 0.4] });
  return (
    <Animated.View style={{ width: size, height: size, opacity }}>
      <Svg width={size} height={size} viewBox="0 0 10 10">
        <Defs>
          <LinearGradient id="dot" {...GRADIENT}>
            {stops(c)}
          </LinearGradient>
        </Defs>
        <Circle cx={5} cy={5} r={5} fill="url(#dot)" />
      </Svg>
    </Animated.View>
  );
}

/** One sweep of the running mark's light across its word, then a rest before the next. */
const RUN_SWEEP_MS = 1_400;
const RUN_REST_MS = 1_000;
/** The light's width, as a share of the word. */
const RUN_BEAM = 0.42;

/**
 * One clock for every running mark in a list: they sweep together, and a
 * long list of running sessions costs one animation, not one per row.
 * Undefined: each mark runs its own.
 */
const RunClock = createContext<SharedValue<number> | undefined>(undefined);

/** A 0 → 1 sweep that repeats with a rest, on the UI thread; still under reduced motion or off screen. */
function useRunSweep(): SharedValue<number> {
  const value = useSharedValue(0);
  const reduced = useReducedMotion();
  const on = useContext(MotionOn);
  useEffect(() => {
    if (reduced || !on) {
      cancelAnimation(value);
      value.set(0);
      return undefined;
    }
    value.set(
      withRepeat(
        withSequence(
          withTiming(0, { duration: 0 }),
          withTiming(1, { duration: RUN_SWEEP_MS, easing: REasing.bezier(0.45, 0, 0.2, 1) }),
          withDelay(RUN_REST_MS, withTiming(1, { duration: 0 })),
        ),
        -1,
      ),
    );
    return () => cancelAnimation(value);
  }, [on, reduced, value]);
  return value;
}

/** Shares one sweep with the running marks inside it. */
export function RunClockScope({ children }: { children: ReactNode }): ReactNode {
  const value = useRunSweep();
  return <RunClock.Provider value={value}>{children}</RunClock.Provider>;
}

function OwnRunClock({ children }: { children: (clock: SharedValue<number>) => ReactNode }): ReactNode {
  return children(useRunSweep());
}

/**
 * "Running" at the head of a session's second line: the aurora dot and word,
 * the word coloured glyph by glyph along the gradient. A light sweeps across
 * the word and the dot sends out a soft ring: the one state in the list that
 * moves. Only transform and opacity animate (the light is a white copy of the
 * word seen through a window that slides one way while the copy slides the
 * other), on the UI thread. Under reduced motion it is still.
 */
export function RunningMark({ label, style }: { label: string; style: TextStyle }): ReactNode {
  const shared = useContext(RunClock);
  if (shared !== undefined) return <RunningMarkBody label={label} style={style} clock={shared} />;
  return <OwnRunClock>{(clock) => <RunningMarkBody label={label} style={style} clock={clock} />}</OwnRunClock>;
}

function RunningMarkBody({ label, style, clock }: { label: string; style: TextStyle; clock: SharedValue<number> }): ReactNode {
  const c = useColors();
  const reduced = useReducedMotion();
  const on = useContext(MotionOn);
  const still = reduced || !on;
  const colors = useMemo(() => glyphColors(label, [c.accentA, c.accentV, c.accentB]), [label, c.accentA, c.accentV, c.accentB]);
  const glyphs = Array.from(label);
  const width = useSharedValue(0);
  const beam = useAnimatedStyle(() => {
    const w = width.get();
    const x = -w * RUN_BEAM + clock.get() * w * (1 + RUN_BEAM);
    return { width: w * RUN_BEAM, transform: [{ translateX: x }] };
  });
  const copy = useAnimatedStyle(() => {
    const w = width.get();
    const x = -w * RUN_BEAM + clock.get() * w * (1 + RUN_BEAM);
    return { width: w, transform: [{ translateX: -x }] };
  });
  const ring = useAnimatedStyle(() => {
    const p = clock.get();
    return { opacity: 0.5 * (1 - p), transform: [{ scale: 1 + p * 1.6 }] };
  });
  const word = (
    <Text style={style} numberOfLines={1}>
      {glyphs.map((glyph, index) => (
        <Text key={index} style={{ color: colors[index] }}>
          {glyph}
        </Text>
      ))}
    </Text>
  );
  return (
    <View style={runStyles.mark} accessible accessibilityLabel={label}>
      <View style={runStyles.dotBox}>
        {still ? null : <Reanimated.View style={[runStyles.ring, { backgroundColor: c.accentV }, ring]} />}
        <GradientDot size={7} pulse={false} />
      </View>
      <View
        importantForAccessibility="no-hide-descendants"
        onLayout={(event) => width.set(event.nativeEvent.layout.width)}
      >
        {word}
        {still ? null : (
          <Reanimated.View style={[runStyles.beam, beam]} pointerEvents="none">
            <Reanimated.View style={[runStyles.copy, copy]}>
              <Text style={[style, runStyles.light]} numberOfLines={1}>
                {label}
              </Text>
            </Reanimated.View>
          </Reanimated.View>
        )}
      </View>
    </View>
  );
}

const runStyles = StyleSheet.create({
  mark: { flexDirection: "row", alignItems: "center", gap: 5, flexShrink: 0 },
  dotBox: { width: 7, height: 7, alignItems: "center", justifyContent: "center" },
  ring: { position: "absolute", width: 7, height: 7, borderRadius: 3.5 },
  beam: { position: "absolute", top: 0, bottom: 0, left: 0, overflow: "hidden" },
  copy: { position: "absolute", top: 0, bottom: 0, left: 0 },
  light: { color: "#ffffff", opacity: 0.7 },
});

/** A solid status dot; `ping` sends a fading ring out of it, like my.omp.sh's live dot. */
export function LiveDot({ color, size = 8, ping: wanted = false }: { color: string; size?: number; ping?: boolean }): ReactNode {
  const value = useRef(new Animated.Value(0)).current;
  const on = useContext(MotionOn);
  const ping = wanted && on;
  useEffect(() => {
    if (!ping) return undefined;
    const loop = Animated.loop(
      Animated.timing(value, { toValue: 1, duration: 1600, easing: EASE_OUT, useNativeDriver: true }),
    );
    loop.start();
    return () => loop.stop();
  }, [ping, value]);
  const dot = { width: size, height: size, borderRadius: size / 2, backgroundColor: color };
  return (
    <View style={{ width: size, height: size }}>
      {ping ? (
        <Animated.View
          style={[
            StyleSheet.absoluteFill,
            dot,
            {
              opacity: value.interpolate({ inputRange: [0, 1], outputRange: [0.55, 0] }),
              transform: [{ scale: value.interpolate({ inputRange: [0, 1], outputRange: [1, 2.6] }) }],
            },
          ]}
        />
      ) : null}
      <View style={dot} />
    </View>
  );
}

/** A dot that breathes in place: waiting, reconnecting. */
export function PulseDot({ color, size = 8 }: { color: string; size?: number }): ReactNode {
  const value = usePulse(true, 1200);
  const opacity = value.interpolate({ inputRange: [0, 1], outputRange: [1, 0.3] });
  return <Animated.View style={{ width: size, height: size, borderRadius: size / 2, backgroundColor: color, opacity }} />;
}

/** The running tool's spinner: a faint ring with an accent arc (`tv-spin`). */
export function Spinner({ size = 10, color }: { size?: number; color?: string }): ReactNode {
  const c = useColors();
  const value = useRef(new Animated.Value(0)).current;
  const on = useContext(MotionOn);
  useEffect(() => {
    if (!on) return undefined;
    const loop = Animated.loop(
      Animated.timing(value, { toValue: 1, duration: 700, easing: Easing.linear, useNativeDriver: true }),
    );
    loop.start();
    return () => loop.stop();
  }, [on, value]);
  const rotate = value.interpolate({ inputRange: [0, 1], outputRange: ["0deg", "360deg"] });
  const ring: ViewStyle = {
    width: size,
    height: size,
    borderRadius: size / 2,
    borderWidth: 1.5,
    borderColor: c.selected,
    borderTopColor: color ?? c.accent,
  };
  return <Animated.View style={[ring, { transform: [{ rotate }] }]} />;
}

/** The streaming mark under a reply: a short gradient bar that breathes. */
export function StreamPulse(): ReactNode {
  const c = useColors();
  const styles = useStyles(createStyles);
  const value = usePulse(true, 1400);
  const opacity = value.interpolate({ inputRange: [0, 1], outputRange: [1, 0.35] });
  const scaleX = value.interpolate({ inputRange: [0, 1], outputRange: [1, 0.6] });
  return (
    <View style={styles.stream} accessibilityLabel={t("brand.working")}>
      <Animated.View style={[styles.streamBar, { opacity, transform: [{ scaleX }] }]}>
        <Svg width={STREAM_W} height={3}>
          <Defs>
            <LinearGradient id="stream" x1="0" y1="0" x2="1" y2="0">
              {stops(c)}
            </LinearGradient>
          </Defs>
          <Rect x={0} y={0} width={STREAM_W} height={3} rx={1.5} fill="url(#stream)" />
        </Svg>
      </Animated.View>
    </View>
  );
}

const STREAM_W = 28;

/** A gradient hairline frame around `children`: the empty-state mark. */
export function GradientTile({ size = 56, children }: { size?: number; children: ReactNode }): ReactNode {
  const c = useColors();
  const r = radius.xl;
  return (
    <View style={{ width: size, height: size, alignItems: "center", justifyContent: "center" }}>
      <Svg width={size} height={size} style={StyleSheet.absoluteFill}>
        <Defs>
          <LinearGradient id="tile" x1="0" y1="0" x2="1" y2="1">
            {stops(c)}
          </LinearGradient>
        </Defs>
        <Rect x={0} y={0} width={size} height={size} rx={r} fill="url(#tile)" opacity={0.1} />
        <Rect x={0.5} y={0.5} width={size - 1} height={size - 1} rx={r - 0.5} fill="none" stroke="url(#tile)" strokeWidth={1} />
      </Svg>
      {children}
    </View>
  );
}

/**
 * A gradient surface the size of its parent: the send button, a running tool's
 * frame, the user's bubble, the approval widget. `colors` default to the brand
 * stops; `radius` rounds it to match the parent; `stroke` draws only a frame of
 * that width (the parent keeps its own fill). It measures its parent first,
 * because a percentage-sized Svg in a content-sized parent can draw before
 * that parent has its final width.
 */
export function GradientFill({
  colors,
  radius: corner = 0,
  stroke,
}: {
  colors?: readonly string[];
  radius?: number;
  stroke?: number;
} = {}): ReactNode {
  const c = useColors();
  const [size, setSize] = useState<{ width: number; height: number } | null>(null);
  const inset = stroke === undefined ? 0 : stroke / 2;
  return (
    <View
      style={StyleSheet.absoluteFill}
      pointerEvents="none"
      onLayout={(event) => {
        const { width, height } = event.nativeEvent.layout;
        setSize((current) => (current?.width === width && current.height === height ? current : { width, height }));
      }}
    >
      {size !== null ? (
        <Svg width={size.width} height={size.height}>
          <Defs>
            <LinearGradient id="fill" x1="0" y1="0" x2={size.width} y2={size.height} gradientUnits="userSpaceOnUse">
              {colors === undefined
                ? stops(c)
                : colors.map((color, index) => (
                    <Stop key={index} offset={colors.length === 1 ? 0 : index / (colors.length - 1)} stopColor={color} />
                  ))}
            </LinearGradient>
          </Defs>
          <Rect
            x={inset}
            y={inset}
            width={size.width - 2 * inset}
            height={size.height - 2 * inset}
            rx={Math.max(0, corner - inset)}
            fill={stroke === undefined ? "url(#fill)" : "none"}
            stroke={stroke === undefined ? undefined : "url(#fill)"}
            strokeWidth={stroke}
          />
        </Svg>
      ) : null}
    </View>
  );
}

/** The working orb: a brand-gradient ball that turns while OMP thinks or runs something. */
export function Orb({ size = 16, active = true }: { size?: number; active?: boolean }): ReactNode {
  const c = useColors();
  const value = useRef(new Animated.Value(0)).current;
  const on = useContext(MotionOn);
  useEffect(() => {
    if (!active || !on) return undefined;
    const loop = Animated.loop(Animated.timing(value, { toValue: 1, duration: 2_400, easing: Easing.linear, useNativeDriver: true }));
    loop.start();
    return () => loop.stop();
  }, [active, on, value]);
  const rotate = value.interpolate({ inputRange: [0, 1], outputRange: ["0deg", "360deg"] });
  return (
    <Animated.View style={{ width: size, height: size, transform: [{ rotate }] }}>
      <Svg width={size} height={size} viewBox="0 0 10 10">
        <Defs>
          <LinearGradient id="orb" {...GRADIENT}>
            {stops(c)}
          </LinearGradient>
        </Defs>
        <Circle cx={5} cy={5} r={5} fill="url(#orb)" />
        <Circle cx={3.6} cy={3.4} r={1.6} fill="#ffffff" opacity={0.35} />
      </Svg>
    </Animated.View>
  );
}

function createStyles(c: Palette) {
  return {
    wordmark: { flexDirection: "row", alignItems: "center", gap: 10, minWidth: 0 },
    wordmarkText: { fontFamily: SANS, fontSize: 26, lineHeight: 32, fontWeight: "600", letterSpacing: -0.8, color: c.fg },
    wordmarkSlash: { fontFamily: SANS, fontSize: 22, lineHeight: 32, fontWeight: "400", color: c.fgGhost },
    wordmarkApp: { flexShrink: 1, fontFamily: MONO, fontSize: 13, lineHeight: 32, fontWeight: "400", color: c.fgFaint },
    stream: { height: 18, justifyContent: "center" },
    streamBar: { width: STREAM_W, height: 3, transformOrigin: "left" },
  } as const;
}

/** One sweep of the running shimmer, and the pause before the next. */
const SHIMMER_MS = 1_600;
const SHIMMER_DELAY = 300;
/** The sweep's half width, as a share of the label. */
const SWEEP = 0.32;

/**
 * A one-line label with the brand gradient sweeping across its glyphs, left
 * to right, over a quiet base colour: what a running turn is doing. Each
 * glyph takes its colour from where the sweep is, so no mask is needed. The
 * label clips at its box rather than wrapping.
 */
export function ShimmerText({
  text,
  style,
  maxFontSizeMultiplier,
}: {
  text: string;
  style: TextStyle;
  maxFontSizeMultiplier?: number;
}): ReactNode {
  const c = useColors();
  const reducedMotion = useReducedMotion();
  const on = useContext(MotionOn);
  const reduced = reducedMotion || !on;
  // One UI-thread clock for every glyph: the sweep runs every frame while a turn streams, so it must not touch JS.
  const value = useSharedValue(0);
  useEffect(() => {
    if (reduced) return undefined;
    value.set(
      withRepeat(
        withSequence(
          withTiming(1, { duration: SHIMMER_MS, easing: REasing.linear }),
          withDelay(SHIMMER_DELAY, withTiming(0, { duration: 0 })),
        ),
        -1,
      ),
    );
    return () => cancelAnimation(value);
  }, [reduced, value]);
  const glyphs = Array.from(text);
  const base = typeof style.color === "string" ? style.color : c.fgFaint;
  const n = glyphs.length;
  return (
    <View style={{ flexDirection: "row", flexShrink: 1, minWidth: 0, overflow: "hidden" }} accessible accessibilityLabel={text}>
      {glyphs.map((glyph, index) => (
        <ShimmerGlyph
          key={index}
          glyph={glyph}
          at={n <= 1 ? 0.5 : index / (n - 1)}
          value={value}
          base={base}
          colors={[c.accentA, c.accentV, c.accentB]}
          style={style}
          maxFontSizeMultiplier={maxFontSizeMultiplier}
        />
      ))}
    </View>
  );
}

/** One glyph of a shimmer: its colour is where the sweep is, relative to the glyph's place in the label. */
function ShimmerGlyph({
  glyph,
  at,
  value,
  base,
  colors,
  style,
  maxFontSizeMultiplier,
}: {
  glyph: string;
  at: number;
  value: SharedValue<number>;
  base: string;
  colors: [string, string, string];
  style: TextStyle;
  maxFontSizeMultiplier?: number;
}): ReactNode {
  const [a, v, b] = colors;
  const animated = useAnimatedStyle(() => {
    const span = 1 + 2 * SWEEP;
    const point = (d: number) => (at + d + SWEEP) / span;
    const x = value.get();
    // Outside the sweep the glyph rests on its base colour (interpolateColor clamps at the ends).
    return {
      color: interpolateColor(x, [point(-SWEEP), point(-SWEEP / 2), point(0), point(SWEEP / 2), point(SWEEP)], [base, a, v, b, base]),
    };
  }, [at, base, a, v, b]);
  return (
    <Reanimated.Text style={[style, animated]} maxFontSizeMultiplier={maxFontSizeMultiplier} importantForAccessibility="no">
      {glyph}
    </Reanimated.Text>
  );
}
