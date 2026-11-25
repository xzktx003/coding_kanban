import { fireEvent, render, screen } from "@testing-library/react";
import { act } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { useCodexStore } from "../stores/useCodexStore";
import { CodexThread } from "./CodexThread";

vi.mock("./CodexTranscript", () => new Promise(() => {}));
vi.mock("../hooks/useTranscriptVisibility", () => ({
  useTranscriptVisibility: () => ({
    ref: () => {},
    renderTranscript: true,
    visible: true,
  }),
}));
vi.mock("@session/lib/eventStream", () => ({
  openEventStream: () => () => {},
}));

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

it("keeps the exact conversation and composer usable under one deadline across tab changes", async () => {
  vi.useFakeTimers();
  vi.spyOn(navigator, "onLine", "get").mockReturnValue(false);
  useCodexStore.setState({
    currentThreadId: "other",
    events: {
      owner: [
        {
          method: "item/completed",
          params: {
            threadId: "owner",
            turnId: "turn",
            item: {
              type: "agentMessage",
              id: "answer",
              text: "The captured owner's cached answer",
              phase: "final_answer",
              memoryCitation: null,
            },
          },
        },
      ],
      other: [
        {
          method: "item/completed",
          params: {
            threadId: "other",
            turnId: "turn2",
            item: {
              type: "agentMessage",
              id: "answer2",
              text: "Another target's answer",
              phase: "final_answer",
              memoryCitation: null,
            },
          },
        },
      ],
    },
  } as never);
  const view = render(
    <>
      <CodexThread threadId="owner" />
      <textarea aria-label="composer" />
    </>,
  );
  expect(screen.getByText("The captured owner's cached answer")).toBeTruthy();
  expect(screen.queryByText("Another target's answer")).toBeNull();
  expect(
    document.querySelector('[data-transcript-preparing="owner"]'),
  ).toBeTruthy();
  const composer = screen.getByRole("textbox", { name: "composer" });
  fireEvent.change(composer, { target: { value: "a saved draft" } });
  expect((composer as HTMLTextAreaElement).value).toBe("a saved draft");

  await act(async () => {
    await vi.advanceTimersByTimeAsync(7_000);
  });
  view.rerender(
    <>
      <CodexThread threadId="other" />
      <textarea aria-label="composer" />
    </>,
  );
  expect(screen.getByText("Another target's answer")).toBeTruthy();
  expect(screen.queryByRole("alert")).toBeNull();

  await act(async () => {
    await vi.advanceTimersByTimeAsync(5_000);
  });

  expect(
    screen.getByText(/完整消息渲染模块在 12 秒内没有完成/),
  ).toBeTruthy();
  expect(screen.getByText("Another target's answer")).toBeTruthy();
  expect(screen.queryByText("The captured owner's cached answer")).toBeNull();
  expect(screen.getByRole("button", { name: "刷新并重试完整消息" })).toBeTruthy();
  expect((composer as HTMLTextAreaElement).value).toBe("a saved draft");
});
