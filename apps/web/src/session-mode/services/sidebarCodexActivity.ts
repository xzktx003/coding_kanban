import type { Thread, ThreadStatus } from "../bindings/v2";
import type { ThreadLoadedListResponse } from "../bindings/v2/ThreadLoadedListResponse";
import { classifySubagentThread } from "@agent-orchestrator/shared/session-subagents";
import { sameJsonValue } from "../../lib/session-list-stability";
import { openEventStream } from "../lib/eventStream";
import { requestTimeout } from "../lib/requestTimeout";
import { usePairingStore } from "../stores/usePairingStore";
import { threadMetadata } from "./apiAdapt/codex";
import { postJsonWithOptions, SessionApiError } from "./apiAdapt/shared";
import { onCodexOperationScopeInvalidated } from "./codexOperationScope";
import { copyTranscriptText } from "./codexTranscriptMemoryBudget";
import {
  captureNativeExecutionScope,
  isNativeExecutionScopeCurrent,
} from "./nativeTurnExecutionProof";

export type SidebarCodexThread = Pick<
  Thread,
  "id" | "cwd" | "name" | "preview" | "createdAt" | "updatedAt" | "status"
>;

export interface SidebarCodexActivity {
  threads: readonly SidebarCodexThread[];
  loadedIds: readonly string[] | null;
  error: boolean;
}

export const EMPTY_SIDEBAR_CODEX_ACTIVITY: SidebarCodexActivity = {
  threads: [],
  loadedIds: null,
  error: false,
};

const CATALOG_NOTICES = new Set([
  "thread/started",
  "thread/status/changed",
  "thread/name/updated",
  "thread/archived",
  "thread/unarchived",
  "thread/closed",
  "thread/deleted",
]);

function nativeStatus(
  status: Awaited<ReturnType<typeof threadMetadata>>["thread"]["status"],
): ThreadStatus | undefined {
  if (status?.type === "active")
    return {
      type: "active",
      activeFlags: (Array.isArray(status.activeFlags) ? status.activeFlags : []).filter(
        (flag): flag is "waitingOnApproval" | "waitingOnUserInput" =>
          flag === "waitingOnApproval" || flag === "waitingOnUserInput",
      ),
    };
  if (status?.type === "idle" || status?.type === "notLoaded" || status?.type === "systemError")
    return { type: status.type };
}

async function readActivity(
  projects: ReadonlySet<string>,
  previous: readonly SidebarCodexThread[],
  signal: AbortSignal,
): Promise<SidebarCodexActivity> {
  const ids = new Set<string>();
  const seenCursors = new Set<string>();
  let cursor: string | null = null;
  do {
    const page: ThreadLoadedListResponse = await postJsonWithOptions(
      "/api/codex/thread/loaded/list",
      { cursor, limit: 100 },
      { signal, suppressToast: true },
    );
    if (signal.aborted) throw signal.reason;
    if (!Array.isArray(page.data) || (page.nextCursor != null && typeof page.nextCursor !== "string"))
      throw new Error("Invalid loaded thread page");
    for (const id of page.data)
      if (typeof id === "string" && id.length > 0 && id.length <= 512)
        ids.add(id);
    cursor = page.nextCursor ?? null;
    if (cursor && seenCursors.has(cursor))
      throw new Error("Repeated loaded thread cursor");
    if (cursor) seenCursors.add(cursor);
  } while (cursor);

  const threads: SidebarCodexThread[] = [];
  const previouslyLoaded = new Map(previous.map((thread) => [thread.id, thread]));
  let error = false;
  const targets = [...ids].sort();
  for (let i = 0; i < targets.length; i += 4) {
    const batch = targets.slice(i, i + 4);
    const group = await Promise.allSettled(batch.map(async (id) => {
      try {
        const { thread } = await threadMetadata(id, { signal });
        if (thread?.id !== id) throw new Error("Mismatched thread metadata");
        if (!thread.cwd || !projects.has(thread.cwd) || classifySubagentThread(thread) !== "main")
          return;
        const status = nativeStatus(thread.status);
        if (!status) throw new Error("Missing thread status");
        return {
          id,
          cwd: thread.cwd,
          status,
          name: typeof thread.name === "string" ? copyTranscriptText(thread.name.slice(0, 512)) : null,
          preview: typeof thread.preview === "string" ? copyTranscriptText(thread.preview.slice(0, 1024)) : "",
          createdAt: thread.createdAt ?? 0,
          updatedAt: thread.updatedAt ?? 0,
        } satisfies SidebarCodexThread;
      } catch (error) {
        // A thread can disappear between the loaded list and its metadata read.
        if (error instanceof SessionApiError && error.status === 404) return;
        throw error;
      }
    }));
    if (signal.aborted) throw signal.reason;
    group.forEach((result, index) => {
      if (result.status === "fulfilled") {
        if (result.value) threads.push(result.value);
      } else {
        error = true;
        const prior = previouslyLoaded.get(batch[index]);
        if (prior) threads.push(prior);
      }
    });
  }
  return { threads, loadedIds: targets, error };
}

