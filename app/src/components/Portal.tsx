import { Fragment, createContext, useContext, useId, useLayoutEffect, useMemo, useState, type Context, type ReactNode } from "react";
import { StyleSheet, View } from "react-native";

/**
 * Overlays drawn in the app's own view tree, above every screen: sheets.
 * A native Modal is a window of its own, and it takes every touch until it
 * is gone; here a closing sheet stops taking touches the moment it starts
 * to leave, and the screen under it answers the next tap.
 *
 * A portal renders where the host is, not where it is written, so the
 * contexts it reads would be the host's. The contexts registered with
 * `bridgeContext` are read where the portal is written and provided again
 * around its content.
 */

interface PortalApi {
  mount: (key: string, node: ReactNode) => void;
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
  const [nodes, setNodes] = useState<ReadonlyMap<string, ReactNode>>(() => new Map());
  const api = useMemo<PortalApi>(
    () => ({
      mount: (key, node) => setNodes((current) => new Map(current).set(key, node)),
      unmount: (key) =>
        setNodes((current) => {
          if (!current.has(key)) return current;
          const next = new Map(current);
          next.delete(key);
          return next;
        }),
    }),
    [],
  );
  return (
    <PortalContext.Provider value={api}>
      {children}
      <View pointerEvents="box-none" style={StyleSheet.absoluteFill}>
        {[...nodes].map(([key, node]) => (
          <Fragment key={key}>{node}</Fragment>
        ))}
      </View>
    </PortalContext.Provider>
  );
}

/** Draws `children` in the host. */
export function Portal({ children }: { children: ReactNode }): ReactNode {
  const api = useContext(PortalContext);
  if (api === null) throw new Error("A Portal renders inside a PortalProvider");
  const key = useId();
  // The registry is fixed once the app's modules have loaded: the same contexts are read on every render.
  const values = bridged.map((context) => useContext(context));
  const node = bridged.reduceRight<ReactNode>((inner, context, index) => <context.Provider value={values[index]}>{inner}</context.Provider>, children);
  useLayoutEffect(() => {
    api.mount(key, node);
  });
  useLayoutEffect(() => () => api.unmount(key), [api, key]);
  return null;
}
