import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { StrictMode } from "react";
import { beforeEach, expect, test, vi } from "vitest";
import { ThreadList } from "./ThreadList";
import { useSessionNameStore } from "../../../stores/useSessionNameStore";
import type { SidebarCodexThread } from "@session/services/sidebarCodexActivity";
import {
  connectionCheckFailed,
  connectionCheckSucceeded,
} from "@session/services/sessionConnectionDiagnostics";
const api = vi.hoisted(() => ({
  list: vi.fn(),
  select: vi.fn(),
  archive: vi.fn(),
  remove: vi.fn(),
  fork: vi.fn(),
  pin: vi.fn(),
}));
vi.mock("@session/services/sessionManagementClient", () => ({
  setSharedSessionPin: api.pin,
}));
vi.mock("@session/services/apiAdapt", () => ({
  listThreads: api.list,
  archiveThread: api.archive,
  deleteThread: api.remove,
}));
vi.mock("@session/services/codexService", () => ({
  codexService: { setCurrentThread: api.select, threadFork: api.fork },
}));
vi.mock("@session/components/codex/thread/RenameThreadDialog", () => ({
  RenameThreadDialog: () => null,
}));
vi.mock("../../common/RenameSessionButton", () => ({
  RenameSessionButton: () => <button>改名</button>,
}));
const row = {
  id: "keyboard-codex",
  name: "中文任务",
  preview: "Original",
  cwd: "/fixture",
  createdAt: 1,
  updatedAt: 1,
};
beforeEach(() => {
  api.list.mockReset();
  api.list.mockResolvedValue({ data: [row], nextCursor: null });
  api.select.mockClear();
  api.pin.mockReset();
  api.pin.mockResolvedValue({
    namespace: "fixture",
    kind: "codex",
    id: "keyboard-codex",
    revision: 1,
    value: true,
  });
});
test("Codex row keyboard opens only its own target", async () => {
  render(<ThreadList cwd="/fixture" />);
  const target = await screen.findByRole("button", { name: /中文任务/ });
  fireEvent.keyDown(target, { key: "Enter" });
  fireEvent.keyDown(target, { key: " " });
  expect(api.select).toHaveBeenCalledTimes(2);
  fireEvent.keyDown(screen.getByRole("button", { name: "会话操作" }), {
    key: "Enter",
  });
  expect(api.select).toHaveBeenCalledTimes(2);
});
test("native list names are preserved separately from a newly followed card's message preview", async () => {
  useSessionNameStore.setState({ names: {}, sources: {}, editRevisions: {} });
  render(<ThreadList cwd="/fixture" />);
  fireEvent.keyDown(await screen.findByRole("button", { name: /中文任务/ }), {
    key: "Enter",
  });
  await waitFor(() =>
    expect(useSessionNameStore.getState().names["codex:keyboard-codex"]).toBe(
      "中文任务",
    ),
  );
});
test("shows a native running session before it has been opened in the workbench", async () => {
  const { useCodexStore } = await import("@session/components/codex/stores");
  useCodexStore.setState({
    threads: [],
    currentThreadId: null,
    threadStatusMap: {},
    turnTimingMap: {},
  });
  api.list.mockResolvedValueOnce({
    data: [{ ...row, status: { type: "active", activeFlags: [] } }],
    nextCursor: null,
  });
  render(<ThreadList cwd="/fixture" />);
  await screen.findByText("中文任务");
  expect(screen.getByLabelText("运行中")).toBeTruthy();
  expect(useCodexStore.getState().threads).toEqual([]);
  expect(api.select).not.toHaveBeenCalled();
});
test("an external session moves into recent history when it finishes and leaves the loaded list", async () => {
  const external: SidebarCodexThread = {
    ...row,
    id: "external-finishes",
    name: "外部会话",
    status: { type: "active", activeFlags: [] },
  };
  const { rerender } = render(<ThreadList
    cwd="/fixture"
    loadedThreads={[external]}
    loadedIds={new Set([external.id])}
  />);
  await screen.findByText(row.name);
  expect(screen.getByLabelText("运行中")).toBeTruthy();
  api.list.mockResolvedValueOnce({
    data: [{ ...external, status: { type: "notLoaded" } }, row],
    nextCursor: null,
  });

  rerender(<ThreadList cwd="/fixture" loadedThreads={[]} loadedIds={new Set()} />);

  await waitFor(() => expect(api.list).toHaveBeenCalledTimes(2));
  expect(await screen.findByText("外部会话")).toBeTruthy();
  expect(screen.queryByLabelText("运行中")).toBeNull();
  expect(api.select).not.toHaveBeenCalled();
});
test("a history row cannot still appear running after a successful loaded-list read excludes it", async () => {
  api.list.mockResolvedValueOnce({
    data: [{ ...row, status: { type: "active", activeFlags: [] } }],
    nextCursor: null,
  });
  render(<ThreadList cwd="/fixture" loadedIds={new Set()} />);
  await screen.findByText(row.name);
  expect(screen.queryByLabelText("运行中")).toBeNull();
});
test("the Codex list exposes Chinese management actions", async () => {
  render(<ThreadList cwd="/fixture" />);
  fireEvent.contextMenu(
    await screen.findByRole("button", { name: /中文任务/ }),
    { clientX: 10, clientY: 10 },
  );
  for (const name of [
    "重命名",
    "置顶",
    "分叉聊天",
    "归档",
    "删除",
    "复制会话 ID",
  ])
    expect(await screen.findByRole("menuitem", { name })).toBeTruthy();
});

