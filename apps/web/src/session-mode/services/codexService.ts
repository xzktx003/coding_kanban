import { readNewChatModelConfig, resolveNewChatModelConfig } from "./newChatModelConfig";
import { selectCodexInputTarget } from "@session/components/codex/stores/codexInputTarget";
import {
  readExecutionContext,
  verifyExecutionContext,
} from "@session/features/workspace-execution/state";
import {
  compactCodexTranscript,
  CODEX_TRANSCRIPT_MAX_BYTES,
  CODEX_TRANSCRIPT_MAX_EVENTS,
} from "./codexTranscriptMemoryBudget";
import {
  activeHistoryReadingBudget,
  transcriptBudgetRecoveryCursor,
} from "./sessionMemoryHistory";
import { threadPermissionParameters } from "./threadPermissionProjection";
import { HistoryReadScopeChangedError } from "./HistoryReadScopeChangedError";
import { historyReadConsumer } from "./sharedHistoryRead";
import {
  captureCodexOperationScope,
  isCodexOperationScopeCurrent,
  invalidateCodexOperationScope,
  type CodexOperationScope,
} from "./codexOperationScope";
import { MutationNotStartedError } from "./MutationNotStartedError";
import {
  beginExecution,
  executionIntentId,
  executionScope,
  executionSelection,
  updateExecution,
} from "@session/features/workspace-execution/state";
import { runLocalEnvironment } from "@session/features/workspace-execution/api";
import { isExplicitRequestRejection } from "./apiAdapt/shared";
import {
  captureNativeExecutionScope,
  currentNativeExecutionTiming,
  recordNativeExecutionTiming,
  isNativeExecutionScopeCurrent,
} from "./nativeTurnExecutionProof";
import { usePairingStore } from "../stores/usePairingStore";
import { createThreadGoalState } from "./threadGoalState";
import {
  createGoalCompletionAutoClear,
  installGoalCompletionAutoClear,
  notifyGoalCompletionAutoClear,
} from "./goalCompletionAutoClear";
import {
  threadGoalClearCompleted,
  type ThreadGoalClearCompletedParams,
} from "./apiAdapt/goalCompletion";
import { threadAccess } from "./apiAdapt/codex";
import { clearGoalAnnouncements } from "@session/features/goals/goalTranscript";
import { nativeThreadSettings } from "./nativeThreadSettings";
import {
  codexRuntimeState,
  verifiedTurnDuration,
} from "@session/utils/codexRuntimeState";
import { observeSubagents } from "@session/features/subagents/store";
import {
  isCodexTranscriptDormant,
  needsCodexTranscriptRestore,
  acknowledgeCodexTranscriptRestore,
  isCodexTranscriptVisible,
} from "./codexTranscriptActivity";
import {
  withoutToolTranscriptEvents,
  lightweightThreadForStore,
} from "./codexTranscriptVisibility";
import { clearAsyncQuestions } from "../features/async-questions/store";
import type {
  Thread,
  ThreadForkParams,
  ThreadGoalClearParams,
  ThreadGoalGetParams,
  ThreadGoalSetParams,
  ThreadListParams,
  ThreadResumeParams,
  ThreadRollbackParams,
  ThreadStartParams,
  TurnStartParams,
  UserInput,
} from "@session/bindings/v2";
import {
  useCodexStore,
  useConfigStore,
} from "@session/components/codex/stores";
import { useWorkspaceStore } from "@session/stores";
import { useSettingsStore } from "@session/stores/settings";
import { convertThreadHistoryToEvents } from "@session/utils/threadHistoryConverter";
import { mergeThreadHistory } from "@session/utils/mergeThreadHistory";
import {
  clearDeliveryEchoes,
  acknowledgeDeliveryEchoes,
  deliveredClientIds,
} from "@session/stores/useCodexDeliveryStore";
import { clearSteeringEchoes } from "@session/stores/useCodexSteeringStore";
import { revealNewQuestion } from "@session/features/async-questions/arrival";
import {
  enqueueSessionRead,
  promoteSessionRead,
  readWithDeadline,
  type SessionReadPriority,
} from "./sessionReadQueue";
import { mergeHistoryPage } from "./sessionHistoryPages";
import {
  setSessionChecking,
  useSessionSyncStore,
} from "../stores/useSessionSyncStore";
import {
  cachedTranscriptBaselines,
  invalidateTranscriptCache,
} from "./sessionCacheState";
import { clearTrimmedHistoryAnchor } from "./sessionTranscriptBudget";
import {
  getThreadModelSettings,
  captureThreadModelRead,
  captureThreadModelSelection,
  flushThreadModelSettings,
  setThreadModelRuntimeScope,
  hydrateThreadModel,
} from "@session/stores/useThreadModelStore";
import {
  threadStart as apiThreadStart,
  listThreads,
  threadFork,
  threadGoalClear,
  threadGoalGet,
  threadGoalSet,
  threadRead,
  threadMetadata,
  threadRollback,
  turnInterrupt,
  turnStart,
  turnSteer,
} from "./apiAdapt/codex";
import { gitCreateWorktree } from "./apiAdapt/git";
import { skillList } from "./apiAdapt/skills";
import { threadCompactStart } from "./apiAdapt/threadOps";

const unknownGoalMutations: Set<string> =
  import.meta.hot?.data?.unknownGoalMutations ?? new Set();
const goalState = createThreadGoalState(
  {
    read: (threadId, options) =>
      threadGoalGet({ threadId }, { ...options, suppressToast: true }),
    set: (params, options) => threadGoalSet(params, options),
    clear: (params, options) => threadGoalClear(params, options),
    clearCompleted: (params, options) =>
      threadGoalClearCompleted(params, options),
    current: (threadId) => useCodexStore.getState().goalMap[threadId],
    apply: (threadId, goal) => {
      if (goal) useCodexStore.getState().setGoal(threadId, goal);
      else useCodexStore.getState().clearGoal(threadId);
      if (goal?.status === "complete")
        queueMicrotask(() => void notifyGoalCompletionAutoClear(threadId));
    },
  },
  unknownGoalMutations,
);

const resolveThreadCwd = (threadId: string): string | null => {
  const { threads } = useCodexStore.getState();
  const item = threads.find((thread) => thread.id === threadId);
  if (!item) {
    return null;
  }
  const cwd = item.cwd?.trim();
  return cwd ? cwd : null;
};

/** Build the agents config fragment to inject into thread config params. */
const buildAgentsConfigFragment = (): Record<string, unknown> => {
  const { agentsMaxThreads, agentsMaxDepth } = useSettingsStore.getState();
  return {
    "features.multi_agents": true,
    "agents.max_threads": agentsMaxThreads,
    "agents.max_depth": agentsMaxDepth,
  };
};

/** Build UserInput[] from text + image paths, ensuring at least one entry. */
const buildUserInputs = (input: string, images: string[] = []): UserInput[] => {
  const userInputs: UserInput[] = [];

  if (input.trim()) {
    userInputs.push({ type: "text", text: input, text_elements: [] });
  }

  for (const imagePath of images) {
    userInputs.push({ type: "localImage", path: imagePath });
  }

  // If both are empty, send an empty text input as a fallback.
  if (userInputs.length === 0) {
    userInputs.push({ type: "text", text: "", text_elements: [] });
  }

  return userInputs;
};

const getThreadPreviewFromInput = (userInputs: UserInput[]): string => {
  for (const item of userInputs) {
    if (item.type !== "text") {
      continue;
    }
    const text = item.text.trim();
    if (text) {
      return text;
    }
  }
  return "";
};

