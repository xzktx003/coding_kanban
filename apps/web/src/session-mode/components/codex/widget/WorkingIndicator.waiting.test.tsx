import { act, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { WorkingIndicator } from "./WorkingIndicator";

vi.mock("react-i18next", () => ({
  useTranslation: () => ({
    t: (key: string) =>
      ({
        working: "进行中",
        worked: "用时",
        "activityGroup.thinking": "正在思考",
        waitingForOutput: "暂未显示本轮过程或回复",
      })[key],
  }),
}));

afterEach(() => vi.useRealTimers());

it("waits one second to show the thinking sweep and yields to live output", () => {
  vi.useFakeTimers();
  const timing = {
    turnId: "turn",
    startedAtMs: Date.now(),
    durationMs: null,
    status: "inProgress" as const,
  };
  const props = { threadId: "thread", turnTiming: timing };
  const { container, rerender, unmount } = render(
    <WorkingIndicator {...props} />,
  );
  act(() => vi.advanceTimersByTime(999));
  expect(container.querySelector("[data-codex-turn-status]")).toBeNull();
  act(() => vi.advanceTimersByTime(1));
  const status = container.querySelector("[data-codex-turn-status='thinking']");
  expect(status?.textContent).toContain("正在思考");
  expect(status?.querySelector("svg, .is-sweeping")).toBeNull();
  act(() => vi.advanceTimersByTime(600));
  expect(status?.querySelector(".is-sweeping")).toBeTruthy();
  rerender(<WorkingIndicator {...props} hasLiveMessage />);
  expect(container.querySelector("[data-codex-turn-status]")).toBeNull();
  unmount();
  expect(vi.getTimerCount()).toBe(0);
});

it("clears the thinking animation clock while the document is hidden", () => {
  vi.useFakeTimers();
  const hidden = vi.spyOn(document, "hidden", "get").mockReturnValue(false);
  const startedAtMs = Date.now();
  const view = render(
    <WorkingIndicator
      threadId="thread"
      turnTiming={{
        turnId: "turn",
        startedAtMs,
        durationMs: null,
        status: "inProgress",
      }}
      showWorkNotice={false}
    />,
  );
  try {
    act(() => vi.advanceTimersByTime(1000));
    act(() => vi.advanceTimersByTime(600));
    expect(view.container.querySelector(".is-sweeping")).toBeTruthy();
    hidden.mockReturnValue(true);
    act(() => document.dispatchEvent(new Event("visibilitychange")));
    expect(view.container.querySelector(".is-sweeping")).toBeNull();
    expect(vi.getTimerCount()).toBe(0);
    hidden.mockReturnValue(false);
    act(() => document.dispatchEvent(new Event("visibilitychange")));
    act(() => vi.advanceTimersByTime(600));
    expect(view.container.querySelector(".is-sweeping")).toBeTruthy();
  } finally {
    view.unmount();
    hidden.mockRestore();
  }
  expect(vi.getTimerCount()).toBe(0);
});

it("explains silence in a recovered running turn even without a work row", () => {
  vi.useFakeTimers();
  vi.setSystemTime(1_000_000);
  const timing = {
    turnId: "turn",
    startedAtMs: Date.now(),
    durationMs: null,
    status: "inProgress" as const,
  };
  const { rerender } = render(
    <WorkingIndicator threadId="thread" turnTiming={timing} />,
  );
  expect(screen.queryByText("暂未显示本轮过程或回复")).toBeNull();
  act(() => vi.advanceTimersByTime(30_000));
  expect(screen.getByText("暂未显示本轮过程或回复")).toBeTruthy();
  rerender(
    <WorkingIndicator threadId="thread" turnTiming={timing} hasLiveMessage />,
  );
  expect(screen.queryByText("暂未显示本轮过程或回复")).toBeNull();
  rerender(
    <WorkingIndicator
      threadId="thread"
      turnTiming={timing}
      retryNotice={{
        turnId: timing.turnId,
        message: "retry",
        additionalDetails: null,
      }}
    />,
  );
  expect(screen.queryByText("暂未显示本轮过程或回复")).toBeNull();
  expect(screen.getByText(/retry/)).toBeTruthy();
  for (const startedAtMs of [-1, Number.NaN]) {
    rerender(
      <WorkingIndicator
        threadId="thread"
        turnTiming={{ ...timing, startedAtMs }}
      />,
    );
    expect(screen.queryByText("暂未显示本轮过程或回复")).toBeNull();
  }
  rerender(
    <WorkingIndicator
      threadId="thread"
      turnTiming={{ ...timing, status: "completed", durationMs: 30_000 }}
    />,
  );
  expect(screen.queryByText("暂未显示本轮过程或回复")).toBeNull();
});
