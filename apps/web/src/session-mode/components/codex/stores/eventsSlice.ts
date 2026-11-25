import { withoutToolTranscriptEvent } from "@session/services/codexTranscriptVisibility";
import { isCodexTranscriptDormant } from "@session/services/codexTranscriptActivity";
import {
  acceptTurnStart,
  verifiedTurnDuration,
} from "@session/utils/codexRuntimeState";
import type { StateCreator } from "zustand";
import type { ServerNotification } from "@session/bindings";
import type { ThreadGoal, ThreadTokenUsage } from "@session/bindings/v2";
import {
  isThreadGoalForThread,
  sameThreadGoal,
  threadGoalVersions,
} from "@session/services/threadGoalState";
import {
  appendStreamingTextPreview,
  createStreamingTextPreview,
  copyTranscriptText,
  estimateTranscriptBytes,
  materializeStreamingTextPreview,
  STREAMING_TEXT_SEGMENT_CHARS,
  STREAMING_TEXT_LIMIT,
  type StreamingTextPreview,
} from "@session/services/codexTranscriptMemoryBudget";
import { recordTranscriptTraffic } from "@session/services/sessionMemoryPressure";
import { nativeRetryReason } from "@session/utils/nativeRetryReason";
import {
  agentMessageBodyPriority,
  agentMessageWithPartialText,
} from "@session/utils/agentMessageBody";
import { appendTranscriptEvent, type DeltaEvent } from "./eventUtils";
import type { CodexStore, EventsSlice, TurnTiming } from "./types";

function observeGoal(state: CodexStore, threadId: string, goal: ThreadGoal) {
  const previousCompletion = state.completedGoalMap[threadId];
  const completion = goal.status === "complete" ? goal : undefined;
  const sameGoal = sameThreadGoal(state.goalMap[threadId], goal);
  const sameCompletion = sameThreadGoal(previousCompletion, completion);
  if (sameGoal && sameCompletion) return state;
  let completedGoalMap = state.completedGoalMap;
  if (!sameCompletion) {
    completedGoalMap = { ...completedGoalMap };
    if (completion) completedGoalMap[threadId] = completion;
    else delete completedGoalMap[threadId];
  }
  return {
    goalMap: sameGoal ? state.goalMap : { ...state.goalMap, [threadId]: goal },
    completedGoalMap,
  };
}

function tokenUsageState(
  state: CodexStore,
  threadId: string,
  data: ThreadTokenUsage,
) {
  const previous = state.tokenUsageMap[threadId];
  const sameBreakdown = (
    left: ThreadTokenUsage["total"],
    right: ThreadTokenUsage["total"],
  ) =>
    Object.keys(left).length === Object.keys(right).length &&
    (Object.keys(right) as Array<keyof ThreadTokenUsage["total"]>).every(
      (key) => left[key] === right[key],
    );
  if (
    previous &&
    previous.modelContextWindow === data.modelContextWindow &&
    sameBreakdown(previous.total, data.total) &&
    sameBreakdown(previous.last, data.last)
  )
    return state;
  return { tokenUsageMap: { ...state.tokenUsageMap, [threadId]: data } };
}

function appendTextSegments(
  segments: string[],
  current: string,
  delta: string,
) {
  const combined = `${current}${delta}`;
  const completeLength =
    Math.floor(combined.length / STREAMING_TEXT_SEGMENT_CHARS) *
    STREAMING_TEXT_SEGMENT_CHARS;
  if (!completeLength) return { segments, current: combined };
  const nextSegments = [...segments];
  for (
    let offset = 0;
    offset < completeLength;
    offset += STREAMING_TEXT_SEGMENT_CHARS
  )
    nextSegments.push(
      copyTranscriptText(
        combined.slice(offset, offset + STREAMING_TEXT_SEGMENT_CHARS),
      ),
    );
  return {
    segments: nextSegments,
    current: copyTranscriptText(combined.slice(completeLength)),
  };
}

