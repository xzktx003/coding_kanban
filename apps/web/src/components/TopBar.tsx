import { TerminalContentMenus } from './TerminalContentMenus';
import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type ReactNode,
} from "react";

import type {
  AgentSessionRecord,
  FeishuNotificationSettingsResponse,
  SshHostPreset,
  TerminalHistoryDiagnosticsResponse,
  VsCodeWebProxyDiagnosticsResponse,
} from "@agent-orchestrator/shared";

import {
  getTerminalHistoryDiagnostics,
  getVsCodeWebProxyDiagnostics,
} from "../lib/api";
import { getQuickTmuxShortcutLabel } from "../lib/platform-compat";
import {
  classifyResourcePressure,
  getResourceDiagnosticsSnapshot,
  type ResourceDiagnosticsSnapshot,
} from "../lib/resource-diagnostics";
import {
  clampTerminalFontSize,
  MAX_TERMINAL_FONT_SIZE,
  MIN_TERMINAL_FONT_SIZE,
} from "../lib/terminal-font-size";
import type { AgentCompletionNotificationPermission } from "../lib/agent-completion-notifications";
import { TERMINAL_SCROLLBACK_LINES } from "../lib/terminal-history-config";
import { focusActiveTerminalTextarea } from "../lib/terminal-focus";
import type { VsCodeIframeCacheMode } from "../lib/vscode-cache";
import {
  type TaskCompleteBeepMode,
  useSettingsStore,
} from "@session/stores/settings";

import {
  HostDropdown,
  type NewSessionHost,
  type SelectedHost,
} from "./HostDropdown";

const RESOURCE_DIAGNOSTICS_POLL_MS = 1_000;

type TopBarMenuId = "scan" | "settings";
type TopBarSettingsSectionId = "tools" | "resource" | "feishu";

export const TOP_BAR_SETTINGS_SECTIONS: ReadonlyArray<{
  id: TopBarSettingsSectionId;
  label: string;
  description: string;
}> = [
  { id: "tools", label: "工具", description: "提示与浏览器通知" },
  { id: "resource", label: "资源调节", description: "预览、缓存与诊断" },
  { id: "feishu", label: "飞书通知", description: "所有看板任务完成提醒" },
];

function formatKilobytes(value: number): string {
  return `${value.toFixed(value >= 100 ? 0 : 1)} KB`;
}

function formatBytes(value: number): string {
  const kilobytes = value / 1024;
  if (kilobytes < 1024) {
    return formatKilobytes(kilobytes);
  }

  const megabytes = kilobytes / 1024;
  return `${megabytes.toFixed(megabytes >= 100 ? 0 : 1)} MB`;
}

function formatKilobytesPerSecond(value: number): string {
  return `${value.toFixed(value >= 100 ? 0 : 1)} KB/s`;
}

function formatMessagesPerSecond(value: number): string {
  return `${value.toFixed(value >= 10 ? 1 : 2)} msg/s`;
}

function formatMegabytes(value: number | undefined): string {
  if (value === undefined) {
    return "浏览器未暴露";
  }

  return `${value.toFixed(value >= 100 ? 0 : 1)} MB`;
}

function getHeapSummary(snapshot: ResourceDiagnosticsSnapshot): string {
  const { memory } = snapshot;

  if (memory.usedJSHeapMegabytes === undefined) {
    return "浏览器未暴露";
  }

  return [
    formatMegabytes(memory.usedJSHeapMegabytes),
    memory.totalJSHeapMegabytes === undefined
      ? null
      : `已分配 ${formatMegabytes(memory.totalJSHeapMegabytes)}`,
    memory.jsHeapLimitMegabytes === undefined
      ? null
      : `上限 ${formatMegabytes(memory.jsHeapLimitMegabytes)}`,
  ]
    .filter(Boolean)
    .join(" / ");
}

function getMainThreadSummary(snapshot: ResourceDiagnosticsSnapshot): string {
  const { mainThread } = snapshot;

  if (
    !mainThread.longTaskObserverSupported &&
    mainThread.totalLongTasks === 0
  ) {
    return "浏览器未暴露";
  }

  return [
    `${mainThread.longTasksPerSecond.toFixed(2)} task/s`,
    `${mainThread.blockedMillisecondsPerSecond.toFixed(1)} ms/s`,
    `累计 ${mainThread.totalLongTasks}`,
    `最近 ${mainThread.lastLongTaskMilliseconds.toFixed(0)} ms`,
  ].join(" / ");
}

