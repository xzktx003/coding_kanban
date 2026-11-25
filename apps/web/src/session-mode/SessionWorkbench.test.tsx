import { afterEach, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen } from "@testing-library/react";
const statusSync = vi.hoisted(() => ({ stop: vi.fn(), start: vi.fn() }));
const historySync = vi.hoisted(() => ({ stop: vi.fn(), start: vi.fn() }));
vi.mock("./services/followedSessionHistorySync", () => ({
  startFollowedSessionHistorySync: historySync.start,
}));
vi.mock("./services/followedSessionStatusSync", () => ({
  startFollowedSessionStatusSync: statusSync.start,
}));
vi.mock("./services/followedSessionAuxSync", () => ({
  startFollowedSessionAuxSync: () => () => {},
}));
vi.mock("./services/sessionTranscriptCache", () => ({
  startSessionTranscriptCache: () => () => {},
}));
vi.mock("./App", () => ({
  default: () => <textarea aria-label="会话草稿" defaultValue="keep draft" />,
}));
vi.mock("./DataImportDialog", () => ({ DataImportDialog: () => null }));
import SessionWorkbench from "./SessionWorkbench";
import { useAgentCenterStore } from "./stores/useAgentCenterStore";
import { useWorkspaceStore } from "./stores/useWorkspaceStore";
it("foreground and online wakes keep a healthy synchronization manager mounted", async () => {
  vi.useFakeTimers();
  statusSync.start.mockReset().mockReturnValue(statusSync.stop);
  statusSync.stop.mockReset();
  historySync.start.mockReset().mockReturnValue(historySync.stop);
  historySync.stop.mockReset();
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => ({ ok: true, json: async () => ({ status: "ok" }) })),
  );
  const { unmount } = render(<SessionWorkbench />);
  await act(async () => {
    await vi.advanceTimersByTimeAsync(10);
  });
  await act(async () => {
    window.dispatchEvent(new Event("online"));
    document.dispatchEvent(new Event("visibilitychange"));
    await vi.advanceTimersByTimeAsync(10);
  });
  expect(historySync.start).toHaveBeenCalledOnce();
  expect(historySync.stop).not.toHaveBeenCalled();
  unmount();
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});
it("health probe failure keeps reconciliation alive alongside the mounted draft", async () => {
  statusSync.stop.mockClear();
  statusSync.start.mockReset().mockReturnValue(statusSync.stop);
  historySync.stop.mockClear();
  historySync.start.mockReset().mockReturnValue(historySync.stop);
  vi.useFakeTimers();
  const fetch = vi
    .fn()
    .mockResolvedValue({ ok: true, json: async () => ({ status: "ok" }) });
  vi.stubGlobal("fetch", fetch);
  const { unmount } = render(<SessionWorkbench />);
  await act(async () => {
    await vi.advanceTimersByTimeAsync(10);
  });
  const draft = screen.getByLabelText("会话草稿");
  expect(statusSync.start).toHaveBeenCalledOnce();
  fetch.mockRejectedValue(new TypeError("Failed to fetch"));
  await act(async () => {
    await vi.advanceTimersByTimeAsync(31_000);
  });
  expect(screen.getByRole("alert").textContent).toContain("连接中断");
  expect(screen.getByRole("alert").textContent).toContain("正在自动重连，草稿已保留");
  expect(screen.getByRole("button", { name: "立即重试会话服务" })).toBeTruthy();
  expect(screen.queryByText("无法连接到会话服务，请检查网络或安全证书。")).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "查看会话服务连接中断详情" }));
  expect(screen.getByText("无法连接到会话服务，请检查网络或安全证书。")).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "隐藏会话服务连接中断详情" }));
  expect(screen.queryByText("无法连接到会话服务，请检查网络或安全证书。")).toBeNull();
  expect(screen.getByLabelText("会话草稿")).toBe(draft);
  expect(statusSync.stop).not.toHaveBeenCalled();
  expect(historySync.stop).not.toHaveBeenCalled();
  fetch.mockResolvedValue({ ok: true, json: async () => ({ status: "ok" }) });
  await act(async () => {
    await vi.advanceTimersByTimeAsync(11_000);
  });
  expect(screen.queryByRole("alert")).toBeNull();
  expect(screen.getByLabelText("会话草稿")).toBe(draft);
  expect(statusSync.start).toHaveBeenCalledOnce();
  unmount();
  expect(statusSync.stop).toHaveBeenCalledOnce();
  expect(historySync.start).toHaveBeenCalledOnce();
  expect(historySync.stop).toHaveBeenCalledOnce();
});

