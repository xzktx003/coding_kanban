import { lifecycleMutation } from "../lifecycleMutation";
import { estimateTranscriptBytes } from "../codexTranscriptMemoryBudget";
import type { SubagentThread } from "@agent-orchestrator/shared";
import {
  MEMORY_HISTORY_RESTART_CURSOR,
  MEMORY_ITEM_CURSOR,
  pinMemoryHistoryPage,
  captureMemoryHistoryIntent,
} from "../sessionMemoryHistory";
import type { RpcIdentity } from "@session/components/codex/stores/rpcLifecycle";
import { isDesktopTauri } from "@session/hooks/runtime";
import { preventBrowserSleep, allowBrowserSleep } from "@session/browser-sleep";
import type { RequestId, ThreadId } from "@session/bindings";
import type {
  CommandExecutionApprovalDecision,
  FileChangeApprovalDecision,
  GetAccountParams,
  GetAccountRateLimitsResponse,
  GetAccountResponse,
  GrantedPermissionProfile,
  LoginAccountParams,
  LoginAccountResponse,
  McpServerElicitationAction,
  ModelListParams,
  ModelListResponse,
  PermissionGrantScope,
  PluginInstalledParams,
  PluginInstalledResponse,
  PluginInstallParams,
  PluginInstallResponse,
  PluginListParams,
  PluginListResponse,
  PluginReadParams,
  PluginReadResponse,
  PluginUninstallParams,
  PluginUninstallResponse,
  ReviewStartParams,
  ReviewStartResponse,
  ThreadForkParams,
  ThreadForkResponse,
  ThreadGoalClearParams,
  ThreadGoalClearResponse,
  ThreadGoalGetParams,
  ThreadGoalGetResponse,
  ThreadGoalSetParams,
  ThreadGoalSetResponse,
  ThreadListParams,
  ThreadListResponse,
  ThreadReadResponse,
  ThreadResumeParams,
  ThreadResumeResponse,
  ThreadRollbackParams,
  ThreadRollbackResponse,
  ThreadStartParams,
  ThreadStartResponse,
  TurnInterruptParams,
  TurnStartParams,
  TurnStartResponse,
  TurnSteerParams,
  TurnSteerResponse,
} from "@session/bindings/v2";
import type {
  ConfigProvider,
  EnvStatusItem,
  FrontendProviderModels,
  ProviderPreset,
} from "@session/components/codex/types";
import {
  SessionApiError,
  getJson,
  getJsonWithOptions,
  postJson,
  postJsonWithOptions,
  postNoContent,
} from "./shared";

export * from "./mcp";
export * from "./skills";

export async function listModels(options?: { signal?: AbortSignal }) {
  const params: ModelListParams = {
    cursor: null,
    limit: 100,
  };
  return await postJsonWithOptions<ModelListResponse>(
    "/api/codex/model/list",
    params,
    options,
  );
}

export async function threadStart(
  params: ThreadStartParams,
  options?: { signal?: AbortSignal;expectedScope?:string },
) {
  return await postJsonWithOptions<ThreadStartResponse>(
    "/api/codex/thread/start",
    {...params,...(options?.expectedScope?{expectedScope:options.expectedScope}:{})},
    options,
  );
}

export async function threadResume(
  params: ThreadResumeParams,
  options?: { suppressToast?: boolean },
) {
  return await postJsonWithOptions<ThreadResumeResponse>(
    "/api/codex/thread/resume",
    params,
    options,
  );
}

/** Viewing history must never load a writer, including on older runtimes. */
export async function threadRead(
  params: {
    threadId: string;
    recent?: boolean;
    cursor?: string | null;
    afterTurnId?: string;
  },
  options?: {
    suppressToast?: boolean;
    signal?: AbortSignal;
    readPriority?: "interactive" | "background";
  },
): Promise<
  ThreadReadResponse &
    Partial<ThreadResumeResponse> & {
      historyPage?: {
        nextCursor: string | null;
        earlier: boolean;
        itemPage?: boolean;
        truncated?: boolean;
      };
    }
