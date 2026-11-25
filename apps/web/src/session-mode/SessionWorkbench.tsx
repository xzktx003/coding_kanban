import {
  lazy,
  Suspense,
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { MessageSquare } from "lucide-react";
import { readWithDeadline } from "./services/sessionReadQueue";
import {
  beginConnectionCheck,
  connectionCheckFailed,
  connectionCheckSucceeded,
  SessionSyncError,
} from "./services/sessionConnectionDiagnostics";
import { ThemeProvider } from "./contexts/ThemeContext";
import { OfflineWorkspace } from "./components/common/OfflineWorkspace";
import { useCCStore } from "./stores/cc/ccStore";
import { useAgentCenterStore } from "./stores/useAgentCenterStore";
import { useAgentSettingsStore } from "./stores/useAgentSettingsStore";
import { useLayoutStore } from "./stores/useLayoutStore";
import { useAcpStore } from "./stores/useAcpStore";
import { useWorkspaceStore } from "./stores/useWorkspaceStore";
import { useCodexStore } from "./components/codex/stores/useCodexStore";
import { SessionTopNavigation } from "./components/layout/SessionTopNavigation";
import type { WorkbenchMode } from "../lib/workbench-mode";
import { preloadSessionApp } from "./sessionWorkbenchLoader";
import { SessionAppBody } from "./SessionAppBody";
import { prepareRestoredInputTarget } from "./services/restoredInputTarget";
import { prepareSavedAcpConnection } from "./services/acpConnectionRecoveryPointer";
import { hasSessionWindowRoute } from "./services/sessionWindowContext";
import { isSessionModeActive } from "./session-dom";
import "./session-theme.css";
import "./session-typography.css";
import "./session-interactions.css";
import "./session-split-drag.css";
import "./session-composer.css";
import "./session-composer-v2.css";
import "./session-navigation.css";
import "./session-selection.css";
import "./session-composer-compact.css";

const SessionWorkbenchEffects = lazy(() => import("./SessionWorkbenchEffects"));
const SessionWindowGate = lazy(() => import("./components/common/SessionWindowGate"));

type ConnectionStatus = "checking" | "ready" | "offline";

function SessionNotice({
  title,
  role,
  summary,
  onRetry,
  children,
}: {
  title: string;
  role: "alert" | "status";
  summary: string;
  onRetry: () => void;
  children: ReactNode;
}) {
  const [expanded, setExpanded] = useState(false);
  return (
    <div className="session-outage" role={role}>
      <div className="session-outage-heading">
        <div className="session-outage-copy">
          <strong>{title}</strong>
          <span>{summary}</span>
        </div>
        <div className="session-outage-actions">
          <button
            type="button"
            className="session-outage-retry"
            aria-label="立即重试会话服务"
            onClick={onRetry}
          >
            立即重试
          </button>
          <button
            type="button"
            aria-label={`${expanded ? "隐藏" : "查看"}${title}详情`}
            aria-expanded={expanded}
            onClick={() => setExpanded((value) => !value)}
          >
            {expanded ? "隐藏详情" : "查看原因"}
          </button>
        </div>
      </div>
      {expanded && <div className="session-outage-details">{children}</div>}
    </div>
  );
}

function SessionWorkbenchContent({
  onModeChange,
  active = true,
}: { onModeChange?: (mode: WorkbenchMode) => void; active?: boolean } = {}) {
  const [status, setStatus] = useState<ConnectionStatus>("checking");
  const [loaded, setLoaded] = useState(false);
  const [connectionError, setConnectionError] = useState<string | null>(null);
  const [attempt, setAttempt] = useState(0);
  const instance = useRef<string | null>(null);
  const hasProjects = useWorkspaceStore(
    (state) =>
      state.projectsInitialized ||
      state.pendingProjectOperations.length > 0 ||
      state.projects.length > 0,
  );
  const hasTabs = useAgentCenterStore(
    (state) =>
      state.sharedTabsInitialized ||
      state.pendingTabOperations.length > 0 ||
      state.cards.length > 0,
  );
  const hasCachedCodex = useCodexStore((state) =>
    Object.keys(state.events).some((id) => !!state.historyLoadedMap[id]),
  );
  const hasCachedClaude = useCCStore((state) =>
    Object.values(state.sessionMessagesMap).some(
      (messages) => messages.length > 0,
    ),
  );
  const hasCachedTranscript = hasCachedCodex || hasCachedClaude;
  const retry = useCallback(() => {
    window.dispatchEvent(new Event("session-connection-retry"));
    setAttempt((value) => value + 1);
  }, []);

  // Load the active application and visible conversation while the bounded
  // health probe runs. The idle workbench preload never evaluates these
  // modules or starts their browser listeners.
  useEffect(() => {
    preloadSessionApp();
  }, []);

  useLayoutEffect(() => {
    if (!active || (!hasSessionWindowRoute() && prepareSavedAcpConnection())) return;
    return prepareRestoredInputTarget();
  }, [active]);

  // These services own the active session lifecycle. Importing this module
  // during idle preloading must not start history/SSE work.
  useEffect(() => {
    let disposed = false;
    let stops: Array<() => void> = [];
    void Promise.all([
      import("./services/sessionTranscriptCache"),
      import("./services/sessionTranscriptRetention"),
      import("./services/sessionMemoryGovernor"),
      import("./services/sessionTabsSync"),
      import("./services/sessionProjectsSync"),
      import("./services/sessionManagementClient"),
    ])
      .then(([cache, retention, memory, tabs, projects, management]) => {
        if (disposed) return;
        stops = [
          cache.startSessionTranscriptCache(),
          retention.startSessionTranscriptRetention(),
          memory.startSessionMemoryGovernor(),
          tabs.startSessionTabsSync(),
          projects.startSessionProjectsSync(),
          management.startSessionManagementSync(undefined, undefined, () => {
            if (!isSessionModeActive() || document.hidden || useLayoutStore.getState().view !== "agent" ||
                useAcpStore.getState().active) return null;
            const { cardsViewMode, currentAgentCardKind, currentAgentCardId } = useAgentCenterStore.getState();
            if (cardsViewMode === "solo") return useAgentSettingsStore.getState().selectedAgent === "codex"
              ? useCodexStore.getState().currentThreadId : null;
            return currentAgentCardKind === "codex" ? currentAgentCardId : null;
          }),
        ];
      })
      .catch((error: unknown) => {
        if (!disposed)
          console.error("Unable to start session background services", error);
      });
    return () => {
      disposed = true;
      stops.forEach((stop) => stop());
    };
  }, []);

  useEffect(() => {
    if (!loaded) return;
    let disposed = false;
    let stops: Array<() => void> = [];
    void Promise.all([
      import("./services/followedSessionStatusSync"),
      import("./services/followedSessionHistorySync"),
      import("./services/followedSessionAuxSync"),
    ])
      .then(([statusSync, historySync, auxSync]) => {
        if (disposed) return;
        stops = [
          statusSync.startFollowedSessionStatusSync(),
          historySync.startFollowedSessionHistorySync(),
          auxSync.startFollowedSessionAuxSync(),
        ];
      })
      .catch((error: unknown) => {
        if (!disposed)
          console.error("Unable to start session history recovery", error);
      });
    return () => {
      disposed = true;
      stops.forEach((stop) => stop());
    };
  }, [loaded]);

  useEffect(() => {
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout>;
    let tries = 0;
    async function check() {
      beginConnectionCheck("health");
      try {
        const body = await readWithDeadline(async (signal) => {
          const response = await fetch("/api/session/health", { cache: "no-store", signal });
          if (!response.ok) throw new SessionSyncError("http", response.status);
          return await response.json();
        }, 5000, controller.signal);
        if (controller.signal.aborted) return;
        if (body.status !== "ok") throw new Error("not ready");
        if (typeof body.instance === "string") {
          if (instance.current && instance.current !== body.instance)
            window.dispatchEvent(new Event("session-runtime-restarted"));
          instance.current = body.instance;
        }
        tries = 0;
        connectionCheckSucceeded("health");
        setConnectionError(null);
        setLoaded(true);
        setStatus("ready");
        timer = setTimeout(check, 10_000);
      } catch (error) {
        if (controller.signal.aborted) return;
        const failureKind = connectionCheckFailed("health", error);
        setConnectionError(
          error instanceof SessionSyncError && error.status
            ? `服务返回 HTTP ${error.status}`
            : failureKind === "timeout"
              ? "会话服务暂时没有响应（5 秒超时）。"
              : error instanceof TypeError
                ? "无法连接到会话服务，请检查网络或安全证书。"
                : error instanceof SyntaxError
                  ? "会话服务返回了异常数据。"
                  : "会话服务尚未就绪，系统会继续重试。",
        );
        if (++tries < 5) {
          setStatus((current) => current === "offline" ? current : "checking");
          timer = setTimeout(check, 1500);
        } else {
          setStatus("offline");
          timer = setTimeout(check, 10_000);
        }
      }
    }
    void check();
    return () => {
      controller.abort();
      clearTimeout(timer);
    };
  }, [attempt]);

  useEffect(() => {
    const wake = () => {
      if (document.visibilityState !== "hidden") retry();
    };
    window.addEventListener("online", wake);
    document.addEventListener("visibilitychange", wake);
    return () => {
      window.removeEventListener("online", wake);
      document.removeEventListener("visibilitychange", wake);
    };
  }, [retry]);

  return (
    <div className="session-workbench">
      <Suspense fallback={null}>
        <SessionWorkbenchEffects />
      </Suspense>
      <SessionTopNavigation
        status={status}
        onModeChange={onModeChange}
        active={active}
      />
      <div className="session-notices-anchor">
        <div className="session-notices">
          {(loaded || hasCachedTranscript) && status === "offline" && (
            <SessionNotice
              title="会话服务连接中断"
              role="alert"
              summary="正在自动重连，草稿已保留。"
              onRetry={retry}
            >
              {connectionError && <span>{connectionError}</span>}
              {!connectionError && <span>服务恢复后会自动继续同步。</span>}
            </SessionNotice>
          )}
        </div>
      </div>
      <div className="session-content">
        {!loaded && !hasCachedTranscript && status !== "ready" ? (
          status === "offline" && (hasProjects || hasTabs) ? (
            <OfflineWorkspace retry={retry} />
          ) : (
            <div
              className="session-connection-state"
              role={status === "offline" ? "alert" : "status"}
            >
              <div className="session-connection-icon" aria-hidden="true">
                <MessageSquare size={26} />
              </div>
              <h1>
                {status === "checking"
                  ? "正在连接会话工作台"
                  : "会话服务暂时不可用"}
              </h1>
              <p>
                {status === "checking"
                  ? "准备项目、历史记录和 Agent 连接…"
                  : "请重试连接；终端模式可以继续使用。"}
              </p>
              {status === "offline" && (
                <button onClick={retry}>重试连接</button>
              )}
            </div>
          )
        ) : (
          <Suspense
            fallback={
              <div className="session-app-loading" role="status">
                正在准备会话内容…
              </div>
            }
          >
            <SessionAppBody />
          </Suspense>
        )}
      </div>
    </div>
  );
}

export default function SessionWorkbench(
  props: {
    onModeChange?: (mode: WorkbenchMode) => void;
    active?: boolean;
  } = {},
) {
  return (
    <ThemeProvider>
      {hasSessionWindowRoute() ? <Suspense fallback={<div className="session-connection-state" role="status" data-session-window-gate>正在核对新窗口会话…</div>}>
        <SessionWindowGate><SessionWorkbenchContent {...props} /></SessionWindowGate>
      </Suspense> : <SessionWorkbenchContent {...props} />}
    </ThemeProvider>
  );
}
