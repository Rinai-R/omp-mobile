import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Gesture } from "react-native-gesture-handler";
import { ReduceMotion, useAnimatedStyle, useSharedValue, withSequence, withSpring, withTiming } from "react-native-reanimated";
import { scheduleOnRN } from "react-native-worklets";
import { EASE_OUT, SPRING_SNAP, SPRING_TAB, project, rubberband } from "../motion";

/** As the lens leaves for another choice it stretches along its way, and settles with a wobble, as liquid would. */
const STRETCH = 1.22;
const STRETCH_OUT = { duration: 110, easing: EASE_OUT, reduceMotion: ReduceMotion.System } as const;
const STRETCH_SETTLE = { duration: 480, dampingRatio: 0.5, reduceMotion: ReduceMotion.System } as const;
/** Held under the finger the lens lifts, a little larger. */
const LIFT = 1.08;
/** A drag only starts past this much sideways travel, so a tap stays a tap and a vertical swipe is left alone. */
const DRAG_AFTER = 8;
const VERTICAL_FAIL = 16;
/** A throw carries the lens on as a flick of a short row would (a scroll view's 0.998 throws pages). */
const THROW_DECELERATION = 0.99;

function clampIndex(at: number, count: number): number {
  "worklet";
  return Math.min(count - 1, Math.max(0, Math.round(at)));
}

/**
 * The lens of a row of `count` equal choices, `slot` wide, the first `inset`
 * in from the row's left (the tab bar, a segmented control). A change of
 * `index` sends it there, stretching on its way. The finger can also drag
 * it: held, it lifts and follows the finger 1:1 (resisting past the ends);
 * let go, it springs on to the choice it was thrown toward, with the finger's
 * speed, and `onPick` takes that choice. `hover` is the choice under it while
 * it is held, for the labels to follow. Put `gesture` on the row, `style` on
 * the lens (its parent's left edge is the row's).
 */
export function useLens({ count, slot, inset, index, onPick }: { count: number; slot: number; inset: number; index: number; onPick: (index: number) => void }) {
  const x = useSharedValue(0);
  const stretch = useSharedValue(1);
  const lift = useSharedValue(1);
  const grab = useSharedValue(0);
  const near = useSharedValue(-1);
  const [hover, setHover] = useState<number | null>(null);
  const placed = useRef(false);
  /** Where a tap or drag already sent the lens: `index` catching up with it, or with an earlier choice, does not move it. */
  const thrown = useRef<number | null>(null);

  useEffect(() => {
    if (slot === 0) return;
    const to = inset + index * slot;
    // The first layout puts the lens in place; only a change of choice moves it.
    if (!placed.current) {
      placed.current = true;
      x.set(to);
      return;
    }
    const headed = thrown.current;
    if (headed !== null) {
      // Arrived (or an earlier quick choice was rendered while the lens is already headed past it).
      if (headed === index) thrown.current = null;
      return;
    }
    x.set(withSpring(to, SPRING_TAB));
    stretch.set(withSequence(withTiming(STRETCH, STRETCH_OUT), withSpring(1, STRETCH_SETTLE)));
  }, [index, inset, slot, stretch, x]);

  /** Send the lens to a choice now, on a tap, before `index` follows. */
  const moveTo = useCallback(
    (to: number) => {
      // Measured against where it is headed: a second quick tap, before `index` follows the first, still counts.
      if (slot === 0 || to === (thrown.current ?? index)) return;
      thrown.current = to === index ? null : to;
      x.set(withSpring(inset + to * slot, SPRING_TAB));
      stretch.set(withSequence(withTiming(STRETCH, STRETCH_OUT), withSpring(1, STRETCH_SETTLE)));
    },
    [index, inset, slot, stretch, x],
  );

  const pick = useCallback(
    (to: number) => {
      setHover(null);
      if (to === index) return;
      thrown.current = to;
      onPick(to);
    },
    [index, onPick],
  );

  const gesture = useMemo(
    () =>
      Gesture.Pan()
        .enabled(slot > 0)
        .activeOffsetX([-DRAG_AFTER, DRAG_AFTER])
        .failOffsetY([-VERTICAL_FAIL, VERTICAL_FAIL])
        .onBegin((event) => {
          // Held on the lens it keeps its place under the finger; held elsewhere it comes to the finger.
          const on = event.x - x.get();
          grab.set(on >= 0 && on <= slot ? on : slot / 2);
        })
        .onStart(() => {
          lift.set(withSpring(LIFT, SPRING_SNAP));
        })
        .onUpdate((event) => {
          const min = inset;
          const max = inset + (count - 1) * slot;
          const want = event.x - grab.get();
          x.set(want < min ? min + rubberband(want - min, slot) : want > max ? max + rubberband(want - max, slot) : want);
          const at = clampIndex((x.get() - inset) / slot, count);
          if (at !== near.get()) {
            near.set(at);
            scheduleOnRN(setHover, at);
          }
        })
        .onEnd((event) => {
          const to = clampIndex((x.get() + project(event.velocityX, THROW_DECELERATION) - inset) / slot, count);
          x.set(withSpring(inset + to * slot, { ...SPRING_TAB, velocity: event.velocityX }));
          lift.set(withSpring(1, STRETCH_SETTLE));
          near.set(-1);
          scheduleOnRN(pick, to);
        }),
    [count, grab, inset, lift, near, pick, slot, x],
  );

  // Wider as it travels, a little flatter, so it reads as the same drop of liquid.
  const style = useAnimatedStyle(() => ({
    transform: [{ translateX: x.get() }, { scaleX: stretch.get() * lift.get() }, { scaleY: (2 - Math.sqrt(stretch.get())) * lift.get() }],
  }));

  return { gesture, style, hover, moveTo };
}