> {
  const readingIntent = params.recent && params.cursor
    ? captureMemoryHistoryIntent(params.threadId)
    : undefined;
  if (params.recent && params.cursor?.startsWith(MEMORY_ITEM_CURSOR)) {
    const recovery = JSON.parse(
      decodeURIComponent(params.cursor.slice(MEMORY_ITEM_CURSOR.length)),
    ) as { turnId: string; beforeItemId?: string; cursor?: string };
    let cursor = recovery.cursor ?? null;
    const seen = new Set<string>();
    for (let scan = 0; scan < 1000; scan++) {
      const page = await postJsonWithOptions<{
        data: Array<{
          turnId: string;
          item: import("../../bindings/v2").ThreadItem;
        }>;
        nextCursor: string | null;
      }>(
        "/api/codex/thread/items/list",
        {
          threadId: params.threadId,
          turnId: recovery.turnId,
          cursor,
          limit: 20,
          sortDirection: "desc",
        },
        options,
      );
      const index = recovery.beforeItemId
        ? page.data.findIndex(
            (entry) => entry.item.id === recovery.beforeItemId,
          )
        : -1;
      if (!recovery.beforeItemId || index >= 0) {
        let older = recovery.beforeItemId
          ? page.data.slice(index + 1)
          : page.data;
        let nextCursor = page.nextCursor;
        if (!older.length && nextCursor) {
          const next = await postJsonWithOptions<typeof page>(
            "/api/codex/thread/items/list",
            {
              threadId: params.threadId,
              turnId: recovery.turnId,
              cursor: nextCursor,
              limit: 20,
              sortDirection: "desc",
            },
            options,
          );
          older = next.data;
          nextCursor = next.nextCursor;
        }
        pinMemoryHistoryPage(params.threadId, [recovery.turnId], readingIntent);
        return {
          thread: {
            id: params.threadId,
            turns: [
              {
                id: recovery.turnId,
                status: "completed",
                items: older.map((entry) => entry.item).reverse(),
                error: null,
                startedAt: null,
                completedAt: null,
                durationMs: null,
              },
            ],
          } as ThreadReadResponse["thread"],
          historyPage: {
            earlier: true,
            itemPage: true,
            // A native cursor already excludes everything it paged over, so it
            // alone advances. Re-sending beforeItemId would search for an
            // anchor the cursor has consumed and fail the whole read.
            nextCursor:
              nextCursor && older.length
                ? MEMORY_ITEM_CURSOR +
                  encodeURIComponent(
                    JSON.stringify({
                      turnId: recovery.turnId,
                      cursor: nextCursor,
                    }),
                  )
                : MEMORY_HISTORY_RESTART_CURSOR +
                  encodeURIComponent(recovery.turnId),
          },
        };
      }
      // A vanished anchor is not a read failure: a latched error banner also
      // disables the upward scroll trigger, leaving the reader unable to page.
      // Degrade to whole-turn recovery, which needs no item anchor.
      if (!page.nextCursor || seen.has(page.nextCursor))
        return {
          thread: {
            id: params.threadId,
            turns: [],
          } as unknown as ThreadReadResponse["thread"],
          historyPage: {
            earlier: true,
            nextCursor:
              MEMORY_HISTORY_RESTART_CURSOR +
              encodeURIComponent(recovery.turnId),
          },
        };
      seen.add(page.nextCursor);
      cursor = page.nextCursor;
    }
    throw new Error("Tool history recovery exceeded page limit");
  }
  if (
    params.recent &&
    params.cursor?.startsWith(MEMORY_HISTORY_RESTART_CURSOR)
  ) {
    const anchor = decodeURIComponent(
      params.cursor.slice(MEMORY_HISTORY_RESTART_CURSOR.length),
    );
    let cursor: string | null = null;
    const seen = new Set<string>();
    for (let scan = 0; scan < 1000; scan++) {
      const page: {
        data: ThreadReadResponse["thread"]["turns"];
        nextCursor: string | null;
      } = await postJsonWithOptions<{
        data: ThreadReadResponse["thread"]["turns"];
        nextCursor: string | null;
      }>(
        "/api/codex/thread/turns/list?view=chat",
        {
          threadId: params.threadId,
          cursor,
          limit: 10,
          sortDirection: "desc",
          itemsView: "summary",
        },
        options,
      );
      const index = page.data.findIndex((turn) => turn.id === anchor);
      if (index >= 0 || !anchor) {
        const full = await postJsonWithOptions<{
          data: ThreadReadResponse["thread"]["turns"];
          nextCursor: string | null;
        }>(
          "/api/codex/thread/turns/list?view=chat",
          {
            threadId: params.threadId,
            cursor,
            limit: 10,
            sortDirection: "desc",
            itemsView: "full",
          },
          options,
        );
        const fullIndex = full.data.findIndex((turn) => turn.id === anchor);
        if (anchor && fullIndex < 0)
          throw new Error(
            "History changed while recovering released messages; refresh the session history",
          );
        let older = anchor ? full.data.slice(fullIndex + 1) : full.data;
        let nextCursor = full.nextCursor;
        if (!older.length && nextCursor) {
          const next = await postJsonWithOptions<{
            data: ThreadReadResponse["thread"]["turns"];
            nextCursor: string | null;
          }>(
            "/api/codex/thread/turns/list?view=chat",
            {
              threadId: params.threadId,
              cursor: nextCursor,
              limit: 10,
              sortDirection: "desc",
              itemsView: "full",
            },
            options,
          );
          older = next.data;
          nextCursor = next.nextCursor;
        }
        pinMemoryHistoryPage(
          params.threadId,
          older.map((turn) => turn.id),
          readingIntent,
        );
        return {
          thread: {
            id: params.threadId,
            turns: older.reverse(),
          } as ThreadReadResponse["thread"],
          historyPage: { nextCursor, earlier: true },
        };
      }
      if (!page.nextCursor)
        throw new Error(
          "History changed while recovering released messages; refresh the session history",
        );
      if (seen.has(page.nextCursor))
        throw new Error("Repeated recovery history cursor");
      seen.add(page.nextCursor);
      cursor = page.nextCursor;
    }
    throw new Error("History recovery exceeded page limit");
  }
  if (params.recent) {
    try {
      let cursor = params.cursor ?? null;
      const seen = new Set(cursor ? [cursor] : []);
      const turns: ThreadReadResponse["thread"]["turns"] = [];
      let pagesRead = 0;
      let boundedCursor: string | null | undefined;
      let truncated = false;
      let page: {
        data: ThreadReadResponse["thread"]["turns"];
        nextCursor: string | null;
      };
      do {
        page = await postJsonWithOptions<{
          data: ThreadReadResponse["thread"]["turns"];
          nextCursor: string | null;
        }>(
          "/api/codex/thread/turns/list?view=chat",
          {
            threadId: params.threadId,
            cursor,
            limit: params.afterTurnId && !cursor ? 2 : 10,
            sortDirection: "desc",
            itemsView: "full",
          },
          { ...options, suppressToast: true },
        );
        if (
          !Array.isArray(page.data) ||
          page.data.some(
            (turn) =>
              !turn ||
              typeof turn.id !== "string" ||
              !Array.isArray(turn.items),
          ) ||
          (page.nextCursor != null && typeof page.nextCursor !== "string")
        )
          throw new Error("Invalid recent history page");
        // A single manual page must advance too. Validate before publishing
        // any rows or pinning a memory window, so Retry keeps the same cursor.
        if (page.nextCursor) {
          if (seen.has(page.nextCursor))
            throw new Error("历史分页返回重复游标，请重试。");
          seen.add(page.nextCursor);
        }
        pagesRead += 1;
        boundedCursor ??= page.nextCursor;
        turns.push(...page.data);
        if (
          params.afterTurnId &&
          (pagesRead >= 5 ||
            estimateTranscriptBytes([...turns]) > 8 * 1024 * 1024) &&
          !turns.some((turn) => turn.id === params.afterTurnId) &&
          page.nextCursor
        ) {
          truncated = true;
          break;
        }
        cursor = page.nextCursor;
        if (
          !params.afterTurnId ||
          turns.some((turn) => turn.id === params.afterTurnId) ||
          !cursor
        )
          break;
      } while (cursor);
      if (params.cursor)
        pinMemoryHistoryPage(
          params.threadId,
          turns.map((turn) => turn.id),
          readingIntent,
        );
      return {
        thread: {
          id: params.threadId,
          turns: turns.reverse(),
        } as ThreadReadResponse["thread"],
        historyPage: {
          nextCursor: truncated
            ? (boundedCursor ?? null)
            : (page.nextCursor ?? null),
          ...(truncated ? { truncated: true } : {}),
          earlier: !!params.cursor,
        },
      };
    } catch (error) {
      // Capability fallback only. Business errors/timeouts never trigger a larger read.
      if (
        !(error instanceof SessionApiError) ||
        ![404, 405, 501].includes(error.status)
      )
        throw error;
    }
  }
  try {
    return await postJsonWithOptions<
      ThreadReadResponse & Partial<ThreadResumeResponse>
    >(
      "/api/codex/thread/read?view=chat",
      { threadId: params.threadId },
      { ...options, suppressToast: true },
    );
  } catch (error) {
    if (error instanceof SessionApiError && error.status === 404)
      throw new Error(
        "当前运行服务尚未支持只读历史，请在后台任务结束后的安全窗口更新会话服务",
      );
    throw error;
  }
}
export interface CodexAccess {
  state:
    | "readonly"
    | "acquiring"
    | "owned"
    | "releasing"
    | "external"
    | "unknown";
  reason: string;
  generation: number;
  sharedDaemon?: boolean;
  attached?: boolean;
  loaded?: boolean;
  activeTurnId?: string | null;
}
export function threadAccess(
  threadId: string,
  release = false,
  signal?: AbortSignal,
) {
  return postJsonWithOptions<CodexAccess>(
    "/api/codex/thread/access",
    { threadId, release },
    { suppressToast: true, ...(signal ? { signal } : {}) },
  );
}

