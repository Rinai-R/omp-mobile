/**
 * The daemon as a DSH Remote Host: it registers with a relay server (by
 * default the public https://dsh.r2049.cn of ds-harness-remote) through
 * account-less device pairing, and serves its own HTTP + WebSocket API to
 * paired phones over WebRTC or relay. Both paths use end-to-end encryption
 * (Noise IK, pinned keys). The relay only forwards ciphertext for tunnel data.
 *
 * Over the encrypted channel the phone speaks a small tunnel (`createTunnelRouter`):
 *   rpc `omp.http.open` {id, method, path, headers?, body? (text), flow?} -> {status, headers: {content-type, content-length?}}
 *   rpc `omp.ws.open`   {id, path, flow?}                      -> {}
 *   rpc `omp.ws.send`   {id, text}                            -> {}
 *   rpc `omp.close`     {id}                                  -> {}
 *   rpc `omp.ack`       {upto}                                 -> {}
 *   event `omp.data`    {id, text? (a text body or WebSocket message part), data? (base64 of a binary body),
 *                        more? (the WebSocket message continues), done?, error?, upto?}
 * With `flow: true`, echo `upto` cumulatively for this connection, even for
 * cancelled handles. Old hosts ignore `flow`, old clients never receive `upto`.
 * Requests go to the daemon's loopback tunnel listener with its token added,
 * so a paired phone gets exactly what a phone on the tailnet gets.
 */
import { request as httpRequest } from "node:http";
import { StringDecoder } from "node:string_decoder";
import { WebSocket } from "ws";
import {
  ConnectionController,
  HostPairing,
  HostServerApi,
  HostServerConnection,
  IdentityStore,
  SafeLogger,
  ServerCredentialStore,
  createEvent,
  createRpcError,
  createRpcResponse,
} from "../vendor/dsh-remote-host.mjs";
import { loadRtcFactoryProvider } from "./rtc.mjs";
import { TunnelScheduler } from "./tunnel-scheduler.mjs";

/** Marks a request that came through the relay tunnel (set by the tunnel, never by the phone). */
export const RELAY_HEADER = "x-omp-mobile-relay";
/** Yield to other handles between parts. A typical part fits in one 48 KiB secure fragment. */
const TEXT_CHUNK_CHARS = 16 * 1024;
const BINARY_PART_BYTES = 3 * 8192;
/** A binary answer is at most this large: the phone holds it whole until it ends. */
const MAX_BINARY_BODY = 32 * 1024 * 1024;
const MAX_HANDLES = 64;
const MAX_REQUEST_BODY = 16 * 1024 * 1024;
const ID = /^[A-Za-z0-9_-]{1,64}$/;
const METHODS = new Set(["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE"]);
/** Headers the phone may pass on; the token and the relay mark are the tunnel's own. */
const PASSED_HEADERS = new Set(["accept", "content-type", "x-omp-mobile-probe"]);

class TunnelError extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
  }
}

/** A daemon path the phone may ask for: absolute, no scheme or host, and never the local `/relay` control. */
function tunnelPath(value) {
  if (typeof value !== "string" || !value.startsWith("/") || value.startsWith("//") || value.length > 8192 || /[\s\\]/.test(value)) {
    throw new TunnelError("INVALID_MESSAGE", "Invalid path.");
  }
  const url = new URL(value, "http://tunnel");
  if (url.pathname === "/relay" || url.pathname.startsWith("/relay/")) throw new TunnelError("METHOD_NOT_ALLOWED", "Relay control is local only.");
  return url;
}

/** Keep complete code points in each part, including at a surrogate pair boundary. */
function* textParts(text, websocket) {
  let start = 0;
  do {
    let end = Math.min(start + TEXT_CHUNK_CHARS, text.length);
    if (end < text.length && /[\uD800-\uDBFF]/.test(text[end - 1])) end -= 1;
    const part = text.slice(start, end);
    yield websocket ? { text: part, more: end < text.length } : { text: part };
    start = end;
  } while (start < text.length);
}

/**
 * One phone connection's tunnel to the daemon at 127.0.0.1:`port`.
 * @param {{port: number, token: string, onStall?: () => void}} target
 * @param {(message: object) => Promise<void>} send Encrypted delivery to that phone.
 */
