import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { expect, it, vi } from "vitest";
import { projectCodexChatValue } from "@agent-orchestrator/shared";
import type { ServerNotification } from "@session/bindings";
import { EventItem } from "./EventItem";
import { IndividualFileChanges } from "./IndividualFileChanges";
import { useCodexStore } from "../stores/useCodexStore";
import { CodexContentOwner } from "../presentation/ownerContext";
import { useEditorStore, useWorkspaceStore } from "@session/stores";
import { resolveWorkspaceFileReference } from "@session/services/workspaceFiles";
import { getChangeCounts, getDiffViewerProps } from "./fileChangeLogic";

vi.mock("@session/services/workspaceFiles", async (importOriginal) => ({
  ...(await importOriginal<
    typeof import("@session/services/workspaceFiles")
  >()),
  resolveWorkspaceFileReference: vi.fn(),
}));

it("resolves literal protocol paths using the original project before opening the real file", async () => {
  useWorkspaceStore.setState({ cwd: "/foreign" });
  useCodexStore.setState({
    threads: [{ id: "owner", cwd: "/owner" }] as never,
  });
  useEditorStore.getState().resetFiles();
  const path = "/owner/100%:12[blue](tag).ts";
  const realFile = "/linked/100%:12[blue](tag).ts";
  vi.mocked(resolveWorkspaceFileReference).mockResolvedValue({
    root: "/linked",
    path: realFile,
  });
  render(
    <CodexContentOwner.Provider value="owner">
      <IndividualFileChanges
        changes={[
          {
            path,
            kind: { type: "update", move_path: null },
            diff: "@@ -80 +80 @@\n-old\n+new\n",
          },
        ]}
        fileChangeMap={{ add: "创建", update: "编辑", delete: "删除" }}
        getChangeCounts={getChangeCounts}
        getDiffViewerProps={getDiffViewerProps}
      />
    </CodexContentOwner.Provider>,
  );
  fireEvent.click(
    screen.getByRole("button", { name: "100%:12[blue](tag).ts" }),
  );
  expect(resolveWorkspaceFileReference).toHaveBeenCalledWith("/owner", path);
  await waitFor(() =>
    expect(useEditorStore.getState().activeFile).toBe(realFile),
  );
  expect(useEditorStore.getState().roots[realFile]).toBe("/linked");
  expect(useWorkspaceStore.getState().cwd).toBe("/foreign");
});

it("expands a chat file change into the plugin diff card with path, counts, and original lines", () => {
  const path = "backend/hmops/xh3/vsum_inner_torch.py";
  render(
    <CodexContentOwner.Provider value="owner">
      <IndividualFileChanges
        changes={[
          {
            path,
            kind: { type: "update", move_path: null },
            diff: "@@ -593,4 +593,4 @@\n if all_position:\n-seed[0] = initial_value\n+# 切片 fill_ 直接写设备内存\n+seed[:1].fill_(float(initial_value))\n else:\n",
          },
        ]}
        fileChangeMap={{ add: "创建", update: "已编辑", delete: "删除" }}
        getChangeCounts={getChangeCounts}
        getDiffViewerProps={getDiffViewerProps}
      />
    </CodexContentOwner.Provider>,
  );
  fireEvent.click(
    screen.getByRole("button", {
      name: `展开或收起 ${path.split("/").pop()} Diff`,
    }),
  );
  const card = document.querySelector(".codex-chat-file-diff");
  expect(card).toBeTruthy();
  const name = card?.querySelector(".codex-chat-file-diff-path");
  expect(name?.textContent).toBe(path.split("/").pop());
  expect(name?.getAttribute("title")).toBe(path);
  expect(card?.textContent).toContain("+2");
  expect(card?.textContent).toContain("-1");
  expect(screen.getAllByText("594").length).toBeGreaterThan(0);
  expect(card?.textContent).toContain("seed[0] = initial_value");
  expect(card?.textContent).toContain("seed[:1].fill_(float(initial_value))");
  expect(
    document.querySelector(".codex-diff-line[data-kind='remove']"),
  ).toBeTruthy();
  expect(
    document.querySelector(".codex-diff-line[data-kind='add']"),
  ).toBeTruthy();
});

