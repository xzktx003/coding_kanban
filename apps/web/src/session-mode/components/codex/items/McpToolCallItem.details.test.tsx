import { act, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeAll, expect, it, vi } from "vitest";
import i18next from "i18next";
import { initReactI18next } from "react-i18next";
import type { ThreadItem } from "@session/bindings/v2";
import { zh } from "@session/locales/zh";
import { TranscriptDetailVisibility } from "../hooks/transcriptDetailVisibility";
import { McpToolCallItem } from "./McpToolCallItem";

vi.mock("@session/contexts/ThemeContext", () => ({
  useThemeContext: () => ({ resolvedTheme: "dark" }),
}));
vi.mock("@session/lib/eventStream", () => ({
  openEventStream: () => () => {},
}));

const item = {
  type: "mcpToolCall",
  id: "lookup",
  server: "fixture",
  tool: "inspect",
  status: "completed",
  arguments: {},
  appContext: null,
  pluginId: null,
  result: null,
  error: null,
  durationMs: 4,
  transcriptMetadataOnly: true,
} satisfies Extract<ThreadItem, { type: "mcpToolCall" }> & {
  transcriptMetadataOnly: true;
};
const target = { threadId: "thread", turnId: "turn", itemId: "lookup" };
function response(text: string, identity = {}) {
  const { transcriptMetadataOnly: _, ...metadata } = item;
  return Response.json({
    ...target,
    item: {
      ...metadata,
      result: {
        content: [{ type: "text", text }],
        structuredContent: null,
        _meta: null,
      },
      ...identity,
    },
  });
}
function row(visible = true, value: ThreadItem = item) {
  return (
    <TranscriptDetailVisibility.Provider value={visible}>
      <McpToolCallItem
        item={value}
        threadId={target.threadId}
        turnId={target.turnId}
      />
    </TranscriptDetailVisibility.Provider>
  );
}
const toggle = () => screen.getByRole("button", { name: /Inspect/i });

beforeAll(async () => {
  await i18next.use(initReactI18next).init({
    lng: "zh",
    resources: { zh: { thread: zh.thread } },
  });
});
afterEach(() => vi.unstubAllGlobals());

it("fetches the exact saved result on explicit expansion and releases it on collapse", async () => {
  const fetch = vi
    .fn()
    .mockResolvedValueOnce(response("first saved MCP result"))
    .mockResolvedValueOnce(response("second saved MCP result"));
  vi.stubGlobal("fetch", fetch);
  render(row());
  expect(fetch).not.toHaveBeenCalled();
  fireEvent.click(toggle());
  expect(await screen.findByText("first saved MCP result")).toBeTruthy();
  const [url, request] = fetch.mock.calls[0];
  expect(String(url)).toMatch(/\/api\/codex\/thread\/item-detail$/);
  expect(JSON.parse(request.body)).toEqual({
    ...target,
    expectedType: "mcpToolCall",
  });
  fireEvent.click(toggle());
  expect(screen.queryByText("first saved MCP result")).toBeNull();
  fireEvent.click(toggle());
  expect(await screen.findByText("second saved MCP result")).toBeTruthy();
  expect(fetch).toHaveBeenCalledTimes(2);
});

it("cancels a hidden read, discards its late body and reopens only on request", async () => {
  let finish!: (value: Response) => void;
  const fetch = vi
    .fn()
    .mockImplementationOnce(
      () =>
        new Promise<Response>((resolve) => {
          finish = resolve;
        }),
    )
    .mockResolvedValueOnce(response("reloaded result"));
  vi.stubGlobal("fetch", fetch);
  const view = render(row());
  fireEvent.click(toggle());
  const signal = fetch.mock.calls[0][1].signal as AbortSignal;
  view.rerender(row(false));
  expect(signal.aborted).toBe(true);
  await act(async () => finish(response("late hidden result")));
  view.rerender(row());
  expect(screen.queryByText("late hidden result")).toBeNull();
  expect(fetch).toHaveBeenCalledTimes(1);
  fireEvent.click(screen.getByRole("button", { name: "加载详情" }));
  expect(await screen.findByText("reloaded result")).toBeTruthy();
});

it("rejects a mismatched saved tool and retries the original identity", async () => {
  const fetch = vi
    .fn()
    .mockResolvedValueOnce(
      response("another tool result", { tool: "different" }),
    )
    .mockResolvedValueOnce(response("matching tool result"));
  vi.stubGlobal("fetch", fetch);
  render(row());
  fireEvent.click(toggle());
  const retry = await screen.findByRole("button", { name: "重试" });
  expect(screen.queryByText("another tool result")).toBeNull();
  fireEvent.click(retry);
  expect(await screen.findByText("matching tool result")).toBeTruthy();
});

it("keeps a running call with no result compact", () => {
  const fetch = vi.fn();
  vi.stubGlobal("fetch", fetch);
  render(row(true, { ...item, status: "inProgress" }));
  expect(screen.queryByRole("button", { name: /Inspect/i })).toBeNull();
  expect(fetch).not.toHaveBeenCalled();
});
