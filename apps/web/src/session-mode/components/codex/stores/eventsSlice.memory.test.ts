import { beforeEach, expect, it } from "vitest";
import type { ServerNotification } from "@session/bindings";
import { useCodexStore } from "./useCodexStore";
import { buildThreadRows } from "../thread/threadRows";
import { mergeThreadHistory } from "@session/utils/mergeThreadHistory";
import {
  trackCodexTranscript,
  markCodexTranscriptDormant,
  retainCodexTranscript,
  forgetCodexTranscript,
} from "@session/services/codexTranscriptActivity";
import {
  materializeStreamingTextPreview,
  STREAMING_TEXT_LIMIT,
} from "@session/services/codexTranscriptMemoryBudget";
beforeEach(() =>
  useCodexStore.setState({
    events: {},
    streamingAgentMessages: {},
    commandStatusMap: {},
    commandDurationMap: {},
  }),
);
const command = (method: "item/started" | "item/completed", turnId = "turn") =>
  ({
    method,
    params: {
      threadId: "thread",
      turnId,
      item: {
        id: "cmd",
        type: "commandExecution",
        command: "test",
        commandActions: [],
        status: method === "item/started" ? "inProgress" : "completed",
        aggregatedOutput: method === "item/started" ? null : "passed",
        durationMs: 7,
      },
    },
  }) as any;

it("keeps dormant tasks live without retaining snapshots or deltas, and resumes visible streaming", () => {
  const id = "sleeping";
  trackCodexTranscript(id);
  markCodexTranscriptDormant(id);
  const store = useCodexStore.getState();
  const delta = {
    method: "item/agentMessage/delta",
    params: {
      threadId: id,
      turnId: "live",
      itemId: "answer",
      delta: "payload",
    },
  } as any;
  store.addEvent(id, {
    method: "turn/started",
    params: {
      threadId: id,
      turn: { id: "live", startedAt: 1, status: "inProgress", items: [] },
    },
  } as any);
  expect(useCodexStore.getState().turnTimingMap[id].status).toBe("inProgress");
  for (let i = 0; i < 100; i++) {
    store.setStreamingAgentDeltas(id, [delta]);
    store.addTranscriptDeltas(id, [delta]);
    store.addEvent(id, {
      method: "item/completed",
      params: {
        threadId: id,
        turnId: "live",
        item: { id: String(i), type: "agentMessage", text: "payload" },
      },
    } as any);
  }
  store.addEvent(id, {
    method: "turn/completed",
    params: {
      threadId: id,
      turn: { id: "live", status: "completed", items: [], durationMs: 1 },
    },
  } as any);
  expect(useCodexStore.getState().events[id]).toBeUndefined();
  expect(useCodexStore.getState().streamingAgentMessages[id]).toBeUndefined();
  expect(useCodexStore.getState().turnTimingMap[id].status).toBe("completed");
  const release = retainCodexTranscript(id);
  try {
    store.setStreamingAgentDeltas(id, [delta]);
    expect(useCodexStore.getState().streamingAgentMessages[id]).toBeDefined();
  } finally {
    release();
    forgetCodexTranscript(id);
  }
});

it("retains bounded command metadata, preserves completion and reuses identical snapshots", () => {
  const completed = command("item/completed");
  completed.params.item.aggregatedOutput = "private-output".repeat(100_000);
  useCodexStore.getState().addEvent("thread", completed);
  useCodexStore.getState().addEvent("thread", command("item/started"));

  const state = useCodexStore.getState();
  expect(state.events.thread).toHaveLength(1);
  expect(state.events.thread[0]).toMatchObject({
    method: "item/completed",
    params: {
      item: {
        id: "cmd",
        type: "commandExecution",
        status: "completed",
        aggregatedOutput: null,
        transcriptMetadataOnly: true,
      },
    },
  });
  expect(state.commandStatusMap).toEqual({ cmd: "completed" });
  expect(state.commandDurationMap).toEqual({ cmd: 7 });
  expect(JSON.stringify(state.events.thread)).not.toContain("private-output");
  expect(JSON.stringify(state.events.thread).length).toBeLessThan(4096);
  useCodexStore.getState().addEvent("thread", completed);
  expect(useCodexStore.getState()).toBe(state);
});