const touchPointer = (target: Element, type: string) => {
  const event = new Event(type, { bubbles: true, cancelable: true });
  Object.defineProperties(event, {
    pointerType: { value: "touch" },
    clientX: { value: 20 },
    clientY: { value: 30 },
  });
  fireEvent(target, event);
};

test("a touch hold opens the exact row menu at 450ms and suppresses its release click", async () => {
  render(<ThreadList cwd="/fixture" />);
  const target = await screen.findByRole("button", { name: /中文任务/ });
  const contextMenu = vi.fn();
  target.addEventListener("contextmenu", contextMenu);
  vi.useFakeTimers();
  try {
    touchPointer(target, "pointerdown");
    act(() => vi.advanceTimersByTime(449));
    expect(contextMenu).not.toHaveBeenCalled();
    expect(screen.queryByRole("menuitem", { name: "重命名" })).toBeNull();
    act(() => vi.advanceTimersByTime(1));
    expect(contextMenu).toHaveBeenCalledTimes(1);
    expect(screen.getByRole("menuitem", { name: "重命名" })).toBeTruthy();
    touchPointer(target, "pointerup");
    fireEvent.click(target);
    expect(api.select).not.toHaveBeenCalled();
    expect(api.archive).not.toHaveBeenCalled();
    expect(api.remove).not.toHaveBeenCalled();
  } finally { vi.useRealTimers(); }
});

test.each(["pointerup", "pointermove", "pointercancel"])("a %s before the hold threshold cancels the menu", async (type) => {
  render(<ThreadList cwd="/fixture" />);
  const target = await screen.findByRole("button", { name: /中文任务/ });
  const contextMenu = vi.fn();
  target.addEventListener("contextmenu", contextMenu);
  vi.useFakeTimers();
  try {
    touchPointer(target, "pointerdown");
    act(() => vi.advanceTimersByTime(449));
    touchPointer(target, type);
    act(() => vi.advanceTimersByTime(500));
    expect(contextMenu).not.toHaveBeenCalled();
    expect(screen.queryByRole("menuitem", { name: "重命名" })).toBeNull();
    expect(api.select).not.toHaveBeenCalled();
  } finally { vi.useRealTimers(); }
});
test("list pinning waits for the shared management transaction rather than changing only a local store", async () => {
  render(<ThreadList cwd="/fixture" />);
  fireEvent.contextMenu(
    await screen.findByRole("button", { name: /中文任务/ }),
    { clientX: 10, clientY: 10 },
  );
  fireEvent.click(await screen.findByRole("menuitem", { name: "置顶" }));
  await waitFor(() =>
    expect(api.pin).toHaveBeenCalledWith(
      expect.objectContaining({ kind: "codex", id: "keyboard-codex" }),
      true,
    ),
  );
});
test("failed Codex listing has retry rather than empty history", async () => {
  api.list.mockRejectedValueOnce(new Error("offline"));
  render(<ThreadList cwd="/fixture" />);
  expect((await screen.findByRole("alert")).textContent).toContain("offline");
  expect(screen.queryByText("该项目还没有会话。")).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "重试" }));
  await waitFor(() => expect(screen.getByText("中文任务")).toBeTruthy());
});
test("a stalled project list times out and retries without discarding rows or polling after success", async () => {
  vi.useFakeTimers();
  try {
    api.list.mockResolvedValueOnce({ data: [row], nextCursor: null });
    api.list.mockImplementationOnce(() => new Promise(() => {}));
    api.list.mockResolvedValueOnce({
      data: [{ ...row, id: "new-row-after-timeout", name: "恢复后的会话" }, row],
      nextCursor: null,
    });
    const { rerender } = render(<ThreadList cwd="/fixture" visible />);
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });
    expect(screen.getByText(row.name)).toBeTruthy();
    rerender(<ThreadList cwd="/fixture" visible={false} />);
    rerender(<ThreadList cwd="/fixture" visible />);
    await act(async () => { await vi.advanceTimersByTimeAsync(15_000); });
    expect(screen.getByRole("alert").textContent).toContain("读取项目会话超时");
    expect(screen.getByText(row.name)).toBeTruthy();
    await act(async () => { await vi.advanceTimersByTimeAsync(5_000); });
    expect(screen.getByText("恢复后的会话")).toBeTruthy();
    expect(screen.queryByRole("alert")).toBeNull();
    await act(async () => { await vi.advanceTimersByTimeAsync(35_000); });
    expect(api.list).toHaveBeenCalledTimes(3);
  } finally {
    vi.useRealTimers();
  }
});

