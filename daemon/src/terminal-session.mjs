/**
 * A session whose omp runs in a terminal the owner keeps (a herdr terminal, a
 * Rex block), driven through that terminal host instead of being taken over:
 * the owner keeps their omp on the computer, the phone is one more way into it.
 * To the daemon it looks like an `RpcSession` (the same events and calls), so
 * `SessionEntry` and the phone protocol do not change.
 *
 * The host (`herdr.mjs`, `rex.mjs`) lists its terminals in one shape (address,
 * foreground process, the status omp reported, when it did), says when one
 * changes or goes, and types into one; everything else is here, once.
 *
 * - Messages: read from the session file as omp appends them (one event per
 *   message; no word-by-word stream without the omp-mobile extension).
 * - Running or not: the host's status for the terminal (omp reports it).
 * - Input: the host's `send` (herdr waits for the owner's draft; Rex has no
 *   draft to wait for); a stop is its `interrupt`. Photos go beside the
 *   terminal (`put`) and their paths are pasted into omp's composer first: omp
 *   attaches a pasted image path as that image, and holds the text and Enter
 *   that follow until it has. The owner is not typing in that terminal while
 *   the phone drives it (the paste does not wait for a draft). A model or
 *   thinking-level change is omp's own `/model` or `/effort`, typed while omp
 *   is idle; the session file then records it.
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
import { readSessionMessages } from "./omp-sessions.mjs";

/**
 * Whether a terminal runs omp right now: omp reports itself to the host
 * (`status.app`) and is the terminal's foreground program. Only such a
 * terminal is ever typed into; a shell never is.
 */
export function runsOmp(terminal) {
  return terminal?.status?.app === "omp" && terminal?.foreground?.name === "omp" && Number.isInteger(terminal.foreground.pid);
}

/** Among `terminals`, the one whose omp is process `pid`. */
export function ompTerminalOf(terminals, pid) {
  for (const terminal of terminals) {
    if (runsOmp(terminal) && terminal.foreground.pid === pid) return terminal;
  }
  return undefined;
}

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
/** How long a typed `/model` or `/effort` gets to show up in the session file. */
const COMMAND_WAIT_MS = 8_000;
/** A photo's file name beside the terminal ends in the extension omp knows the image by. */
const PHOTO_EXTENSIONS = { "image/png": "png", "image/jpeg": "jpg", "image/gif": "gif", "image/webp": "webp" };
/** How long omp gets to attach pasted photos (an 8 MB one takes about 5 s). */
const ATTACH_WAIT_MS = 30_000;
const ATTACH_POLL_MS = 150;
/** What omp shows when a pasted image path did not attach (`#pasteImagePath`'s statuses): the reason the phone is shown. */
const PASTE_FAILURE = /(Pasted path is not a supported image|Image not found at [^\n]*|Failed to read pasted image path|Image file too large: [^\n]*|Unsupported pasted image format[^\n]*)/g;
/** What omp shows when `/model` or `/effort` changed nothing (its `showError` texts): the reason the phone is shown. */
const COMMAND_FAILURE = /(Unknown model: [^\n]*|No API key for [^\n]*|Unknown thinking level: [^\n]*|[^\s│]+ has no adjustable thinking level\.)/g;
const BLOCKED = "omp is waiting for an answer in the terminal; answer it first.";

/** The keys a phone may press in a terminal dialog: moving, choosing, answering yes/no, leaving. */
const DIALOG_KEYS = new Set(["enter", "esc", "up", "down", "left", "right", "tab", "shift+tab", "space", "backspace", "y", "n", "1", "2", "3", "4", "5", "6", "7", "8", "9"]);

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

/** Apply one session-file line to `settings`; returns the kind of setting it changed, if any. */
function applySetting(settings, line) {
  if (!line.includes("_change")) return undefined;
  let entry;
  try {
    entry = JSON.parse(line);
  } catch {
    return undefined;
  }
  if (entry?.type === "model_change") {
    settings.model = modelFrom(entry.model) ?? settings.model;
    return "model";
  }
  if (entry?.type === "thinking_level_change" && typeof entry.thinkingLevel === "string") {
    settings.thinkingLevel = entry.thinkingLevel;
    return "thinking";
  }
  return undefined;
}

