import { useCallback, useEffect, useImperativeHandle, useMemo, useRef, useState, type ReactNode, type Ref } from "react";
import { StyleSheet, View, useWindowDimensions } from "react-native";
import { Gesture, GestureDetector } from "react-native-gesture-handler";
import Animated, { useAnimatedStyle, useSharedValue, withSpring } from "react-native-reanimated";
import { scheduleOnRN } from "react-native-worklets";
import { SPRING_TAB, project, rubberband } from "../motion";

/** A sideways drag only takes the pages past this much travel, and gives up to a vertical scroll first. */
const DRAG_AFTER = 18;
const VERTICAL_FAIL = 12;

/**
 * The root tabs side by side, as one strip: choosing a tab slides the strip
 * there, and a sideways drag moves it under the finger (resisting past the
 * ends) and lets go toward the tab it was thrown at, which `onIndex` then
 * chooses. Every page stays mounted, so its scroll and state survive.
 * Inner horizontal gestures (the segmented control) win: they start sooner.
 */
/** Slides the strip to a page at once, before React has rendered the change of tab. */
export interface TabPagerHandle {
  slideTo: (index: number) => void;
}

export function TabPager({
  index,
  onIndex,
  ref,
  children,
}: {
  index: number;
  onIndex: (index: number) => void;
  ref?: Ref<TabPagerHandle>;
  children: readonly ReactNode[];
}): ReactNode {
  // The window's width until the frame is measured, the strip already at the tab: the first frame shows the right page.
  const [width, setWidth] = useState(useWindowDimensions().width);
  const count = children.length;
  const x = useSharedValue(-index * width);
  const start = useSharedValue(0);
  const placedAt = useRef(width);
  // The gesture is built once per size: a new one on every render (a new `onIndex`) would lose the drag after a switch.
  const latest = useRef(onIndex);
  // Where a tap or drag already sent the strip: `index` catching up with it, or with an earlier quick choice, does not move it.
  const pending = useRef<number | null>(null);
  latest.current = onIndex;
  const shown = useRef(index);
  shown.current = index;
  const report = useCallback((to: number) => {
    // Back onto the page already shown: nothing for `index` to catch up with.
    if (to !== shown.current) pending.current = to;
    latest.current(to);
  }, []);
  useImperativeHandle(
    ref,
    () => ({
      slideTo: (to: number) => {
        pending.current = to === shown.current ? null : to;
        if (width > 0) x.set(withSpring(-to * width, SPRING_TAB));
      },
    }),
    [width, x],
  );

  useEffect(() => {
    if (width === 0) return;
    const to = -index * width;
    // A new size puts the strip in place at once; only a change of tab slides it.
    if (placedAt.current !== width) {
      placedAt.current = width;
      x.set(-(pending.current ?? index) * width);
      return;
    }
    const headed = pending.current;
    if (headed !== null) {
      if (headed === index) pending.current = null;
      return;
    }
    x.set(withSpring(to, SPRING_TAB));
  }, [index, width, x]);

  const pan = useMemo(
    () =>
      Gesture.Pan()
        .enabled(width > 0)
        .activeOffsetX([-DRAG_AFTER, DRAG_AFTER])
        .failOffsetY([-VERTICAL_FAIL, VERTICAL_FAIL])
        .onStart(() => {
          start.set(x.get());
        })
        .onUpdate((event) => {
          const min = -(count - 1) * width;
          const want = start.get() + event.translationX;
          x.set(want > 0 ? rubberband(want, width) : want < min ? min + rubberband(want - min, width) : want);
        })
        .onEnd((event) => {
          const projected = x.get() + project(event.velocityX, 0.99);
          const to = Math.min(count - 1, Math.max(0, Math.round(-projected / width)));
          x.set(withSpring(-to * width, { ...SPRING_TAB, velocity: event.velocityX }));
          scheduleOnRN(report, to);
        }),
    [count, report, start, width, x],
  );

  const strip = useAnimatedStyle(() => ({ transform: [{ translateX: x.get() }] }));

  return (
    <GestureDetector gesture={pan}>
      <View style={styles.frame} onLayout={(event) => setWidth(event.nativeEvent.layout.width)}>
        <Animated.View style={[styles.strip, { width: width * count }, strip]}>
          {children.map((page, at) => (
            <View key={at} style={{ width }}>
              {page}
            </View>
          ))}
        </Animated.View>
      </View>
    </GestureDetector>
  );
}

const styles = StyleSheet.create({
  frame: { flex: 1, overflow: "hidden" },
  strip: { flex: 1, flexDirection: "row" },
});