test("an accepted health recovery immediately wakes a failed listing once and leaves healthy lists alone", async () => {
  api.list.mockRejectedValueOnce(new TypeError("Failed to fetch"));
  connectionCheckFailed("health", new TypeError("Failed to fetch"));
  render(<ThreadList cwd="/fixture" />);
  await screen.findByRole("alert");
  act(() => connectionCheckSucceeded("health"));
  await screen.findByText(row.name);
  act(() => connectionCheckSucceeded("health"));
  expect(api.list).toHaveBeenCalledTimes(2);
});

test("a collapsed project's scheduled retry is cancelled", async () => {
  api.list.mockRejectedValueOnce(new TypeError("Failed to fetch"));
  const { rerender } = render(<ThreadList cwd="/fixture" />);
  await screen.findByRole("alert");
  rerender(<ThreadList cwd="/fixture" visible={false} />);
  act(() => window.dispatchEvent(new Event("session-connection-retry")));
  expect(api.list).toHaveBeenCalledTimes(1);
});

test.each([false, true])("existing workspace rows start one sidebar read (StrictMode=%s)", async (strict) => {
  const { useCodexStore } = await import("@session/components/codex/stores");
  const before = useCodexStore.getState().threads;
  useCodexStore.setState({ threads: [row] as typeof before });
  try {
    const list = <ThreadList cwd="/fixture" />;
    render(strict ? <StrictMode>{list}</StrictMode> : list);
    await act(async () => {});
    expect(api.list).toHaveBeenCalledTimes(1);
    expect(screen.getByText(row.name)).toBeTruthy();
  } finally {
    useCodexStore.setState({ threads: before });
  }
});

