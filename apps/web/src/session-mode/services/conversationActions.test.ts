// @vitest-environment jsdom
import { beforeEach, expect, it, vi } from "vitest";
const api = vi.hoisted(() => ({ threadFork: vi.fn(), startReview: vi.fn(), readReview: vi.fn() }));
vi.mock("./apiAdapt/codex", () => api);
vi.mock("./apiAdapt/shared", () => ({
  postJsonWithOptions: async (_path: string, body: any) => ({ ...(await api.startReview(body)), operationId: body.operationId, threadId: body.threadId, status: "accepted" }),
  getJsonWithOptions: api.readReview,
  isExplicitRequestRejection: () => false,
}));
vi.mock("./nativeOperationContext", () => ({ readNativeOperationContext: async () => ({ scopeToken: "fixture-scope", namespace: "fixture-domain" }) }));
import { invalidateCodexOperationScope } from "./codexOperationScope";
import { useSideChatStore } from "../stores/useSideChatStore";
import { createSideChat, reconcileConversationReview, runConversationReview } from "./conversationActions";
import { useCodexStore } from "../components/codex/stores";
import { useAgentCenterStore } from "../stores/useAgentCenterStore";
import {
  useSessionDraftStore,
  sessionDraftKey,
} from "../stores/useSessionDraftStore";
beforeEach(() => {
  vi.clearAllMocks();
  localStorage.clear();
  useSideChatStore.getState().close();
  useCodexStore.setState({
    currentThreadId: "main",
    currentTurnId: "active",
    threads: [],
    events: {},
    activeThreadIds: [],
    threadStatusMap: {},
    turnTimingMap: {},
  });
  useAgentCenterStore.setState({
    cards: [{ kind: "codex", id: "main", cwd: "/main" }],
    currentAgentCardId: "main",
    currentAgentCardKind: "codex",
  });
});
it("does not publish a detached review's late acknowledgement after the account or runtime changes", async () => {
  let finish!: (value: unknown) => void;
  api.startReview.mockReturnValueOnce(new Promise(resolve => { finish = resolve; }));
  const pending = runConversationReview("main", "detached", { type: "uncommittedChanges" });
  await vi.waitFor(() => expect(api.startReview).toHaveBeenCalledTimes(1));
  invalidateCodexOperationScope();
  finish({ reviewThreadId: "old-review", turn: { id: "old-turn", status: "inProgress", items: [] } });
  await expect(pending).rejects.toThrow(/账号|运行/);
  expect(useCodexStore.getState().turnTimingMap["old-review"]).toBeUndefined();
  expect(useAgentCenterStore.getState().cards.some(card => card.id === "old-review")).toBe(false);
  expect(useSideChatStore.getState().chat).toBeNull();
});
it("forks a side chat and carries the question without switching the main conversation", async () => {
  api.threadFork.mockResolvedValue({
    thread: { id: "side", cwd: "/main", status: { type: "idle" }, turns: [] },
  });
  expect(await createSideChat("main", "explain this")).toBe("side");
  expect(api.threadFork).toHaveBeenCalledWith({ threadId: "main" });
  expect(useCodexStore.getState().currentThreadId).toBe("main");
  expect(useCodexStore.getState().currentTurnId).toBe("active");
  expect(useAgentCenterStore.getState().currentAgentCardId).toBe("main");
  expect(
    useSessionDraftStore.getState().drafts[sessionDraftKey("codex", "side")]
      .text,
  ).toBe("explain this");
});
it("uses the review thread returned by the backend and keeps the source selected", async () => {
  api.startReview.mockResolvedValue({
    reviewThreadId: "review",
    turn: { id: "review-turn", status: "inProgress", items: [] },
  });
  expect(
    await runConversationReview("main", "detached", {
      type: "uncommittedChanges",
    }),
  ).toBe("review");
  expect(api.startReview.mock.calls[0][0]).toMatchObject({
    threadId: "main",
    delivery: "detached",
  });
  expect(useCodexStore.getState().currentThreadId).toBe("main");
  expect(
    useAgentCenterStore.getState().cards.some((c) => c.id === "review"),
  ).toBe(true);
});
it("opens a recovered detached review without reviving its completed turn", async () => {
  api.startReview.mockRejectedValueOnce(new Error("lost response"));
  await expect(runConversationReview("main", "detached", { type: "uncommittedChanges" }))
    .rejects.toThrow(/待核对/);
  const { operationId } = api.startReview.mock.calls[0][0];
  const terminal = {
    turnId: "review-turn", status: "completed" as const, startedAtMs: 1, durationMs: 1200,
  };
  useCodexStore.setState({
    turnTimingMap: { "review-thread": terminal },
    threadStatusMap: { "review-thread": { type: "idle" } },
  });
  api.readReview.mockResolvedValueOnce({
    operationId, threadId: "main", status: "accepted", reviewThreadId: "review-thread",
    turn: { id: terminal.turnId, status: "inProgress", items: [] },
  });
  await expect(reconcileConversationReview("main", operationId)).resolves.toBe("review-thread");
  expect(useSideChatStore.getState().chat).toMatchObject({ id: "review-thread", parentId: "main" });
  expect(useCodexStore.getState().currentThreadId).toBe("main");
  expect(useCodexStore.getState().turnTimingMap["review-thread"]).toBe(terminal);
  expect(useCodexStore.getState().threadStatusMap["review-thread"]).toEqual({ type: "idle" });
  expect(api.startReview).toHaveBeenCalledTimes(1);
});
it("does not retain forked tool payloads in side-chat metadata", async () => {
  const thread = {
    id: "side-tools",
    cwd: "/main",
    status: { type: "idle" },
    turns: [
      {
        id: "old-turn",
        status: "completed",
        items: [
          {
            type: "commandExecution",
            id: "tool",
            aggregatedOutput: "x".repeat(1024 * 1024),
          },
          { type: "agentMessage", id: "answer", text: "Final answer" },
        ],
      },
    ],
  };
  api.threadFork.mockResolvedValueOnce({ thread });
  await createSideChat("main");
  const state = useCodexStore.getState();
  expect(
    state.threads.find((t) => t.id === thread.id)?.turns[0].items.length,
  ).toBe(0);
  const tool = state.events[thread.id].find(
    (e: any) => e.params.item?.type === "commandExecution",
  ) as any;
  expect(tool.params.item).toMatchObject({
    transcriptMetadataOnly: true,
    aggregatedOutput: null,
  });
  expect(JSON.stringify(state.events[thread.id])).not.toContain(
    "x".repeat(1024),
  );
  expect(JSON.stringify(state.events[thread.id])).toContain("Final answer");
  expect(thread.turns[0].items).toHaveLength(2);
});