/** Synchronizes thread data to the Zustand store with consistent logic */
const syncThreadToStore = (
  threadId: string,
  thread: Thread,
  historicalEvents: any[],
  options: {
    resetCurrentTurnId?: boolean;
    activate?: boolean;
    force?: boolean;
  } = {},
) => {
  const { resetCurrentTurnId = false, activate = true } = options;
  const {
    activeThreadIds,
    events,
    threads,
    inputFocusTrigger,
    threadStatusMap,
    turnTimingMap,
  } = useCodexStore.getState();
  const lastTurn = thread.turns.at(-1);
  const previous = turnTimingMap[threadId];
  const preserve =
    !options.force &&
    previous &&
    lastTurn &&
    ((previous.turnId === lastTurn.id &&
      previous.status !== "inProgress" &&
      lastTurn.status === "inProgress") ||
      (previous.turnId !== lastTurn.id &&
        typeof lastTurn.startedAt === "number" &&
        previous.startedAtMs > lastTurn.startedAt * 1000));
  const timing = preserve
    ? previous
    : lastTurn
      ? {
          turnId: lastTurn.id,
          startedAtMs:
            typeof lastTurn.startedAt === "number"
              ? lastTurn.startedAt * 1000
              : previous?.turnId === lastTurn.id
                ? previous.startedAtMs
                : 0,
          durationMs: verifiedTurnDuration(
            lastTurn.durationMs,
            previous?.turnId === lastTurn.id ? previous.durationMs : undefined,
          ),
          status: lastTurn.status,
        }
      : undefined;
  // Operational subagent discovery must precede the chat-only projection.
  // Do not retain command/output events just to feed the independent panel.
  for (const turn of thread.turns)
    for (const item of turn.items)
      if (
        item.type === "collabAgentToolCall" ||
        item.type === "subAgentActivity"
      )
        observeSubagents({
          method: "item/completed",
          params: {
            threadId,
            turnId: turn.id,
            item,
            completedAtMs: 0,
          },
        });
  const lightweightThread = lightweightThreadForStore(thread);

  return {
    ...(activate
      ? { currentThreadId: threadId, inputFocusTrigger: inputFocusTrigger + 1 }
      : {}),
    activeThreadIds: activeThreadIds.includes(threadId)
      ? activeThreadIds
      : [...activeThreadIds, threadId],
    threads: threads.some((t) => t.id === threadId)
      ? threads.map((t) => (t.id === threadId ? lightweightThread : t))
      : [lightweightThread, ...threads],
    events: isCodexTranscriptDormant(threadId)
      ? events
      : {
          ...events,
          [threadId]: withoutToolTranscriptEvents(historicalEvents),
        },
    historyLoadedMap: {
      ...useCodexStore.getState().historyLoadedMap,
      [threadId]: true,
    },
    ...(!preserve && thread.status
      ? { threadStatusMap: { ...threadStatusMap, [threadId]: thread.status } }
      : {}),
    ...(timing
      ? { turnTimingMap: { ...turnTimingMap, [threadId]: timing } }
      : {}),
    ...(activate
      ? {
          currentTurnId:
            !resetCurrentTurnId && timing?.status === "inProgress"
              ? timing.turnId
              : null,
        }
      : {}),
  };
};

/** Shared logic for thread fork/rollback: sync the updated thread to the store and return it. */
const applyThreadMutation = (
  set: typeof useCodexStore.setState,
  threadId: string,
  thread: Thread,
  activate = true,
): Thread => {
  const historicalEvents = convertThreadHistoryToEvents(thread);
  set({
    ...syncThreadToStore(threadId, thread, historicalEvents, {
      resetCurrentTurnId: true,
      activate,
    }),
  });
  return thread;
};

const pendingThreadRollbacks = new Map<
  string,
  { boundary: string; promise: Promise<Thread> }
>();
let runtimeEpoch = 0;
let historyReadSerial = 0;
function invalidateThreadSettingsScope() {
  invalidateCodexOperationScope();
  setThreadModelRuntimeScope(String(captureCodexOperationScope().revision));
}
/** Capture a new chat's destination and configuration before local async preparation. */
function captureThreadStart() {
  const {
    model,
    modelProvider,
    modelSelectionMode,
    approvalPolicy,
    approvalsReviewer,
    sandbox,
    permissions,
    reasoningEffort,
    serviceTier,
    collaborationMode,
    webSearchRequest,
    threadCwdMode,
  } = useConfigStore.getState();
  const cwd = useWorkspaceStore.getState().cwd;
  return {
    executionIntent: executionIntentId(),
    executionScope: executionScope(),
    executionSelection: structuredClone(
      executionSelection(cwd),
    ),
    epoch: runtimeEpoch,
    scope: captureCodexOperationScope(),
    cwd,
    config: structuredClone({
      model,
      modelProvider,
      modelSelectionMode,
      approvalPolicy,
      approvalsReviewer,
      sandbox,
      permissions,
      reasoningEffort,
      serviceTier,
      collaborationMode,
      webSearchRequest,
      threadCwdMode,
    }),
    modelConfigRead:
      modelSelectionMode === "follow-config" && cwd
        ? readNewChatModelConfig(cwd).then(
            (value) => ({ value }),
            (error) => ({ error }),
          )
        : null,
    agentsConfig: structuredClone(buildAgentsConfigFragment()),
  };
}
let goalCompletionRuntimeEpoch: number =
  import.meta.hot?.data?.goalCompletionRuntimeEpoch ?? 0;
const goalCompletionAttempts: Map<string, number> =
  import.meta.hot?.data?.goalCompletionAttempts ?? new Map();
let goalCompletionAuthorityKnown: boolean =
  import.meta.hot?.data?.goalCompletionAuthorityKnown ??
  useCodexStore.getState().hasAccount !== null;
const goalCompletionAutoClear = createGoalCompletionAutoClear(
  {
    current: (threadId) => useCodexStore.getState().goalMap[threadId],
    scope: () => {
      const state = useCodexStore.getState();
      return JSON.stringify([
        goalCompletionRuntimeEpoch,
        state.accountNamespace,
        state.hasAccount,
        state.account?.type,
      ]);
    },
    canAttempt: (threadId) => {
      const state = useCodexStore.getState();
      const status =
        state.threadStatusMap[threadId] ??
        state.threads.find((thread) => thread.id === threadId)?.status;
      return (
        goalCompletionAuthorityKnown &&
        status?.type === "idle" &&
        !codexRuntimeState(state, threadId).running &&
        !goalState.isMutating(threadId) &&
        !goalState.isOutcomeUnknown(threadId)
      );
    },
    // Read the raw ownership response so a missing/invalid generation cannot be
    // normalized to an apparently authoritative zero by a UI status adapter.
    access: (threadId, signal) =>
      readWithDeadline(
        (accessSignal) => threadAccess(threadId, false, accessSignal),
        4000,
        signal,
      ),
    clear: (params) => goalState.clearCompleted(params),
  },
  goalCompletionAttempts,
);

function resetThreadGoalScope(clearViews = true) {
  goalState.reset();
  goalCompletionAutoClear.reset();
  clearGoalAnnouncements();
  if (clearViews)
    useCodexStore.setState((state) => ({
      goalMap: {},
      completedGoalMap: {},
      goalScopeVersion: state.goalScopeVersion + 1,
    }));
}
const stopGoalCompletionAutoClear = installGoalCompletionAutoClear({
  observe: (threadId) => goalCompletionAutoClear.observe(threadId),
  reset: () => {
    // A same-valued notification revokes pending authority, but says nothing
    // about whether the last read-only goal belongs to a different account.
    goalCompletionAuthorityKnown = false;
    invalidateThreadSettingsScope();
    goalState.cancel();
    goalCompletionAutoClear.cancel();
    clearGoalAnnouncements();
  },
  confirm: () => {
    goalCompletionAuthorityKnown = useCodexStore.getState().hasAccount !== null;
    if (goalCompletionAuthorityKnown)
      useCodexStore.setState((state) => ({
        goalScopeVersion: state.goalScopeVersion + 1,
      }));
  },
});
const stopGoalAccountScope = useCodexStore.subscribe((state, previous) => {
  if (
    state.accountNamespace !== previous.accountNamespace ||
    state.hasAccount !== previous.hasAccount ||
    state.account?.type !== previous.account?.type
  ) {
    goalCompletionAuthorityKnown = state.hasAccount !== null;
    invalidateThreadSettingsScope();
    resetThreadGoalScope();
  }
});
if (import.meta.hot)
  import.meta.hot.dispose((data) => {
    invalidateCodexOperationScope();
    data.goalCompletionRuntimeEpoch = goalCompletionRuntimeEpoch;
    data.goalCompletionAttempts = goalCompletionAttempts;
    data.goalCompletionAuthorityKnown = goalCompletionAuthorityKnown;
    data.unknownGoalMutations = unknownGoalMutations;
    stopGoalCompletionAutoClear();
    stopGoalAccountScope();
    goalCompletionAutoClear.cancel();
    goalState.cancel();
  });
