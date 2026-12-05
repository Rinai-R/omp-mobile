/**
 * The OMP extension of omp-mobile: `/mobile` in the interactive OMP.
 *
 * `/mobile` starts the daemon in the background if it is not running, then
 * shows its pairing QR code above the composer until a phone connects. The
 * daemon is its own process (detached, in its own session, logging to
 * `~/.omp-mobile/daemon.log`), so it keeps serving the phone after this
 * terminal and this OMP exit; `/mobile stop` ends it.
 *
 * It runs on the Bun that ships inside omp (`BUN_BE_BUN=1`), so no separate
 * Node.js is needed, and binds this computer's Tailscale IPv4 (`--host tailscale`).
 * A computer signed in to a relay also serves through it, and binds loopback
 * when it has no Tailscale.
 *
 * In every omp it is loaded into, it also watches for the daemon's takeover
 * request for the session that omp has open (a file beside the session file,
 * see `takeover.mjs`): it then says where the session went, stops the turn and
 * closes omp through OMP's own shutdown, so the phone can continue it.
 *
 * In an interactive omp it lists the tool approvals waiting there beside the
 * session file too, and hands a phone's answer to OMP (`approval-bridge.mjs`),
 * so a herdr session's approvals reach the phone as native approvals. OMP
 * before 19.4.3 has no way to take an extension's answer: there, nothing is
 * listed and the phone keeps answering the terminal dialog with keys.
 *
 * In every omp, the daemon's sessions and a herdr terminal's alike, it gives
 * the agent `send_to_phone`: a file the user asked for is checked
 * (`sendableFile`) and recorded in the tool's result, which the session file
 * keeps; the daemon serves the files those results name, and the app shows
 * each where its call is in the chat. Nothing else a session touches shows there.
 */
import { spawn } from "node:child_process";
import { accessSync, closeSync, constants, mkdirSync, openSync, readFileSync, rmSync } from "node:fs";
import { homedir } from "node:os";
import { delimiter, join } from "node:path";
import { fileURLToPath } from "node:url";
import { renderQr } from "./qr.mjs";
import { Tailscale } from "./admission.mjs";
import { requestPath, shellWord } from "./takeover.mjs";
import { answerForChoice, approvalsPath, isApprovalId, readAnswer, removeAnswer, writeJson } from "./approval-bridge.mjs";
import { alive, readState, tokenOf } from "./state.mjs";
import { DEFAULT_RELAY, grouped, hostCode, loginFailure, pairingOutcome, relayCall, waitForPhone } from "./relay-control.mjs";
import { SEND_TOOL, sendableFile } from "./session-files.mjs";

const HOME = join(homedir(), ".omp-mobile");
const LOG_FILE = join(HOME, "daemon.log");
const SERVER = fileURLToPath(new URL("./server.mjs", import.meta.url));
const WIDGET = "omp-mobile";
const START_TIMEOUT_MS = 20_000;
const POLL_MS = 1_500;
/** How long the code stays up without a phone connecting. */
const SHOW_MS = 5 * 60_000;
/** The daemon's default relay directory (`--relay-dir`), where a signed-in relay keeps its server. */
const RELAY_DIR = join(HOME, "relay");
/** How often the session's takeover request is looked for, and how stale one may be. */
const TAKEOVER_POLL_MS = 500;
const TAKEOVER_MAX_AGE_MS = 60_000;
/** How long a running turn gets to stop before omp closes anyway. */
const TAKEOVER_IDLE_WAIT_MS = 5_000;
const SUBCOMMANDS = [
  { value: "relay", label: "relay", description: "Pair a phone through the ds-harness-remote relay (no Tailscale)" },
  { value: "login", label: "login", description: "Join the phone's account: /mobile login <code the phone shows>; no code: email and password" },
  { value: "logout", label: "logout", description: "Sign this computer out of the relay account" },
  { value: "status", label: "status", description: "Is the daemon running, and where" },
  { value: "stop", label: "stop", description: "Stop the background daemon" },
  { value: "hide", label: "hide", description: "Hide the pairing code" },
];

/** What the agent reads about `send_to_phone`: when to call it, and when not. */
export const SEND_DESCRIPTION = [
  "Send a file from this computer to the user's phone (OMP Mobile): it appears in this chat on the phone as an image or a file card the user can open, save or share.",
  "Call it only when the user asks for a file, a screenshot or a result to be sent, shown or given to them (\"send me the report\", \"把截图发我\").",
  "Do not send every file you create or edit, and do not send one the user did not ask for: writing a file never needs this tool.",
  "One call per file; send a folder as an archive. Secrets (.env files, keys, credential stores) are refused.",
].join(" ");

