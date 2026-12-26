import type { AgentMessage, ChatItem, ImagePart, MessageItem, NoticeItem, PhoneFile, ToolItem } from "./types";
import { t } from "./i18n/index.ts";
import { splitPhoneFiles } from "./phoneFiles.ts";

let counter = 0;
const nextId = (prefix: string): string => `${prefix}-${Date.now().toString(36)}-${(counter += 1)}`;

/**
 * Notices OMP sends for the model, not the reader: mounted MCP/tool command
 * lists. Old versions sent `xd://: mounted ...` with `source: "xdev"`; newer
 * ones send `Tool commands: added ...` as RPC notices (source: toolCommands).
 */
export function noticeItem(level: unknown, message: unknown, source?: unknown, url?: unknown): NoticeItem | undefined {
  const text = String(message ?? "");
  if (level !== "warning" && level !== "error" && (source === "xdev" || text.startsWith("xd://: mounted ") || text.startsWith("Tool commands: "))) return undefined;
  return {
    kind: "notice",
    id: nextId("notice"),
    level: level === "warning" || level === "error" ? level : "info",
    text,
    ...(typeof url === "string" && /^https?:\/\//i.test(url) ? { url } : {}),
  };
}

function partText(part: unknown): string {
  if (typeof part === "string") return part;
  if (part === null || part === undefined || typeof part !== "object") return "";
  const value = part as { type?: unknown; text?: unknown; content?: unknown };
  // Thinking is not the message's text; `thinkingOf` reads it.
  if (value.type === "thinking" || value.type === "redactedThinking") return "";
  if (typeof value.text === "string") return value.text;
  if (typeof value.content === "string") return value.content;
  return "";
}

/** Text of an OMP message content field (string or content-part array). */
export function textOf(content: unknown): string {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) return content.map(partText).join("");
  return partText(content);
}

/**
 * The thinking of an assistant message. OMP keeps it as
 * `{type: "thinking", thinking}` parts; `text` is accepted too.
 */
export function thinkingOf(content: unknown): string | undefined {
  if (!Array.isArray(content)) return undefined;
  const text = content
    .map((part) => {
      if (part === null || typeof part !== "object" || (part as { type?: unknown }).type !== "thinking") return "";
      const value = part as { thinking?: unknown; text?: unknown };
      if (typeof value.thinking === "string") return value.thinking;
      return typeof value.text === "string" ? value.text : "";
    })
    .filter((value) => value !== "")
    .join("\n\n");
  return text.trim() === "" ? undefined : text;
}

/**
 * Image data the phone can show: a blob reference into the computer's store, or
 * base64. OMP writes placeholders such as `<76 bytes>` where it dropped the
 * bytes; those are not images.
 */
function imageData(data: string): boolean {
  if (/^blob:sha256:[0-9a-f]{64}$/.test(data)) return true;
  if (/^data:image\/[a-z0-9.+-]+;base64,/i.test(data)) return true;
  return data.length >= 16 && /^[A-Za-z0-9+/]+={0,2}$/.test(data.slice(0, 4096).replace(/\s+/g, ""));
}

/**
 * Image parts of a content array. OMP keeps them as `{type:"image", data, mimeType}`,
 * where `data` is base64 or a `blob:sha256:` reference into the computer's store.
 */
function imagesOf(content: unknown): ImagePart[] | undefined {
  if (!Array.isArray(content)) return undefined;
  const images: ImagePart[] = [];
  for (const part of content) {
    if (part === null || typeof part !== "object") continue;
    if (!("type" in part) || part.type !== "image") continue;
    if (!("data" in part) || typeof part.data !== "string" || !imageData(part.data)) continue;
    const mimeType = "mimeType" in part && typeof part.mimeType === "string" ? part.mimeType : undefined;
    images.push({ data: part.data, mimeType });
  }
  return images.length === 0 ? undefined : images;
}

/** A result's details.mediaPath, when it names a file in OMP's blob store, as an image part. */
function mediaImages(result: unknown): ImagePart[] | undefined {
  if (result === null || typeof result !== "object") return undefined;
  if (!("details" in result) || result.details === null || typeof result.details !== "object") return undefined;
  const details = result.details;
  if (!("mediaPath" in details) || typeof details.mediaPath !== "string") return undefined;
  const name = details.mediaPath.split("/").pop() ?? "";
  const hash = name.replace(/\.[a-z0-9]+$/i, "");
  return /^[0-9a-f]{64}$/.test(hash) ? [{ data: `blob:sha256:${hash}` }] : undefined;
}

