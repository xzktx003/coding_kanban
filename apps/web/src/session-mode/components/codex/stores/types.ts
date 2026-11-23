import type { ServerNotification } from "@session/bindings";
import type { DeltaEvent } from "./eventUtils";
import type { NativeRetryReason } from "@session/utils/nativeRetryReason";
import type {
  Account,
  CommandExecutionStatus,
  Thread,
  ThreadGoal,
  ThreadStatus,
  ThreadTokenUsage,
} from "@session/bindings/v2";

/**
 * Per-thread turn timing, fed by turn/started + turn/completed + error.
 * Ordinary thread/status/changed carries no timestamps and does not own timing.
 * A terminal systemError can end cached progress if turn completion was missed.
 */
export interface TurnTiming {
  turnId: string;
  /** ms since epoch, from turn/started's turn.startedAt (server clock). */
  startedAtMs: number;
  /** Set once the turn completes/fails/is interrupted (turn/completed). */
  durationMs: number | null;
  /** Last known turn status; 'inProgress' while active. */
  status: "inProgress" | "completed" | "interrupted" | "failed";
}

export interface TurnRetryNotice {
  turnId: string;
  message: string;
  additionalDetails: string | null;
  reason?: NativeRetryReason;
}

/** Mutable output for the currently streaming assistant item, separate from retained history. */
export interface StreamingAgentMessage {
  turnId: string;
  itemId: string;
  segments: string[];
  current: string;
  length: number;
  preview?: {
    head: string[];
    tail: string[];
    tailCurrent: string;
  };
}

export interface ThreadsSlice {
  threads: Thread[];
  currentThreadId: string | null;
  currentTurnId: string | null;
  hasAccount: boolean | null;
  /** Logged-in account details, null when signed out or not yet resolved. */
  account: Account | null;
  /** Authoritative workspace routing identity, separate from display email/plan. */
  accountNamespace: string | null;
  activeThreadIds: string[]; // Track resumed/active threads
  inputFocusTrigger: number; // Increment to trigger focus in InputArea
  threadListNextCursor: string | null;

  setCurrentThreadId: (id: string | null) => void;
  setThreads: (threads: Thread[]) => void;
  appendThreads: (threads: Thread[]) => void;
  setThreadListNextCursor: (cursor: string | null) => void;
  setAccount: (account: Account | null, namespace?: string | null) => void;
  triggerInputFocus: () => void;

  // Selectors
  getCurrentThread: () => Thread | null;
}

export interface EventsSlice {
  /** A validated history window or device cache exists; never set by a streamed event. */
  historyLoadedMap: Record<string, boolean>;
  historyLoadingMap: Record<string, boolean>;
  historyErrorMap: Record<string, string | undefined>;
  events: Record<string, ServerNotification[]>; // Events per thread
  /** Live assistant text is rendered independently and committed to events on completion. */
  streamingAgentMessages: Record<string, StreamingAgentMessage>;
  /** Per-thread status derived from thread/status/changed (authoritative) and turn events (fallback) */
  threadStatusMap: Record<string, ThreadStatus>;
  /** Per-thread timing of the most recent turn, see TurnTiming for why this is separate from threadStatusMap. */
  turnTimingMap: Record<string, TurnTiming>;
  /** Command status map: itemId -> CommandExecutionStatus */
  commandStatusMap: Record<string, CommandExecutionStatus>;
  /** Command duration map: itemId -> durationMs, populated on item/completed for commandExecution. */
  commandDurationMap: Record<string, number | null>;
  /** Latest in-memory retry notice for a running turn, separate from the transcript. */
  retryNoticeMap: Record<string, TurnRetryNotice>;
  /** Per-thread token usage from thread/tokenUsage/updated */
  tokenUsageMap: Record<string, ThreadTokenUsage>;
  /** Per-thread goal from thread/goal/updated */
  goalMap: Record<string, ThreadGoal>;
  /** Last completed goal survives thread/goal/cleared for its assistant action badge. */
  completedGoalMap: Record<string, ThreadGoal>;
  /** Explicit runtime/account observations invalidate the visible small-goal read. */
  goalScopeVersion: number;
  /** Whether the goal-tracking button is shown in the composer toolbar. */
  goalEnabled: boolean;

  addEvent: (threadId: string, event: ServerNotification) => void;
  addTranscriptDeltas: (threadId: string, events: DeltaEvent[]) => void;
  setStreamingAgentDeltas: (threadId: string, events: DeltaEvent[]) => void;
  setTokenUsage: (threadId: string, data: ThreadTokenUsage) => void;
  setGoal: (threadId: string, goal: ThreadGoal) => void;
  clearGoal: (threadId: string) => void;
  setGoalEnabled: (goalEnabled: boolean) => void;
}

export interface QueueSlice {
  /** Queue for messages that arrived while thread was busy */
  queuedMessages: Array<{ text: string; images: string[] }>;
  /** Flag to prevent processing multiple queued messages simultaneously */
  isProcessingQueued: boolean;

  queueMessage: (text: string, images: string[]) => void;
  getQueuedMessages: () => Array<{ text: string; images: string[] }>;
  clearQueue: () => void;
  removeQueuedMessage: (index: number) => void;
  processQueue: () => Promise<void>;
  setProcessingQueued: (isProcessing: boolean) => void;
}

export type CodexStore = ThreadsSlice & EventsSlice & QueueSlice;
