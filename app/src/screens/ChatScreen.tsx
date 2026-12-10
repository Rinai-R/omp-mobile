import * as Clipboard from "expo-clipboard";
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import {
  AppState,
  FlatList,
  Keyboard,
  Platform,
  Pressable,
  StyleSheet,
  Text,
  View,
  type GestureResponderEvent,
  type ListRenderItem,
  type TextInput,
} from "react-native";
import { KeyboardAvoidingView } from "react-native-keyboard-controller";
import Reanimated, { useAnimatedRef, useAnimatedScrollHandler, useReducedMotion, useSharedValue } from "react-native-reanimated";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { scheduleOnRN } from "react-native-worklets";
import * as Attention from "../../modules/omp-attention/src";
import { FILES_FEATURE, FORK_FEATURE, HttpError, PROMPT_FILES_FEATURE, SENT_FILES_FEATURE, SessionSocket, daemonFeatures, fetchTranscript, forkSession, knownFeatures, openSession, takeOverSession, type OpenFailure } from "../api";
import { attachHead, heldOfWindow, mergeWindow, type Held, type TranscriptWindow } from "../cache";
import { t } from "../i18n/index.ts";
import { MAX_ATTACHMENTS, dropCopy, filePart, pickFiles, pickPhotos, type Attachment, type FileAttachment } from "../attachments";
import { MAX_FILE_BYTES, cancelUpload, tooLarge, unreadableFiles, uploadFile, type UploadState } from "../uploads";
import { queueApproval, resolveApproval } from "../approvalQueue";
import { forgetApprovalDraft } from "../approvalDrafts";
import type { ApprovalAnswer } from "../types";
import { ApprovalSheet } from "../components/ApprovalSheet";
import { GradientDot, LiveDot, PulseDot, Spinner } from "../components/brand";
import { EmptyHero } from "../components/EmptyHero";
import { Composer } from "../components/Composer";
import { GLASS_BUTTON, GlassButton, GlassPanel, GlassPressable, ScrollEdge } from "../components/Glass";
import { markSeen } from "../sessionMarks";
import { draftKeys, readDraft, writeDraft } from "../drafts";
import { GlassTarget } from "../../modules/omp-glass/src";
import { BackGlyph, ChevronDownGlyph, CopyGlyph, FileGlyph, ForkGlyph, WarningGlyph } from "../components/icons";
import { FileLinksContext, SessionFilesSheet, useSessionFiles } from "../components/FileCards";
import { GalleryProvider } from "../components/ImageViewer";
import { galleryOf } from "../gallery";
import { ModelSheet } from "../components/ModelSheet";
import { TodoPanel } from "../components/TodoPanel";
import { SubagentLinksContext, useSessionSubagents } from "../components/SubagentLinks";
import { SubagentScreen } from "../components/Subagents";
import { isAgentCall } from "../subagents";
import { ToolSheet } from "../components/ToolSheet";
import { SendFlightLayer, TranscriptFolds, TranscriptRow, type ListPin } from "../components/Transcript";
import { Banner, Button, ConfirmSheet, Sheet } from "../components/ui";
import { haptic } from "../haptics";
import { popIn, popOut } from "../motion";
import { applyEvent, dropEchoed, localUserMessage, noticeItem, snapshotItems, withStreaming } from "../messages";
import { displayName } from "../machines";
import { layoutRows, rowAt, type Row, type Step } from "../rows";
import { MONO, SANS, radius, useColors, useStyles, type Palette } from "../theme";
import { canTakeOver, confirmBody, heldLine } from "../takeover.ts";
import { todoPhases, todoProgress } from "../todos";
import { keepLive, prependHistory } from "../liveRows";
import { refreshTranscript, setSyncOnScreen } from "../sync";
import { loadCached, loadTail, markViewed, saveCached } from "../transcripts";
import { useSendFlight } from "../sendFlight";
import { HOLD_CAP_MS, IDLE, LONG_PRESS_MS, holdAnchor, holdEnd, holdMove, holdStart, holdTick, type Hold } from "../selectionHold";
import type {
  AgentMessage,
  ApprovalRequest,
  ChatItem as Item,
  Machine,
  MessageItem,
  ModelOption,
  ServerMessage,
  SessionState,
  SessionSummary,
  Subagent,
} from "../types";

interface Props {
  machine: Machine;
  session: SessionSummary;
  /** The timestamp of a message to open on (a search hit); the list scrolls to it once it is shown. */
  focus?: number;
  onBack: () => void;
  /** Open the session switcher (the title). */
  onSwitch: () => void;
  /** Open another session: a fork made here. */
  onOpenSession: (machine: Machine, session: SessionSummary) => void;
}

/** Connection attempts without an open after which the screen asks the daemon over HTTP why. */
const ASK_AFTER = 3;
/** How long a chat waits for its socket before it says the computer cannot be reached. */
const UNREACHABLE_AFTER_MS = 5_000;
/** How far from the newest message (px) still counts as "at the bottom". */
const NEAR_BOTTOM = 160;
/** Rows the transcript renders first, newest first; the list keeps them mounted (`holdAnchor`). */
const INITIAL_ROWS = 14;
/** How long a reopened chat waits for enough of its transcript to put the reader back where they were. */
const RESTORE_WITHIN_MS = 2_500;
/** The composer's gap to the screen's sides and the home indicator. */
const DOCK_SIDE = 12;
const DOCK_GAP = 6;
/** How far past the header and the composer the page keeps dissolving into the screen's edges. */
const EDGE_RUN = 28;
/** The jump-to-newest button's height. */
const JUMP = 40;

/**
 * Where each chat was left, for this run of the app: the distance from its newest end (the
 * inverted list's offset), which survives older history loading, and the newest and oldest
 * row with the content height then, which say how much newer content arrived since.
 */
interface Place {
  y: number;
  newest: string | undefined;
  oldest: string | undefined;
  height: number;
}
const places = new Map<string, Place>();

/** What the failure card says for the status the daemon answered with; the status line under it carries the detail. */
function failureText(failure: OpenFailure): { title: string; body?: string } {
  switch (failure.status) {
    case 404:
      return { title: t("chat.failure.gone.title") };
    case 409:
      return { title: t("chat.failure.terminal.title"), body: t("chat.failure.terminal.body") };
    case 410:
      return { title: t("chat.failure.fileGone.title") };
    default:
      return { title: t("chat.failure.other.title") };
  }
}

