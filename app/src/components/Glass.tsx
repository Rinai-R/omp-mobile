import { useCallback, useState, type ReactNode, type RefObject } from "react";
import { Pressable, StyleSheet, View, type StyleProp, type ViewProps, type ViewStyle } from "react-native";
import Animated, { Extrapolation, ReduceMotion, interpolate, useAnimatedStyle, useSharedValue, withSpring, type SharedValue } from "react-native-reanimated";
import Svg, { Defs, LinearGradient, Rect, Stop } from "react-native-svg";
import { GlassBackdrop, type GlassLevel, type GlassLook } from "../../modules/omp-glass/src";
import { useColors } from "../theme";

/** How far (px) content must run on under a floating surface before its shadow is fully there. */
const SHADOW_FULL_AFTER = 24;

/**
 * Glass is the navigation layer only: what floats over
 * content (the tab bar, the chat's header and composer, the page's search and
 * New button, a floating card). Lists, cards, settings and their controls
 * are the content layer and stay solid (`controls.tsx`, `ui.tsx`); glass
 * never sits on glass. One glass, the tab bar's, and two companions (lengths
 * in dp; the rim light's colour comes from the palette):
 * - `glass`: every floating surface; little blur, so what passes under stays
 *   recognisable, saturated, bent at the rim. The bend is a band at the
 *   edge, never the whole of a small piece (`bend`), or it reads as a drop.
 * - `drop`: the lens on a chosen tab or segment; clearer glass that magnifies.
 */
export const LOOKS = {
  glass: { blur: 6, refraction: 22, refractionAmount: 26, magnify: 1, saturation: 1.6, rimWidth: 1 },
  drop: { blur: 2, refraction: 16, refractionAmount: 18, magnify: 1.12, saturation: 1.8, rimWidth: 1.5 },
} as const satisfies Record<string, Omit<GlassLook, "rimColor">>;

/**
 * A scroll edge at the screen's top or bottom (`edge`), `height` tall: the
 * content fades into the page's colour toward the edge, so floating chrome
 * sits on the page with no bar and no hairline. `presence` (0 to 1, on the
 * UI thread) brings it in; omitted, it is always there. No blur: the band is
 * almost opaque where chrome sits, so a blur under it would barely show, and
 * it would be redone over the whole width on every frame anything moves.
 */
export function ScrollEdge({
  edge,
  height,
  presence,
}: {
  edge: "top" | "bottom";
  height: number;
  presence?: SharedValue<number>;
}): ReactNode {
  const c = useColors();
  const shown = useAnimatedStyle(() => ({ opacity: presence === undefined ? 1 : presence.get() }));
  // Solid at the screen's edge (no text runs under the status bar or the chrome), dissolving past the chrome's band.
  return (
    <Animated.View pointerEvents="none" style={[styles.edge, edge === "top" ? styles.top : styles.bottom, { height }, shown]}>
      <Svg style={StyleSheet.absoluteFill} width="100%" height="100%">
        <Defs>
          <LinearGradient id="edge" x1="0" y1={edge === "top" ? "0" : "1"} x2="0" y2={edge === "top" ? "1" : "0"}>
            <Stop offset="0" stopColor={c.bg} stopOpacity={1} />
            <Stop offset="0.55" stopColor={c.bg} stopOpacity={0.92} />
            <Stop offset="1" stopColor={c.bg} stopOpacity={0} />
          </LinearGradient>
        </Defs>
        <Rect x={0} y={0} width="100%" height="100%" fill="url(#edge)" />
      </Svg>
    </Animated.View>
  );
}

interface GlassPanelProps extends ViewProps {
  /** Without a target, float on an opaque surface without replaying the scrolling content. */
  target?: RefObject<View | null>;
  radius: number;
  /** Content run on under the surface (px), on the UI thread: its shadow deepens with it. */
  under?: SharedValue<number>;
  /** How the glass draws, for a surface that adds glass of its own (the tab bar's lens). */
  onLevel?: (level: GlassLevel) => void;
}

/** Pieces this round or smaller (buttons, chips, fields) bend less than the tab bar's capsule. */
const SMALL_RADIUS = 24;

/**
 * The glass's look for a piece `radius` round: on a small piece the rim's
 * bend is at most a third of the radius deep, so a button bends at its edge
 * like the tab bar does and is not a lens through and through.
 */
export function bend(look: Omit<GlassLook, "rimColor">, radius: number): Omit<GlassLook, "rimColor"> {
  if (radius > SMALL_RADIUS) return look;
  const depth = Math.min(look.refraction, radius / 3);
  return { ...look, refraction: depth, refractionAmount: look.refraction === 0 ? 0 : (look.refractionAmount * depth) / look.refraction };
}

/**
 * A floating surface of the app's glass: its shadow, the glass and its veil,
 * each rounded to `radius`; where the native lens does not draw, a faint rim
 * stands in for its rim light (no gloss: a highlight across it reads as an
 * old-fashioned button). Children are not clipped, so a menu may open out of
 * it. Sized by `style` or by its children.
 */
export function GlassPanel({ target, ...props }: GlassPanelProps): ReactNode {
  return target === undefined ? <SolidPanel {...props} /> : <LensPanel target={target} {...props} />;
}

/** Chat can have seven surfaces over the same moving list. Keep its text legible with one layer per surface. */
function SolidPanel({ radius, under, onLevel, style, ...rest }: GlassPanelProps): ReactNode {
  const c = useColors();
  return (
    <View
      {...rest}
      style={[{ borderRadius: radius, backgroundColor: c.raised, borderWidth: StyleSheet.hairlineWidth, borderColor: c.capsuleBorder, boxShadow: c.knobShadow }, style]}
    />
  );
}

