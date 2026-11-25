import { requestTimeout } from "../lib/requestTimeout";
import type { ThreadStatus } from "../bindings/v2";
import type { TurnTiming } from "../components/codex/stores/types";
import { isCachedTurnExecutionUnverified } from "./cachedTurnExecutionView";
import {
  useCodexStore,
  useApprovalStore,
  useRequestUserInputStore,
  usePermissionsStore,
  useElicitationStore,
} from "../components/codex/stores";
import { authHeaders, buildUrl } from "../hooks/runtime";
import { openEventStream, reconcileEventStream } from "../lib/eventStream";
import { handleSessionManagementEvent, retrySessionManagementSync } from "./sessionManagementClient";
import { useAgentCenterStore } from "../stores/useAgentCenterStore";
import {
  beginSessionStatusCoverage,
  finishSessionStatusCoverage,
  markSessionStatusCoverage,
  sessionStatusMembershipKey,
} from "../stores/useSessionSyncStore";
import { openedCodexIds } from "./openedSessions";
import { acceptTurnStart } from "../utils/codexRuntimeState";
import {
  captureNativeExecutionScope as captureCodexOperationScope,
  isNativeExecutionScopeCurrent as isCodexOperationScopeCurrent,
  recordNativeExecutionTiming,
  currentNativeExecutionTiming,
  reconcileNativeExecutionEvents,
} from "./nativeTurnExecutionProof";

function followedIds() {
  return new Set(openedCodexIds());
}

function membershipKey() {
  return JSON.stringify([...followedIds()].sort());
}

function isThreadStatus(value: unknown): value is ThreadStatus {
  if (!value || typeof value !== "object" || !("type" in value)) return false;
  if (value.type === "active")
    return (
      "activeFlags" in value &&
      Array.isArray(value.activeFlags) &&
      value.activeFlags.every(
        (flag) => flag === "waitingOnApproval" || flag === "waitingOnUserInput",
      )
    );
  return ["idle", "notLoaded", "systemError"].includes(String(value.type));
}