it("shows a compact, plain-language explanation after repeated health timeouts", async () => {
  vi.useFakeTimers();
  let calls = 0;
  vi.stubGlobal(
    "fetch",
    vi.fn((url: string, init?: RequestInit) => {
      if (url !== "/api/session/health")
        return Promise.resolve({ ok: true, json: async () => ({}) });
      calls += 1;
      if (calls === 1)
        return Promise.resolve({
          ok: true,
          json: async () => ({ status: "ok" }),
        });
      const signal = init?.signal as AbortSignal;
      return new Promise((_resolve, reject) => {
        const fail = () => reject(signal.reason);
        if (signal.aborted) fail();
        else signal.addEventListener("abort", fail, { once: true });
      });
    }),
  );
  const { unmount } = render(<SessionWorkbench />);
  await act(async () => {
    await vi.advanceTimersByTimeAsync(42_000);
  });

  expect(screen.getByRole("alert").textContent).toContain(
    "正在自动重连，草稿已保留",
  );
  expect(
    screen.getByRole("button", { name: "立即重试会话服务" }),
  ).toBeTruthy();
  fireEvent.click(
    screen.getByRole("button", { name: "查看会话服务连接中断详情" }),
  );
  expect(
    screen.getByText("会话服务暂时没有响应（5 秒超时）。"),
  ).toBeTruthy();
  unmount();
});

it("rechecks immediately when the network reconnects and retains the draft", async () => {
  vi.useFakeTimers();
  const fetcher = vi.fn(async () => ({
    ok: true,
    json: async () => ({ status: "ok" }),
  }));
  vi.stubGlobal("fetch", fetcher);
  const { unmount } = render(<SessionWorkbench />);
  await act(async () => {
    await vi.advanceTimersByTimeAsync(10);
  });
  const draft = screen.getByLabelText("会话草稿");
  fetcher.mockRejectedValue(new Error("offline"));
  await act(async () => {
    await vi.advanceTimersByTimeAsync(31_000);
  });
  expect(screen.getByRole("alert")).toBeTruthy();
  fetcher.mockResolvedValue({ ok: true, json: async () => ({ status: "ok" }) });
  await act(async () => {
    window.dispatchEvent(new Event("online"));
    await vi.advanceTimersByTimeAsync(10);
  });
  expect(screen.queryByRole("alert")).toBeNull();
  expect(screen.getByLabelText("会话草稿")).toBe(draft);
  unmount();
});

it("a health body that stalls past its deadline recovers and keeps the same draft and outage notice until confirmed", async () => {
  vi.useFakeTimers();
  let phase: "healthy" | "stall" | "offline" = "healthy";
  const fetcher = vi.fn(async (path: string) => {
    if (path !== "/api/session/health") return { ok: true, json: async () => ({}) };
    if (phase === "offline") throw new TypeError("Failed to fetch");
    return { ok: true, json: () => phase === "stall"
      ? new Promise(() => {}) // Abort does not settle every body reader.
      : Promise.resolve({ status: "ok", instance: "same-runtime" }),
    };
  });
  vi.stubGlobal("fetch", fetcher);
  const { unmount } = render(<SessionWorkbench />);
  await act(async () => { await vi.advanceTimersByTimeAsync(10); });
  const draft = screen.getByLabelText("会话草稿");
  phase = "stall";
  await act(async () => { await vi.advanceTimersByTimeAsync(42_000); });
  const alert = screen.getByRole("alert");
  expect(alert.textContent).toContain("会话服务连接中断");
  phase = "offline";
  await act(async () => {
    window.dispatchEvent(new Event("online"));
    await vi.advanceTimersByTimeAsync(100);
  });
  expect(screen.getByRole("alert")).toBe(alert);
  phase = "healthy";
  await act(async () => { await vi.advanceTimersByTimeAsync(1_500); });
  expect(screen.queryByRole("alert")).toBeNull();
  expect(screen.getByLabelText("会话草稿")).toBe(draft);
  unmount();
});

