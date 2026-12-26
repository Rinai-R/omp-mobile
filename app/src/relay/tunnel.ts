/**
 * The daemon's HTTP API and WebSockets, through a relay connection: what
 * `fetch` and `WebSocket` are for a tailnet machine. The daemon side is
 * `daemon/src/relay.mjs`.
 */
import { t } from "../i18n/index.ts";
import type { MachineResponse, RelayTransport } from "../link";
import type { RelayLink } from "../types";
import type { TunnelData } from "./connection";
import { onRelayClose, relayConnection } from "./hosts";
import { waitForRelay } from "./wait.ts";

export interface TunnelResponse extends MachineResponse {
  /** A binary body as base64 (images from `/blobs`). */
  base64: string;
  contentType: string;
}

export interface TunnelInit {
  method?: string;
  headers?: Record<string, string>;
  body?: string;
  signal?: AbortSignal;
  /** A binary body's bytes so far as its parts arrive, and the whole when the daemon sent `content-length`. */
  onProgress?: (received: number, total: number | undefined) => void;
}

interface TunnelHead {
  status: number;
  headers: { "content-type"?: string; "content-length"?: string };
}

/** The open reply and the first body parts can arrive in either order. */
async function tunnelHttp(
  link: RelayLink, path: string, init: TunnelInit,
  onHead: (head: TunnelHead) => void, onPart: (data: TunnelData) => void,
) {
  const { signal } = init;
  const connection = await waitForRelay(() => relayConnection(link), signal);
  if (signal?.aborted) throw signal.reason ?? new Error("Aborted.");
  // React Native's Promise polyfill lacks Promise.withResolvers.
  let resolve!: () => void;
  let reject!: (error: unknown) => void;
  const finished = new Promise<void>((done, fail) => {
    resolve = done;
    reject = fail;
  });
  let active = true;
  const handle = connection.open((data) => {
    if (!active || signal?.aborted) return;
    onPart(data);
    if (data.done === true) {
      if (data.error === undefined) resolve();
      else reject(new Error(`The computer ended the answer (${data.error}).`));
    }
  }, () => reject(new Error(t("probe.timeout"))));
  const unsubscribe = onRelayClose(link, () => {
    active = false;
    reject(new Error("The relay connection closed."));
  }, connection);
  const abort = () => reject(signal?.reason ?? new Error("Aborted."));
  signal?.addEventListener("abort", abort, { once: true });
  try {
    // A host switch between resolving the shared connection and subscribing
    // can close it synchronously. Never start a request on that stale carrier.
    if (!active) await finished;
    const opening = connection.call<TunnelHead>("omp.http.open", {
      id: handle.id,
      flow: true,
      method: init.method ?? "GET",
      path,
      headers: init.headers ?? {},
      ...(init.body === undefined ? {} : { body: init.body }),
    }, signal).then((head) => {
      if (active && !signal?.aborted) onHead(head);
      return head;
    });
    const [head] = await Promise.all([opening, finished]);
    return { head, mode: connection.mode, timings: connection.timings };
  } catch (error) {
    if (active) void connection.call("omp.close", { id: handle.id }).catch(() => undefined);
    throw error;
  } finally {
    active = false;
    signal?.removeEventListener("abort", abort);
    unsubscribe();
    handle.release();
  }
}

/** One HTTP request to the daemon behind `link`, read whole. */
export async function relayFetch(link: RelayLink, path: string, init: TunnelInit = {}): Promise<TunnelResponse> {
  const text: string[] = [];
  const binary: string[] = [];
  let received = 0;
  let total: number | undefined;
  const { head, mode, timings } = await tunnelHttp(link, path, init, (reply) => {
    const length = Number(reply.headers["content-length"]);
    if (Number.isFinite(length) && length > 0) total = length;
  }, (data) => {
    if (data.text !== undefined) text.push(data.text);
    if (data.data !== undefined) {
      binary.push(data.data);
      // Parts are 3-byte aligned base64: four characters are three bytes (the last part's padding aside).
      received += Math.floor((data.data.length * 3) / 4);
      init.onProgress?.(received, total);
    }
  });
  const body = text.join("");
  return {
    status: head.status,
    transportMode: mode,
    timings,
    ok: head.status >= 200 && head.status < 300,
    text: async () => body,
    json: async () => JSON.parse(body) as unknown,
    base64: binary.join(""),
    contentType: head.headers["content-type"] ?? "",
  };
}

/**
 * A long-lived text response (the daemon's `/events` stream), part by part;
 * resolves when it ends, rejects when it fails. `stopped` ends it early.
 */
