import { act, fireEvent, render, screen } from "@testing-library/react";
import i18next from "i18next";
import { initReactI18next } from "react-i18next";
import { afterEach, beforeAll, expect, it, vi } from "vitest";
import type { ServerNotification } from "@session/bindings";
import { zh } from "@session/locales/zh";
import { TranscriptDetailVisibility } from "../hooks/transcriptDetailVisibility";
import { EventItem } from "./EventItem";

vi.mock("@session/lib/eventStream", () => ({
  openEventStream: () => () => {},
}));

const target = { threadId: "thread", turnId: "turn", itemId: "apply" };
const path = "/fixture/selected.ts";
const kind = { type: "update", move_path: null } as const;
const projectedChange = { path, kind, diff: "", transcriptMetadataOnly: true };
const event: ServerNotification = {
  method: "item/completed",
  params: {
    threadId: target.threadId,
    turnId: target.turnId,
    completedAtMs: 1,
    item: {
      id: target.itemId,
      type: "fileChange",
      status: "completed",
      changes: [projectedChange],
    },
  },
};

const patch = (text: string) => `@@ -71 +71 @@\n-before\n+${text}\n`;
const response = (text: string, selected: Record<string, unknown> = {}) =>
  Response.json({
    ...target,
    item: {
      type: "fileChange",
      id: target.itemId,
      status: "completed",
      changes: {
        [path]: { type: "update", unified_diff: patch(text), ...selected },
        "/another/selected.ts": {
          type: "update",
          unified_diff: patch("foreign_file"),
        },
      },
    },
  });
const row = (visible = true) => (
  <TranscriptDetailVisibility.Provider value={visible}>
    <EventItem event={event} />
  </TranscriptDetailVisibility.Provider>
);
const disclosure = () =>
  screen.getByRole("button", { name: /selected\.ts Diff/ });

beforeAll(async () => {
  await i18next.use(initReactI18next).init({
    lng: "zh",
    resources: { zh: { thread: zh.thread } },
  });
});
afterEach(() => vi.unstubAllGlobals());

it("reads an omitted patch on explicit expansion and keeps only the selected file", async () => {
  const fetch = vi.fn().mockResolvedValueOnce(response("selected_patch"));
  vi.stubGlobal("fetch", fetch);
  render(row());
  expect(fetch).not.toHaveBeenCalled();
  expect(disclosure().hasAttribute("disabled")).toBe(false);
  fireEvent.click(disclosure());
  expect(await screen.findByText("selected_patch")).toBeTruthy();
  expect(screen.queryByText("foreign_file")).toBeNull();
  const [url, options] = fetch.mock.calls[0];
  expect(String(url)).toMatch(/\/api\/codex\/thread\/item-detail$/);
  expect(JSON.parse(options.body)).toEqual({
    ...target,
    expectedType: "fileChange",
  });

  fireEvent.click(disclosure());
  expect(screen.queryByText("selected_patch")).toBeNull();
  expect(fetch).toHaveBeenCalledTimes(1);
});

it("cancels a hidden patch read and asks before reloading the file", async () => {
  let finish!: (response: Response) => void;
  const fetch = vi
    .fn()
    .mockImplementationOnce(
      () =>
        new Promise<Response>((resolve) => {
          finish = resolve;
        }),
    )
    .mockResolvedValueOnce(response("reloaded_patch"));
  vi.stubGlobal("fetch", fetch);
  const view = render(row());
  fireEvent.click(disclosure());
  expect(fetch).toHaveBeenCalledTimes(1);
  const signal = fetch.mock.calls[0][1].signal as AbortSignal;
  view.rerender(row(false));
  expect(signal.aborted).toBe(true);
  await act(async () => finish(response("stale_patch")));

  view.rerender(row());
  expect(screen.queryByText("stale_patch")).toBeNull();
  expect(fetch).toHaveBeenCalledTimes(1);
  fireEvent.click(screen.getByRole("button", { name: "加载详情" }));
  expect(await screen.findByText("reloaded_patch")).toBeTruthy();
});

it("rejects a different rename for the same path and retries the original selection", async () => {
  const fetch = vi
    .fn()
    .mockResolvedValueOnce(
      response("foreign_rename", { move_path: "/another/destination.ts" }),
    )
    .mockResolvedValueOnce(response("original_patch"));
  vi.stubGlobal("fetch", fetch);
  render(row());
  fireEvent.click(disclosure());
  expect(await screen.findByText("未能核实该文件属于这次改动")).toBeTruthy();
  expect(screen.queryByText("foreign_rename")).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "重试" }));
  expect(await screen.findByText("original_patch")).toBeTruthy();
  expect(fetch.mock.calls[1][1].body).toBe(fetch.mock.calls[0][1].body);
});

it("offers the full original copy when the saved patch exceeds the display budget", async () => {
  const content = "x".repeat(110_000);
  vi.stubGlobal("fetch", vi.fn().mockResolvedValueOnce(response(content)));
  const priorClipboard = Object.getOwnPropertyDescriptor(
    navigator,
    "clipboard",
  );
  const writeText = vi.fn().mockResolvedValue(undefined);
  Object.defineProperty(navigator, "clipboard", {
    configurable: true,
    value: { writeText },
  });
  try {
    const view = render(row());
    fireEvent.click(disclosure());
    expect(
      await screen.findByText("Diff 超出预览大小，可复制完整补丁。"),
    ).toBeTruthy();
    expect(view.container.querySelector(".codex-diff-line")).toBeNull();
    await act(async () =>
      fireEvent.click(screen.getByRole("button", { name: "Copy" })),
    );
    expect(writeText).toHaveBeenCalledWith(patch(content));
  } finally {
    if (priorClipboard)
      Object.defineProperty(navigator, "clipboard", priorClipboard);
    else delete (navigator as { clipboard?: unknown }).clipboard;
  }
});