function getVsCodeProxyHttpSummary(
  diagnostics: VsCodeWebProxyDiagnosticsResponse | null,
): string {
  if (!diagnostics) {
    return "后端未返回";
  }

  return [
    `${diagnostics.http.requestsPerSecond.toFixed(2)} req/s`,
    `↑ ${formatKilobytesPerSecond(diagnostics.http.uploadKilobytesPerSecond)}`,
    `↓ ${formatKilobytesPerSecond(diagnostics.http.downloadKilobytesPerSecond)}`,
    `active ${diagnostics.http.activeRequests}`,
    diagnostics.http.lastStatusCode === null
      ? null
      : `last ${diagnostics.http.lastStatusCode}`,
  ]
    .filter(Boolean)
    .join(" / ");
}

function getVsCodeProxyWebSocketSummary(
  diagnostics: VsCodeWebProxyDiagnosticsResponse | null,
): string {
  if (!diagnostics) {
    return "后端未返回";
  }

  return [
    `${diagnostics.websocket.messagesPerSecond.toFixed(2)} msg/s`,
    `↑ ${formatKilobytesPerSecond(diagnostics.websocket.uploadKilobytesPerSecond)}`,
    `↓ ${formatKilobytesPerSecond(diagnostics.websocket.downloadKilobytesPerSecond)}`,
    `active ${diagnostics.websocket.activeConnections}`,
  ].join(" / ");
}

function getTerminalHistorySummary(
  diagnostics: TerminalHistoryDiagnosticsResponse | null,
): string {
  if (!diagnostics) {
    return "后端未返回";
  }

  return [
    `PTY ${formatBytes(diagnostics.pty.totalScrollbackBytes)} / 上限 ${formatBytes(
      diagnostics.pty.maxScrollbackBytes,
    )}`,
    diagnostics.pty.totalDroppedScrollbackBytes > 0
      ? `已裁剪 ${formatBytes(diagnostics.pty.totalDroppedScrollbackBytes)}`
      : "未裁剪",
    `tmux ${diagnostics.tmux.captureLines} 行`,
    `fallback ${diagnostics.registry.maxOutputEntries} 条`,
    `xterm ${TERMINAL_SCROLLBACK_LINES} 行`,
  ].join(" / ");
}

interface TopBarProps {
  navigation?: ReactNode;
  updateIndicator?: ReactNode;
  showBrand?: boolean;
  sessions: AgentSessionRecord[];
  collapsed: boolean;
  sshHosts: SshHostPreset[];
  fileBrowserAvailable: boolean;
  fileBrowserOpen: boolean;
  vscodeAvailable: boolean;
  vscodeOpen: boolean;
  vscodeIframeCacheMode: VsCodeIframeCacheMode;
  vscodeCacheReleaseAvailable: boolean;
  useLightweightTerminalPreview: boolean;
  terminalFontSize: number;
  agentCompletionNotificationsEnabled: boolean;
  agentCompletionNotificationPermission: AgentCompletionNotificationPermission;
  feishuNotificationSettings: FeishuNotificationSettingsResponse | null;
  feishuNotificationSettingsUpdating: boolean;
  feishuNotificationSettingsError?: string | null;
  connectionStatus?:
    | "connecting"
    | "connected"
    | "disconnected"
    | "reconnecting";
  onToggleCollapsed: () => void;
  onToggleFileBrowser: () => void;
  onToggleVsCode: () => void;
  onToggleVsCodeIframeCacheMode: () => void;
  onReleaseVsCodeIframeCache: () => void;
  onToggleTerminalPreviewMode: () => void;
  onTerminalFontSizeChange: (fontSize: number) => void;
  onToggleAgentCompletionNotifications: () => void;
  onToggleFeishuNotifications: () => void;
  onToggleFeishuReplies: () => void;
  onOpenNewSession: (host: NewSessionHost) => void;
  onScanTmux: (host: SelectedHost) => void;
  onScanApps: (host: SelectedHost) => void;
  onReturnToLastFocus?: () => void;
}

