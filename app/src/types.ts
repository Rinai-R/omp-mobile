/** Shared shapes between the daemon and the native app. */

export interface Machine {
  /** Loopback/Tailnet base URL, without a trailing slash. */
  id: string;
  url: string;
  token: string;
  name: string;
  os: string;
  version: string;
  /** Working directory the daemon starts sessions in. */
  cwd: string;
  /** When a probe last reached the daemon (epoch ms); absent until one has. */
  lastSeen?: number;
  /** The user's own name for this computer on this phone; the host name when absent. */
  label?: string;
  /**
   * A computer reached through a ds-harness-remote relay rather than over the
   * tailnet. `url` is then `<serverUrl>#<hostDeviceId>` and `token` empty: the
   * daemon adds its own token, and this phone's relay credentials live in `relay/hosts.ts`.
   */
  relay?: RelayLink;
}

/** A relay server and the computer's device on it. */
export interface RelayLink {
  serverUrl: string;
  hostDeviceId: string;
  /** Account sign-in on a self-hosted relay. Anonymous pairings omit this. */
  account?: string;
}

export interface SessionSummary {
  id: string;
  title: string;
  /** Most recent visible message, when the daemon has one without reopening the session. */
  preview?: string;
  cwd: string;
  status: "idle" | "streaming";
  model?: string;
  createdAt: number;
  updatedAt: number;
  sessionFile?: string;
  /** `daemon`: started from this app; `omp`: an OMP session from a terminal on the computer. */
  origin: "daemon" | "omp";
  /** Another omp process (a terminal) has it open; the daemon will not open it until that one exits or is taken over. */
  openElsewhere?: boolean;
  /** That process, from daemons that offer the `takeover` feature. */
  owner?: SessionOwner;
  /** `herdr` / `rex`: its omp runs in a herdr terminal or a Rex block and opens through it, without a takeover. */
  via?: SessionVia;
  capabilities?: SessionCapabilities;
  /** Where in herdr or Rex it runs: the herdr terminal (`t7`), or the Rex session's name. */
  terminal?: string;
  /** The herdr terminal, as daemons before Rex name it. */
  herdrTerminal?: string;
  /** OMP questions and tool approvals waiting for an answer (live sessions, newer daemons). */
  waiting?: number;
  /** The oldest of them (daemons with the `answer` feature): the home answers it without opening the session. */
  request?: Pick<ApprovalRequest, "id" | "method" | "title" | "message" | "options">;
}

/** The omp process on the computer that holds a session (issue #28). */
export interface SessionOwner {
  pid: number;
  /** It is in the middle of a turn. */
  busy: boolean;
  /** It runs in a terminal. */
  terminal: boolean;
}

/** A message of a session, as the daemon finds it in the session file: who said it and OMP's timestamp. */
export interface MessagePoint {
  role: "user" | "assistant";
  timestamp: number;
}

/** Why a session matched a search (`session-search`): its title, or a message, with a snippet around the words. */
export type SearchMatch = { kind: "title" } | { kind: "message"; role: "user" | "assistant"; timestamp?: number; snippet: string };

export interface SearchResult {
  session: SessionSummary;
  match: SearchMatch;
}

/**
 * What the phone may do in a session (daemons with the `herdr` or `rex`
 * feature). A session whose omp runs in a herdr terminal or a Rex block has
 * the owner's omp, reached through that terminal: whole messages instead of a
 * word-by-word stream, and terminal dialogs answered with keys.
 */
/** How the phone reaches a session's omp: the daemon's own process, or a terminal the owner keeps in herdr or Rex. */
export type SessionVia = "rpc" | "herdr" | "rex";

export interface SessionCapabilities {
  stream: "delta" | "message";
  models: boolean;
  images: boolean;
  approvals: "structured" | "keys";
}

export interface SessionState {
  /** `herdr` / `rex`: the omp in the owner's herdr terminal or Rex block; absent: the daemon's own omp. */
  via?: SessionVia;
  capabilities?: SessionCapabilities;
  /** Where it runs when `via` is `herdr` or `rex`: the herdr terminal (`t7`), or the Rex session's name. */
  terminal?: string;
  /** The herdr terminal, as daemons before Rex name it. */
  herdrTerminal?: string;
  model?: { provider?: string; id?: string; name?: string };
  thinkingLevel?: string;
  isStreaming?: boolean;
  isCompacting?: boolean;
  sessionId?: string;
  sessionName?: string;
  contextUsage?: { tokens?: number; contextWindow?: number; percent?: number };
  tokensPerSecond?: number | null;
  messageCount?: number;
  todoPhases?: unknown[];
  /** Queued user input while a turn runs, as OMP's queue chips. */
  queuedMessages?: { steering?: string[]; followUp?: string[] };
  goal?: unknown;
}