export function ChatScreen({ machine, session: initialSession, focus, onBack, onSwitch, onOpenSession }: Props): ReactNode {
  const colors = useColors();
  const styles = useStyles(createStyles);
  const insets = useSafeAreaInsets();
  // Opened, and again on leaving: what it did while on screen is not news in the list ("done").
  useEffect(() => {
    void markSeen(machine.id, initialSession.id);
    return () => void markSeen(machine.id, initialSession.id);
  }, [initialSession.id, machine.id]);
  const reduced = useReducedMotion();
  const pillIn = useMemo(() => popIn(reduced), [reduced]);
  const pillOut = useMemo(() => popOut(reduced), [reduced]);
  const listRef = useRef<FlatList<Row>>(null);
  /** The same list for the UI thread: a row that unfolds moves it every frame (`ListPin`). */
  const listUI = useAnimatedRef<FlatList<Row>>();
  /** The transcript as the header's and composer's glass show it. */
  const transcriptGlass = useRef<View>(null);
  const composerInput = useRef<TextInput>(null);
  const flight = useSendFlight();
  const socketRef = useRef<SessionSocket | null>(null);
  const [session, setSession] = useState(initialSession);
  const [state, setState] = useState<SessionState | null>(null);
  const [items, setItems] = useState<Item[]>([]);
  const [connected, setConnected] = useState(false);
  const [failure, setFailure] = useState<OpenFailure | null>(null);
  const failedRef = useRef(false);
  failedRef.current = failure !== null;
  // The composer's text lives in the draft store: it outlives this screen (back, another session, a killed app).
  const draftKey = draftKeys.composer(machine.id, initialSession.id);
  const [attachments, setAttachments] = useState<Attachment[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [approvals, setApprovals] = useState<ApprovalRequest[]>([]);
  const approvalsRef = useRef<ApprovalRequest[]>([]);
  const approval = approvals[0] ?? null;
  const [approvalHidden, setApprovalHidden] = useState(false);
  const [approvalSending, setApprovalSending] = useState<string | null>(null);
  const approvalSendingRef = useRef<string | null>(null);
  const [approvalError, setApprovalError] = useState<string>();
  const updateApprovals = (next: ApprovalRequest[]) => {
    approvalsRef.current = next;
    setApprovals(next);
  };
  const retireApproval = (id: string) => {
    const previous = approvalsRef.current.find((request) => request.id === id);
    if (!previous) return;
    if (approvalSendingRef.current === id) approvalSendingRef.current = null;
    if (previous)
      void forgetApprovalDraft(
        machineRef.current.id,
        initialSession.id,
        previous,
      ).catch(() => {});
    updateApprovals(resolveApproval(approvalsRef.current, id));
    setApprovalSending((current) => (current === id ? null : current));
    setApprovalError(undefined);
  };
  const [models, setModels] = useState<ModelOption[] | null>(null);
  const [levels, setLevels] = useState<string[] | null>(null);
  const [picker, setPicker] = useState(false);
  const [pickerLoading, setPickerLoading] = useState(false);
  const [pickerError, setPickerError] = useState<string | null>(null);
  const [step, setStep] = useState<Step | null>(null);
  const agentCalls = useMemo(() => {
    let any = false;
    let running = false;
    for (const item of items) {
      if (item.kind !== "tool" || !isAgentCall(item.name)) continue;
      any = true;
      if (item.status === "running") running = true;
    }
    return { any, running };
  }, [items]);
  const [features, setFeatures] = useState<string[]>([]);
  /** The subagent opened from its row in the chat. */
  const [openSubagent, setOpenSubagent] = useState<Subagent | null>(null);
  const subagentList = useSessionSubagents(machine, initialSession.id, agentCalls.any, agentCalls.running, features);
  const subagentLinks = useMemo(() => ({ list: subagentList, parent: null, open: setOpenSubagent }), [subagentList]);
  /** A takeover of a session held on the computer is in flight, or what it failed with. */
  const [taking, setTaking] = useState(false);
  /** The socket is up but the daemon is still opening the session (an omp starts, the snapshot follows). */
  const [opening, setOpening] = useState(false);
  /** A chat just opened: no status word for the first second, so a 3 ms socket does not flash "connecting". */
  const [settled, setSettled] = useState(false);
  /** The socket has not opened for a while: the computer is out of reach and the chat shows its saved copy. */
  const [unreachable, setUnreachable] = useState(false);
  const [takeError, setTakeError] = useState<string | null>(null);
  const [confirmTake, setConfirmTake] = useState(false);
  /** The message whose long-press actions are open, and a fork of it in flight. */
  const [messageAction, setMessageAction] = useState<MessageItem | null>(null);
  const [forking, setForking] = useState(false);
  const [forkError, setForkError] = useState<string | null>(null);
  /** The daemon's snapshot has replaced whatever the saved transcript showed. */
  const live = useRef(false);
  /**
   * The transcript the phone holds, as the daemon sent it: the cached copy's tail first
   * (offset > 0), the whole copy once it is read, extended by snapshots. What `since`/`last` describe.
   */
  const windowRef = useRef<TranscriptWindow>({ offset: 0, messages: [] });
  /**
   * The whole cached copy once read, with the transcript index it starts at (0, or where a
   * capped window began); `null` when it could not be (missing, damaged, not matching the tail).
   */
  const headRef = useRef<{ start: number; messages: AgentMessage[] } | null | undefined>(undefined);
  /**
   * Where the window holds everything the phone can have of the transcript: 0, the start of a
   * capped window or of a copy of one. Undefined while only a tail is on screen. Only such a
   * window is saved as the copy.
   */
  const wholeFromRef = useRef<number | undefined>(undefined);
  /** What the current socket was opened with, and the window that described: a snapshot is merged against exactly these. */
  const sentRef = useRef<{ held: Held | undefined; window: TranscriptWindow }>({ held: undefined, window: { offset: 0, messages: [] } });
  /** What a snapshot brought that is not saved yet: saved once the whole transcript is known. */
  const unsavedRef = useRef<{ updatedAt: number; session: SessionSummary; state: SessionState | null;
  } | null>(null);
  /** Older rows are joining the list (the whole copy under its tail): they appear without an entrance. */
  const quietRef = useRef(false);
  /** A snapshot did not fit the copy: the next connect asks for the whole transcript. */
  const wholeRef = useRef(false);
  /**
   * The window is only the end of a session past the daemon's message cap (a whole
   * answer with `base`): a cached copy that does not reach it is no reason to ask again.
   */
  const cappedRef = useRef(false);
  /** The copy as last saved or read, to skip rewriting it when a snapshot brings nothing new. */
  const savedStateRef = useRef<string | undefined>(undefined);
  /** A save waiting for the screen to settle; run at once when the chat is left. */
  const saveRef = useRef<(() => void) | null>(null);
  /**
   * Streaming events arrive once per token/chunk. Applying each one to React state
   * re-renders the whole transcript per chunk, which stalls the JS thread on slower
   * Android runtimes and lets the relay's send queue back up. Coalesce events that
   * land in the same animation frame into one `setItems`, following the upstream
   * DeepSeek Harness fix (anywhere-labs/dsh-desktop#747).
   */
  const eventQueueRef = useRef<Record<string, unknown>[]>([]);
  const eventFrameRef = useRef<number | null>(null);
  const eventTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const flushEvents = useCallback(() => {
    eventFrameRef.current = null;
    eventTimerRef.current = null;
    const queued = eventQueueRef.current;
    eventQueueRef.current = [];
    if (queued.length === 0) return;
    setItems((current) => queued.reduce(applyEvent, current));
  }, []);
  const queueEvent = useCallback((event: Record<string, unknown>) => {
    eventQueueRef.current.push(event);
    if (eventFrameRef.current !== null || eventTimerRef.current !== null) return;
    if (typeof requestAnimationFrame === "function" && typeof cancelAnimationFrame === "function") {
      eventFrameRef.current = requestAnimationFrame(() => flushEvents());
    } else {
      eventTimerRef.current = setTimeout(flushEvents, 16);
    }
  }, [flushEvents]);
  const cancelPendingEvents = useCallback(() => {
    if (eventFrameRef.current !== null) {
      cancelAnimationFrame(eventFrameRef.current);
      eventFrameRef.current = null;
    }
    if (eventTimerRef.current !== null) {
      clearTimeout(eventTimerRef.current);
      eventTimerRef.current = null;
    }
    eventQueueRef.current = [];
  }, []);
  /** A prompt the daemon has not accepted yet, restored to the box if it refuses it. */
  const pending = useRef<{ text: string; attachments: Attachment[] } | null>(null);
  /** Effects follow the computer by how it is reached, not by object: a rename must not reconnect. */
  const link = `${machine.id}\n${machine.url}\n${machine.token}`;
  const machineRef = useRef(machine);
  machineRef.current = machine;
  /** The daemon's features as last fetched, read where the socket is (re)built. */
  const featuresRef = useRef<string[]>([]);
  featuresRef.current = features;

  // Asked again whenever the link comes up: the computer may not have been reachable when the chat opened.
  useEffect(() => {
    if (!connected && features.length > 0) return undefined;
    let cancelled = false;
    void daemonFeatures(machineRef.current).then((list) => {
      if (cancelled || list.length === 0) return;
      setFeatures(list);
      // A daemon that beats: silence means the socket died, not that the session is quiet.
      if (list.includes("heartbeat")) socketRef.current?.watchSilence();
    });
    return () => {
      cancelled = true;
    };
    // `features` only gates the call; a fetched list must not trigger another one.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [link, connected]);

  // Leaving the chat: the pending save first, then the copy is brought up to date
  // with what arrived live (the daemon's slim messages, not the live events).
  useEffect(
    () => () => {
      saveRef.current?.();
      saveRef.current = null;
      if (live.current) void refreshTranscript(machineRef.current, initialSession.id).catch(() => undefined);
    },
    [initialSession.id],
  );

  /**
   * Put a window on screen; ids are those of the whole transcript, so the rows a tail showed keep theirs.
   * `streaming`: the session is mid-turn, so rows only live events know (the reply being written,
   * a running tool) stay on screen until the snapshot holds them.
   */
  const show = useCallback((window: TranscriptWindow, streaming = false) => {
    windowRef.current = window;
    const rebuilt = snapshotItems(window.messages, window.offset);
    setItems((current) => keepLive(rebuilt, current, streaming));
  }, []);
  /** Save what a snapshot brought, once the screen settled and the whole transcript is known. */
  const scheduleSave = useCallback(() => {
    const save = () => {
      if (saveRef.current === save) saveRef.current = null;
      const meta = unsavedRef.current;
      const window = windowRef.current;
      if (meta === null || window.offset !== wholeFromRef.current) return;
      unsavedRef.current = null;
      void saveCached(machineRef.current.id, initialSession.id, { ...meta, messages: window.messages, start: window.offset }, true);
    };
    saveRef.current = save;
    setTimeout(save, 800);
  }, [initialSession.id]);

  useEffect(() => {
    let asking = false;
    const machine = machineRef.current;
    const socket = new SessionSocket(
      machine,
      initialSession.id,
      (message: ServerMessage) => {
        switch (message.type) {
          case "snapshot": {
            if (Array.isArray(message.approvals)) {
              const ids = new Set(
                message.approvals.map((request) => request.id),
              );
              for (const previous of approvalsRef.current)
                if (!ids.has(previous.id)) retireApproval(previous.id);
              updateApprovals(message.approvals);
              approvalSendingRef.current = null;
              setApprovalSending(null);
            }
            // A snapshot replaces the transcript wholesale; drop events still waiting
            // for their frame so they cannot be replayed on top of the newer copy.
            cancelPendingEvents();
            const sent = sentRef.current;
            let merged = mergeWindow(sent.window, sent.held, message);
            // A whole answer that starts past 0: the daemon holds only the session's end (its message cap).
            const capped = merged !== undefined && (message.from ?? 0) === 0 && merged.offset > 0;
            cappedRef.current = capped;
            // Asked against the tail: put the whole copy under it, once it is read.
            const head = headRef.current;
            let attached: TranscriptWindow | undefined;
            if (merged !== undefined && head !== undefined && merged.offset > (head?.start ?? 0)) {
              attached = head === null ? undefined : attachHead(merged, head.messages, head.start);
              merged = attached ?? (capped ? merged : undefined);
            }
            if (merged === undefined) {
              // It does not fit what it was asked against: keep showing the copy and ask for everything.
              wholeRef.current = true;
              socket.restart();
              break;
            }
            live.current = true;
            // A whole answer, or the copy under a delta: the window now holds all there is.
            if ((message.from ?? 0) === 0 || attached !== undefined) wholeFromRef.current = merged.offset;
            setSession(message.session);
            setState(message.state);
            show(merged, message.state?.isStreaming === true);
            const writing = message.streaming;
            if (writing !== undefined) setItems((current) => withStreaming(current, writing));
            const state = JSON.stringify(message.state ?? null);
            const changed = (message.from ?? 0) === 0 || message.messages.length > 0 || state !== savedStateRef.current;
            if (changed) {
              savedStateRef.current = state;
              unsavedRef.current = { updatedAt: message.session.updatedAt, session: message.session, state: message.state ?? null };
              scheduleSave();
            }
            break;
          }
          case "event": {
            queueEvent(message.event);
            // A run is many turns (each tool call ends one): it starts at agent_start, from any client, and ends at agent_end.
            const running = message.event.type === "agent_start" ? true : message.event.type === "agent_end" ? false : undefined;
            if (running !== undefined) {
              setState((current) =>
                current === null ? current : { ...current, isStreaming: running },
              );
            }
            break;
          }
          case "state":
            setState(message.state);
            break;
          case "models":
            setModels(message.models);
            setPickerLoading(false);
            break;
          case "thinking_levels":
            setLevels(message.levels);
            break;
          case "approval":
            // The keyboard would cover the sheet: OMP is waiting on this answer, not on a message.
            Keyboard.dismiss();
            updateApprovals(
              queueApproval(approvalsRef.current, message.request),
            );
            setApprovalHidden(false);
            haptic.ask();
            break;
          case "approval_resolved":
            retireApproval(message.id);
            break;
          case "notice": {
            const notice = noticeItem(message.level, message.message, undefined, message.url);
            if (notice !== undefined) setItems((current) => [...current, notice]);
            break;
          }
          case "accepted":
            if (message.command === "approval") {
              // On old daemons the acknowledgement may not carry its request ID.
              if (message.id) retireApproval(message.id);
            }
            if (message.command === "prompt") pending.current = null;
            break;
          case "closed":
            setConnected(false);
            setError(t("chat.stopped", { reason: message.reason }));
            break;
          case "error": {
            if (message.command === "approval") {
              if (
                message.id &&
                !approvalsRef.current.some(
                  (request) => request.id === message.id,
                )
              )
                break;
              approvalSendingRef.current = null;
              setApprovalSending(null);
              setApprovalError(message.error);
              // A lost acknowledgement is reconciled against the computer's authoritative pending list.
              if (/unknown extension request/i.test(message.error))
                socket.restart();
              break;
            }
            const refused = pending.current;
            // OMP's refusal of a prompt while it runs: daemons before 0.6 do not send it as a steer.
            const busy = /already processing/i.test(message.error);
            // Older daemons do not name the command; then any error while a prompt is unanswered is taken as its refusal.
            if (refused !== null && (message.command === undefined || message.command === "prompt")) {
              // The daemon refused the prompt: give the text and photos back instead of losing them.
              pending.current = null;
              setItems((current) => dropEchoed(current, refused.text));
              if (readDraft(draftKey) === "") writeDraft(draftKey, refused.text);
              setAttachments((current) =>
                current.length === 0 ? refused.attachments : current,
              );
              // Refused because it is busy: it still runs.
              if (!busy) setState((current) =>
                  current === null ? current : { ...current, isStreaming: false },
                );
            }
            setError(busy ? t("chat.steerNeedsUpdate") : message.error);
            setPickerError(message.error);
            setPickerLoading(false);
            break;
          }
          case "protocol-error":
            setError(t("chat.protocolError"));
            break;
          default:
            break;
        }
      },
      () => {
        setConnected(true);
        setOpening(false);
        setFailure(null);
        setError(null);
      },
      (attempts) => {
        setConnected(false);
        setOpening(false);
        // A prompt unanswered when the link dropped is never answered on the new link: do not restore it later.
        pending.current = null;
        // An older daemon only refuses the upgrade; ask over HTTP why, once the retries pile up.
        if (attempts < ASK_AFTER || asking) return;
        asking = true;
        void openSession(machine, initialSession.id)
          .then(() => socket.reconnect())
          .catch((cause: unknown) => {
            if (cause instanceof HttpError && cause.status !== 401 && cause.status !== 403) {
              socket.fail();
              setFailure({ status: cause.status, error: cause.message, owner: cause.owner });
            }
          })
          .finally(() => {
            asking = false;
          });
      },
      (reason) => {
        setConnected(false);
        setOpening(false);
        setFailure(reason);
      },
      // The upgrade landed: the phone is connected, the session itself may still be starting.
      () => setOpening(true),
      // What the phone holds, for a daemon that sends deltas; asked at every (re)connect.
      () => {
        const window = windowRef.current;
        const whole = wholeRef.current;
        wholeRef.current = false;
        const syncs = featuresRef.current.includes("transcript-sync") || knownFeatures(machine).includes("transcript-sync");
        const held = whole || !syncs ? undefined : heldOfWindow(window);
        sentRef.current = { held, window };
        return held;
      },
    );
    socketRef.current = socket;
    if (featuresRef.current.includes("heartbeat")) socket.watchSilence();
    // The saved copy shows at once, offline too: its tail first (small whatever the session's
    // size), then the whole copy underneath. The socket connects once the first read settles,
    // so it asks for only what is new and the snapshot never lands before what it extends.
    let disposed = false;
    const paint = (saved: { session: SessionSummary; state: SessionState | null;
    }) => {
      savedStateRef.current = JSON.stringify(saved.state ?? null);
      // A copy saved mid-turn says "streaming"; whether it still is, only the daemon knows: not working until it says so.
      if (saved.state !== null) setState({ ...saved.state, isStreaming: false });
      setSession((current) =>
        saved.session.updatedAt > current.updatedAt ? { ...current, ...saved.session } : current,
      );
      markViewed(machine.id, initialSession.id);
    };
    /**
     * The whole copy, read after the tail painted, goes under it; a copy that does not fit is never spliced.
     * Only the older rows are added above what is on screen: live events may have added rows
     * (a reply streaming, a prompt just sent, a running tool) that no stored message holds yet.
     */
    const readHead = () => {
      void loadCached(machine.id, initialSession.id)
        .catch(() => undefined)
        .then((full) => {
          if (disposed) return;
          const window = windowRef.current;
          if (window.offset === wholeFromRef.current) return;
          const attached = full === undefined ? undefined : attachHead(window, full.messages, full.start ?? 0);
          if (attached === undefined) {
            headRef.current = null;
            // The daemon holds no more than this window (past its cap): asking again brings the same.
            if (cappedRef.current) return;
            // Only the tail is known: ask the daemon for the whole transcript.
            wholeRef.current = true;
            if (live.current || socket.isOpen) socket.restart();
            return;
          }
          if (full === undefined) return;
          headRef.current = { start: full.start ?? 0, messages: full.messages };
          wholeFromRef.current = attached.offset;
          quietRef.current = true;
          windowRef.current = attached;
          const older = snapshotItems(attached.messages.slice(0, window.offset - attached.offset), attached.offset);
          setItems((current) => prependHistory(current, older));
          if (unsavedRef.current !== null) scheduleSave();
        });
    };
    void loadTail(machine.id, initialSession.id)
      .catch(() => undefined)
      .then(async (tail) => {
        if (disposed) return;
        if (tail !== undefined && !live.current) {
          show({ offset: tail.from, messages: tail.messages });
          paint(tail);
          const start = tail.start ?? 0;
          if (tail.from > start) setTimeout(readHead, 250);
          else {
            headRef.current = { start, messages: tail.messages };
            wholeFromRef.current = start;
          }
        } else if (!live.current) {
          // No tail (an older copy): the whole copy, as before.
          const saved = await loadCached(machine.id, initialSession.id).catch(() => undefined);
          if (disposed) return;
          if (saved !== undefined && !live.current) {
            show({ offset: saved.start ?? 0, messages: saved.messages });
            wholeFromRef.current = saved.start ?? 0;
            paint(saved);
          }
        }
        socket.connect();
      });
    // Back in the foreground: reconnect now rather than at the end of a backoff.
    // A session that could not open stays down until Retry, as the error card says.
    const subscription = AppState.addEventListener("change", (next) => {
      if (next === "active" && !failedRef.current) socket.reconnect();
    });
    return () => {
      cancelPendingEvents();
      disposed = true;
      subscription.remove();
      socket.close();
      socketRef.current = null;
    };
  }, [initialSession.id, link]);

  // This session is on screen: its background notifications are cleared and not posted.
  useEffect(() => {
    Attention.setOnScreen(machine.id, initialSession.id);
    // The chat keeps its own copy current: the background pass leaves it alone meanwhile.
    setSyncOnScreen(machine.id, initialSession.id);
    return () => {
      Attention.setOnScreen("", "");
      setSyncOnScreen("", "");
    };
  }, [initialSession.id, machine.id]);

  useEffect(() => {
    setOpening(false);
    setSettled(false);
    const timer = setTimeout(() => setSettled(true), 1_000);
    return () => clearTimeout(timer);
  }, [initialSession.id]);

  // Not reached for a while (and not opening, not refused): say so, and that this is the saved copy.
  // Cleared the moment the socket opens; the socket keeps retrying meanwhile.
  useEffect(() => {
    if (connected || opening || failure !== null) {
      setUnreachable(false);
      return undefined;
    }
    const timer = setTimeout(() => setUnreachable(true), UNREACHABLE_AFTER_MS);
    return () => clearTimeout(timer);
  }, [connected, opening, failure]);

  const streaming = state?.isStreaming === true;
  /** Turns seen ending here: each may have sent files, so the list of them is asked again. */
  const [turnsEnded, setTurnsEnded] = useState(0);
  const wasStreaming = useRef(streaming);
  useEffect(() => {
    if (wasStreaming.current && !streaming) setTurnsEnded((value) => value + 1);
    wasStreaming.current = streaming;
  }, [streaming]);
  const has = (feature: string) => features.includes(feature) || knownFeatures(machine).includes(feature);
  const canFiles = has(FILES_FEATURE);
  // Only a daemon that knows `send_to_phone` lists what was sent; an older one's list is every file a session touched.
  const canSent = canFiles && has(SENT_FILES_FEATURE);
  const sessionFiles = useSessionFiles(machine, initialSession.id, session.cwd, canFiles, canSent, turnsEnded);
  const [filesOpen, setFilesOpen] = useState(false);
  const canSendFiles = has(PROMPT_FILES_FEATURE);

  /** Uploads in flight, by attachment id: removing the file or leaving the chat stops its upload. */
  const uploading = useRef(new Map<string, AbortController>());
  useEffect(() => {
    const running = uploading.current;
    return () => {
      for (const controller of running.values()) controller.abort();
    };
  }, []);
  const setUpload = useCallback((id: string, upload: UploadState) => {
    setAttachments((current) => current.map((item) => (item.id === id && item.kind === "file" ? { ...item, upload } : item)));
  }, []);
  /** Send a picked file to the computer now, so the message goes the moment it is written. */
  const startUpload = useCallback(
    (file: FileAttachment) => {
      const controller = new AbortController();
      uploading.current.set(file.id, controller);
      const sessionId = initialSession.id;
      void uploadFile(machineRef.current, sessionId, file, filePart(file.uri), (received) => setUpload(file.id, { phase: "uploading", received }), controller.signal)
        .then((id) => {
          if (controller.signal.aborted) void cancelUpload(machineRef.current, sessionId, id);
          else setUpload(file.id, { phase: "done", id });
        })
        .catch((cause: unknown) => {
          if (!controller.signal.aborted) setUpload(file.id, { phase: "failed", message: t("attachments.uploadFailed", { reason: cause instanceof Error ? cause.message : String(cause) }) });
        })
        .finally(() => {
          uploading.current.delete(file.id);
          // The computer has it (or it failed): the picker's copy in the cache is not needed again.
          dropCopy(file.uri);
        });
    },
    [initialSession.id, setUpload],
  );

  const send = useCallback(() => {
    const draft = readDraft(draftKey);
    const text = draft.trim();
    if ((text === "" && attachments.length === 0) || socketRef.current === null) return;
    const images: { data: string; mimeType: string }[] = [];
    const files: { id: string; name: string; size: number; mimeType: string }[] = [];
    for (const item of attachments) {
      if (item.kind === "photo") images.push({ data: item.data, mimeType: item.mimeType });
      // A file the computer does not have whole yet cannot go: the composer's send waits for it.
      else if (item.upload.phase === "done") files.push({ id: item.upload.id, name: item.name, size: item.size, mimeType: item.mimeType });
      else return;
    }
    const message = {
      type: "prompt",
      text,
      ...(images.length > 0 ? { images } : {}),
      ...(files.length > 0 ? { files: files.map((file) => file.id) } : {}),
    };
    if (!socketRef.current.send(message)) {
      setError(t("chat.notConnected"));
      return;
    }
    // Measured before the field clears: the bubble flies from where the text was typed.
    // Away from the newest end the row's place is off screen; it fades in there instead.
    const fly = !awayUI.get();
    flight.launch(text, composerInput.current, fly);
    pending.current = { text: draft, attachments };
    // Shown at once: OMP's own copy, which replaces it, can take seconds over a relay.
    setItems((current) => [...current, localUserMessage(text, images, files.map(({ name, size, mimeType }) => ({ name, size, mimeType })))]);
    writeDraft(draftKey, "");
    setAttachments([]);
    setState((current) =>
      current === null ? current : { ...current, isStreaming: true },
    );
    // A flight aims at the row's place now: the list must not glide under it.
    listRef.current?.scrollToOffset({ offset: 0, animated: !fly });
    // awayUI and flight are stable (declared below / created once).
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [attachments, draftKey]);

  const abort = useCallback(() => {
    socketRef.current?.send({ type: "abort" });
  }, []);

  const attach = useCallback(
    (source: "library" | "camera" | "file") => {
      const room = MAX_ATTACHMENTS - attachments.length;
      if (source === "file") {
        void pickFiles(room)
          .then(({ files: picked, unreadable }) => {
            const refusal = [unreadableFiles(unreadable), tooLarge(picked)].filter((text) => text !== undefined).join("\n");
            if (refusal !== "") setError(refusal);
            const fitting = picked.filter((file) => file.size <= MAX_FILE_BYTES);
            for (const file of picked) if (file.size > MAX_FILE_BYTES) dropCopy(file.uri);
            if (fitting.length === 0) return;
            setAttachments((current) => [...current, ...fitting].slice(0, MAX_ATTACHMENTS));
            for (const file of fitting) startUpload(file);
          })
          .catch((cause: unknown) => setError(cause instanceof Error ? cause.message : String(cause)));
        return;
      }
      if (!features.includes("prompt-images")) {
        setError(t("chat.photosNeedUpdate"));
        return;
      }
      if (state?.capabilities?.images === false) {
        setError(t("chat.herdr.noImages"));
        return;
      }
      void pickPhotos(source, room)
        .then((picked) => {
          if (picked.length > 0) setAttachments((current) => [...current, ...picked].slice(0, MAX_ATTACHMENTS));
        })
        .catch((cause: unknown) => setError(cause instanceof Error ? cause.message : String(cause)));
    },
    [attachments.length, features, startUpload, state?.capabilities?.images],
  );
  const removeAttachment = useCallback(
    (id: string) => {
      const removed = attachments.find((item) => item.id === id);
      if (removed?.kind === "file") {
        // Stopped mid-way, the upload removes what it sent; a whole one is removed here.
        uploading.current.get(id)?.abort();
        if (removed.upload.phase === "done") void cancelUpload(machineRef.current, initialSession.id, removed.upload.id);
      }
      setAttachments((current) => current.filter((item) => item.id !== id));
    },
    [attachments, initialSession.id],
  );

  const answer = useCallback(
    (value: ApprovalAnswer) => {
      if (approval === null ||
        approvalsRef.current[0]?.id !== approval.id ||
        approvalSendingRef.current !== null
      ) return;
      if (
        !connected ||
        !socketRef.current?.send({ type: "approval", id: approval.id, ...value })
      ) {
        setApprovalError(t("approval.offline"));
        return;
      }
      approvalSendingRef.current = approval.id;
      setApprovalSending(approval.id);
      setApprovalError(undefined);
    },
    [approval, approvalSending, connected],
  );
  useEffect(() => {
    if (approvalSending === null) return;
    const timer = setTimeout(() => {
      approvalSendingRef.current = null;
      setApprovalSending(null);
      setApprovalError(t("approval.offline"));
      socketRef.current?.restart();
    }, 10_000);
    return () => clearTimeout(timer);
  }, [approvalSending],
  );

  const openPicker = useCallback(() => {
    if (!connected) {
      setError(t("chat.notConnected"));
      return;
    }
    if (state?.capabilities?.models === false) {
      setError(t("chat.herdr.noModels"));
      return;
    }
    Keyboard.dismiss();
    setPickerError(null);
    setPicker(true);
    setPickerLoading(models === null);
    if (models === null) socketRef.current?.send({ type: "models" });
    socketRef.current?.send({ type: "thinking_levels" });
  }, [connected, models, state?.capabilities?.models]);

  const selectModel = useCallback((model: ModelOption) => {
    setPicker(false);
    setPickerError(null);
    socketRef.current?.send({ type: "set_model", provider: model.provider, modelId: model.id });
    // The model's own thinking efforts decide the levels, so re-ask after the switch.
    socketRef.current?.send({ type: "thinking_levels" });
  }, []);

  const selectLevel = useCallback((level: string) => {
    setState((current) =>
      current === null ? current : { ...current, thinkingLevel: level },
    );
    socketRef.current?.send({ type: "set_thinking_level", level });
  }, []);

  const retry = useCallback(() => {
    setFailure(null);
    setTakeError(null);
    socketRef.current?.reconnect();
  }, []);

  /** Take the session from the omp that holds it on the computer, once the user confirmed; then open it here. */
  const takeOver = useCallback(() => {
    setTaking(true);
    setTakeError(null);
    void takeOverSession(machineRef.current, initialSession.id)
      .then(() => {
        setFailure(null);
        socketRef.current?.reconnect();
      })
      .catch((cause: unknown) => {
        setTakeError(cause instanceof Error ? cause.message : String(cause));
        if (cause instanceof HttpError && cause.status === 409 && cause.owner !== undefined) {
          setFailure({ status: 409, error: cause.message, owner: cause.owner });
        }
      })
      .finally(() => setTaking(false));
  }, [initialSession.id]);

  /**
   * A session the socket cannot open (held by a terminal omp, or still starting) still has its
   * conversation: fetch it over HTTP, so the reader sees what was said before deciding to take
   * it over. Read-only: a snapshot replaces these rows once the session opens.
   */
  const historyFetched = useRef(false);
  useEffect(() => {
    if (failure === null || historyFetched.current || live.current) return;
    if (failure.status === 401 || failure.status === 403) return;
    historyFetched.current = true;
    void fetchTranscript(machine, initialSession.id, undefined)
      .then((transcript) => {
        if (transcript === null || transcript === undefined || live.current || transcript.messages.length === 0) return;
        quietRef.current = true;
        show({ offset: transcript.from ?? 0, messages: transcript.messages });
      })
      .catch(() => undefined);
  }, [failure, initialSession.id, machine, show]);

  // Rows newest first: the list is inverted, so it rests on the newest message and grows upward.
  const queued = useMemo(
    () => [...(state?.queuedMessages?.steering ?? []), ...(state?.queuedMessages?.followUp ?? [])],
    [state?.queuedMessages],
  );
  // A message sent from here that OMP holds for its next step reads "Queued" on its bubble; the
  // composer lists only the queued ones not on screen (sent from the terminal or another phone).
  const { shown, queuedElsewhere } = useMemo(() => {
    const left = [...queued];
    const marked = items.map((item) => {
      if (item.kind !== "message" || item.local !== true) return item;
      const at = left.findIndex((text) => text.trim() === item.text.trim());
      if (at === -1) return item.queued === true ? { ...item, queued: false } : item;
      left.splice(at, 1);
      return { ...item, queued: true };
    });
    return { shown: marked, queuedElsewhere: left };
  }, [items, queued]);
  const rows = useMemo(() => layoutRows(shown, streaming).reverse(), [shown, streaming]);
  /** The chat's pictures, oldest first, for the image viewer to page through. */
  const gallery = useMemo(() => galleryOf(rows).reverse(), [rows]);
  /** The open step as it is now: a running tool's output keeps arriving while its sheet is open. */
  const openStep = useMemo(() => {
    if (step === null || step.kind !== "tool") return step;
    for (const row of rows) {
      if (row.kind !== "activity") continue;
      const found = row.steps.find((item) => item.kind === "tool" && item.tool.id === step.tool.id);
      if (found !== undefined) return found;
    }
    return step;
  }, [rows, step]);
  /** Rows on screen before the first live frame: they appear without an entrance. */
  /** Whether each row plays its entrance, decided once per id: rows loaded with the transcript do not, rows that arrive later do. */
  const seen = useRef<Map<string, boolean> | null>(null);
  if (seen.current === null && rows.length > 0) seen.current = new Map(rows.map((row) => [row.id, false]));
  if (quietRef.current && seen.current !== null) {
    // The older part of the copy, put under its tail: those rows were there already.
    for (const row of rows) if (!seen.current.has(row.id)) seen.current.set(row.id, false);
    quietRef.current = false;
  }
  const [away, setAway] = useState(false);
  const [unseen, setUnseen] = useState(0);
  const newest = rows[0]?.id;
  const lastNewest = useRef(newest);
  useEffect(() => {
    if (newest === lastNewest.current) return;
    lastNewest.current = newest;
    if (away) setUnseen((count) => count + 1);
  }, [away, newest]);
  /** How far the list is from its newest end; JS reads it to move the list by a row's change in height. */
  const scrollY = useSharedValue(0);
  const awayUI = useSharedValue(false);
  const contentH = useRef(0);
  const viewH = useRef(0);
  /** The list runs the full height under both glass bars; their measured heights are its insets. */
  const [topH, setTopH] = useState(() => insets.top + 54);
  const [bottomH, setBottomH] = useState(() => insets.bottom + 64);
  /** A row opened or closed on a tap moves the list by what it gains, on the UI thread, so the tapped header stays put. */
  const pin = useMemo<ListPin>(() => ({ list: listUI, offset: scrollY }), [listUI, scrollY]);
  /**
   * A text selection holds the list still (`selectionHold.ts`). New rows keep arriving at the
   * newest end, and the row the long press landed on stays where it is on screen while they do,
   * however the rows under it grow or shrink, so the selection and its menu do not move. Once the
   * user is done, a list that was following the newest message follows it again.
   */
  const hold = useRef<Hold>(IDLE);
  const holdTimer = useRef<number | undefined>(undefined);
  /** Set by the row a finger goes down on (its touch reaches the row before the screen); taken by the screen's. */
  const touchedRow = useRef<string | undefined>(undefined);
  const onRowTouch = useCallback((id: string) => {
    touchedRow.current = id;
  }, []);
  /** The row under the finger that is down: the held row once the press turns long. None outside the rows. */
  const pressRow = useRef<string | undefined>(undefined);
  const [heldRow, setHeldRow] = useState<string | null>(null);
  /** Whether the list was at its newest end when the hold began: it goes back there after. */
  const followAfterHold = useRef(false);
  const applyHold = useCallback((next: Hold) => {
    const before = hold.current;
    const was = before.held;
    hold.current = next;
    clearTimeout(holdTimer.current);
    // The next moment something can change by itself: the press turning long, or the hold's cap.
    const due = next.press !== null && !next.press.long ? next.press.at + LONG_PRESS_MS : next.held && next.press === null ? next.heldAt + HOLD_CAP_MS : undefined;
    if (due !== undefined) holdTimer.current = setTimeout(() => applyHold(holdTick(hold.current, Date.now())), Math.max(0, due - Date.now()));
    // A second long press moves the hold to its row.
    if (next.held && next.heldAt !== before.heldAt) setHeldRow(pressRow.current ?? null);
    if (next.held === was) return;
    if (!next.held) setHeldRow(null);
    if (next.held) {
      followAfterHold.current = !awayUI.get();
      return;
    }
    if (followAfterHold.current) listRef.current?.scrollToOffset({ offset: 0, animated: true });
    // awayUI is a stable shared value.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  useEffect(() => () => clearTimeout(holdTimer.current), []);
  const onTouchStart = useCallback((event: GestureResponderEvent) => {
    pressRow.current = touchedRow.current;
    touchedRow.current = undefined;
    applyHold(holdStart(hold.current, event.nativeEvent.pageX, event.nativeEvent.pageY, Date.now()));
  }, [applyHold]);
  const onTouchMove = useCallback((event: GestureResponderEvent) => {
    if (hold.current.press === null) return;
    applyHold(holdMove(hold.current, event.nativeEvent.pageX, event.nativeEvent.pageY));
  }, [applyHold]);
  const onTouchEnd = useCallback(() => applyHold(holdEnd(hold.current)), [applyHold]);
  // Reopened where it was left, unless a search hit asks for a message: back from the history the
  // reader was reading, not dropped at the newest message again.
  const placeKey = `${machine.id}\n${initialSession.id}`;
  const restore = useRef<Place | null>(focus === undefined ? (places.get(placeKey) ?? null) : null);
  const rowsRef = useRef(rows);
  rowsRef.current = rows;
  const tryRestore = useCallback((force: boolean) => {
    const place = restore.current;
    const list = rowsRef.current;
    if (place === null || list.length === 0) return;
    let target = place.y;
    // Newer rows arrived since: they sit below the place, which moved up by what they added. Countable
    // only once the same history is loaded (the same oldest row); until then wait, or settle for the old offset.
    if (list[0]?.id !== place.newest) {
      if (list.at(-1)?.id === place.oldest) target += Math.max(0, contentH.current - place.height);
      else if (!force) return;
    }
    if (!force && contentH.current < target + viewH.current) return;
    restore.current = null;
    scrollY.set(target);
    listRef.current?.scrollToOffset({ offset: target, animated: false });
  }, [scrollY]);
  useEffect(() => {
    if (restore.current === null) return undefined;
    const timer = setTimeout(() => tryRestore(true), RESTORE_WITHIN_MS);
    return () => clearTimeout(timer);
  }, [tryRestore]);
  useEffect(
    () => () => {
      const y = scrollY.get();
      const list = rowsRef.current;
      if (y <= NEAR_BOTTOM || list.length === 0) places.delete(placeKey);
      else places.set(placeKey, { y, newest: list[0]?.id, oldest: list.at(-1)?.id, height: contentH.current });
    },
    [placeKey, scrollY],
  );
  const setAwayJS = useCallback((isAway: boolean) => {
    setAway(isAway);
    if (!isAway) setUnseen(0);
  }, []);
  // On the UI thread every frame: the fades follow the finger; React hears only when "away" flips.
  const onScroll = useAnimatedScrollHandler(
    (event) => {
      const y = event.contentOffset.y;
      scrollY.set(y);
      const isAway = y > NEAR_BOTTOM;
      if (isAway !== awayUI.get()) {
        awayUI.set(isAway);
        scheduleOnRN(setAwayJS, isAway);
      }
    },
    [setAwayJS],
  );
  const jump = useCallback(() => {
    listRef.current?.scrollToOffset({ offset: 0, animated: true });
    setUnseen(0);
  }, []);

  // A search hit opens the chat on its message, once the daemon's transcript is in (or it cannot come: a held session).
  const focused = useRef<number | undefined>(undefined);
  useEffect(() => {
    if (focus === undefined || focused.current === focus || rows.length === 0) return;
    if (!live.current && failure === null) return;
    focused.current = focus;
    const index = rowAt(rows, focus);
    if (index > 0) listRef.current?.scrollToIndex({ index, viewPosition: 0.5, animated: true });
  }, [failure, focus, rows]);
  /** A row not laid out yet: get near it by the average height, then aim again once it is. */
  const onScrollToIndexFailed = useCallback((info: { index: number; averageItemLength: number }) => {
    listRef.current?.scrollToOffset({ offset: info.averageItemLength * info.index, animated: false });
    setTimeout(() => listRef.current?.scrollToIndex({ index: info.index, viewPosition: 0.5, animated: true }), 120);
  }, []);

  const canFork = features.includes(FORK_FEATURE);
  const openMessageAction = useCallback((item: MessageItem) => {
    setForkError(null);
    setMessageAction(item);
  }, []);
  /** Fork from the message: a new session holding the transcript up to it opens; this one stays as it is. */
  const forkFrom = useCallback(
    (item: MessageItem) => {
      if (item.createdAt === undefined || item.role === "system") return;
      setForking(true);
      setForkError(null);
      void forkSession(machineRef.current, initialSession.id, { role: item.role, timestamp: item.createdAt })
        .then((forked) => {
          setMessageAction(null);
          onOpenSession(machineRef.current, forked);
        })
        .catch((cause: unknown) => setForkError(cause instanceof Error ? cause.message : String(cause)))
        .finally(() => setForking(false));
    },
    [initialSession.id, onOpenSession],
  );

  const renderItem = useCallback<ListRenderItem<Row>>(
    ({ item }) => {
      const map = seen.current;
      let animate = map?.get(item.id);
      if (animate === undefined) animate = map !== null;
      // Once only: a live row that leaves the render window and comes back is remounted, and must not play again.
      map?.set(item.id, false);
      return (
        <TranscriptRow row={item} machine={machine} cwd={session.cwd} animate={animate} onOpenStep={setStep} />
      );
    },
    [machine, session.cwd],
  );

  const model = state?.model?.name ?? state?.model?.id ?? initialSession.model ?? t("chat.defaultModel");
  const level = state?.thinkingLevel;
  const usage = state?.contextUsage;
  const contextPercent =
    typeof usage?.percent === "number"
      ? usage.percent
      : usage?.tokens !== undefined && usage.contextWindow !== undefined && usage.contextWindow > 0
        ? (usage.tokens / usage.contextWindow) * 100
        : undefined;
  const todos = todoPhases(state?.todoPhases);
  const folder = session.cwd.split("/").filter(Boolean).at(-1) ?? session.cwd;
  // A session started here is named by the daemon after its first prompt; until the
  // next snapshot brings that name, take it from the transcript the same way.
  const firstPrompt = items.find((item) => item.kind === "message" && item.role === "user" && item.text.trim() !== "");
  const title =
    session.title === folder && firstPrompt?.kind === "message" ? firstPrompt.text.replace(/\s+/g, " ").trim().slice(0, 80) : session.title;
  const failed = failure === null ? null : failureText(failure);
  const offerTakeover = failure !== null && canTakeOver(failure.status, features);
  // A session a terminal holds is not broken: the card under the header says where it is and offers to take it.
  // "connecting" is about the link; while the link is up and the daemon is starting the
  // session, say "opening" -- the phone is connected either way. The first second shows
  // no word at all: a live session's socket opens in milliseconds.
  const status = offerTakeover
    ? "held"
    : failure !== null
      ? "failed"
      : connected
        ? streaming
          ? "working"
          : "live"
        : opening
          ? "opening"
          : unreachable
            ? "offline"
            : settled
              ? "connecting"
              : "quiet";

  return (
    <SubagentLinksContext.Provider value={subagentLinks}>
    <FileLinksContext.Provider value={sessionFiles.value}>
    <GalleryProvider items={gallery} machine={machine} sessionId={sessionFiles.value?.sessionId}>
    {/* Every touch in the chat (the list, the composer, the jump pill) is what a text selection's hold listens to. */}
    <View
      style={styles.root}
      onTouchStart={onTouchStart}
      onTouchMove={onTouchMove}
      onTouchEnd={onTouchEnd}
      onTouchCancel={onTouchEnd}
    >
      <KeyboardAvoidingView
        style={styles.root}
        // Frame-synced with the IME on the UI thread, so the composer rides the keyboard instead of jumping after it.
        // The keyboard covers the home-indicator inset the composer always pads, so the view lifts by the rest only:
        // composer and keyboard meet exactly when it is fully up, and the inset never snaps away.
        behavior="padding"
        automaticOffset
        keyboardVerticalOffset={-insets.bottom}
      >
        <View style={styles.stage}>
        <GlassTarget ref={transcriptGlass} style={StyleSheet.absoluteFill}>
          <TranscriptFolds pin={pin} onRowTouch={onRowTouch} onMessageAction={canFork ? openMessageAction : undefined} flight={flight} live={live.current}>
          <Reanimated.FlatList
            ref={(node: FlatList<Row> | null) => {
              listRef.current = node;
              listUI(node);
            }}
            inverted
            data={rows}
            keyExtractor={keyOf}
            renderItem={renderItem}
            onScroll={onScroll}
            scrollEventThrottle={16}
            onLayout={(event) => {
              viewH.current = event.nativeEvent.layout.height;
            }}
            onContentSizeChange={(_, height) => {
              contentH.current = height;
              tryRestore(false);
            }}
            // Android scrolls a selection "into view" as it starts; through the inverted (flipped) list it
            // reads the selection's place mirrored and throws the list the wrong way. The list never needs it.
            scrollsChildToFocus={false}
            contentContainerStyle={[styles.list, { paddingTop: 16 + bottomH, paddingBottom: 12 + topH }]}
            // Dimmed when the screen says why there is nothing; a history read over HTTP stays legible.
            style={failure !== null && rows.length === 0 ? styles.listDim : undefined}
            keyboardShouldPersistTaps="handled"
            keyboardDismissMode={Platform.OS === "ios" ? "interactive" : "on-drag"}
            // At the bottom the inverted list keeps the newest row pinned while it streams and grows.
            // Scrolled up, or holding a text selection, the rows in view stay put while new ones arrive below.
            maintainVisibleContentPosition={
              heldRow !== null
                ? { minIndexForVisible: holdAnchor(rows.findIndex((row) => row.id === heldRow), INITIAL_ROWS) }
                : away
                  ? { minIndexForVisible: 0 }
                  : undefined
            }
            initialNumToRender={INITIAL_ROWS}
            windowSize={11}
            onScrollToIndexFailed={onScrollToIndexFailed}
          />
          </TranscriptFolds>
          {rows.length === 0 && failure === null ? (
            // Outside the list: an inverted list flips its children on both axes on Android. Between the bars, not under them.
            <View style={[StyleSheet.absoluteFill, { top: topH, bottom: bottomH }]} pointerEvents="none">
              <EmptyHero cwd={session.cwd} waiting={!connected} />
            </View>
          ) : null}
        </GlassTarget>
        {/* No bars: the transcript dissolves into the screen's top and bottom, and the chrome floats on it. */}
        <ScrollEdge edge="top" height={topH + EDGE_RUN} />
        <ScrollEdge edge="bottom" height={bottomH + EDGE_RUN} />
        {away ? (
          <AnimatedPressable
            entering={pillIn}
            exiting={pillOut}
            onPress={jump}
            style={[styles.jump, { bottom: bottomH + 12 }]}
            accessibilityRole="button"
            accessibilityLabel={unseen > 0 ? t("chat.unseen", { count: unseen }) : t("chat.jumpA11y")}
          >
            <GlassPanel target={transcriptGlass} radius={JUMP / 2}>
              <View style={unseen > 0 ? styles.jumpPill : styles.jumpRound}>
                <ChevronDownGlyph size={15} color={colors.fgMuted} />
                {unseen > 0 ? (
                  <Text style={styles.jumpText} maxFontSizeMultiplier={1.1}>
                    {t("chat.unseen", { count: unseen })}
                  </Text>
                ) : null}
              </View>
            </GlassPanel>
          </AnimatedPressable>
        ) : null}
        <View style={{ paddingTop: insets.top }} onLayout={(event) => setTopH(event.nativeEvent.layout.height)}>
        <View style={styles.header}>
          <GlassButton target={transcriptGlass} onPress={onBack} label={t("common.back")}>
            <BackGlyph size={22} color={colors.fg} />
          </GlassButton>
          {/* The title is the switcher: a capsule of glass that answers the touch, then the sessions open. */}
          <GlassPressable radius={GLASS_BUTTON / 2} onPress={onSwitch} label={t("chat.switchA11y", { title })} style={styles.titleWrap}>
          <GlassPanel target={transcriptGlass} radius={GLASS_BUTTON / 2}>
          <View style={styles.title}>
            <View style={styles.titleRow}>
              <Text style={styles.titleText} numberOfLines={1}>
                {title}
              </Text>
              <ChevronDownGlyph size={12} color={colors.fgFaint} />
            </View>
            <View style={styles.subtitleRow} accessible accessibilityLabel={t("common.pair", { label: displayName(machine), value: t(`chat.status.${status}`) })}>
              {status === "working" ? (
                <GradientDot size={6} />
              ) : status === "live" ? (
                <LiveDot color={colors.sysGreen} size={6} />
              ) : status === "failed" ? (
                <LiveDot color={colors.err} size={6} />
              ) : status === "held" ? (
                <LiveDot color={colors.warn} size={6} />
              ) : status === "quiet" || status === "offline" ? (
                <LiveDot color={colors.fgFaint} size={6} />
              ) : (
                <PulseDot color={colors.warn} size={6} />
              )}
              <Text style={styles.subtitle} numberOfLines={1}>
                {status === "opening"
                  ? t("chat.opening")
                  : status === "connecting"
                    ? t("chat.connecting")
                    : status === "offline"
                      ? t("chat.offline")
                      : status === "failed"
                      ? t("chat.cannotOpen")
                      : state?.via === "herdr"
                        ? `${folder} · ${t("chat.viaHerdr", { terminal: state.terminal ?? state.herdrTerminal ?? "" })}`
                        : state?.via === "rex"
                          ? `${folder} · ${t("chat.viaRex", { terminal: state.terminal ?? "" })}`
                        : `${folder} · ${model}`}
              </Text>
            </View>
          </View>
          </GlassPanel>
          </GlassPressable>
          {canSent ? (
            <GlassButton
              target={transcriptGlass}
              onPress={() => {
                sessionFiles.refresh();
                setFilesOpen(true);
              }}
              label={t("files.title")}
            >
              <FileGlyph size={19} color={colors.fg} />
            </GlassButton>
          ) : (
            <View style={styles.headerSpacer} />
          )}
        </View>

        {error !== null ? <Banner floating text={error} onPress={() => setError(null)} /> : null}
        {status === "offline" ? (
          <GlassPanel target={transcriptGlass} radius={radius.xl} style={styles.card}>
            <View style={styles.offline} accessibilityLiveRegion="polite">
              <Text style={styles.offlineText}>
                {rows.length > 0 ? t("chat.offlineSaved", { name: displayName(machine) }) : t("chat.offlineEmpty", { name: displayName(machine) })}
              </Text>
            </View>
          </GlassPanel>
        ) : null}

        {failure !== null && offerTakeover ? (
          <GlassPanel target={transcriptGlass} radius={radius.xl} style={styles.card}>
          <View style={styles.failure}>
            <View style={styles.held}>
              <WarningGlyph size={18} color={colors.warn} />
              <Text style={[styles.failureBody, styles.heldText]}>{heldLine(failure.owner)}</Text>
            </View>
            {takeError !== null ? (
              <Text style={styles.takeError} selectable>
                {takeError}
              </Text>
            ) : null}
            {taking ? (
              <View style={styles.taking}>
                <Spinner size={12} color={colors.fgMuted} />
                <Text style={styles.failureBody}>{t("chat.takeover.working")}</Text>
              </View>
            ) : (
              <Pressable onPress={() => setConfirmTake(true)} style={({ pressed }) => [styles.failureButton, pressed && styles.titlePressed]} accessibilityRole="button">
                <Text style={styles.failureButtonText}>{t("chat.takeover.action")}</Text>
              </Pressable>
            )}
          </View>
          </GlassPanel>
        ) : failed !== null && failure !== null ? (
          <GlassPanel target={transcriptGlass} radius={radius.xl} style={styles.card}>
          <View style={styles.failure}>
            <WarningGlyph size={20} color={colors.warn} />
            <Text style={styles.failureTitle}>{failed.title}</Text>
            {failed.body !== undefined ? (
                    <Text style={styles.failureBody}>{failed.body}</Text>
                  ) : null}
            <View style={styles.failureCode}>
              <Text style={styles.failureCodeText} selectable>
                {failure.status} · {failure.error}
              </Text>
            </View>
            <Pressable onPress={retry} style={({ pressed }) => [styles.failureButton, pressed && styles.titlePressed]} accessibilityRole="button">
              <Text style={styles.failureButtonText}>{t("common.tryAgain")}</Text>
            </Pressable>
          </View>
          </GlassPanel>
        ) : null}
        </View>

        {/* The composer floats over the transcript's end, in pieces of glass; the transcript runs on under it. */}
        <View pointerEvents="box-none" style={[styles.dock, { paddingBottom: DOCK_GAP + insets.bottom }]} onLayout={(event) => setBottomH(event.nativeEvent.layout.height)}>
        {todoProgress(todos).total > 0 ? (
          <GlassPanel target={transcriptGlass} radius={18}>
            <TodoPanel phases={todos} />
          </GlassPanel>
        ) : null}

        <Composer
          draftKey={draftKey}
          attachments={attachments}
          onRemoveAttachment={removeAttachment}
          onAttach={attach}
          canAttach={features.includes("prompt-images")}
          canFiles={canSendFiles}
          streaming={streaming}
          connected={connected}
          offline={status === "offline"}
          readOnly={failure !== null}
          onSend={send}
          onStop={abort}
          model={model}
          level={level}
          contextPercent={contextPercent}
          queued={queuedElsewhere}
          onModel={openPicker}
          inputRef={composerInput}
          glass={transcriptGlass}
        />
        </View>
        </View>
      </KeyboardAvoidingView>

      {approval !== null && !approvalHidden ? (
          <ApprovalSheet
            key={`${approval.id}:${approval.receivedAt ?? ""}`}
            request={approval} onAnswer={answer}
            onDismiss={() => {
              if (approvalsRef.current[0]?.id === approval.id)
                setApprovalHidden(true);
            }}
            machine={machineRef.current}
            sessionId={initialSession.id}
            connected={connected}
            busy={approvalSending === approval.id}
            error={approvalError}
            canValidate={features.includes("approval-validation")}
          />
        ) : null}
        {approval !== null && approvalHidden ? (
          <Pressable
            accessibilityRole="button"
            onPress={() => setApprovalHidden(false)}
            style={{
              position: "absolute",
              bottom: 130 + insets.bottom,
              alignSelf: "center",
              backgroundColor: colors.inset,
              padding: 14,
              borderRadius: 12,
            }}
          >
            <Text style={{ color: colors.tint }}>
              {t("approval.waiting")} · {approvals.length}
            </Text>
          </Pressable>
        ) : null}
      <ModelSheet
        visible={picker}
        models={models}
        levels={levels}
        current={state?.model}
        level={level}
        loading={pickerLoading}
        error={pickerError}
        onClose={() => setPicker(false)}
        onSelectModel={selectModel}
        onSelectLevel={selectLevel}
        searchKey={draftKeys.modelSearch(machine.id, initialSession.id)}
      />
      <ConfirmSheet
        visible={confirmTake}
        title={t("chat.takeover.confirmTitle")}
        body={confirmBody(failure?.owner)}
        action={t("chat.takeover.action")}
        danger={failure?.owner?.busy === true}
        onConfirm={takeOver}
        onClose={() => setConfirmTake(false)}
      />
      <Sheet visible={messageAction !== null} title={t("fork.messageTitle")} onClose={() => setMessageAction(null)}>
        <Text style={styles.actionQuote} numberOfLines={4}>
          {messageAction?.text.trim() ?? ""}
        </Text>
        <Text style={styles.actionBody}>{t("fork.messageBody")}</Text>
        {forkError !== null ? (
          <Text style={styles.takeError} selectable>
            {t("fork.failed", { error: forkError })}
          </Text>
        ) : null}
        <Button
          label={t("fork.here")}
          icon={<ForkGlyph size={16} color={colors.accentFg} />}
          busy={forking}
          onPress={() => {
            if (messageAction !== null) forkFrom(messageAction);
          }}
        />
        <Button
          label={t("fork.copy")}
          kind="plain"
          icon={<CopyGlyph size={14} color={colors.fgMuted} />}
          onPress={() => {
            if (messageAction !== null) void Clipboard.setStringAsync(messageAction.text.trim());
            setMessageAction(null);
          }}
        />
      </Sheet>
      <ToolSheet step={openStep} machine={machine} cwd={session.cwd} sessionId={initialSession.id} onClose={() => setStep(null)} />
      <SessionFilesSheet
        visible={filesOpen}
        links={sessionFiles.value}
        loading={sessionFiles.loading}
        error={sessionFiles.error}
        onClose={() => setFilesOpen(false)}
      />
      <SendFlightLayer flight={flight} />
      <SubagentScreen
        machine={machine}
        sessionId={initialSession.id}
        subagent={openSubagent}
        cwd={session.cwd}
        onClose={() => setOpenSubagent(null)}
        renderStep={(inner, close, parent) => (
          <ToolSheet step={inner} machine={machine} cwd={session.cwd} sessionId={initialSession.id} subagentParent={parent} onClose={close} />
        )}
      />
    </View>
    </GalleryProvider>
    </FileLinksContext.Provider>
    </SubagentLinksContext.Provider>
  );
}

const AnimatedPressable = Reanimated.createAnimatedComponent(Pressable);

function keyOf(row: Row): string {
  return row.id;
}

function createStyles(c: Palette) {
  const jump = { position: "absolute", right: 14 } as const;
  const jumpFace = { flexDirection: "row", alignItems: "center", height: JUMP } as const;
  return {
    root: { flex: 1, backgroundColor: c.bg },
    // The list fills the stage under both glass bars; the bars stay in flow at its two ends.
    stage: { flex: 1, justifyContent: "space-between" },
    dock: { paddingHorizontal: DOCK_SIDE, gap: 8 },
    header: { height: 54, flexDirection: "row", alignItems: "center", paddingHorizontal: 12, gap: 8 },
    headerSpacer: { width: GLASS_BUTTON },
    titleWrap: { flex: 1, minWidth: 0 },
    title: { height: GLASS_BUTTON, alignItems: "center", justifyContent: "center", paddingHorizontal: 16, gap: 0 },
    titleRow: { flexDirection: "row", alignItems: "center", gap: 3, maxWidth: "100%" },
    titlePressed: { opacity: 0.6 },
    titleText: { flexShrink: 1, fontFamily: SANS, fontSize: 14.5, lineHeight: 19, fontWeight: "600", letterSpacing: -0.3, color: c.fg, textAlign: "center" },
    subtitleRow: { flexDirection: "row", alignItems: "center", gap: 5, minWidth: 0, maxWidth: "100%" },
    // Small text over glass: muted ink at 500, not the faint 400 the bare page could take.
    subtitle: { flexShrink: 1, fontFamily: SANS, fontSize: 11.5, lineHeight: 15, fontWeight: "500", color: c.fgMuted },

    // Cards under the header (offline, held, failed) float on the transcript as glass.
    card: { marginHorizontal: 12, marginTop: 6 },
    offline: { paddingHorizontal: 16, paddingVertical: 10 },
    offlineText: { fontFamily: SANS, fontSize: 13, lineHeight: 18, color: c.fgMuted },
    list: { paddingTop: 16, paddingBottom: 12 },
    listDim: { opacity: 0.5 },
    // The way back to the newest message: a small floating circle, a pill when it can say how many arrived.
    jump,
    jumpPill: { ...jumpFace, gap: 6, paddingLeft: 12, paddingRight: 15 },
    jumpRound: { ...jumpFace, width: JUMP, justifyContent: "center" },
    jumpText: { fontFamily: SANS, fontSize: 12.5, lineHeight: 16, fontWeight: "500", color: c.fgMuted },

    failure: {
      padding: 16,
      gap: 8,
      borderRadius: radius.xl,
      // A warning's tint over the glass.
      backgroundColor: c.warnSoft,
    },
    failureTitle: { fontFamily: SANS, fontSize: 16, lineHeight: 21, fontWeight: "600", color: c.fg, marginTop: 4 },
    failureBody: { fontFamily: SANS, fontSize: 14, lineHeight: 21, color: c.fgMuted },
    failureCode: { borderRadius: radius.md, backgroundColor: c.inset, borderWidth: StyleSheet.hairlineWidth, borderColor: c.border, padding: 10 },
    failureCodeText: { fontFamily: MONO, fontSize: 11.5, lineHeight: 17, color: c.fgFaint },
    failureButton: {
      alignSelf: "flex-start",
      marginTop: 4,
      height: 38,
      paddingHorizontal: 16,
      borderRadius: radius.md,
      justifyContent: "center",
      backgroundColor: c.fg,
    },
    failureButtonText: { fontFamily: SANS, fontSize: 14, fontWeight: "600", color: c.bg },
    held: { flexDirection: "row", gap: 10, alignItems: "center" },
    heldText: { flex: 1, color: c.fg },
    taking: { flexDirection: "row", gap: 10, alignItems: "center", marginTop: 4, minHeight: 38 },
    takeError: { fontFamily: SANS, fontSize: 13, lineHeight: 19, color: c.err },
    actionQuote: {
      fontFamily: SANS,
      fontSize: 14,
      lineHeight: 20,
      color: c.fg,
      paddingLeft: 10,
      borderLeftWidth: 2,
      borderLeftColor: c.border,
    },
    actionBody: { fontFamily: SANS, fontSize: 13, lineHeight: 19, color: c.fgMuted },
  } as const;
}
