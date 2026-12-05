import { Fragment, createContext, useContext, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type Context, type ReactNode } from "react";
import { AccessibilityInfo, StyleSheet, View, findNodeHandle } from "react-native";
import { modalTop } from "../overlays";

/**
 * Overlays drawn in the app's own view tree, above every screen: sheets.
 * A native Modal is a window of its own, and it takes every touch until it
 * is gone; here a closing sheet stops taking touches the moment it starts
 * to leave, and the screen under it answers the next tap.
 *
 * A Modal is also all a screen reader sees while it is up. So is the top
 * modal overlay here: while one is up, the app under it and every overlay
 * beneath it are hidden from accessibility (`no-hide-descendants` on Android,
 * `accessibilityElementsHidden` on iOS), the top one is the modal view, and
 * the screen reader's focus is sent into it as it opens. An overlay that is
 * leaving (`modal` false) hides nothing, as it takes no touches.
 *
 * A portal renders where the host is, not where it is written, so the
 * contexts it reads would be the host's. The contexts registered with
 * `bridgeContext` are read where the portal is written and provided again
 * around its content.
 */

interface Overlay {
  node: ReactNode;
  modal: boolean;
}

interface PortalApi {
  mount: (key: string, overlay: Overlay) => void;
  unmount: (key: string) => void;
}

const PortalContext = createContext<PortalApi | null>(null);
const bridged: Context<unknown>[] = [];

/** Carry this context's value from where a portal is written into what it draws. Call at module load. */
export function bridgeContext<T>(context: Context<T>): void {
  bridged.push(context as Context<unknown>);
}

/** The host: the app's content, then every open overlay over it, the last opened on top. */
export function PortalProvider({ children }: { children: ReactNode }): ReactNode {
  const [overlays, setOverlays] = useState<ReadonlyMap<string, Overlay>>(() => new Map());
  const api = useMemo<PortalApi>(
    () => ({
      mount: (key, overlay) => setOverlays((current) => new Map(current).set(key, overlay)),
      unmount: (key) =>
        setOverlays((current) => {
          if (!current.has(key)) return current;
          const next = new Map(current);
          next.delete(key);
          return next;
        }),
    }),
    [],
  );
  const entries = [...overlays];
  const top = modalTop(entries.map(([key, overlay]) => ({ key, modal: overlay.modal })));
  const covered = top !== undefined;
  // The screen reader's focus goes into an overlay as it becomes the top one.
  const views = useRef(new Map<string, View | null>());
  useEffect(() => {
    if (top === undefined) return;
    const tag = findNodeHandle(views.current.get(top) ?? null);
    if (tag !== null) AccessibilityInfo.setAccessibilityFocus(tag);
  }, [top]);
  return (
    <PortalContext.Provider value={api}>
      {/* Always this wrapper, so opening an overlay never remounts the app under it. */}
      <View
        style={styles.fill}
        importantForAccessibility={covered ? "no-hide-descendants" : "auto"}
        accessibilityElementsHidden={covered}
      >
        {children}
      </View>
      <View pointerEvents="box-none" style={StyleSheet.absoluteFill}>
        {entries.map(([key, overlay]) => {
          const hidden = covered && key !== top;
          return (
            <Fragment key={key}>
              <View
                ref={(view) => {
                  if (view === null) views.current.delete(key);
                  else views.current.set(key, view);
                }}
                pointerEvents="box-none"
                style={StyleSheet.absoluteFill}
                importantForAccessibility={hidden ? "no-hide-descendants" : "auto"}
                accessibilityElementsHidden={hidden}
                accessibilityViewIsModal={key === top}
              >
                {overlay.node}
              </View>
            </Fragment>
          );
        })}
      </View>
    </PortalContext.Provider>
  );
}

const styles = StyleSheet.create({ fill: { flex: 1 } });

/** Draws `children` in the host. `modal`: it is up and the screen reader sees only it; false while it leaves. */
export function Portal({ children, modal = true }: { children: ReactNode; modal?: boolean }): ReactNode {
  const api = useContext(PortalContext);
  if (api === null) throw new Error("A Portal renders inside a PortalProvider");
  const key = useId();
  // The registry is fixed once the app's modules have loaded: the same contexts are read on every render.
  const values = bridged.map((context) => useContext(context));
  const node = bridged.reduceRight<ReactNode>((inner, context, index) => <context.Provider value={values[index]}>{inner}</context.Provider>, children);
  useLayoutEffect(() => {
    api.mount(key, { node, modal });
  });
  useLayoutEffect(() => () => api.unmount(key), [api, key]);
  return null;
}