it("shows the remote update in session navigation and switches only when clicked", async () => {
  const onModeChange = vi.fn();
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string) =>
      url === "/api/app-version"
        ? {
            ok: true,
            status: 200,
            text: async () =>
              JSON.stringify({
                autoUpdate: {
                  enabled: true,
                  phase: "available",
                  branch: "v1.3.0",
                  remoteHead: "abcdef123456",
                },
              }),
          }
        : { ok: true, json: async () => ({ status: "ok" }) },
    ),
  );
  const { unmount } = render(<SessionWorkbench onModeChange={onModeChange} />);

  const button = await screen.findByRole("button", {
    name: /远程有新版本，切换到终端模式处理/,
  });
  expect(onModeChange).not.toHaveBeenCalled();
  fireEvent.click(button);
  expect(onModeChange).toHaveBeenCalledWith("terminal");
  unmount();
});

it("keeps draft mounted while sync notices collapse, retry, and recover", async () => {
  vi.useFakeTimers();
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => ({ ok: true, json: async () => ({ status: "ok" }) })),
  );
  const retried = vi.fn();
  window.addEventListener("session-sync-retry", retried);
  const { unmount, container } = render(<SessionWorkbench />);
  try {
    await act(async () => {
      await vi.advanceTimersByTimeAsync(10);
    });
    const draft = screen.getByLabelText("会话草稿");
    fireEvent.change(draft, { target: { value: "unsent draft" } });
    act(() => {
      useAgentCenterStore.setState({ tabSyncError: "HTTP 503" });
      useWorkspaceStore.setState({ projectSyncError: "HTTP 503" });
    });
    expect(screen.getAllByText("同步待重试")).toHaveLength(1);
    const trigger = screen.getByRole("button", { name: /同步待重试/ });
    expect(trigger.closest(".session-top-nav")).not.toBeNull();
    expect(trigger.getAttribute("aria-expanded")).toBe("false");
    expect(
      container.querySelector(".session-notices-anchor")?.nextElementSibling,
    ).toBe(container.querySelector(".session-content"));
    fireEvent.click(trigger);
    fireEvent.click(screen.getByRole("button", { name: "收起同步详情" }));
    expect(screen.queryByRole("button", { name: "立即同步" })).toBeNull();
    fireEvent.click(trigger);
    fireEvent.click(screen.getByRole("button", { name: "立即同步" }));
    expect(retried.mock.calls.map(([event]) => event.detail.channel)).toEqual([
      "tabs",
      "projects",
    ]);
    expect(screen.getByLabelText("会话草稿")).toBe(draft);
    expect((draft as HTMLTextAreaElement).value).toBe("unsent draft");
    act(() => {
      useAgentCenterStore.setState({ tabSyncError: null });
      useWorkspaceStore.setState({ projectSyncError: null });
    });
    expect(screen.queryByText("同步待重试")).toBeNull();
    expect(screen.getByLabelText("会话草稿")).toBe(draft);
  } finally {
    unmount();
    window.removeEventListener("session-sync-retry", retried);
    useAgentCenterStore.setState({ tabSyncError: null });
    useWorkspaceStore.setState({ projectSyncError: null });
  }
});
it("a read-only sync failure stays compact and never claims there are saved local edits", async () => {
  vi.useFakeTimers();
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => ({ ok: true, json: async () => ({ status: "ok" }) })),
  );
  const { unmount } = render(<SessionWorkbench />);
  await act(async () => {
    await vi.advanceTimersByTimeAsync(10);
  });
  act(() => {
    useAgentCenterStore.setState({
      tabSyncError: "HTTP 503",
      pendingTabOperations: [],
    });
    useWorkspaceStore.setState({
      projectSyncError: null,
      pendingProjectOperations: [],
    });
  });
  expect(
    screen.queryByText("修改已保存在本机，连接恢复后自动同步。"),
  ).toBeNull();
  const trigger = screen.getByRole("button", { name: /同步待重试/ });
  expect(trigger.getAttribute("aria-expanded")).toBe("false");
  unmount();
  useAgentCenterStore.setState({ tabSyncError: null });
});