it("strips nested tool payloads from completed turns while preserving final status", () => {
  useCodexStore.getState().addEvent("thread", {
    method: "turn/completed",
    params: {
      threadId: "thread",
      turn: {
        id: "turn",
        status: "completed",
        startedAt: 1,
        completedAt: 2,
        durationMs: 1000,
        items: [
          {
            id: "cmd",
            type: "commandExecution",
            command: "test",
            commandActions: [],
            status: "completed",
            aggregatedOutput: "x".repeat(1024 * 1024),
            durationMs: 7,
          },
          {
            id: "file",
            type: "fileChange",
            status: "applied",
            changes: [
              {
                path: "/repo/a.ts",
                type: "update",
                oldText: "old",
                newText: "y".repeat(1024 * 1024),
              },
            ],
          },
          {
            id: "answer",
            type: "agentMessage",
            text: "done",
            phase: null,
            memoryCitation: null,
          },
        ],
      },
    },
  } as any);

  const state = useCodexStore.getState();
  expect(state.events.thread).toHaveLength(4);
  const answer = state.events.thread.find(
    (event) =>
      event.method === "item/completed" &&
      event.params.item.type === "agentMessage",
  )!;
  const toolItems = state.events.thread.filter(
    (event) =>
      event.method === "item/completed" &&
      event.params.item.type !== "agentMessage",
  );
  expect(toolItems).toHaveLength(2);
  expect(toolItems.map((event) => (event.params as any).item)).toMatchObject([
    {
      id: "cmd",
      type: "commandExecution",
      status: "completed",
      transcriptMetadataOnly: true,
      aggregatedOutput: null,
    },
    {
      id: "file",
      type: "fileChange",
      status: "applied",
      transcriptMetadataOnly: true,
    },
  ]);
  expect(answer).toMatchObject({
    method: "item/completed",
    params: {
      item: {
        id: "answer",
        type: "agentMessage",
        text: "done",
      },
    },
  });
  expect((state.events.thread.at(-1) as any).params.turn.items).toEqual([]);
  expect(JSON.stringify(state.events.thread).includes("x".repeat(1024))).toBe(
    false,
  );
  expect(JSON.stringify(state.events.thread).includes("y".repeat(1024))).toBe(
    false,
  );
  expect((answer.params as any).item).toEqual({
    id: "answer",
    type: "agentMessage",
    text: "done",
    phase: null,
    memoryCitation: null,
  });
  expect(state.turnTimingMap.thread).toMatchObject({
    turnId: "turn",
    durationMs: 1000,
    status: "completed",
  });
  expect(state.commandStatusMap).toEqual({});
  expect(state.commandDurationMap).toEqual({});
  expect(JSON.stringify(state.events.thread).length).toBeLessThan(8192);
});

it("keeps streaming assistant text outside the retained transcript and caps it", () => {
  const before = useCodexStore.getState().events.thread;
  useCodexStore.getState().setStreamingAgentDeltas("thread", [
    {
      method: "item/agentMessage/delta",
      params: {
        threadId: "thread",
        turnId: "turn",
        itemId: "message",
        delta: "a".repeat(300 * 1024),
      },
    },
  ] as any);
  const state = useCodexStore.getState();
  expect(state.events.thread).toBe(before);
  const preview = state.streamingAgentMessages.thread.preview;
  expect(preview).toBeDefined();
  const rendered = materializeStreamingTextPreview(preview!);
  expect(rendered.length).toBeLessThanOrEqual(STREAMING_TEXT_LIMIT);
  expect(rendered).toContain("中间内容因会话内存限制已省略");
});