/** Images a tool result carries: inline parts, else a stored media path. */
function resultImages(result: unknown): ImagePart[] | undefined {
  if (result === null || typeof result !== "object") return undefined;
  return imagesOf("content" in result ? result.content : undefined) ?? mediaImages(result);
}

export function roleOf(message: AgentMessage): MessageItem["role"] | undefined {
  if (message.role === "user" || message.role === "assistant" || message.role === "system") {
    return message.role;
  }
  return undefined;
}

/** How an assistant message ended, when that was an error or a stop. */
function stopOf(message: AgentMessage): Pick<MessageItem, "stop" | "error"> {
  if (message.role !== "assistant") return {};
  const reason = message.stopReason;
  if (reason !== "error" && reason !== "aborted") return {};
  const error = typeof message.errorMessage === "string" && message.errorMessage.trim() !== "" ? message.errorMessage : undefined;
  return reason === "error" ? { stop: reason, error } : { stop: reason };
}

/** A message's text as the chat shows it: a user message's note of the files the phone sent is cut off, as `files`. */
function shownText(role: MessageItem["role"], content: unknown): { text: string; files?: { files: PhoneFile[] } } {
  const whole = textOf(content);
  if (role !== "user") return { text: whole };
  const { text, files } = splitPhoneFiles(whole);
  return files === undefined ? { text } : { text, files: { files } };
}

function messageToItem(message: AgentMessage, index: number): ChatItem | undefined {
  const role = roleOf(message);
  if (role === undefined) return undefined;
  const { text, files } = shownText(role, message.content);
  const thinking = thinkingOf(message.content);
  const images = imagesOf(message.content);
  const empty = text.trim() === "" && files === undefined;
  const stop = stopOf(message);
  // A message that ended on an error or a stop is kept even when empty: it says how its turn ended.
  if (empty && images === undefined && stop.stop === undefined && (role !== "assistant" || thinking === undefined)) return undefined;
  return {
    kind: "message",
    id: message.id ?? `m-${index}`,
    role,
    text,
    thinking,
    images,
    ...files,
    createdAt: typeof message.timestamp === "number" ? message.timestamp : undefined,
    ...stop,
  };
}

/** The one-line intent OMP attaches to a tool call, from the part or its `i` argument. */
function intentOf(part: object): string | undefined {
  if ("intent" in part && typeof part.intent === "string" && part.intent.trim() !== "") return part.intent;
  if (!("arguments" in part) || part.arguments === null || typeof part.arguments !== "object") return undefined;
  const args = part.arguments;
  if (!("i" in args) || typeof args.i !== "string" || args.i.trim() === "") return undefined;
  return args.i;
}

/** The `toolCall` parts of an assistant message, as the cards live `tool_execution_start` events produce. */
function toolCallsOf(message: AgentMessage): ToolItem[] {
  if (message.role !== "assistant" || !Array.isArray(message.content)) return [];
  const tools: ToolItem[] = [];
  for (const part of message.content) {
    if (part === null || typeof part !== "object") continue;
    if (!("type" in part) || part.type !== "toolCall") continue;
    if (!("id" in part) || typeof part.id !== "string") continue;
    tools.push({
      kind: "tool",
      id: part.id,
      name: "name" in part && typeof part.name === "string" ? part.name : "tool",
      intent: intentOf(part),
      args: "arguments" in part ? part.arguments : undefined,
      status: "running",
    });
  }
  return tools;
}

/**
 * The transcript a session's stored messages render as: the same items the
 * live events produce, so reopening a chat shows each tool call under its own
 * name and arguments with its result attached, not a separate result card.
 */
export function snapshotItems(messages: AgentMessage[], offset = 0): ChatItem[] {
  // `offset`: where `messages` start in the transcript (a cached tail), so ids stay those of the whole.
  const items: ChatItem[] = [];
  const tools = new Map<string, ToolItem>();
  messages.forEach((message, index) => {
    if (message.role === "toolResult" || message.role === "tool") {
      const id = typeof message.toolCallId === "string" ? message.toolCallId : undefined;
      const tool = id === undefined ? undefined : tools.get(id);
      const images = resultImages(message);
      if (tool !== undefined) {
        // What a sent file's card reads (`sentFileOf`); a stored result's other details stay with OMP.
        const details = message.details;
        const sentFile = details !== null && typeof details === "object" && "sentFile" in details ? details.sentFile : undefined;
        tool.result = sentFile === undefined ? { content: message.content } : { content: message.content, details: { sentFile } };
        tool.isError = message.isError === true;
        tool.status = tool.isError ? "error" : "done";
        tool.images = images;
        if (typeof message.timestamp === "number") tool.endedAt = message.timestamp;
        return;
      }
      const text = textOf(message.content).trim();
      if (text === "" && images === undefined) return;
      items.push({
        kind: "tool",
        id: id ?? message.id ?? nextId("tool"),
        name: typeof message.toolName === "string" ? message.toolName : "result",
        args: null,
        result: text,
        isError: message.isError === true,
        status: message.isError === true ? "error" : "done",
        images,
      });
      return;
    }
    const item = messageToItem(message, offset + index);
    if (item !== undefined) items.push(item);
    for (const tool of toolCallsOf(message)) {
      tools.set(tool.id, tool);
      items.push(tool);
    }
  });
  return items;
}

