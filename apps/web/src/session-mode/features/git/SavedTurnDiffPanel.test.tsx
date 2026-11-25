import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { beforeEach, expect, it, vi } from "vitest";
import { SavedTurnDiffPanel } from "./SavedTurnDiffPanel";
import { useSavedTurnReviewStore } from "@session/stores/useSavedTurnReviewStore";
import {
  useWorkspaceStore,
  useEditorStore,
  useLayoutStore,
} from "@session/stores";
import { resolveWorkspaceFileReference } from "@session/services/workspaceFiles";
import {
  readDraft,
  sessionDraftKey,
  useSessionDraftStore,
} from "@session/stores/useSessionDraftStore";
const api = vi.hoisted(() => ({ apply: vi.fn(), status: vi.fn() }));
vi.mock("@session/services/savedPatchService", () => ({
  savedPatchApply: api.apply,
  savedPatchStatus: api.status,
}));
vi.mock("@session/services/workspaceFiles", async (importOriginal) => ({
  ...(await importOriginal<
    typeof import("@session/services/workspaceFiles")
  >()),
  resolveWorkspaceFileReference: vi.fn(),
}));
const patch =
  "--- a/file.py\n+++ b/file.py\n@@ -79,3 +79,3 @@\n prefix\n-before\n+after\n suffix\n";
beforeEach(() => {
  vi.mocked(resolveWorkspaceFileReference)
    .mockReset()
    .mockResolvedValue({ root: "/linked", path: "/linked/file.py" });
  useLayoutStore.setState({
    activeRightPanelTab: "diff",
    isRightPanelOpen: true,
    view: "agent",
  });
  useSavedTurnReviewStore.setState({ feedback: {} });
  useSessionDraftStore.setState({ drafts: {} });
  useWorkspaceStore.setState({ cwd: "/b" });
  useEditorStore.getState().resetFiles();
  useSavedTurnReviewStore.getState().open(
    {
      threadId: "a",
      turnId: "history",
      cwd: "/a",
      changes: [
        {
          path: "file.py",
          diff: patch,
          kind: { type: "update", move_path: null },
          addedCount: 1,
          removedCount: 1,
        },
      ],
      batches: [],
    },
    "file.py",
  );
});
it("persists captured line feedback and adds it only to its owner's detached composer draft", async () => {
  render(<SavedTurnDiffPanel />);
  fireEvent.click(screen.getByRole("button", { name: "选择新文件第 80 行" }));
  fireEvent.change(screen.getByRole("textbox", { name: "行评论" }), {
    target: { value: "Keep the saved contract" },
  });
  fireEvent.click(screen.getByRole("button", { name: "保存评论" }));
  fireEvent.click(screen.getByRole("button", { name: "加入此会话草稿" }));
  expect(readDraft(sessionDraftKey("codex", "a")).text).toContain(
    "/a/file.py:80-80",
  );
  expect(readDraft(sessionDraftKey("codex", "a")).text).toContain(
    "Keep the saved contract",
  );
  expect(readDraft(sessionDraftKey("codex", "b")).text).toBe("");
  expect(useWorkspaceStore.getState().cwd).toBe("/b");
  expect(api.apply).not.toHaveBeenCalled();
  expect(
    (
      screen.getByRole("button", {
        name: "已加入此会话草稿",
      }) as HTMLButtonElement
    ).disabled,
  ).toBe(true);
});
it("reviews the captured saved patch at original coordinates and opens the owner's file, never current Git", async () => {
  render(<SavedTurnDiffPanel />);
  expect(
    screen
      .getByRole("region", { name: "保存的轮次变更" })
      .getAttribute("data-owner-thread"),
  ).toBe("a");
  await waitFor(() =>
    expect(
      document.querySelector('[data-new-line="80"]')?.textContent,
    ).toContain("after"),
  );
  fireEvent.click(screen.getByRole("button", { name: "打开 file.py" }));
  expect(resolveWorkspaceFileReference).toHaveBeenCalledWith(
    "/a",
    "/a/file.py",
  );
  await waitFor(() =>
    expect(useEditorStore.getState()).toMatchObject({
      activeFile: "/linked/file.py",
      roots: { "/linked/file.py": "/linked" },
      revealLocation: { line: 79 },
    }),
  );
  expect(useWorkspaceStore.getState().cwd).toBe("/b");
  expect(api.apply).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole("button", { name: "查看当前工作区变更" }));
  expect(useSavedTurnReviewStore.getState().target).toBeNull();
});

it.each(["hide panel", "replace review", "show settings"] as const)(
  "keeps a pending file open from changing the current view after %s",
  async (action) => {
    let finish!: (target: { root: string; path: string }) => void;
    vi.mocked(resolveWorkspaceFileReference).mockReturnValueOnce(
      new Promise((resolve) => {
        finish = resolve;
      }),
    );
    render(<SavedTurnDiffPanel />);
    fireEvent.click(screen.getByRole("button", { name: "打开 file.py" }));
    expect(resolveWorkspaceFileReference).toHaveBeenCalledWith(
      "/a",
      "/a/file.py",
    );
    act(() => {
      if (action === "hide panel")
        useLayoutStore.getState().setRightPanelOpen(false);
      else if (action === "show settings")
        useLayoutStore.setState({ view: "settings" });
      else
        useSavedTurnReviewStore
          .getState()
          .open({
            ...useSavedTurnReviewStore.getState().target!,
            turnId: "second-review",
          });
    });
    await act(async () => finish({ root: "/linked", path: "/linked/file.py" }));
    expect(useEditorStore.getState().activeFile).toBeNull();
    expect(useLayoutStore.getState().activeRightPanelTab).toBe("diff");
    if (action === "hide panel")
      expect(useLayoutStore.getState().isRightPanelOpen).toBe(false);
    else if (action === "show settings")
      expect(useLayoutStore.getState().view).toBe("settings");
    else
      expect(useSavedTurnReviewStore.getState().target?.turnId).toBe(
        "second-review",
      );
  },
);