/** One entry of OMP's model catalog, as the daemon projects it. */
export interface ModelOption {
  provider: string;
  id: string;
  name: string;
  reasoning: boolean;
  input: string[];
  contextWindow?: number;
  cost?: { input?: number; output?: number };
  efforts?: string[];
}

/** An image OMP attached to a message or tool result: base64, or `blob:sha256:<hex>` in the computer's store. */
export interface ImagePart {
  mimeType?: string;
  data: string;
}

/** A file the phone sent with a message, saved on the computer (`phoneFiles.ts`). `path` is absent until OMP's copy says where. */
export interface PhoneFile {
  path?: string;
  name: string;
  size: number;
  mimeType: string;
}

export interface AgentMessage {
  id?: string;
  role?: string;
  content?: unknown;
  timestamp?: number;
  [key: string]: unknown;
}

export interface ToolItem {
  kind: "tool";
  id: string;
  name: string;
  /** OMP's one-line statement of what the call is for ("Reading hello.txt"). */
  intent?: string;
  args: unknown;
  partial?: unknown;
  result?: unknown;
  isError?: boolean;
  status: "running" | "done" | "error";
  /** Images a result carried, e.g. a screenshot or a picture the read tool opened. */
  images?: ImagePart[];
  /** When the call started and ended (epoch ms): as the phone saw it live; a stored call has only its result's time as the end. */
  startedAt?: number;
  endedAt?: number;
}

export interface MessageItem {
  kind: "message";
  id: string;
  role: "user" | "assistant" | "system";
  text: string;
  thinking?: string;
  /** When the phone saw the first thinking arrive (epoch ms); absent for messages loaded from a snapshot. */
  thinkingStartedAt?: number;
  /** How long the thinking ran, until the answer's first text (or the message's end). */
  thinkingMs?: number;
  /** Images the user attached, in content order. */
  images?: ImagePart[];
  /** Files (not photos) the user sent with it, as the daemon's note lists them; not part of `text`. */
  files?: PhoneFile[];
  streaming?: boolean;
  /** The message OMP is still emitting: updates and the final message land on it. */
  open?: boolean;
  /** When the message started (epoch ms): OMP's timestamp, else when the phone saw it start. */
  createdAt?: number;
  /** When the phone saw the message end; absent for stored messages. */
  endedAt?: number;
  /** How an assistant message ended, when it did not end normally: an error, or stopped by the user. */
  stop?: "error" | "aborted";
  /** The error an assistant message ended on. */
  error?: string;
  /** Shown by the phone the moment it was sent; OMP has not sent its own copy back yet. */
  local?: boolean;
  /** A local message OMP holds in its queue until its next step. */
  queued?: boolean;
  /** What the deltas of an open message added up to so far, apart from what its events' message content said. */
  streamed?: { text: string; thinking: string };
}

export interface NoticeItem {
  kind: "notice";
  id: string;
  level: "info" | "warning" | "error";
  text: string;
  url?: string;
}

export type ChatItem = MessageItem | ToolItem | NoticeItem;

export interface AskQuestion {
  id: string;
  question: string;
  header?: string;
  options: { label: string; description?: string; preview?: string }[];
  multi?: boolean;
  recommended?: number;
}

export interface ApprovalAnswer {
  value?: string;
  confirmed?: boolean;
  cancelled?: boolean;
  data?: Record<string, string | number | string[]>;
  answers?: { id: string; selectedOptions: string[]; customInput?: string }[];
  /** A herdr terminal dialog's answer: the key names to press. */
  keys?: string[];
}

export interface ApprovalRequest {
  id: string;
  method: string;
  title?: string;
  message?: string;
  options?: string[];
  optionDetails?: { description?: string }[];
  placeholder?: string;
  prefill?: string;
  html?: string;
  images?: Record<string, ImagePart>;
  questions?: AskQuestion[];
  initialIndex?: number;
  selectionMarker?: "radio" | "checkbox";
  checkedIndices?: number[];
  markableCount?: number;
  secret?: boolean;
  promptStyle?: boolean;
  timeout?: number;
  receivedAt?: number;
  expiresAt?: number;
  /** `keys` requests (a dialog in a herdr terminal): the terminal's screen, and the keys that may answer it. */
  screen?: string;
  keys?: string[];
  /** permission, question or auth, as omp told herdr. */
  kind?: string;
}