function streamingText(event: Record<string, unknown>): { text?: string; thinking?: string } {
  const inner = event.assistantMessageEvent as
    | { type?: string; delta?: string }
    | undefined;
  if (inner === undefined) return {};
  if (inner.type === "text_delta" && typeof inner.delta === "string") return { text: inner.delta };
  if (inner.type === "thinking_delta" && typeof inner.delta === "string") return { thinking: inner.delta };
  return {};
}

function applyToolUpdate(items: ChatItem[], event: Record<string, unknown>, copy: boolean): ChatItem[] {
  const id = event.toolCallId;
  if (typeof id !== "string" || id === "") return items;
  for (let at = items.length - 1; at >= 0; at -= 1) {
    const item = items[at];
    if (item?.kind !== "tool" || item.id !== id) continue;
    const next = copy ? items.slice() : items;
    if (event.type === "tool_execution_update") {
      next[at] = { ...item, partial: event.partialResult };
    } else {
      const isError = event.isError === true;
      next[at] = {
        ...item,
        result: event.result,
        isError,
        status: isError ? "error" : "done",
        partial: undefined,
        images: resultImages(event.result),
        endedAt: Date.now(),
      };
    }
    return next;
  }
  return items;
}

/**
 * The message an update or end belongs to. OMP's RPC messages carry no id, so
 * the open message of the same role is the one being emitted; an id, when
 * present, wins.
 */
function openIndex(items: ChatItem[], message: AgentMessage | undefined): number {
  if (message?.id !== undefined) {
    if (items.at(-1)?.id === message.id) return items.length - 1;
    const byId = items.findIndex((entry) => entry.id === message.id);
    if (byId !== -1) return byId;
  }
  const role = message === undefined ? undefined : roleOf(message);
  for (let at = items.length - 1; at >= 0; at -= 1) {
    const entry = items[at];
    if (entry?.kind === "message" && entry.open === true && (role === undefined || entry.role === role)) return at;
  }
  return -1;
}

/**
 * What an open message shows after an update. OMP's events carry the message
 * as it was when the event was written out, which can be ahead of the deltas
 * (`message_start` of omp 18 already holds the first words, then their deltas
 * follow) or behind them. `streamed` is what the deltas add up to, `shown`
 * the latest whole text known (this event's content, else what was shown):
 * when one extends the other the longer wins, so nothing is counted twice;
 * when they disagree the event's own content wins, else the deltas.
 */
export function settleStream(streamed: string, shown: string, fromEvent: boolean): string {
  if (streamed.startsWith(shown)) return streamed;
  if (shown.startsWith(streamed)) return shown;
  return fromEvent ? shown : streamed;
}

/** An assistant message with neither text nor thinking: a turn that only called tools. */
function blank(item: MessageItem): boolean {
  return item.role === "assistant" && item.text.trim() === "" && (item.thinking ?? "").trim() === "";
}

/**
 * The user's message as the phone shows it the moment it is sent, before OMP
 * echoes it back (over a relay that echo can take seconds): `local` until
 * OMP's own copy replaces it.
 */
export function localUserMessage(text: string, images: ImagePart[] | undefined, files?: PhoneFile[], now = Date.now()): MessageItem {
  return {
    kind: "message",
    id: nextId("local"),
    role: "user",
    text,
    images: images?.length ? images : undefined,
    ...(files?.length ? { files } : {}),
    local: true,
    createdAt: now,
  };
}

/** Drop the oldest local copy of a user message OMP has now sent back (same text). */
export function dropEchoed(items: ChatItem[], text: string): ChatItem[] {
  const echoed = text.trim();
  const at = items.findIndex((entry) => entry.kind === "message" && entry.local === true && entry.text.trim() === echoed);
  return at === -1 ? items : items.filter((_, index) => index !== at);
}

/**
 * Put the reply OMP is writing now (a snapshot's `streaming`: the deltas so far,
 * added up by the daemon) in place of any open one the phone was building: it
 * may have missed deltas, the daemon has not. The updates that follow add to it.
 */