/** `provider/id` as omp names a model; an id alone when no provider is known. */
const modelSpec = (model) => (model === undefined ? undefined : model.provider === undefined ? model.id : `${model.provider}/${model.id}`);

export class TerminalSession extends EventEmitter {
  /**
   * @param {object} options
   * @param {import("./herdr.mjs").Herdr | import("./rex.mjs").Rex} options.host the terminals' host
   * @param {string} options.address the terminal (herdr's `t7`, a Rex block id)
   * @param {number} options.pid the omp process that holds the session
   * @param {string} options.sessionId
   * @param {string} options.sessionFile
   * @param {() => Promise<boolean | undefined>} [options.owns] whether that omp still has this session (undefined: cannot tell)
   * @param {() => Promise<object[]>} options.listModels the models omp here may switch to, as the phone lists them
   * @param {(error: unknown) => void} [options.log] where a failed look at the files is reported
   */
  constructor(options) {
    super();
    this.host = options.host;
    this.via = this.host.kind;
    // Photos need a host that can paste into its terminals.
    this.capabilities = Object.freeze({ stream: "message", models: true, images: this.host.canPaste, approvals: "keys" });
    this.address = options.address;
    this.pid = options.pid;
    this.sessionId = options.sessionId;
    this.sessionFile = options.sessionFile;
    this.owns = options.owns;
    this.log = options.log ?? ((error) => console.error(error));
    this.listModels = options.listModels;
    /** How long a typed `/model` or `/effort` gets to show up in the session file. */
    this.commandWaitMs = COMMAND_WAIT_MS;
    /** How long omp gets to attach pasted photos. */
    this.attachWaitMs = ATTACH_WAIT_MS;
    /** The models last listed, for the thinking levels of the current one. */
    this.models = undefined;
    /** Input into the terminal, one at a time: a photo's paste and its text must not interleave with another's. */
    this.typing = Promise.resolve();
    /** Setting changes read from the session file since the session opened, by kind. */
    this.changes = { model: 0, thinking: 0 };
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
      if (address === this.address) this.end(`the ${this.host.name} terminal is gone`);
    };
    this.onOffline = () => this.end(`${this.host.name} is not reachable any more`);
  }

  async start() {
    const terminal = this.host.terminal(this.address);
    if (!this.isOurs(terminal)) throw new Error(`that ${this.host.name} terminal is not running this omp`);
    this.terminal = terminal;
    this.settings = settingsOf(this.sessionFile);
    this.offset = statSync(this.sessionFile).size;
    this.host.on("terminal", this.onTerminal);
    this.host.on("gone", this.onGone);
    this.host.on("offline", this.onOffline);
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
      this.end(`omp is no longer running in that ${this.host.name} terminal`);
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
        dialog = dialogOf(await this.host.screen(this.address));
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
      const changed = applySetting(this.settings, line);
      if (changed !== undefined) this.changes[changed] += 1;
      let entry;
      try {
        entry = JSON.parse(line);
      } catch {
        continue;
      }
      if (entry?.type === "message" && entry.message !== null && typeof entry.message === "object") {
        const message = entry.message;
        this.emit("event", { type: "message_end", message });
        // A tool call: its card on the phone opens, as a live omp's tool_execution_start opens it (the phone
        // only attaches a result to a card it has, so without this the card waits for the chat to be reopened).
        if (message.role === "assistant" && Array.isArray(message.content)) {
          for (const part of message.content) {
            if (part?.type !== "toolCall" || typeof part.id !== "string") continue;
            const intent = typeof part.intent === "string" ? part.intent : part.arguments?.i;
            this.emit("event", {
              type: "tool_execution_start",
              toolCallId: part.id,
              toolName: part.name,
              args: part.arguments,
              ...(typeof intent === "string" ? { intent } : {}),
            });
          }
        }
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
    const terminal = this.host.terminal(this.address);
    if (this.closed || !this.isOurs(terminal)) throw new Error(`that ${this.host.name} terminal is not running omp any more`);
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
      ...this.where(),
    };
  }

  /** Where the phone is told the session runs (the terminal's name there). */
  where() {
    return this.host.where(this.terminal);
  }

  async getMessages() {
    const read = await readSessionMessages(this.sessionFile);
    return { messages: read?.messages ?? [], base: read?.base ?? 0 };
  }

  /** One input into the terminal at a time, in the order asked. */
  exclusive(work) {
    const run = this.typing.then(work, work);
    this.typing = run.catch(() => undefined);
    return run;
  }

  /**
   * Typed into the terminal like the owner would (herdr waits until their own draft is sent or cleared).
   * Photos go first, pasted as their paths: omp attaches them and holds the text and its Enter until it has.
   * @param {string} text
   * @param {{type: "image", data: string, mimeType: string}[]} [images]
   */
  async prompt(text, images = []) {
    if (images.length > 0 && !this.capabilities.images) {
      throw new Error("This computer's herdr-core cannot paste photos into its terminals. Update it there (hc update), then open the session again.");
    }
    for (const [index, image] of images.entries()) {
      if (this.host.maxPhotoBytes !== undefined && Buffer.byteLength(image.data, "base64") > this.host.maxPhotoBytes) {
        throw new Error(`photo ${index + 1}: ${this.host.name} takes photos up to ${this.host.maxPhotoBytes / (1 << 20)} MB`);
      }
      const problem = imageProblem(Buffer.from(image.data, "base64"), image.mimeType);
      if (problem !== undefined) throw new Error(`photo ${index + 1}: ${problem}`);
    }
    return this.exclusive(async () => {
      const terminal = this.ensureOmp();
      try {
        if (images.length > 0) {
          // Pasted into a dialog, a path would answer it: photos only go to omp's composer.
          if (terminal.status?.state === "blocked") throw Object.assign(new Error(BLOCKED), { kind: "blocked" });
          await this.pastePhotos(images);
          // Without text, Enter alone sends the photos waiting in the composer.
          if (text.trim() === "") return await this.host.keys(this.address, ["enter"]);
        }
        return await this.host.send(this.address, text);
      } catch (error) {
        if (error?.kind === "blocked") throw new Error(BLOCKED);
        throw error;
      }
    });
  }

  /**
   * Put the photos beside the terminal, paste their paths into omp's composer, and see them attach: one image
   * chip each (`<icon> #n`). A photo omp did not attach leaves its path as text, with a status saying why; then
   * the composer is cleared and nothing is sent. Nobody types in the terminal while the phone drives it (owner's
   * decision), so the composer holds only omp's own prediction or hint, which the paste replaces.
   */
  async pastePhotos(images) {
    const before = await this.host.screen(this.address);
    // The line as it was: a prediction may hold `#n` of its own, so chips count only once the line changed.
    const composerBefore = composerOf(before);
    const shown = [...before.matchAll(PASTE_FAILURE)].map((match) => match[1].trim());
    const stamp = Date.now();
    const ours = (composer) => composer.includes(`omp-mobile-${stamp}-`);
    const paths = [];
    for (const [index, image] of images.entries()) {
      paths.push(await this.host.put(this.address, `omp-mobile-${stamp}-${index + 1}.${PHOTO_EXTENSIONS[image.mimeType]}`, image.data));
    }
    // One paste per photo: a single path is an image to omp even when its folder has spaces.
    await this.host.paste(this.address, paths);
    let failure;
    const deadline = Date.now() + this.attachWaitMs;
    for (;;) {
      const screen = await this.host.screen(this.address);
      const composer = composerOf(screen);
      const reason = freshReason(shown, [...screen.matchAll(PASTE_FAILURE)].map((match) => match[1].trim()), "");
      if (reason !== undefined) failure = reason;
      else if (ours(composer)) failure = "omp took the photo's path as text";
      else if (composer !== composerBefore && chipsIn(composer) >= images.length) return;
      else if (Date.now() > deadline) failure = "omp did not attach it in time";
      if (failure !== undefined) break;
      await new Promise((resolveWait) => setTimeout(resolveWait, ATTACH_POLL_MS));
    }
    await this.host.keys(this.address, ["ctrl+u"]);
    // Cleared: no path of this paste and no chip it added (omp may show its prediction or hint again).
    let cleared = false;
    for (let look = 0; look < 7 && !cleared; look += 1) {
      if (look > 0) await new Promise((resolveWait) => setTimeout(resolveWait, ATTACH_POLL_MS));
      const composer = composerOf(await this.host.screen(this.address));
      cleared = !ours(composer) && chipsIn(composer) <= chipsIn(composerBefore);
    }
    throw new Error(`omp could not attach the photo: ${failure.replace(/\.$/, "")}.${cleared ? "" : " Its path is still in the terminal's input box; clear it there."}`);
  }

  async abort() {
    this.ensureOmp();
    return this.host.interrupt(this.address);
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
    const now = await this.host.read(this.address);
    if (!this.isOurs(now) || now.status?.state !== "blocked" || now.status_ms !== dialog.statusMs) {
      throw new Error("The dialog in the terminal changed; look at it again.");
    }
    if (hash(dialogOf(await this.host.screen(this.address))) !== dialog.hash) {
      // The phone holds an old copy (or one read before omp finished drawing): send the dialog as it is now.
      this.dialogs.delete(id);
      this.extensionRequests.delete(id);
      this.emit("approval-resolved", { id, reason: "cancelled" });
      void this.openDialog(now);
      throw new Error("The dialog in the terminal changed; look at it again.");
    }
    if (!this.dialogs.delete(id)) throw new Error("unknown or already answered dialog");
    this.extensionRequests.delete(id);
    await this.host.keys(this.address, keys);
    this.emit("approval-resolved", { id, reason: "answered" });
    // Still asking (moved a selection, or the next question): show it again.
    const again = setTimeout(() => {
      const terminal = this.host.terminal(this.address);
      if (!this.closed && terminal?.status?.state === "blocked") void this.openDialog(terminal);
    }, AFTER_KEYS_MS);
    again.unref?.();
  }

  async subagents() {
    throw new Error("a terminal session lists subagents from its files");
  }

  /** The models omp here may switch to: what a session's own omp lists. */
  async availableModels() {
    this.models = await this.listModels();
    return this.models;
  }

  /**
   * Switch the terminal's omp to another model with its `/model`, as the owner would type it.
   * @param {string} provider
   * @param {string} modelId
   */
  async setModel(provider, modelId) {
    const spec = `${provider}/${modelId}`;
    if (provider === "" || modelId === "" || /\s/.test(spec)) throw Object.assign(new Error("not a model"), { status: 400 });
    return this.command(`/model ${spec}`, "model", "switch the model", spec);
  }

  /** The levels of the current model, from the model list: off, then its efforts. */
  async availableThinkingLevels() {
    // A switch still going in decides which model's levels these are.
    await this.typing;
    const current = modelSpec(this.settings.model);
    const model = (this.models ?? (await this.availableModels())).find((item) => `${item.provider}/${item.id}` === current);
    return { levels: model === undefined ? [] : ["off", ...(model.efforts ?? [])] };
  }

  /** Set the thinking level with omp's `/effort`. */
  async setThinkingLevel(level) {
    if (!/^[a-z]+$/.test(level)) throw Object.assign(new Error("not a thinking level"), { status: 400 });
    // omp records only a change: the level it has needs nothing typed.
    if (level === this.settings.thinkingLevel) return this.getState();
    return this.command(`/effort ${level}`, "thinking", "change the thinking level", level);
  }

  /**
   * Type an omp command while omp is idle, then wait until the session file records the change it makes.
   * A command omp refuses changes nothing: the reason it showed for this command, if any, is the error.
   * @param {string} text
   * @param {"model" | "thinking"} kind
   * @param {string} what for the error, `switch the model`
   * @param {string} subject what the command names (the model or level), as omp's reason repeats it
   */
  command(text, kind, what, subject) {
    return this.exclusive(async () => {
      const terminal = this.ensureOmp();
      const state = terminal.status?.state;
      if (state === "working" || state === "blocked") throw new Error(`omp is busy in the terminal; ${what} once it is idle.`);
      this.readAppended();
      const before = this.changes[kind];
      // The reasons on screen now are older commands': only one shown after this command is its own.
      const shown = await this.reasonsOnScreen();
      await this.host.send(this.address, text);
      const deadline = Date.now() + this.commandWaitMs;
      while (Date.now() < deadline) {
        this.readAppended();
        if (this.changes[kind] > before) return this.getState();
        await new Promise((resolveWait) => setTimeout(resolveWait, 100));
      }
      const reason = freshReason(shown, (await this.reasonsOnScreen()) ?? [], subject);
      throw new Error(`omp did not ${what}${reason ? `: ${reason}` : "; look at the terminal."}`);
    });
  }

  /** omp's refusals on the screen, top to bottom; undefined when the screen cannot be read. */
  async reasonsOnScreen() {
    try {
      return [...(await this.host.screen(this.address)).matchAll(COMMAND_FAILURE)].map((match) => match[1].trim());
    } catch {
      return undefined;
    }
  }

  detach() {
    clearInterval(this.tail);
    clearInterval(this.ownerCheck);
    this.host.off("terminal", this.onTerminal);
    this.host.off("gone", this.onGone);
    this.host.off("offline", this.onOffline);
  }

  /** The session cannot go on through its terminal host: phones are told, and reopening finds out what holds it now. */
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