const pendingThreadResumes = new Map<
  string,
  {
    promise: Promise<void>;
    scope: CodexOperationScope;
    isSourceCurrent: () => boolean;
    identity: string;
    promote: () => void;
    consume: (signal?: AbortSignal) => Promise<void>;
  }
>();

// The shared promise always reports a discarded snapshot. Each consumer wraps
// it separately: UI navigation keeps its silent-cancellation contract, while
// the followed-history scheduler must not count cancellation as a completed read.
async function consumeHistoryRead(
  promise: Promise<void>,
  reportScopeChanges = false,
) {
  try {
    await promise;
  } catch (error) {
    if (!reportScopeChanges && error instanceof HistoryReadScopeChangedError)
      return;
    throw error;
  }
}
const resumeVersions = new Map<string, symbol>();
const earlierReadVersions = new Map<string, symbol>();
const historyControllers = new Map<string, AbortController>();

/** A bounded read's source is fixed even before the new account probe returns. */
function captureCodexReadSource() {
  const scope = captureNativeExecutionScope();
  const controller = new AbortController();
  let revoked = false;
  let unsubscribe: (() => void) | undefined;
  const isCurrent = () => !revoked && isNativeExecutionScopeCurrent(scope);
  const release = () => {
    unsubscribe?.();
    unsubscribe = undefined;
  };
  const cancel = () => {
    revoked = true;
    release();
    controller.abort(new HistoryReadScopeChangedError());
  };
  unsubscribe = usePairingStore.subscribe(() => {
    // Latch A -> B -> A, rather than accepting the old response at A again.
    if (!isCurrent()) cancel();
  });
  return { scope, controller, isCurrent, cancel, release };
}
const metadataReads = new Map<
  string,
  ReturnType<typeof captureCodexReadSource>
>();
let metadataReadSerial = 0;
let latestThreadListRead: ReturnType<typeof captureCodexReadSource> | undefined;

export function cancelCodexHistoryRead(threadId: string) {
  resumeVersions.delete(threadId);
  pendingThreadResumes.delete(threadId);
  const controller = historyControllers.get(threadId);
  if (controller) {
    historyControllers.delete(threadId);
    controller.abort();
  }
  if (useSessionSyncStore.getState().checking[threadId])
    setSessionChecking(threadId, false);
  useCodexStore.setState((state) =>
    state.historyLoadingMap[threadId]
      ? {
          historyLoadingMap: {
            ...state.historyLoadingMap,
            [threadId]: false,
          },
        }
      : state,
  );
}

function readInitialThreadMetadata(threadId: string) {
  const existing = metadataReads.get(threadId);
  if (getThreadModelSettings(threadId).model || existing?.isCurrent()) return;
  existing?.cancel();
  const read = captureCodexReadSource();
  metadataReads.set(threadId, read);
  const epoch = runtimeEpoch,
    readToken = captureThreadModelRead(threadId);
  const isCurrent = () =>
    runtimeEpoch === epoch &&
    metadataReads.get(threadId) === read &&
    read.isCurrent();
  // The bounded metadata endpoint never includes history or attaches a writer.
  // Do not append a second full transcript to every recent-page warm read.
  void enqueueSessionRead(
    "history",
    `metadata:${epoch}:${read.scope.operation.revision}:${++metadataReadSerial}:${threadId}`,
    () => {
      // A queued A demand must not issue its transport after switching to B.
      if (!isCurrent()) throw new HistoryReadScopeChangedError();
      return readWithDeadline(
        (signal) => threadMetadata(threadId, { signal, suppressToast: true }),
        15000,
        read.controller.signal,
      );
    },
    read.controller.signal,
  )
    .then((response) => {
      if (!isCurrent()) return;
      const settings = response.thread as Thread & {
        model?: string;
        reasoningEffort?: ReturnType<
          typeof getThreadModelSettings
        >["reasoningEffort"];
      };
      hydrateThreadModel(threadId, nativeThreadSettings(response, settings), {
        readToken,
        modelChangeBaseline: true,
      });
      useCodexStore.setState((s) => {
        if (!isCurrent()) return s;
        const existing = s.threads.find((t) => t.id === threadId);
        if (!existing) return s;
        const merged = {
          ...existing,
          ...settings,
          turns: existing.turns,
          status: existing.status,
        };
        const changed = Object.keys(settings).some(
          (key) =>
            !["turns", "status"].includes(key) &&
            JSON.stringify(existing[key as keyof Thread]) !==
              JSON.stringify(settings[key as keyof Thread]),
        );
        return changed
          ? { threads: s.threads.map((t) => (t.id === threadId ? merged : t)) }
          : s;
      });
    })
    .catch(() => {
      if (metadataReads.get(threadId) === read) metadataReads.delete(threadId);
    })
    .finally(read.release);
}
/** Invalidate responses from the previous runtime without touching drafts or history. */
export function resetCodexRuntimeState() {
  runtimeEpoch++;
  invalidateThreadSettingsScope();
  goalCompletionRuntimeEpoch++;
  goalCompletionAuthorityKnown = false;
  resetThreadGoalScope(false);
  pendingThreadResumes.clear();
  resumeVersions.clear();
  earlierReadVersions.clear();
  for (const controller of historyControllers.values()) controller.abort();
  historyControllers.clear();
  for (const read of metadataReads.values()) read.cancel();
  metadataReads.clear();
  latestThreadListRead?.cancel();
  latestThreadListRead = undefined;
  useSessionSyncStore.setState({
    checking: {},
    recovering: {},
    earlierLoading: {},
  });
  useCodexStore.setState((state) => ({
    activeThreadIds: [],
    streamingAgentMessages: {},
    currentTurnId: null,
    threadStatusMap: {},
    turnTimingMap: {},
    threads: state.threads.map((thread) => ({
      ...thread,
      status: { type: "notLoaded" as const },
    })),
    historyLoadedMap: {},
    historyLoadingMap: {},
    historyErrorMap: {},
    retryNoticeMap: {},
    goalMap: {},
    completedGoalMap: {},
    goalScopeVersion: state.goalScopeVersion + 1,
  }));
}

