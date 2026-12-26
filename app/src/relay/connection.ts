/**
 * One end-to-end encrypted connection from this phone to a computer's
 * omp-mobile daemon through a ds-harness-remote relay server.
 *
 * Transport, RPC framing and the Noise IK channel come from ds-harness-remote's
 * MIT packages; only the handshake glue here is ours (adapted from its Android
 * `secure-transport.ts`). Everything is encrypted on this phone and decrypted
 * only by the computer whose pinned key the handshake proves; the server
 * relays ciphertext. Over it runs the daemon's tunnel (`daemon/src/relay.mjs`),
 * which `tunnel.ts` turns back into HTTP requests and WebSockets.
 */
import { RemoteClientCore, RemoteClientError } from "@dsh-remote/client-core";
import { NoiseIkSession, createNoisePrologue } from "@dsh-remote/crypto";
import { SecureMessageCodec } from "@dsh-remote/protocol";
import { AdaptiveTransport, type RemoteTransport, type RtcPeerConnection, type RtcPeerConnectionFactory, type SecureHandshakeTransport } from "@dsh-remote/webrtc";
import type * as NativeRTC from "react-native-webrtc";
import { z } from "zod";
import type { DialTimings } from "../link";
import type { PhoneIdentity } from "./pairing";
import type { RemoteHost, RemoteServerApi } from "./server";
import { waitForRelay } from "./wait.ts";

const HANDSHAKE_MS = 10_000;
const CONNECT_MS = 15_000;
/** Tunnel calls answer once the daemon's response starts; silence past this is a dead channel. */
const RPC_TIMEOUT_MS = 35_000;
/** `/events` sends a heartbeat every 25s. File transfers renew this on each part. */
const BODY_IDLE_MS = 60_000;
const ACK_BYTES = 64 * 1024;
const ACK_DELAY_MS = 12;

// Load only for a negotiated direct attempt. A build without the native module
// can still use the relay. Never register media devices or replace JS globals.
const rtcFactory: RtcPeerConnectionFactory = {
  create({ iceServers, iceTransportPolicy }) {
    const { RTCPeerConnection } = require("react-native-webrtc") as typeof NativeRTC;
    // The native event setters take DOM events but support the narrower RTC adapter callbacks.
    return new RTCPeerConnection({ iceServers, iceTransportPolicy }) as unknown as RtcPeerConnection;
  },
};

/** Noise IK over the Host carrier: initiator with this phone's key, responder pinned to the Host's. */
class SecureTransport implements RemoteTransport {
  private readonly inner: SecureHandshakeTransport;
  private readonly phone: PhoneIdentity;
  private readonly host: RemoteHost;
  private readonly timings: DialTimings;
  private noise: NoiseIkSession | undefined;
  private unsubscribeInner: (() => void) | undefined;
  private readonly incoming = new SecureMessageCodec();
  private readonly outgoing = new SecureMessageCodec();
  private closed = false;
  /** The Noise and codec counters are not re-entrant: sends go one at a time. */
  private sendTail: Promise<void> = Promise.resolve();

  constructor(inner: SecureHandshakeTransport, phone: PhoneIdentity, host: RemoteHost, timings: DialTimings) {
    this.inner = inner;
    this.phone = phone;
    this.host = host;
    this.timings = timings;
  }

  async connect(): Promise<void> {
    this.closed = false;
    this.incoming.reset();
    this.outgoing.reset();
    const started = performance.now();
    await this.inner.connect();
    const connected = performance.now();
    this.timings.transportMs = Math.round(connected - started);
    const info = this.inner.connectionInfo();
    if (info.localDeviceId !== this.phone.deviceId || info.remoteDeviceId !== this.host.deviceId) {
      await this.inner.close();
      throw new Error("The server connected this phone to a different device.");
    }
    const noise = new NoiseIkSession({
      role: "initiator",
      localPrivateKey: this.phone.privateKey,
      localPublicKey: this.phone.publicKey,
      remotePublicKey: this.host.identityKey,
      prologue: createNoisePrologue(info.connectionId, this.host.deviceId, this.phone.deviceId),
    });
    this.noise = noise;
    try {
      await handshake(this.inner, noise);
      this.timings.handshakeMs = Math.round(performance.now() - connected);
      this.inner.markSecureReady?.();
    } catch (error) {
      noise.destroy();
      this.noise = undefined;
      await this.inner.close();
      throw error;
    }
  }