/** `1.5 MB`, for the tool's answer. */
function sizeLabel(bytes) {
  const units = ["B", "KB", "MB", "GB"];
  let value = bytes;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit += 1;
  }
  return unit === 0 ? `${value} B` : `${value < 10 ? value.toFixed(1) : Math.round(value)} ${units[unit]}`;
}

/**
 * The relay this computer is signed in to, read from the server credentials
 * the daemon keeps in `dir`; undefined when it never signed in to one.
 * @param {string} [dir]
 * @returns {string | undefined}
 */
export function savedRelay(dir = RELAY_DIR) {
  try {
    const { serverUrl } = JSON.parse(readFileSync(join(dir, "server-credentials.json"), "utf8"));
    return typeof serverUrl === "string" && serverUrl !== "" ? serverUrl : undefined;
  } catch {
    return undefined;
  }
}

/** The daemon's `/status`, or undefined when it does not answer. */
async function status(state) {
  try {
    const response = await fetch(`${state.url}/status`, {
      headers: { authorization: `Bearer ${tokenOf(state.pair)}`, "x-omp-mobile-probe": "1" },
      signal: AbortSignal.timeout(3_000),
    });
    return response.ok ? await response.json() : undefined;
  } catch {
    return undefined;
  }
}

function logTail(lines = 6) {
  try {
    return readFileSync(LOG_FILE, "utf8").trimEnd().split("\n").slice(-lines).join("\n");
  } catch {
    return "";
  }
}

/**
 * The omp the daemon starts sessions with: `omp` on PATH when there is one, since
 * a package manager's link survives an upgrade that removes the versioned binary
 * this process runs from (Homebrew's Cellar path, for one); else this binary.
 */
function ompBinary() {
  for (const dir of (process.env.PATH ?? "").split(delimiter)) {
    if (dir === "") continue;
    const candidate = join(dir, "omp");
    try {
      accessSync(candidate, constants.X_OK);
      return candidate;
    } catch {
      // Not in this directory.
    }
  }
  return process.execPath;
}

/**
 * Start the daemon detached from this terminal and wait until it serves.
 * @param {string} cwd Default directory for sessions the phone starts.
 * @param {string} [relay] Relay server to serve phones through as well; then
 *   the daemon binds loopback when this computer has no Tailscale.
 */
async function startDaemon(cwd, relay) {
  mkdirSync(HOME, { recursive: true, mode: 0o700 });
  let host = "tailscale";
  if (relay !== undefined) {
    host = await new Tailscale({ binary: "tailscale" })
      .status()
      .then(() => "tailscale")
      .catch(() => "127.0.0.1");
  }
  const log = openSync(LOG_FILE, "a", 0o600);
  let child;
  try {
    const args = [SERVER, "--host", host, "--cwd", cwd, "--omp", ompBinary(), "--no-qr", ...(relay === undefined ? [] : ["--relay", relay])];
    child = spawn(process.execPath, args, {
      cwd,
      detached: true,
      stdio: ["ignore", log, log],
      env: { ...process.env, BUN_BE_BUN: "1" },
    });
  } finally {
    closeSync(log);
  }
  let exited = false;
  child.on("exit", () => {
    exited = true;
  });
  child.on("error", () => {
    exited = true;
  });
  child.unref();
  const deadline = Date.now() + START_TIMEOUT_MS;
  while (Date.now() < deadline && !exited) {
    const state = readState();
    if (state?.pid === child.pid && (await status(state)) !== undefined) return state;
    await new Promise((resolveWait) => setTimeout(resolveWait, 250));
  }
  const reason = exited ? "it exited" : "it did not answer in time";
  throw new Error(`The omp-mobile daemon did not start (${reason}).\n${logTail()}`);
}

/** Time the daemon gets to close its omp processes (each up to SIGINT + SIGTERM waits) before it is killed. */
const STOP_TIMEOUT_MS = 25_000;

async function stopDaemon(state) {
  process.kill(state.pid, "SIGTERM");
  const deadline = Date.now() + STOP_TIMEOUT_MS;
  while (Date.now() < deadline && alive(state.pid)) await new Promise((resolveWait) => setTimeout(resolveWait, 100));
  if (alive(state.pid)) process.kill(state.pid, "SIGKILL");
}