export const codexService = {
  /** A newly visible pane promotes its existing read without adding a consumer. */
  promoteThreadHistoryRead(threadId: string) {
    const pending = pendingThreadResumes.get(threadId);
    if (pending && pending.isSourceCurrent()) pending.promote();
  },
  async loadThreads(
    cwd: string | null,
    archived: boolean = false,
    sortKey: "created_at" | "updated_at" = "updated_at",
  ) {
    const epoch = runtimeEpoch;
    latestThreadListRead?.cancel();
    const read = captureCodexReadSource();
    latestThreadListRead = read;
    const isCurrent = () =>
      epoch === runtimeEpoch &&
      latestThreadListRead === read &&
      read.isCurrent();
    try {
      const params: ThreadListParams = {
        cursor: null,
        limit: 20,
        modelProviders: [], // null selects the native default provider only.
        archived,
        sortKey,
        cwd,
        useStateDbOnly: true,
      };
      const response = await readWithDeadline(
        (signal) => {
          if (!isCurrent()) throw new HistoryReadScopeChangedError();
          return listThreads(params, { signal });
        },
        15000,
        read.controller.signal,
      );
      if (!isCurrent()) return;
      const workingDirThreads = response.data;
      const nextCursor = response.nextCursor ?? null;
      const { setThreads, setThreadListNextCursor } = useCodexStore.getState();
      setThreads(workingDirThreads);
      if (isCurrent()) setThreadListNextCursor(nextCursor);
    } catch (error: unknown) {
      if (!isCurrent()) return;
      console.error("[CodexService] Failed to load threads:", error);
      useCodexStore.getState().setThreadListNextCursor(null);
      if (isCurrent()) useCodexStore.getState().setThreads([]);
    } finally {
      read.release();
      if (latestThreadListRead === read) latestThreadListRead = undefined;
    }
  },
  async setCurrentThread(threadId: string | null) {
    // Cached histories switch immediately. Missing histories load read-only;
    // only execution operations acquire a native thread instance.
    try {
      const { cached, active } = selectCodexInputTarget(threadId);
      if (!threadId) return;
      if (cached) {
        if (!active) {
          // A passive cached transcript stays immediately usable while its
          // exact owner is verified through the existing read-only channel.
          void codexService
            .loadThreadHistory(threadId, undefined, {
              recent: true,
              background: true,
            })
            .catch(() => {});
        }
      } else
        await codexService.loadThreadHistory(threadId, undefined, {
          recent: true,
        });
    } catch (error: unknown) {
      if (
        error instanceof HistoryReadScopeChangedError ||
        (error !== null &&
          typeof error === "object" &&
          "name" in error &&
          error.name === "AbortError")
      )
        return;
      console.error("[CodexService] setCurrentThread error:", error);
      throw error;
    }
  },
  captureThreadStart,
  async threadStart(options?: {
    shouldActivate?: () => boolean;
    captured?: ReturnType<typeof captureThreadStart>;
  }) {
    const set = useCodexStore.setState;
    const captured = options?.captured ?? captureThreadStart();
    const epoch = captured.epoch;
    let executionStarted = false;
    let executionPhase: "preparing" | "worktree" | "setup" | "native" =
      "preparing";
    try {
      if (
        epoch !== runtimeEpoch ||
        !isCodexOperationScopeCurrent(captured.scope)
      )
        throw new Error(
          "连接目标已切换，尚未创建会话；草稿已保留，请核对原连接后重试。",
        );
      const modelConfigResult = captured.modelConfigRead ? await captured.modelConfigRead : null;
      if (modelConfigResult && "error" in modelConfigResult) throw new MutationNotStartedError(modelConfigResult.error instanceof Error ? modelConfigResult.error.message : "无法核实模型配置");
      const selectedConfig = modelConfigResult && "value" in modelConfigResult
        ? resolveNewChatModelConfig(captured.config, modelConfigResult.value)
        : captured.config;
      const {
        model,
        modelProvider,
        approvalPolicy,
        approvalsReviewer,
        sandbox,
        permissions,
        reasoningEffort,
        serviceTier,
        collaborationMode,
        webSearchRequest,
        threadCwdMode,
      } = selectedConfig;
      const { cwd } = captured;
      if (!cwd) throw new MutationNotStartedError("请先选择项目目录。");
      const executionContext = await readExecutionContext();
      if (
        epoch !== runtimeEpoch ||
        !isCodexOperationScopeCurrent(captured.scope)
      )
        throw new MutationNotStartedError("连接或账号已变化，尚未创建会话。");
      beginExecution({
        id: captured.executionIntent,
        scope: executionContext.domain,
        root: cwd,
        kind: "start",
        preparation: {
          mode: threadCwdMode,
          environmentId: captured.executionSelection.environmentId,
          environmentVersion: captured.executionSelection.environmentVersion,
        },
      });
      executionStarted = true;
      let threadCwd = cwd;
      if (threadCwdMode === "worktree" && cwd) {
        executionPhase = "worktree";
        updateExecution(captured.executionIntent, { phase: "worktree" });
        const prepared = await readWithDeadline(async (signal) => {
          const result = await gitCreateWorktree(
            cwd,
            captured.executionIntent,
            {
              signal,
              ...(captured.executionSelection.baseBranch
                ? { baseBranch: captured.executionSelection.baseBranch }
                : {}),
            },
          );
          if (signal.aborted) throw signal.reason;
          return result;
        }, 60_000);
        if (
          epoch !== runtimeEpoch ||
          !isCodexOperationScopeCurrent(captured.scope)
        ) {
          throw new Error(
            "连接目标已切换，创建结果未确认，请先核对原连接的会话列表及工作区状态。",
          );
        }
        threadCwd = prepared.worktree_path;
        updateExecution(captured.executionIntent, { cwd: threadCwd });
      }
      if (captured.executionSelection.environmentId) {
        if (!captured.executionSelection.runSetup)
          throw new MutationNotStartedError("请先在工作环境中确认设置命令。");
        executionPhase = "setup";
        updateExecution(captured.executionIntent, {
          phase: "setup",
          cwd: threadCwd,
        });
        const setup = await readWithDeadline(
          (signal) =>
            runLocalEnvironment(
              cwd,
              {
                cwd: threadCwd,
                id: captured.executionSelection.environmentId,
                version: captured.executionSelection.environmentVersion,
                intentId: captured.executionIntent,
                confirmed: true,
              },
              signal,
            ),
          65_000,
        );
        if (setup.status !== "completed")
          throw new Error(
            `环境设置${setup.status === "unknown" ? "结果未知" : "失败"}，请核对工作目录；不会自动重复执行。`,
          );
      }
      if (
        epoch !== runtimeEpoch ||
        !isCodexOperationScopeCurrent(captured.scope)
      )
        throw new MutationNotStartedError(
          "连接或账号已变化，已准备的目录保留，请先核对原连接。",
        );
      const params: ThreadStartParams = {
        model: model || null,
        modelProvider,
        serviceTier,
        cwd: threadCwd,
        ...(permissions
          ? { permissions }
          : { approvalPolicy, approvalsReviewer, sandbox }),
        baseInstructions: null,
        developerInstructions: null,
        config: {
          // Scoped to this thread: exposes native clarification questions in
          // default mode without changing the user's CLI feature settings.
          "features.default_mode_request_user_input": true,
          model_reasoning_effort: reasoningEffort,
          show_raw_agent_reasoning: false,
          model_reasoning_summary: "auto",
          web_search_request: webSearchRequest,
          view_image_tool: true,
          // Inject user-configured multi-agent limits.
          ...captured.agentsConfig,
        },
      };
      await verifyExecutionContext(executionContext);
      executionPhase = "native";
      updateExecution(captured.executionIntent, {
        phase: "native",
        cwd: threadCwd,
      });
      const response = await readWithDeadline(async (signal) => {
        const result = await apiThreadStart(params, {
          signal,
          expectedScope: executionContext.scopeToken,
        });
        // A late response cannot activate a thread or hydrate its model settings.
        if (signal.aborted) throw signal.reason;
        return result;
      }, 30_000);
      if (
        epoch !== runtimeEpoch ||
        !isCodexOperationScopeCurrent(captured.scope)
      ) {
        throw new Error(
          "连接目标已切换，创建结果未确认，请先核对原连接的会话列表及工作区状态。",
        );
      }
      const thread = response.thread;
      if (thread.cwd.replace(/\/$/, "") !== threadCwd.replace(/\/$/, "")) {
        updateExecution(captured.executionIntent, {
          phase: "unknown",
          threadId: thread.id,
          error: "原生工作目录不匹配",
        });
        throw new Error(
          `已创建会话 ${thread.id} 的工作目录不匹配，请核对；不会登记或重复创建。`,
        );
      }
      updateExecution(captured.executionIntent, {
        phase: "completed",
        cwd: thread.cwd,
        threadId: thread.id,
      });
      hydrateThreadModel(
        thread.id,
        nativeThreadSettings(response, {
          model,
          modelProvider,
          reasoningEffort,
          serviceTier,
          approvalPolicy,
          approvalsReviewer,
          sandbox,
          permissions,
          webSearchRequest,
          collaborationMode,
        }),
      );

      set({
        ...syncThreadToStore(thread.id, thread, [], {
          activate: options?.shouldActivate?.() ?? true,
        }),
      });

      console.log("[CodexService] threadStart completed successfully");
      return thread;
    } catch (error: unknown) {
      if (executionStarted)
        updateExecution(captured.executionIntent, {
          phase:
            error instanceof MutationNotStartedError ||
            isExplicitRequestRejection(error)
              ? "failed"
              : executionPhase === "preparing"
                ? "failed"
                : "unknown",
          error:
            error instanceof Error
              ? error.message.slice(0, 1000)
              : String(error).slice(0, 1000),
        });
      console.error("[CodexService] threadStart error:", error);
      if (error instanceof DOMException && error.name === "TimeoutError") {
        throw new Error(
          "创建会话结果未确认，请先核对会话列表及工作区状态；不会自动重发。",
        );
      }
      throw error;
    }
  },
  /** @deprecated Use loadThreadHistory. This alias is read-only too. */
  async threadResume(
    threadId: string,
    overrides?: Omit<ThreadResumeParams, "threadId">,
    options?: { background?: boolean },
  ) {
    return codexService.loadThreadHistory(threadId, overrides, options);
  },
  async loadThreadHistory(
    threadId: string,
    overrides?: Omit<ThreadResumeParams, "threadId">,
    options?: {
      background?: boolean;
      recent?: boolean;
      priority?: SessionReadPriority;
      signal?: AbortSignal;
      cursor?: string;
      /** Seeking a search hit must not move the contiguous older-history boundary. */
      preserveEarlierCursor?: boolean;
      afterTurnId?: string;
      /** Internal scheduler only: a revoked snapshot must leave its revision pending. */
      reportScopeChanges?: boolean;
    },
  ) {
    if (options?.signal?.aborted) throw options.signal.reason;
    const scope = captureCodexOperationScope();
    const nativeScope = captureNativeExecutionScope();
    let sourceRevoked = false;
    const isReadSourceCurrent = () =>
      !sourceRevoked && isNativeExecutionScopeCurrent(nativeScope);
    // Recovery follows existing event-driven history reads; it never adds a
    // transcript poll or acquires a native execution instance.
    if (!options?.cursor) void goalState.read(threadId).catch(() => undefined);
    const restoringEvicted = needsCodexTranscriptRestore(threadId);
    const latestTurnId =
      useCodexStore.getState().turnTimingMap[threadId]?.turnId;
    const readParams = {
      threadId,
      ...(options?.recent
        ? {
            recent: true,
            ...(options.cursor
              ? { cursor: options.cursor }
              : options.afterTurnId
                ? { afterTurnId: options.afterTurnId }
                : !restoringEvicted && latestTurnId
                  ? { afterTurnId: latestTurnId }
                  : {}),
          }
        : {}),
    };
    const readIdentity = JSON.stringify({
      params: readParams,
      preserveEarlierCursor: !!options?.preserveEarlierCursor,
    });
    while (!overrides) {
      const precedingRead = pendingThreadResumes.get(threadId);
      if (!precedingRead || !precedingRead.isSourceCurrent()) break;
      if (
        options?.priority === "interactive" ||
        !options?.background ||
        useCodexStore.getState().currentThreadId === threadId
      )
        precedingRead.promote();
      if (precedingRead.identity === readIdentity)
        return consumeHistoryRead(
          precedingRead.consume(options?.signal),
          options?.reportScopeChanges,
        );
      // Projection, cursor and recovery anchor define a different page. Let the
      // bounded current read settle, then request that page rather than
      // reusing its response, which would silently drop the paging request.
      // Recheck after waiting: another consumer may have admitted that same
      // page in the meantime, and must be shared rather than duplicated.
      await precedingRead.consume(options?.signal).catch(() => undefined);
      if (!isReadSourceCurrent()) {
        if (options?.reportScopeChanges)
          throw new HistoryReadScopeChangedError();
        return;
      }
      if (options?.signal?.aborted)
        throw (
          options.signal.reason ?? new DOMException("Aborted", "AbortError")
        );
    }
    const version = Symbol(threadId);
    resumeVersions.set(threadId, version);
    const controller = new AbortController();
    const stopSourceWatch = usePairingStore.subscribe(() => {
      if (isReadSourceCurrent()) return;
      sourceRevoked = true;
      controller.abort(new HistoryReadScopeChangedError());
    });
    historyControllers.set(threadId, controller);
    const lane = options?.recent ? "recent" : "history";
    // Logical consumers share via pendingThreadResumes only while their full
    // source lifetime matches. A new transport identity never joins an old
    // queue entry, and credentials never enter the queue key or disk journals.
    const readKey = `${runtimeEpoch}:${scope.revision}:${++historyReadSerial}:${readIdentity}`;
    let priority: SessionReadPriority =
      options?.priority ??
      (options?.background &&
      useCodexStore.getState().currentThreadId !== threadId
        ? "background"
        : "interactive");
    const promote = () => {
      priority = "interactive";
      promoteSessionRead(lane, readKey);
    };
    const cached =
      !restoringEvicted &&
      Boolean(useCodexStore.getState().historyLoadedMap[threadId]);
    useCodexStore.setState((state) => {
      // Keep the settled view on screen across background retries. The next
      // accepted response can replace the warning without flashing a loader.
      const previousError = state.historyErrorMap[threadId];
      const error = options?.background ? previousError : undefined;
      const loading = !cached && !error;
      if (
        state.historyLoadingMap[threadId] === loading &&
        previousError === error
      )
        return state;
      return {
        historyLoadingMap: { ...state.historyLoadingMap, [threadId]: loading },
        historyErrorMap: { ...state.historyErrorMap, [threadId]: error },
      };
    });
    setSessionChecking(threadId, true);
    const pending = (async () => {
      if (!isReadSourceCurrent()) throw new HistoryReadScopeChangedError();
      const baseline = useCodexStore.getState();
      const modelReadToken = captureThreadModelRead(threadId);
      const response = await enqueueSessionRead(
        lane,
        readKey,
        () => {
          if (!isReadSourceCurrent()) throw new HistoryReadScopeChangedError();
          return readWithDeadline(
            (signal) =>
              threadRead(readParams, {
                suppressToast: options?.background,
                signal,
                readPriority: priority,
              }),
            // Recent pages use the serialized independent reader: its existing
            // 120s queue/read deadline plus up to 4s owned-process cleanup.
            // A 5s client cutoff abandoned valid pages and fed retry congestion.
            options?.recent ? 125_000 : 15_000,
            controller.signal,
          );
        },
        controller.signal,
        priority,
      );
      if (!isReadSourceCurrent()) throw new HistoryReadScopeChangedError();
      if (resumeVersions.get(threadId) !== version) return;
      const page = "historyPage" in response ? response.historyPage : undefined;
      const existingThread = useCodexStore
        .getState()
        .threads.find((t) => t.id === threadId);
      let thread = {
        ...(existingThread ?? {
          preview: "",
          cwd: "",
          createdAt: 0,
          updatedAt: 0,
          name: null,
          modelProvider: "",
          status: { type: "notLoaded" },
        }),
        ...response.thread,
      } as Thread;
      // An independent history reader can infer interruption when it cannot
      // observe the execution connection. Preserve exact current native turn
      // facts in the projection as well as controls; otherwise refresh briefly
      // renders a false red interruption before metadata repairs it. A genuine
      // idle execution snapshot still admits a real interruption. An already
      // completed/failed exact turn cannot later become interrupted merely by
      // attaching a reader to its persisted history.
      const execution = useCodexStore.getState();
      const knownTiming = currentNativeExecutionTiming(
        threadId,
        execution.turnTimingMap[threadId],
      );
      const preserveOutcome =
        knownTiming &&
        (knownTiming.status === "completed" ||
          knownTiming.status === "failed" ||
          (knownTiming.status === "inProgress" &&
            execution.threadStatusMap[threadId]?.type === "active"));
      if (
        page &&
        !("itemPage" in page && page.itemPage) &&
        preserveOutcome &&
        thread.turns.some(
          (turn) =>
            turn.id === knownTiming.turnId && turn.status === "interrupted",
        )
      )
        thread = {
          ...thread,
          turns: thread.turns.map((turn) =>
            turn.id === knownTiming.turnId && turn.status === "interrupted"
              ? {
                  ...turn,
                  status: knownTiming.status,
                  durationMs:
                    knownTiming.status === "inProgress"
                      ? null
                      : knownTiming.durationMs,
                  completedAt: null,
                }
              : turn,
          ),
        };
      // Recent native versions expose settings on the read-only Thread object.
      // Missing fields keep the existing per-thread choice; CLI changes hydrate
      // only if the user has not changed their selection during this request.
      const settings = thread as typeof thread & {
        model?: string;
        reasoningEffort?: ReturnType<
          typeof getThreadModelSettings
        >["reasoningEffort"];
      };
      hydrateThreadModel(threadId, nativeThreadSettings(response, settings), {
        readToken: modelReadToken,
        notify: !!baseline.historyLoadedMap[threadId],
        modelChangeBaseline: true,
      });
      const itemPage = page && "itemPage" in page && page.itemPage;
      const historicalEvents = convertThreadHistoryToEvents(thread).filter(
        (event) => !itemPage || event.method !== "turn/completed",
      );
      // Receipt acknowledgement must not require a mounted transcript.
      if (isCodexTranscriptDormant(threadId)) {
        const delivered = deliveredClientIds(historicalEvents);
        if (delivered.size) acknowledgeDeliveryEchoes(threadId, [...delivered]);
      }
      const current = useCodexStore.getState();
      const beforeEvents =
        baseline.events[threadId] ??
        cachedTranscriptBaselines.get(threadId) ??
        [];
      const mergedEvents = page
        ? mergeHistoryPage(
            historicalEvents,
            beforeEvents,
            current.events[threadId] ?? [],
            thread.turns.map((t) => t.id),
            page.earlier,
            !!itemPage,
          )
        : mergeThreadHistory(
            historicalEvents,
            beforeEvents,
            current.events[threadId] ?? [],
          );
      // Bound the first publication, not only a later governor pass. A cold
      // transcript can otherwise reach Markdown/DOM before the 250ms timer.
      // An accepted older page already pins its turns for the active reader.
      // Apply that reading budget before publishing so dense pages can advance.
      const historyBudget =
        activeHistoryReadingBudget(threadId, current.currentThreadId) ?? {
          maxBytes: CODEX_TRANSCRIPT_MAX_BYTES,
          targetBytes: CODEX_TRANSCRIPT_MAX_BYTES / 2,
          maxEvents: CODEX_TRANSCRIPT_MAX_EVENTS,
          targetEvents: CODEX_TRANSCRIPT_MAX_EVENTS / 2,
        };
      const bounded = compactCodexTranscript(mergedEvents, {
        ...historyBudget,
        activeTurnId:
          current.turnTimingMap[threadId]?.status === "inProgress"
            ? current.turnTimingMap[threadId].turnId
            : undefined,
      });
      if (bounded.estimatedBytes > historyBudget.maxBytes)
        throw new Error(
          `会话显示数据超过 ${historyBudget.maxBytes / (1024 * 1024)} MiB，已阻止加载以保护页面；请分批查看历史或移除过大的内联附件后重试。`,
        );
      const reconciledEvents = bounded.events;
      const recoveryCursor = transcriptBudgetRecoveryCursor(bounded);
      // A response belongs to its thread even if the user has since selected another.
      const restored = syncThreadToStore(threadId, thread, reconciledEvents, {
        activate: !options?.background && current.currentThreadId === threadId,
      });
      useSessionSyncStore.setState((s) =>
        !recoveryCursor &&
        (options?.preserveEarlierCursor ||
          (page &&
            !restoringEvicted &&
            baseline.historyLoadedMap[threadId] &&
            !("truncated" in page && page.truncated) &&
            !options?.cursor &&
            !options?.afterTurnId &&
            s.cursors[threadId] !== undefined))
          ? s
          : {
              cursors: {
                ...s.cursors,
                [threadId]: recoveryCursor ?? page?.nextCursor ?? null,
              },
            },
      );
      if (options?.afterTurnId && page) clearTrimmedHistoryAnchor(threadId);
      const unchanged =
        page &&
        current.historyLoadedMap[threadId] &&
        reconciledEvents === current.events[threadId] &&
        JSON.stringify(restored.turnTimingMap?.[threadId]) ===
          JSON.stringify(current.turnTimingMap[threadId]);
      const historyErrorMap =
        current.historyErrorMap[threadId] === undefined
          ? current.historyErrorMap
          : { ...current.historyErrorMap, [threadId]: undefined };
      if (!unchanged)
        useCodexStore.setState({
          ...restored,
          historyErrorMap,
          ...(itemPage
            ? {
                turnTimingMap: current.turnTimingMap,
                currentTurnId: current.currentTurnId,
              }
            : {}),
          ...(page ? { threadStatusMap: current.threadStatusMap } : {}),
          ...(!itemPage &&
          options?.background &&
          current.currentThreadId === threadId
            ? {
                currentTurnId:
                  restored.turnTimingMap?.[threadId]?.status === "inProgress"
                    ? restored.turnTimingMap[threadId].turnId
                    : null,
              }
            : {}),
          ...(current.threadStatusMap[threadId] !==
          baseline.threadStatusMap[threadId]
            ? { threadStatusMap: current.threadStatusMap }
            : {}),
          ...(current.turnTimingMap[threadId] !==
          baseline.turnTimingMap[threadId]
            ? {
                turnTimingMap: current.turnTimingMap,
                ...(current.currentThreadId === threadId
                  ? { currentTurnId: current.currentTurnId }
                  : {}),
              }
            : {}),
        });
      else if (historyErrorMap !== current.historyErrorMap)
        useCodexStore.setState({ historyErrorMap });
      // A warm read can discover a question before its delayed SSE event.
      // Cold history and earlier pages stay passive; source IDs and presentation
      // state retain collapse/replay protection in the shared arrival handler.
      if (
        options?.background &&
        options.recent &&
        baseline.historyLoadedMap[threadId] &&
        !options.cursor &&
        !unchanged
      )
        for (const event of historicalEvents)
          revealNewQuestion(event, beforeEvents);
      cachedTranscriptBaselines.delete(threadId);
      acknowledgeCodexTranscriptRestore(threadId);
      if (
        page &&
        (current.currentThreadId === threadId ||
          isCodexTranscriptVisible(threadId))
      )
        readInitialThreadMetadata(threadId);
    })();
    const settled = pending
      .catch((error: unknown) => {
        if (!isReadSourceCurrent()) throw new HistoryReadScopeChangedError();
        if (
          controller.signal.aborted ||
          error instanceof HistoryReadScopeChangedError ||
          (error !== null &&
            typeof error === "object" &&
            "name" in error &&
            error.name === "AbortError")
        )
          throw error;
        if (!isCodexOperationScopeCurrent(scope)) {
          throw new HistoryReadScopeChangedError();
        }
        if (resumeVersions.get(threadId) !== version) return;
        const message = error instanceof Error ? error.message : String(error);
        useCodexStore.setState((state) =>
          state.historyErrorMap[threadId] === message
            ? state
            : {
                historyErrorMap: { ...state.historyErrorMap, [threadId]: message },
              },
        );
        console.error("[CodexService] threadResume error:", error);
        throw error;
      })
      .finally(() => {
        stopSourceWatch();
        if (historyControllers.get(threadId) === controller)
          historyControllers.delete(threadId);
        if (resumeVersions.get(threadId) === version) {
          resumeVersions.delete(threadId);
          useCodexStore.setState((state) =>
            state.historyLoadingMap[threadId] === false
              ? state
              : {
                  historyLoadingMap: {
                    ...state.historyLoadingMap,
                    [threadId]: false,
                  },
                },
          );
          setSessionChecking(threadId, false);
        }
        if (pendingThreadResumes.get(threadId)?.promise === settled)
          pendingThreadResumes.delete(threadId);
      });
    const consume = historyReadConsumer(settled, controller, () => {
      if (pendingThreadResumes.get(threadId)?.promise === settled)
        pendingThreadResumes.delete(threadId);
    });
    if (!overrides)
      pendingThreadResumes.set(threadId, {
        promise: settled,
        scope,
        isSourceCurrent: isReadSourceCurrent,
        identity: readIdentity,
        promote,
        consume,
      });
    return consumeHistoryRead(
      consume(options?.signal),
      options?.reportScopeChanges,
    );
  },
  async loadEarlierHistory(threadId: string) {
    const state = useSessionSyncStore.getState();
    if (
      (!state.trimmedHistoryAnchors[threadId] && !state.cursors[threadId]) ||
      state.earlierLoading[threadId]
    )
      return;
    const scope = captureNativeExecutionScope();
    const version = Symbol(threadId);
    earlierReadVersions.set(threadId, version);
    useSessionSyncStore.setState((s) => ({
      earlierLoading: { ...s.earlierLoading, [threadId]: true },
      earlierErrors: { ...s.earlierErrors, [threadId]: "" },
    }));
    try {
      const precedingRead = pendingThreadResumes.get(threadId);
      if (precedingRead && precedingRead.isSourceCurrent()) {
        precedingRead.promote();
        await precedingRead.consume().catch(() => undefined);
      }
      if (!isNativeExecutionScopeCurrent(scope)) return;
      // A concurrent read can change the recovery anchor or page boundary.
      const latest = useSessionSyncStore.getState();
      const cursor = latest.cursors[threadId];
      const trimmedAnchor = latest.trimmedHistoryAnchors[threadId];
      if (!trimmedAnchor && !cursor) return;
      await codexService.loadThreadHistory(threadId, undefined, {
        background: true,
        recent: true,
        priority: "interactive",
        ...(trimmedAnchor
          ? { afterTurnId: trimmedAnchor }
          : cursor
            ? { cursor }
            : {}),
      });
    } catch (error) {
      if (earlierReadVersions.get(threadId) !== version) return;
      // A revoked snapshot or a cancelled read is not a paging failure: the
      // latched banner would also disable the upward scroll trigger for good.
      if (
        error instanceof HistoryReadScopeChangedError ||
        (error !== null &&
          typeof error === "object" &&
          "name" in error &&
          error.name === "AbortError")
      )
        return;
      useSessionSyncStore.setState((s) => ({
        earlierErrors: {
          ...s.earlierErrors,
          [threadId]: error instanceof Error ? error.message : String(error),
        },
      }));
    } finally {
      // Runtime reset may already have opened a new page for this thread.
      if (earlierReadVersions.get(threadId) === version) {
        earlierReadVersions.delete(threadId);
        useSessionSyncStore.setState((s) => ({
          earlierLoading: { ...s.earlierLoading, [threadId]: false },
        }));
      }
    }
  },
  async threadFork(
    threadId: string,
    boundary: {
      lastTurnId?: string;
      beforeTurnId?: string;
      cwd?: string;
      activate?: boolean;
      expectedScope?: string;
    } = {},
  ) {
    const { lastTurnId, beforeTurnId, cwd } = boundary;
    if (
      cwd !== undefined &&
      (!cwd.startsWith("/") ||
        /[\\\x00-\x1f]/.test(cwd) ||
        cwd.split("/").includes(".."))
    )
      throw new MutationNotStartedError("无效的分支工作目录。");
    if (
      (lastTurnId !== undefined && beforeTurnId !== undefined) ||
      [lastTurnId, beforeTurnId].some(
        (value) =>
          value !== undefined && (!value.trim() || /[\x00-\x1f]/.test(value)),
      )
    )
      throw new MutationNotStartedError("无效或冲突的分支轮次边界。");
    const timing = useCodexStore.getState().turnTimingMap[threadId];
    if (
      lastTurnId &&
      timing?.turnId === lastTurnId &&
      timing.status === "inProgress"
    )
      throw new MutationNotStartedError(
        "不能从尚未结束的轮次创建包含该轮的分支。",
      );
    const set = useCodexStore.setState;
    const scope = captureCodexOperationScope();
    const selectedBeforeFork = useCodexStore.getState().currentThreadId;
    try {
      const params: ThreadForkParams = {
        threadId,
        ...(cwd !== undefined ? { cwd } : {}),
        ...(lastTurnId !== undefined ? { lastTurnId } : {}),
        ...(beforeTurnId !== undefined ? { beforeTurnId } : {}),
        deferGoalContinuation: true,
      };
      const native = await readExecutionContext();
      if (
        !isCodexOperationScopeCurrent(scope) ||
        (boundary.expectedScope && boundary.expectedScope !== native.scopeToken)
      )
        throw new MutationNotStartedError("连接或账号已变化，分支尚未创建。");
      const response = await threadFork(params, {
        expectedScope: native.scopeToken,
      });
      if (!isCodexOperationScopeCurrent(scope))
        throw new Error(
          "连接或账号已变化，分支结果未确认，请核对原连接，勿重复创建分支。",
        );
      if (
        cwd !== undefined &&
        response.thread.cwd.replace(/\/+$/, "") !== cwd.replace(/\/+$/, "")
      )
        throw new Error(
          `分支工作目录与请求不一致，请核对已创建的会话 ${response.thread.id}，勿重复创建。`,
        );
      hydrateThreadModel(
        response.thread.id,
        nativeThreadSettings(response, response.thread),
        { modelChangeBaseline: true },
      );
      return applyThreadMutation(
        set,
        response.thread.id,
        response.thread,
        boundary.activate !== false &&
          lastTurnId === undefined &&
          beforeTurnId === undefined &&
          useCodexStore.getState().currentThreadId === selectedBeforeFork,
      );
    } catch (error: unknown) {
      console.error("[CodexService] threadFork error:", error);
      throw error;
    }
  },
  async threadRollback(
    threadId: string,
    numTurns: number,
    beforeTurnId?: string,
  ) {
    const existing = pendingThreadRollbacks.get(threadId);
    const boundary = beforeTurnId ?? String(numTurns);
    if (existing) {
      if (existing.boundary === boundary) return existing.promise;
      throw new MutationNotStartedError("回滚正在进行，请等待完成后再编辑。");
    }
    const state = useCodexStore.getState();
    if (codexRuntimeState(state, threadId).running) {
      throw new MutationNotStartedError("请先停止当前任务，再回滚编辑消息。");
    }
    if (!Number.isInteger(numTurns) || numTurns < 1)
      throw new MutationNotStartedError("无效的回滚轮数。");
    const pending = (async () => {
      const params: ThreadRollbackParams & { beforeTurnId?: string } = {
        threadId,
        numTurns,
        ...(beforeTurnId ? { beforeTurnId } : {}),
      };
      const response = await threadRollback(params);
      clearAsyncQuestions(threadId);
      clearDeliveryEchoes(threadId);
      clearSteeringEchoes(threadId);
      // A pre-rollback history request must not restore discarded turns later.
      invalidateTranscriptCache(`codex:${threadId}`);
      resumeVersions.delete(threadId);
      cachedTranscriptBaselines.delete(threadId);
      setSessionChecking(threadId, false);
      useSessionSyncStore.setState((s) => ({
        cursors: { ...s.cursors, [threadId]: null },
      }));
      const active = useCodexStore.getState().currentThreadId === threadId;
      useCodexStore.setState(
        syncThreadToStore(
          threadId,
          response.thread,
          convertThreadHistoryToEvents(response.thread),
          { resetCurrentTurnId: active, activate: active, force: true },
        ),
      );
      useCodexStore.setState((state) => {
        const turnTimingMap = { ...state.turnTimingMap };
        const retryNoticeMap = { ...state.retryNoticeMap };
        delete turnTimingMap[threadId];
        delete retryNoticeMap[threadId];
        const lastTurn = response.thread.turns.at(-1);
        if (lastTurn)
          turnTimingMap[threadId] = {
            turnId: lastTurn.id,
            startedAtMs: (lastTurn.startedAt ?? 0) * 1000,
            durationMs: verifiedTurnDuration(lastTurn.durationMs),
            status: lastTurn.status,
          };
        return {
          turnTimingMap,
          retryNoticeMap,
          ...(response.thread.status
            ? {
                threadStatusMap: {
                  ...state.threadStatusMap,
                  [threadId]: response.thread.status,
                },
              }
            : {}),
          historyLoadingMap: { ...state.historyLoadingMap, [threadId]: false },
          historyErrorMap: { ...state.historyErrorMap, [threadId]: undefined },
        };
      });
      return response.thread;
    })();
    pendingThreadRollbacks.set(threadId, { boundary, promise: pending });
    try {
      return await pending;
    } finally {
      if (pendingThreadRollbacks.get(threadId)?.promise === pending)
        pendingThreadRollbacks.delete(threadId);
    }
  },
  async turnStart(
    threadId: string,
    input: string,
    images: string[] = [],
    clientUserMessageId?: string,
    userInputOverride?: UserInput[],
    configOverride?: Pick<
      TurnStartParams,
      | "cwd"
      | "model"
      | "effort"
      | "serviceTier"
      | "approvalPolicy"
      | "approvalsReviewer"
      | "sandboxPolicy"
      | "collaborationMode"
      | "personality"
    >,
  ) {
    const set = useCodexStore.setState;
    const epoch = runtimeEpoch;
    const scope = captureCodexOperationScope();
    const timingAtRequest = useCodexStore.getState().turnTimingMap[threadId];
    try {
      const userInputs = structuredClone(
        userInputOverride ?? buildUserInputs(input, images),
      );
      const capturedConfig = configOverride
        ? structuredClone(
            Object.fromEntries(
              [
                "cwd",
                "model",
                "effort",
                "serviceTier",
                "approvalPolicy",
                "approvalsReviewer",
                "sandboxPolicy",
                "collaborationMode",
                "personality",
              ]
                .filter((key) =>
                  Object.prototype.hasOwnProperty.call(configOverride, key),
                )
                .map((key) => [
                  key,
                  configOverride[key as keyof typeof configOverride],
                ]),
            ),
          )
        : {};

      const settingsCapture = configOverride
        ? undefined
        : captureThreadModelSelection(threadId);
      if (settingsCapture) {
        try {
          await flushThreadModelSettings(threadId, settingsCapture);
        } catch (error) {
          throw new MutationNotStartedError(String(error));
        }
        if (epoch !== runtimeEpoch || !isCodexOperationScopeCurrent(scope))
          throw new MutationNotStartedError(
            "连接目标已切换，请核对会话设置后再发送",
          );
      }
      // An explicit override is a complete, previously captured snapshot (Goal
      // first turn / rollback retry), not a partial merge with today's UI defaults.
      // Omitted settings, including cwd, remain omitted so native inheritance wins.
      let parameters = capturedConfig;
      if (settingsCapture) {
        const {
          model,
          reasoningEffort,
          serviceTier,
          collaborationMode,
          personality,
        } = settingsCapture.settings;
        parameters = {
          cwd: resolveThreadCwd(threadId),
          ...threadPermissionParameters(settingsCapture.settings),
          ...(model ? { serviceTier } : {}),
          model: model || null,
          effort: reasoningEffort ?? null,
          ...(personality ? { personality } : {}),
          // Mode is a turn/start field, not a thread/start config key. Explicit
          // default also lets an existing planned thread leave planning mode.
          ...(model
            ? {
                collaborationMode: {
                  mode: collaborationMode,
                  settings: {
                    model,
                    reasoning_effort: reasoningEffort,
                    developer_instructions: null,
                  },
                },
              }
            : {}),
        };
      }
      if (epoch !== runtimeEpoch || !isCodexOperationScopeCurrent(scope))
        throw new MutationNotStartedError(
          "连接或账号已变化，请核对会话后再发送",
        );
      const nativeExecutionScope = captureNativeExecutionScope();
      const response = await turnStart({
        threadId,
        ...(clientUserMessageId ? { clientUserMessageId } : {}),
        input: userInputs,
        ...parameters,
      });

      if (epoch !== runtimeEpoch || !isCodexOperationScopeCurrent(scope))
        throw new Error("会话服务已重启，请核对消息结果");
      const preview = getThreadPreviewFromInput(userInputs);
      set((state) => {
        const latest = state.turnTimingMap[threadId];
        // Streaming may finish this turn (or start another) before HTTP returns.
        const accept =
          latest === timingAtRequest ||
          (latest?.turnId === response.turn.id &&
            latest.status === "inProgress");
        const nativeTiming = {
          turnId: response.turn.id,
          startedAtMs: (response.turn.startedAt ?? Date.now() / 1000) * 1000,
          durationMs: verifiedTurnDuration(
            response.turn.durationMs,
            state.turnTimingMap[threadId]?.turnId === response.turn.id
              ? state.turnTimingMap[threadId].durationMs
              : undefined,
          ),
          status: response.turn.status,
        };
        if (accept)
          recordNativeExecutionTiming(
            threadId,
            nativeTiming,
            nativeExecutionScope,
          );
        return {
          ...(accept && state.currentThreadId === threadId
            ? {
                currentTurnId:
                  response.turn.status === "inProgress"
                    ? response.turn.id
                    : null,
              }
            : {}),
          ...(accept
            ? {
                threadStatusMap: {
                  ...state.threadStatusMap,
                  [threadId]:
                    response.turn.status === "inProgress"
                      ? { type: "active" as const, activeFlags: [] }
                      : response.turn.status === "failed"
                        ? { type: "systemError" as const }
                        : { type: "idle" as const },
                },
                turnTimingMap: {
                  ...state.turnTimingMap,
                  [threadId]: nativeTiming,
                },
              }
            : {}),
          threads: state.threads.map((thread) => {
            if (thread.id !== threadId) {
              return thread;
            }
            if (thread.preview.trim() || !preview) {
              return thread;
            }
            return {
              ...thread,
              preview,
            };
          }),
        };
      });
      return response.turn;
    } catch (error: unknown) {
      console.error("[CodexService] turnStart error:", error);
      throw error;
    }
  },
  async turnSteer(
    threadId: string,
    expectedTurnId: string,
    input: string,
    images: string[] = [],
    clientUserMessageId?: string,
  ) {
    try {
      const userInputs = buildUserInputs(input, images);

      const response = await turnSteer({
        threadId,
        ...(clientUserMessageId ? { clientUserMessageId } : {}),
        expectedTurnId,
        input: userInputs,
      });

      return response;
    } catch (error: unknown) {
      console.error("[CodexService] turnSteer error:", error);
      throw error;
    }
  },
  async turnInterrupt(threadId: string, turnId: string) {
    const set = useCodexStore.setState;
    try {
      await turnInterrupt({ threadId, turnId });
      // Completion notifications drive the button back to Send. An ACK is not
      // proof that execution ended, and must never mutate a newly selected turn.
      set((state) =>
        state.currentThreadId === threadId && state.currentTurnId === turnId
          ? { currentTurnId: null }
          : {},
      );
    } catch (error: unknown) {
      console.error("[CodexService] turnInterrupt error:", error);
      throw error;
    }
  },
  async listSkills(cwd: string | null) {
    try {
      const response = await skillList(cwd);
      return response.data;
    } catch (error: unknown) {
      console.error("[CodexService] listSkills error:", error);
      throw error;
    }
  },
  async threadGoalSet(params: ThreadGoalSetParams) {
    try {
      return await goalState.set(params);
    } catch (error: unknown) {
      console.error("[CodexService] threadGoalSet error:", error);
      throw error;
    }
  },
  /** Before objective materialization; a canonical read never resumes this submit. */
  assertThreadGoalReady(threadId: string) {
    goalState.assertReady(threadId);
  },
  async threadGoalGet(params: ThreadGoalGetParams) {
    return goalState.read(params.threadId);
  },
  async threadGoalClearCompleted(params: ThreadGoalClearCompletedParams) {
    return goalState.clearCompleted(params);
  },
  async threadCompact(threadId: string) {
    try {
      return await threadCompactStart({ threadId });
    } catch (error: unknown) {
      console.error("[CodexService] threadCompact error:", error);
      throw error;
    }
  },
  async threadGoalClear(params: ThreadGoalClearParams) {
    try {
      return await goalState.clear(params);
    } catch (error: unknown) {
      console.error("[CodexService] threadGoalClear error:", error);
      throw error;
    }
  },
};