  send(data: Uint8Array): Promise<void> {
    const run = this.sendTail.then(async () => {
      try {
        for (const frame of this.outgoing.encode(data)) await this.inner.send(this.ready().encrypt(frame));
      } catch (error) {
        await this.close().catch(() => undefined);
        throw error;
      }
    });
    this.sendTail = run.catch(() => undefined);
    return run;
  }

  onMessage(handler: (data: Uint8Array) => void): () => void {
    this.unsubscribeInner?.();
    this.unsubscribeInner = this.inner.onMessage((data) => {
      const noise = this.noise;
      if (noise === undefined || !noise.complete || this.closed) return;
      try {
        const message = this.incoming.decode(noise.decrypt(data));
        if (message !== undefined) handler(message);
      } catch {
        // A frame that does not decrypt or reassemble ends the channel; its content is never logged.
        void this.close();
      }
    });
    return () => {
      this.unsubscribeInner?.();
      this.unsubscribeInner = undefined;
    };
  }

  onClose(handler: () => void): () => void {
    return this.inner.onClose?.(handler) ?? (() => undefined);
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    this.unsubscribeInner?.();
    this.unsubscribeInner = undefined;
    this.incoming.reset();
    this.outgoing.reset();
    this.noise?.destroy();
    this.noise = undefined;
    await this.inner.close();
  }

  getStats() {
    return this.inner.getStats();
  }

  private ready(): NoiseIkSession {
    if (this.noise === undefined || !this.noise.complete || this.closed) throw new Error("The encrypted channel is not connected.");
    return this.noise;
  }
}

function handshake(inner: SecureHandshakeTransport, noise: NoiseIkSession): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    let settled = false;
    const finish = (error?: Error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      unsubscribe();
      unsubscribeClose?.();
      if (error === undefined) resolve();
      else reject(error);
    };
    const timer = setTimeout(() => finish(new Error("The computer did not complete the encrypted handshake.")), HANDSHAKE_MS);
    const unsubscribeClose = inner.onClose?.(() => finish(new Error("The connection closed during the encrypted handshake.")));
    const unsubscribe = inner.onHandshake((step, data) => {
      try {
        if (step !== 2) throw new Error("The encrypted handshake arrived out of order.");
        noise.readHandshake(data);
        if (!noise.complete) throw new Error("The encrypted handshake did not complete.");
        finish();
      } catch (error) {
        finish(error instanceof Error ? error : new Error("The encrypted handshake failed."));
      }
    });
    inner.sendHandshake(1, noise.writeHandshake()).catch((error: unknown) => finish(error instanceof Error ? error : new Error("The encrypted handshake failed.")));
  });
}

/** One `omp.data` event: a part of a handle's body (base64) or WebSocket message, or its end. */
const dataSchema = z.object({
  id: z.string(),
  data: z.string().optional(),
  text: z.string().optional(),
  more: z.boolean().optional(),
  done: z.boolean().optional(),
  error: z.string().optional(),
  code: z.number().optional(),
  upto: z.number().int().positive().optional(),
});

export type TunnelData = z.infer<typeof dataSchema>;

/** A computer's daemon reached through the relay: tunnel calls and the data they stream back. */
export class RelayConnection {
  readonly host: RemoteHost;
  readonly timings: DialTimings;
  private readonly core: RemoteClientCore;
  private readonly listeners = new Map<string, (data: TunnelData) => void>();
  private counter = 0;
  private lastReceived = Date.now();
  private directLost = false;
  private receivedBytes = 0;
  private acknowledgedBytes = 0;
  private ackTimer: ReturnType<typeof setTimeout> | undefined;

  private constructor(host: RemoteHost, core: RemoteClientCore, timings: DialTimings) {
    this.host = host;
    this.core = core;
    this.timings = timings;
    core.onClose(() => clearTimeout(this.ackTimer));
    core.onEvent((event) => {
      // The daemon's own event, outside the protocol's list of names.
      const name: string = event.event;
      if (name !== "omp.data") return;
      const parsed = dataSchema.safeParse(event.data);
      if (!parsed.success) return;
      this.lastReceived = Date.now();
      const data = parsed.data;
      this.listeners.get(data.id)?.(data);
      // Even a released handle's last in-flight parts occupy the shared window.
      if (data.upto !== undefined && data.upto > this.receivedBytes) {
        this.receivedBytes = data.upto;
        if (this.receivedBytes - this.acknowledgedBytes >= ACK_BYTES) this.flushAck();
        else this.ackTimer ??= setTimeout(() => this.flushAck(), ACK_DELAY_MS);
      }
    });
  }