/** Metadata only. Never restores a writer or reads the transcript body. */
export function threadMetadata(
  threadId: string,
  options: { signal?: AbortSignal; suppressToast?: boolean } = {},
) {
  return postJsonWithOptions<{ thread: SubagentThread }>(
    "/api/codex/thread/metadata?view=chat",
    { threadId },
    { ...options, suppressToast: options.suppressToast ?? true },
  );
}

export async function threadFork(params: ThreadForkParams,options?:{expectedScope?:string}) {
  return await postJson<ThreadForkResponse>("/api/codex/thread/fork", {...params,...(options?.expectedScope?{expectedScope:options.expectedScope}:{})});
}

export async function threadRollback(
  params: ThreadRollbackParams & { beforeTurnId?: string },
) {
  return await postJsonWithOptions<ThreadRollbackResponse>(
    "/api/codex/thread/rollback",
    params,
    { suppressToast: true },
  );
}

export async function turnStart(params: TurnStartParams) {
  return await postJson<TurnStartResponse>("/api/codex/turn/start", params);
}

export async function turnSteer(params: TurnSteerParams) {
  return await postJson<TurnSteerResponse>("/api/codex/turn/steer", params);
}

export async function turnInterrupt(params: TurnInterruptParams) {
  return await postJson("/api/codex/turn/interrupt", params);
}

