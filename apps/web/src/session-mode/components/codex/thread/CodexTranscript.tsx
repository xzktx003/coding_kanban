import { clearMemoryHistoryWindow } from "@session/services/sessionMemoryHistory";
import { CodexProtocolRecords } from "./CodexProtocolRecords";
import { ThreadSources } from "@session/features/sources/ThreadSources";
import { CodexSystemRecords } from "./CodexSystemRecords";
import { countClosedThreadRecords } from "./closedThreadRecords";
import {
  hasEarlierHistory,
  shouldLoadEarlierOnScroll,
} from "./earlierHistoryScroll";
import { pruneRowState } from "./pruneRowState";
import {
  isCodexTranscriptDormant,
  needsCodexTranscriptRestore,
  onCodexTranscriptReleased,
  retainPreparedCodexTranscript,
} from "@session/services/codexTranscriptActivity";
import { CodexAccessNotice } from "./CodexAccessNotice";
import { CodexHistoryNotice } from "./CodexHistoryNotice";
import { useSessionReadReceipt } from "@session/hooks/useSessionReadReceipt";
import { usePaginationButtonFocus } from "@session/hooks/usePaginationButtonFocus";
import { useTranslation } from "react-i18next";
import { codexService } from "@session/services/codexService";
import {
  Component,
  memo,
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { useVirtualizer, type VirtualItem } from "@tanstack/react-virtual";
import { flushSync } from "react-dom";
import type { ServerNotification } from "@session/bindings";
import { useCodexStore } from "@session/components/codex/stores";
import { ScrollArea } from "@session/components/ui/scroll-area";
import { EventItem } from "../items";
import { MessageTimestamp } from "../items/MessageTimestamp";
import { AgentMessageItem } from "../items/AgentMessageItem";
import { ResponseSelectionAnnotations } from "../composer/v2/ResponseSelectionAnnotations";
import { ApprovalItem } from "../items/ApprovalItem";
import { CommandActionSummaryItem } from "../items/CommandActionSummaryItem";
import { ElicitationItem } from "../items/ElicitationItem";
import { PermissionsItem } from "../items/PermissionsItem";
import { RequestUserInputItem } from "../items/RequestUserInputItem";
import { ScrollToBottomButton } from "../widget/ScrollToBottomButton";
import {
  WorkingIndicator,
  type StandaloneTurnStatus,
} from "../widget/WorkingIndicator";
import type { TurnRetryNotice } from "../stores/types";
import { RowStateContext } from "./rowState";
import { buildThreadRows } from "./threadRows";
import { groupThreadActivities, type ActivityDisplayRow } from "./activityRows";
import {
  ActivityEntryView,
  NativeActivityGroup,
} from "../items/NativeActivityGroup";
import { codexRuntimeState } from "@session/utils/codexRuntimeState";
import { useShallow } from "zustand/react/shallow";
import { CodexDeliveryEchoes } from "./CodexDeliveryEchoes";
import { TranscriptDetailVisibility } from "../hooks/transcriptDetailVisibility";
import { CodexSteeringEchoes, projectSteeringEchoes } from "./CodexSteeringEchoes";
import {
  settleSteeringEcho,
  useCodexSteeringStore,
} from "@session/stores/useCodexSteeringStore";
import {
  getReadingPosition,
  saveReadingPosition,
  type ReadingPosition,
} from "@session/services/sessionTranscriptCache";
import {
  requestSessionHistorySync,
  useSessionSyncStore,
} from "@session/stores/useSessionSyncStore";
import {
  projectWorkflowRows,
  latestAssistantActionRow,
} from "./projectWorkflowRows";
import {
  ThreadWorkflowToolbar,
  ThreadUserNavigationRail,
} from "@session/features/thread-workflows/ThreadWorkflowToolbar";
import { visibleTurnIds } from "@session/features/thread-workflows/visibleTurns";
import type {
  WorkflowAnchor,
  ThreadSearchMatch,
} from "@session/features/thread-workflows/model";
import {
  flashRowWhenMounted,
  prefersReducedMotion,
} from "@session/features/thread-workflows/userMessageReveal";
import {
  projectNativeHookRuns,
  projectNativeCompletedHookTurns,
  nativeHookRunsForTurn,
} from "../presentation/nativeHookRuns";
import type { HookRunSummary } from "@session/bindings/v2/HookRunSummary";
import {
  threadWorkflowActions,
  useThreadWorkflowActions,
} from "@session/features/thread-workflows/actions";
import {
  isAgentInteractionVisible,
  useAgentInteractionVisible,
} from "@session/session-dom";
import { threadFindKeyIntent } from "./threadFindKeys";
import { useThreadLinkStore } from "@session/features/thread-workflows/threadLinkStore";
import { findTurnRowIndex } from "./turnNavigation";
import { projectTurnWork, type TranscriptWorkRow } from "./turnWork";
import { TurnWorkHeader } from "./TurnWorkHeader";
import {
  measureTranscriptRow,
  shouldAdjustTranscriptRow,
} from "./measureTranscriptRow";
import { isTranscriptScrollKey } from "./transcriptScrollKeys";
import { nestedScrollerOwnsInput } from "./transcriptNestedScroll";
import { prepareThreadSearchMatch } from "./prepareThreadSearchMatch";
import {
  captureTranscriptReadingPosition,
  followingWouldHideFocus,
} from "./transcriptReadingPosition";
import {
  GoalCompletionScope,
  GoalCompletionFallback,
  useGoalCompletionTarget,
} from "@session/features/goals/GoalCompletionBadge";
import { goalCompletionFallbackSlot } from "@session/features/goals/goalCompletionSlots";
import { useGoalAnnouncements } from "@session/features/goals/goalTranscript";
import { projectGoalTranscriptSlots } from "@session/features/goals/goalTranscriptProjection";
import { GoalTranscriptAnnouncements } from "@session/features/goals/GoalTranscriptAnnouncements";
import { useModelChangeAnnouncements } from "@session/features/model-change/modelChangeTranscript";
import { projectModelChangeSlots } from "@session/features/model-change/modelChangeProjection";
import { ModelChangeAnnouncements } from "@session/features/model-change/ModelChangeAnnouncements";
import {
  findTranscriptMatchRange,
  revealTranscriptMatch,
  setTranscriptSearchHighlight,
} from "./threadSearchHighlight";
import { TranscriptRowBoundary } from "./TranscriptRowBoundary";
import { transcriptRowForVirtualItem } from "./transcriptVirtualRow";
import { useCodexTurnBlock, type CodexTurnBlock } from "./useCodexTurnBlock";

const EMPTY_EVENTS: ServerNotification[] = [];
// Only a starting estimate; every mounted row still measures its real height.
const TRANSCRIPT_ESTIMATED_ROW_HEIGHT = 280;
const positions = new Map<
  string,
  {
    measurements: VirtualItem[];
    width: number;
    disclosure: Map<string, Map<string, unknown>>;
    openedWork?: Set<string>;
  }
>();
// The cache owns only disposable view state. Unmount may follow the release
// notification, so its cleanup must also avoid writing a dormant entry back.
const stopPositionCleanup = onCodexTranscriptReleased((id) =>
  positions.delete(id),
);
if (import.meta.hot) import.meta.hot.dispose(stopPositionCleanup);

function revealLatestInCardList(latest: HTMLElement | null) {
  const cardList = latest?.closest(".session-card-list");
  if (!latest || !cardList) return;
  // Keep the actual messages visible without making room for trailing padding.
  const hiddenHeight =
    latest.getBoundingClientRect().bottom -
    cardList.getBoundingClientRect().bottom;
  if (hiddenHeight > 0) cardList.scrollTop += Math.ceil(hiddenHeight);
}

type HistoryPrependProps = {
  rows: readonly TranscriptWorkRow[];
  capture: () => ReadingPosition | null;
  hold: (position: ReadingPosition) => void;
};

// Read the old DOM at the prepend commit. The reader may have moved while the
// page was in flight, and the new virtual rows no longer describe that view.
class HistoryPrependSnapshot extends Component<HistoryPrependProps, object, ReadingPosition | null> {
  getSnapshotBeforeUpdate(previous: HistoryPrependProps) {
    const first = previous.rows[0]?.key;
    const { rows, capture } = this.props;
    return first && rows[0]?.key !== first && rows.some((row) => row.key === first)
      ? capture()
      : null;
  }

  componentDidUpdate(_previous: HistoryPrependProps, _state: object, position: ReadingPosition | null) {
    if (position) this.props.hold(position);
  }

  render() {
    return null;
  }
}

const ThreadMessage = memo(
  function ThreadMessage({
    row,
    nativeEditUser = false,
    alwaysShowAssistantActions = false,
    hookRuns,
    getHookRuns,
    onToggleWork,
    retryNotice,
    hasLiveMessage = false,
    activityBlock,
    pauseActivity = false,
  }: {
    row: TranscriptWorkRow;
    nativeEditUser?: boolean;
    alwaysShowAssistantActions?: boolean;
    hookRuns?: readonly HookRunSummary[];
    getHookRuns?: (
      row: TranscriptWorkRow,
    ) => readonly HookRunSummary[] | undefined;
    onToggleWork?: (key: string) => void;
    retryNotice?: TurnRetryNotice;
    hasLiveMessage?: boolean;
    activityBlock?: CodexTurnBlock;
    pauseActivity?: boolean;
  }) {
    const resolvedHookRuns = getHookRuns?.(row) ?? hookRuns;
    if (row.work)
      return (
        <TurnWorkHeader
          work={row.work}
          retryNotice={retryNotice}
          hasLiveMessage={hasLiveMessage}
          blocked={!!activityBlock}
          onToggle={() => onToggleWork?.(row.key)}
        />
      );
    if (row.activity)
      return (
        <NativeActivityGroup
          group={row.activity}
          blocked={activityBlock}
          paused={pauseActivity}
        />
      );
    if (row.activityEntry)
      return <ActivityEntryView entry={row.activityEntry} />;
    const item = row.item;
    return item.kind === "cmdGroup" ? (
      <CommandActionSummaryItem
        actions={item.actions}
        actionSources={item.actionSources}
        completed={item.completed}
      />
    ) : (
      <EventItem
        event={item.event}
        context={row.context}
        nativeEditUser={nativeEditUser}
        alwaysShowAssistantActions={alwaysShowAssistantActions}
        hookRuns={resolvedHookRuns}
      />
    );
  },
  (before, after) => {
    if (
      before.onToggleWork !== after.onToggleWork ||
      before.retryNotice !== after.retryNotice ||
      before.hasLiveMessage !== after.hasLiveMessage ||
      before.activityBlock !== after.activityBlock ||
      before.pauseActivity !== after.pauseActivity
    )
      return false;
    if (before.row.work || after.row.work)
      return before.row.work === after.row.work;
    if (before.nativeEditUser !== after.nativeEditUser) return false;
    if (before.alwaysShowAssistantActions !== after.alwaysShowAssistantActions)
      return false;
    if (
      before.hookRuns !== after.hookRuns ||
      before.getHookRuns !== after.getHookRuns
    )
      return false;
    if (before.row === after.row) return true;
    if (before.row.activity || after.row.activity)
      return before.row.activity === after.row.activity;
    return (
      before.row.item.kind === "event" &&
      after.row.item.kind === "event" &&
      before.row.item.event === after.row.item.event &&
      before.row.context?.rollbackTurns === after.row.context?.rollbackTurns &&
      before.row.context?.renderTermination ===
        after.row.context?.renderTermination &&
      before.row.context?.messageTimestamp?.ms ===
        after.row.context?.messageTimestamp?.ms &&
      before.row.context?.messageTimestamp?.label ===
        after.row.context?.messageTimestamp?.label &&
      before.row.context?.events === after.row.context?.events
    );
  },
);

const CodexTranscript = memo(function CodexTranscript({
  activeThreadId,
  fillHeight,
  inspection,
}: {
  activeThreadId: string;
  fillHeight: boolean;
  inspection: boolean;
}) {
  // Foreground structure has committed; background body warm-up may now run.
  // History readiness remains a separate native/cache state.
  useEffect(() => activeThreadId ? retainPreparedCodexTranscript(activeThreadId) : undefined, [activeThreadId]);
  const { t } = useTranslation("thread");
  const loading = useCodexStore((s) => s.historyLoadingMap[activeThreadId]);
  const loaded = useCodexStore((s) => s.historyLoadedMap[activeThreadId]);
  const earlierCursor = useSessionSyncStore((s) => s.cursors[activeThreadId]);
  const earlierLoading = useSessionSyncStore(
    (s) => s.earlierLoading[activeThreadId],
  );
  const earlierError = useSessionSyncStore(
    (s) => s.earlierErrors[activeThreadId],
  );
  const earlierTrimmedAnchor = useSessionSyncStore(
    (s) => s.trimmedHistoryAnchors[activeThreadId],
  );
  const earlierAvailable = hasEarlierHistory({
    cursor: earlierCursor,
    trimmedAnchor: earlierTrimmedAnchor,
  });
  const historyError = useCodexStore((s) => s.historyErrorMap[activeThreadId]);
  const events = useCodexStore((s) => s.events[activeThreadId] ?? EMPTY_EVENTS);
  const goalAnnouncements = useGoalAnnouncements(activeThreadId);
  const modelChanges = useModelChangeAnnouncements(activeThreadId);
  const completionTarget = useGoalCompletionTarget(activeThreadId);
  const closedRecordCount = useMemo(
    () => countClosedThreadRecords(events, activeThreadId),
    [events, activeThreadId],
  );
  const streamingMessage = useCodexStore(
    (s) => s.streamingAgentMessages?.[activeThreadId],
  );
  const turnTiming = useCodexStore((s) => s.turnTimingMap[activeThreadId]);
  const completedHookTurns = useMemo(() => {
    const keys = projectNativeCompletedHookTurns(events);
    if (turnTiming && turnTiming.status !== "inProgress")
      keys.add(JSON.stringify([activeThreadId, turnTiming.turnId]));
    return keys;
  }, [events, activeThreadId, turnTiming?.turnId, turnTiming?.status]);
  const previousHooks = useRef(new Map<string, readonly HookRunSummary[]>());
  const hooks = useMemo(() => {
    const next = projectNativeHookRuns(events);
    for (const [key, runs] of next) {
      const previous = previousHooks.current.get(key);
      if (
        previous &&
        previous.length === runs.length &&
        previous.every((run, index) => run === runs[index])
      )
        next.set(key, previous);
    }
    previousHooks.current = next;
    return next;
  }, [events]);
  const runtime = useCodexStore(
    useShallow((state) => codexRuntimeState(state, activeThreadId)),
  );
  const liveTurnId = runtime.turnId;
  const activityBlock = useCodexTurnBlock(activeThreadId, liveTurnId);
  const streamingTurnId = streamingMessage?.length
    ? streamingMessage.turnId
    : undefined;
  const streamItemId = streamingTurnId ? streamingMessage?.itemId : undefined;
  const liveOutput = liveTurnId !== null && liveTurnId === streamingTurnId;
  const reply = useMemo(() => {
    if (!liveTurnId) return { streaming: false, completed: false };
    let completed = false;
    let streaming = false;
    for (const event of events) {
      if (event.method !== "item/started" && event.method !== "item/completed")
        continue;
      const { threadId, turnId, item } = event.params;
      if (
        threadId !== activeThreadId ||
        turnId !== liveTurnId ||
        item.type !== "agentMessage" ||
        item.phase !== "final_answer"
      )
        continue;
      if (event.method === "item/completed" && item.text.trim()) completed = true;
      if (liveOutput && item.id === streamItemId) streaming = true;
    }
    return { streaming, completed };
  }, [activeThreadId, liveOutput, liveTurnId, events, streamItemId]);
  const answerStreamingTurnId = reply.streaming
    ? (liveTurnId ?? undefined)
    : undefined;
  const rowHooks = useCallback(
    (row: TranscriptWorkRow) => {
      if (row.work) return;
      if (row.item.kind !== "event") return;
      const params = row.item.event.params;
      if ("threadId" in params && "turnId" in params && params.turnId)
        return nativeHookRunsForTurn(
          hooks,
          params.threadId,
          params.turnId,
          { ...runtime, threadId: activeThreadId },
          completedHookTurns,
        );
    },
    [hooks, runtime, activeThreadId, completedHookTurns],
  );
  const retryNotice = useCodexStore((s) => s.retryNoticeMap[activeThreadId]);
  const activityRows = useMemo(
    () =>
      groupThreadActivities(buildThreadRows(events), events, {
        threadId: activeThreadId,
        running: runtime.running,
        turnId: runtime.turnId,
        answerStreamingTurnId,
        terminal:
          turnTiming && turnTiming.status !== "inProgress"
            ? { turnId: turnTiming.turnId, status: turnTiming.status }
            : undefined,
      }),
    [
      events,
      activeThreadId,
      runtime.running,
      runtime.turnId,
      answerStreamingTurnId,
      turnTiming?.turnId,
      turnTiming?.status,
    ],
  );
  const rootRef = useRef<HTMLDivElement>(null);
  const workflow = useMemo(
    () => projectWorkflowRows(activeThreadId, activityRows, events),
    [activeThreadId, activityRows, events],
  );
  const latestWorkflow = useRef({
    threadId: activeThreadId,
    messages: workflow.messages,
    rows: activityRows as TranscriptWorkRow[],
  });
  latestWorkflow.current = {
    threadId: activeThreadId,
    messages: workflow.messages,
    rows: activityRows as TranscriptWorkRow[],
  };
  const title = useCodexStore(
    (state) =>
      state.threads.find((thread) => thread.id === activeThreadId)?.name,
  );
  const [navigation, setNavigation] = useState<WorkflowAnchor | null>(null);
  const pendingSearchReveal = useRef<WorkflowAnchor | null>(null);
  const searchPanel = useThreadWorkflowActions(
    (state) => state.panels[activeThreadId],
  );
  const linkedTurn = useThreadLinkStore((state) => state.target);
  const interactionVisible = useAgentInteractionVisible();
  const transcriptVisible = useContext(TranscriptDetailVisibility);
  // Subscribe to one primitive native identity, never the snapshot's turns/items.
  const snapshotLastTurnId = useCodexStore(
    (state) =>
      state.threads
        .find((thread) => thread.id === activeThreadId)
        ?.turns?.at(-1)?.id,
  );
  const persistentAssistantRowId =
    !inspection && interactionVisible && !streamingMessage
      ? latestAssistantActionRow(
          workflow,
          [runtime.turnId, turnTiming?.turnId, snapshotLastTurnId],
          runtime.running && !runtime.turnId,
        )
      : undefined;
  const inputThreadId = useCodexStore((state) => state.currentThreadId);
  useEffect(() => {
    const handle = (event: KeyboardEvent) => {
      const intent = threadFindKeyIntent(event),
        ownerRoot = rootRef.current?.closest(
          ".codex-presentation",
        ) as HTMLElement | null;
      if (
        intent === null ||
        !ownerRoot ||
        !isAgentInteractionVisible() ||
        !ownerRoot.getClientRects().length
      )
        return;
      const targetShell =
        event.target instanceof Element
          ? event.target.closest("[data-codex-transcript-shell]")
          : null;
      if (
        targetShell &&
        targetShell !== ownerRoot.closest("[data-codex-transcript-shell]")
      )
        return;
      if (
        !targetShell &&
        !(event.target instanceof Node && ownerRoot.contains(event.target)) &&
        useCodexStore.getState().currentThreadId !== activeThreadId
      )
        return;
      for (
        let element: HTMLElement | null = ownerRoot;
        element;
        element = element.parentElement
      )
        if (
          element.hidden ||
          element.hasAttribute("inert") ||
          getComputedStyle(element).display === "none"
        )
          return;
      if (
        intent !== "open" &&
        useThreadWorkflowActions.getState().panels[activeThreadId] !== "search"
      )
        return;
      event.preventDefault();
      event.stopPropagation();
      if (intent === "open")
        threadWorkflowActions.request(activeThreadId, "search", {
          focus: true,
          ownerRoot,
        });
      else threadWorkflowActions.move(activeThreadId, intent, { ownerRoot });
    };
    window.addEventListener("keydown", handle);
    return () => window.removeEventListener("keydown", handle);
  }, [activeThreadId]);
  const latestRef = useRef<HTMLDivElement>(null);
  useSessionReadReceipt("codex", activeThreadId, latestRef);
  const contentRef = useRef<HTMLDivElement>(null);
  const rowListRef = useRef<HTMLDivElement>(null);
  const [rowScrollMargin, setRowScrollMargin] = useState(0);
  const saved = useRef(positions.get(activeThreadId));
  const [initialReading] = useState(() =>
    getReadingPosition(`codex:${activeThreadId}`),
  );
  const reading = useRef<ReadingPosition | undefined>(initialReading);
  const [openedWork, setOpenedWork] = useState(
    () => saved.current?.openedWork ?? new Set<string>(),
  );
  const openedWorkRef = useRef(openedWork);
  openedWorkRef.current = openedWork;
  const readingAnchor =
    reading.current?.atBottom === false ? reading.current.anchor : undefined;
  const rows = useMemo(() => {
    const display = projectTurnWork(
      activityRows,
      events,
      turnTiming,
      openedWork,
      activeThreadId,
      streamingMessage
        ? {
            threadId: activeThreadId,
            turnId: streamingMessage.turnId,
            itemId: streamingMessage.itemId,
          }
        : undefined,
    );
    const hiddenAnchor =
      readingAnchor &&
      display.find(
        (row) => row.work?.processKeys.has(readingAnchor) && !row.work.expanded,
      );
    if (hiddenAnchor)
      return projectTurnWork(
        activityRows,
        events,
        turnTiming,
        new Set([...openedWork, hiddenAnchor.key]),
        activeThreadId,
        streamingMessage
          ? {
              threadId: activeThreadId,
              turnId: streamingMessage.turnId,
              itemId: streamingMessage.itemId,
            }
          : undefined,
      );
    return display;
  }, [
    activityRows,
    events,
    turnTiming,
    openedWork,
    activeThreadId,
    readingAnchor,
    streamingMessage?.turnId,
    streamingMessage?.itemId,
  ]);
  const standaloneStatus = useMemo((): StandaloneTurnStatus | null => {
    if (!liveTurnId) return null;
    let otherProgress = false;
    for (const row of rows) {
      if (
        row.activity?.threadId === activeThreadId &&
        row.activity.turnId === liveTurnId &&
        row.activity.state.kind !== "summary"
      )
        return null;
      if (
        row.activityEntry?.threadId === activeThreadId &&
        row.activityEntry.turnId === liveTurnId &&
        row.activityEntry.pending
      )
        otherProgress = true;
      if (
        row.work ||
        row.item.kind !== "event" ||
        row.item.event.method !== "item/started"
      )
        continue;
      const { threadId, turnId, item } = row.item.event.params;
      if (
        threadId === activeThreadId &&
        turnId === liveTurnId &&
        item.type === "reasoning"
      )
        otherProgress = true;
    }
    if (activityBlock === "answer") return "answer";
    return activityBlock || reply.completed || liveOutput || otherProgress
      ? null
      : "thinking";
  }, [activityBlock, activeThreadId, liveOutput, liveTurnId, reply.completed, rows]);
  const hasWorkHeader = rows.some(
    (row) => row.work && row.work.turnId === (liveTurnId ?? turnTiming?.turnId),
  );
  latestWorkflow.current = {
    threadId: activeThreadId,
    messages: workflow.messages,
    rows,
  };
  const goalSlots = useMemo(
    () =>
      projectGoalTranscriptSlots(
        activeThreadId,
        rows,
        goalAnnouncements,
        events,
      ),
    [activeThreadId, rows, goalAnnouncements, events],
  );
  const modelChangeSlots = useMemo(
    () => projectModelChangeSlots(activeThreadId, rows, modelChanges),
    [activeThreadId, rows, modelChanges],
  );
  const steeringEchoes = useCodexSteeringStore(
    useShallow((s) => inspection ? [] : s.echoes.filter((echo) => echo.threadId === activeThreadId)),
  );
  const steeringSlots = useMemo(
    () => projectSteeringEchoes(
      activeThreadId, rows, events, steeringEchoes, turnTiming?.turnId,
      streamingMessage && { turnId: streamingMessage.turnId, itemId: streamingMessage.itemId },
    ),
    [activeThreadId, rows, events, steeringEchoes, turnTiming?.turnId,
      streamingMessage?.turnId, streamingMessage?.itemId],
  );
  useEffect(() => {
    for (const echo of steeringSlots.acknowledged)
      settleSteeringEcho(echo, "discard");
  }, [steeringSlots.acknowledged]);
  const completionSlot = useMemo(
    () =>
      goalCompletionFallbackSlot(
        activeThreadId,
        completionTarget,
        rows,
        events,
      ),
    [activeThreadId, completionTarget, rows, events],
  );
  const userScrolling = useRef(false);
  const disclosure = useRef(
    saved.current?.disclosure ?? new Map<string, Map<string, unknown>>(),
  );
  const pinned = useRef(reading.current?.atBottom ?? true);
  const readingAway = useRef(!pinned.current);
  const restoringAnchor = useRef(!pinned.current && !!reading.current?.anchor);
  const pendingEarlierAnchor = useRef<string | undefined>(undefined);
  const [isAtBottom, setAtBottom] = useState(pinned.current);
  const [latestClippedByList, setLatestClippedByList] = useState(false);
  const [readerBufferEnabled, setReaderBufferEnabled] = useState(
    !pinned.current,
  );
  const readerBufferEnabledRef = useRef(!pinned.current);
  const [hasNewMessages, setHasNewMessages] = useState(false);
  const viewport = useCallback(
    () =>
      rootRef.current?.querySelector<HTMLDivElement>(
        '[data-slot="scroll-area-viewport"]',
      ) ?? null,
    [],
  );
  const newest = useRef<string | undefined>(undefined);
  const lastGoalAnnouncementKey = goalAnnouncements.at(-1)?.key;
  useEffect(() => {
    const last = rows.at(-1);
    // Keep only identities/revisions here, never a serialized message or tool
    // result. Live output is outside retained rows and needs its own revision.
    const nativeSignature = streamingMessage
      ? `live-${streamingMessage.turnId}-${streamingMessage.itemId}-${streamingMessage.length}`
      : last?.activity
        ? `${last.key}:${last.activity.revision}`
        : last?.key;
    const signature = lastGoalAnnouncementKey
      ? `${nativeSignature ?? ""}:${lastGoalAnnouncementKey}`
      : nativeSignature;
    if (newest.current && signature !== newest.current) {
      if (!pinned.current) setHasNewMessages(true);
      else if (!userScrolling.current) {
        const element = viewport();
        // This output can commit before the resize-driven follow check.
        if (element && followingWouldHideFocus(element)) setHasNewMessages(true);
      }
    }
    newest.current = signature;
  }, [rows, streamingMessage, lastGoalAnnouncementKey, viewport]);
  const focusTranscript = useCallback(
    () => viewport()?.focus({ preventScroll: true }),
    [viewport],
  );
  const earlierPager = usePaginationButtonFocus(
    earlierAvailable,
    focusTranscript,
  );

  useLayoutEffect(() => {
    const button = earlierPager.ref.current;
    if (!interactionVisible || !earlierPager.mounted || !button) return;
    // Focusing an earlier-history button above the mounted rows fights the
    // viewport's follow-to-latest scroll. Observe its actual clipped area.
    const visibleThreshold = 0.01;
    const observer = new IntersectionObserver(
      ([entry]) => {
        if (!entry) return;
        button.tabIndex = entry.intersectionRatio >= visibleThreshold ? 0 : -1;
        if (
          !entry.isIntersecting &&
          button.ownerDocument.activeElement === button
        )
          focusTranscript();
      },
      { threshold: visibleThreshold },
    );
    observer.observe(button);
    return () => {
      observer.disconnect();
      button.tabIndex = -1;
    };
  }, [
    earlierPager.mounted,
    earlierPager.ref,
    focusTranscript,
    interactionVisible,
  ]);

  useLayoutEffect(() => {
    const element = viewport();
    const cardList = element?.closest(".session-card-list");
    const latest = latestRef.current;
    if (!isAtBottom || !interactionVisible || !element || !cardList || !latest) {
      setLatestClippedByList(false);
      return;
    }

    // A conversation can be following its latest output inside a clipped card.
    // Keep the button's visibility separate from the reading anchor.
    const update = () => {
      const list = cardList.getBoundingClientRect();
      const pane = element.getBoundingClientRect();
      setLatestClippedByList(
        pane.top < list.bottom &&
          pane.bottom > list.top &&
          Math.min(pane.bottom, latest.getBoundingClientRect().bottom) >
            list.bottom + 1,
      );
    };
    update();
    const observer = new IntersectionObserver(update, {
      root: cardList,
      threshold: [0, 1],
    });
    observer.observe(element);
    observer.observe(latest);
    // A larger scroll can skip both intersections in the same frame.
    cardList.addEventListener("scroll", update, { passive: true });
    return () => {
      observer.disconnect();
      cardList.removeEventListener("scroll", update);
    };
  }, [interactionVisible, isAtBottom, viewport]);
  const getItemKey = useCallback(
    (index: number) =>
      rows[index]?.key ?? `missing-transcript-row:${activeThreadId}:${index}`,
    [rows, activeThreadId],
  );
  const updateRowScrollMargin = useCallback(() => {
    const element = viewport();
    const list = rowListRef.current;
    if (!element || !list) return;
    setRowScrollMargin(
      Math.max(
        0,
        list.getBoundingClientRect().top -
          element.getBoundingClientRect().top +
          element.scrollTop,
      ),
    );
  }, [viewport]);
  // Padding and earlier-history/Goal content precede the virtual rows. Use
  // their actual origin so the range includes every physically visible row.
  useLayoutEffect(updateRowScrollMargin, [
    updateRowScrollMargin,
    earlierPager.mounted,
    earlierLoading,
    earlierError,
    goalSlots.before,
    completionTarget,
    completionSlot?.afterRow,
  ]);
  useLayoutEffect(() => {
    const element = viewport();
    const content = contentRef.current;
    if (!element || !content) return;
    const observer = new ResizeObserver(updateRowScrollMargin);
    observer.observe(element);
    observer.observe(content, { box: "border-box" });
    return () => observer.disconnect();
  }, [viewport, updateRowScrollMargin]);
  const measuredRowNodes = useRef(new WeakSet<Element>());
  const rowMeasurement = useRef<{
    key: VirtualItem["key"] | undefined;
    firstDomMeasurement: boolean;
  } | null>(null);
  const virtualizer = useVirtualizer({
    count: rows.length,
    getScrollElement: viewport,
    estimateSize: () => TRANSCRIPT_ESTIMATED_ROW_HEIGHT,
    observeElementRect: (instance, callback) => {
      if (!instance.scrollElement) return;
      let frame = 0;
      const observer = new ResizeObserver((entries) => {
        const rect = entries[0]?.contentRect;
        if (!rect || rect.height <= 0) return;
        // Viewport changes can rerender measured rows and resize the viewport
        // again. Schedule this boundary outside observer delivery, while row
        // measurements remain synchronous to preserve the reading anchor.
        cancelAnimationFrame(frame);
        frame = requestAnimationFrame(() =>
          callback({ width: rect.width, height: rect.height }),
        );
      });
      observer.observe(instance.scrollElement);
      return () => {
        observer.disconnect();
        cancelAnimationFrame(frame);
      };
    },
    // A new row needs its real height before paint; observer delivery keeps using
    // the supplied border box without requesting another layout.
    measureElement: (element, entry, instance) => {
      const previous =
        instance.measurementsCache[Number(element.getAttribute("data-index"))];
      rowMeasurement.current = {
        key: previous?.key,
        firstDomMeasurement: !entry && !measuredRowNodes.current.has(element),
      };
      measuredRowNodes.current.add(element);
      return measureTranscriptRow(element, entry, previous?.size);
    },
    initialMeasurementsCache:
      saved.current?.width === window.innerWidth
        ? saved.current.measurements
        : [],
    getItemKey,
    scrollMargin: rowScrollMargin,
    // First let a reader's actual scroll reach the virtualizer. Mounting its
    // buffer during wheel delivery can compensate against the old tail offset.
    overscan: readerBufferEnabled ? 2 : 0,
    initialRect: { width: 768, height: 600 },
    initialOffset: () =>
      pinned.current
        ? Math.max(0, rows.length * TRANSCRIPT_ESTIMATED_ROW_HEIGHT - 600)
        : (reading.current?.scrollTop ?? 0),
  });
  useEffect(() => {
    const visibleKeys = new Set(
      virtualizer
        .getVirtualItems()
        .map((item) => rows[item.index]?.key)
        .filter((key): key is string => !!key),
    );
    pruneRowState(
      disclosure.current,
      // A collapsed turn still owns its activity disclosures. Retain those
      // keys while their source rows exist, within the same bounded cache.
      [...activityRows, ...rows].map((row) => row.key),
      visibleKeys,
    );
  }, [activityRows, rows, virtualizer]);
  /**
   * Turns on screen right now, which the prompt rail marks `aria-current`. The
   * shipped webview keeps an IntersectionObserver over the transcript for this;
   * our rows are virtualized, so their own offsets already carry it and a
   * second observer would only race the virtualizer. Read during render like
   * `getVirtualItems()` elsewhere here, so the markers move with the scroll
   * rather than a frame behind it.
   */
  const visibleTurns = visibleTurnIds(
    virtualizer.getVirtualItems().map((item) => ({
      start: item.start,
      end: item.end,
      turnId: workflow.turnIdByRowId.get(rows[item.index]?.key ?? ""),
    })),
    {
      scrollOffset: virtualizer.scrollOffset ?? 0,
      height: virtualizer.scrollRect?.height ?? 0,
    },
  );
  // Compensate rows entirely above the reader. Growing the partly visible row
  // itself must keep its top fixed, rather than jumping by its added height.
  virtualizer.shouldAdjustScrollPositionOnItemSizeChange = (item, delta) => {
    // The core calls this synchronously after measureElement. A new DOM row's
    // estimate can overlap the reader even when its actual short box is above.
    // Existing DOM rows keep the old-end rule so partial rows keep their top.
    const measurement = rowMeasurement.current;
    rowMeasurement.current = null;
    return (
      !pinned.current &&
      shouldAdjustTranscriptRow(
        item.end,
        delta,
        virtualizer.scrollOffset ?? 0,
        measurement?.key === item.key && measurement.firstDomMeasurement,
      )
    );
  };
  const captureEarlierReadingPosition = useCallback(() => {
    const element = viewport();
    if (!element || pinned.current) return null;
    const fresh = captureTranscriptReadingPosition(
      element,
      false,
      reading.current,
    );
    return fresh?.anchor ? fresh : null;
  }, [viewport]);
  const holdEarlierReadingPosition = useCallback((position: ReadingPosition) => {
    if (!position.anchor || pinned.current) return;
    reading.current = position;
    // A wheel gesture is still "scrolling" when the page arrives, which would
    // otherwise make the restore effect decline to hold this anchor.
    pendingEarlierAnchor.current = position.anchor;
  }, []);
  // Capture the current row before the loading control itself changes height.
  const anchorBeforeEarlierLoad = useCallback(() => {
    const position = captureEarlierReadingPosition();
    if (!position) return;
    holdEarlierReadingPosition(position);
    saveReadingPosition(`codex:${activeThreadId}`, position);
  }, [activeThreadId, captureEarlierReadingPosition, holdEarlierReadingPosition]);
  const jumpToBottom = useCallback(
    (source: "explicit" | "automatic" = "explicit") => {
      const element = viewport();
      // WebKit binds scrollTop to a signed integer: huge sentinel values can
      // wrap negative. Use the actual, bounded scroll range.
      const bottom = element
        ? Math.max(0, element.scrollHeight - element.clientHeight)
        : 0;
      if (
        source === "automatic" &&
        element &&
        !userScrolling.current &&
        followingWouldHideFocus(element, bottom)
      ) {
        // Following the new output would remove the user's current operation
        // from the virtualized rows. Keep this view as a reading position.
        pinned.current = false;
        readingAway.current = true;
        setAtBottom(false);
        const position = captureTranscriptReadingPosition(
          element,
          false,
          reading.current,
        );
        if (position) {
          reading.current = position;
          saveReadingPosition(`codex:${activeThreadId}`, position);
        }
        return;
      }

      // Only ending an actual reading-away interval releases recovered pages.
      if (!pinned.current || readingAway.current)
        clearMemoryHistoryWindow(activeThreadId);
      pinned.current = true;
      readingAway.current = false;
      restoringAnchor.current = false;
      pendingEarlierAnchor.current = undefined;
      pendingSearchReveal.current = null;
      userScrolling.current = false;
      setAtBottom(true);
      readerBufferEnabledRef.current = false;
      setReaderBufferEnabled(false);
      setHasNewMessages(false);
      if (element) element.scrollTop = bottom;
    },
    [viewport, activeThreadId],
  );

  const pendingSteeringCardReveal = useRef(false);
  useEffect(() => {
    const locate = (event: Event) => {
      const target = (event as CustomEvent<{ kind: string; id: string }>)
        .detail;
      if (target?.kind === "codex" && target.id === activeThreadId)
        jumpToBottom();
    };
    window.addEventListener("session-locate-request", locate);
    const submitted = (event: Event) => {
      // The side chat owns its own submission even while the main thread
      // remains selected in the workbench.
      const target = (event as CustomEvent<{ threadId: string; steering?: boolean }>).detail;
      if (
        !inspection &&
        transcriptVisible &&
        isAgentInteractionVisible() &&
        target?.threadId === activeThreadId
      ) {
        pendingSteeringCardReveal.current =
          !!target.steering && !!latestRef.current?.closest(".session-card-list");
        jumpToBottom();
      }
    };
    window.addEventListener("session-message-submitted", submitted);
    return () => {
      window.removeEventListener("session-locate-request", locate);
      window.removeEventListener("session-message-submitted", submitted);
    };
  }, [activeThreadId, inspection, jumpToBottom, transcriptVisible]);

  const totalSize = virtualizer.getTotalSize();
  const toggleWork = useCallback(
    (key: string) => {
      const element = viewport();
      const node =
        element &&
        [...element.querySelectorAll<HTMLElement>("[data-codex-row]")].find(
          (row) => row.dataset.codexRow === key,
        );
      pinned.current = false;
      readingAway.current = true;
      userScrolling.current = false;
      restoringAnchor.current = true;
      setAtBottom(false);
      if (element && node)
        reading.current = {
          atBottom: false,
          anchor: key,
          format: "row",
          scrollTop: element.scrollTop,
          offset:
            element.getBoundingClientRect().top -
            node.getBoundingClientRect().top,
        };
      setOpenedWork((current) => {
        const next = new Set(current);
        const expanded = latestWorkflow.current.rows.find(
          (row) => row.key === key,
        )?.work?.expanded;
        if (expanded) next.delete(key);
        else next.add(key);
        return next;
      });
    },
    [viewport],
  );
  /** The rail's post-jump flash, ported from the shipped webview's own reveal. */
  const flashNavigatedRow = useCallback(
    (rowId: string) =>
      flashRowWhenMounted({
        findRow: () =>
          viewport()?.querySelector(
            `[data-codex-row="${CSS.escape(rowId)}"]`,
          ) ?? null,
        reducedMotion: prefersReducedMotion(
          rootRef.current?.ownerDocument.defaultView,
        ),
      }),
    [viewport],
  );
  const navigateToMessage = useCallback(
    (anchor: WorkflowAnchor) => {
      const current = latestWorkflow.current;
      if (current.threadId !== activeThreadId) return;
      const index = current.rows.findIndex((row) => row.key === anchor.rowId);
      if (
        !current.messages.some(
          (message) =>
            message.rowId === anchor.rowId &&
            message.itemId === anchor.itemId &&
            message.turnId === anchor.turnId,
        )
      )
        return;
      const foldedWork =
        index < 0 &&
        current.rows.find((row) => row.work?.processKeys.has(anchor.rowId));
      if (index < 0 && !foldedWork) return;
      const target = { ...anchor };
      pendingSearchReveal.current = target.query ? target : null;
      pinned.current = false;
      readingAway.current = true;
      userScrolling.current = false;
      restoringAnchor.current = true;
      setAtBottom(false);
      const element = viewport();
      const offset =
        index < 0
          ? (element?.scrollTop ?? 0)
          : (virtualizer.measurementsCache[index]?.start ??
            index * TRANSCRIPT_ESTIMATED_ROW_HEIGHT);
      reading.current = {
        atBottom: false,
        anchor: anchor.rowId,
        offset: 0,
        scrollTop: offset,
        format: "row",
      };
      saveReadingPosition(`codex:${activeThreadId}`, reading.current);
      if (foldedWork) {
        // No flash here on purpose: the rail only targets `role === "user"` rows
        // and `turnWork` never folds a `userMessage`, so this branch is reached
        // by search matches inside a collapsed work group, which have no bubble.
        setOpenedWork((current) => new Set([...current, foldedWork.key]));
        setNavigation(target);
        return;
      }
      // For search the row is only the first scroll target. Index retries
      // would pull the viewport back after revealing the text inside the row.
      if (target.query) {
        if (element) element.scrollTop = offset;
      } else virtualizer.scrollToIndex(index, { align: "start" });
      setNavigation(target);
      flashNavigatedRow(anchor.rowId);
    },
    [
      rows,
      workflow.messages,
      virtualizer,
      activeThreadId,
      viewport,
      flashNavigatedRow,
    ],
  );
  const prepareSearchMatch = useCallback(
    (match: ThreadSearchMatch) => {
      const threadId = activeThreadId;
      const isCurrent = () =>
        latestWorkflow.current.threadId === threadId &&
        !!rootRef.current?.getClientRects().length &&
        isAgentInteractionVisible();
      return prepareThreadSearchMatch({
        threadId,
        match,
        isCurrent,
        getMessages: () => latestWorkflow.current.messages,
        loadCursor: (cursor) =>
          codexService.loadThreadHistory(threadId, undefined, {
            background: true,
            recent: true,
            cursor,
            preserveEarlierCursor: true,
          }),
        waitForLayout: async () => {
          for (let frame = 0; frame < 60 && isCurrent(); frame++) {
            if (
              latestWorkflow.current.messages.some(
                (message) =>
                  message.turnId === match.turnId &&
                  message.itemId === match.itemId,
              )
            )
              return;
            await new Promise<void>((resolve) => setTimeout(resolve, 16));
          }
        },
      });
    },
    [activeThreadId],
  );
  useEffect(() => {
    if (
      !linkedTurn ||
      linkedTurn.threadId !== activeThreadId ||
      inputThreadId !== activeThreadId ||
      !loaded ||
      !interactionVisible ||
      inspection
    )
      return;
    const root = rootRef.current;
    if (!root?.getClientRects().length) return;
    for (
      let element: HTMLElement | null = root;
      element;
      element = element.parentElement
    )
      if (
        element.hidden ||
        element.hasAttribute("inert") ||
        getComputedStyle(element).display === "none"
      )
        return;
    const message = workflow.messages.find(
      (message) => message.turnId === linkedTurn.turnId,
    );
    if (message) navigateToMessage(message);
    else {
      const index = findTurnRowIndex(rows, activeThreadId, linkedTurn.turnId);
      if (index < 0) return;
      pinned.current = false;
      readingAway.current = true;
      userScrolling.current = false;
      restoringAnchor.current = true;
      setAtBottom(false);
      const offset =
        virtualizer.measurementsCache[index]?.start ??
        index * TRANSCRIPT_ESTIMATED_ROW_HEIGHT;
      reading.current = {
        atBottom: false,
        anchor: rows[index].key,
        offset: 0,
        scrollTop: offset,
        format: "row",
      };
      saveReadingPosition(`codex:${activeThreadId}`, reading.current);
      virtualizer.scrollToIndex(index, { align: "start" });
      setNavigation(null);
    }
    useThreadLinkStore
      .getState()
      .consumeTarget(activeThreadId, linkedTurn.turnId);
  }, [
    linkedTurn,
    activeThreadId,
    inputThreadId,
    loaded,
    interactionVisible,
    inspection,
    workflow.messages,
    rows,
    navigateToMessage,
    virtualizer,
  ]);
  useEffect(() => {
    const owner = rootRef.current;
    // Only a selected, visible search match needs live DOM reconciliation.
    // Previous effect cleanup releases its range/observer before this guard;
    // ordinary streaming and hidden modes must not schedule empty highlights.
    if (
      !owner ||
      !interactionVisible ||
      searchPanel !== "search" ||
      !navigation?.query
    ) {
      pendingSearchReveal.current = null;
      return;
    }
    const query = navigation.query;
    let remove = () => {},
      frame = 0;
    const update = () => {
      remove();
      const row = owner.querySelector<HTMLElement>(
        `[data-codex-row="${CSS.escape(navigation.rowId)}"]`,
      );
      const range = row
        ? findTranscriptMatchRange(row, query, navigation.occurrence)
        : null;
      remove = setTranscriptSearchHighlight(owner, range);
      if (!row || !range || pendingSearchReveal.current !== navigation) return;
      const position = reading.current;
      const element = viewport();
      if (
        position?.anchor !== navigation.rowId ||
        !element ||
        !isAgentInteractionVisible() ||
        useThreadWorkflowActions.getState().panels[activeThreadId] !== "search" ||
        owner.closest("[inert], [hidden]")
      )
        return;
      const previousTop = element.scrollTop;
      if (!revealTranscriptMatch(range, element)) return;
      pendingSearchReveal.current = null;
      if (element.scrollTop === previousTop) return;
      // Keep the offset inside this reply when the virtualizer remeasures.
      reading.current = {
        ...position,
        offset:
          element.getBoundingClientRect().top - row.getBoundingClientRect().top,
        scrollTop: element.scrollTop,
        format: "row",
      };
      saveReadingPosition(`codex:${activeThreadId}`, reading.current);
    };
    const observer = new MutationObserver(() => {
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(update);
    });
    observer.observe(owner, {
      subtree: true,
      childList: true,
      characterData: true,
    });
    update();
    return () => {
      observer.disconnect();
      cancelAnimationFrame(frame);
      remove();
    };
  }, [navigation, searchPanel, activeThreadId, interactionVisible, viewport]);
  useLayoutEffect(() => {
    // A page requested from a wheel gesture must still be held in place, so the
    // anchor captured for it outranks the in-progress user-scroll flag.
    const holding =
      !!pendingEarlierAnchor.current &&
      pendingEarlierAnchor.current === reading.current?.anchor;
    if (
      pinned.current ||
      (userScrolling.current && !holding) ||
      !reading.current?.anchor
    )
      return;
    const index = rows.findIndex((row) => row.key === reading.current?.anchor);
    const element = viewport();
    if (index < 0 || !element) {
      if (rows.length && earlierAvailable && !earlierLoading && !earlierError)
        void codexService.loadEarlierHistory(activeThreadId);
      return;
    }
    const measurement = virtualizer.measurementsCache[index];
    const anchor = reading.current.anchor;
    const readerMoved = () =>
      userScrolling.current && pendingEarlierAnchor.current !== anchor;
    let frame = 0,
      attempts = 0;
    restoringAnchor.current = true;
    const align = () => {
      if (
        pinned.current ||
        readerMoved() ||
        reading.current?.anchor !== anchor
      )
        return;
      const node = [
        ...element.querySelectorAll<HTMLElement>("[data-codex-row]"),
      ].find((row) => row.dataset.codexRow === anchor);
      if (node) {
        if (reading.current.format === "row")
          element.scrollTop +=
            node.getBoundingClientRect().top -
            element.getBoundingClientRect().top +
            reading.current.offset;
        else if (measurement)
          element.scrollTop = Math.max(
            0,
            measurement.start + reading.current.offset,
          );
        reading.current = {
          ...reading.current,
          format: "row",
          offset:
            reading.current.format === "row"
              ? reading.current.offset
              : element.getBoundingClientRect().top -
                node.getBoundingClientRect().top,
          scrollTop: element.scrollTop,
        };
        frame = requestAnimationFrame(() => {
          if (
            readerMoved() ||
            reading.current?.anchor !== anchor
          )
            return;
          // Remeasuring the loading control can align the old rows before the
          // requested page arrives. Hold the anchor until that page settles.
          if (!earlierLoading && pendingEarlierAnchor.current === anchor)
            pendingEarlierAnchor.current = undefined;
          restoringAnchor.current = false;
          if (reading.current)
            saveReadingPosition(`codex:${activeThreadId}`, reading.current);
        });
        // Prepending a large page remeasures rows for many frames, so a short
        // fixed retry can expire before the anchor row is ever mounted.
      } else if (measurement && attempts++ < (holding ? 60 : 4)) {
        restoringAnchor.current = true;
        element.scrollTop = Math.max(
          0,
          measurement.start + reading.current.offset,
        );
        frame = requestAnimationFrame(align);
      } else if (holding) {
        pendingEarlierAnchor.current = undefined;
        restoringAnchor.current = false;
      }
    };
    align();
    return () => cancelAnimationFrame(frame);
  }, [
    rows,
    totalSize,
    viewport,
    virtualizer,
    earlierAvailable,
    earlierLoading,
    earlierError,
    activeThreadId,
    navigation,
    rowScrollMargin,
  ]);
  useEffect(() => {
    if (!pinned.current) return;
    const frame = requestAnimationFrame(() => {
      if (pinned.current) jumpToBottom("automatic");
    });
    return () => cancelAnimationFrame(frame);
  }, [rows, totalSize, jumpToBottom]);
  useLayoutEffect(() => {
    const element = viewport();
    if (!element) return;
    let followFrame = 0;
    let saveTimer: ReturnType<typeof setTimeout>;
    let rememberFrame = 0;
    let tabFrame = 0;
    let pendingTab: { event: KeyboardEvent; scrollTop: number } | null = null;
    const remember = (persist = true) => {
      if (restoringAnchor.current) return;
      if (
        !userScrolling.current &&
        !pinned.current &&
        reading.current?.anchor
      ) {
        if (persist)
          saveReadingPosition(`codex:${activeThreadId}`, reading.current);
        return;
      }
      const position = captureTranscriptReadingPosition(
        element,
        pinned.current,
        reading.current,
      );
      if (!position) return;
      reading.current = position;
      if (persist)
        saveReadingPosition(`codex:${activeThreadId}`, reading.current);
    };
    let touchStart: { x: number; y: number; identifier: number } | null = null;
    let touchLastY = 0;
    let touchScrolling = false;
    const enableReaderBuffer = () => {
      if (!pinned.current && !readerBufferEnabledRef.current) {
        const top = element.getBoundingClientRect().top;
        const bottom = top + element.clientHeight;
        let readerOffset = 0;
        const reader =
          userScrolling.current && !restoringAnchor.current
            ? [
                ...element.querySelectorAll<HTMLElement>("[data-codex-row]"),
              ].find((row) => {
                const rect = row.getBoundingClientRect();
                if (rect.bottom <= top || rect.top >= bottom) return false;
                readerOffset = rect.top - top;
                return true;
              })
            : undefined;
        const readerKey = reader?.dataset.codexRow;
        // The virtualizer's earlier listener has consumed the actual offset.
        // Finish this one buffer transition before saving or leaving the reader.
        readerBufferEnabledRef.current = true;
        flushSync(() => setReaderBufferEnabled(true));
        if (
          reader?.isConnected &&
          reader.dataset.codexRow === readerKey &&
          element.contains(reader) &&
          viewport() === element
        ) {
          // First mounts can clamp a library size adjustment at the old range.
          // Preserve the user's already-scrolled point, correcting only its residue.
          element.scrollTop +=
            reader.getBoundingClientRect().top -
            element.getBoundingClientRect().top -
            readerOffset;
        }
      }
    };
    const onScroll = () => {
      if (pendingTab && !pendingTab.event.defaultPrevented) {
        const focused = element.ownerDocument.activeElement;
        const moved = element.scrollTop - pendingTab.scrollTop;
        if (
          Math.abs(moved) > 1 &&
          focused !== element &&
          focused !== pendingTab.event.target &&
          element.contains(focused)
        ) {
          // Keep the browser's reveal of a control reached by Tab. Merely
          // moving focus within the visible viewport does not detach it.
          pendingTab = null;
          markUserScroll(moved < 0);
          if (moved < 0) detachFromBottom();
        }
      }
      if (
        pinned.current &&
        !userScrolling.current &&
        !restoringAnchor.current
      ) {
        // Native layout/selection can dispatch scroll while React is committing.
        // Check the resulting range in the existing follow frame, after those
        // writes; real reader input still takes the synchronous path below.
        cancelAnimationFrame(followFrame);
        followFrame = requestAnimationFrame(() => {
          if (
            pinned.current &&
            !userScrolling.current &&
            !restoringAnchor.current &&
            element.clientHeight > 0 &&
            element.scrollHeight - element.scrollTop - element.clientHeight > 4
          )
            jumpToBottom("automatic");
        });
        return;
      }
      if (element.clientHeight === 0) return;
      const distance =
        element.scrollHeight - element.scrollTop - element.clientHeight;
      // The first native wheel frame can move only one pixel. Do not mount
      // rows (and issue size-compensation scrollTo) before that gesture moves.
      if (!readingAway.current || distance > 1) enableReaderBuffer();
      if (restoringAnchor.current) return;
      const atBottom =
        !readingAway.current &&
        element.scrollHeight - element.scrollTop - element.clientHeight <= 1;
      // Wheel return must also end protection when device storage is full or
      // disabled. Anchor-restoration scrolls have already returned above.
      if (atBottom && !pinned.current)
        clearMemoryHistoryWindow(activeThreadId);
      pinned.current = atBottom;
      if (atBottom) userScrolling.current = false;
      setAtBottom(atBottom);
      if (atBottom) {
        readerBufferEnabledRef.current = false;
        setReaderBufferEnabled(false);
      }
      remember(false);
      cancelAnimationFrame(rememberFrame);
      rememberFrame = requestAnimationFrame(() => remember(false));
      // Reading upward pages in older turns before the top becomes a dead end.
      // The reading anchor was just saved above, so the restoration effect
      // keeps this viewport still when the older rows prepend.
      const paging = useSessionSyncStore.getState();
      if (
        shouldLoadEarlierOnScroll({
          scrollTop: element.scrollTop,
          pinnedToBottom: pinned.current,
          cursor: paging.cursors[activeThreadId],
          trimmedAnchor: paging.trimmedHistoryAnchors[activeThreadId],
          loading: paging.earlierLoading[activeThreadId],
          error: paging.earlierErrors[activeThreadId],
        })
      ) {
        anchorBeforeEarlierLoad();
        void codexService.loadEarlierHistory(activeThreadId);
      }
      clearTimeout(saveTimer);
      saveTimer = setTimeout(() => {
        // A completed one-pixel gesture still receives its reading buffer.
        // Preserve the live reading point before ending the user-scroll phase.
        enableReaderBuffer();
        remember();
        userScrolling.current = false;
      }, 150);
    };
    const markUserScroll = (away = false) => {
      // A new gesture supersedes the previous quiet completion. Its first
      // native scroll must arrive before that completion can mount more rows.
      clearTimeout(saveTimer);
      pendingSearchReveal.current = null;
      pendingEarlierAnchor.current = undefined;
      readingAway.current = away;
      userScrolling.current = true;
      restoringAnchor.current = false;
    };
    const detachFromBottom = () => {
      if (!pinned.current) return;
      pinned.current = false;
      setAtBottom(false);
    };
    const onWheel = (event: WheelEvent) => {
      if (
        event.defaultPrevented ||
        event.ctrlKey ||
        event.shiftKey ||
        Math.abs(event.deltaY) <= Math.abs(event.deltaX)
      )
        return;
      const away = event.deltaY < 0;
      if (nestedScrollerOwnsInput(event, element, away ? "up" : "down"))
        return;
      const readyReader =
        !pinned.current &&
        !restoringAnchor.current &&
        reading.current?.atBottom === false &&
        reading.current.scrollTop === element.scrollTop &&
        virtualizer.scrollOffset === element.scrollTop;
      markUserScroll(away);
      // A previous native scroll has already established this reading point.
      // Finish its buffer before the next wheel's default movement begins.
      // First detachment still waits for the native offset in onScroll.
      if (readyReader) enableReaderBuffer();
      // Release before the browser's scroll event so live updates cannot steal
      // even a small upward trackpad movement in the same frame.
      if (away) detachFromBottom();
      else if (
        element.scrollHeight - element.scrollTop - element.clientHeight <=
        1
      )
        jumpToBottom();
    };
    const onTouchStart = (event: TouchEvent) => {
      const touch = event.touches.length === 1 ? event.touches[0] : null;
      touchStart = touch
        ? { x: touch.clientX, y: touch.clientY, identifier: touch.identifier }
        : null;
      touchLastY = touch?.clientY ?? 0;
      touchScrolling = false;
    };
    const onTouchEnd = () => {
      touchStart = null;
      touchScrolling = false;
    };
    const onTouchMove = (event: TouchEvent) => {
      const touch = event.touches.length === 1 ? event.touches[0] : null;
      if (!touch || !touchStart || touch.identifier !== touchStart.identifier) {
        onTouchEnd();
        return;
      }
      const dy = Math.abs(touch.clientY - touchStart.y);
      if (dy > 8 && dy > Math.abs(touch.clientX - touchStart.x))
        touchScrolling = true;
      const direction = touch.clientY - touchLastY;
      touchLastY = touch.clientY;
      if (touchScrolling && direction !== 0) {
        const away = direction > 0;
        if (nestedScrollerOwnsInput(event, element, away ? "up" : "down"))
          return;
        markUserScroll(away);
        if (away) detachFromBottom();
        else if (
          element.scrollHeight - element.scrollTop - element.clientHeight <=
          1
        )
          jumpToBottom();
      }
    };
    const onKey = (event: KeyboardEvent) => {
      if (
        event.key === "Tab" &&
        !event.defaultPrevented &&
        !event.altKey &&
        !event.ctrlKey &&
        !event.metaKey
      ) {
        pendingTab = { event, scrollTop: element.scrollTop };
        cancelAnimationFrame(tabFrame);
        tabFrame = requestAnimationFrame(() => {
          pendingTab = null;
        });
        return;
      }
      if (isTranscriptScrollKey(event)) {
        const away =
          ["ArrowUp", "PageUp", "Home"].includes(event.key) ||
          (event.key === " " && event.shiftKey);
        if (nestedScrollerOwnsInput(event, element, away ? "up" : "down"))
          return;
        markUserScroll(away);
        if (away) detachFromBottom();
        else if (
          element.scrollHeight - element.scrollTop - element.clientHeight <=
          1
        )
          jumpToBottom();
      }
    };
    const onPointer = (event: PointerEvent) => {
      // Only a mouse scrollbar drag counts; clicking text/buttons and touch taps do not.
      const scrollbar =
        event.target instanceof Element
          ? event.target.closest('[data-slot="scroll-area-scrollbar"]')
          : null;
      if (
        event.pointerType === "mouse" &&
        ((scrollbar && rootRef.current?.contains(scrollbar)) ||
          (event.target === element &&
            event.clientX >=
              element.getBoundingClientRect().left + element.clientWidth))
      ) {
        markUserScroll();
        detachFromBottom();
      }
    };
    element.addEventListener("scroll", onScroll, { passive: true });
    element.addEventListener("wheel", onWheel, { passive: true });
    element.addEventListener("touchstart", onTouchStart, { passive: true });
    element.addEventListener("touchmove", onTouchMove, { passive: true });
    element.addEventListener("touchend", onTouchEnd, { passive: true });
    element.addEventListener("touchcancel", onTouchEnd, { passive: true });
    element.addEventListener("keydown", onKey);
    rootRef.current?.addEventListener("pointerdown", onPointer);
    const root = rootRef.current;
    return () => {
      element.removeEventListener("scroll", onScroll);
      element.removeEventListener("wheel", onWheel);
      cancelAnimationFrame(followFrame);
      cancelAnimationFrame(tabFrame);
      element.removeEventListener("touchstart", onTouchStart);
      element.removeEventListener("touchmove", onTouchMove);
      element.removeEventListener("touchend", onTouchEnd);
      element.removeEventListener("touchcancel", onTouchEnd);
      element.removeEventListener("keydown", onKey);
      root?.removeEventListener("pointerdown", onPointer);
      clearTimeout(saveTimer);
      remember();
      cancelAnimationFrame(rememberFrame);
      positions.delete(activeThreadId);
      if (isCodexTranscriptDormant(activeThreadId)) return;
      positions.set(activeThreadId, {
        measurements:
          virtualizer.measurementsCache.length <= 3000
            ? [...virtualizer.measurementsCache]
            : [],
        width: window.innerWidth,
        disclosure: disclosure.current,
        openedWork: openedWorkRef.current,
      });
      if (positions.size > 50) positions.delete(positions.keys().next().value!);
    };
  }, [activeThreadId, viewport, virtualizer, jumpToBottom]);
  const pendingPinnedResize = useRef(false);
  useLayoutEffect(() => {
    if (pendingSteeringCardReveal.current) {
      pendingSteeringCardReveal.current = false;
      if (pinned.current && transcriptVisible && isAgentInteractionVisible()) {
        jumpToBottom();
        revealLatestInCardList(latestRef.current);
      }
    }
    if (!pendingPinnedResize.current) return;
    pendingPinnedResize.current = false;
    // The virtualizer's following commit also moves the trailing padding and
    // latest marker. Complete only that resize's follow before its paint.
    if (pinned.current) jumpToBottom("automatic");
  });
  const lastRowKey = rows.at(-1)?.key;
  const lastMountedKey = virtualizer.getVirtualItems().at(-1)?.key;
  useLayoutEffect(() => {
    let frame = 0;
    const element = viewport();
    const content = contentRef.current;
    const lastRow = element?.querySelector<HTMLElement>(
      `[data-index="${rows.length - 1}"]`,
    );
    const observer = new ResizeObserver((entries) => {
      if (!pinned.current) return;
      cancelAnimationFrame(frame);
      // Absolute row content can grow before its measured totalSize wrapper.
      // Follow its delivered height before paint; viewport changes keep the
      // existing RAF boundary and readers who detached are never moved.
      if (
        lastRow?.isConnected &&
        entries.some(
          (entry) => entry.target === lastRow || entry.target === content,
        )
      ) {
        pendingPinnedResize.current = true;
        jumpToBottom("automatic");
        return;
      }
      frame = requestAnimationFrame(() => {
        if (pinned.current) jumpToBottom("automatic");
      });
    });
    if (element) observer.observe(element);
    if (content) observer.observe(content);
    if (lastRow) observer.observe(lastRow);
    return () => {
      pendingPinnedResize.current = false;
      observer.disconnect();
      cancelAnimationFrame(frame);
    };
  }, [jumpToBottom, viewport, rows.length, lastRowKey, lastMountedKey]);

  return (
    <div
      className={`codex-presentation relative flex-1 flex flex-col min-h-0 ${fillHeight ? "h-full" : ""}`}
    >
      <ThreadWorkflowToolbar
        threadId={activeThreadId}
        rows={workflow.messages}
        turns={workflow.turns}
        title={title ?? undefined}
        running={runtime.running}
        inspection={inspection}
        historyComplete={!earlierAvailable}
        historyLoadingEarlier={earlierLoading}
        onLoadEarlier={() => codexService.loadEarlierHistory(activeThreadId)}
        onNavigate={navigateToMessage}
        onPrepareMatch={prepareSearchMatch}
        onCloseSearch={focusTranscript}
      />
      <ThreadUserNavigationRail
        rows={workflow.messages}
        onNavigate={navigateToMessage}
        activeTurnIds={visibleTurns}
      />
      <ResponseSelectionAnnotations
        threadId={activeThreadId}
        contentRef={contentRef}
        getViewport={viewport}
        disabled={inspection}
      />
      <div className="flex-1 min-h-0 overflow-hidden">
        <ScrollArea
          ref={rootRef}
          className="codex-transcript-scroll-area h-full px-4 pb-4"
          viewportProps={{
            role: "region",
            "aria-label": t("transcript.region"),
            tabIndex: 0,
          }}
        >
          <div
            ref={contentRef}
            className="codex-transcript-surface thread-surface mx-auto py-4"
          >
            {earlierPager.mounted && (
              <div className="session-earlier-history">
                <button
                  ref={earlierPager.ref}
                  type="button"
                  tabIndex={-1}
                  aria-disabled={
                    earlierLoading || !earlierAvailable || undefined
                  }
                  onClick={() => {
                    if (earlierLoading || !earlierAvailable) return;
                    anchorBeforeEarlierLoad();
                    void codexService.loadEarlierHistory(activeThreadId);
                  }}
                >
                  {earlierLoading
                    ? "正在加载更早消息…"
                    : earlierError
                      ? "重试加载更早消息"
                      : "加载更早消息"}
                </button>
                {earlierError && (
                  <span role="status" title={earlierError}>
                    加载失败：{earlierError}
                  </span>
                )}
              </div>
            )}
            <GoalTranscriptAnnouncements
              announcements={goalSlots.before}
              placement="before"
            />
            {completionSlot?.afterRow === null && completionTarget && (
              <GoalCompletionFallback
                threadId={activeThreadId}
                turnId={completionTarget.turnId}
              />
            )}
            <CodexSteeringEchoes echoes={steeringSlots.beforeRows} />
            <div
              ref={rowListRef}
              style={{
                height: totalSize,
                position: "relative",
                overflowAnchor: "none",
              }}
            >
              <HistoryPrependSnapshot
                rows={rows}
                capture={captureEarlierReadingPosition}
                hold={holdEarlierReadingPosition}
              />
              {virtualizer.getVirtualItems().map((item) => {
                const row = transcriptRowForVirtualItem(rows, item);
                if (!row) return null;
                let state = disclosure.current.get(row.key);
                if (!state) {
                  state = new Map();
                  disclosure.current.set(row.key, state);
                }
                return (
                  <div
                    key={item.key}
                    ref={virtualizer.measureElement}
                    data-index={item.index}
                    data-codex-row={row.key}
                    style={{
                      position: "absolute",
                      top: 0,
                      left: 0,
                      width: "100%",
                      transform: `translateY(${item.start - rowScrollMargin}px)`,
                      paddingBottom: 16,
                    }}
                  >
                    <RowStateContext.Provider value={state}>
                      <TranscriptRowBoundary
                        threadId={activeThreadId}
                        rowKey={row.key}
                      >
                        <ThreadMessage
                          row={row}
                          onToggleWork={toggleWork}
                          retryNotice={
                            row.work?.turnId === turnTiming?.turnId
                              ? retryNotice
                              : undefined
                          }
                          hasLiveMessage={
                            !!streamingMessage?.length &&
                            row.work?.turnId ===
                              streamingMessage.turnId
                          }
                          activityBlock={
                            liveTurnId &&
                            (row.work?.turnId === liveTurnId || row.activity?.turnId === liveTurnId)
                              ? activityBlock
                              : undefined
                          }
                          pauseActivity={
                            !!row.activity && row.activity.turnId !== liveTurnId
                          }
                          nativeEditUser={
                            row.key === workflow.lastUserRowId
                          }
                          alwaysShowAssistantActions={
                            row.key === persistentAssistantRowId
                          }
                          getHookRuns={rowHooks}
                        />
                        <CodexSteeringEchoes echoes={steeringSlots.afterRow.get(row.key)} />
                        <GoalTranscriptAnnouncements
                          announcements={goalSlots.afterRow.get(
                            row.key,
                          )}
                        />
                        {modelChangeSlots.has(row.key) && (
                          <ModelChangeAnnouncements changes={modelChangeSlots.get(row.key)} />
                        )}
                        {completionSlot?.afterRow === row.key &&
                          completionTarget && (
                            <GoalCompletionFallback
                              threadId={activeThreadId}
                              turnId={completionTarget.turnId}
                            />
                          )}
                      </TranscriptRowBoundary>
                    </RowStateContext.Provider>
                  </div>
                );
              })}
            </div>
            <CodexSteeringEchoes echoes={steeringSlots.beforeStream} />
            {streamingMessage && (
              <TranscriptRowBoundary
                key={`${streamingMessage.turnId}:${streamingMessage.itemId}`}
                threadId={activeThreadId}
                rowKey={`stream:${streamingMessage.turnId}:${streamingMessage.itemId}`}
              >
                <div className="py-1" data-codex-live-message>
                  <AgentMessageItem
                    text=""
                    threadId={activeThreadId}
                    itemId={streamingMessage.itemId}
                    turnId={streamingMessage.turnId}
                    streaming
                    streamingSegments={
                      streamingMessage.preview
                        ? undefined
                        : streamingMessage.segments
                    }
                    streamingCurrent={streamingMessage.current}
                    streamingPreview={streamingMessage.preview}
                  />
                  {turnTiming?.turnId === streamingMessage.turnId && (
                    <MessageTimestamp
                      fallback={{
                        ms: turnTiming.startedAtMs,
                        label: "轮次开始",
                      }}
                    />
                  )}
                </div>
              </TranscriptRowBoundary>
            )}
            <CodexSteeringEchoes echoes={steeringSlots.afterStream} />
            <div className="space-y-2">
              <CodexDeliveryEchoes threadId={activeThreadId} events={events} />
              <CodexHistoryNotice
                loading={loading}
                loaded={loaded && !needsCodexTranscriptRestore(activeThreadId)}
                error={historyError}
                onRetry={() => {
                  if (inspection) {
                    void codexService
                      .loadThreadHistory(activeThreadId, undefined, {
                        background: true,
                        recent: true,
                      })
                      .catch(() => {});
                  } else requestSessionHistorySync(activeThreadId);
                }}
              />
              <ApprovalItem currentThreadId={activeThreadId} />
              <WorkingIndicator
                threadId={activeThreadId}
                turnTiming={turnTiming}
                liveTurnId={liveTurnId}
                retryNotice={retryNotice}
                hasLiveMessage={liveOutput}
                status={standaloneStatus}
                showWorkNotice={!hasWorkHeader}
              />
              <RequestUserInputItem currentThreadId={activeThreadId} />
              <ElicitationItem currentThreadId={activeThreadId} />
              <PermissionsItem currentThreadId={activeThreadId} />
              <div className="flex items-start justify-end gap-2 py-1">
                <CodexProtocolRecords
                  events={events}
                  threadId={activeThreadId}
                />
                <ThreadSources
                  key={`sources:${activeThreadId}`}
                  threadId={activeThreadId}
                  events={events}
                />
              </div>
              <div ref={latestRef} data-session-latest style={{ height: 1 }} />
            </div>
          </div>
        </ScrollArea>
      </div>
      <CodexSystemRecords
        key={`records:${activeThreadId}`}
        threadId={activeThreadId}
        count={closedRecordCount}
      />
      <CodexAccessNotice
        key={`access:${activeThreadId}`}
        threadId={activeThreadId}
        suppressStatus={Boolean(historyError)}
      />
      {(!isAtBottom || latestClippedByList) && (
        <ScrollToBottomButton
          onActivate={(event) => {
            const element = viewport();
            if (event.type === "click" && event.detail === 0) {
              // Keyboard reading in a split pane does not select its composer.
              event.stopPropagation();
              element?.focus({ preventScroll: true });
            }
            jumpToBottom();
            revealLatestInCardList(latestRef.current);
          }}
          label={t("transcript.latest")}
          newMessagesAriaLabel={
            hasNewMessages ? t("transcript.latestWithNewMessages") : undefined
          }
        />
      )}
    </div>
  );
});

export default function LoadedCodexTranscript(props: {
  activeThreadId: string;
  fillHeight: boolean;
  inspection: boolean;
}) {
  return (
    <GoalCompletionScope
      key={props.activeThreadId}
      threadId={props.activeThreadId}
    >
      <CodexTranscript {...props} />
    </GoalCompletionScope>
  );
}