test("persistent errors stop automatic reads after three retries", async () => {
  vi.useFakeTimers();
  try {
    api.list.mockRejectedValue(new TypeError("Failed to fetch"));
    render(<ThreadList cwd="/fixture" />);
    await act(async () => { await vi.advanceTimersByTimeAsync(90_000); });
    expect(screen.getByRole("alert").textContent).toContain("暂时无法连接会话服务");
    expect(api.list).toHaveBeenCalledTimes(4);
    api.list.mockResolvedValue({ data: [row], nextCursor: null });
    act(() => window.dispatchEvent(new Event("session-connection-retry")));
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });
    expect(screen.queryByRole("alert")).toBeNull();
    expect(api.list).toHaveBeenCalledTimes(5);
  } finally {
    vi.useRealTimers();
  }
});
test("Codex deletion requires confirmation", async () => {
  render(<ThreadList cwd="/fixture" />);
  const target = await screen.findByRole("button", { name: /中文任务/ });
  fireEvent.contextMenu(target, { clientX: 10, clientY: 10 });
  fireEvent.click(await screen.findByText("删除", { exact: true }));
  expect(api.remove).not.toHaveBeenCalled();
  expect(screen.getByRole("alertdialog")).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "删除记录" }));
  await waitFor(() =>
    expect(api.remove).toHaveBeenCalledWith("keyboard-codex"),
  );
});
test("failed next page offers retry instead of a dead error line", async () => {
  api.list.mockReset();
  api.list
    .mockResolvedValueOnce({ data: [row], nextCursor: "page-2" })
    .mockRejectedValueOnce(new Error("page offline"))
    .mockResolvedValueOnce({
      data: [{ ...row, id: "page-row", name: "第二页" }],
      nextCursor: null,
    });
  render(<ThreadList cwd="/fixture" />);
  await screen.findByText("中文任务");
  fireEvent.click(screen.getByRole("button", { name: "加载更多" }));
  expect((await screen.findByRole("alert")).textContent).toContain(
    "page offline",
  );
  fireEvent.click(screen.getByRole("button", { name: "重试" }));
  await waitFor(() => expect(screen.getByText("第二页")).toBeTruthy());
});
test("a repeated history cursor keeps the previous rows and offers one retry", async () => {
  api.list
    .mockResolvedValueOnce({ data: [row], nextCursor: "next" })
    .mockResolvedValueOnce({
      data: [{ ...row, id: "untrusted-page", name: "重复游标的页" }],
      nextCursor: "next",
    })
    .mockResolvedValueOnce({
      data: [{ ...row, id: "older-thread", name: "更早的会话" }],
      nextCursor: null,
    });
  render(<ThreadList cwd="/fixture" />);
  await screen.findByText("中文任务");
  fireEvent.click(screen.getByRole("button", { name: "加载更多" }));
  expect((await screen.findByRole("alert")).textContent).toContain("游标");
  expect(screen.queryByText("重复游标的页")).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "重试" }));
  await screen.findByText("更早的会话");
  expect(screen.queryByRole("button", { name: "加载更多" })).toBeNull();
});
test("late pagination cannot insert rows from a previous project", async () => {
  let resolveOld!: (value: any) => void;
  api.list.mockReset();
  api.list
    .mockResolvedValueOnce({ data: [row], nextCursor: "page-2" })
    .mockReturnValueOnce(new Promise((resolve) => (resolveOld = resolve)))
    .mockResolvedValueOnce({
      data: [{ ...row, id: "new-project", name: "新项目会话", cwd: "/new" }],
      nextCursor: null,
    });
  const { rerender } = render(<ThreadList cwd="/fixture" />);
  await screen.findByText("中文任务");
  fireEvent.click(screen.getByRole("button", { name: "加载更多" }));
  rerender(<ThreadList cwd="/new" />);
  await screen.findByText("新项目会话");
  resolveOld({
    data: [{ ...row, id: "old-page", name: "过期页" }],
    nextCursor: null,
  });
  await new Promise((resolve) => setTimeout(resolve, 30));
  expect(screen.queryByText("过期页")).toBeNull();
});

test("fork opens the API returned identity and preserves the source card", async () => {
  const { useAgentCenterStore } =
    await import("@session/stores/useAgentCenterStore");
  useAgentCenterStore.setState({
    cards: [
      {
        kind: "codex",
        id: "keyboard-codex",
        preview: "source",
        cwd: "/fixture",
      },
    ],
    currentAgentCardId: "keyboard-codex",
  });
  const { useCodexStore } = await import("@session/components/codex/stores");
  useCodexStore.setState({ currentThreadId: "keyboard-codex" });
  api.fork.mockImplementation(async () => {
    useCodexStore.setState({ currentThreadId: "new-fork" });
    return {
      id: "new-fork",
      name: "Fork title",
      preview: "forked",
      cwd: "/fixture",
    };
  });
  render(<ThreadList cwd="/fixture" />);
  fireEvent.contextMenu(
    await screen.findByRole("button", { name: /中文任务/ }),
    { clientX: 10, clientY: 10 },
  );
  fireEvent.click(await screen.findByText("分叉聊天", { exact: true }));
  await waitFor(() =>
    expect(useAgentCenterStore.getState().currentAgentCardId).toBe("new-fork"),
  );
  expect(
    useAgentCenterStore
      .getState()
      .cards.map((card) => card.id)
      .sort(),
  ).toEqual(["keyboard-codex", "new-fork"]);
  expect(useCodexStore.getState().currentThreadId).toBe("new-fork");
  expect(api.select).not.toHaveBeenCalledWith("keyboard-codex");
});