export async function listThreads(
  params: ThreadListParams,
  options?: { signal?: AbortSignal; suppressToast?: boolean },
) {
  return options
    ? await postJsonWithOptions<ThreadListResponse>(
        "/api/codex/thread/list",
        { ...params },
        options,
      )
    : await postJson<ThreadListResponse>("/api/codex/thread/list", { ...params });
}

export async function archiveThread(threadId: ThreadId, options?: { mode?: "idle" | "stop"; expectedTurnId?: string }) {
  return lifecycleMutation("archive", threadId, { mode: options?.mode ?? "idle", ...(options?.expectedTurnId ? { expectedTurnId: options.expectedTurnId } : {}) });
}

export async function unarchiveThread(threadId: ThreadId) {
  const context = await getJson<{ scopeToken: string }>("/lifecycle/context");
  return await postJson("/lifecycle/restore", { threadId, expectedScope: context.scopeToken });
}

export async function deleteThread(threadId: ThreadId) {
  return await postJson("/api/codex/thread/delete", { threadId });
}

export async function renameThread(threadId: ThreadId, name: string) {
  return lifecycleMutation("rename", threadId, { name });
}

export async function getAccount() {
  return await getAccountWithParams({ refreshToken: false });
}

export async function getAccountWithParams(params: GetAccountParams) {
  return await postJson<
    GetAccountResponse & {
      workspaceRouting?: { chatgptAccountId?: unknown };
    }
  >("/api/codex/account/get", params);
}