export function withStreaming(items: ChatItem[], message: AgentMessage): ChatItem[] {
  const rest = items.filter((item) => !(item.kind === "message" && item.role === "assistant" && item.open === true));
  const started = applyEvent(rest, { type: "message_start", message: { ...message, role: "assistant" } });
  // It is what the deltas so far add up to: the next ones continue it.
  return started.map((item, index) =>
    index === started.length - 1 && item.kind === "message" ? { ...item, streamed: { text: item.text, thinking: item.thinking ?? "" } } : item,
  );
}

/** Apply deltas in wire order, copying the array at most once per run of updates.
 * A cumulative event can be ahead of a delta, so concatenating deltas first is unsafe. */
export function applyEvents(items: ChatItem[], events: readonly Record<string, unknown>[]): ChatItem[] {
  let next = items;
  for (const event of events) {
    if (event.type === "message_update") next = applyUpdate(next, event, next === items);
    else if (event.type === "tool_execution_update") next = applyToolUpdate(next, event, next === items);
    else next = applyEvent(next, event);
  }
  return next;
}

function applyUpdate(items: ChatItem[], event: Record<string, unknown>, copy: boolean): ChatItem[] {
  const message = event.message as AgentMessage | undefined;
  const delta = streamingText(event);
  if (delta.text === undefined && delta.thinking === undefined) return items;
  const at = openIndex(items, message);
  const entry = items[at];
  if (entry?.kind !== "message") return items;
  const now = Date.now();
  const content = message?.content;
  const hasContent = typeof content === "string" || Array.isArray(content);
  const wholeThinking = hasContent ? thinkingOf(content) : undefined;
  const streamed = {
    text: (entry.streamed?.text ?? "") + (delta.text ?? ""),
    thinking: (entry.streamed?.thinking ?? "") + (delta.thinking ?? ""),
  };
  const text = !hasContent && entry.streamed?.text === entry.text
    ? streamed.text
    : settleStream(streamed.text, hasContent ? textOf(content) : entry.text, hasContent);
  const thinking = wholeThinking === undefined && entry.streamed?.thinking === entry.thinking
    ? streamed.thinking
    : settleStream(streamed.thinking, wholeThinking ?? entry.thinking ?? "", wholeThinking !== undefined);
  const thinkingStartedAt = entry.thinkingStartedAt ?? (delta.thinking !== undefined ? now : undefined);
  // Thinking ends where the answer starts.
  const thinkingMs = entry.thinkingMs ??
    (delta.text !== undefined && delta.text !== "" && thinkingStartedAt !== undefined ? now - thinkingStartedAt : undefined);
  const next = copy ? items.slice() : items;
  next[at] = {
    ...entry,
    text,
    thinking: thinking === "" ? entry.thinking : thinking,
    streamed,
    thinkingStartedAt,
    thinkingMs,
    streaming: true,
  };
  return next;
}

/**
 * Fold one OMP session event into the transcript.
 * Events are the same union `omp --mode rpc` emits; only the parts the native
 * UI renders are interpreted.
 */