/** Observe the existing daemon for the visible project sidebar. No transcript or writer is attached. */
export function startSidebarCodexActivity(
  projects: readonly string[],
  publish: (activity: SidebarCodexActivity) => void,
) {
  const projectPaths = new Set(projects);
  let scope = captureNativeExecutionScope();
  let activity = EMPTY_SIDEBAR_CODEX_ACTIVITY;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let controller: AbortController | undefined;
  let stopped = false;
  let queued = false;
  const visible = () => document.visibilityState !== "hidden" && navigator.onLine !== false;
  const update = (value: SidebarCodexActivity) => {
    if (sameJsonValue(activity, value)) return;
    activity = value;
    publish(value);
  };
  const schedule = (delay = 150) => {
    if (stopped || !visible()) return;
    if (controller) {
      queued = true;
      return;
    }
    clearTimeout(timer);
    timer = setTimeout(() => void refresh(), delay);
  };
  async function refresh() {
    if (stopped || !visible()) return;
    const readingScope = scope;
    const attempt = new AbortController();
    controller = attempt;
    queued = false;
    const deadline = requestTimeout(attempt.signal, 15_000);
    try {
      const snapshot = await readActivity(projectPaths, activity.threads, deadline.signal);
      if (deadline.signal.aborted || !isNativeExecutionScopeCurrent(readingScope)) return;
      if (!queued) update(snapshot);
    } catch {
      if (!attempt.signal.aborted && isNativeExecutionScopeCurrent(readingScope))
        update({ ...activity, error: true });
    } finally {
      deadline.dispose();
      controller = undefined;
      const active = activity.threads.some((thread) => thread.status.type === "active");
      schedule(queued ? 150 : (activity.error || active ? 5000 : 30000));
    }
  }
  const wake = () => {
    if (visible()) schedule();
    else {
      clearTimeout(timer);
      controller?.abort();
    }
  };
  const scopeChanged = () => {
    scope = captureNativeExecutionScope();
    controller?.abort();
    update(EMPTY_SIDEBAR_CODEX_ACTIVITY);
    schedule();
  };
  const unsubscribeScope = onCodexOperationScopeInvalidated(scopeChanged);
  const unsubscribePairing = usePairingStore.subscribe(() => {
    if (!isNativeExecutionScopeCurrent(scope)) scopeChanged();
  });
  const closeStream = openEventStream({
    agents: ["codex"],
    label: "sidebar-activity",
    onOpen: wake,
    onResync: wake,
    onEvent: ({ event, payload }) => {
      if (event === "codex:notification" &&
          CATALOG_NOTICES.has((payload as { method?: string } | null)?.method ?? ""))
        schedule();
    },
  });
  document.addEventListener("visibilitychange", wake);
  window.addEventListener("online", wake);
  schedule(0);
  return () => {
    stopped = true;
    clearTimeout(timer);
    controller?.abort();
    closeStream();
    unsubscribeScope();
    unsubscribePairing();
    document.removeEventListener("visibilitychange", wake);
    window.removeEventListener("online", wake);
  };
}