it("opens both filename buttons at the first new-side hunk position", async () => {
  const file = "/owner/file.ts";
  useEditorStore.getState().resetFiles();
  useCodexStore.setState({
    threads: [{ id: "owner", cwd: "/owner" }] as never,
  });
  vi.mocked(resolveWorkspaceFileReference).mockResolvedValue({
    root: "/owner",
    path: file,
  });
  const view = render(
    <CodexContentOwner.Provider value="owner">
      <IndividualFileChanges
        changes={[
          {
            path: file,
            kind: { type: "update", move_path: null },
            diff: "--- a/file.ts\n+++ b/file.ts\n@@ -70,3 +90,3 @@\n context\n-before\n+after\n trailing context\n",
          },
        ]}
        fileChangeMap={{ add: "创建", update: "已编辑", delete: "删除" }}
        getChangeCounts={getChangeCounts}
        getDiffViewerProps={getDiffViewerProps}
      />
    </CodexContentOwner.Provider>,
  );
  fireEvent.click(screen.getByRole("button", { name: "file.ts" }));
  await waitFor(() =>
    expect(useEditorStore.getState().revealLocation).toMatchObject({
      path: file,
      line: 90,
    }),
  );
  const previous = useEditorStore.getState().revealLocation;
  fireEvent.click(
    screen.getByRole("button", { name: "展开或收起 file.ts Diff" }),
  );
  fireEvent.click(view.container.querySelector(".codex-chat-file-diff-path")!);
  await waitFor(() => {
    expect(useEditorStore.getState().revealLocation).not.toBe(previous);
    expect(useEditorStore.getState().revealLocation).toMatchObject({
      path: file,
      line: 90,
    });
  });
});

it("keeps projected file paths usable without showing zero changes or an empty Diff", () => {
  const changes = [
    {
      path: "/owner/projected.ts",
      kind: { type: "update" as const, move_path: null },
      diff: "",
      transcriptMetadataOnly: true,
    },
  ];
  render(
    <CodexContentOwner.Provider value="owner">
      <IndividualFileChanges
        changes={changes}
        fileChangeMap={{ add: "创建", update: "编辑", delete: "删除" }}
        getChangeCounts={getChangeCounts}
        getDiffViewerProps={getDiffViewerProps}
      />
    </CodexContentOwner.Provider>,
  );
  expect(screen.getByText("详情未加载")).toBeTruthy();
  expect(screen.queryByText("+0")).toBeNull();
  expect(screen.queryByText("-0")).toBeNull();
  const disclosure = screen.getByRole("button", {
    name: /projected.ts Diff/,
  }) as HTMLButtonElement;
  expect(disclosure.disabled).toBe(true);
  fireEvent.click(disclosure);
  expect(document.querySelector(".codex-diff-viewer")).toBeNull();
});

it.each(["item/started", "item/completed"] as const)(
  "%s shows the retained patch and keeps a cropped file unloaded in the same item",
  (method) => {
    const kind = { type: "update", move_path: null };
    const event = projectCodexChatValue({
      method,
      params: {
        threadId: "owner",
        turnId: "turn",
        item: {
          id: "patch",
          type: "fileChange",
          status: method === "item/started" ? "inProgress" : "completed",
          changes: [
            {
              kind,
              path: "/owner/retained.ts",
              unified_diff: "@@ -115 +115 @@\n-old_line\n+retained_line\n",
            },
            {
              kind,
              path: "/owner/cropped.ts",
              diff: `@@ -1 +1 @@\n-old\n+${"x".repeat(30_000)}\n`,
            },
          ],
        },
      },
    }) as ServerNotification;
    render(<EventItem event={event} />);

    const retained = screen.getByRole("button", { name: /retained.ts Diff/ });
    const cropped = screen.getByRole("button", { name: /cropped.ts Diff/ });
    expect(retained.hasAttribute("disabled")).toBe(false);
    expect(cropped.hasAttribute("disabled")).toBe(false);
    expect(cropped.getAttribute("aria-expanded")).toBe("false");
    expect(screen.getAllByText("详情未加载")).toHaveLength(1);
    fireEvent.click(retained);
    const card = document.querySelector(".codex-chat-file-diff");
    expect(card?.textContent).toContain("retained_line");
    expect(screen.getAllByText("115").length).toBeGreaterThan(0);
    fireEvent.click(retained);
    expect(document.querySelector(".codex-chat-file-diff")).toBeNull();
  },
);
