import { useCallback, useLayoutEffect, useRef, useState } from "react";
import type { FileUpdateChange } from "@session/bindings/v2";
import {
  openCommandDetail,
  openFileChangeDetail,
  openMcpDetail,
  selectSavedFileDiff,
  type CommandDetailItem,
  type CommandDetailTarget,
  type CommandDetailFailure,
  type FileChangeDetailItem,
  type FileChangeDetailTarget,
  type McpDetailItem,
  type McpDetailTarget,
} from "./commandDetail";
type State = {
  phase: "unloaded" | "loading" | "ready" | CommandDetailFailure;
};
const unloaded: State = { phase: "unloaded" };
/** Captured detail stays in the mounted row and is released with its scope. */
function useItemDetail<
  Target extends CommandDetailTarget | McpDetailTarget | FileChangeDetailTarget,
  Source,
  Item extends object,
>(
  target: Target | undefined,
  visible: boolean,
  open: (
    target: Target,
    callbacks: {
      success(item: Source): void;
      failure(phase: CommandDetailFailure): void;
      invalidate(): void;
    },
  ) => () => void,
  select: (source: Source) => Item | CommandDetailFailure,
) {
  const [state, setState] = useState<State>(unloaded);
  // React keeps an alternate render; a mutable ref lets close clear both copies.
  const itemRef = useRef<Item | null>(null);
  const generation = useRef(0),
    release = useRef<(() => void) | null>(null);
  const clear = useCallback(() => {
    generation.current++;
    itemRef.current = null;
    release.current?.();
    release.current = null;
    setState(unloaded);
  }, []);
  useLayoutEffect(() => {
    if (!visible) clear();
    return clear;
  }, [
    visible,
    target?.threadId,
    target?.turnId,
    target?.itemId,
    target?.expectedType,
    select,
    clear,
  ]);
  const load = useCallback(() => {
    clear();
    if (!visible || !target || document.visibilityState === "hidden") return;
    const captured = generation.current;
    setState({ phase: "loading" });
    release.current = open(target, {
      success: (source) => {
        if (generation.current !== captured) return;
        const item = select(source);
        if (typeof item === "string") {
          release.current?.();
          release.current = null;
          setState({ phase: item });
          return;
        }
        itemRef.current = item;
        setState({ phase: "ready" });
      },
      failure: (phase) => {
        if (generation.current === captured) setState({ phase });
      },
      invalidate: clear,
    });
  }, [
    clear,
    visible,
    open,
    target?.threadId,
    target?.turnId,
    target?.itemId,
    target?.expectedType,
    select,
  ]);
  return {
    state: visible ? state : unloaded,
    itemRef,
    load,
    clear,
  };
}

const selectCommand = (item: CommandDetailItem) => item;

export function useCommandDetail(
  target: CommandDetailTarget,
  visible: boolean,
) {
  return useItemDetail(target, visible, openCommandDetail, selectCommand);
}

export function useMcpDetail(
  target: McpDetailTarget,
  visible: boolean,
  server: string,
  tool: string,
) {
  const select = useCallback(
    (item: McpDetailItem) =>
      item.server === server && item.tool === tool ? item : "identity",
    [server, tool],
  );
  return useItemDetail(target, visible, openMcpDetail, select);
}

export function useFileChangeDetail(
  target: FileChangeDetailTarget | undefined,
  visible: boolean,
  { path, kind }: Pick<FileUpdateChange, "path" | "kind">,
) {
  const type = kind.type;
  const movePath = kind.type === "update" ? (kind.move_path ?? null) : null;
  const select = useCallback(
    (item: FileChangeDetailItem) =>
      selectSavedFileDiff(item, path, type, movePath),
    [path, type, movePath],
  );
  return useItemDetail(target, visible, openFileChangeDetail, select);
}