function appendLargeTextSegment(
  segments: string[],
  current: string,
  delta: string,
) {
  const nextSegments = current
    ? [...segments, copyTranscriptText(current)]
    : [...segments];
  // Large deltas already exceed the live Markdown parse tail. Keep one detached,
  // bounded string instead of copying it into many 8 KiB strings and joins.
  nextSegments.push(copyTranscriptText(delta));
  return { segments: nextSegments, current: "" };
}

function isCurrentTurn(state: CodexStore, threadId: string, turnId: string) {
  const timing = state.turnTimingMap[threadId];
  return (
    !timing || (timing.turnId === turnId && timing.status === "inProgress")
  );
}

function boundedRetryText(value: string, limit: number) {
  return copyTranscriptText(
    value.length > limit ? value.slice(0, limit - 1) + "…" : value,
  );
}

function clearsRetryNotice(
  state: CodexStore,
  threadId: string,
  turnId: string,
  event: ServerNotification,
) {
  if (event.method === "turn/started")
    return (
      turnId !== event.params.turn.id &&
      acceptTurnStart(state.turnTimingMap[threadId], event.params.turn)
    );
  if (event.method === "turn/completed")
    return event.params.turn.id === turnId;
  if (event.method === "error")
    return !event.params.willRetry && event.params.turnId === turnId;
  if (event.method === "thread/status/changed")
    return event.params.status.type === "systemError";
  if (event.method === "item/started" || event.method === "item/completed")
    return (
      event.params.turnId === turnId &&
      (event.params.item.type === "agentMessage" ||
        event.params.item.type === "reasoning")
    );
  return false;
}

function hasTurnDelta(
  threadId: string,
  turnId: string,
  events: DeltaEvent[],
) {
  return events.some(
    (event) =>
      event.params.threadId === threadId &&
      event.params.turnId === turnId &&
      !!event.params.delta,
  );
}

export const createEventsSlice: StateCreator<
  CodexStore,
  [],
  [],
  EventsSlice
