import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { beforeEach, expect, it, vi } from "vitest";
import { ThreadWorkflowToolbar } from "./ThreadWorkflowToolbar";
import { threadWorkflowActions, useThreadWorkflowActions } from "./actions";
import { useThreadWorkflowStore } from "./delivery";
const mocks = vi.hoisted(() => ({ search: vi.fn() }));
vi.mock("./nativeSearch", async (original) => ({
  ...(await original<typeof import("./nativeSearch")>()),
  searchThreadOccurrences: mocks.search,
}));
vi.mock("./service", () => ({ downloadThreadMarkdown: vi.fn() }));
vi.mock("react-i18next", () => ({
  useTranslation: () => ({ i18n: { language: "zh-CN" } }),
}));
const occurrence = {
  turnId: "native-turn",
  itemId: "native-item",
  snippet: "😀 native",
  snippetMatchRange: { start: 3, end: 9 },
  turnCursor: "inclusive-cursor",
};
beforeEach(() => {
  mocks.search
    .mockReset()
    .mockResolvedValue({ data: [occurrence], nextCursor: null });
  useThreadWorkflowActions.setState({
    panels: {},
    requests: {},
    focusRequests: {},
    moveRequests: {},
  });
  useThreadWorkflowStore.setState({ mutations: {}, inlineEdits: {} });
});
it("reports search progress and loaded counts until the native results are complete", async () => {
  const finalPage = {
    data: [{ ...occurrence, itemId: "second-item", turnId: "second-turn" }],
    nextCursor: null,
  };
  let finishPage!: (response: typeof finalPage) => void;
  mocks.search
    .mockResolvedValueOnce({ data: [occurrence], nextCursor: "more" })
    .mockImplementationOnce(
      () => new Promise<typeof finalPage>((resolve) => (finishPage = resolve)),
    );
  render(
    <ThreadWorkflowToolbar
      threadId="owner"
      rows={[]}
      turns={[]}
      onNavigate={vi.fn()}
    />,
  );
  act(() => threadWorkflowActions.request("owner", "search"));
  const status = screen.getByRole("status");
  expect(status.textContent).toBe("");
  fireEvent.change(screen.getByRole("textbox"), { target: { value: "native" } });
  expect(status.textContent).toBe("正在查找匹配结果");
  expect(screen.queryByText("没有匹配结果")).toBeNull();

  const results = within(await screen.findByRole("list", { name: "匹配结果" }));
  const more = screen.getByRole("button", { name: "载入更多搜索结果" });
  expect(results.getAllByRole("button")).toHaveLength(1);
  expect(results.queryByRole("button", { name: "载入更多搜索结果" })).toBeNull();
  expect(status.textContent).toBe("已载入 1 条匹配结果，还有更多");

  fireEvent.click(more);
  expect(status.textContent).toBe("正在载入更多匹配结果");
  expect(results.getAllByRole("button")).toHaveLength(1);
  await act(async () => finishPage(finalPage));
  expect(results.getAllByRole("button")).toHaveLength(2);
  expect(status.textContent).toBe("共 2 条匹配结果");
  expect(screen.queryByRole("button", { name: "载入更多搜索结果" })).toBeNull();
});

it("reports the scope of a fallback search when older history is still unloaded", async () => {
  mocks.search.mockResolvedValue(null);
  render(
    <ThreadWorkflowToolbar
      threadId="owner"
      rows={[
        {
          rowId: "local-row",
          itemId: "local-item",
          turnId: "local-turn",
          role: "user",
          text: "One loaded match",
        },
      ]}
      turns={[]}
      historyComplete={false}
      onNavigate={vi.fn()}
    />,
  );
  act(() => threadWorkflowActions.request("owner", "search"));
  const input = screen.getByRole("textbox");
  const status = screen.getByRole("status");
  fireEvent.change(input, { target: { value: "loaded" } });
  await waitFor(() =>
    expect(status.textContent).toBe("已载入的历史有 1 条匹配结果"),
  );
  fireEvent.change(input, { target: { value: "absent" } });
  await waitFor(() =>
    expect(status.textContent).toBe("已载入的历史没有匹配结果"),
  );
  expect(screen.queryByRole("list", { name: "匹配结果" })).toBeNull();
});

it("prepares actual native identity and UTF16 snippet without inventing a virtual row", async () => {
  const prepare = vi.fn().mockResolvedValue({
      rowId: "actual-stable-row",
      itemId: "native-item",
      turnId: "native-turn",
    }),
    navigate = vi.fn();
  render(
    <ThreadWorkflowToolbar
      threadId="owner"
      rows={[]}
      turns={[]}
      onNavigate={navigate}
      onPrepareMatch={prepare}
      historyComplete={false}
    />,
  );
  act(() => threadWorkflowActions.request("owner", "search"));
  fireEvent.change(screen.getByRole("textbox"), {
    target: { value: "native" },
  });
  const result = within(await screen.findByRole("listitem")).getByRole(
    "button",
    { name: /native/ },
  );
  expect(document.querySelector("mark")?.textContent).toBe("native");
  expect(screen.queryByText(/搜索与导出仅包含/)).toBeNull();
  fireEvent.click(result);
  expect(result.getAttribute("aria-current")).toBe("true");
  await waitFor(() =>
    expect(navigate).toHaveBeenCalledWith(
      expect.objectContaining({
        rowId: "actual-stable-row",
        itemId: "native-item",
        turnId: "native-turn",
        query: "native",
        occurrence: 0,
      }),
    ),
  );
  expect(prepare).toHaveBeenCalledWith(
    expect.objectContaining({
      threadId: "owner",
      turnCursor: "inclusive-cursor",
    }),
  );
  expect(prepare.mock.calls[0][0]).not.toHaveProperty("rowId");
});
it("a previous preparation cannot navigate a changed owner/query, and wrong item identity remains explicit", async () => {
  let resolve!: (anchor: unknown) => void;
  const prepare = vi
    .fn()
    .mockImplementationOnce(() => new Promise((done) => (resolve = done)))
    .mockResolvedValue({
      rowId: "wrong-row",
      itemId: "wrong-item",
      turnId: "native-turn",
    });
  const navigate = vi.fn();
  const view = render(
    <ThreadWorkflowToolbar
      threadId="owner"
      rows={[]}
      turns={[]}
      onNavigate={navigate}
      onPrepareMatch={prepare}
    />,
  );
  act(() => threadWorkflowActions.request("owner", "search"));
  fireEvent.change(screen.getByRole("textbox"), {
    target: { value: "native" },
  });
  fireEvent.click(await screen.findByRole("button", { name: /native/ }));
  fireEvent.change(screen.getByRole("textbox"), { target: { value: "new" } });
  await act(async () =>
    resolve({ rowId: "old-row", itemId: "native-item", turnId: "native-turn" }),
  );
  expect(navigate).not.toHaveBeenCalled();
  fireEvent.click(await screen.findByRole("button", { name: /native/ }));
  await screen.findByRole("alert");
  expect(navigate).not.toHaveBeenCalled();
  view.rerender(
    <ThreadWorkflowToolbar
      threadId="other-owner"
      rows={[]}
      turns={[]}
      onNavigate={navigate}
      onPrepareMatch={prepare}
    />,
  );
  expect(screen.queryByRole("textbox")).toBeNull();
});