/** What the pairing widget shows: a title, the code, and where it points. */
export function pairingContent(state) {
  const host = new URL(state.url).host;
  return {
    title: "OMP Mobile · in the app: Machines → Scan to pair",
    code: renderQr(state.pair).split("\n"),
    notes: [
      `${host} · pid ${state.pid} · keeps running after you exit`,
      "/mobile hide closes this · /mobile stop stops the daemon",
    ],
  };
}

/** `text` cut to `width` columns (the widget's lines are plain, one column per character). */
function fit(text, width) {
  return text.length <= width ? text : `${text.slice(0, Math.max(0, width - 1))}…`;
}

/**
 * The pairing widget as a TUI component: a plain line widget is cut at ten
 * lines, which a QR code needs more than. A code cut at the terminal's edge
 * would not scan, so a terminal narrower than the code is asked to widen;
 * the text lines are shortened to fit instead.
 */
export function pairingWidget({ title, code, notes }) {
  const codeWidth = Math.max(...code.map((line) => line.length)) + 1;
  return () => ({
    render(width) {
      const text = (line) => fit(` ${line}`, width);
      if (width < codeWidth) return [text(`OMP Mobile: widen the terminal to ${codeWidth} columns to show the code.`)];
      return [text(title), "", ...code.map((line) => ` ${line}`), "", ...notes.map(text)];
    },
  });
}

/**
 * The daemon's takeover request for this process and session, if there is a
 * fresh one. A request for another process or an old one is left alone.
 * @returns {{device: string} | undefined}
 */
export function takeoverRequest(sessionFile, sessionId, pid = process.pid, now = Date.now()) {
  if (typeof sessionFile !== "string" || sessionFile === "") return undefined;
  let request;
  try {
    request = JSON.parse(readFileSync(requestPath(sessionFile), "utf8"));
  } catch {
    return undefined;
  }
  if (request?.pid !== pid || request.sessionId !== sessionId) return undefined;
  if (typeof request.at !== "number" || now - request.at > TAKEOVER_MAX_AGE_MS) return undefined;
  return { device: typeof request.device === "string" && request.device !== "" ? request.device : "OMP Mobile" };
}

