import { classifySubagentThread } from "@agent-orchestrator/shared/session-subagents";
import { useSubagentStore } from "@session/features/subagents/store";
import { SessionRowMenu } from "../../common/SessionRowMenu";
import { SessionRowTitle } from "../../common/SessionRowTitle";
import { SessionLoadMore } from "../../common/SessionLoadMore";
import {
  DropdownMenuItem,
  DropdownMenuSeparator,
} from "../../ui/dropdown-menu";
import { SessionAgentBadge } from "../../common/SessionAgentBadge";
import { SessionStatus } from "../../common/SessionStatus";
import { useSessionNameStore } from "../../../stores/useSessionNameStore";
import { renameSession } from "../../../services/sessionNames";
import { useShallow } from "zustand/react/shallow";
import { listen } from "@tauri-apps/api/event";
import type { LucideIcon } from "lucide-react";
import { Archive, FolderX, GitFork, Loader2, Pin, PinOff } from "lucide-react";
import type { PointerEvent as ReactPointerEvent, ReactNode } from "react";
import {
  Fragment,
  memo,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import type { ServerNotification } from "@session/bindings/ServerNotification";
import type {
  Thread,
  ThreadListParams,
  ThreadListResponse,
  ThreadNameUpdatedNotification,
  ThreadStatus,
} from "@session/bindings/v2";
import {
  useCodexStore,
  useThreadListStore,
} from "@session/components/codex/stores";
import { RenameThreadDialog } from "@session/components/codex/thread/RenameThreadDialog";
import { Button } from "@session/components/ui/button";
import { useCloseMobileSidebar } from "@session/components/ui/sidebar";
import {
  ContextMenu,
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuSeparator,
  ContextMenuTrigger,
} from "@session/components/ui/context-menu";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@session/components/ui/alert-dialog";
import { toast } from "@session/components/ui/use-toast";
import { isDesktopTauri } from "@session/hooks/runtime";
import {
  archiveThread,
  deleteThread,
  listThreads,
} from "@session/services/apiAdapt";
import { SessionApiError } from "@session/services/apiAdapt/shared";
import { gitRemoveWorktree } from "@session/services/apiAdapt/git";
import { codexService } from "@session/services/codexService";
import { useAgentCenterStore, useLayoutStore } from "@session/stores";
import { usePinStore } from "@session/stores/usePinStore";
import { setSharedSessionPin } from "@session/services/sessionManagementClient";
import {
  captureCodexOperationScope,
  isCodexOperationScopeCurrent,
} from "@session/services/codexOperationScope";
import { recordAppAction } from "../composer/appActionHistory";
import { useWorkspaceStore } from "@session/stores/useWorkspaceStore";
import { formatThreadAge } from "@session/utils/formatThreadAge";
import {
  archiveUndoNotice,
  captureArchivedThread,
} from "../composer/archiveThreadUndo";
import { writeNativeMarkdownClipboard } from "../presentation/nativeMarkdownClipboard";
import type { SidebarCodexThread } from "@session/services/sidebarCodexActivity";
import { readWithDeadline } from "@session/services/sessionReadQueue";
import {
  syncRetryDelay,
  useSessionConnectionDiagnostics,
} from "@session/services/sessionConnectionDiagnostics";
import {
  captureNativeExecutionScope,
  isNativeExecutionScopeCurrent,
} from "@session/services/nativeTurnExecutionProof";

type ThreadCopyScope = { current: object | null };
function observeThreadIdCopy(
  write: Promise<void>,
  scope: ThreadCopyScope,
  owner: object,
) {
  const failure = () => {
    if (scope.current === owner)
      toast({
        description: "Failed to copy thread ID",
        variant: "destructive",
      });
  };
  void write.then(undefined, failure);
}
function copyThreadId(id: string, scope: ThreadCopyScope) {
  if (scope.current)
    observeThreadIdCopy(writeNativeMarkdownClipboard(id), scope, scope.current);
}

interface ThreadListProps {
  cwd: string;
  loadedThreads?: readonly SidebarCodexThread[];
  loadedIds?: ReadonlySet<string>;
  projectPageDepths?: Map<string, number>;
  visible?: boolean;
}

interface ThreadAction {
  label: string;
  icon?: LucideIcon;
  destructive?: boolean;
  separatorBefore?: boolean;
  disabled?: boolean;
  onSelect: () => void;
}

const EMPTY_LIST: ThreadListResponse = {
  data: [],
  nextCursor: null,
  backwardsCursor: null,
};

const PAGE_SIZE = 5;
const LIST_TIMEOUT_MS = 15_000;
const NO_LOADED_THREADS: readonly SidebarCodexThread[] = [];
const NOT_LOADED: ThreadStatus = { type: "notLoaded" };

function listTimedOut(error: unknown) {
  return error instanceof DOMException && error.name === "TimeoutError";
}

function transientListFailure(error: unknown) {
  return (
    listTimedOut(error) ||
    error instanceof TypeError ||
    (error instanceof SessionApiError &&
      (error.status === 408 || error.status === 429 || error.status >= 500))
  );
}

function listErrorText(error: unknown) {
  if (listTimedOut(error)) return "读取项目会话超时";
  if (error instanceof TypeError) return "暂时无法连接会话服务";
  return error instanceof Error ? error.message : String(error);
}

function ThreadSelection({
  threadId,
  children,
}: {
  threadId: string;
  children: (selected: boolean) => ReactNode;
}) {
  const selected = useCodexStore((state) => state.currentThreadId === threadId);
  return children(selected);
}

export const ThreadList = memo(function ThreadList({
  cwd,
  loadedThreads = NO_LOADED_THREADS,
  loadedIds,
  projectPageDepths,
  visible = true,
}: ThreadListProps) {
  const closeMobileSidebar = useCloseMobileSidebar();
  const copyScope = useRef<object | null>(null);
  useLayoutEffect(() => {
    copyScope.current = {};
    return () => {
      copyScope.current = null;
    };
  }, [cwd]);
  const childNodes = useSubagentStore((s) => s.nodes);
  const names = useSessionNameStore((s) => s.names);
  const nameSources = useSessionNameStore((s) => s.sources);
  const nameOf = useCallback((thread: SidebarCodexThread) => {
    const key = `codex:${thread.id}`;
    if (nameSources[key] === "manual" && names[key]) return names[key];
    return thread.name?.trim() || names[key] || thread.preview || "New chat";
  }, [names, nameSources]);
  const { cwd: workspaceCwd, setCwd } = useWorkspaceStore(
    useShallow((state) => ({ cwd: state.cwd, setCwd: state.setCwd })),
  );
  const setView = useLayoutStore((state) => state.setView);
  const { addAgentCard, setCurrentAgentCardId } = useAgentCenterStore(
    useShallow((state) => ({
      addAgentCard: state.addAgentCard,
      setCurrentAgentCardId: state.setCurrentAgentCardId,
    })),
  );
  const storeThreads = useCodexStore((state) => state.threads);
  const { sortKey } = useThreadListStore();
  const pinnedIds = usePinStore((s) => s.pinned);
  const pinWrites = useRef(new Set<string>());
  const [pinRevision, setPinRevision] = useState(0);
  const [response, setResponse] = useState<ThreadListResponse>(EMPTY_LIST);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [pageError, setPageError] = useState<string | null>(null);
  const [isLoadingMore, setIsLoadingMore] = useState(false);
  const [renameThreadId, setRenameThreadId] = useState<string | null>(null);
  const [renameValue, setRenameValue] = useState("");
  const [renameSaving, setRenameSaving] = useState(false);
  const [renameError, setRenameError] = useState<string>();
  const renamePendingRef = useRef(false);
  const [refreshCounter, setRefreshCounter] = useState(0);
  const [pendingDelete, setPendingDelete] = useState<SidebarCodexThread | null>(null);
  const pendingDeleteIsCurrent = useCodexStore(
    (state) =>
      pendingDelete !== null && state.currentThreadId === pendingDelete.id,
  );
  const [deleting, setDeleting] = useState(false);
  const [deleteError, setDeleteError] = useState<string | null>(null);
  const deletingRef = useRef(false);
  const [pressedThreadId, setPressedThreadId] = useState<string | null>(null);

  const nextCursor = response.nextCursor;
  const requestRef = useRef(0);
  const listLifetime = useRef<AbortController | null>(null);
  const moreInFlight = useRef(false);
  const pageCursors = useRef(new Set<string>());

  useEffect(() => {
    setResponse(EMPTY_LIST);
    setLoadError(null);
  }, [cwd]);

  const loadedById = useMemo(
    () => new Map(loadedThreads.map((thread) => [thread.id, thread])),
    [loadedThreads],
  );
  // The history cursor and the current native activity are independent.
  // Overlay available metadata and surface running threads beyond that cursor.
  const threads = useMemo(() => {
    const rows = new Map<string, SidebarCodexThread>();
    for (const thread of [...response.data, ...storeThreads]) {
      if (thread.cwd !== cwd || childNodes[thread.id] ||
          classifySubagentThread(thread) === "child" || rows.has(thread.id))
        continue;
      const loaded = loadedById.get(thread.id);
      const unloaded = thread.status?.type === "active" && loadedIds && !loadedIds.has(thread.id);
      rows.set(thread.id, loaded ?? (unloaded ? { ...thread, status: NOT_LOADED } : thread));
    }
    for (const thread of loadedThreads) {
      if (thread.cwd === cwd && thread.status.type === "active" && !childNodes[thread.id])
        rows.set(thread.id, thread);
    }
    const key = sortKey === "created_at" ? "createdAt" : "updatedAt";
    return [...rows.values()].sort((a, b) =>
      Number(b.status?.type === "active") - Number(a.status?.type === "active") ||
      b[key] - a[key],
    );
  }, [response.data, storeThreads, loadedThreads, loadedById, loadedIds, cwd, sortKey, childNodes]);

  // --- Thread loading (search + sort delegated to backend) ---

  // Keep however many threads are already visible when the list reloads
  // (select / delete / archive / fork) instead of collapsing back to one page.
  const loadedRef = useRef({ cwd, count: 0 });
  if (loadedRef.current.cwd !== cwd) loadedRef.current = { cwd, count: 0 };

  // biome-ignore lint/correctness/useExhaustiveDependencies: refreshCounter is the manual reload trigger
  useEffect(() => {
    ++requestRef.current;
    moreInFlight.current = false;
    pageCursors.current.clear();
    setIsLoadingMore(false);
    setPageError(null);
    if (!visible) return;
    const controller = new AbortController();
    listLifetime.current = controller;
    let scope: ReturnType<typeof captureNativeExecutionScope> | undefined;
    let reading = false;
    let retryable = false;
    let failures = 0;
    let retryTimer: ReturnType<typeof setTimeout> | undefined;
    const current = () =>
      !controller.signal.aborted && (!scope || isNativeExecutionScopeCurrent(scope));
    const retryFailedRead = () => {
      if (
        !retryable || !current() ||
        document.visibilityState === "hidden" || navigator.onLine === false
      )
        return;
      // Let a user-requested page commit with its existing cursor first.
      if (moreInFlight.current) {
        clearTimeout(retryTimer);
        retryTimer = setTimeout(retryFailedRead, 500);
      } else void load();
    };
    async function load() {
      if (reading || !current()) return;
      scope ??= captureNativeExecutionScope();
      clearTimeout(retryTimer);
      reading = true;
      setLoading(true);
      try {
        const params: ThreadListParams = {
          limit: Math.max(PAGE_SIZE, loadedRef.current.count, projectPageDepths?.get(cwd) ?? 0),
          sortKey,
          modelProviders: [], // An explicit empty filter includes every provider.
          cwd,
          useStateDbOnly: true,
        };
        const res = await readWithDeadline(
          (signal) => listThreads(params, { signal, suppressToast: true }),
          LIST_TIMEOUT_MS,
          controller.signal,
        );
        if (!current()) return;
        for (const thread of res.data)
          if (thread.name?.trim())
            useSessionNameStore
              .getState()
              .initializeName("codex", thread.id, thread.name, "native");
        loadedRef.current = { cwd, count: res.data.length };
        if (projectPageDepths?.has(cwd)) projectPageDepths.set(cwd, res.data.length);
        pageCursors.current.clear();
        setResponse(res);
        setPageError(null);
        setLoadError(null);
        retryable = false;
        failures = 0;
      } catch (error) {
        if (!current()) return;
        setLoadError(listErrorText(error));
        retryable = transientListFailure(error);
        if (retryable && ++failures <= 3)
          retryTimer = setTimeout(retryFailedRead, syncRetryDelay(failures));
      } finally {
        reading = false;
        if (!controller.signal.aborted) setLoading(false);
      }
    }
    const stopDiagnostics = useSessionConnectionDiagnostics.subscribe(
      (next, previous) => {
        if ((previous.health.failure && !next.health.failure) ||
            (previous.events.failure && !next.events.failure)) retryFailedRead();
      },
    );
    window.addEventListener("session-connection-retry", retryFailedRead);
    // StrictMode disposes the initial effect before it can own a network read.
    queueMicrotask(() => void load());
    return () => {
      ++requestRef.current;
      clearTimeout(retryTimer);
      stopDiagnostics();
      window.removeEventListener("session-connection-retry", retryFailedRead);
      controller.abort();
      listLifetime.current = null;
    };
  }, [cwd, sortKey, refreshCounter, projectPageDepths, visible]);

  const refresh = useCallback(() => setRefreshCounter((n) => n + 1), []);

  const previousActivity = useRef({ cwd, threads: loadedThreads });
  const completedSinceRead = useRef(new Set<string>());
  useEffect(() => {
    const previous = previousActivity.current;
    previousActivity.current = { cwd, threads: loadedThreads };
    const completed = completedSinceRead.current;
    if (!visible || !loadedIds || previous.cwd !== cwd) {
      completed.clear();
      return;
    }
    // An external turn can enter the recent history after its activity row
    // goes away. Let a page the user already requested finish first.
    for (const thread of previous.threads) {
      if (thread.status.type !== "active") continue;
      const current = loadedById.get(thread.id);
      if (current ? current.status.type !== "active" : !loadedIds.has(thread.id))
        completed.add(thread.id);
    }
    if (!completed.size || loading || isLoadingMore) return;
    if (loadedRef.current.count > PAGE_SIZE) {
      const shown = new Set(response.data.map((thread) => thread.id));
      // Leave room for newly completed rows without displacing older pages.
      for (const id of completed) if (!shown.has(id)) loadedRef.current.count++;
    }
    completed.clear();
    refresh();
  }, [cwd, visible, loadedIds, loadedThreads, loadedById, loading, isLoadingMore, response.data, refresh]);

  // The selected project's separate live list is replaced on navigation. Reload
  // its sidebar once on departure so threads saved since the last read remain.
  const previousWorkspace = useRef(workspaceCwd);
  useEffect(() => {
    const previous = previousWorkspace.current;
    previousWorkspace.current = workspaceCwd;
    if (previous === cwd && workspaceCwd !== cwd) refresh();
  }, [cwd, workspaceCwd, refresh]);

  // A thread added after mounting may be newer than the current native page.
  // Rows already in the store are covered by the initial sidebar read.
  const previousStore = useRef({ cwd, threads: storeThreads });
  useEffect(() => {
    const previous = previousStore.current;
    previousStore.current = { cwd, threads: storeThreads };
    if (!visible || previous.cwd !== cwd || previous.threads === storeThreads) return;
    const knownIds = new Set([...previous.threads, ...response.data].map((t) => t.id));
    if (storeThreads.some((thread) =>
      thread.cwd === cwd && !knownIds.has(thread.id) &&
      !childNodes[thread.id] && classifySubagentThread(thread) !== "child",
    )) refresh();
  }, [storeThreads, response.data, cwd, refresh, childNodes, visible]);

  useEffect(() => {
    if (!isDesktopTauri()) return;

    const unlisten = listen<ServerNotification>(
      "codex:notification",
      (event) => {
        const { method, params } = event.payload;
        if (method !== "thread/name/updated") return;
        const { threadId, threadName } =
          params as ThreadNameUpdatedNotification;
        setResponse((prev) => ({
          ...prev,
          data: prev.data.map((t) =>
            t.id === threadId ? { ...t, name: threadName ?? null } : t,
          ),
        }));
      },
    );
    return () => {
      void unlisten.then((fn) => fn());
    };
  }, []);

  // Remove successful archive/delete operations from navigation only. Transcript,
  // live execution and connection state remain owned by their existing stores.
  const removeFromNavigation = useCallback((threadId: string) => {
    useCodexStore.setState((state) => ({
      threads: state.threads.filter((thread) => thread.id !== threadId),
    }));
    setResponse((previous) => ({
      ...previous,
      data: previous.data.filter((thread) => thread.id !== threadId),
    }));
  }, []);

  // --- Thread actions ---

  const handleSelectThread = useCallback(
    async (threadId: string) => {
      if (threadId === useCodexStore.getState().currentThreadId) return;
      if (cwd !== workspaceCwd) setCwd(cwd);
      await codexService.setCurrentThread(threadId);
    },
    [cwd, workspaceCwd, setCwd],
  );

  const handleOpenThread = useCallback(
    async (threadId: string, preview?: string) => {
      addAgentCard({ kind: "codex", id: threadId, preview, cwd });
      setCurrentAgentCardId(threadId, "codex");
      setView("agent");
      closeMobileSidebar();
      await handleSelectThread(threadId);
    },
    [
      addAgentCard,
      closeMobileSidebar,
      cwd,
      handleSelectThread,
      setCurrentAgentCardId,
      setView,
    ],
  );

  const handleArchive = useCallback(
    async (threadId: string) => {
      // Snapshot before removal so the undo restores this row in place, matching
      // the composer archive sheet rather than re-adding it at the end.
      const snapshot = captureArchivedThread(threadId);
      try {
        await archiveThread(threadId);
        removeFromNavigation(threadId);
      } catch (err) {
        // Official `threadActions.archiveThread.archiveThreadError` zh copy.
        toast.error("聊天归档未成功", { description: String(err) });
        return;
      }
      // Same notice and undo entry the composer archive sheet emits, so both
      // entry points confirm the write and stay undoable for the same window.
      toast.message("已归档聊天", archiveUndoNotice(threadId, snapshot));
      refresh();
    },
    [refresh, removeFromNavigation],
  );

  const handleFork = useCallback(
    async (threadId: string) => {
      let forked: Thread;
      try {
        forked = await codexService.threadFork(threadId);
      } catch (err) {
        toast.error("创建分支会话失败", { description: String(err) });
        return;
      }
      addAgentCard({
        kind: "codex",
        id: forked.id,
        preview: forked.name ?? forked.preview,
        cwd: forked.cwd || cwd,
      });
      setCurrentAgentCardId(forked.id, "codex");
      setView("agent");
      refresh();
    },
    [cwd, addAgentCard, setCurrentAgentCardId, setView, refresh],
  );

  const handleDeleteWorktree = useCallback(async (thread: SidebarCodexThread) => {
    const { cwd: mainCwd } = useWorkspaceStore.getState();
    if (!mainCwd || !thread.cwd.includes("/.codexia/worktrees/")) return;
    const key = thread.cwd.split("/").pop() ?? "";
    try {
      await gitRemoveWorktree(mainCwd, key);
      toast.success("Worktree deleted");
    } catch (err) {
      toast.error("Failed to delete worktree", { description: String(err) });
    }
  }, []);

  const handleDelete = useCallback(
    async (threadId: string) => {
      try {
        await deleteThread(threadId);
        removeFromNavigation(threadId);
      } catch (err) {
        setDeleteError(err instanceof Error ? err.message : String(err));
        throw err;
      }
      if (useCodexStore.getState().currentThreadId === threadId) {
        await codexService.setCurrentThread(null);
      }
      refresh();
    },
    [refresh, removeFromNavigation],
  );

  const handleLoadMore = useCallback(async () => {
    const owner = listLifetime.current;
    if (!owner || !nextCursor || moreInFlight.current || isLoadingMore || loading) return;
    const request = requestRef.current;
    const scope = captureNativeExecutionScope();
    moreInFlight.current = true;
    setIsLoadingMore(true);
    setPageError(null);
    try {
      const params: ThreadListParams = {
        cursor: nextCursor,
        limit: 20,
        modelProviders: [],
        useStateDbOnly: true,
        sortKey,
        cwd,
      };
      const res = await readWithDeadline(
        (signal) => listThreads(params, { signal, suppressToast: true }),
        LIST_TIMEOUT_MS,
        owner.signal,
      );
      if (request !== requestRef.current || !isNativeExecutionScopeCurrent(scope)) return;
      if (res.nextCursor &&
          (res.nextCursor === nextCursor || pageCursors.current.has(res.nextCursor)))
        throw new Error("会话列表返回了重复分页游标，请重试");
      pageCursors.current.add(nextCursor);
      for (const thread of res.data)
        if (thread.name?.trim())
          useSessionNameStore
            .getState()
            .initializeName("codex", thread.id, thread.name, "native");
      setResponse((prev) => {
        const seen = new Set(prev.data.map((t) => t.id));
        const appended = res.data.filter((thread) => {
          if (seen.has(thread.id)) return false;
          seen.add(thread.id);
          return true;
        });
        const data = [...prev.data, ...appended];
        loadedRef.current = { cwd, count: data.length };
        projectPageDepths?.set(cwd, data.length);
        return { ...res, data };
      });
    } catch (error) {
      if (request === requestRef.current && isNativeExecutionScopeCurrent(scope))
        setPageError(listErrorText(error));
    } finally {
      if (request === requestRef.current) {
        moreInFlight.current = false;
        setIsLoadingMore(false);
      }
    }
  }, [cwd, isLoadingMore, loading, nextCursor, projectPageDepths, sortKey]);

  const openRenameDialog = useCallback(
    (thread: SidebarCodexThread) => {
      // Prefer explicit name, fall back to preview (first message).
      setRenameThreadId(thread.id);
      setRenameValue(
        nameOf(thread),
      );
      setRenameError(undefined);
    },
    [nameOf],
  );

  const handleRenameSubmit = useCallback(async () => {
    if (!renameThreadId || !renameValue.trim() || renamePendingRef.current)
      return;
    renamePendingRef.current = true;
    setRenameSaving(true);
    setRenameError(undefined);
    try {
      await renameSession("codex", renameThreadId, renameValue.trim());
      setRenameThreadId(null);
    } catch (error) {
      setRenameError(error instanceof Error ? error.message : String(error));
    } finally {
      renamePendingRef.current = false;
      setRenameSaving(false);
    }
  }, [renameThreadId, renameValue]);

  // --- Touch long press opens the context menu (touch devices get no
  // native contextmenu event, so synthesize one at the touch point) ---

  const longPressTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const longPressFiredRef = useRef(false);

  const cancelLongPress = useCallback(() => {
    if (longPressTimerRef.current) {
      clearTimeout(longPressTimerRef.current);
      longPressTimerRef.current = null;
    }
    setPressedThreadId(null);
  }, []);

  const startLongPress = useCallback(
    (e: ReactPointerEvent, threadId: string) => {
      if (e.pointerType === "mouse") return;
      const target = e.currentTarget;
      const { clientX, clientY } = e;
      cancelLongPress();
      longPressFiredRef.current = false;
      setPressedThreadId(threadId);
      longPressTimerRef.current = setTimeout(() => {
        longPressFiredRef.current = true;
        setPressedThreadId(null);
        // The press may have started a native text selection that runs past
        // the row; drop it before opening the menu.
        window.getSelection()?.removeAllRanges();
        target.dispatchEvent(
          new MouseEvent("contextmenu", {
            bubbles: true,
            cancelable: true,
            clientX,
            clientY,
          }),
        );
      }, 450);
    },
    [cancelLongPress],
  );

  useEffect(() => cancelLongPress, [cancelLongPress]);

  // Shared action list for the context menu.
  const threadActions = useCallback(
    (thread: SidebarCodexThread): ThreadAction[] => {
      const isPinned = pinnedIds.some(
        (p) => p.kind === "codex" && p.id === thread.id,
      );
      return [
        { label: "重命名", onSelect: () => openRenameDialog(thread) },
        {
          label: isPinned ? "取消置顶" : "置顶",
          icon: isPinned ? PinOff : Pin,
          disabled: pinWrites.current.has(thread.id),
          onSelect: () => {
            if (pinWrites.current.has(thread.id)) return;
            const item = {
              kind: "codex",
              id: thread.id,
              title: nameOf(thread).slice(0, 512),
              cwd: thread.cwd || cwd,
            } as const;
            const scope = captureCodexOperationScope();
            pinWrites.current.add(thread.id);
            setPinRevision((value) => value + 1);
            void setSharedSessionPin(item, !isPinned)
              .then((initial) => {
                if (!isCodexOperationScopeCurrent(scope)) return;
                let proof = initial;
                recordAppAction({
                  label: isPinned ? "取消置顶聊天" : "置顶聊天",
                  current: () => isCodexOperationScopeCurrent(scope),
                  undo: async () => {
                    proof = await setSharedSessionPin(item, isPinned, proof);
                  },
                  redo: async () => {
                    proof = await setSharedSessionPin(item, !isPinned, proof);
                  },
                });
                toast({
                  description: isPinned ? "已取消置顶聊天" : "已置顶聊天",
                });
              })
              .catch((error) =>
                toast({
                  description:
                    error instanceof Error ? error.message : String(error),
                  variant: "destructive",
                }),
              )
              .finally(() => {
                pinWrites.current.delete(thread.id);
                setPinRevision((value) => value + 1);
              });
          },
        },
        {
          label: "分叉聊天",
          icon: GitFork,
          onSelect: () => void handleFork(thread.id),
        },
        {
          label: "归档",
          icon: Archive,
          onSelect: () => void handleArchive(thread.id),
        },
        ...(thread.cwd.includes("/.codexia/worktrees/")
          ? [
              {
                label: "删除工作树",
                icon: FolderX,
                onSelect: () => void handleDeleteWorktree(thread),
              },
            ]
          : []),
        {
          label: "删除",
          destructive: true,
          onSelect: () => {
            setPendingDelete(thread);
            setDeleteError(null);
          },
        },
        {
          label: "复制会话 ID",
          separatorBefore: true,
          onSelect: () => copyThreadId(thread.id, copyScope),
        },
      ];
    },
    [
      cwd,
      nameOf,
      pinnedIds,
      pinRevision,
      openRenameDialog,
      handleFork,
      handleArchive,
      handleDeleteWorktree,
      handleDelete,
    ],
  );

  return (
    <div className="flex min-h-0 flex-1 flex-col select-none [-webkit-user-select:none] [-webkit-touch-callout:none]">
      <div className="min-h-0 flex-1" aria-busy={loading || undefined}>
        {loading && !loadError && threads.length === 0 && (
          <div
            role="status"
            className="flex items-center gap-2 p-2 text-xs text-muted-foreground"
          >
            <Loader2 className="size-3.5 animate-spin" />
            正在加载会话…
          </div>
        )}
        {loadError && (
          <div role="alert" className="p-2 text-xs text-destructive">
            <p>会话加载失败：{loadError}</p>
            <Button variant="ghost" size="sm" onClick={refresh} disabled={loading}>
              重试
            </Button>
          </div>
        )}
        {threads.map((thread) => (
          <ThreadSelection key={thread.id} threadId={thread.id}>
            {(selected) => (
              <ContextMenu>
                <ContextMenuTrigger asChild>
                  <div
                    onClick={() => {
                      if (longPressFiredRef.current) {
                        longPressFiredRef.current = false;
                        return;
                      }
                      void handleOpenThread(thread.id, thread.preview);
                    }}
                    onPointerDown={(e) => startLongPress(e, thread.id)}
                    onPointerUp={cancelLongPress}
                    onPointerMove={cancelLongPress}
                    onPointerCancel={cancelLongPress}
                    role="button"
                    tabIndex={0}
                    aria-current={selected ? "true" : undefined}
                    onKeyDown={(event) => {
                      if (
                        event.target === event.currentTarget &&
                        (event.key === "Enter" || event.key === " ")
                      ) {
                        event.preventDefault();
                        void handleOpenThread(thread.id, thread.preview);
                      }
                    }}
                    className={`session-nav-row group/session-row grid grid-cols-[1fr_auto] items-center gap-2 w-full text-left p-2 rounded-lg transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring touch-pan-y select-none [-webkit-user-select:none] [-webkit-touch-callout:none] ${
                      selected ? "bg-accent" : "hover:bg-accent/50"
                    } ${
                      pressedThreadId === thread.id
                        ? "scale-[0.97] bg-accent/60 ring-1 ring-ring/60"
                        : "scale-100"
                    }`}
                  >
                    <div className="session-nav-title">
                      <SessionAgentBadge kind="codex" />
                      <SessionRowTitle
                        title={nameOf(thread)}
                        detail={`Codex · ${formatThreadAge(thread.createdAt)}`}
                      />
                      <SessionStatus kind="codex" id={thread.id} listedCodexStatus={thread.status} compact />
                      {pinnedIds.some((item) => item.kind === "codex" && item.id === thread.id) && (
                        <Pin size={12} className="shrink-0 text-muted-foreground" aria-label="已置顶" />
                      )}
                    </div>
                    <div className="session-nav-meta">
                      <span className="session-nav-age">
                        {formatThreadAge(thread.createdAt)}
                      </span>
                      <SessionRowMenu>
                        {threadActions(thread).map((action) => (
                          <Fragment key={action.label}>
                            {action.separatorBefore && (
                              <DropdownMenuSeparator />
                            )}
                            <DropdownMenuItem
                              variant={
                                action.destructive ? "destructive" : "default"
                              }
                              onSelect={action.onSelect}
                              disabled={action.disabled}
                            >
                              {action.icon && (
                                <action.icon className="size-3.5" />
                              )}
                              {action.label}
                            </DropdownMenuItem>
                          </Fragment>
                        ))}
                      </SessionRowMenu>
                    </div>
                  </div>
                </ContextMenuTrigger>
                <ContextMenuContent className="w-44">
                  {threadActions(thread).map((action) => (
                    <Fragment key={action.label}>
                      {action.separatorBefore && <ContextMenuSeparator />}
                      <ContextMenuItem
                        variant={action.destructive ? "destructive" : "default"}
                        onSelect={action.onSelect}
                        disabled={action.disabled}
                      >
                        {action.icon && (
                          <action.icon className="mr-2 h-4 w-4" />
                        )}
                        {action.label}
                      </ContextMenuItem>
                    </Fragment>
                  ))}
                </ContextMenuContent>
              </ContextMenu>
            )}
          </ThreadSelection>
        ))}
        {!loading && !loadError && threads.length === 0 && (
          <div className="text-xs p-2 text-sidebar-foreground/50">
            该项目还没有会话。
          </div>
        )}
      </div>
      {pageError && (
        <div role="alert" className="px-2 text-xs text-destructive">
          <p>更多会话加载失败：{pageError}</p>
          <Button variant="ghost" size="sm" onClick={handleLoadMore}>
            重试
          </Button>
        </div>
      )}
      {nextCursor && (
        <SessionLoadMore
          loading={isLoadingMore}
          error={Boolean(pageError)}
          showLabel
          onClick={handleLoadMore}
        />
      )}
      <AlertDialog
        open={!!pendingDelete}
        onOpenChange={(open) => {
          if (!open && !deletingRef.current) setPendingDelete(null);
        }}
      >
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>删除会话记录？</AlertDialogTitle>
            <AlertDialogDescription>
              将永久删除“
              {pendingDelete
                ? nameOf(pendingDelete)
                : ""}
              ”的历史记录，此操作无法撤销。
              {pendingDeleteIsCurrent ? "当前会话视图也会关闭。" : ""}
            </AlertDialogDescription>
          </AlertDialogHeader>
          {deleteError && (
            <p role="alert" className="text-sm text-destructive">
              删除失败：{deleteError}
            </p>
          )}
          <AlertDialogFooter>
            <AlertDialogCancel disabled={deleting}>取消</AlertDialogCancel>
            <AlertDialogAction
              className="bg-destructive text-destructive-foreground hover:bg-destructive/90"
              disabled={deleting}
              onClick={(event) => {
                event.preventDefault();
                if (!pendingDelete || deletingRef.current) return;
                deletingRef.current = true;
                setDeleting(true);
                setDeleteError(null);
                void handleDelete(pendingDelete.id)
                  .then(() => setPendingDelete(null))
                  .catch(() => {})
                  .finally(() => {
                    deletingRef.current = false;
                    setDeleting(false);
                  });
              }}
            >
              {deleting ? "正在删除…" : "删除记录"}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
      <RenameThreadDialog
        open={!!renameThreadId}
        onOpenChange={(open) => {
          if (!open && !renamePendingRef.current) setRenameThreadId(null);
        }}
        renameValue={renameValue}
        setRenameValue={setRenameValue}
        saving={renameSaving}
        error={renameError}
        handleRenameSubmit={handleRenameSubmit}
      />
    </div>
  );
});
