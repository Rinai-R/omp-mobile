/**
 * A session whose omp runs in a herdr terminal, driven through herdr instead of
 * being taken over: the owner keeps their omp on the computer, the phone is
 * one more way into it. To the daemon it looks like an `RpcSession` (the same
 * events and calls), so `SessionEntry` and the phone protocol do not change.
 *
 * - Messages: read from the session file as omp appends them (one event per
 *   message; no word-by-word stream without the omp-mobile extension).
 * - Running or not: herdr's status for the terminal (omp reports it).
 * - Input: `terminal.send`, which waits for the owner's draft; a stop is
 *   `terminal.interrupt`.
 * - A dialog (tool approval, a question): its screen text, answered with
 *   keys, and only while that same dialog is still up.
 * - A tool approval the omp-mobile plugin in that omp lists (OMP 19.4.3 and
 *   later, see `approval-bridge.mjs`): a native approval, OMP's own choices,
 *   whose answer the plugin hands to OMP. While one is open the terminal's
 *   dialog is that approval, so it is not offered as keys as well.
 * Closing it only lets go: the omp keeps running in its terminal.
 */
import { createHash, randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import { closeSync, openSync, readSync, statSync } from "node:fs";
import { answerPath, approvalChoices, readApprovals, removeAnswer, writeJson } from "./approval-bridge.mjs";
import { runsOmp } from "./herdr.mjs";
import { readSessionMessages } from "./omp-sessions.mjs";

/** How often the session file is looked at for new messages. */
const TAIL_MS = 250;
/** How often the daemon checks that the terminal's omp still has this session (a `/resume` there switches it). */
const OWNER_CHECK_MS = 5_000;
/** After keys went in, when to look at the screen again: a dialog that is still up may show something new. */
const AFTER_KEYS_MS = 400;
/** A dialog is taken once two reads this far apart agree: omp reports `blocked` before it has drawn the box. */
const SETTLE_MS = 150;
/** Reads before giving up on a dialog that keeps changing (it is shown as it is then). */
const SETTLE_READS = 12;
/** Where model and thinking-level changes are looked for when the session opens. */
const SETTINGS_TAIL_BYTES = 4 * 1024 * 1024;

/** The keys a phone may press in a terminal dialog: moving, choosing, answering yes/no, leaving. */
const DIALOG_KEYS = new Set(["enter", "esc", "up", "down", "left", "right", "tab", "shift+tab", "space", "backspace", "y", "n", "1", "2", "3", "4", "5", "6", "7", "8", "9"]);

/** What the phone may do in such a session, as `state.capabilities` and the session summary say. */
export const HERDR_CAPABILITIES = Object.freeze({ stream: "message", models: false, images: false, approvals: "keys" });

const hash = (text) => createHash("sha256").update(text).digest("hex");

/**
 * The dialog on omp's screen: the last box it draws (from a line starting
 * `╭` to the next starting `╰`). omp draws its dialogs as such a box above
 * the footer, whose spinner and clock change every frame; the box changes
 * only when the dialog does (another question, another choice highlighted).
 * The whole screen when there is no box.
 * @param {string} screen
 */
/**
 * Whether a box is omp's dialog rather than a tool's preview: it has choices,
 * one marked (`›`, `>`, or omp's arrow glyph), and a line of key hints.
 * @param {string} box
 */
export function isDialog(box) {
  const lines = box.split("\n");
  const marked = lines.some((line) => /^│\s*(?:›|>|\u{F054})\s+\S/u.test(line));
  const hints = lines.some((line) => /choose|select|approve|deny/i.test(line) && /[↑↓]|enter|esc/i.test(line));
  return marked || hints;
}

export function dialogOf(screen) {
  const lines = screen.split("\n");
  for (let top = lines.length - 1; top >= 0; top -= 1) {
    if (!lines[top].trimStart().startsWith("╭")) continue;
    const bottom = lines.findIndex((line, index) => index > top && line.trimStart().startsWith("╰"));
    // An open box at the bottom is the editor still being drawn: look further up.
    if (bottom === -1 || bottom - top < 2) continue;
    return lines
      .slice(top, bottom + 1)
      .map((line) => line.replace(/\s+$/, ""))
      .join("\n");
  }
  return screen.replace(/\s+$/, "");
}

/** `provider/model-id` as OMP's model object, as far as a session file says. */
function modelFrom(value) {
  if (typeof value !== "string" || value === "") return undefined;
  const slash = value.indexOf("/");
  const id = slash === -1 ? value : value.slice(slash + 1);
  return { provider: slash === -1 ? undefined : value.slice(0, slash), id, name: id };
}

/** The last model and thinking level the session file's tail names. */
function settingsOf(file) {
  const settings = { model: undefined, thinkingLevel: undefined };
  let handle;
  try {
    handle = openSync(file, "r");
    const size = statSync(file).size;
    const start = Math.max(0, size - SETTINGS_TAIL_BYTES);
    const buffer = Buffer.alloc(size - start);
    readSync(handle, buffer, 0, buffer.length, start);
    for (const line of buffer.toString("utf8").split("\n")) applySetting(settings, line);
  } catch {
    // A file that cannot be read has no settings to show.
  } finally {
    if (handle !== undefined) closeSync(handle);
  }
  return settings;
}

function applySetting(settings, line) {
  if (!line.includes("_change")) return;
  let entry;
  try {
    entry = JSON.parse(line);
  } catch {
    return;
  }
  if (entry?.type === "model_change") settings.model = modelFrom(entry.model) ?? settings.model;
  if (entry?.type === "thinking_level_change" && typeof entry.thinkingLevel === "string") settings.thinkingLevel = entry.thinkingLevel;
}

export class HerdrSession extends EventEmitter {
  /**
   * @param {object} options
   * @param {import("./herdr.mjs").Herdr} options.herdr
   * @param {string} options.address the herdr terminal (`t7`)
   * @param {number} options.pid the omp process that holds the session
   * @param {string} options.sessionId
   * @param {string} options.sessionFile
   * @param {() => Promise<boolean | undefined>} [options.owns] whether that omp still has this session (undefined: cannot tell)
   * @param {(error: unknown) => void} [options.log] where a failed look at the files is reported
   */
  constructor(options) {
    super();
    this.via = "herdr";
    this.capabilities = HERDR_CAPABILITIES;
    this.herdr = options.herdr;
    this.address = options.address;
    this.pid = options.pid;
    this.sessionId = options.sessionId;
    this.sessionFile = options.sessionFile;
    this.owns = options.owns;
    this.log = options.log ?? ((error) => console.error(error));
    /** Open terminal dialogs and listed approvals, as the phone sees them (`extensionRequests`, as an RpcSession has). */
    this.extensionRequests = new Map();
    /** Per terminal dialog: what must still hold for its keys to go in. */
    this.dialogs = new Map();
    /** The approvals the plugin lists that an extension may answer, by approval id. */
    this.bridged = new Map();
    this.closed = false;
    this.running = false;
    this.terminal = undefined;
    this.settings = { model: undefined, thinkingLevel: undefined };
    this.offset = 0;
    this.partial = "";
    this.onTerminal = (address, terminal) => {
      if (address === this.address) this.follow(terminal);
    };
    this.onGone = (address) => {
      if (address === this.address) this.end("the herdr terminal is gone");
    };
    this.onOffline = () => this.end("herdr is not reachable any more");
  }

  async start() {
    const terminal = this.herdr.terminal(this.address);
    if (!this.isOurs(terminal)) throw new Error("that herdr terminal is not running this omp");
    this.terminal = terminal;
    this.settings = settingsOf(this.sessionFile);
    this.offset = statSync(this.sessionFile).size;
    this.herdr.on("terminal", this.onTerminal);
    this.herdr.on("gone", this.onGone);
    this.herdr.on("offline", this.onOffline);
    this.readBridge();
    this.tail = setInterval(() => this.look(), TAIL_MS);
    this.tail.unref?.();
    if (this.owns !== undefined) {
      this.ownerCheck = setInterval(() => void this.checkOwner(), OWNER_CHECK_MS);
      this.ownerCheck.unref?.();
    }
    this.running = terminal.status?.state === "working" || terminal.status?.state === "blocked";
    if (terminal.status?.state === "blocked") void this.openDialog(terminal);
    return this;
  }

  isOurs(terminal) {
    return runsOmp(terminal) && terminal.foreground.pid === this.pid;
  }

  /** One look at the files omp writes. Runs on a timer: a failure is logged, never thrown, or it ends the daemon. */
  look() {
    try {
      this.readAppended();
      this.readBridge();
    } catch (error) {
      this.log(error);
    }
  }

  /** The terminal changed: omp left it, it started or finished a run, or a dialog came or went. */
  follow(terminal) {
    if (this.closed) return;
    if (!this.isOurs(terminal)) {
      this.end("omp is no longer running in that herdr terminal");
      return;
    }
    const previous = this.terminal;
    this.terminal = terminal;
    const state = terminal.status?.state;
    if ((state === "working" || state === "blocked") && !this.running) {
      this.running = true;
      this.emit("event", { type: "agent_start" });
    }
    if (state !== "working" && state !== "blocked" && this.running) {
      // The last message may still be on its way to the file: read it first.
      this.readAppended();
      this.running = false;
      this.emit("event", { type: "agent_end", messages: [] });
    }
    if (state === "blocked") {
      if (previous?.status?.state !== "blocked" || previous?.status_ms !== terminal.status_ms) void this.openDialog(terminal);
    } else {
      this.settleDialogs("cancelled");
    }
  }

  /** Show the dialog on the screen now as one request; it replaces any earlier one. */
  async openDialog(terminal) {
    const dialog = await this.settledDialog();
    // A listed approval is the dialog the terminal shows: the phone answers it natively, not with keys.
    if (dialog === undefined || this.closed || this.terminal?.status?.state !== "blocked" || this.bridged.size > 0) return;
    const open = [...this.dialogs.values()].find((item) => item.statusMs === terminal.status_ms && item.hash === hash(dialog));
    if (open !== undefined) return;
    this.settleDialogs("cancelled");
    const id = randomUUID();
    const kind = typeof terminal.status?.kind === "string" ? terminal.status.kind : undefined;
    const request = {
      type: "extension_ui_request",
      id,
      method: "keys",
      kind,
      title: typeof terminal.status?.msg === "string" && terminal.status.msg !== "" ? terminal.status.msg : "omp is waiting in the terminal",
      screen: dialog,
      keys: ["up", "down", "enter", "esc", "tab", "y", "n"],
    };
    this.dialogs.set(id, { statusMs: terminal.status_ms, hash: hash(dialog) });
    this.extensionRequests.set(id, request);
    this.emit("approval", request);
  }

  /**
   * The dialog box once omp has finished drawing it: a box with choices
   * (lines below its title) that two reads `SETTLE_MS` apart agree on. Read
   * too early, the last box on the screen is the tool's preview above where
   * the dialog is about to appear. Undefined when the screen cannot be read
   * or the terminal stopped asking meanwhile.
   */
  async settledDialog() {
    let previous;
    for (let read = 0; read < SETTLE_READS; read += 1) {
      let dialog;
      try {
        dialog = dialogOf(await this.herdr.screen(this.address));
      } catch {
        return undefined;
      }
      if (this.closed || this.terminal?.status?.state !== "blocked") return undefined;
      if (dialog === previous && isDialog(dialog)) return dialog;
      previous = dialog;
      await new Promise((resolveWait) => setTimeout(resolveWait, SETTLE_MS));
    }
    return previous;
  }

  /** The terminal dialogs offered as keys are closed (listed approvals follow the plugin's list). */
  settleDialogs(reason) {
    for (const id of [...this.dialogs.keys()]) {
      this.extensionRequests.delete(id);
      this.dialogs.delete(id);
      this.emit("approval-resolved", { id, reason });
    }
  }

  /**
   * Follow the approvals the plugin lists: a new answerable one reaches the phone as OMP's own choices, one that
   * left the list was answered (here, in the terminal, or by aborting the call). The plugin's list is what is open.
   */
  readBridge() {
    if (this.closed) return;
    const listed = readApprovals(this.sessionFile, this.pid, this.sessionId).filter((approval) => approval.answerable === true);
    const open = new Set(listed.map((approval) => approval.approvalId));
    let closed = false;
    for (const id of [...this.bridged.keys()]) {
      if (open.has(id)) continue;
      closed = true;
      this.bridged.delete(id);
      // An answer the plugin never took (omp answered first, or left) has nobody to read it.
      removeAnswer(this.sessionFile, id);
      // Phones were told already if it was answered here.
      if (this.extensionRequests.delete(id)) this.emit("approval-resolved", { id, reason: "answered" });
    }
    const fresh = listed.filter((approval) => !this.bridged.has(approval.approvalId));
    if (fresh.length > 0) this.settleDialogs("cancelled");
    for (const approval of fresh) {
      // As OMP's own select asks it (`Allow tool: …`), so the phone and its notifications treat it as a tool approval.
      const request = {
        type: "extension_ui_request",
        id: approval.approvalId,
        method: "select",
        title: approval.prompt.full,
        options: approvalChoices(approval.prompt),
      };
      this.bridged.set(approval.approvalId, request);
      this.extensionRequests.set(approval.approvalId, request);
      this.emit("approval", request);
    }
    // The terminal still asks something else (a question, an approval only the terminal may answer): offer its keys.
    if (closed && this.bridged.size === 0 && this.terminal?.status?.state === "blocked") void this.openDialog(this.terminal);
  }

  /** New lines omp wrote to the session file since the last look: its messages, and setting changes. */
  readAppended() {
    if (this.closed) return;
    let size;
    try {
      size = statSync(this.sessionFile).size;
    } catch {
      return;
    }
    if (size < this.offset) {
      // Rewritten shorter (compaction rewrites the file): follow it from its end.
      this.offset = size;
      this.partial = "";
      return;
    }
    if (size === this.offset) return;
    const buffer = Buffer.alloc(size - this.offset);
    let handle;
    try {
      handle = openSync(this.sessionFile, "r");
      readSync(handle, buffer, 0, buffer.length, this.offset);
    } catch {
      return;
    } finally {
      if (handle !== undefined) closeSync(handle);
    }
    this.offset = size;
    const lines = `${this.partial}${buffer.toString("utf8")}`.split("\n");
    this.partial = lines.pop() ?? "";
    for (const line of lines) {
      if (line.trim() === "") continue;
      applySetting(this.settings, line);
      let entry;
      try {
        entry = JSON.parse(line);
      } catch {
        continue;
      }
      if (entry?.type === "message" && entry.message !== null && typeof entry.message === "object") {
        const message = entry.message;
        this.emit("event", { type: "message_end", message });
        // A tool's result: its card on the phone ends, as a live omp's tool_execution_end ends it.
        if (message.role === "toolResult" && typeof message.toolCallId === "string") {
          this.emit("event", {
            type: "tool_execution_end",
            toolCallId: message.toolCallId,
            toolName: message.toolName,
            result: { content: message.content, details: message.details },
            isError: message.isError === true,
          });
        }
      }
    }
  }

  async checkOwner() {
    if (this.closed) return;
    let owns;
    try {
      owns = await this.owns();
    } catch {
      return;
    }
    if (owns === false) this.end("that terminal's omp moved to another session");
  }

  /** The terminal is still running our omp; otherwise nothing may be typed into it. */
  ensureOmp() {
    const terminal = this.herdr.terminal(this.address);
    if (this.closed || !this.isOurs(terminal)) throw new Error("that herdr terminal is not running omp any more");
    return terminal;
  }

  async getState() {
    return {
      sessionId: this.sessionId,
      sessionFile: this.sessionFile,
      isStreaming: this.running,
      model: this.settings.model,
      thinkingLevel: this.settings.thinkingLevel,
      via: this.via,
      capabilities: this.capabilities,
      herdrTerminal: this.address,
    };
  }

  async getMessages() {
    const read = await readSessionMessages(this.sessionFile);
    return { messages: read?.messages ?? [], base: read?.base ?? 0 };
  }

  /** Typed into the terminal like the owner would: herdr waits until their own draft is sent or cleared. */
  async prompt(text, images = []) {
    if (images.length > 0) throw new Error("Images need the omp-mobile extension in that terminal's omp (update omp-mobile there).");
    this.ensureOmp();
    try {
      return await this.herdr.send(this.address, text);
    } catch (error) {
      if (error?.kind === "blocked") throw new Error("omp is waiting for an answer in the terminal; answer it first.");
      throw error;
    }
  }

  async abort() {
    this.ensureOmp();
    return this.herdr.interrupt(this.address);
  }

  /**
   * Press keys in a terminal dialog. They go in only while that same dialog is
   * up (same status time, same screen), and once: keys do not wait for the
   * owner, so a dialog the owner already answered must not get them.
   * @param {string} id
   * @param {{keys?: string[], cancelled?: boolean}} answer
   */
  async respondExtension(id, answer) {
    const listed = this.bridged.get(id);
    if (listed !== undefined) {
      // The first answer settles it, as in an RpcSession: a second one (another phone, the home widget) is refused.
      if (!this.extensionRequests.has(id)) throw Object.assign(new Error("that question was already answered"), { status: 409 });
      // OMP denies an approval its dialog closes without an answer: a cancel is a deny.
      const choice = answer?.cancelled === true ? "Deny" : answer?.value;
      if (typeof choice !== "string" || !listed.options.includes(choice)) {
        throw Object.assign(new Error("Select one of the offered options"), { status: 400 });
      }
      this.ensureOmp();
      // The plugin hands it to OMP, which takes it only while nothing answered first; its list then drops the approval.
      writeJson(answerPath(this.sessionFile, id), { pid: this.pid, sessionId: this.sessionId, approvalId: id, choice, at: Date.now() });
      // Still listed until the plugin took it (it stays in `bridged`, so no keys are offered meanwhile), but no longer open.
      this.extensionRequests.delete(id);
      this.emit("approval-resolved", { id, reason: answer?.cancelled === true ? "cancelled" : "answered" });
      return;
    }
    const dialog = this.dialogs.get(id);
    if (dialog === undefined) throw new Error("unknown or already answered dialog");
    const keys = answer?.cancelled === true ? ["esc"] : Array.isArray(answer?.keys) ? answer.keys : [];
    if (keys.length === 0 || keys.length > 8 || !keys.every((key) => typeof key === "string" && DIALOG_KEYS.has(key))) {
      throw new Error("a dialog takes keys like enter, esc, up, down, y, n");
    }
    this.ensureOmp();
    const now = await this.herdr.call("terminal.get", { terminal: this.address });
    if (!this.isOurs(now) || now.status?.state !== "blocked" || now.status_ms !== dialog.statusMs) {
      throw new Error("The dialog in the terminal changed; look at it again.");
    }
    if (hash(dialogOf(await this.herdr.screen(this.address))) !== dialog.hash) {
      // The phone holds an old copy (or one read before omp finished drawing): send the dialog as it is now.
      this.dialogs.delete(id);
      this.extensionRequests.delete(id);
      this.emit("approval-resolved", { id, reason: "cancelled" });
      void this.openDialog(now);
      throw new Error("The dialog in the terminal changed; look at it again.");
    }
    if (!this.dialogs.delete(id)) throw new Error("unknown or already answered dialog");
    this.extensionRequests.delete(id);
    await this.herdr.keys(this.address, keys);
    this.emit("approval-resolved", { id, reason: "answered" });
    // Still asking (moved a selection, or the next question): show it again.
    const again = setTimeout(() => {
      const terminal = this.herdr.terminal(this.address);
      if (!this.closed && terminal?.status?.state === "blocked") void this.openDialog(terminal);
    }, AFTER_KEYS_MS);
    again.unref?.();
  }

  async subagents() {
    throw new Error("a herdr session lists subagents from its files");
  }

  async availableModels() {
    throw new Error("Switching models in a terminal session needs the omp-mobile extension there.");
  }

  async setModel() {
    throw new Error("Switching models in a terminal session needs the omp-mobile extension there.");
  }

  async availableThinkingLevels() {
    return { levels: [] };
  }

  async setThinkingLevel() {
    throw new Error("Changing the thinking level in a terminal session needs the omp-mobile extension there.");
  }

  detach() {
    clearInterval(this.tail);
    clearInterval(this.ownerCheck);
    this.herdr.off("terminal", this.onTerminal);
    this.herdr.off("gone", this.onGone);
    this.herdr.off("offline", this.onOffline);
  }

  /** The session cannot go on through herdr: phones are told, and reopening finds out what holds it now. */
  end(reason) {
    if (this.closed) return;
    this.closed = true;
    this.detach();
    this.settleAll("closed");
    this.emit("closed", { reason, stderr: "" });
  }

  /** Every open request closes with the session: terminal dialogs and listed approvals. */
  settleAll(reason) {
    this.settleDialogs(reason);
    for (const id of [...this.bridged.keys()]) {
      this.bridged.delete(id);
      if (this.extensionRequests.delete(id)) this.emit("approval-resolved", { id, reason });
    }
  }

  /** Let go of the terminal; its omp keeps running. */
  async close() {
    if (!this.closed) {
      this.closed = true;
      this.detach();
      this.settleAll("closed");
    }
    return "detached";
  }
}
