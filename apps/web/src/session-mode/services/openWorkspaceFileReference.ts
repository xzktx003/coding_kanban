import { authHeaders, buildUrl } from "@session/hooks/runtime";
import {
  captureCodexOperationScope,
  isCodexOperationScopeCurrent,
} from "./codexOperationScope";
import { toast } from "sonner";
import { useEditorStore } from "@session/stores/useEditorStore";
import { useLayoutStore } from "@session/stores/useLayoutStore";
import { resolveWorkspaceFileReference } from "./workspaceFiles";

let navigationRevision = 0;

/** Resolve aliases before opening so reads, edits and line ranges use one real file. */
export async function openWorkspaceFileReference(
  reference: { path: string; line?: number; column?: number; endLine?: number },
  root?: string | null,
  onOpened?: (target: { root: string; path: string }) => void,
  isOriginCurrent?: () => boolean,
): Promise<boolean> {
  const own = ++navigationRevision;
  const scope = captureCodexOperationScope();
  const identity = JSON.stringify([
    buildUrl("/workspace-files/resolve"),
    authHeaders(),
  ]);
  const before = useEditorStore.getState();
  const stillCurrent = () => {
    const current = useEditorStore.getState();
    return (
      own === navigationRevision &&
      isCodexOperationScopeCurrent(scope) &&
      identity ===
        JSON.stringify([buildUrl("/workspace-files/resolve"), authHeaders()]) &&
      current.activeFile === before.activeFile &&
      current.revealLocation === before.revealLocation &&
      (isOriginCurrent?.() ?? true)
    );
  };
  try {
    const ownerRoot = root || (reference.path.startsWith("/") ? "/" : null);
    if (!ownerRoot) throw new Error("无法确定文件所属项目，请先选择项目");
    const target = await resolveWorkspaceFileReference(
      ownerRoot,
      reference.path,
    );
    if (!stillCurrent()) return false;
    if (
      !target ||
      typeof target.root !== "string" ||
      typeof target.path !== "string" ||
      !target.root.startsWith("/") ||
      /[\\\x00-\x1f]/.test(target.root + target.path) ||
      (target.root + "/" + target.path)
        .split("/")
        .some((part) => part === "." || part === "..") ||
      !(
        target.path === target.root ||
        target.path.startsWith(target.root.replace(/\/+$/, "") + "/")
      )
    )
      throw new Error("服务未返回有效的文件路径");
    useEditorStore
      .getState()
      .revealFile(
        target.path,
        target.root,
        reference.line,
        reference.column,
        reference.endLine,
      );
    const layout = useLayoutStore.getState();
    layout.setActiveRightPanelTab("files");
    layout.setRightPanelOpen(true);
    onOpened?.(target);
    return true;
  } catch (error) {
    if (stillCurrent())
      toast.error(
        `无法打开文件：${error instanceof Error ? error.message : String(error)}`,
      );
    return false;
  }
}