export default function ompMobile(pi) {
  const z = pi.zod;
  pi.registerTool({
    name: SEND_TOOL,
    label: "Send to phone",
    description: SEND_DESCRIPTION,
    parameters: z.object({
      path: z.string().describe("The file to send: absolute, ~/…, or relative to the working directory"),
      caption: z.string().describe("A short line shown with the file on the phone").optional(),
    }),
    // A top-level tool, never a bash command: the daemon finds what was sent by this call's name.
    loadMode: "essential",
    // It reads one file and hands it to the user's own phone; the checks refuse secrets.
    approval: "read",
    async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
      const file = sendableFile(params.path, ctx.cwd);
      const caption = typeof params.caption === "string" && params.caption.trim() !== "" ? params.caption.trim() : undefined;
      return {
        content: [{ type: "text", text: `Sent ${file.name} (${sizeLabel(file.size)}) to OMP Mobile: it shows in this chat on the phone.` }],
        details: { sentFile: caption === undefined ? file : { ...file, caption } },
      };
    },
  });

  /** The takeover watch for the session this omp has open. */
  let watching;
  let leaving = false;
  /** The tool approvals waiting in this omp, by approval id, as the approvals file lists them. */
  const approvals = new Map();
  /** The session file those approvals are listed beside. */
  let listedBeside;

  const publishApprovals = (ctx) => {
    const file = ctx.sessionManager.getSessionFile();
    if (listedBeside !== undefined && listedBeside !== file) rmSync(approvalsPath(listedBeside), { force: true });
    listedBeside = undefined;
    if (typeof file !== "string" || file === "") return;
    if (approvals.size === 0) {
      rmSync(approvalsPath(file), { force: true });
      return;
    }
    writeJson(approvalsPath(file), {
      pid: process.pid,
      sessionId: ctx.sessionManager.getSessionId(),
      at: Date.now(),
      approvals: [...approvals.values()],
    });
    listedBeside = file;
  };

  /** The phone's choices that wait for this omp's approvals, handed to OMP; it takes the first answer, from either side. */
  const takeAnswers = (ctx) => {
    const file = ctx.sessionManager.getSessionFile();
    if (typeof file !== "string" || file === "") return;
    const sessionId = ctx.sessionManager.getSessionId();
    for (const approval of approvals.values()) {
      if (!approval.answerable) continue;
      const choice = readAnswer(file, approval.approvalId, process.pid, sessionId);
      if (choice === undefined) continue;
      removeAnswer(file, approval.approvalId);
      const answer = answerForChoice(approval.prompt, choice);
      if (answer !== undefined) ctx.resolveToolApproval(approval.approvalId, answer);
    }
  };

  // Only an interactive omp is a terminal the phone joins through herdr; a session the daemon runs asks the phone itself.
  // An id that names no answer file (OMP's are UUIDs) cannot be answered from the phone, so it is not listed.
  pi.on("tool_approval_requested", (event, ctx) => {
    if (ctx.mode !== "tui" || typeof ctx.resolveToolApproval !== "function" || !isApprovalId(event.approvalId)) return;
    approvals.set(event.approvalId, {
      approvalId: event.approvalId,
      toolCallId: event.toolCallId,
      toolName: event.toolName,
      ...(event.reason ? { reason: event.reason } : {}),
      prompt: event.prompt,
      answerable: event.answerable === true,
      safetyChecks: event.safetyChecks === true,
    });
    publishApprovals(ctx);
  });

  pi.on("tool_approval_resolved", (event, ctx) => {
    if (!approvals.delete(event.approvalId)) return;
    const file = ctx.sessionManager.getSessionFile();
    if (typeof file === "string" && file !== "") removeAnswer(file, event.approvalId);
    publishApprovals(ctx);
  });

  pi.on("session_start", (_event, ctx) => {
    if (watching !== undefined) ctx.clearTimer(watching);
    // Another session now: the approvals listed for the last one closed with it.
    approvals.clear();
    publishApprovals(ctx);
    watching = ctx.setInterval(async () => {
      if (leaving) return;
      const file = ctx.sessionManager.getSessionFile();
      if (approvals.size > 0) takeAnswers(ctx);
      const request = takeoverRequest(file, ctx.sessionManager.getSessionId());
      if (request === undefined) return;
      leaving = true;
      // Taking the request is the answer the daemon waits for before it would signal.
      rmSync(requestPath(file), { force: true });
      // OMP closes once the session is idle; the daemon signals it if that does not come soon,
      // and tells the terminal where the session went once omp is gone.
      ctx.ui.notify(`OMP Mobile: this session continues on ${request.device}. Closing omp here; resume it later with: omp --resume ${shellWord(file)}`, "warning");
      if (!ctx.isIdle()) {
        ctx.abort();
        const deadline = Date.now() + TAKEOVER_IDLE_WAIT_MS;
        while (!ctx.isIdle() && Date.now() < deadline) await new Promise((resolveWait) => setTimeout(resolveWait, 100));
      }
      ctx.shutdown();
    }, TAKEOVER_POLL_MS);
  });

  /** The pairing code on screen: its watcher and when it appeared. */
  let showing;

  const hide = (ctx) => {
    if (showing === undefined) return;
    ctx.clearTimer(showing.timer);
    showing = undefined;
    ctx.ui.setWidget(WIDGET, undefined);
  };

  const show = (ctx, state) => {
    hide(ctx);
    if (ctx.mode !== "tui") {
      ctx.ui.notify(`OMP Mobile: open this link on the phone: ${state.pair}`, "info");
      return;
    }
    const shownAt = Date.now();
    ctx.ui.setWidget(WIDGET, pairingWidget(pairingContent(state)), { placement: "aboveEditor" });
    const timer = ctx.setInterval(async () => {
      if (showing?.timer !== timer) return;
      if (Date.now() - shownAt > SHOW_MS) {
        hide(ctx);
        return;
      }
      const now = await status(state);
      if (showing?.timer !== timer) return;
      if (now === undefined) {
        hide(ctx);
        ctx.ui.notify("OMP Mobile: the daemon stopped answering.", "warning");
        return;
      }
      if (now.lastPhone !== null && now.lastPhone.at >= shownAt) {
        hide(ctx);
        ctx.ui.notify(`OMP Mobile: phone connected from ${now.lastPhone.address}.`, "info");
      }
    }, POLL_MS);
    showing = { timer };
  };

  /**
   * `/mobile relay`: make sure the daemon serves through the relay, show the
   * relay pairing code, and once a phone claims it ask for the code it shows.
   */
  /**
   * The running daemon, serving through a relay: started with it, or (started by
   * plain `/mobile`) told to turn it on. `server` undefined: the relay it already
   * serves, else the public one. Undefined after telling the user why not.
   */
  const withRelay = async (ctx, state, server) => {
    let running = state !== undefined && (await status(state)) !== undefined ? state : undefined;
    try {
      if (running === undefined) {
        ctx.ui.notify("OMP Mobile: starting the daemon with the relay…", "info");
        running = await startDaemon(ctx.cwd, server ?? DEFAULT_RELAY);
      } else if (server !== undefined || !running.relay) {
        // Already on that relay: a no-op. Another relay: the daemon says which one it serves.
        await relayCall(running, "POST", "/relay/enable", { server: server ?? DEFAULT_RELAY });
      }
      return running;
    } catch (error) {
      ctx.ui.notify(`OMP Mobile: ${error instanceof Error ? error.message : String(error)}`, "error");
      return undefined;
    }
  };

  const pairThroughRelay = async (ctx, state, server) => {
    const running = await withRelay(ctx, state, server);
    if (running === undefined) return;
    let view;
    try {
      view = await relayCall(running, "POST", "/relay/pair");
    } catch (error) {
      ctx.ui.notify(`OMP Mobile: the relay did not start a pairing: ${error instanceof Error ? error.message : String(error)}`, "error");
      return;
    }
    hide(ctx);
    if (ctx.mode === "tui") {
      ctx.ui.setWidget(
        WIDGET,
        pairingWidget({
          title: "OMP Mobile · relay · in the app: Machines → Scan to pair",
          code: renderQr(view.qrPayload).split("\n"),
          notes: [`computer key ${grouped(view.hostFingerprint).slice(0, 39)}…`, "then enter the phone's 8-digit code here · /mobile hide closes this"],
        }),
        { placement: "aboveEditor" },
      );
    } else {
      ctx.ui.notify(`OMP Mobile: open this link on the phone: ${view.qrPayload}`, "info");
    }
    const timer = ctx.setInterval(() => undefined, 60_000);
    showing = { timer };
    const claimed = await waitForPhone(running, view.sessionId, () => showing?.timer !== timer).catch(() => undefined);
    if (showing?.timer !== timer) {
      // Hidden (or replaced) before a phone came: the pairing is not wanted any more.
      void relayCall(running, "POST", "/relay/pair/cancel", { sessionId: view.sessionId }).catch(() => undefined);
      return;
    }
    hide(ctx);
    if (claimed?.state !== "claimed") {
      ctx.ui.notify(`OMP Mobile: ${claimed === undefined ? "the pairing ended." : pairingOutcome(claimed)}`, "warning");
      return;
    }
    const code = (await ctx.ui.input(`OMP Mobile: code shown on ${claimed.mobile?.name ?? "the phone"} (phone key ${grouped(claimed.mobile?.fingerprint ?? "").slice(0, 19)}…)`, "8 digits, one try"))?.replace(/\D/g, "");
    if (code === undefined || code === "") {
      await relayCall(running, "POST", "/relay/pair/cancel", { sessionId: view.sessionId }).catch(() => undefined);
      ctx.ui.notify("OMP Mobile: pairing cancelled.", "info");
      return;
    }
    try {
      const done = await relayCall(running, "POST", "/relay/pair/confirm", { sessionId: view.sessionId, code });
      ctx.ui.notify(`OMP Mobile: ${pairingOutcome(done)}`, done.state === "completed" ? "info" : "warning");
    } catch (error) {
      ctx.ui.notify(`OMP Mobile: ${error instanceof Error ? error.message : String(error)}`, "error");
    }
  };

  pi.registerCommand("mobile", {
    description: "Pair your phone with this computer (OMP Mobile)",
    getArgumentCompletions: (prefix) => SUBCOMMANDS.filter((item) => item.value.startsWith(prefix.trim())),
    handler: async (args, ctx) => {
      // `/mobile start` is what people type after "not running": the same as `/mobile`.
      const sub = args.trim() === "start" ? "" : args.trim();
      const state = readState();
      if (sub === "hide") {
        hide(ctx);
        return;
      }
      if (sub === "stop") {
        hide(ctx);
        if (state === undefined) {
          ctx.ui.notify("OMP Mobile: the daemon is not running.", "info");
          return;
        }
        await stopDaemon(state);
        ctx.ui.notify(`OMP Mobile: stopped the daemon (pid ${state.pid}).`, "info");
        return;
      }
      if (sub === "status") {
        const now = state === undefined ? undefined : await status(state);
        if (state === undefined || now === undefined) {
          ctx.ui.notify("OMP Mobile: the daemon is not running. Run /mobile to start it.", "info");
          return;
        }
        const phone = now.lastPhone === null ? "no phone yet" : `last phone ${now.lastPhone.address}`;
        ctx.ui.notify(`OMP Mobile: ${now.url} · pid ${now.pid} · ${now.liveSessions} live sessions · ${phone}`, "info");
        return;
      }
      if (sub === "relay" || sub.startsWith("relay ")) {
        await pairThroughRelay(ctx, state, sub.slice("relay".length).trim() || undefined);
        return;
      }
      const joining = /^login\s+(\S+)(?:\s+(\S+))?$/.exec(sub);
      if (joining !== null && hostCode(joining[1]) !== undefined) {
        // The code a signed-in phone shows (Add computer → Add a new computer): this computer
        // joins that account on the phone's relay. Nothing to type but the code.
        const running = await withRelay(ctx, state, joining[2]);
        if (running === undefined) return;
        try {
          const done = await relayCall(running, "POST", "/relay/login", { code: hostCode(joining[1]) });
          ctx.ui.notify(`OMP Mobile: joined the phone's account on ${done.server} · ${done.online ? "online" : "connecting"}. The phone adds this computer by itself.`, "info");
        } catch (error) {
          ctx.ui.notify(`OMP Mobile: could not join: ${loginFailure(error)}`, "error");
        }
        return;
      }
      if (sub === "login") {
        if (state === undefined) {
          ctx.ui.notify("OMP Mobile: the daemon is not running. Run /mobile to start it.", "info");
          return;
        }
        const account = (await ctx.ui.input("OMP Mobile: relay account email"))?.trim();
        if (account === undefined || account === "") return;
        // `secret` keeps the password off screen; it goes straight to the daemon
        // and is never written down or put in argv.
        const password = await ctx.ui.input("OMP Mobile: relay account password", undefined, { secret: true });
        if (password === undefined || password === "") return;
        try {
          const done = await relayCall(state, "POST", "/relay/login", { account, password });
          ctx.ui.notify(`OMP Mobile: signed in as ${done.account || account} · ${done.online ? "online" : "connecting"}`, "info");
        } catch (error) {
          ctx.ui.notify(`OMP Mobile: sign-in failed: ${error instanceof Error ? error.message : String(error)}`, "error");
        }
        return;
      }
      if (sub === "logout") {
        if (state === undefined) {
          ctx.ui.notify("OMP Mobile: the daemon is not running.", "info");
          return;
        }
        try {
          // No `GET /relay` first: it fetches the phone list and fails whenever the
          // relay is unreachable, which is exactly when the tokens must still go.
          const done = await relayCall(state, "POST", "/relay/logout");
          ctx.ui.notify(`OMP Mobile: signed out of ${done.account || "the relay account"}. Join again with /mobile login <code from the phone>.`, "info");
        } catch (error) {
          ctx.ui.notify(`OMP Mobile: sign-out failed: ${error instanceof Error ? error.message : String(error)}`, "error");
        }
        return;
      }
      if (sub !== "") {
        ctx.ui.notify(`OMP Mobile: unknown "${sub}". Use /mobile, /mobile relay, /mobile login, /mobile logout, /mobile status, /mobile stop or /mobile hide.`, "warning");
        return;
      }
      let running = state !== undefined && (await status(state)) !== undefined ? state : undefined;
      if (running === undefined) {
        ctx.ui.notify("OMP Mobile: starting the daemon…", "info");
        try {
          running = await startDaemon(ctx.cwd, savedRelay());
        } catch (error) {
          ctx.ui.notify(error instanceof Error ? error.message : String(error), "error");
          return;
        }
      }
      if (running.relay && ["127.0.0.1", "[::1]", "localhost"].includes(new URL(running.url).hostname)) {
        // Bound to loopback (no Tailscale): a phone can only come in through the relay.
        ctx.ui.notify(
          `OMP Mobile: serving through ${running.relay} (no Tailscale) · pid ${running.pid}. Phones paired through it connect; /mobile relay pairs another.`,
          "info",
        );
        return;
      }
      show(ctx, running);
    },
  });
}