export function applyEvent(items: ChatItem[], event: Record<string, unknown>): ChatItem[] {
  const type = event.type;
  if (type === "message_start") {
    const message = event.message as AgentMessage | undefined;
    if (message === undefined || roleOf(message) === undefined) return items;
    const role = roleOf(message) ?? "assistant";
    const { text, files } = shownText(role, message.content);
    const item: MessageItem = {
      kind: "message",
      id: message.id ?? nextId("msg"),
      role,
      text,
      thinking: thinkingOf(message.content),
      images: imagesOf(message.content),
      ...files,
      streaming: true,
      open: true,
      createdAt: typeof message.timestamp === "number" ? message.timestamp : Date.now(),
    };
    if (item.role === "user") {
      // OMP's copy takes the place (and row id) of the one the phone showed: no jump, no second entrance.
      const echoed = text.trim();
      const at = items.findIndex((entry) => entry.kind === "message" && entry.local === true && entry.text.trim() === echoed);
      if (at !== -1) return items.map((entry, index) => (index === at ? { ...item, id: entry.id } : entry));
    }
    return [...items.filter((entry) => entry.id !== item.id), item];
  }
  if (type === "message_update") return applyUpdate(items, event, true);
  if (type === "message_end") {
    const message = event.message as AgentMessage | undefined;
    if (message === undefined) return items;
    const role = roleOf(message);
    if (role === undefined) return items;
    const at = openIndex(items, message);
    const previous = at === -1 ? undefined : items[at];
    const before = previous?.kind === "message" ? previous : undefined;
    const thinking = thinkingOf(message.content) ?? before?.thinking;
    const started = before?.thinkingStartedAt;
    const { text, files } = shownText(role, message.content);
    const final: MessageItem = {
      kind: "message",
      id: previous?.id ?? message.id ?? nextId("msg"),
      role,
      text,
      // What streamed stays when the final message leaves a part out.
      thinking,
      thinkingStartedAt: started,
      thinkingMs: before?.thinkingMs ?? (started !== undefined && thinking !== undefined ? Date.now() - started : undefined),
      images: imagesOf(message.content),
      ...files,
      streaming: false,
      open: false,
      createdAt: before?.createdAt ?? (typeof message.timestamp === "number" ? message.timestamp : undefined),
      endedAt: Date.now(),
      ...stopOf(message),
    };
    const keep =
      final.stop !== undefined ||
      (!blank(final) && !(role !== "assistant" && final.text.trim() === "" && final.images === undefined && final.files === undefined));
    if (at === -1) {
      const kept = role === "user" ? dropEchoed(items, final.text) : items;
      return keep ? [...kept, final] : kept;
    }
    if (!keep) return items.filter((_, index) => index !== at);
    return items.map((entry, index) => (index === at ? final : entry));
  }
  if (type === "tool_execution_start") {
    const id = typeof event.toolCallId === "string" ? event.toolCallId : nextId("tool");
    const tool: ToolItem = {
      kind: "tool",
      id,
      name: typeof event.toolName === "string" ? event.toolName : "tool",
      intent: typeof event.intent === "string" && event.intent.trim() !== "" ? event.intent : undefined,
      args: event.args,
      status: "running",
      startedAt: Date.now(),
    };
    return [...items.filter((entry) => entry.id !== id), tool];
  }
  if (type === "tool_execution_update" || type === "tool_execution_end") return applyToolUpdate(items, event, true);
  if (type === "auto_compaction_start" || type === "auto_retry_start" || type === "auto_retry_end") {
    const level: NoticeItem["level"] =
      type === "auto_retry_end" && event.success !== true ? "error" : type === "auto_retry_start" ? "warning" : "info";
    const text =
      type === "auto_compaction_start"
        ? t("notice.compacting")
        : type === "auto_retry_end"
          ? event.success === true
            ? t("notice.retrySucceeded")
            : t("notice.retryStopped", { error: String(event.finalError ?? t("notice.unknownError")) })
          : t("notice.retrying", {
              attempt: String(event.attempt ?? "?"),
              max: String(event.maxAttempts ?? "?"),
              error: String(event.errorMessage ?? ""),
            });
    return [...items, { kind: "notice", id: nextId("notice"), level, text }];
  }
  if (type === "auto_compaction_end") {
    const failed = event.errorMessage !== undefined && event.errorMessage !== null;
    const text = failed
      ? t("notice.compactionFailed", { error: String(event.errorMessage) })
      : event.aborted === true
        ? t("notice.compactionStopped")
        : t("notice.compacted");
    return [...items, { kind: "notice", id: nextId("notice"), level: failed ? "warning" : "info", text }];
  }
  if (type === "notice") {
    const notice = noticeItem(event.level, event.message, event.source);
    return notice === undefined ? items : [...items, notice];
  }
  if (type === "turn_end" || type === "agent_end") {
    const now = Date.now();
    return items
      .filter((item) => !(item.kind === "message" && item.open === true && blank(item)))
      .map((item) =>
        item.kind === "message" && (item.streaming === true || item.open === true)
          ? {
              ...item,
              streaming: false,
              open: false,
              thinkingMs:
                item.thinkingMs ?? (item.thinkingStartedAt !== undefined && item.thinking !== undefined ? now - item.thinkingStartedAt : undefined),
            }
          : item,
      );
  }
  return items;
}

/** Text a tool result carries: OMP results are `{content: [{type: "text", text}], details}`. */
export function resultText(value: unknown): string | undefined {
  if (typeof value === "string") return value;
  if (value === null || typeof value !== "object") return undefined;
  const content = (value as { content?: unknown }).content;
  if (content === undefined) return undefined;
  const text = textOf(content);
  return text === "" ? undefined : text;
}

/** A short one-line result for a tool card. */
export function toolSummary(tool: ToolItem): string {
  const value = tool.result ?? tool.partial ?? tool.args;
  if (value === null || value === undefined) return tool.status === "running" ? t("tool.running") : "";
  const text = resultText(value);
  if (text !== undefined) return text.replace(/\s+/g, " ").slice(0, 300);
  try {
    return JSON.stringify(value).replace(/\s+/g, " ").slice(0, 300);
  } catch {
    return String(value);
  }
}
