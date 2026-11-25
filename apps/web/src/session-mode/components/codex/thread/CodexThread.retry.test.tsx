import { act, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { CodexThread } from "./CodexThread";
import { transcriptRendererStore } from "./transcriptRendererLoader";

const fixture = vi.hoisted(() => ({
  failingThreadId: "retry-thread",
}));

vi.mock("./transcriptRendererLoader", async () => {
  const { createStore } = await import("zustand/vanilla");
  return {
    transcriptRendererStore: createStore(() => ({
      Renderer: ({ activeThreadId }: { activeThreadId: string }) => {
        if (fixture.failingThreadId === activeThreadId)
          throw new Error("fixture transcript render error");
        return <div>完整消息加载成功：{activeThreadId}</div>;
      },
      failure: null,
    })),
    observeTranscriptRenderer: () => {},
  };
});

vi.mock("../hooks/useTranscriptVisibility", () => ({
  useTranscriptVisibility: () => ({
    ref: () => {},
    renderTranscript: true,
    visible: true,
  }),
}));

afterEach(() => {
  fixture.failingThreadId = "retry-thread";
  transcriptRendererStore.setState(transcriptRendererStore.getInitialState());
  vi.restoreAllMocks();
});

it("logs the render failure and retries the rich transcript without reloading the page", async () => {
  const errorLog = vi.spyOn(console, "error").mockImplementation(() => {});
  render(<CodexThread threadId="retry-thread" />);

  expect((await screen.findByRole("alert")).textContent).toContain(
    "近期正文和草稿仍已保留",
  );
  expect(
    screen.getByText("Error: fixture transcript render error"),
  ).toBeTruthy();
  expect(screen.getByRole("button", { name: "刷新页面" })).toBeTruthy();
  expect(
    errorLog.mock.calls.some(
      ([message, details]) =>
        message === "[CodexThread] Transcript renderer failed." &&
        (
          details as {
            threadId?: string;
            error?: Error;
            componentStack?: string;
          }
        ).threadId === "retry-thread" &&
        (details as { error?: Error }).error?.message ===
          "fixture transcript render error" &&
        Boolean((details as { componentStack?: string }).componentStack),
    ),
  ).toBe(true);

  fixture.failingThreadId = "";
  fireEvent.click(screen.getByRole("button", { name: "重试完整消息" }));
  expect(
    await screen.findByText("完整消息加载成功：retry-thread"),
  ).toBeTruthy();
  expect(screen.queryByRole("alert")).toBeNull();
});

it("clears a thread-specific render error after switching threads", async () => {
  const { rerender } = render(<CodexThread threadId="retry-thread" />);
  expect(await screen.findByRole("alert")).toBeTruthy();

  fixture.failingThreadId = "";
  rerender(<CodexThread threadId="healthy-thread" />);

  expect(
    await screen.findByText("完整消息加载成功：healthy-thread"),
  ).toBeTruthy();
  expect(screen.queryByRole("alert")).toBeNull();
});

it("mounts the recovered renderer for the thread that is currently open", async () => {
  fixture.failingThreadId = "";
  transcriptRendererStore.setState({
    Renderer: null,
    failure: "fixture transcript import error",
  });
  const { rerender } = render(<CodexThread threadId="load-error-thread" />);

  expect(await screen.findByRole("alert")).toBeTruthy();

  rerender(<CodexThread threadId="healthy-thread" />);
  act(() => {
    transcriptRendererStore.setState(transcriptRendererStore.getInitialState());
  });

  expect(
    await screen.findByText("完整消息加载成功：healthy-thread"),
  ).toBeTruthy();
  expect(screen.queryByRole("alert")).toBeNull();
});

it("offers an explicit reload with error details after a module failure", async () => {
  fixture.failingThreadId = "";
  transcriptRendererStore.setState({
    Renderer: null,
    failure: "fixture transcript import error",
  });
  render(<CodexThread threadId="same-thread-import-error" />);

  expect(await screen.findByRole("alert")).toBeTruthy();
  expect(screen.getByRole("button", { name: "刷新并重试完整消息" })).toBeTruthy();
  expect(screen.getByText("查看错误详情")).toBeTruthy();
});

it("records the inner transcript crash even when the whole-workbench boundary is not reached", async () => {
  vi.spyOn(console, "error").mockImplementation(() => {});
  sessionStorage.removeItem("kanban:workbench:last-error");
  render(<CodexThread threadId="retry-thread" />);
  await screen.findByRole("alert");
  const diagnostic = JSON.parse(
    sessionStorage.getItem("kanban:workbench:last-error")!,
  );
  expect(diagnostic.message).toBe("fixture transcript render error");
  expect(diagnostic.mode).toBe("会话正文");
  expect(diagnostic.componentStack).toContain("Renderer");
  expect(diagnostic.visibility).toBe(document.visibilityState);
});
