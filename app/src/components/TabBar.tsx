import { useCallback, useState, type ReactNode, type RefObject } from "react";
import { StyleSheet, Text, View } from "react-native";
import { GestureDetector } from "react-native-gesture-handler";
import Animated, { type SharedValue } from "react-native-reanimated";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { GlassBackdrop, type GlassLevel } from "../../modules/omp-glass/src";
import { t } from "../i18n/index.ts";
import { SANS, useColors, useStyles, type Palette } from "../theme";
import { GlassPanel, LOOKS } from "./Glass";
import { AutomationGlyph, ChatGlyph, ComputerGlyph, SettingsGlyph } from "./icons";
import { useLens } from "./lens";
import { PressableScale } from "./ui";

export type Tab = "sessions" | "computers" | "automations" | "settings";

/** The capsule's height (icons only: no labels under them), its gap to the home indicator, its inset from the screen's sides. */
const CAPSULE = 58;
const GAP = 8;
const SIDE = 16;
/** The lens inside the capsule: this far in from its edges. */
const LENS_INSET = 5;
const LENS_RADIUS = (CAPSULE - 2 * LENS_INSET) / 2;
/** The lens's own level is not used: the capsule's says what this device draws. */
const ignoreLevel = (): void => undefined;

/** The room the tab bar takes above the home indicator: screens pad their content and floating buttons by it. */
export const TAB_BAR_HEIGHT = CAPSULE + GAP;

const TABS: readonly { tab: Tab; label: () => string; icon: (color: string, on: boolean) => ReactNode }[] = [
  { tab: "sessions", label: () => t("home.tab.sessions"), icon: (color, on) => <ChatGlyph size={26} color={color} filled={on} /> },
  { tab: "computers", label: () => t("home.tab.computers"), icon: (color, on) => <ComputerGlyph size={26} color={color} filled={on} /> },
  { tab: "automations", label: () => t("home.tab.automations"), icon: (color, on) => <AutomationGlyph size={24} color={color} filled={on} /> },
  { tab: "settings", label: () => t("common.settings"), icon: (color, on) => <SettingsGlyph size={26} color={color} filled={on} /> },
];

export const TAB_ORDER = TABS.map(({ tab }) => tab);

/**
 * The bottom tab bar: a thin capsule of refracting glass floating over the current
 * tab's page, icons only (each tab's name is its accessibility label), with a
 * drop of glass, the lens, on the chosen tab. A tap sends
 * the lens there, stretching on its way; a drag carries it under the finger
 * and the tab it is let go over is chosen (the pages themselves switch in
 * place). The native glass (Android 12+, its lens from 13) blurs and bends
 * `target`, the tabs' pages; where it cannot, the capsule is an almost opaque
 * tint with an SVG rim. `badge` counts sessions waiting for an answer, on the Sessions tab.
 * @param under - how much of the current tab's content runs on under the bar: the shadow appears with it.
 */
export function TabBar({
  current,
  badge,
  onSelect,
  under,
  target,
}: {
  current: Tab;
  badge: number;
  onSelect: (tab: Tab) => void;
  under: SharedValue<number>;
  target: RefObject<View | null>;
}): ReactNode {
  const styles = useStyles(createStyles);
  const colors = useColors();
  const insets = useSafeAreaInsets();
  const [level, setLevel] = useState<GlassLevel>("none");
  const [width, setWidth] = useState(0);
  const lensWidth = width === 0 ? 0 : (width - 2 * LENS_INSET) / TABS.length;
  const index = TABS.findIndex((item) => item.tab === current);
  const pick = useCallback((at: number) => onSelect(TABS[at]?.tab ?? current), [current, onSelect]);
  const lens = useLens({ count: TABS.length, slot: lensWidth, inset: LENS_INSET, index, onPick: pick });
  const shown = lens.hover ?? index;

  return (
    <GestureDetector gesture={lens.gesture}>
      <GlassPanel
        target={target}
        radius={CAPSULE / 2}
        under={under}
        onLevel={setLevel}
        style={[styles.bar, { bottom: GAP + insets.bottom }]}
        accessibilityRole="tablist"
        onLayout={(event) => setWidth(event.nativeEvent.layout.width)}
      >
        <View pointerEvents="none" style={[StyleSheet.absoluteFill, styles.veil]} />
        {lensWidth > 0 ? (
          <Animated.View pointerEvents="none" style={[styles.lens, { width: lensWidth }, lens.style]}>
            {level === "liquid" ? (
              <GlassBackdrop
                target={target}
                look={{ ...LOOKS.drop, rimColor: colors.lensRim }}
                cornerRadius={LENS_RADIUS}
                fill={colors.bg}
                onLevel={ignoreLevel}
                style={StyleSheet.absoluteFill}
              />
            ) : null}
            {level === "liquid" ? <View style={[StyleSheet.absoluteFill, styles.veil]} /> : null}
            <View style={[StyleSheet.absoluteFill, styles.lensTint]} />
          </Animated.View>
        ) : null}
        <View style={styles.tabs}>
          {TABS.map(({ tab, label, icon }, at) => {
            const on = at === shown;
            return (
              <PressableScale
                key={tab}
                onPress={() => {
                  lens.moveTo(at);
                  onSelect(tab);
                }}
                // A small icon and label: a deeper sink than a row so it reads at this size.
                scale={0.92}
                style={styles.tab}
                accessibilityRole="tab"
                accessibilityState={{ selected: tab === current }}
                accessibilityLabel={tab === "sessions" && badge > 0 ? `${label()}, ${t("machines.waiting", { count: badge })}` : label()}
              >
                {icon(on ? colors.tint : colors.fgMuted, on)}
                {tab === "sessions" && badge > 0 ? (
                  <View style={styles.badge}>
                    <Text style={styles.badgeText}>{badge > 99 ? "99+" : badge}</Text>
                  </View>
                ) : null}
              </PressableScale>
            );
          })}
        </View>
      </GlassPanel>
    </GestureDetector>
  );
}

function createStyles(c: Palette) {
  return {
    bar: { position: "absolute", left: SIDE, right: SIDE, height: CAPSULE },
    veil: { backgroundColor: c.capsuleThin, borderRadius: CAPSULE / 2 },
    lens: { position: "absolute", top: LENS_INSET, bottom: LENS_INSET, left: 0, borderRadius: LENS_RADIUS, overflow: "hidden" },
    lensTint: { backgroundColor: c.lens, borderRadius: LENS_RADIUS, borderWidth: StyleSheet.hairlineWidth, borderColor: c.capsuleBorder },
    tabs: { flex: 1, flexDirection: "row", paddingHorizontal: LENS_INSET },
    tab: { flex: 1, alignItems: "center", justifyContent: "center" },
    // On the icon's top right, ringed in the capsule's colour so it stays crisp over any tint.
    badge: {
      position: "absolute",
      top: 8,
      left: "50%",
      marginLeft: 6,
      minWidth: 18,
      height: 18,
      paddingHorizontal: 5,
      borderRadius: 9,
      borderWidth: 2,
      borderColor: c.capsule,
      alignItems: "center",
      justifyContent: "center",
      backgroundColor: c.badge,
    },
    badgeText: { fontFamily: SANS, fontSize: 10, lineHeight: 12, fontWeight: "600", color: "#ffffff" },
  } as const;
}