it("keeps one large bounded live delta as one detached stream segment", () => {
  const delta = "x".repeat(180 * 1024);
  useCodexStore.getState().setStreamingAgentDeltas("thread", [
    {
      method: "item/agentMessage/delta",
      params: { threadId: "thread", turnId: "turn", itemId: "message", delta },
    },
  ] as any);

  const message = useCodexStore.getState().streamingAgentMessages.thread;
  expect(message.preview).toBeUndefined();
  expect(message.segments).toHaveLength(1);
  expect(message.segments[0]).toBe(delta);
  expect(message.current).toBe("");
  expect(message.length).toBe(delta.length);

  useCodexStore.getState().setStreamingAgentDeltas("thread", [
    {
      method: "item/agentMessage/delta",
      params: {
        threadId: "thread",
        turnId: "turn",
        itemId: "message",
        delta: "continued tail",
      },
    },
  ] as any);
  const continued = useCodexStore.getState().streamingAgentMessages.thread;
  expect(continued.segments.join("") + continued.current).toBe(
    delta + "continued tail",
  );
});

it("coalesces a bounded same-item live delta batch before segmenting", () => {
  const deltas = Array.from(
    { length: 30 },
    (_, index) => `${index}:${"delta ".repeat(1000)}`,
  );
  useCodexStore.getState().setStreamingAgentDeltas(
    "thread",
    deltas.map((delta) => ({
      method: "item/agentMessage/delta",
      params: { threadId: "thread", turnId: "turn", itemId: "message", delta },
    })) as any,
  );

  const message = useCodexStore.getState().streamingAgentMessages.thread;
  expect(message.preview).toBeUndefined();
  expect(message.segments).toHaveLength(1);
  expect(message.segments[0]).toBe(deltas.join(""));
  expect(message.current).toBe("");
  expect(message.length).toBe(deltas.join("").length);
});

it("appends to the bounded stream tail without rebuilding the retained head", () => {
  const append = (delta: string) =>
    useCodexStore.getState().setStreamingAgentDeltas("thread", [
      {
        method: "item/agentMessage/delta",
        params: {
          threadId: "thread",
          turnId: "turn",
          itemId: "message",
          delta,
        },
      },
    ] as any);
  append("h".repeat(STREAMING_TEXT_LIMIT + 1));
  const head =
    useCodexStore.getState().streamingAgentMessages.thread.preview?.head;
  expect(head).toBeDefined();

  append("tail-sentinel");
  for (let index = 0; index < 20; index++) append("z".repeat(8 * 1024));
  const message = useCodexStore.getState().streamingAgentMessages.thread;
  expect(message.preview?.head).toBe(head);
  const rendered = materializeStreamingTextPreview(message.preview!);
  expect(rendered).toContain("z".repeat(100));
  expect(rendered.length).toBeLessThanOrEqual(STREAMING_TEXT_LIMIT);
});

it("clears the separate stream buffer when a final assistant snapshot arrives", () => {
  useCodexStore.getState().setStreamingAgentDeltas("thread", [
    {
      method: "item/agentMessage/delta",
      params: {
        threadId: "thread",
        turnId: "turn",
        itemId: "message",
        delta: "partial",
      },
    },
  ] as any);
  useCodexStore.getState().addEvent("thread", {
    method: "item/completed",
    params: {
      threadId: "thread",
      turnId: "turn",
      item: {
        id: "message",
        type: "agentMessage",
        text: "complete",
        phase: null,
        memoryCitation: null,
      },
    },
  } as any);
  const state = useCodexStore.getState();
  expect(state.streamingAgentMessages.thread).toBeUndefined();
  expect(state.events.thread).toHaveLength(1);
  expect((state.events.thread[0] as any).params.item.text).toBe("complete");
});