/** Read a snapshot on reload/reconnect; never navigate, resume, or replace the sidebar list. */
export function startFollowedSessionStatusSync(fetcher: typeof fetch = fetch) {
  let stopped = false;
  let busy = false;
  let requested = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let controller: AbortController | undefined;
  let members = membershipKey();
  let checkedAt = -Infinity;
  let repairedAt = -Infinity;
  let requestRepairTimer: ReturnType<typeof setTimeout>;
  const threadUpdatedAt = new Map<string, number>();
  const completionRepairTurns = new Map<string, string>();
  const missingRequests = () =>
    [...followedIds()].some((id) => {
      const status = useCodexStore.getState().threadStatusMap[id];
      if (status?.type !== "active") return false;
      const waitingInput =
        status.activeFlags.includes("waitingOnUserInput") &&
        !useRequestUserInputStore
          .getState()
          .pendingRequests.some((r) => r.threadId === id);
      const approvals = [
        ...useApprovalStore.getState().pendingApprovals,
        ...usePermissionsStore.getState().pendingRequests,
        ...useElicitationStore.getState().pendingRequests,
      ];
      return (
        waitingInput ||
        (status.activeFlags.includes("waitingOnApproval") &&
          !approvals.some((r) => r.threadId === id))
      );
    });

  function schedule(delay = 0) {
    if (stopped) return;
    if (busy) {
      requested = true;
      return;
    }
    clearTimeout(timer);
    timer = setTimeout(() => void sync(), delay);
  }

  async function sync() {
    if (stopped || busy) return;
    const remaining = followedIds();
    if (!remaining.size) return;
    const coverageMembersKey = sessionStatusMembershipKey(remaining);
    const coverageGeneration = beginSessionStatusCoverage(coverageMembersKey);
    busy = true;
    requested = false;
    controller = new AbortController();
    const deadline = requestTimeout(controller.signal, 15_000);
    const signal = deadline.signal;
    const scope = captureCodexOperationScope();
    // Snapshot references let streamed status/turn changes win over a late response.
    const baseline = useCodexStore.getState();
    let failed = false;
    try {
      for (const archived of [false, true]) {
        let cursor: string | null = null;
        const cursors = new Set<string>();
        do {
          if (stopped || !remaining.size) break;
          const response = await fetcher(buildUrl("/api/codex/thread/list"), {
            method: "POST",
            cache: "no-store",
            headers: { "Content-Type": "application/json", ...authHeaders() },
            body: JSON.stringify({
              cursor,
              limit: 100,
              sortKey: "updated_at",
              // An explicit empty list includes every provider. `null` asks
              // the native runtime for its default provider only, which can
              // leave followed custom-provider sessions permanently unknown.
              modelProviders: [],
              cwd: null,
              archived,
              useStateDbOnly: true,
            }),
            signal,
          });
          if (!response.ok) throw new Error(`HTTP ${response.status}`);
          const page = (await response.json()) as {
            data: Array<{ id: string; status: unknown; updatedAt?: unknown }>;
            nextCursor?: string | null;
          };
          if (
            !Array.isArray(page.data) ||
            (page.nextCursor != null && typeof page.nextCursor !== "string")
          )
            throw new Error("Invalid thread list");
          if (stopped || signal.aborted || !isCodexOperationScopeCurrent(scope))
            return;
          const currentMembers = followedIds();
          for (const id of remaining)
            if (!currentMembers.has(id)) remaining.delete(id);
          const statuses: Record<string, ThreadStatus> = {};
          const updatedThreads = new Map<string, number>();
          for (const thread of page.data) {
            if (!remaining.has(thread.id) || !isThreadStatus(thread.status))
              continue;
            remaining.delete(thread.id);
            statuses[thread.id] = thread.status;
            if (
              typeof thread.updatedAt === "number" &&
              Number.isFinite(thread.updatedAt)
            )
              updatedThreads.set(thread.id, thread.updatedAt);
          }
          markSessionStatusCoverage(
            coverageGeneration,
            coverageMembersKey,
            Object.keys(statuses),
          );
          const reconcile = new Set<string>();
          const recoverActive = new Set<string>();
          useCodexStore.setState((state) => {
            const threadStatusMap = { ...state.threadStatusMap };
            let changed = false;
            for (const [id, status] of Object.entries(statuses)) {
              if (state.threadStatusMap[id] !== baseline.threadStatusMap[id])
                continue;
              if (state.turnTimingMap[id] !== baseline.turnTimingMap[id]) {
                // A turn event invalidates this snapshot but does not supply an
                // authoritative status. Recheck instead of leaving it unknown.
                requested = true;
                continue;
              }
              const timing = baseline.turnTimingMap[id];
              if (
                (status.type === "active" &&
                  (timing?.status !== "inProgress" ||
                    !currentNativeExecutionTiming(id, timing))) ||
                ((status.type === "idle" || status.type === "systemError") &&
                  state.events[id]?.some(isCachedTurnExecutionUnverified))
              )
                recoverActive.add(id);
              // A short turn can start and finish between metadata snapshots.
              // Recent history may observe it running while status stays idle.
              // Repair that authoritative completion boundary once per turn,
              // without publishing unchanged state or polling its full history.
              if (
                (status.type === "idle" || status.type === "systemError") &&
                timing?.status === "inProgress" &&
                completionRepairTurns.get(id) !== timing.turnId
              ) {
                completionRepairTurns.set(id, timing.turnId);
                reconcile.add(id);
              } else if (
                status.type === "active" ||
                timing?.status !== "inProgress"
              )
                completionRepairTurns.delete(id);

              const updatedAt = updatedThreads.get(id);
              if (updatedAt !== undefined) {
                const previous = threadUpdatedAt.get(id);
                threadUpdatedAt.set(id, updatedAt);
                if (
                  previous !== undefined &&
                  updatedAt > previous &&
                  status.type !== "active" &&
                  baseline.threadStatusMap[id]?.type !== "active" &&
                  timing?.status !== "inProgress"
                )
                  reconcile.add(id);
              }
              if (
                JSON.stringify(threadStatusMap[id]) === JSON.stringify(status)
              )
                continue;
              threadStatusMap[id] = status;
              changed = true;
            }
            return changed ? { threadStatusMap } : state;
          });
          for (const id of reconcile)
            window.dispatchEvent(
              new CustomEvent("session-history-reconcile", { detail: id }),
            );
          for (const id of recoverActive) {
            if (
              stopped ||
              signal.aborted ||
              !isCodexOperationScopeCurrent(scope)
            )
              return;
            const snapshot = useCodexStore.getState();
            const status = snapshot.threadStatusMap[id];
            const timing = snapshot.turnTimingMap[id];
            if (
              !followedIds().has(id) ||
              !status ||
              !["active", "idle", "systemError"].includes(status.type) ||
              timing !== baseline.turnTimingMap[id] ||
              (status.type === "active" &&
                timing?.status === "inProgress" &&
                !!currentNativeExecutionTiming(id, timing))
            )
              continue;
            try {
              // Ask the executing instance, not the independent history reader:
              // the latter may reconstruct a live turn as interrupted. An exact
              // live-owner proof can repair that interruption, never status alone.
              const response = await fetcher(buildUrl("/codex/activity"), {
                method: "POST",
                cache: "no-store",
                headers: {
                  "Content-Type": "application/json",
                  ...authHeaders(),
                },
                body: JSON.stringify({
                  threadId: id,
                }),
                signal,
              });
              if (!response.ok) continue;
              const page = await response.json();
              const turn = page?.turn;
              const live = status.type === "active";
              const pendingCached = (snapshot.events[id] ?? []).some(
                (event) =>
                  event.method === "turn/completed" &&
                  isCachedTurnExecutionUnverified(event) &&
                  event.params.turn.id === turn?.id,
              );
              if (
                !turn ||
                typeof turn.id !== "string" ||
                !turn.id.trim() ||
                (live
                  ? turn.status !== "inProgress"
                  : !["completed", "failed", "interrupted"].includes(
                      turn.status,
                    ) || !pendingCached) ||
                ((turn.startedAt !== null || live) &&
                  (typeof turn.startedAt !== "number" ||
                    !Number.isFinite(turn.startedAt) ||
                    turn.startedAt < 0 ||
                    !Number.isFinite(turn.startedAt * 1000))) ||
                page.threadId !== id ||
                page.status?.type !== status.type ||
                (turn.threadId !== undefined && turn.threadId !== id) ||
                (live &&
                  !acceptTurnStart(timing, turn) &&
                  !(
                    timing?.turnId === turn.id &&
                    timing.status === "interrupted"
                  ))
              )
                continue;
              useCodexStore.setState((state) => {
                if (
                  stopped ||
                  signal.aborted ||
                  !isCodexOperationScopeCurrent(scope) ||
                  !followedIds().has(id) ||
                  state.threadStatusMap[id] !== status ||
                  state.turnTimingMap[id] !== timing
                )
                  return state;
                const nativeTiming = {
                  turnId: turn.id,
                  startedAtMs:
                    turn.startedAt === null
                      ? timing?.turnId === turn.id
                        ? timing.startedAtMs
                        : 0
                      : turn.startedAt * 1000,
                  durationMs: live
                    ? null
                    : typeof turn.durationMs === "number" &&
                        Number.isFinite(turn.durationMs) &&
                        turn.durationMs >= 0
                      ? turn.durationMs
                      : null,
                  status: turn.status as TurnTiming["status"],
                };
                recordNativeExecutionTiming(id, nativeTiming, scope);
                const events = state.events[id];
                const projected = events
                  ? reconcileNativeExecutionEvents(
                      id,
                      events,
                      nativeTiming,
                      live,
                    )
                  : events;
                return {
                  ...(projected !== events
                    ? { events: { ...state.events, [id]: projected! } }
                    : {}),
                  turnTimingMap: {
                    ...state.turnTimingMap,
                    [id]: nativeTiming,
                  },
                  ...(state.currentThreadId === id
                    ? { currentTurnId: live ? turn.id : null }
                    : {}),
                };
              });
            } catch {
              // Unknown identity leaves steering disabled. The existing active
              // status watchdog can retry this bounded metadata read later.
            }
          }
          cursor = page.nextCursor ?? null;
          if (cursor && cursors.has(cursor))
            throw new Error("Repeated thread list cursor");
          if (cursor) cursors.add(cursor);
        } while (cursor && remaining.size);
        if (!remaining.size) break;
      }
      // A successful exhaustive pass can also prove that a followed card is
      // not present in either the active or archived list. Keep that row
      // explicitly unknown so controls remain guarded, but record the
      // coverage result. Without this marker a stale local card leaves the
      // aggregate banner in "状态待同步" forever even though every page was
      // read successfully.
      if (remaining.size && !stopped && !signal.aborted) {
        const currentMembers = followedIds();
        const missing = [...remaining].filter((id) => currentMembers.has(id));
        if (missing.length) {
          useCodexStore.setState((state) => {
            const threadStatusMap = { ...state.threadStatusMap };
            let changed = false;
            for (const id of missing) {
              if (
                state.threadStatusMap[id] !== baseline.threadStatusMap[id] ||
                state.turnTimingMap[id] !== baseline.turnTimingMap[id]
              )
                continue;
              const status = { type: "notLoaded" } as const;
              if (JSON.stringify(threadStatusMap[id]) === JSON.stringify(status))
                continue;
              // The exhaustive active+archived query is the authority for
              // membership. Replace a stale local idle/active value with an
              // explicit unknown result, but never overwrite a newer event.
              threadStatusMap[id] = status;
              changed = true;
            }
            return changed ? { threadStatusMap } : state;
          });
        }
      }
      const currentMembers = followedIds();
      if (
        !stopped &&
        !signal.aborted &&
        sessionStatusMembershipKey(currentMembers) === coverageMembersKey
      ) {
        // This proof is intentionally separate from threadStatusMap. A stale
        // map entry may come from an earlier page, an SSE event, or a previous
        // account; only this exhaustive active+archived pass can settle the
        // aggregate banner.
        finishSessionStatusCoverage(
          coverageGeneration,
          coverageMembersKey,
          currentMembers,
        );
      }
    } catch {
      // Keep existing state during outages; retry without repeated error toasts.
      failed = true;
    } finally {
      deadline.dispose();
      checkedAt = Date.now();
      if (
        !stopped &&
        !failed &&
        missingRequests() &&
        Date.now() - repairedAt >= 15000
      ) {
        clearTimeout(requestRepairTimer);
        requestRepairTimer = setTimeout(() => {
          if (!stopped && missingRequests()) {
            repairedAt = Date.now();
            reconcileEventStream();
          }
        }, 500);
      }
      busy = false;
      if (requested || failed) schedule(requested ? 0 : 5000);
    }
  }

  const unsubscribe = useAgentCenterStore.subscribe(() => {
    const next = membershipKey();
    if (next === members) return;
    members = next;
    const current = followedIds();
    for (const id of threadUpdatedAt.keys())
      if (!current.has(id)) threadUpdatedAt.delete(id);
    for (const id of completionRepairTurns.keys())
      if (!current.has(id)) completionRepairTurns.delete(id);
    schedule();
  });
  const recoverSharedStatus = () => {
    schedule();
    retrySessionManagementSync();
  };
  const closeStream = openEventStream({
    agents: ["codex"],
    onOpen: recoverSharedStatus,
    onResync: recoverSharedStatus,
    onEvent: handleSessionManagementEvent,
  });
  const wake = () => {
    if (document.visibilityState !== "hidden" && Date.now() - checkedAt >= 5000)
      schedule();
  };
  window.addEventListener("online", wake);
  const cachedExecutionPending = (event: Event) => {
    const id = (event as CustomEvent<unknown>).detail;
    if (typeof id === "string" && followedIds().has(id)) schedule();
  };
  window.addEventListener(
    "session-cached-execution-pending",
    cachedExecutionPending,
  );
  document.addEventListener("visibilitychange", wake);
  const watchdog = setInterval(() => {
    const state = useCodexStore.getState();
    const active = [...followedIds()].some(
      (id) =>
        state.threadStatusMap[id]?.type === "active" ||
        state.turnTimingMap[id]?.status === "inProgress",
    );
    if (
      document.visibilityState !== "hidden" &&
      Date.now() - checkedAt >= (active ? 5000 : 30000)
    )
      schedule();
  }, 1000);
  schedule();
  return () => {
    if (stopped) return;
    stopped = true;
    clearTimeout(timer);
    clearTimeout(requestRepairTimer);
    clearInterval(watchdog);
    controller?.abort();
    unsubscribe();
    closeStream();
    window.removeEventListener("online", wake);
    window.removeEventListener(
      "session-cached-execution-pending",
      cachedExecutionPending,
    );
    document.removeEventListener("visibilitychange", wake);
  };
}