export function createTunnelRouter(target, send) {
  /** @type {Map<string, {close(): void, socket?: WebSocket}>} */
  const handles = new Map();
  const scheduler = new TunnelScheduler((data) => send(createEvent("omp.data", data)), () => {
    closePeerStreams();
    target.onStall?.();
  });
  function closePeerStreams() {
    scheduler.close();
    for (const handle of handles.values()) handle.close();
  }
  // Only one part per handle may wait on the shared link. Otherwise a snapshot
  // queues megabytes ahead of /hello and keeps sending after the chat closes.
  const register = ({ id, flow }, stop, socket) => {
    const handle = { id, flow: flow === true, socket, close };
    handles.set(id, handle);
    const active = () => handles.get(id) === handle;
    function close() {
      if (!active()) return;
      handles.delete(id);
      scheduler.cancel(handle);
      stop();
    }
    let tail = Promise.resolve();
    // ws may deliver several frames from a single read even after pause().
    const enqueue = (parts, resume) => {
      const pending = tail.then(async () => {
        for (const part of parts) {
          if (!active()) return;
          await scheduler.push(handle, part);
          if (part.done && active()) handles.delete(id);
        }
        if (tail === pending && active()) resume?.();
      });
      tail = pending;
    };
    return { enqueue, close };
  };
  const claim = (id) => {
    if (typeof id !== "string" || !ID.test(id)) throw new TunnelError("INVALID_MESSAGE", "Invalid handle id.");
    if (handles.has(id)) throw new TunnelError("REQUEST_CONFLICT", "Handle already open.");
    if (handles.size >= MAX_HANDLES) throw new TunnelError("RATE_LIMITED", "Too many open requests.");
  };

  const openHttp = (params) => {
    claim(params.id);
    const method = typeof params.method === "string" ? params.method.toUpperCase() : "GET";
    if (!METHODS.has(method)) throw new TunnelError("INVALID_MESSAGE", "Invalid method.");
    const url = tunnelPath(params.path);
    const headers = { authorization: `Bearer ${target.token}`, [RELAY_HEADER]: "1" };
    for (const [key, value] of Object.entries(params.headers ?? {})) {
      if (PASSED_HEADERS.has(key.toLowerCase()) && typeof value === "string") headers[key.toLowerCase()] = value;
    }
    const body = typeof params.body === "string" ? Buffer.from(params.body, "utf8") : undefined;
    if (body !== undefined && body.length > MAX_REQUEST_BODY) throw new TunnelError("FRAME_TOO_LARGE", "Request body too large.");
    if (body !== undefined) headers["content-length"] = String(body.length);
    return new Promise((resolveOpen, rejectOpen) => {
      let settled = false;
      const request = httpRequest({ host: "127.0.0.1", port: target.port, method, path: `${url.pathname}${url.search}`, headers, agent: false }, (response) => {
        settled = true;
        const type = String(response.headers["content-type"] ?? "");
        // The length too, when the daemon gave one: the phone shows a download's progress from it.
        const length = response.headers["content-length"];
        resolveOpen({ status: response.statusCode ?? 502, headers: { "content-type": type, ...(length === undefined ? {} : { "content-length": String(length) }) } });
        let ended = false;
        // Text (JSON, the `/events` stream) goes as text, whole characters only; anything
        // else (an image from `/blobs`, a session's file) as base64 in 3-byte-aligned parts as
        // the bytes arrive, so the phone joins them without decoding and shows a download's progress.
        const text = /^(text\/|application\/json)/.test(type) ? new StringDecoder("utf8") : undefined;
        /** Binary bytes not yet sent, fewer than one part, and how many. */
        let pending = [];
        let pendingBytes = 0;
        let total = 0;
        const forward = (parts) => {
          response.pause();
          enqueue(parts, () => response.resume());
        };
        response.on("data", (chunk) => {
          if (text === undefined) {
            total += chunk.length;
            if (total > MAX_BINARY_BODY) {
              request.destroy();
              return;
            }
            pending.push(chunk);
            pendingBytes += chunk.length;
            if (pendingBytes < BINARY_PART_BYTES) return;
            const all = Buffer.concat(pending, pendingBytes);
            const whole = all.length - (all.length % BINARY_PART_BYTES);
            const parts = [];
            for (let at = 0; at < whole; at += BINARY_PART_BYTES) parts.push({ data: all.subarray(at, at + BINARY_PART_BYTES).toString("base64") });
            pending = whole < all.length ? [all.subarray(whole)] : [];
            pendingBytes = all.length - whole;
            forward(parts);
            return;
          }
          const part = text.write(chunk);
          if (part === "") return;
          forward(textParts(part, false));
        });
        response.on("end", () => {
          ended = true;
          const parts = [];
          const rest = text?.end() ?? "";
          if (rest !== "") parts.push({ text: rest });
          if (pendingBytes > 0) parts.push({ data: Buffer.concat(pending, pendingBytes).toString("base64") });
          parts.push({ done: true });
          enqueue(parts);
        });
        response.on("close", () => {
          if (!ended) enqueue([{ done: true, error: "closed" }]);
        });
      });
      const { enqueue, close } = register(params, () => request.destroy());
      request.on("error", () => {
        if (settled) return; // The response's close event ends an interrupted body.
        close();
        rejectOpen(new TunnelError("HARNESS_UNAVAILABLE", "The daemon did not answer."));
      });
      request.end(body);
    });
  };

  const openWs = (params) => {
    claim(params.id);
    const url = tunnelPath(params.path);
    url.searchParams.set("token", target.token);
    return new Promise((resolveOpen, rejectOpen) => {
      const socket = new WebSocket(`ws://127.0.0.1:${target.port}${url.pathname}${url.search}`, {
        headers: { [RELAY_HEADER]: "1" },
        perMessageDeflate: false,
        maxPayload: 256 * 1024 * 1024,
      });
      let opened = false;
      const { enqueue, close } = register(params, () => socket.terminate(), socket);
      socket.on("open", () => {
        opened = true;
        resolveOpen({});
      });
      socket.on("message", (data, binary) => {
        if (binary) return;
        const text = data.toString("utf8");
        socket.pause();
        enqueue(textParts(text, true), () => socket.resume());
      });
      socket.on("close", (code) => {
        if (!opened) {
          close();
          rejectOpen(new TunnelError("HARNESS_UNAVAILABLE", `The daemon refused the socket (${code}).`));
        } else enqueue([{ done: true, code }]);
      });
      socket.on("error", () => undefined);
    });
  };

  const call = async (method, params) => {
    if (params === null || typeof params !== "object") throw new TunnelError("INVALID_MESSAGE", "Missing parameters.");
    switch (method) {
      case "omp.http.open":
        return openHttp(params);
      case "omp.ws.open":
        return openWs(params);
      case "omp.ws.send": {
        const socket = handles.get(params.id)?.socket;
        if (socket === undefined || typeof params.text !== "string") throw new TunnelError("CONNECTION_NOT_FOUND", "No such socket.");
        await new Promise((resolveSend, rejectSend) => socket.send(params.text, (error) => (error ? rejectSend(new TunnelError("CONNECTION_FAILED", "Socket closed.")) : resolveSend())));
        return {};
      }
      case "omp.ack":
        if (!scheduler.acknowledge(params.upto)) throw new TunnelError("INVALID_MESSAGE", "Invalid stream acknowledgement.");
        return {};
      case "omp.close":
        handles.get(params.id)?.close();
        return {};
      default:
        throw new TunnelError("METHOD_NOT_FOUND", `Unknown method ${String(method)}.`);
    }
  };

  return {
    async handle(message) {
      if (message.type !== "rpc.request") return createRpcError(message.id, "INVALID_MESSAGE", "Only RPC requests are accepted.");
      const { method, params } = message.payload ?? {};
      try {
        return createRpcResponse(message.id, await call(method, params));
      } catch (error) {
        const code = error instanceof TunnelError ? error.code : "HARNESS_UNAVAILABLE";
        return createRpcError(message.id, code, error instanceof Error ? error.message : String(error));
      }
    },
    closePeerStreams,
  };
}