it("keeps a partial answer once when a turn ends without its item snapshot", () => {
  useCodexStore.getState().setStreamingAgentDeltas("thread", [
    {
      method: "item/agentMessage/delta",
      params: {
        threadId: "thread",
        turnId: "turn",
        itemId: "message",
        delta: "visible partial reply",
      },
    },
  ] as any);
  useCodexStore.getState().addEvent("thread", {
    method: "turn/completed",
    params: {
      threadId: "thread",
      turn: { id: "turn", status: "interrupted", items: [] },
    },
  } as any);

  const state = useCodexStore.getState();
  expect(state.streamingAgentMessages.thread).toBeUndefined();
  expect(state.events.thread.map((event) => event.method)).toEqual([
    "item/agentMessage/delta",
    "turn/completed",
  ]);
  expect((state.events.thread[0] as any).params.delta).toBe(
    "visible partial reply",
  );
});

it.each(["item/completed", "turn/completed"] as const)(
  "keeps streamed text through a blank %s and replaces it with the real final answer",
  (method) => {
    const store = useCodexStore.getState();
    const threadId = "thread";
    const turnId = "turn";
    const item = {
      id: "message",
      type: "agentMessage" as const,
      text: " \n",
      phase: "final_answer" as const,
      memoryCitation: null,
    };
    const scope = { threadId, turnId };
    const completion = (text: string): ServerNotification => ({
      method: "item/completed",
      params: { ...scope, completedAtMs: 2, item: { ...item, text } },
    });
    const turn = (text: string): ServerNotification => ({
      method: "turn/completed",
      params: {
        threadId,
        turn: {
          id: turnId,
          status: "completed",
          items: [{ ...item, text }],
          itemsView: "full",
          error: null,
          startedAt: 1,
          completedAt: 2,
          durationMs: 1000,
        },
      },
    });
    const replyRows = (
      events = useCodexStore.getState().events[threadId],
    ) =>
      buildThreadRows(events).flatMap(
        ({ item: row }) =>
          row.kind === "event" &&
          row.event.method === "item/completed" &&
          row.event.params.item.type === "agentMessage"
            ? [row.event.params.item]
            : [],
      );
    store.setStreamingAgentDeltas(threadId, [
      {
        method: "item/agentMessage/delta",
        params: { ...scope, itemId: item.id, delta: "**Already visible**" },
      },
    ]);
    store.addEvent(
      threadId,
      method === "item/completed" ? completion(item.text) : turn(item.text),
    );

    const state = useCodexStore.getState();
    expect(state.streamingAgentMessages[threadId]).toBeUndefined();
    const partial = [{ ...item, text: "**Already visible**" }];
    expect(replyRows()).toMatchObject(partial);
    const after = state.events[threadId];
    const emptyHistory = [completion(item.text)];
    expect(
      replyRows(mergeThreadHistory(emptyHistory, after, after)),
    ).toMatchObject(partial);
    const fullHistory = [completion("Recovered full text")];
    expect(mergeThreadHistory(fullHistory, [], after)).toEqual(
      method === "turn/completed" ? [...fullHistory, after.at(-1)] : fullHistory,
    );

    store.addEvent(
      threadId,
      method === "item/completed"
        ? turn("Final response")
        : completion("Final response"),
    );
    store.addEvent(threadId, completion(item.text));
    expect(replyRows()).toEqual([{ ...item, text: "Final response" }]);
  },
);

it("retains one bounded preview through an empty reply completion", () => {
  const store = useCodexStore.getState();
  const scope = { threadId: "preview-thread", turnId: "preview-turn" };
  const itemId = "long-reply";
  store.setStreamingAgentDeltas(scope.threadId, [
    {
      method: "item/agentMessage/delta",
      params: {
        ...scope,
        itemId,
        delta: `start${"x".repeat(STREAMING_TEXT_LIMIT)}end`,
      },
    },
  ]);
  const preview =
    useCodexStore.getState().streamingAgentMessages[scope.threadId].preview!;
  store.addEvent(scope.threadId, {
    method: "item/completed",
    params: {
      ...scope,
      completedAtMs: 1000,
      item: {
        id: itemId,
        type: "agentMessage",
        text: "",
        phase: "final_answer",
        memoryCitation: null,
      },
    },
  });
  const state = useCodexStore.getState();
  expect(state.streamingAgentMessages[scope.threadId]).toBeUndefined();
  expect(state.events[scope.threadId]).toMatchObject([
    {
      method: "item/completed",
      params: {
        item: {
          text: materializeStreamingTextPreview(preview),
          transcriptPartialText: true,
        },
      },
    },
  ]);
});

