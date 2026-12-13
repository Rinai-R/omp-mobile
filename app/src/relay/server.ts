/**
 * This phone's standing with a ds-harness-remote relay server after pairing:
 * its device token pair (refreshed before use), the computers it may reach,
 * and their pinned identity keys. Endpoints from ds-harness-remote
 * `docs/protocol.md` §8 and `docs/device-pairing-v1.md` §6.
 */
import type { RtcIceServer } from "@dsh-remote/webrtc";
import { t } from "../i18n/index.ts";
import { z } from "zod";
import type { PairingTokens } from "./pairing";

const tokensSchema = z.object({
  accessToken: z.string().min(16),
  accessTokenExpiresAt: z.number().int().positive(),
  refreshToken: z.string().min(16),
  refreshTokenExpiresAt: z.number().int().positive(),
});

const hostSchema = z.object({
  deviceId: z.string().min(1),
  name: z.string(),
  platform: z.string(),
  role: z.literal("host"),
  membershipId: z.string().min(1),
  online: z.boolean().optional(),
  lastSeenAt: z.number().nullable().optional(),
  clientVersion: z.string().nullable().optional(),
  harnessVersion: z.string().nullable().optional(),
});

const peerSchema = hostSchema.extend({ identityKey: z.string().regex(/^[A-Za-z0-9_-]{43}$/) });
const iceSchema = z.object({ iceServers: z.array(z.object({ urls: z.union([z.string(), z.array(z.string())]) })) });

/** A Host as the server lists it for this phone. */
export type RemoteHostListing = z.infer<typeof hostSchema>;
/** A Host with the identity key its Noise session must prove. */
export type RemoteHost = z.infer<typeof peerSchema>;

/** Refresh a minute before expiry, so a request never races the deadline. */
const EARLY_MS = 60_000;
const REQUEST_MS = 10_000;

function checkAbort(signal?: AbortSignal): void {
  if (signal?.aborted) throw signal.reason ?? new Error("Aborted.");
}

/** Race the whole operation: some fetch implementations ignore abort after the headers arrive. */
async function bounded<T>(run: (signal: AbortSignal) => Promise<T>, parent?: AbortSignal): Promise<T> {
  checkAbort(parent);
  const controller = new AbortController();
  let interrupt!: (reason: unknown) => void;
  const interrupted = new Promise<never>((_, reject) => { interrupt = reject; });
  const stop = (reason: unknown) => {
    interrupt(reason);
    controller.abort();
  };
  const cancel = () => stop(parent?.reason ?? new Error("Aborted."));
  parent?.addEventListener("abort", cancel, { once: true });
  const timer = setTimeout(() => {
    const error = new Error(t("probe.timeout"));
    error.name = "TimeoutError";
    stop(error);
  }, REQUEST_MS);
  try {
    return await Promise.race([run(controller.signal), interrupted]);
  } finally {
    clearTimeout(timer);
    parent?.removeEventListener("abort", cancel);
  }
}

export class RemoteServerError extends Error {
  readonly status: number;

  constructor(status: number, message: string) {
    super(message);
    this.name = "RemoteServerError";
    this.status = status;
  }
}

export class RemoteServerApi {
  readonly serverUrl: string;
  readonly deviceId: string;
  private tokens: PairingTokens;
  private readonly onTokens: (tokens: PairingTokens) => void | Promise<void>;
  private refreshing: Promise<PairingTokens> | undefined;

  /**
   * @param onTokens Called with every new token pair, to be stored before it is used.
   */
  constructor(serverUrl: string, deviceId: string, tokens: PairingTokens, onTokens: (tokens: PairingTokens) => void | Promise<void>) {
    this.serverUrl = serverUrl;
    this.deviceId = deviceId;
    this.tokens = tokens;
    this.onTokens = onTokens;
  }

  /** A valid access token, refreshing it first when it is about to expire. */
  async accessToken(): Promise<string> {
    if (this.refreshing !== undefined) return (await this.refreshing).accessToken;
    if (this.tokens.accessTokenExpiresAt - EARLY_MS > Date.now()) return this.tokens.accessToken;
    return (await this.refresh()).accessToken;
  }

  /** Rotate the token pair; concurrent callers share one refresh. */
  refresh(): Promise<PairingTokens> {
    // The refresh has its own deadline. Cancelling one lookup cannot cancel another caller's rotation.
    this.refreshing ??= bounded(async (signal) => {
      const response = await fetch(`${this.serverUrl}/api/v1/auth/refresh`, {
        signal,
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ deviceId: this.deviceId, refreshToken: this.tokens.refreshToken }),
      });
      checkAbort(signal);
      // A missing device cannot refresh its credentials; sign-in can register it again.
      if (!response.ok) throw new RemoteServerError(response.status === 404 ? 401 : response.status, t("relay.renewRefused"));
      const next = tokensSchema.parse(await response.json());
      checkAbort(signal);
      await this.onTokens(next);
      checkAbort(signal);
      this.tokens = next;
      return next;
    }).finally(() => {
      this.refreshing = undefined;
    });
    return this.refreshing;
  }

  private request(path: string, method = "GET", parent?: AbortSignal): Promise<unknown> {
    return bounded(async (signal) => {
      const send = (token: string) => {
        checkAbort(signal);
        return fetch(`${this.serverUrl}${path}`, { method, signal, headers: { authorization: `Bearer ${token}` } });
      };
      const token = await this.accessToken();
      let response = await send(token);
      if (response.status === 401) {
        checkAbort(signal);
        // A parallel request may already have replaced the rejected token.
        const next = token === this.tokens.accessToken ? (await this.refresh()).accessToken : await this.accessToken();
        response = await send(next);
      }
      checkAbort(signal);
      if (!response.ok) throw new RemoteServerError(response.status, `${path}: HTTP ${response.status}`);
      return method === "DELETE" ? undefined : response.json();
    }, parent);
  }

  /** The Hosts this phone is authorized for, with online state. */
  async hosts(): Promise<RemoteHostListing[]> {
    const body = z.object({ items: z.array(z.unknown()) }).parse(await this.request("/api/v1/devices"));
    return body.items.flatMap((item) => {
      const host = hostSchema.safeParse(item);
      return host.success ? [host.data] : [];
    });
  }

  /** One Host with the identity key its Noise session must prove. */
  async host(deviceId: string, signal?: AbortSignal): Promise<RemoteHost> {
    return peerSchema.parse(await this.request(`/api/v1/devices/${encodeURIComponent(deviceId)}`, "GET", signal));
  }

  /** Only STUN is needed to discover a direct path. Never pass TURN credentials to the peer connection. */
  async iceServers(connectionId: string, signal?: AbortSignal): Promise<RtcIceServer[]> {
    const path = `/api/v1/turn/credentials?connection_id=${encodeURIComponent(connectionId)}`;
    const { iceServers } = iceSchema.parse(await this.request(path, "GET", signal));
    const direct: RtcIceServer[] = [];
    for (const { urls } of iceServers) {
      const stun = (Array.isArray(urls) ? urls : [urls]).map((url) => url.trim()).filter((url) => /^stun:[^\s@]+$/i.test(url));
      if (stun.length > 0) direct.push({ urls: Array.isArray(urls) ? stun : stun[0]! });
    }
    return direct;
  }

  /** End this phone's pairing with one computer (the server drops the membership; its connections close). */
  async revoke(hostDeviceId: string): Promise<void> {
    await this.request(`/api/v1/device-memberships/${encodeURIComponent(hostDeviceId)}`, "DELETE");
  }
}