/**
 * The account stored credentials sign in as: its name after a password login,
 * "" after joining with a phone's code (the relay does not say which account),
 * undefined for anonymous pairing, which has no login to end.
 */
function accountOf(stored) {
  if (stored?.authorizationMethod === "account") return stored.account ?? "";
  if (stored?.authorizationMethod === "host_registration_code") return "";
  return undefined;
}

/**
 * This daemon's Host identity, pairing and relay connection on one server.
 * State (identity key, device tokens, pinned phones, a pairing in progress)
 * lives in `dir`, owner-only.
 */
export class RelayHost {
  /**
   * @param {{serverUrl: string, dir: string, name: string, version: string, port: () => number, token: string, log: (line: string) => void}} options
   *   Account sign-in is not part of construction: `login` is an explicit call
   *   (`relay login` / `/mobile login`), so a background start never asks for a
   *   password, and stored tokens alone bring the relay back online.
   */
  constructor(options) {
    this.options = options;
    this.serverUrl = options.serverUrl.replace(/\/+$/, "");
    this.pairing = undefined;
    this.connection = undefined;
  }

  async start() {
    const { dir, name, log } = this.options;
    this.identities = new IdentityStore({ directory: dir });
    this.identity = await this.identities.loadOrCreate(name);
    this.api = new HostServerApi(this.serverUrl, new ServerCredentialStore(this.identities.directory), (url, init) => {
      // Keep time for host candidates before the phone gives up on direct ICE.
      if (!url.includes("/api/v1/turn/credentials?")) return fetch(url, init);
      return fetch(url, { ...init, signal: AbortSignal.any([init.signal, AbortSignal.timeout(1_000)]) });
    });
    this.api.bindIdentity(this.identity);
    const write = (level) => (line) => log(`relay ${level}: ${line}`);
    this.logger = new SafeLogger({ debug() {}, info: write("info"), warn: write("warn"), error: write("error") });
    this.connections = new ConnectionController(
      this.identities,
      ({ connectionId }, send) => createTunnelRouter({
        port: this.options.port(),
        token: this.options.token,
        onStall: () => { void this.connections.closeConnection(connectionId, "SLOW_CONSUMER").catch(() => undefined); },
      }, send),
      this.logger,
    );
    // Stored tokens are all a restart needs; without them the relay stays up
    // unpaired until an explicit `relay login` or anonymous pairing.
    if (await this.api.hasStoredAuthorization()) this.connect();
  }

