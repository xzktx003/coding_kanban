import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, expect, it, vi } from "vitest";
import { useWorkspaceStore } from "@session/stores/useWorkspaceStore";
import { openWorkspaceFileReference } from "@session/services/openWorkspaceFileReference";
import { useCodexStore } from "../stores/useCodexStore";
import { CodexTranscriptPreparing } from "./CodexTranscriptPreparing";

vi.mock("@session/services/openWorkspaceFileReference", () => ({
  openWorkspaceFileReference: vi.fn(async () => true),
}));

beforeEach(() => {
  vi.clearAllMocks();
  useCodexStore.setState({ events: {}, streamingAgentMessages: {} } as never);
});

it("keeps fallback messages readable with emphasis, lists, and display math", () => {
  useCodexStore.setState({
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
              text: String.raw`**结论**

- 保留列表
- 保留公式：\[
x^2
\]`,
              phase: "final_answer",
              memoryCitation: null,
            },
          },
        },
      ],
    },
  } as never);

  const { container } = render(
    <CodexTranscriptPreparing threadId="owner" failed />,
  );

  expect(container.querySelector("strong")?.textContent).toBe("结论");
  expect(container.querySelectorAll("li")).toHaveLength(2);
  expect(container.querySelector(".katex-display .katex")).not.toBeNull();
  expect(container.textContent).not.toContain("\\[");
});

it("keeps the recovery actions and diagnostic details available", () => {
  const retry = () => undefined;
  const refresh = () => undefined;
  const { getByRole, getByText } = render(
    <CodexTranscriptPreparing
      threadId="owner"
      failed
      failure="SyntaxError: failed to load transcript"
      onRetry={retry}
      onRefresh={refresh}
    />,
  );

  expect(getByRole("button", { name: "重试完整消息" })).toBeTruthy();
  expect(getByRole("button", { name: "刷新页面" })).toBeTruthy();
  expect(getByText("查看错误详情")).toBeTruthy();
});

it.each([false, true])(
  "opens owner-scoped links before the full renderer is available (failed: %s)",
  async (failed) => {
    useWorkspaceStore.setState({ cwd: "/unrelated" });
    useCodexStore.setState({
      threads: [{ id: "owner", cwd: "/thread-project" }],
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
                text: "[截图](/evidence/portrait.png) [记录](./README.md:2:3) [文件 URI](file:///evidence/with%20space.md#L4) [网页](//example.com/file.png)",
                phase: "final_answer",
              },
            },
          },
        ],
      },
    } as never);

    render(<CodexTranscriptPreparing threadId="owner" failed={failed} />);

    const screenshot = screen.getByRole("link", { name: "截图" });
    expect(screenshot.getAttribute("target")).toBeNull();
    expect(screenshot.getAttribute("href")).toMatch(/^#codex-file=/);
    expect(fireEvent.click(screenshot)).toBe(false);
    fireEvent.click(screen.getByRole("link", { name: "记录" }));
    fireEvent.keyDown(screen.getByRole("link", { name: "文件 URI" }), {
      key: " ",
    });
    const web = screen.getByRole("link", { name: "网页" });
    expect(web.getAttribute("href")).toBe("//example.com/file.png");
    expect(web.getAttribute("target")).toBe("_blank");

    await waitFor(() =>
      expect(openWorkspaceFileReference).toHaveBeenCalledTimes(3),
    );
    expect(openWorkspaceFileReference).toHaveBeenNthCalledWith(
      1,
      { path: "/evidence/portrait.png" },
      "/thread-project",
    );
    expect(openWorkspaceFileReference).toHaveBeenNthCalledWith(
      2,
      { path: "/thread-project/README.md", line: 2, column: 3 },
      "/thread-project",
    );
    expect(openWorkspaceFileReference).toHaveBeenNthCalledWith(
      3,
      { path: "/evidence/with space.md", line: 4 },
      "/thread-project",
    );
  },
);