test("successful archive removes navigation cache without altering history or live task", async () => {
  const { useCodexStore } = await import("@session/components/codex/stores");
  const history = [
    { method: "fixture/history", params: { threadId: "keyboard-codex" } },
  ];
  useCodexStore.setState({
    threads: [{ ...row, modelProvider: "openai" }] as any,
    currentThreadId: "keyboard-codex",
    events: { "keyboard-codex": history } as any,
    activeThreadIds: ["keyboard-codex"],
  });
  render(<ThreadList cwd="/fixture" />);
  await screen.findByText("中文任务");
  api.list.mockResolvedValue({ data: [], nextCursor: null });
  fireEvent.pointerDown(screen.getByRole("button", { name: "会话操作" }), {
    button: 0,
    ctrlKey: false,
  });
  fireEvent.click(await screen.findByRole("menuitem", { name: "归档" }));
  await waitFor(() => expect(screen.queryByText("中文任务")).toBeNull());
  expect(
    useCodexStore
      .getState()
      .threads.find((thread) => thread.id === "keyboard-codex"),
  ).toBeUndefined();
  expect(useCodexStore.getState().currentThreadId).toBe("keyboard-codex");
  expect(useCodexStore.getState().activeThreadIds).toContain("keyboard-codex");
  expect(useCodexStore.getState().events["keyboard-codex"]).toBe(history);
});

test("successful deletion updates navigation while preserving unrelated execution and cached transcript", async () => {
  const { useCodexStore } = await import("@session/components/codex/stores");
  const history = [
    { method: "fixture/history", params: { threadId: "keyboard-codex" } },
  ];
  useCodexStore.setState({
    threads: [{ ...row, modelProvider: "openai" }] as any,
    currentThreadId: "another-task",
    events: { "keyboard-codex": history } as any,
    activeThreadIds: ["another-task"],
  });
  render(<ThreadList cwd="/fixture" />);
  fireEvent.contextMenu(
    await screen.findByRole("button", { name: /中文任务/ }),
    { clientX: 10, clientY: 10 },
  );
  fireEvent.click(await screen.findByText("删除", { exact: true }));
  api.list.mockResolvedValue({ data: [], nextCursor: null });
  fireEvent.click(screen.getByRole("button", { name: "删除记录" }));
  await waitFor(() => expect(screen.queryByText("中文任务")).toBeNull());
  expect(
    useCodexStore
      .getState()
      .threads.find((thread) => thread.id === "keyboard-codex"),
  ).toBeUndefined();
  expect(useCodexStore.getState().currentThreadId).toBe("another-task");
  expect(useCodexStore.getState().activeThreadIds).toEqual(["another-task"]);
  expect(useCodexStore.getState().events["keyboard-codex"]).toBe(history);
});

test("a project's history remains visible across composer provider changes and project switches", async () => {
  const { useConfigStore, useCodexStore } = await import("@session/components/codex/stores");
  useConfigStore.setState({ modelProvider: "openai" });
  useCodexStore.setState({ threads: [] });
  api.list.mockImplementation(async (params) => ({
    data: Array.isArray(params.modelProviders) && params.modelProviders.length === 0 ? [{ ...row, id: "other-provider-thread", modelProvider: "other-provider", name: "后台运行会话" }] : [],
    nextCursor: null,
  }));
  render(<ThreadList cwd="/fixture" />);
  expect(await screen.findByText("后台运行会话")).toBeTruthy();
  expect(api.list).toHaveBeenCalledWith(
    expect.objectContaining({ cwd: "/fixture", modelProviders: [] }),
    expect.objectContaining({ signal: expect.any(AbortSignal) }),
  );
});

test("refreshes project history when leaving a project after a new thread reaches the database", async () => {
  const { useWorkspaceStore } = await import("@session/stores/useWorkspaceStore");
  const { useCodexStore } = await import("@session/components/codex/stores");
  useCodexStore.setState({ threads: [] });
  useWorkspaceStore.setState({ cwd: "/fixture" });
  api.list.mockResolvedValue({ data: [], nextCursor: null });
  render(<ThreadList cwd="/fixture" />);
  await screen.findByText("该项目还没有会话。");
  api.list.mockResolvedValue({ data: [{ ...row, id: "late-saved", name: "新保存的会话" }], nextCursor: null });
  act(() => useWorkspaceStore.setState({ cwd: "/other" }));
  expect(await screen.findByText("新保存的会话")).toBeTruthy();
});