function LensPanel({ target, radius, under, onLevel, style, children, ...rest }: GlassPanelProps & { target: RefObject<View | null> }): ReactNode {
  const c = useColors();
  const [level, setLevel] = useState<GlassLevel>("none");
  const [size, setSize] = useState({ width: 0, height: 0 });
  const liquid = level === "liquid";
  const shadow = useAnimatedStyle(() => ({
    opacity: under === undefined ? 1 : interpolate(under.get(), [0, SHADOW_FULL_AFTER], [0.35, 1], Extrapolation.CLAMP),
  }));
  const report = useCallback(
    (now: GlassLevel): void => {
      setLevel(now);
      onLevel?.(now);
    },
    [onLevel],
  );
  const veil = level === "none" ? c.capsule : liquid ? c.capsuleClear : c.capsuleThin;
  return (
    <View style={style} {...rest}>
      {/* The shadow is its own layer under the glass: its strength follows what runs underneath. */}
      <Animated.View pointerEvents="none" style={[StyleSheet.absoluteFill, { borderRadius: radius, backgroundColor: c.bg, boxShadow: c.capsuleShadow }, shadow]} />
      <View
        style={[styles.body, { borderRadius: radius, borderColor: c.capsuleBorder }]}
        onLayout={(event) => {
          const { width, height } = event.nativeEvent.layout;
          setSize((now) => (now.width === width && now.height === height ? now : { width, height }));
        }}
      >
        <GlassBackdrop target={target} look={{ ...bend(LOOKS.glass, radius), rimColor: c.glassRim }} cornerRadius={radius} fill={c.bg} onLevel={report} style={StyleSheet.absoluteFill} />
        <View pointerEvents="none" style={[StyleSheet.absoluteFill, { borderRadius: radius, backgroundColor: veil }]} />
        {liquid || size.width === 0 ? null : (
          <Svg pointerEvents="none" style={StyleSheet.absoluteFill} width="100%" height="100%">
            <Defs>
              <LinearGradient id="rim" x1="0" y1="0" x2="0" y2="1">
                <Stop offset="0" stopColor={c.capsuleRim.color} stopOpacity={c.capsuleRim.opacity} />
                <Stop offset="1" stopColor={c.capsuleRimLow.color} stopOpacity={c.capsuleRimLow.opacity} />
              </LinearGradient>
            </Defs>
            <Rect
              x={0.5}
              y={0.5}
              width={Math.max(0, size.width - 1)}
              height={Math.max(0, size.height - 1)}
              rx={Math.max(0, radius - 0.5)}
              fill="none"
              stroke="url(#rim)"
              strokeWidth={1}
            />
          </Svg>
        )}
        {children}
      </View>
    </View>
  );
}

/** Touched, glass swells a little and lights up under the finger; let go, it settles back. */
const PRESS_IN = { duration: 160, dampingRatio: 0.8, reduceMotion: ReduceMotion.System } as const;
const PRESS_OUT = { duration: 280, dampingRatio: 0.75, reduceMotion: ReduceMotion.System } as const;
const SWELL = 0.05;

/**
 * Glass that answers a touch: on the press itself (not the release) it swells
 * a little and its light comes up, so the finger sees it was heard before
 * anything opens.
 */
export function GlassPressable({
  radius,
  onPress,
  onLongPress,
  disabled,
  label,
  selected,
  style,
  children,
}: {
  radius: number;
  onPress: () => void;
  onLongPress?: () => void;
  disabled?: boolean;
  label?: string;
  selected?: boolean;
  style?: StyleProp<ViewStyle>;
  children: ReactNode;
}): ReactNode {
  const c = useColors();
  const pressed = useSharedValue(0);
  const body = useAnimatedStyle(() => ({ transform: [{ scale: 1 + SWELL * pressed.get() }] }));
  const glow = useAnimatedStyle(() => ({ opacity: pressed.get() }));
  return (
    <Pressable
      onPress={onPress}
      onLongPress={onLongPress}
      disabled={disabled}
      onPressIn={() => pressed.set(withSpring(1, PRESS_IN))}
      onPressOut={() => pressed.set(withSpring(0, PRESS_OUT))}
      hitSlop={6}
      accessibilityRole="button"
      accessibilityLabel={label}
      accessibilityState={{ disabled, selected }}
      style={[style, disabled && styles.disabled]}
    >
      <Animated.View style={body}>
        {children}
        <Animated.View pointerEvents="none" style={[StyleSheet.absoluteFill, { borderRadius: radius, backgroundColor: c.glassGlow }, glow]} />
      </Animated.View>
    </Pressable>
  );
}

/** The height of glass buttons. */
export const GLASS_BUTTON = 44;

/** A round button of glass floating over `target` (back, files). */
export function GlassButton({
  target,
  onPress,
  disabled,
  label,
  size = GLASS_BUTTON,
  style,
  children,
}: {
  target?: RefObject<View | null>;
  onPress: () => void;
  disabled?: boolean;
  label: string;
  size?: number;
  style?: StyleProp<ViewStyle>;
  children: ReactNode;
}): ReactNode {
  return (
    <GlassPressable radius={size / 2} onPress={onPress} disabled={disabled} label={label} style={style}>
      <GlassPanel target={target} radius={size / 2} style={{ width: size, height: size }}>
        <View style={styles.center}>{children}</View>
      </GlassPanel>
    </GlassPressable>
  );
}

const styles = StyleSheet.create({
  edge: { position: "absolute", left: 0, right: 0 },
  top: { top: 0 },
  bottom: { bottom: 0 },
  body: { flexGrow: 1, borderWidth: StyleSheet.hairlineWidth },
  center: { flex: 1, alignItems: "center", justifyContent: "center" },
  disabled: { opacity: 0.5 },
});
