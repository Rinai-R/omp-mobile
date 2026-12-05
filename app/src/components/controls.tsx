import { useCallback, useEffect, useState, type ReactNode } from "react";
import { Pressable, StyleSheet, Text, View, type StyleProp, type ViewStyle } from "react-native";
import { GestureDetector } from "react-native-gesture-handler";
import Animated, { ReduceMotion, useAnimatedStyle, useSharedValue, withSpring } from "react-native-reanimated";
import { SANS, radius, useColors, useStyles, type Palette } from "../theme";
import { useLens } from "./lens";

/**
 * Controls of the content layer: solid, as a list draws them. No
 * glass here (glass is for what floats over content, `Glass.tsx`); the
 * motion is what they share with the tab bar.
 */

const SEGMENTED = 36;
const INSET = 3;

/**
 * A choice of a few: a quiet track with a raised pill on the chosen one. Tap
 * one and the pill slides there; or drag it (`useLens`).
 */
export function Segmented<K extends string>({
  options,
  value,
  onChange,
  style,
}: {
  options: readonly { key: K; label: string }[];
  value: K;
  onChange: (key: K) => void;
  style?: StyleProp<ViewStyle>;
}): ReactNode {
  const styles = useStyles(createStyles);
  const [width, setWidth] = useState(0);
  const slot = width === 0 ? 0 : (width - 2 * INSET) / options.length;
  const index = Math.max(0, options.findIndex((option) => option.key === value));
  const pick = useCallback((at: number) => onChange(options[at]?.key ?? value), [onChange, options, value]);
  const lens = useLens({ count: options.length, slot, inset: INSET, index, onPick: pick });
  const shown = lens.hover ?? index;
  return (
    <GestureDetector gesture={lens.gesture}>
      <View style={[styles.track, style]} accessibilityRole="tablist" onLayout={(event) => setWidth(event.nativeEvent.layout.width)}>
        {slot > 0 ? <Animated.View pointerEvents="none" style={[styles.pill, { width: slot }, lens.style]} /> : null}
        {options.map((option, at) => (
          <Pressable
            key={option.key}
            onPress={() => {
              // The pill moves now; the page under it regroups after.
              lens.moveTo(at);
              onChange(option.key);
            }}
            style={styles.segment}
            accessibilityRole="tab"
            accessibilityState={{ selected: option.key === value }}
          >
            <Text style={at === shown ? styles.textOn : styles.text} numberOfLines={1}>
              {option.label}
            </Text>
          </Pressable>
        ))}
      </View>
    </GestureDetector>
  );
}

const TOGGLE = { duration: 260, dampingRatio: 0.9, reduceMotion: ReduceMotion.System } as const;
const TOGGLE_W = 50;
const TOGGLE_H = 30;
const THUMB = 26;

/** On or off: ink when on, a quiet track when off, a white thumb that slides. */
export function Toggle({ value, onChange, disabled, label }: { value: boolean; onChange: (on: boolean) => void; disabled?: boolean; label: string }): ReactNode {
  const styles = useStyles(createStyles);
  const c = useColors();
  const on = useSharedValue(value ? 1 : 0);
  useEffect(() => {
    on.set(withSpring(value ? 1 : 0, TOGGLE));
  }, [on, value]);
  const fill = useAnimatedStyle(() => ({ opacity: on.get() }));
  const thumb = useAnimatedStyle(() => ({ transform: [{ translateX: 2 + on.get() * (TOGGLE_W - THUMB - 4) }] }));
  return (
    <Pressable
      onPress={() => onChange(!value)}
      disabled={disabled}
      hitSlop={8}
      accessibilityRole="switch"
      accessibilityLabel={label}
      accessibilityState={{ checked: value, disabled }}
      style={disabled && styles.disabled}
    >
      <View style={styles.toggle}>
        <Animated.View style={[StyleSheet.absoluteFill, { borderRadius: TOGGLE_H / 2, backgroundColor: c.fg }, fill]} />
        <Animated.View style={[styles.thumb, thumb]} />
      </View>
    </Pressable>
  );
}

function createStyles(c: Palette) {
  const text = { fontFamily: SANS, fontSize: 13.5, lineHeight: 18, fontWeight: "500", color: c.fgMuted } as const;
  return {
    track: { height: SEGMENTED, flexDirection: "row", padding: INSET, borderRadius: radius.pill, backgroundColor: c.search },
    pill: { position: "absolute", top: INSET, bottom: INSET, left: 0, borderRadius: radius.pill, backgroundColor: c.segment, boxShadow: c.knobShadow },
    segment: { flex: 1, alignItems: "center", justifyContent: "center", paddingHorizontal: 4 },
    text,
    textOn: { ...text, fontWeight: "600", color: c.fg },
    toggle: { width: TOGGLE_W, height: TOGGLE_H, borderRadius: TOGGLE_H / 2, justifyContent: "center", backgroundColor: c.search },
    thumb: { width: THUMB, height: THUMB, borderRadius: THUMB / 2, backgroundColor: "#ffffff", boxShadow: c.knobShadow },
    disabled: { opacity: 0.5 },
  } as const;
}