  /** Exchange the account password once for device tokens, then go online; the password is not kept. */
  async login(account, password) {
    const { log } = this.options;
    log("relay info: logging in with account");
    await this.api.authorizeWithAccount(this.identity, account, password, async () => {
      const next = await this.identities.loadOrCreate(`${this.identity.name} (recovered)`);
      this.identity = next;
      return next;
    });
    this.connect();
  }

  /**
   * Join an account with the one-time code a signed-in phone made: the relay
   * registers this computer under that account and hands back device tokens.
   * No password is ever entered on this computer.
   */
  async loginWithCode(code) {
    this.options.log("relay info: joining an account with a one-time code");
    await this.api.authorizeHostWithCode(this.identity, code);
    this.connect();
  }

  /** Go (back) online with the device tokens a pairing left. */
  connect() {
    if (this.connection !== undefined) {
      this.connection.reconnect();
      return;
    }
    const rtcFactoryProvider = loadRtcFactoryProvider(this.logger);
    const config = {
      serverUrl: this.serverUrl,
      forceRelay: rtcFactoryProvider === undefined,
      rotatePinnedPeerKey: false,
      reconnect: { enabled: true, initialDelayMs: 2_000, maxDelayMs: 30_000, jitter: 0.2 },
    };
    this.connection = new HostServerConnection(
      config, this.identity, this.identities, this.api, this.connections, this.logger, undefined, rtcFactoryProvider,
    );
    this.connection.start();
  }

  /** The pairing workflow; its state survives restarts in `dir`. */
  hostPairing() {
    this.pairing ??= new HostPairing(
      this.serverUrl,
      this.identities.directory,
      this.identity,
      {
        deviceId: this.identity.deviceId,
        name: this.identity.name,
        role: "host",
        platform: process.platform,
        identityKey: this.identity.publicKey,
        clientVersion: `omp-mobile/${this.options.version}`,
      },
      async (credentials) => {
        await this.api.adoptPairing(credentials);
        this.connect();
      },
    );
    return this.pairing;
  }

  /** Start a pairing: the view carries `qrPayload`, the link the phone scans. */
  async pairStart() {
    // A finished pairing is left on disk, and asking the server about it again can fail
    // (MEMBERSHIP_REQUIRED once its phone was revoked): drop it; an open one `start` cancels itself.
    const previous = await this.hostPairing()
      .status()
      .catch(() => undefined);
    if (previous === undefined || !["created", "claimed", "approved"].includes(previous.state)) {
      await this.pairing.discard();
      this.pairing = undefined;
    }
    return this.hostPairing().start();
  }