export function TopBar({
  navigation,
  updateIndicator,
  showBrand = true,
  sessions,
  collapsed,
  sshHosts,
  fileBrowserAvailable,
  fileBrowserOpen,
  vscodeAvailable,
  vscodeOpen,
  vscodeIframeCacheMode,
  vscodeCacheReleaseAvailable,
  useLightweightTerminalPreview,
  terminalFontSize,
  agentCompletionNotificationsEnabled,
  agentCompletionNotificationPermission,
  feishuNotificationSettings,
  feishuNotificationSettingsUpdating,
  feishuNotificationSettingsError = null,
  connectionStatus,
  onToggleCollapsed,
  onToggleFileBrowser,
  onToggleVsCode,
  onToggleVsCodeIframeCacheMode,
  onReleaseVsCodeIframeCache,
  onToggleTerminalPreviewMode,
  onTerminalFontSizeChange,
  onToggleAgentCompletionNotifications,
  onToggleFeishuNotifications,
  onToggleFeishuReplies,
  onOpenNewSession,
  onScanTmux,
  onScanApps,
  onReturnToLastFocus,
}: TopBarProps) {
  const quickTmuxShortcutLabel = getQuickTmuxShortcutLabel();
  const [showHints, setShowHints] = useState(false);
  const [showDiagnostics, setShowDiagnostics] = useState(false);
  const [diagnosticsSnapshot, setDiagnosticsSnapshot] =
    useState<ResourceDiagnosticsSnapshot>(() =>
      getResourceDiagnosticsSnapshot(),
    );
  const [vscodeProxyDiagnostics, setVsCodeProxyDiagnostics] =
    useState<VsCodeWebProxyDiagnosticsResponse | null>(null);
  const [terminalHistoryDiagnostics, setTerminalHistoryDiagnostics] =
    useState<TerminalHistoryDiagnosticsResponse | null>(null);
  const [draftTerminalFontSize, setDraftTerminalFontSize] =
    useState(terminalFontSize);
  const [isDraggingTerminalFontSize, setIsDraggingTerminalFontSize] =
    useState(false);
  const [isFullscreen, setIsFullscreen] = useState(
    Boolean(document.fullscreenElement),
  );
  const enableTaskCompleteBeep = useSettingsStore(
    (state) => state.enableTaskCompleteBeep,
  );
  const setEnableTaskCompleteBeep = useSettingsStore(
    (state) => state.setEnableTaskCompleteBeep,
  );

  useEffect(() => {
    function handleFullscreenChange() {
      setIsFullscreen(Boolean(document.fullscreenElement));
    }
    document.addEventListener("fullscreenchange", handleFullscreenChange);
    return () => {
      document.removeEventListener("fullscreenchange", handleFullscreenChange);
    };
  }, []);

  const toggleFullscreen = useCallback(() => {
    if (!document.fullscreenElement) {
      document.documentElement.requestFullscreen().catch(() => {});
    } else {
      document.exitFullscreen().catch(() => {});
    }
  }, []);
  const topBarUtilityRef = useRef<HTMLDivElement | null>(null);
  const [openMenu, setOpenMenu] = useState<TopBarMenuId | null>(null);
  const [settingsSection, setSettingsSection] =
    useState<TopBarSettingsSectionId>("tools");
  const hintsPopoverId = "operation-hints-popover";
  const diagnosticsPopoverId = "resource-diagnostics-popover";
  const totalCount = sessions.length;
  const notificationUnsupported =
    agentCompletionNotificationPermission === "unsupported";
  const notificationDenied = agentCompletionNotificationPermission === "denied";
  const notificationStatusLabel = notificationUnsupported
    ? "需要 HTTPS"
    : notificationDenied
      ? "权限已拒绝"
      : agentCompletionNotificationsEnabled
        ? "浏览器通知：开"
        : "浏览器通知：关";
  const feishuDestinationLabel =
    feishuNotificationSettings?.destinationType === "user"
      ? "私聊接收者已配置"
      : feishuNotificationSettings?.destinationType === "chat"
        ? "群聊接收者已配置"
        : "未配置本地接收者";
  const resourceFindings = classifyResourcePressure({
    snapshot: diagnosticsSnapshot,
    terminalHistoryDiagnostics,
    useLightweightTerminalPreview,
    vscodeProxyDiagnostics,
  });

  useEffect(() => {
    function handlePointerDown(event: MouseEvent) {
      const target = event.target as Node | null;
      if (
        topBarUtilityRef.current &&
        target &&
        !topBarUtilityRef.current.contains(target)
      ) {
        setOpenMenu(null);
        setShowHints(false);
        setShowDiagnostics(false);
      }
    }

    function handleKeyDown(event: KeyboardEvent) {
      if (event.key === "Escape") {
        setOpenMenu(null);
        setShowHints(false);
        setShowDiagnostics(false);
      }
      if (event.key === "F11") {
        event.preventDefault();
        toggleFullscreen();
      }
    }

    document.addEventListener("mousedown", handlePointerDown);
    document.addEventListener("keydown", handleKeyDown);
    return () => {
      document.removeEventListener("mousedown", handlePointerDown);
      document.removeEventListener("keydown", handleKeyDown);
    };
  }, [toggleFullscreen]);

  const toggleMenu = (menuId: TopBarMenuId) => {
    setOpenMenu((current) => (current === menuId ? null : menuId));
    setShowHints(false);
    setShowDiagnostics(false);
  };

  useEffect(() => {
    if (!isDraggingTerminalFontSize) {
      setDraftTerminalFontSize(terminalFontSize);
    }
  }, [isDraggingTerminalFontSize, terminalFontSize]);

  const commitTerminalFontSize = useCallback(
    (value: number) => {
      const nextFontSize = clampTerminalFontSize(value);
      setIsDraggingTerminalFontSize(false);
      setDraftTerminalFontSize(nextFontSize);
      if (nextFontSize !== terminalFontSize) {
        onTerminalFontSizeChange(nextFontSize);
      }
    },
    [onTerminalFontSizeChange, terminalFontSize],
  );

  const commitTerminalFontSizeFromPointer = useCallback(
    (value: number) => {
      commitTerminalFontSize(value);
      focusActiveTerminalTextarea();
    },
    [commitTerminalFontSize],
  );

  const closeMenus = () => {
    setOpenMenu(null);
  };

  const openHints = () => {
    setOpenMenu(null);
    setShowHints((current) => !current);
    setShowDiagnostics(false);
  };

  const openDiagnostics = () => {
    setOpenMenu(null);
    setShowDiagnostics((current) => !current);
    setShowHints(false);
  };

  useEffect(() => {
    if (!showDiagnostics) {
      return;
    }

    let cancelled = false;
    const refreshDiagnostics = () => {
      setDiagnosticsSnapshot(getResourceDiagnosticsSnapshot());
      void getVsCodeWebProxyDiagnostics()
        .then((diagnostics) => {
          if (!cancelled) {
            setVsCodeProxyDiagnostics(diagnostics);
          }
        })
        .catch(() => {
          if (!cancelled) {
            setVsCodeProxyDiagnostics(null);
          }
        });
      void getTerminalHistoryDiagnostics()
        .then((diagnostics) => {
          if (!cancelled) {
            setTerminalHistoryDiagnostics(diagnostics);
          }
        })
        .catch(() => {
          if (!cancelled) {
            setTerminalHistoryDiagnostics(null);
          }
        });
    };

    refreshDiagnostics();
    const intervalId = window.setInterval(
      refreshDiagnostics,
      RESOURCE_DIAGNOSTICS_POLL_MS,
    );

    return () => {
      cancelled = true;
      window.clearInterval(intervalId);
    };
  }, [showDiagnostics]);

  if (collapsed) {
    return (
      <header className="top-bar top-bar--collapsed">
        {navigation}
        {updateIndicator && (
          <span className="top-bar-update-status">{updateIndicator}</span>
        )}
        {showBrand && (
          <span className="top-bar-collapsed-title">电脑端 Coding Kanban</span>
        )}
        <button
          className="top-bar-expand-btn"
          data-testid="top-bar-expand"
          onClick={onToggleCollapsed}
          title="展开菜单栏"
          type="button"
        >
          ▾ 展开菜单栏
        </button>
      </header>
    );
  }

  return (
    <header className="top-bar">
      <div className="top-bar-brand">
        {navigation}
        {showBrand && (
          <img
            className="kanban-brand-logo"
            src="/houmo-logo.png"
            alt="后摩智能 HOUMO.AI"
            width={258}
            height={56}
          />
        )}
        <div className="top-bar-mode-switch" aria-label="端切换">
          {showBrand && <h1 className="top-bar-title">电脑端 Coding Kanban</h1>}
          <a
            className="top-bar-mode-link"
            href="/?view=mobile"
            title="切换到手机端终端控制页"
          >
            {showBrand ? "手机端 Coding Kanban" : "手机端"}
          </a>
        </div>
        <div className="top-bar-stats">
          {updateIndicator && (
            <span className="top-bar-update-status">{updateIndicator}</span>
          )}
          {connectionStatus && connectionStatus !== "connected" && (
            <span
              className={`stat-item connection-status connection-status--${connectionStatus}`}
              data-testid="connection-status"
              title={
                connectionStatus === "connecting"
                  ? "正在连接服务器..."
                  : connectionStatus === "reconnecting"
                    ? "连接中断，正在重连..."
                    : "连接已断开"
              }
            >
              {connectionStatus === "connecting" && "⚡ 连接中..."}
              {connectionStatus === "reconnecting" && "⚡ 重连中..."}
              {connectionStatus === "disconnected" && "✗ 连接断开"}
            </span>
          )}
          <span className="stat-item top-bar-session-count">
            共 <strong>{totalCount}</strong> 个会话
          </span>
        </div>
      </div>
      <div className="top-bar-actions" ref={topBarUtilityRef}>
        <div className="top-bar-primary-actions">
          <HostDropdown
            sshHosts={sshHosts}
            onSelectHost={onOpenNewSession}
            onSelectManualSsh={() => onOpenNewSession({ type: "ssh-manual" })}
            triggerLabel="新建会话"
            buttonTestId="new-session-toggle"
            triggerClassName="top-bar-action top-bar-action--primary"
          />
          <div className="top-bar-menu">
            <button
              aria-controls="top-bar-scan-menu"
              aria-expanded={openMenu === "scan"}
              className={`top-bar-action${openMenu === "scan" ? " top-bar-action--active" : ""}`}
              data-testid="scan-menu-toggle"
              onClick={() => toggleMenu("scan")}
              type="button"
            >
              扫描 ▾
            </button>
            {openMenu === "scan" && (
              <div
                aria-label="扫描入口"
                className="top-bar-menu-popover top-bar-menu-popover--scan"
                id="top-bar-scan-menu"
                role="menu"
              >
                <HostDropdown
                  sshHosts={sshHosts}
                  onSelectHost={(host) => {
                    closeMenus();
                    onScanTmux(host);
                  }}
                  triggerLabel="扫描 tmux"
                  buttonTestId="btn-扫描 tmux"
                  triggerClassName="top-bar-menu-item"
                />
                <HostDropdown
                  sshHosts={sshHosts}
                  onSelectHost={(host) => {
                    closeMenus();
                    onScanApps(host);
                  }}
                  triggerLabel="扫描会话"
                  buttonTestId="btn-扫描会话"
                  triggerClassName="top-bar-menu-item"
                />
              </div>
            )}
          </div>
        </div>
        <TerminalContentMenus
          fileBrowserAvailable={fileBrowserAvailable}
          fileBrowserOpen={fileBrowserOpen}
          vscodeAvailable={vscodeAvailable}
          vscodeOpen={vscodeOpen}
          onToggleFileBrowser={onToggleFileBrowser}
          onToggleVsCode={onToggleVsCode}
        />
        <div className="top-bar-secondary-actions">
          <label
            className="top-bar-terminal-font-control"
            title="调整所有内置终端的字体大小"
          >
            <span>终端字号</span>
            <input
              aria-label="终端字号"
              data-testid="terminal-font-size-slider"
              max={MAX_TERMINAL_FONT_SIZE}
              min={MIN_TERMINAL_FONT_SIZE}
              onBlur={(event) =>
                commitTerminalFontSize(Number(event.currentTarget.value))
              }
              onChange={(event) =>
                setDraftTerminalFontSize(
                  clampTerminalFontSize(Number(event.currentTarget.value)),
                )
              }
              onKeyUp={(event) =>
                commitTerminalFontSize(Number(event.currentTarget.value))
              }
              onPointerCancel={(event) =>
                commitTerminalFontSizeFromPointer(
                  Number(event.currentTarget.value),
                )
              }
              onPointerDown={() => setIsDraggingTerminalFontSize(true)}
              onPointerUp={(event) =>
                commitTerminalFontSizeFromPointer(
                  Number(event.currentTarget.value),
                )
              }
              step={1}
              type="range"
              value={draftTerminalFontSize}
            />
            <strong>{draftTerminalFontSize}px</strong>
          </label>

          <div className="top-bar-menu">
            <button
              aria-controls="top-bar-settings-menu"
              aria-expanded={openMenu === "settings"}
              className={`top-bar-action top-bar-action--ghost${openMenu === "settings" || showHints || showDiagnostics ? " top-bar-action--active" : ""}`}
              data-testid="settings-menu-toggle"
              onClick={() => toggleMenu("settings")}
              type="button"
            >
              设置 ▾
            </button>
            {openMenu === "settings" && (
              <div
                aria-label="设置"
                className="top-bar-settings-popover"
                data-testid="settings-menu"
                id="top-bar-settings-menu"
                role="dialog"
              >
                <div
                  aria-label="设置分类"
                  className="top-bar-settings-nav"
                  role="tablist"
                >
                  {TOP_BAR_SETTINGS_SECTIONS.map((section) => (
                    <button
                      aria-controls={`top-bar-settings-panel-${section.id}`}
                      aria-selected={settingsSection === section.id}
                      className={`top-bar-settings-nav-item${settingsSection === section.id ? " top-bar-settings-nav-item--active" : ""}`}
                      data-testid={`settings-section-${section.id}`}
                      key={section.id}
                      onClick={() => setSettingsSection(section.id)}
                      role="tab"
                      type="button"
                    >
                      <strong>{section.label}</strong>
                      <small>{section.description}</small>
                    </button>
                  ))}
                </div>
                <div
                  aria-label={
                    TOP_BAR_SETTINGS_SECTIONS.find(
                      (section) => section.id === settingsSection,
                    )?.label
                  }
                  className="top-bar-settings-panel"
                  id={`top-bar-settings-panel-${settingsSection}`}
                  role="tabpanel"
                >
                  {settingsSection === "tools" && (
                    <>
                      <div className="top-bar-settings-heading">
                        <strong>工具</strong>
                        <span>操作帮助与当前浏览器的完成通知</span>
                      </div>
                      <button
                        aria-controls={hintsPopoverId}
                        aria-expanded={showHints}
                        className="top-bar-menu-item"
                        data-testid="help-hints-toggle"
                        onClick={openHints}
                        type="button"
                      >
                        <span>操作提示</span>
                        <small>快捷键和基础操作</small>
                      </button>
                      <button
                        className={`top-bar-menu-item${agentCompletionNotificationsEnabled ? " top-bar-menu-item--active" : ""}`}
                        data-testid="agent-completion-notification-toggle"
                        disabled={notificationUnsupported || notificationDenied}
                        onClick={onToggleAgentCompletionNotifications}
                        title={
                          notificationUnsupported
                            ? "需要 HTTPS 安全上下文才能使用浏览器通知（当前为 HTTP）"
                            : notificationDenied
                              ? "浏览器已拒绝通知权限，请在浏览器设置中开启"
                              : "Agent 从运行中进入空闲或退出时发送浏览器通知"
                        }
                        type="button"
                      >
                        <span>{notificationStatusLabel}</span>
                        <small>
                          {notificationUnsupported
                            ? "请通过 HTTPS 访问本页"
                            : "只影响当前浏览器"}
                        </small>
                      </button>
                      <label
                        className="top-bar-settings-control"
                        data-testid="terminal-notification-sound"
                      >
                        <span>
                          <strong>通知音</strong>
                          <small>会话和终端共用任务完成提示音</small>
                        </span>
                        <select
                          aria-label="通知音"
                          value={enableTaskCompleteBeep}
                          onChange={(event) =>
                            setEnableTaskCompleteBeep(
                              event.target.value as TaskCompleteBeepMode,
                            )
                          }
                        >
                          <option value="never">关闭</option>
                          <option value="unfocused">仅在未聚焦时</option>
                          <option value="always">始终</option>
                        </select>
                      </label>
                      {agentCompletionNotificationsEnabled && (
                        <button
                          className="top-bar-menu-item"
                          onClick={() => {
                            if (typeof Notification === "undefined") {
                              alert("浏览器不支持 Notification API");
                              return;
                            }
                            if (Notification.permission !== "granted") {
                              alert(
                                `通知权限状态: ${Notification.permission}\n请先允许浏览器通知权限`,
                              );
                              return;
                            }
                            new Notification("Coding Kanban 测试通知", {
                              body: "如果你能看到这条通知，说明浏览器通知正常工作。",
                              tag: "notification-test",
                            });
                          }}
                          type="button"
                        >
                          <span>发送测试通知</span>
                          <small>验证浏览器通知是否可用</small>
                        </button>
                      )}
                    </>
                  )}
                  {settingsSection === "resource" && (
                    <>
                      <div className="top-bar-settings-heading">
                        <strong>资源调节</strong>
                        <span>控制记录缓存、VS Code 缓存并查看诊断</span>
                      </div>
                      <button
                        className={`top-bar-menu-item${useLightweightTerminalPreview ? " top-bar-menu-item--active" : ""}`}
                        data-testid="terminal-preview-mode-toggle"
                        onClick={onToggleTerminalPreviewMode}
                        title={
                          useLightweightTerminalPreview
                            ? "当前为节省内存：完整记录最多保留 90 条已加载消息"
                            : "当前为保留更多：完整记录最多保留 300 条已加载消息"
                        }
                        type="button"
                      >
                        <span>
                          {useLightweightTerminalPreview
                            ? "记录缓存：节省内存"
                            : "记录缓存：保留更多"}
                        </span>
                        <small>终端卡片始终使用轻量预览</small>
                      </button>
                      <button
                        className={`top-bar-menu-item${vscodeIframeCacheMode === "memory-saving" ? " top-bar-menu-item--active" : ""}`}
                        data-testid="vscode-cache-mode-toggle"
                        onClick={onToggleVsCodeIframeCacheMode}
                        title={
                          vscodeIframeCacheMode === "memory-saving"
                            ? "当前为 VS Code 省内存模式：只保留当前 iframe，并使用轻量终端预览"
                            : "当前为 VS Code 保持状态模式：最多保留最近 3 个 iframe，并完整渲染运行终端窗格"
                        }
                        type="button"
                      >
                        <span>
                          {vscodeIframeCacheMode === "memory-saving"
                            ? "VS Code 省内存"
                            : "VS Code 保持状态"}
                        </span>
                        <small>iframe 缓存模式</small>
                      </button>
                      <button
                        className="top-bar-menu-item"
                        data-testid="vscode-cache-release"
                        disabled={!vscodeCacheReleaseAvailable}
                        onClick={onReleaseVsCodeIframeCache}
                        title="卸载非当前 VS Code iframe，释放浏览器内存"
                        type="button"
                      >
                        <span>释放 VS Code 缓存</span>
                        <small>卸载隐藏 iframe</small>
                      </button>
                      <button
                        aria-controls={diagnosticsPopoverId}
                        aria-expanded={showDiagnostics}
                        className="top-bar-menu-item"
                        data-testid="resource-diagnostics-toggle"
                        onClick={openDiagnostics}
                        title="查看浏览器内存、终端实例和 WebSocket 吞吐指标"
                        type="button"
                      >
                        <span>资源诊断</span>
                        <small>内存、WebSocket 和 VS Code 指标</small>
                      </button>
                    </>
                  )}
                  {settingsSection === "feishu" && (
                    <>
                      <div className="top-bar-settings-heading">
                        <strong>飞书通知</strong>
                        <span>控制所有看板任务完成后的机器人提醒</span>
                      </div>
                      <button
                        aria-checked={Boolean(
                          feishuNotificationSettings?.enabled,
                        )}
                        className={`top-bar-menu-item${feishuNotificationSettings?.enabled ? " top-bar-menu-item--active" : ""}`}
                        data-testid="feishu-notification-toggle"
                        disabled={
                          !feishuNotificationSettings?.configured ||
                          feishuNotificationSettingsUpdating
                        }
                        onClick={onToggleFeishuNotifications}
                        role="switch"
                        title={
                          feishuNotificationSettings?.configured
                            ? "开启或关闭所有已登记看板任务的飞书完成通知"
                            : "请先在本地 .env 配置飞书通知接收者"
                        }
                        type="button"
                      >
                        <span>
                          {feishuNotificationSettings === null
                            ? "飞书通知：读取中…"
                            : feishuNotificationSettings.enabled
                              ? "飞书通知：开"
                              : "飞书通知：关"}
                        </span>
                        <small>
                          {feishuNotificationSettingsUpdating
                            ? "正在保存…"
                            : feishuNotificationSettingsError ||
                              feishuDestinationLabel}
                        </small>
                      </button>
                      <button
                        aria-checked={Boolean(
                          feishuNotificationSettings?.replyEnabled,
                        )}
                        className={`top-bar-menu-item${feishuNotificationSettings?.replyEnabled ? " top-bar-menu-item--active" : ""}`}
                        data-testid="feishu-reply-toggle"
                        disabled={
                          !feishuNotificationSettings?.replyConfigured ||
                          feishuNotificationSettingsUpdating
                        }
                        onClick={onToggleFeishuReplies}
                        role="switch"
                        title={
                          feishuNotificationSettings?.replyConfigured
                            ? "允许配置的私聊用户回复完成通知并继续对应 Codex 会话"
                            : "飞书回复控制只支持本地 .env 配置的私聊用户"
                        }
                        type="button"
                      >
                        <span>
                          {feishuNotificationSettings === null
                            ? "飞书回复控制：读取中…"
                            : feishuNotificationSettings.replyEnabled
                              ? "飞书回复控制：开"
                              : "飞书回复控制：关"}
                        </span>
                        <small>
                          {feishuNotificationSettingsUpdating
                            ? "正在保存…"
                            : feishuNotificationSettingsError ||
                              (feishuNotificationSettings?.replyConfigured
                                ? "本人私聊：通知回复与 Codex 菜单控制"
                                : "需要配置私聊接收者")}
                        </small>
                      </button>
                      <p className="top-bar-settings-note">
                        完成通知与回复控制相互独立。回复已绑定通知仍发送到原会话；配置机器人菜单后，也可通过独立面板选择在线可控的
                        Codex
                        对话。两种入口仅限本人私聊，接收者和凭证只保存在本机。
                      </p>
                    </>
                  )}
                </div>
              </div>
            )}
          </div>
          {onReturnToLastFocus ? (
            <button
              className="top-bar-action top-bar-action--ghost"
              data-testid="return-last-focus"
              onClick={onReturnToLastFocus}
              type="button"
            >
              返回上次
            </button>
          ) : null}
          <button
            className={`top-bar-action top-bar-action--ghost top-bar-icon-action${isFullscreen ? " top-bar-action--active" : ""}`}
            data-testid="fullscreen-toggle"
            onClick={toggleFullscreen}
            title={isFullscreen ? "退出全屏" : "进入全屏"}
            type="button"
          >
            ⛶
          </button>
          <button
            className="top-bar-collapse-btn top-bar-icon-action"
            data-testid="top-bar-collapse"
            onClick={onToggleCollapsed}
            title="折叠菜单栏"
            type="button"
          >
            ▴
          </button>
        </div>
        {showHints && (
          <div
            aria-label="操作提示"
            className="top-bar-hints-popover"
            id={hintsPopoverId}
            role="dialog"
          >
            <div className="top-bar-hint-item">
              <kbd>双击</kbd>
              <span>卡片放大</span>
            </div>
            <div className="top-bar-hint-item">
              <kbd>Alt+Q</kbd>
              <span>返回宫格</span>
            </div>
            <div className="top-bar-hint-item">
              <kbd>{quickTmuxShortcutLabel}</kbd>
              <span>快连 tmux</span>
            </div>
            <div className="top-bar-hint-item">
              <kbd>Tab</kbd>
              <span>切换焦点</span>
            </div>
            <div className="top-bar-hint-item">
              <kbd>F11</kbd>
              <span>全屏切换</span>
            </div>
          </div>
        )}
        {showDiagnostics && (
          <div
            aria-label="资源诊断"
            className="top-bar-resource-popover"
            data-testid="resource-diagnostics-popover"
            id={diagnosticsPopoverId}
            role="dialog"
          >
            <div className="resource-diagnostics-header">
              <strong>浏览器资源诊断</strong>
              <span>打开时每秒刷新，不保存历史</span>
            </div>
            <div className="resource-diagnostics-grid">
              <span>记录缓存</span>
              <strong>
                {useLightweightTerminalPreview ? "最多 90 条" : "最多 300 条"}
              </strong>
              <span>xterm 实例</span>
              <strong>{diagnosticsSnapshot.dom.xtermCount}</strong>
              <span>终端视图</span>
              <strong>
                {diagnosticsSnapshot.dom.terminalViewCount}（主终端{" "}
                {diagnosticsSnapshot.dom.liveTerminalViewCount} / 预览{" "}
                {diagnosticsSnapshot.dom.previewTerminalViewCount}）
              </strong>
              <span>监控窗格</span>
              <strong>
                {diagnosticsSnapshot.dom.monitorTerminalPaneCount}（输入{" "}
                {diagnosticsSnapshot.dom.activeInputTerminalPaneCount}）
              </strong>
              <span>轻量预览 DOM</span>
              <strong>{diagnosticsSnapshot.dom.lightweightPreviewCount}</strong>
              <span>终端 WebSocket</span>
              <strong>
                {diagnosticsSnapshot.terminalSockets.total}（open{" "}
                {diagnosticsSnapshot.terminalSockets.open} / connecting{" "}
                {diagnosticsSnapshot.terminalSockets.connecting}）
              </strong>
              <span>会话快照 WS</span>
              <strong>
                {formatMessagesPerSecond(
                  diagnosticsSnapshot.agentSessionSocket.messagesPerSecond,
                )}
                {" · "}
                {formatKilobytesPerSecond(
                  diagnosticsSnapshot.agentSessionSocket.kilobytesPerSecond,
                )}
              </strong>
              <span>快照累计/单帧</span>
              <strong>
                {diagnosticsSnapshot.agentSessionSocket.totalMessages} 条 / 累计{" "}
                {formatKilobytes(
                  diagnosticsSnapshot.agentSessionSocket.totalKilobytes,
                )}{" "}
                / 单帧{" "}
                {formatKilobytes(
                  diagnosticsSnapshot.agentSessionSocket.lastPayloadKilobytes,
                )}
              </strong>
              <span>终端实时流</span>
              <strong>
                {formatMessagesPerSecond(
                  diagnosticsSnapshot.terminalFrames.messagesPerSecond,
                )}
                {" · "}
                {formatKilobytesPerSecond(
                  diagnosticsSnapshot.terminalFrames.kilobytesPerSecond,
                )}
              </strong>
              <span>终端历史缓冲</span>
              <strong>
                {getTerminalHistorySummary(terminalHistoryDiagnostics)}
              </strong>
              <span>VS Code iframe</span>
              <strong>
                {diagnosticsSnapshot.dom.vscodeIframeCount}（当前{" "}
                {diagnosticsSnapshot.dom.vscodeActiveIframeCount} / 隐藏{" "}
                {diagnosticsSnapshot.dom.vscodeHiddenIframeCount}）
              </strong>
              <span>主线程长任务</span>
              <strong>{getMainThreadSummary(diagnosticsSnapshot)}</strong>
              <span>VS Code代理 HTTP</span>
              <strong>
                {getVsCodeProxyHttpSummary(vscodeProxyDiagnostics)}
              </strong>
              <span>VS Code代理 WS</span>
              <strong>
                {getVsCodeProxyWebSocketSummary(vscodeProxyDiagnostics)}
              </strong>
              <span>JS heap</span>
              <strong>{getHeapSummary(diagnosticsSnapshot)}</strong>
            </div>
            <div className="resource-diagnostics-findings">
              <strong>当前判读</strong>
              <ul>
                {resourceFindings.map((finding) => (
                  <li key={finding}>{finding}</li>
                ))}
              </ul>
            </div>
          </div>
        )}
      </div>
    </header>
  );
}