/** What is typed in omp's composer, as far as its screen shows: its last line (`╰─ …`, the screen's last such line). */
export function composerOf(screen) {
  const line = screen.split("\n").findLast((row) => row.startsWith("╰─"));
  return line === undefined ? "" : line.slice("╰─".length).trim();
}

/** The attachment chips (`<icon> #n`) on a composer line. */
const chipsIn = (composer) => (composer.match(/#\d+/g) ?? []).length;

const startsWith = (bytes, offset, ...values) => bytes.length >= offset + values.length && values.every((value, index) => bytes[offset + index] === value);
const ascii = (text) => [...Buffer.from(text, "latin1")];

/**
 * The photo types a prompt carries (`promptImages` takes only these), as omp recognises each by its header
 * (`readImageMetadata`: PNG signature, JPEG SOI, GIF87a/89a, RIFF…WEBP), and where a whole file ends (PNG's IEND,
 * JPEG's EOI, GIF's trailer, WebP's RIFF length).
 */
const FORMATS = {
  "image/png": {
    name: "PNG",
    header: (bytes) => startsWith(bytes, 0, 0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a),
    whole: (bytes) => bytes.length >= 20 && startsWith(bytes, bytes.length - 8, ...ascii("IEND")),
  },
  "image/jpeg": {
    name: "JPEG",
    header: (bytes) => startsWith(bytes, 0, 0xff, 0xd8, 0xff),
    // Some encoders pad after the end marker: it need not be the last two bytes.
    whole: (bytes) => bytes.lastIndexOf(Buffer.from([0xff, 0xd9])) > 2,
  },
  "image/gif": {
    name: "GIF",
    header: (bytes) => startsWith(bytes, 0, ...ascii("GIF87a")) || startsWith(bytes, 0, ...ascii("GIF89a")),
    whole: (bytes) => bytes[bytes.length - 1] === 0x3b,
  },
  "image/webp": {
    name: "WebP",
    header: (bytes) => startsWith(bytes, 0, ...ascii("RIFF")) && startsWith(bytes, 8, ...ascii("WEBP")),
    whole: (bytes) => bytes.readUInt32LE(4) + 8 <= bytes.length,
  },
};

/**
 * Why `bytes` are not a whole image of `mimeType`, or undefined when they are. omp takes a pasted path whose header
 * it does not recognise as text, and may fall back to the computer's clipboard image; a cut-short file fails its
 * decode and falls back the same way. So neither is pasted.
 * @param {Buffer} bytes
 * @param {"image/png" | "image/jpeg" | "image/gif" | "image/webp"} mimeType
 */
export function imageProblem(bytes, mimeType) {
  const format = FORMATS[mimeType];
  if (!format.header(bytes)) return `not a ${format.name} image`;
  return format.whole(bytes) ? undefined : `the ${format.name} image is cut short`;
}

/**
 * The refusal a command got: among those on screen after it, the ones beyond what was there before (an
 * identical older one counts once per copy), the last naming `subject`, else the last. Undefined when omp
 * showed nothing new. When the screen before could not be read, only one naming `subject` counts.
 * @param {string[] | undefined} before
 * @param {string[]} after
 * @param {string} subject
 */
export function freshReason(before, after, subject) {
  if (before === undefined) return after.findLast((reason) => reason.includes(subject));
  const left = new Map();
  for (const reason of before) left.set(reason, (left.get(reason) ?? 0) + 1);
  // Older copies are higher up: the first ones in `after` are the ones that were there.
  const fresh = after.filter((reason) => {
    const old = left.get(reason) ?? 0;
    if (old === 0) return true;
    left.set(reason, old - 1);
    return false;
  });
  return fresh.findLast((reason) => reason.includes(subject)) ?? fresh.at(-1);
}