  /** Where the pairing stands (a phone claimed it: `mobile` names it); undefined when none. */
  pairStatus() {
    return this.hostPairing().status();
  }

  /** Approve the phone with the 8-digit code it shows. One attempt: a wrong code ends the pairing. */
  pairConfirm(sessionId, code) {
    return this.hostPairing().confirm(sessionId, code);
  }

  pairCancel(sessionId) {
    return this.hostPairing().cancel(sessionId);
  }

  /** Paired phones, as the server lists them, and whether each is connected now. */
  async phones() {
    if (!(await this.api.hasStoredAuthorization())) return [];
    const connected = new Set(this.connections.peerDeviceIds());
    // `/devices` is for client devices; a host lists its phones through its memberships.
    const { accessToken } = await this.api.authenticate();
    const response = await fetch(`${this.serverUrl}/api/v1/device-memberships?limit=100`, { headers: { authorization: `Bearer ${accessToken}` } });
    if (!response.ok) throw new Error(`The relay refused the phone list (HTTP ${response.status}).`);
    const { items } = await response.json();
    return (Array.isArray(items) ? items : []).map(({ peer }) => ({
      deviceId: peer.deviceId,
      name: peer.name,
      platform: peer.platform,
      connected: connected.has(peer.deviceId),
    }));
  }

  /** Revoke one phone: the server ends its membership; its connection closes now. */
  async revoke(deviceId) {
    const { accessToken } = await this.api.authenticate();
    const response = await fetch(`${this.serverUrl}/api/v1/device-memberships/${encodeURIComponent(deviceId)}`, {
      method: "DELETE",
      headers: { authorization: `Bearer ${accessToken}` },
    });
    if (!response.ok && response.status !== 403) throw new Error(`The relay refused the revoke (HTTP ${response.status}).`);
    await this.connections.revoke(deviceId);
  }

  async status() {
    // Before `start` finished there is no identity yet: not paired, not online.
    // An unreadable or malformed credential file must not take `/status` down with
    // it: report "not paired" and leave the error to the login/logout paths.
    const stored = this.api === undefined || this.identity === undefined
      ? undefined
      : await this.api.store.load(this.api.baseUrl, this.identity.deviceId).catch(() => undefined);
    const connected = this.connections?.connectionCount() ?? 0;
    // connectionMode() describes the first authenticated channel only.
    const mode = this.connections?.connectionMode() ?? "Disconnected";
    const mixed = connected > 1 && this.connections.connectedPeers().some((peer) => (peer.mode ?? "Relay") !== mode);
    return {
      server: this.serverUrl,
      deviceId: this.identity?.deviceId ?? null,
      paired: stored !== undefined,
      online: this.connection?.isOnline() ?? false,
      connected,
      mode: mixed ? "Mixed" : mode,
      // Only an account login is something `relay logout` can end; anonymous pairing is not.
      account: accountOf(stored),
    };
  }

  /**
   * The account this computer is signed in as, read from disk alone. Logout has
   * to decide whether it has anything to end without asking the server: the
   * server is exactly what may be unreachable or refusing this device.
   * @returns {Promise<string | undefined>}
   */
  async storedAccount() {
    if (this.api === undefined || this.identity === undefined) return undefined;
    const stored = await this.api.store.load(this.api.baseUrl, this.identity.deviceId).catch(() => undefined);
    return accountOf(stored);
  }

  /**
   * Sign this computer out of an account login: end the connection, revoke the
   * device on the server, and drop the stored tokens before switching accounts.
   *
   * The revoke is best effort: `revokeCurrentDevice()` clears the local tokens in
   * its `finally`, so an unreachable server (or one that no longer knows this
   * device) still ends in a signed-out daemon.
   */
  async logout() {
    await this.connection?.stop().catch(() => undefined);
    this.connection = undefined;
    await this.api?.revokeCurrentDevice().catch(() => undefined);
    this.pairing?.close();
    this.pairing = undefined;
  }

  async close() {
    await this.connection?.stop().catch(() => undefined);
    await this.connections?.close().catch(() => undefined);
    this.pairing?.close();
    this.api?.close();
  }
}