export async function relayStream(
  link: RelayLink,
  path: string,
  handlers: { onOpen(): void; onText(part: string): void },
  stopped: AbortSignal,
): Promise<void> {
  try {
    await tunnelHttp(link, path, { signal: stopped, headers: { accept: "text/event-stream" } }, (head) => {
      if (head.status !== 200) throw new Error(`HTTP ${head.status}`);
      handlers.onOpen();
    }, (data) => {
      if (data.text !== undefined) handlers.onText(data.text);
    });
  } catch (error) {
    if (!stopped.aborted) throw error;
  }
}

/**
 * A WebSocket to the daemon behind `link`, with the members `SessionSocket`
 * uses of the platform's (`readyState` takes the same values).
 */
export class RelaySocket {
  readyState: number = WebSocket.CONNECTING;
  lastPartAt = 0;
  onopen: (() => void) | null = null;
  onmessage: ((event: { data: unknown }) => void) | null = null;
  onclose: (() => void) | null = null;
  onerror: (() => void) | null = null;
  private readonly link: RelayLink;
  private readonly stop = new AbortController();
  private release: (() => void) | undefined;
  private unsubscribe: (() => void) | undefined;
  private send_: ((text: string) => Promise<unknown>) | undefined;
  private closeHandle: (() => void) | undefined;
  /** A message split into parts by the tunnel, so far. */
  private parts = "";
  /** Messages that arrived before the open answer did: delivered right after `onopen`. */
  private early: string[] = [];

  constructor(link: RelayLink, path: string) {
    this.link = link;
    void this.start(path);
  }

  private async start(path: string): Promise<void> {
    try {
      const connection = await waitForRelay(() => relayConnection(this.link), this.stop.signal);
      if (this.readyState !== WebSocket.CONNECTING) return;
      const handle = connection.open((data) => this.receive(data));
      this.release = handle.release;
      this.unsubscribe = onRelayClose(this.link, () => this.finish(), connection);
      if (this.stop.signal.aborted) return;
      this.send_ = (text) => connection.call("omp.ws.send", { id: handle.id, text }, this.stop.signal);
      this.closeHandle = () => void connection.call("omp.close", { id: handle.id }).catch(() => undefined);
      await connection.call("omp.ws.open", { id: handle.id, path, flow: true }, this.stop.signal);
      if (this.readyState !== WebSocket.CONNECTING) return;
      this.readyState = WebSocket.OPEN;
      this.onopen?.();
      for (const message of this.early.splice(0)) {
        if (this.readyState !== WebSocket.OPEN) break;
        this.onmessage?.({ data: message });
      }
    } catch {
      if (this.stop.signal.aborted) return;
      this.onerror?.();
      this.close();
    }
  }

  private receive(data: TunnelData): void {
    if (this.stop.signal.aborted) return;
    if (data.text !== undefined) {
      this.parts += data.text;
      if (data.more && data.text.length > 0) this.lastPartAt = Date.now();
      if (data.more !== true) {
        const message = this.parts;
        this.parts = "";
        if (this.readyState === WebSocket.OPEN) this.onmessage?.({ data: message });
        else if (this.readyState === WebSocket.CONNECTING) this.early.push(message);
      }
    }
    if (data.done === true) this.finish();
  }

  send(text: string): void {
    if (this.readyState !== WebSocket.OPEN || this.send_ === undefined) throw new Error("The socket is not open.");
    void this.send_(text).catch(() => this.close());
  }

  close(): void {
    if (this.readyState === WebSocket.CLOSING || this.readyState === WebSocket.CLOSED) return;
    this.readyState = WebSocket.CLOSING;
    this.closeHandle?.();
    this.finish();
  }

  private finish(): void {
    if (this.readyState === WebSocket.CLOSED) return;
    this.readyState = WebSocket.CLOSED;
    this.stop.abort();
    this.parts = "";
    this.early.length = 0;
    this.release?.();
    this.unsubscribe?.();
    this.onclose?.();
  }
}

/** The relay half of `link.ts`, installed at startup. */
export const relayTransport: RelayTransport = {
  fetch: relayFetch,
  socket: (link, path) => new RelaySocket(link, path),
  async image(link, path) {
    const response = await relayFetch(link, path);
    if (!response.ok || response.base64 === "") return undefined;
    return `data:${response.contentType.split(";")[0] || "image/png"};base64,${response.base64}`;
  },
  download: (link, path, onProgress) => relayFetch(link, path, { onProgress }),
};