export interface Hello {
  name: string;
  os: string;
  version: string;
  protocol: number;
  sessionCount: number;
  cwd: string;
  /** What this daemon supports beyond protocol 1, e.g. `"prompt-images"`; absent on older daemons. */
  features?: string[];
}

/**
 * A session's transcript as the daemon sends it: a socket's `snapshot` frame
 * and `GET /sessions/:id/transcript` (`transcript-sync` feature). `from` is the
 * index of the first message carried (0 or absent: the whole transcript),
 * `total` how many the daemon holds; both are absent on older daemons.
 */
export interface Transcript {
  session: SessionSummary;
  state: SessionState;
  from?: number;
  total?: number;
  /**
   * A whole answer (`from` 0) from a session past the daemon's message cap:
   * the index in the session of its first message. Absent (0) otherwise.
   */
  base?: number;
  messages: AgentMessage[];
}

export interface Snapshot extends Transcript {
  approvals?: ApprovalRequest[];
  type: "snapshot";
  /** The reply OMP is writing now (daemons from 0.7.4): the updates that follow carry only what they add to it. */
  streaming?: AgentMessage;
}

/** A subagent a session delegated to, as `GET /sessions/:id/subagents` lists it (`subagents` feature). */
export interface Subagent {
  /** Its path from the session: "Scout", or "Scout/Helper" for one Scout started. */
  id: string;
  /** The name OMP gave it: the `task` call's `name`, `-2` on a repeat. */
  agentId: string;
  parent: string | null;
  /** The agent type ("task", "scout"). */
  agent?: string;
  /** OMP's description, while it runs. */
  description?: string;
  /** The start of its assignment. */
  task?: string;
  status: "running" | "completed" | "failed" | "aborted";
  messageCount: number;
  updatedAt: number;
  /** The `task` call that started it, while it runs. */
  parentToolCallId?: string;
}

/** One subagent and its messages: `from` is the index of the first one carried (0: all of them). */
export interface SubagentTranscript {
  subagent: Subagent;
  from: number;
  total: number;
  messages: AgentMessage[];
}

/** A file a session wrote or named in a reply, as `GET /sessions/:id/files` lists it (`files` feature). */
export interface SessionFile {
  /** Absolute, on the computer. */
  path: string;
  name: string;
  /** `sent`: the agent sent it with `send_to_phone`; `written`: a write or edit call of the session's own; `mentioned`: named in a reply, under the session's directory. */
  source: "sent" | "written" | "mentioned";
  exists: boolean;
  size?: number;
  /** Last modified (epoch ms). */
  mtime?: number;
}

export interface SessionFiles {
  cwd: string;
  /** Newest first. */
  files: SessionFile[];
}

export interface ServerEvent {
  type: "event";
  event: { type: string; [key: string]: unknown };
}

export type ServerMessage =
  | Snapshot
  | ServerEvent
  | { type: "state"; state: SessionState }
  | { type: "models"; models: ModelOption[] }
  | { type: "thinking_levels"; levels: string[]; current?: string | null }
  | { type: "approval"; request: ApprovalRequest }
  /** A dialog was answered (by any client) or closed by OMP itself. */
  | { type: "approval_resolved"; id: string; reason: "answered" | "cancelled" | "closed" }
  | { type: "notice"; level: "info" | "warning" | "error"; message: string; url?: string }
  | { type: "closed"; reason: string; stderr?: string }
  /** The session could not open (unknown, file gone, held by another omp, OMP failed to load it); the socket closes next. */
  | { type: "open_failed"; status: number; error: string; owner?: SessionOwner }
  | { type: "accepted"; command: string; id?: string }
  /** `command`: the frame that failed (daemons before 0.3 leave it out). */
  | { type: "error"; error: string; command?: string; id?: string }
  | { type: "protocol-error"; line: string }
  /** A subagent started or ended (`subagents`); the subagent list reads the rest from the computer. */
  | { type: "subagent"; subagent: Pick<Subagent, "id" | "agentId" | "agent" | "description" | "status" | "parentToolCallId"> };