export async function loginAccount(params: LoginAccountParams) {
  return await postJson<LoginAccountResponse>(
    "/api/codex/account/login",
    params,
  );
}

export interface AccountSnapshotSummary {
  label: string;
  email: string | null;
  planType: string | null;
  isCurrent: boolean;
}

export async function saveAccountSnapshot(
  label: string,
  email: string | null,
  planType: string | null,
) {
  await postNoContent("/api/codex/account/snapshot/save", {
    label,
    email,
    planType,
  });
}

export async function listAccountSnapshots() {
  return await getJson<AccountSnapshotSummary[]>(
    "/api/codex/account/snapshot/list",
  );
}

export async function removeAccountSnapshot(label: string) {
  await postNoContent("/api/codex/account/snapshot/remove", { label });
}

export async function switchAccountSnapshot(label: string) {
  return await postJson<LoginAccountResponse>(
    "/api/codex/account/snapshot/switch",
    { label },
  );
}

export async function startReview(params: ReviewStartParams) {
  return await postJson<ReviewStartResponse>("/api/codex/review/start", params);
}

export async function getAccountRateLimits() {
  return await getJson<GetAccountRateLimitsResponse>(
    "/api/codex/account/rate-limits",
  );
}

export async function respondToRequestUserInput(
  requestId: RequestId,
  response: unknown,
  request?: RpcIdentity,
) {
  return await postNoContent("/api/codex/approval/user-input", {
    request_id: requestId,
    ...(request ? { request } : {}),
    response,
  });
}

export async function respondToCommandExecutionApproval(
  requestId: RequestId,
  decision: CommandExecutionApprovalDecision,
  request?: RpcIdentity,
) {
  return await postNoContent("/api/codex/approval/command-execution", {
    request_id: requestId,
    ...(request ? { request } : {}),
    decision,
  });
}

export async function respondToFileChangeApproval(
  requestId: RequestId,
  decision: FileChangeApprovalDecision,
  request?: RpcIdentity,
) {
  return await postNoContent("/api/codex/approval/file-change", {
    request_id: requestId,
    ...(request ? { request } : {}),
    decision,
  });
}

export async function respondToMcpElicitation(
  requestId: RequestId,
  action: McpServerElicitationAction,
  content: unknown = null,
  meta: unknown = null,
  request?: RpcIdentity,
) {
  return await postNoContent("/api/codex/approval/mcp-elicitation", {
    request_id: requestId,
    ...(request ? { request } : {}),
    action,
    content,
    meta,
  });
}