> = (set) => ({
  events: {},
  streamingAgentMessages: {},
  historyLoadedMap: {},
  historyLoadingMap: {},
  historyErrorMap: {},
  threadStatusMap: {},
  turnTimingMap: {},
  commandStatusMap: {},
  commandDurationMap: {},
  retryNoticeMap: {},
  tokenUsageMap: {},
  goalMap: {},
  completedGoalMap: {},
  goalScopeVersion: 0,
  goalEnabled: false,

  addEvent: (threadId: string, event: ServerNotification) => {
    const visibleEvent = withoutToolTranscriptEvent(event);
    if (!visibleEvent) return;
    event = visibleEvent;
    // These statistics already have their own store; they never produce a row.
    if (event.method === "thread/tokenUsage/updated") {
      const usage = event.params.tokenUsage;
      set((state) => tokenUsageState(state, threadId, usage));
      // appendTranscriptEvent excludes this metadata from the transcript.
    }
    // Goal state is lifecycle metadata, never a retained transcript body. The
    // revision still advances for identical observations so older reads lose.
    if (event.method === "thread/goal/updated") {
      const goal = event.params.goal;
      if (!isThreadGoalForThread(goal, threadId)) return;
      threadGoalVersions.touch(threadId);
      set((state: CodexStore) => observeGoal(state, threadId, goal));
      return;
    }
    if (event.method === "thread/goal/cleared") {
      threadGoalVersions.touch(threadId);
      set((state: CodexStore) => {
        if (!state.goalMap[threadId]) return state;
        const goalMap = { ...state.goalMap };
        delete goalMap[threadId];
        return { goalMap };
      });
      return;
    }
    set((state: CodexStore) => {
      const existingEvents = state.events[threadId] || [];
      let filteredEvents = existingEvents;
      let streamingAgentMessages = state.streamingAgentMessages ?? {};
      const streaming = streamingAgentMessages[threadId];
      const clearStreaming = () => {
        if (streamingAgentMessages === state.streamingAgentMessages)
          streamingAgentMessages = { ...streamingAgentMessages };
        delete streamingAgentMessages[threadId];
      };
      if (streaming) {
        const turn =
          event.method === "turn/completed" &&
          event.params.turn.id === streaming.turnId
            ? event.params.turn
            : undefined;
        const item =
          event.method === "item/completed" &&
          event.params.turnId === streaming.turnId &&
          event.params.item.type === "agentMessage" &&
          event.params.item.id === streaming.itemId
            ? event.params.item
            : turn?.items.find(
                (candidate) =>
                  candidate.type === "agentMessage" &&
                  candidate.id === streaming.itemId,
              );
        const failed =
          (event.method === "error" &&
            !event.params.willRetry &&
            event.params.turnId === streaming.turnId) ||
          (event.method === "thread/status/changed" &&
            event.params.status.type === "systemError" &&
            state.turnTimingMap[threadId]?.turnId === streaming.turnId);
        if (item || turn || failed) {
          if (
            (!item || agentMessageBodyPriority(item) === 0) &&
            !isCodexTranscriptDormant(threadId)
          ) {
            const partialText = streaming.preview
              ? materializeStreamingTextPreview(streaming.preview)
              : `${streaming.segments.join("")}${streaming.current}`;
            if (item?.type === "agentMessage" && /\S/.test(partialText)) {
              const reply = agentMessageWithPartialText(item, partialText);
              if (event.method === "item/completed")
                event = { ...event, params: { ...event.params, item: reply } };
              else if (event.method === "turn/completed")
                event = {
                  ...event,
                  params: {
                    ...event.params,
                    turn: {
                      ...event.params.turn,
                      items: event.params.turn.items.map((candidate) =>
                        candidate === item ? reply : candidate,
                      ),
                    },
                  },
                };
            } else if (!item && partialText) {
              // Interrupted turns may omit the item snapshot entirely.
              filteredEvents = appendTranscriptEvent(filteredEvents, {
                method: "item/agentMessage/delta",
                params: {
                  threadId,
                  turnId: streaming.turnId,
                  itemId: streaming.itemId,
                  delta: partialText,
                },
              });
            }
          }
          clearStreaming();
        }
      }
      // Each retry emits another error, so keeping them out of the transcript
      // is what stops "Reconnecting... 1/5" from stacking up five lines.
      let isRetryNotice = false;
      let retryNoticeMap = state.retryNoticeMap;
      const previousRetry = retryNoticeMap[threadId];
      if (event.method === "error" && event.params.willRetry) {
        isRetryNotice = true;
        const { turnId, error } = event.params;
        if (
          typeof error?.message === "string" &&
          isCurrentTurn(state, threadId, turnId)
        ) {
          const additionalDetails =
            typeof error.additionalDetails === "string"
              ? boundedRetryText(error.additionalDetails, 2048)
              : null;
          retryNoticeMap = {
            ...retryNoticeMap,
            [threadId]: {
              turnId,
              message: boundedRetryText(error.message, 512),
              additionalDetails,
              reason: nativeRetryReason(error.codexErrorInfo, additionalDetails),
            },
          };
        }
      } else if (
        previousRetry &&
        clearsRetryNotice(state, threadId, previousRetry.turnId, event)
      ) {
        const { [threadId]: _cleared, ...rest } = retryNoticeMap;
        retryNoticeMap = rest;
      }

      // Deduplicate turn/diff/updated events
      // If this is a turn/diff/updated event, remove previous ones with the same turnId
      if (event.method === "turn/diff/updated") {
        const newTurnId = event.params.turnId;
        filteredEvents = existingEvents.filter((e) => {
          if (e.method !== "turn/diff/updated") return true;
          const existingTurnId = e.params.turnId;
          return existingTurnId !== newTurnId;
        });
      }

      let nextThreadEvents = isRetryNotice
        ? existingEvents
        : appendTranscriptEvent(filteredEvents, event);
      if (isCodexTranscriptDormant(threadId)) nextThreadEvents = existingEvents;
      if (
        nextThreadEvents !== existingEvents &&
        nextThreadEvents.length === existingEvents.length &&
        nextThreadEvents.every(
          (entry, index) => entry === existingEvents[index],
        )
      )
        nextThreadEvents = existingEvents;
      const newEvents =
        isRetryNotice || nextThreadEvents === existingEvents
          ? state.events
          : {
              ...state.events,
              [threadId]: nextThreadEvents,
            };
      const eventsChanged = newEvents !== state.events;

      let threadStatusMap = state.threadStatusMap;
      if (event.method === "thread/status/changed") {
        // A native same-value confirmation also invalidates older in-flight
        // activity reads. Preserve this authority identity without a new row.
        threadStatusMap = {
          ...threadStatusMap,
          [threadId]: event.params.status,
        };
      }

      // Turn events own timing; systemError also ends progress when completion
      // was lost. An ordinary thread status alone cannot revive a finished turn.
      let turnTimingMap = state.turnTimingMap;
      let currentTurnId = state.currentTurnId;
      if (event.method === "turn/started") {
        const { turn } = event.params;
        if (!acceptTurnStart(turnTimingMap[threadId], turn)) return state;
        if (threadStatusMap[threadId]?.type === "systemError")
          threadStatusMap = {
            ...threadStatusMap,
            [threadId]: { type: "active", activeFlags: [] },
          };
        if (state.currentThreadId === threadId) currentTurnId = turn.id;
        turnTimingMap = {
          ...turnTimingMap,
          [threadId]: {
            turnId: turn.id,
            startedAtMs:
              typeof turn.startedAt === "number"
                ? turn.startedAt * 1000
                : turnTimingMap[threadId]?.turnId === turn.id
                  ? turnTimingMap[threadId].startedAtMs
                  : Date.now(),
            durationMs: null,
            status: "inProgress",
          } satisfies TurnTiming,
        };
      } else if (event.method === "turn/completed") {
        const { turn } = event.params;
        const existing = turnTimingMap[threadId];
        // Only update if this completion matches the turn we're tracking (or we have none tracked).
        if (!existing || existing.turnId === turn.id) {
          if (state.currentThreadId === threadId && currentTurnId === turn.id)
            currentTurnId = null;
          turnTimingMap = {
            ...turnTimingMap,

            [threadId]: {
              turnId: turn.id,
              startedAtMs:
                existing?.startedAtMs ??
                (typeof turn.startedAt === "number"
                  ? turn.startedAt * 1000
                  : Date.now()),
              durationMs: verifiedTurnDuration(
                turn.durationMs,
                existing?.durationMs,
              ),
              status: turn.status === "inProgress" ? "completed" : turn.status,
            },
          };
        }
      } else if (
        event.method === "thread/status/changed" &&
        event.params.status.type === "systemError"
      ) {
        const existing = turnTimingMap[threadId];
        if (existing?.status === "inProgress") {
          turnTimingMap = {
            ...turnTimingMap,
            [threadId]: {
              ...existing,
              durationMs: Date.now() - existing.startedAtMs,
              status: "failed",
            },
          };
        }
        if (state.currentThreadId === threadId) currentTurnId = null;
      } else if (event.method === "error") {
        // A non-retryable error may arrive without any turn/completed, so mark
        // the turn failed here or the UI shows "Working..." forever.
        const existing = turnTimingMap[threadId];
        if (
          (!existing ||
            (existing.turnId === event.params.turnId &&
              existing.status === "inProgress")) &&
          !event.params.willRetry
        ) {
          threadStatusMap = {
            ...threadStatusMap,
            [threadId]: { type: "systemError" },
          };
          if (
            state.currentThreadId === threadId &&
            currentTurnId === event.params.turnId
          )
            currentTurnId = null;
          turnTimingMap = {
            ...turnTimingMap,
            [threadId]: {
              turnId: event.params.turnId,
              startedAtMs: existing?.startedAtMs ?? Date.now(),
              durationMs: existing ? Date.now() - existing.startedAtMs : null,
              status: "failed",
            },
          };
        }
      }

      // Only events accepted by the safe projection above can update tool state.
      // Keep native command timing without retaining the command output body.
      let commandStatusMap = state.commandStatusMap;
      let commandDurationMap = state.commandDurationMap;
      if (
        (event.method === "item/started" ||
          event.method === "item/completed") &&
        event.params.item.type === "commandExecution"
      ) {
        const item = event.params.item;
        const previousStatus = commandStatusMap[item.id];
        const lateStart =
          event.method === "item/started" &&
          previousStatus !== undefined &&
          previousStatus !== "inProgress";
        if (!lateStart && previousStatus !== item.status)
          commandStatusMap = { ...commandStatusMap, [item.id]: item.status };
        if (event.method === "item/completed") {
          const duration = verifiedTurnDuration(
            item.durationMs,
            commandDurationMap[item.id],
          );
          if (duration !== commandDurationMap[item.id])
            commandDurationMap = { ...commandDurationMap, [item.id]: duration };
        }
      }

      if (
        !eventsChanged &&
        streamingAgentMessages === state.streamingAgentMessages &&
        threadStatusMap === state.threadStatusMap &&
        turnTimingMap === state.turnTimingMap &&
        currentTurnId === state.currentTurnId &&
        commandStatusMap === state.commandStatusMap &&
        commandDurationMap === state.commandDurationMap &&
        retryNoticeMap === state.retryNoticeMap
      )
        return state;
      return {
        ...(eventsChanged ? { events: newEvents } : {}),
        ...(streamingAgentMessages !== state.streamingAgentMessages
          ? { streamingAgentMessages }
          : {}),
        threadStatusMap,
        turnTimingMap,
        currentTurnId,
        commandStatusMap,
        commandDurationMap,
        retryNoticeMap,
      };
    });
  },

  addTranscriptDeltas: (threadId: string, events: DeltaEvent[]) => {
    if (!events.length || isCodexTranscriptDormant(threadId)) return;
    set((state: CodexStore) => {
      const existingEvents = state.events[threadId] ?? [];
      let nextEvents = existingEvents;
      for (const event of events)
        nextEvents = appendTranscriptEvent(nextEvents, event);

      let retryNoticeMap = state.retryNoticeMap;
      const retry = retryNoticeMap[threadId];
      if (retry && hasTurnDelta(threadId, retry.turnId, events)) {
        const { [threadId]: _cleared, ...rest } = retryNoticeMap;
        retryNoticeMap = rest;
      }
      if (
        nextEvents === existingEvents &&
        retryNoticeMap === state.retryNoticeMap
      )
        return state;
      return {
        ...(nextEvents !== existingEvents
          ? { events: { ...state.events, [threadId]: nextEvents } }
          : {}),
        retryNoticeMap,
      };
    });
  },

  setStreamingAgentDeltas: (threadId: string, events: DeltaEvent[]) => {
    if (!events.length || isCodexTranscriptDormant(threadId)) return;
    set((state: CodexStore) => {
      let current = state.streamingAgentMessages?.[threadId];
      const appendDelta = (event: DeltaEvent, delta: string) => {
        const sameItem =
          current?.turnId === event.params.turnId &&
          current.itemId === event.params.itemId;
        let segments: string[] = [];
        let currentText = "";
        let length = delta.length;
        let preview: StreamingTextPreview | undefined;
        if (sameItem && current?.preview) {
          preview = appendStreamingTextPreview(current.preview, delta);
          length = STREAMING_TEXT_LIMIT;
        } else if (sameItem && current) {
          length = current.length + delta.length;
          if (length > STREAMING_TEXT_LIMIT) {
            const text = `${current.segments.join("")}${current.current}${delta}`;
            preview = createStreamingTextPreview(text);
            length = STREAMING_TEXT_LIMIT;
          } else if (delta.length > STREAMING_TEXT_SEGMENT_CHARS * 2) {
            const appended = appendLargeTextSegment(
              current.segments,
              current.current,
              delta,
            );
            segments = appended.segments;
            currentText = appended.current;
          } else {
            const appended = appendTextSegments(
              current.segments,
              current.current,
              delta,
            );
            segments = appended.segments;
            currentText = appended.current;
          }
        } else {
          if (delta.length > STREAMING_TEXT_LIMIT) {
            preview = createStreamingTextPreview(delta);
            length = STREAMING_TEXT_LIMIT;
          } else if (delta.length > STREAMING_TEXT_SEGMENT_CHARS * 2) {
            const appended = appendLargeTextSegment([], "", delta);
            segments = appended.segments;
            currentText = appended.current;
          } else {
            const appended = appendTextSegments([], "", delta);
            segments = appended.segments;
            currentText = appended.current;
          }
        }
        current = {
          turnId: event.params.turnId,
          itemId: event.params.itemId,
          segments,
          current: currentText,
          length,
          ...(preview ? { preview } : {}),
        };
      };
      let pendingEvent: DeltaEvent | undefined;
      let pendingParts: string[] = [];
      let pendingLength = 0;
      const flushPending = () => {
        if (!pendingEvent) return;
        appendDelta(
          pendingEvent,
          pendingParts.length === 1 ? pendingParts[0]! : pendingParts.join(""),
        );
        pendingEvent = undefined;
        pendingParts = [];
        pendingLength = 0;
      };
      for (const event of events) {
        if (event.method !== "item/agentMessage/delta") {
          flushPending();
          continue;
        }
        // Traffic pressure is based on the original notifications and must not
        // change when their display-only text is coalesced below.
        recordTranscriptTraffic(estimateTranscriptBytes(event));
        const delta = event.params.delta;
        if (!delta) {
          flushPending();
          continue;
        }
        const sameBatchItem =
          pendingEvent?.params.turnId === event.params.turnId &&
          pendingEvent.params.itemId === event.params.itemId;
        if (
          !sameBatchItem ||
          pendingLength + delta.length > STREAMING_TEXT_LIMIT
        )
          flushPending();
        pendingEvent ??= event;
        pendingParts.push(delta);
        pendingLength += delta.length;
        if (pendingLength >= STREAMING_TEXT_LIMIT) flushPending();
      }
      flushPending();
      if (!current || current === state.streamingAgentMessages?.[threadId])
        return state;
      let retryNoticeMap = state.retryNoticeMap;
      const retry = retryNoticeMap[threadId];
      if (retry && hasTurnDelta(threadId, retry.turnId, events)) {
        const { [threadId]: _cleared, ...rest } = retryNoticeMap;
        retryNoticeMap = rest;
      }
      return {
        streamingAgentMessages: {
          ...(state.streamingAgentMessages ?? {}),
          [threadId]: current,
        },
        ...(retryNoticeMap !== state.retryNoticeMap ? { retryNoticeMap } : {}),
      };
    });
  },

  setTokenUsage: (threadId: string, data: ThreadTokenUsage) => {
    set((state) => tokenUsageState(state, threadId, data));
  },

  setGoal: (threadId: string, goal: ThreadGoal) => {
    if (!isThreadGoalForThread(goal, threadId)) return;
    threadGoalVersions.touch(threadId);
    set((state: CodexStore) => observeGoal(state, threadId, goal));
  },

  clearGoal: (threadId: string) => {
    threadGoalVersions.touch(threadId);
    set((state: CodexStore) => {
      if (!state.goalMap[threadId]) return state;
      const newGoalMap = { ...state.goalMap };
      delete newGoalMap[threadId];
      return { goalMap: newGoalMap };
    });
  },

  setGoalEnabled: (goalEnabled: boolean) => {
    set({ goalEnabled });
  },
});