  private flushAck(): void {
    clearTimeout(this.ackTimer);
    this.ackTimer = undefined;
    this.acknowledgedBytes = this.receivedBytes;
    void this.call("omp.ack", { upto: this.acknowledgedBytes }).catch(() => undefined);
  }

  /** Authenticate the same pinned key over direct and relayed connections. */
  static async open(
    api: RemoteServerApi, phone: PhoneIdentity, host: RemoteHost,
    onClose: (directLost: boolean) => void, signal?: AbortSignal, forceRelay = false, lookupMs = 0,
  ): Promise<RelayConnection> {
    // String-built: React Native's URL has no setters.
    const url = `${api.serverUrl.replace(/^http/i, "ws")}/ws/v1/connect`;
    const accessToken = await waitForRelay(() => api.accessToken(), signal);
    if (signal?.aborted) throw signal.reason ?? new Error("Aborted.");
    const timings: DialTimings = { lookupMs, transportMs: 0, handshakeMs: 0 };
    const transport = new AdaptiveTransport(url, {
      role: "client",
      deviceId: phone.deviceId,
      accessToken,
      refreshAccessToken: async () => (await api.refresh()).accessToken,
      targetDeviceId: host.deviceId,
      preferredTransports: ["lan", "p2p", "relay"],
      forceRelay,
      onDisconnect: ({ reason }) => {
        if (reason === "webrtc-closed") connection.directLost = true;
      },
      rtcFactory,
      fetchIceServers: async (id, signal) => {
        const start = performance.now();
        try {
          return await api.iceServers(id, signal);
        } finally {
          timings.iceMs = Math.round(performance.now() - start);
        }
      },
      iceServersTimeoutMs: 1_000,
      negotiateTimeoutMs: 2_500,
      handshakeTimeoutMs: 8_000,
    });
    const core = new RemoteClientCore(new SecureTransport(transport, phone, host, timings), RPC_TIMEOUT_MS);
    const connection = new RelayConnection(host, core, timings);
    core.onClose(() => onClose(connection.directLost));
    // Closing the carrier interrupts control, ICE, relay attach and Noise, even
    // after the control socket has stopped listening for an abort.
    const cancel = () => { void transport.close(); };
    signal?.addEventListener("abort", cancel, { once: true });
    const timer = setTimeout(cancel, CONNECT_MS);
    try {
      await core.connect();
      if (signal?.aborted) throw signal.reason ?? new Error("Aborted.");
      return connection;
    } catch (error) {
      await core.close();
      throw error;
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener("abort", cancel);
    }
  }

  get mode() {
    return this.core.getStats().mode;
  }

  /** A fresh handle id with its data listener; `release` removes the listener. */
  open(listener: (data: TunnelData) => void, onIdle?: () => void): { id: string; release: () => void } {
    this.counter += 1;
    const id = `${Date.now().toString(36)}-${this.counter}`;
    let lastPart = Date.now();
    let timer: ReturnType<typeof setTimeout> | undefined;
    if (onIdle) {
      const check = () => {
        const remaining = BODY_IDLE_MS - (Date.now() - lastPart);
        if (remaining > 0) timer = setTimeout(check, remaining);
        else {
          onIdle();
          if (Date.now() - this.lastReceived >= BODY_IDLE_MS) this.dropStaleChannel();
        }
      };
      timer = setTimeout(check, BODY_IDLE_MS);
    }
    this.listeners.set(id, (data) => {
      lastPart = this.lastReceived;
      listener(data);
    });
    return { id, release: () => {
      clearTimeout(timer);
      this.listeners.delete(id);
    } };
  }

  async call<T>(method: string, params: object, signal?: AbortSignal): Promise<T> {
    try {
      const result = await this.core.rpc<T>(method, params, signal);
      this.lastReceived = Date.now();
      return result;
    } catch (error) {
      // A slow endpoint alone is no reason to drop a healthy shared connection.
      if (error instanceof RemoteClientError && error.code === "RPC_TIMEOUT" && Date.now() - this.lastReceived >= RPC_TIMEOUT_MS) {
        this.dropStaleChannel();
      }
      throw error;
    }
  }

  private dropStaleChannel(): void {
    if (this.mode === "LAN" || this.mode === "P2P") this.directLost = true;
    void this.close().catch(() => undefined);
  }

  close(): Promise<void> {
    return this.core.close();
  }
}