export async function respondToPermissionsApproval(
  requestId: RequestId,
  permissions: GrantedPermissionProfile,
  scope: PermissionGrantScope,
  strictAutoReview = false,
  request?: RpcIdentity,
) {
  return await postNoContent("/api/codex/approval/permissions", {
    request_id: requestId,
    ...(request ? { request } : {}),
    permissions,
    scope,
    strict_auto_review: strictAutoReview,
  });
}

export async function preventSleep(conversationId?: string | null) {
  if (!isDesktopTauri())
    return preventBrowserSleep(conversationId ?? undefined);
  await postNoContent("/api/sleep/prevent", {
    conversation_id: conversationId ?? null,
  });
}

export async function allowSleep(conversationId?: string | null) {
  if (!isDesktopTauri()) return allowBrowserSleep(conversationId);
  await postNoContent("/api/sleep/allow", {
    conversation_id: conversationId ?? null,
  });
}

export async function listOtherModels(options?: { signal?: AbortSignal }) {
  return await getJsonWithOptions<FrontendProviderModels[]>(
    "/api/codex/model/list-other",
    options,
  );
}

export async function listProviderPresets(options?: { signal?: AbortSignal }) {
  return await getJsonWithOptions<ProviderPreset[]>(
    "/api/codex/provider/presets",
    options,
  );
}

// Persists the provider into the user's codex config.toml.
export async function addModelProvider(params: {
  provider: string;
  baseUrl: string;
  envKey: string;
}) {
  await postNoContent("/api/codex/provider/add", {
    provider: params.provider,
    base_url: params.baseUrl,
    env_key: params.envKey,
  });
}

// Providers actually present in the user's config.toml.
export async function listConfigProviders(options?: { signal?: AbortSignal }) {
  return await getJsonWithOptions<ConfigProvider[]>(
    "/api/codex/provider/list",
    options,
  );
}

export async function removeModelProvider(provider: string) {
  await postNoContent("/api/codex/provider/remove", { provider });
}

export async function loadEnvKeys() {
  return await getJson<EnvStatusItem[]>("/api/codex/load_env_keys");
}

export async function setEnv(key: string, value: string) {
  await postNoContent("/api/codex/set_env", { key, value });
}

export async function threadGoalSet(
  params: ThreadGoalSetParams,
  options?: { signal?: AbortSignal },
) {
  return await postJsonWithOptions<ThreadGoalSetResponse>(
    "/api/codex/thread/goal/set",
    params,
    options,
  );
}

export async function threadGoalGet(
  params: ThreadGoalGetParams,
  options?: { signal?: AbortSignal; suppressToast?: boolean },
) {
  return await postJsonWithOptions<ThreadGoalGetResponse>(
    "/api/codex/thread/goal/get",
    params,
    options,
  );
}

export async function threadGoalClear(
  params: ThreadGoalClearParams,
  options?: { signal?: AbortSignal },
) {
  return await postJsonWithOptions<ThreadGoalClearResponse>(
    "/api/codex/thread/goal/clear",
    params,
    options,
  );
}

export async function pluginList(params: PluginListParams) {
  return await postJson<PluginListResponse>("/api/codex/plugin/list", params);
}

export async function pluginInstalled(params: PluginInstalledParams) {
  return await postJson<PluginInstalledResponse>(
    "/api/codex/plugin/installed",
    params,
  );
}

export async function pluginRead(params: PluginReadParams,options?:{signal?:AbortSignal}) {
  return await postJsonWithOptions<PluginReadResponse>("/api/codex/plugin/read", params,options);
}

export async function pluginInstall(params: PluginInstallParams) {
  return await postJson<PluginInstallResponse>(
    "/api/codex/plugin/install",
    params,
  );
}

export async function pluginUninstall(params: PluginUninstallParams) {
  return await postJson<PluginUninstallResponse>(
    "/api/codex/plugin/uninstall",
    params,
  );
}