it("keeps token and status metadata out of the transcript while preserving status authority", () => {
  const id = "metadata-only";
  const reply = {
    method: "item/completed",
    params: {
      threadId: id,
      turnId: "turn",
      item: {
        id: "reply",
        type: "agentMessage",
        text: "existing answer",
      },
    },
  } as any;
  useCodexStore.setState({
    events: { [id]: [reply] },
    threadStatusMap: {},
    tokenUsageMap: {},
    retryNoticeMap: {},
  });
  const events = useCodexStore.getState().events;
  let publications = 0,
    transcriptPublications = 0;
  const stop = useCodexStore.subscribe((next, previous) => {
    publications++;
    if (next.events !== previous.events) transcriptPublications++;
  });
  const usage = {
    totalTokens: 10,
    inputTokens: 7,
    cachedInputTokens: 2,
    cacheWriteInputTokens: 0,
    outputTokens: 3,
    reasoningOutputTokens: 1,
  };
  try {
    for (let i = 0; i < 40; i++) {
      useCodexStore.getState().addEvent(id, {
        method: "thread/tokenUsage/updated",
        params: {
          threadId: id,
          turnId: "turn",
          tokenUsage: {
            total: { ...usage },
            last: { ...usage },
            modelContextWindow: 1000,
          },
        },
      });
      useCodexStore.getState().addEvent(id, {
        method: "thread/status/changed",
        params: {
          threadId: id,
          status: { type: "active", activeFlags: [] },
        },
      });
    }
    expect(transcriptPublications).toBe(0);
    // Token usage publishes once; each native status still fences stale reads.
    expect(publications).toBe(41);
    expect(useCodexStore.getState().events).toBe(events);
    expect(useCodexStore.getState().tokenUsageMap[id].total.totalTokens).toBe(
      10,
    );
    expect(useCodexStore.getState().threadStatusMap[id]).toEqual({
      type: "active",
      activeFlags: [],
    });
  } finally {
    stop();
  }
});

it("accepts changed token usage and status flags without changing transcript identity", () => {
  const id = "metadata-changes";
  useCodexStore.setState({
    events: {},
    tokenUsageMap: {},
    threadStatusMap: {},
    retryNoticeMap: {},
  });
  const events = useCodexStore.getState().events;
  const usage = {
    totalTokens: 10,
    inputTokens: 7,
    cachedInputTokens: 2,
    cacheWriteInputTokens: 0,
    outputTokens: 3,
    reasoningOutputTokens: 1,
  };
  const a = {
    total: { ...usage },
    last: { ...usage },
    modelContextWindow: 1000,
  };
  useCodexStore.getState().setTokenUsage(id, a);
  const unchanged = useCodexStore.getState();
  useCodexStore
    .getState()
    .setTokenUsage(id, { ...a, total: { ...usage }, last: { ...usage } });
  expect(useCodexStore.getState()).toBe(unchanged);
  useCodexStore
    .getState()
    .setTokenUsage(id, { ...a, last: { ...usage, outputTokens: 4 } });
  expect(useCodexStore.getState().tokenUsageMap[id].last.outputTokens).toBe(4);
  for (const status of [
    { type: "active", activeFlags: [] },
    { type: "active", activeFlags: ["waitingOnApproval"] },
    { type: "idle" },
  ] as const)
    useCodexStore.getState().addEvent(id, {
      method: "thread/status/changed",
      params: { threadId: id, status },
    } as any);
  expect(useCodexStore.getState().threadStatusMap[id].type).toBe("idle");
  expect(useCodexStore.getState().events).toBe(events);
});
