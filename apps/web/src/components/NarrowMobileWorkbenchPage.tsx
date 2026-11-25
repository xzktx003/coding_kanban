import { Ellipsis, Hand, History, Menu, PanelLeftClose, Terminal } from "lucide-react";
import {
  Suspense,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type MouseEvent,
  type ReactNode,
} from "react";

import {
  isLocalCodexSessionCandidate,
  type AgentSessionRecord,
} from "@agent-orchestrator/shared";

import type { AgentCompletionNotificationPermission } from "../lib/agent-completion-notifications";
import { useMobileTerminalInput } from "../lib/use-mobile-terminal-input";
import { useMobileTerminalLayout } from "../lib/use-mobile-terminal-layout";
import type { SessionGroupState } from "../lib/session-groups";
import { buildTerminalPreviewLines } from "../lib/terminal-preview";
import { AgentTranscriptDialog } from "./AgentTranscriptDialog";
import { ChangesPanel } from "./ChangesPanel";
import { LazyNarrowTerminalView } from "./LazyNarrowTerminalView";
import { MobileAgentComposer } from "./MobileAgentComposer";
import { MobileFileBrowser } from "./MobileFileBrowser";
import {
  MobileSessionSwitcher,
  type MobileSessionGroupActions,
} from "./MobileSessionSwitcher";
import { MobileTerminalToolbar } from "./MobileTerminalToolbar";
import { MobileTerminalDialog } from "./MobileTerminalDialog";
import {
  TerminalConnectionFeedback,
  type TerminalConnectionPhase,
} from "./TerminalConnectionFeedback";

interface MobileWorkbenchPageProps {
  active?: boolean;
  modeNavigation?: ReactNode;
  sessionGroupActions?: MobileSessionGroupActions;
  sessionGroupsSyncError?: string | null;
  showBrand?: boolean;
  activeSessionId: string | null;
  isLoading: boolean;
  sessions: AgentSessionRecord[];
  sessionGroups?: SessionGroupState;
  terminalFontSize?: number;
  useLightweightTerminalPreview?: boolean;
  agentCompletionNotificationsEnabled?: boolean;
  agentCompletionNotificationPermission?: AgentCompletionNotificationPermission;
  onSwitchSession: (id: string) => void;
  onTerminalFontSizeChange?: (fontSize: number) => void;
  onToggleAgentCompletionNotifications?: () => void;
}

type MobileWorkbenchView = "board" | "activity" | "session" | "projects";
type MobileAttentionGroup = "response" | "review" | "executing" | "ready";

interface MobileAttentionGroupDefinition {
  id: MobileAttentionGroup;
  label: string;
  description: string;
}

const stateLabels: Record<string, string> = {
  running: "执行中",
  idle: "可继续",
  awaiting_input: "需响应",
  detached: "已分离",
  exited: "已退出",
};

const connectionLabels: Record<string, string> = {
  online: "已连接",
  degraded: "连接不稳",
  offline: "已断开",
};

const attentionGroups: MobileAttentionGroupDefinition[] = [
  { id: "response", label: "需响应", description: "等待你的回答或确认" },
  { id: "review", label: "待验收", description: "Agent 已完成，等待查看" },
  { id: "executing", label: "执行中", description: "Agent 正在处理任务" },
  { id: "ready", label: "可继续", description: "可以继续输入或检查" },
];

const sessionNameCollator = new Intl.Collator("zh-CN-u-co-pinyin", {
  numeric: true,
  sensitivity: "base",
});

function timestampValue(value?: string): number {
  if (!value) return 0;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : 0;
}

function latestActivity(session: AgentSessionRecord): number {
  return Math.max(
    timestampValue(session.lastOutputAt),
    timestampValue(session.lastHeartbeatAt),
    timestampValue(session.lastRefreshedAt),
    timestampValue(
      isLocalCodexSessionCandidate(session)
        ? session.taskSummaryUpdatedAt
        : undefined,
    ),
  );
}

function getAttentionGroup(session: AgentSessionRecord): MobileAttentionGroup {
  if (session.interactionState === "awaiting_input") return "response";
  if (session.hasUnreadCompletion) return "review";
  if (session.interactionState === "running") return "executing";
  return "ready";
}

function attentionRank(session: AgentSessionRecord): number {
  return attentionGroups.findIndex(
    (group) => group.id === getAttentionGroup(session),
  );
}

export function sortMobileSessionsByAttention(
  sessions: AgentSessionRecord[],
): AgentSessionRecord[] {
  return sessions
    .map((session, index) => ({ session, index }))
    .sort((left, right) => {
      const rankDifference =
        attentionRank(left.session) - attentionRank(right.session);
      if (rankDifference !== 0) return rankDifference;

      const activityDifference =
        latestActivity(right.session) - latestActivity(left.session);
      return activityDifference !== 0
        ? activityDifference
        : left.index - right.index;
    })
    .map(({ session }) => session);
}

export function sortMobileSessionPickerSessions(
  sessions: AgentSessionRecord[],
): AgentSessionRecord[] {
  return [...sessions].sort((left, right) => {
    const nameDifference = sessionNameCollator.compare(
      left.displayName.trim(),
      right.displayName.trim(),
    );
    return nameDifference !== 0
      ? nameDifference
      : sessionNameCollator.compare(left.id, right.id);
  });
}

function formatActivityTime(session: AgentSessionRecord): string {
  const timestamp = Math.max(
    timestampValue(session.lastOutputAt),
    timestampValue(session.lastHeartbeatAt),
    timestampValue(session.lastRefreshedAt),
  );
  if (!timestamp) return "暂无活动时间";

  return new Intl.DateTimeFormat("zh-CN", {
    month: "numeric",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  }).format(timestamp);
}

function shortenPath(path?: string): string {
  if (!path) return "未提供工作目录";
  return path.replace(/^\/(?:data\d+\/)?home\/[^/]+/, "~");
}

export function getMobileSessionSummary(session: AgentSessionRecord): string {
  const supportsStructuredSummary = isLocalCodexSessionCandidate(session);
  return (
    (supportsStructuredSummary ? session.lastAgentMessageSummary : undefined) ??
    (supportsStructuredSummary ? session.lastUserMessageSummary : undefined) ??
    session.outputPreview?.split(/\r?\n/).filter(Boolean).slice(-1)[0] ??
    "暂无摘要，进入当前会话查看详情。"
  );
}

export function getMobileSessionStateLabel(session: AgentSessionRecord): string {
  return getAttentionGroup(session) === "review"
    ? "待验收"
    : (stateLabels[session.interactionState] ?? session.interactionState);
}

export function MobileSessionCard({
  session,
  onOpen,
}: {
  session: AgentSessionRecord;
  onOpen: (session: AgentSessionRecord) => void;
}) {
  const attentionGroup = getAttentionGroup(session);
  const supportsStructuredSummary = isLocalCodexSessionCandidate(session);
  const userSummary = supportsStructuredSummary
    ? session.lastUserMessageSummary
    : undefined;
  const agentSummary = supportsStructuredSummary
    ? session.lastAgentMessageSummary
    : undefined;
  const terminalLines = buildTerminalPreviewLines(session.outputPreview, {
    maxLines: 3,
  });
  const hasGitSummary = Boolean(session.projectName || session.gitBranch);
  const hasGitChanges = Boolean(session.gitChangedFiles);

  return (
    <button
      aria-label={`打开 ${session.displayName} 当前会话`}
      className={`mobile-session-card mobile-session-card--${attentionGroup}`}
      data-session-id={session.id}
      onClick={() => onOpen(session)}
      type="button"
    >
      <span className="mobile-session-card-heading">
        <strong>{session.displayName}</strong>
        <span className="mobile-session-card-state">
          {getMobileSessionStateLabel(session)}
        </span>
      </span>
      {userSummary || agentSummary ? (
        <span className="mobile-session-card-summaries">
          {userSummary && (
            <span className="mobile-session-card-summary-row">
              <span>任务</span>
              <span>{userSummary}</span>
            </span>
          )}
          {agentSummary && (
            <span className="mobile-session-card-summary-row mobile-session-card-summary-row--agent">
              <span>回复</span>
              <span>{agentSummary}</span>
            </span>
          )}
        </span>
      ) : (
        <span className="mobile-session-card-summary">
          {getMobileSessionSummary(session)}
        </span>
      )}
      {hasGitSummary && (
        <span className="mobile-session-card-git">
          <span>
            ▰ {session.projectName ?? shortenPath(session.workingDirectory)}
          </span>
          {session.gitBranch && <span>{session.gitBranch}</span>}
          {hasGitChanges ? (
            <span className="mobile-session-card-git-changes">
              <span>{session.gitChangedFiles} 文件</span>
              <span>+{session.gitAddedLines ?? 0}</span>
              <span>-{session.gitDeletedLines ?? 0}</span>
            </span>
          ) : session.gitBranch ? (
            <span className="mobile-session-card-git-clean">✓ 干净</span>
          ) : null}
        </span>
      )}
      <span
        aria-label={`${session.displayName} 终端轻量预览`}
        className="mobile-session-card-terminal"
      >
        <span className="mobile-session-card-terminal-toolbar">
          <span aria-hidden="true" />
          终端预览
        </span>
        <code>{terminalLines.join("\n")}</code>
      </span>
      <span className="mobile-session-card-meta">
        <span>
          {session.projectName ?? shortenPath(session.workingDirectory)}
        </span>
        <span>{session.agentKind}</span>
        <span>{formatActivityTime(session)}</span>
      </span>
    </button>
  );
}

export function MobileAttentionGroupSection({
  collapsed,
  group,
  onOpenSession,
  onToggle,
  sessions,
}: {
  collapsed: boolean;
  group: MobileAttentionGroupDefinition;
  onOpenSession: (session: AgentSessionRecord) => void;
  onToggle: () => void;
  sessions: AgentSessionRecord[];
}) {
  const contentId = `mobile-attention-group-${group.id}`;

  return (
    <section
      className={`mobile-attention-group mobile-attention-group--${group.id}${collapsed ? " mobile-attention-group--collapsed" : ""}`}
    >
      <header>
        <button
          aria-controls={contentId}
          aria-expanded={!collapsed}
          aria-label={`${collapsed ? "展开" : "收起"}${group.label}会话，共 ${sessions.length} 个`}
          className="mobile-attention-group-toggle"
          onClick={onToggle}
          type="button"
        >
          <span className="mobile-attention-group-identity">
            <strong>{group.label}</strong>
            <small>{group.description}</small>
          </span>
          <span className="mobile-attention-group-count">
            {sessions.length}
          </span>
          <span
            aria-hidden="true"
            className={`mobile-attention-group-chevron${collapsed ? " mobile-attention-group-chevron--collapsed" : ""}`}
          />
        </button>
      </header>
      <div className="mobile-session-list" hidden={collapsed} id={contentId}>
        {!collapsed &&
          sessions.map((session) => (
            <MobileSessionCard
              key={session.id}
              onOpen={onOpenSession}
              session={session}
            />
          ))}
      </div>
    </section>
  );
}

export function NarrowMobileWorkbenchPage({
  active = true,
  modeNavigation,
  sessionGroupActions,
  sessionGroupsSyncError,
  showBrand = true,
  activeSessionId,
  isLoading,
  sessions,
  sessionGroups = { groups: [], assignments: {}, collapsedGroupIds: [] },
  terminalFontSize,
  useLightweightTerminalPreview = true,
  agentCompletionNotificationsEnabled = false,
  agentCompletionNotificationPermission = "unsupported",
  onSwitchSession,
  onTerminalFontSizeChange,
  onToggleAgentCompletionNotifications,
}: MobileWorkbenchPageProps) {
  const [view, setView] = useState<MobileWorkbenchView>("session");
  const [selectedSessionId, setSelectedSessionId] = useState<string | null>(
    activeSessionId,
  );
  const [transcriptSession, setTranscriptSession] =
    useState<AgentSessionRecord | null>(null);
  const [changesOpen, setChangesOpen] = useState(false);
  const [actionsOpen, setActionsOpen] = useState(false);
  const [keysOverride, setKeysOverride] = useState<boolean | null>(null);
  const [touchHistorySessionId, setTouchHistorySessionId] = useState<string | null>(null);
  const [touchError, setTouchError] = useState<{ sessionId: string; message: string } | null>(null);
  const [selectionSessionId, setSelectionSessionId] = useState<string | null>(
    null,
  );
  const [terminalStatus, setTerminalStatus] = useState<{
    sessionId: string;
    phase: TerminalConnectionPhase;
    retry: () => void;
  } | null>(null);
  const [fileBrowserSessionId, setFileBrowserSessionId] = useState<
    string | null
  >(null);
  const [sessionFilesOpen, setSessionFilesOpen] = useState(false);
  const [collapsedAttentionGroups, setCollapsedAttentionGroups] = useState<
    Set<MobileAttentionGroup>
  >(() => new Set());
  const [sessionSearch, setSessionSearch] = useState("");
  const openSidebarButton = useRef<HTMLButtonElement>(null);
  const collapseSidebarButton = useRef<HTMLButtonElement>(null);
  const moveSidebarFocus = useRef(false);
  const scrollOffsets = useRef(new Map<string, number>());
  const [inputActivity, setInputActivity] = useState<{
    sessionId: string;
    revision: number;
  } | null>(null);
  const visibleSessions = useMemo(
    () => sessions.filter((session) => !session.hidden),
    [sessions],
  );
  const attentionSortedSessions = useMemo(
    () => sortMobileSessionsByAttention(visibleSessions),
    [visibleSessions],
  );
  const sessionPickerSortedSessions = useMemo(
    () => sortMobileSessionPickerSessions(visibleSessions),
    [visibleSessions],
  );
  const activitySortedSessions = useMemo(
    () =>
      [...visibleSessions].sort(
        (left, right) => latestActivity(right) - latestActivity(left),
      ),
    [visibleSessions],
  );
  const activeSession = useMemo(
    () =>
      visibleSessions.find((session) => session.id === selectedSessionId) ??
      visibleSessions.find((session) => session.id === activeSessionId) ??
      attentionSortedSessions[0],
    [
      activeSessionId,
      attentionSortedSessions,
      selectedSessionId,
      visibleSessions,
    ],
  );
  const mobileLayout = useMobileTerminalLayout(active);
  const sessionId = activeSession?.id;
  const phase =
    terminalStatus?.sessionId === sessionId ? terminalStatus?.phase : undefined;
  const updateTerminalPhase = useCallback(
    (phase: TerminalConnectionPhase, retry: () => void) => {
      if (sessionId) setTerminalStatus({ sessionId, phase, retry });
    },
    [sessionId],
  );
  const writable =
    active &&
    phase === "connected" &&
    activeSession != null &&
    activeSession.controlMode !== "observe" &&
    activeSession.connectionState !== "offline" &&
    activeSession.interactionState !== "exited" &&
    (activeSession.sourceType !== "remote-tmux-discovered" ||
      activeSession.controlMode === "control");
  const noteInput = (id: string) => {
    setInputActivity((previous) => ({
      sessionId: id,
      revision: (previous?.revision ?? 0) + 1,
    }));
  };
  const tmux = Boolean(
    activeSession?.transportRef?.tmuxSession &&
    /^(?:ssh-)?pty:/.test(activeSession.transportRef.runtimeId ?? "") &&
    activeSession.sourceType !== "remote-tmux-discovered",
  );
  const touchControlsTmux = tmux && touchHistorySessionId !== sessionId;
  const terminalInput = useMobileTerminalInput(
    sessionId,
    writable,
    noteInput,
    touchControlsTmux,
  );

  const projectGroups = useMemo(() => {
    const groups = new Map<string, AgentSessionRecord[]>();
    for (const session of visibleSessions) {
      const location =
        session.repositoryRoot ??
        session.workingDirectory ??
        session.projectName ??
        "未归属项目";
      const host = session.sshTarget
        ? `${session.sshTarget.username ?? ""}@${session.sshTarget.host}:${session.sshTarget.port ?? 22}`
        : "local";
      const key = `${host}:${location}`;
      groups.set(key, [...(groups.get(key) ?? []), session]);
    }
    return [...groups.entries()];
  }, [visibleSessions]);
  const fileBrowserSession = visibleSessions.find(
    (session) => session.id === fileBrowserSessionId,
  );
  const notificationUnsupported =
    agentCompletionNotificationPermission === "unsupported";
  const notificationDenied = agentCompletionNotificationPermission === "denied";
  const notificationStatusLabel = notificationUnsupported
    ? "通知不可用"
    : notificationDenied
      ? "通知被拒"
      : agentCompletionNotificationsEnabled
        ? "通知开"
        : "通知关";

  const terminalVisible = view === "session" && !sessionFilesOpen;
  const sidebarVisible = active && terminalVisible && mobileLayout.sidebarOpen;
  const docked = sidebarVisible && mobileLayout.layout.dockable;
  const frame = docked
    ? mobileLayout.layout.frame
    : mobileLayout.layout.terminal;
  useLayoutEffect(() => {
    if (!moveSidebarFocus.current) return;
    moveSidebarFocus.current = false;
    const nextButton = docked ? collapseSidebarButton : openSidebarButton;
    nextButton.current?.focus({ preventScroll: true });
  }, [docked]);

  const toggleSidebar = (event: MouseEvent<HTMLButtonElement>) => {
    event.currentTarget.focus({ preventScroll: true });
    moveSidebarFocus.current = mobileLayout.layout.dockable;
    mobileLayout.toggle();
  };

  const shortcutsOpen = keysOverride ?? mobileLayout.keyboardOpen;
  useEffect(() => {
    if (!mobileLayout.keyboardOpen && keysOverride === false)
      setKeysOverride(null);
  }, [keysOverride, mobileLayout.keyboardOpen]);
  const closeDrawer = mobileLayout.closeDrawer;
  useEffect(() => {
    if (active) return;
    setActionsOpen(false);
    setChangesOpen(false);
    setTranscriptSession(null);
    setSelectionSessionId(null);
    setTerminalStatus(null);
  }, [active]);

  const releaseComposerFocus = () => {
    const editor = document.activeElement;
    if (
      editor instanceof HTMLTextAreaElement &&
      editor.classList.contains("mobile-agent-composer-input") &&
      mobileLayout.pageRef.current?.contains(editor)
    ) {
      editor.blur();
    }
  };

  const openSession = (session: AgentSessionRecord) => {
    mobileLayout.closeDrawer();
    setActionsOpen(false);
    setSessionFilesOpen(false);
    setSelectionSessionId(null);
    if (session.id !== sessionId) setTerminalStatus(null);
    setSelectedSessionId(session.id);
    onSwitchSession(session.id);
    setView("session");
    releaseComposerFocus();
  };

  const navigate = (destination: MobileWorkbenchView) => {
    if (destination !== "session" || sessionFilesOpen) setTerminalStatus(null);
    mobileLayout.closeDrawer();
    setActionsOpen(false);
    setSessionFilesOpen(false);
    setSelectionSessionId(null);
    setView(destination);
  };

  const sessionList = () => (
    <MobileSessionSwitcher
      activeSession={activeSession}
      actions={sessionGroupActions}
      getStatusLabel={getMobileSessionStateLabel}
      isLoading={isLoading}
      syncError={sessionGroupsSyncError}
      search={sessionSearch}
      onSearchChange={setSessionSearch}
      onSelectSession={openSession}
      sessions={sessionPickerSortedSessions}
      sessionGroups={sessionGroups}
    />
  );

  return (
    <main
      className="mobile-workbench-page phone-terminal-page"
      lang="zh-CN"
      data-keyboard-open={mobileLayout.keyboardOpen || undefined}
      ref={mobileLayout.pageRef}
      style={
        {
          "--phone-segment-left": frame ? `${frame.left}px` : "0px",
          "--phone-segment-top": frame ? `${frame.top}px` : "0px",
          "--phone-segment-width": frame ? `${frame.width}px` : "100%",
          "--phone-segment-bottom": frame ? `${frame.bottom}px` : "100vh",
          "--phone-terminal-segment-left": mobileLayout.layout.terminal
            ? `${mobileLayout.layout.terminal.left}px`
            : "0px",
          "--phone-terminal-segment-width": mobileLayout.layout.terminal
            ? `${mobileLayout.layout.terminal.width}px`
            : "100%",
          "--phone-sidebar-width": `${mobileLayout.layout.sidebarWidth}px`,
          "--phone-hinge-gap": `${mobileLayout.layout.gap}px`,
        } as React.CSSProperties
      }
    >
      <div
        className="phone-terminal-layout"
        data-docked={docked || undefined}
        data-segment={Boolean(frame) || undefined}
      >
        {docked && (
          <aside aria-label="会话" className="phone-terminal-sidebar">
            <div className="phone-terminal-panel-header">
              {modeNavigation ?? <strong>会话</strong>}
              <button
                aria-controls="mobile-session-picker-list"
                aria-expanded="true"
                aria-label="收起会话列表"
                className="phone-terminal-icon"
                onClick={toggleSidebar}
                ref={collapseSidebarButton}
                type="button"
              >
                <PanelLeftClose size={20} aria-hidden />
              </button>
            </div>
            {sessionList()}
          </aside>
        )}
        <div className="phone-terminal-main">
          {!sessionFilesOpen && (
            <header className="phone-terminal-chrome">
              <div className="phone-terminal-header">
                {terminalVisible && !docked && (
                  <button
                    aria-controls={
                      sidebarVisible ? "mobile-session-picker-list" : undefined
                    }
                    aria-expanded={sidebarVisible}
                    aria-label="打开会话列表"
                    className="phone-terminal-icon phone-terminal-open-sidebar"
                    onClick={toggleSidebar}
                    ref={openSidebarButton}
                    type="button"
                  >
                    <Menu size={20} aria-hidden />
                  </button>
                )}
                {!terminalVisible && (
                  <>
                    <button
                      className="phone-terminal-back"
                      type="button"
                      onClick={() => navigate("session")}
                    >
                      返回终端
                    </button>
                    {modeNavigation}
                  </>
                )}
                {terminalVisible && activeSession && (
                  <div className="phone-terminal-context">
                    {docked && <Terminal size={17} aria-hidden />}
                    <div className="phone-terminal-identity">
                      <strong title={activeSession.displayName}>
                        {activeSession.displayName}
                      </strong>
                      <span
                        className="phone-terminal-status"
                        data-phase={phase}
                        data-state={
                          activeSession.hasUnreadCompletion
                            ? "review"
                            : activeSession.interactionState
                        }
                      >
                        {phase === "reconnecting"
                          ? "重连中"
                          : getMobileSessionStateLabel(activeSession)}
                      </span>
                    </div>
                    {tmux && (
                      <button
                        aria-label="通过触控操作 tmux"
                        aria-pressed={touchControlsTmux}
                        className="phone-terminal-touch-mode"
                        onClick={() => {
                          if (!sessionId) return;
                          setTouchError(null);
                          setTouchHistorySessionId(
                            touchControlsTmux ? sessionId : null,
                          );
                          if (!touchControlsTmux) noteInput(sessionId);
                        }}
                        title={
                          touchControlsTmux
                            ? "切到终端历史滚动"
                            : "切到 tmux 点击和滚动"
                        }
                        type="button"
                      >
                        {touchControlsTmux ? (
                          <Hand size={15} aria-hidden />
                        ) : (
                          <History size={15} aria-hidden />
                        )}
                        {touchControlsTmux ? "操作 tmux" : "翻看历史"}
                      </button>
                    )}
                  </div>
                )}
                <button
                  aria-label="更多操作"
                  className="phone-terminal-icon phone-terminal-more"
                  onClick={(event) => {
                    event.currentTarget.focus({ preventScroll: true });
                    setActionsOpen(true);
                  }}
                  type="button"
                >
                  <Ellipsis size={21} aria-hidden />
                </button>
              </div>
            </header>
          )}

          <section
            className={`mobile-workbench-content${view === "session" ? " mobile-workbench-content--session" : ""}${terminalVisible ? " phone-terminal-content" : ""}`}
          >
            {view === "board" && (
              <div className="mobile-workspace-view">
                <div className="mobile-view-heading">
                  <div>
                    <h1>手机工作区</h1>
                  </div>
                  <strong>{visibleSessions.length} 个会话</strong>
                </div>
                {isLoading ? (
                  <div className="mobile-workbench-empty">正在加载会话...</div>
                ) : attentionSortedSessions.length === 0 ? (
                  <div className="mobile-workbench-empty">
                    暂无会话，请到电脑端新建或接入会话。
                  </div>
                ) : (
                  attentionGroups.map((group) => {
                    const groupSessions = attentionSortedSessions.filter(
                      (session) => getAttentionGroup(session) === group.id,
                    );
                    if (groupSessions.length === 0) return null;
                    return (
                      <MobileAttentionGroupSection
                        collapsed={collapsedAttentionGroups.has(group.id)}
                        group={group}
                        key={group.id}
                        onOpenSession={openSession}
                        onToggle={() =>
                          setCollapsedAttentionGroups((current) => {
                            const next = new Set(current);
                            if (next.has(group.id)) {
                              next.delete(group.id);
                            } else {
                              next.add(group.id);
                            }
                            return next;
                          })
                        }
                        sessions={groupSessions}
                      />
                    );
                  })
                )}
              </div>
            )}

            {view === "activity" && (
              <div className="mobile-workspace-view">
                <div className="mobile-view-heading">
                  <div>
                    <h1>最近活动</h1>
                  </div>
                </div>
                <div className="mobile-activity-list">
                  {activitySortedSessions.map((session) => (
                    <button
                      className="mobile-activity-item"
                      key={session.id}
                      onClick={() => openSession(session)}
                      type="button"
                    >
                      <span
                        className={`mobile-activity-dot mobile-activity-dot--${getAttentionGroup(session)}`}
                      />
                      <span>
                        <strong>{session.displayName}</strong>
                        <small>{getMobileSessionSummary(session)}</small>
                      </span>
                      <time>{formatActivityTime(session)}</time>
                    </button>
                  ))}
                  {!isLoading && activitySortedSessions.length === 0 && (
                    <div className="mobile-workbench-empty">暂无活动。</div>
                  )}
                </div>
              </div>
            )}

            {view === "projects" && (
              <div className="mobile-workspace-view">
                {fileBrowserSession ? (
                  <MobileFileBrowser
                    onBack={() => setFileBrowserSessionId(null)}
                    session={fileBrowserSession}
                  />
                ) : (
                  <>
                    <div className="mobile-view-heading">
                      <div>
                        <h1>项目与文件</h1>
                      </div>
                    </div>
                    <div className="mobile-project-list">
                      {projectGroups.map(([project, projectSessions]) => (
                        <section className="mobile-project-card" key={project}>
                          <header>
                            <div>
                              <strong>
                                {projectSessions[0]?.projectName ??
                                  projectSessions[0]?.repositoryRoot ??
                                  projectSessions[0]?.workingDirectory ??
                                  "未归属项目"}
                              </strong>
                              <span>
                                {shortenPath(
                                  projectSessions[0]?.workingDirectory,
                                )}
                              </span>
                            </div>
                            <div className="mobile-project-card-controls">
                              <span>{projectSessions.length} 个会话</span>
                              <button
                                onClick={() =>
                                  setFileBrowserSessionId(
                                    projectSessions[0]!.id,
                                  )
                                }
                                type="button"
                              >
                                浏览文件
                              </button>
                            </div>
                          </header>
                          {projectSessions.map((session) => (
                            <button
                              key={session.id}
                              onClick={() => openSession(session)}
                              type="button"
                            >
                              <span>{session.displayName}</span>
                              <small>
                                {stateLabels[session.interactionState]}
                              </small>
                            </button>
                          ))}
                        </section>
                      ))}
                      {!isLoading && projectGroups.length === 0 && (
                        <div className="mobile-workbench-empty">
                          暂无项目或文件入口。
                        </div>
                      )}
                    </div>
                  </>
                )}
              </div>
            )}

            {view === "session" && (
              <div className="mobile-session-view">
                {sessionFilesOpen && activeSession ? (
                  <MobileFileBrowser
                    backLabel="返回终端"
                    onBack={() => setSessionFilesOpen(false)}
                    session={activeSession}
                  />
                ) : (
                  <>
                    <section className="mobile-terminal-surface">
                      <div className="mobile-terminal-frame">
                        {isLoading ? (
                          <div className="grid-empty">
                            <p>正在加载...</p>
                          </div>
                        ) : activeSession ? (
                          <Suspense
                            fallback={
                              <div className="grid-empty">
                                <p>正在加载终端...</p>
                              </div>
                            }
                          >
                            <LazyNarrowTerminalView
                              key={activeSession.id}
                              agentSessionId={activeSession.id}
                              fontSize={terminalFontSize}
                              inputEnabled={false}
                              interactive
                              suspended={!active}
                              mobileTouchMode
                              mobileTmuxTouch={
                                touchControlsTmux &&
                                writable &&
                                !terminalInput.draft.delivery
                              }
                              onMobileTerminalTouch={() => {
                                // Some mobile browsers keep the editor focused
                                // after dismissing the system keyboard.
                                if (!mobileLayout.keyboardOpen) {
                                  releaseComposerFocus();
                                }
                              }}
                              onMobileMouseInput={(input, pressesButton) => {
                                const id = activeSession.id;
                                terminalInput.sendPointer(
                                  input,
                                  pressesButton,
                                  (message) =>
                                    setTouchError(
                                      message ? { sessionId: id, message } : null,
                                    ),
                                );
                              }}
                              mobileCopyMode={
                                selectionSessionId === activeSession.id
                              }
                              onEndMobileCopy={() =>
                                setSelectionSessionId((current) =>
                                  current === activeSession.id ? null : current,
                                )
                              }
                              onConnectionPhaseChange={updateTerminalPhase}
                              mobileReadingOffsets={scrollOffsets.current}
                              scrollToBottomRequest={
                                inputActivity?.sessionId === activeSession.id
                                  ? inputActivity.revision
                                  : 0
                              }
                              onFontSizeChange={onTerminalFontSizeChange}
                              tmuxMouseReporting={Boolean(
                                activeSession.transportRef?.tmuxSession,
                              )}
                            />
                          </Suspense>
                        ) : (
                          <div className="grid-empty">
                            <p>没有可用会话</p>
                            {!sidebarVisible && (
                              <button
                                className="phone-terminal-back"
                                onClick={() => openSidebarButton.current?.click()}
                                type="button"
                              >
                                查看会话列表
                              </button>
                            )}
                          </div>
                        )}
                        {touchError && touchError.sessionId === sessionId && (
                          <p
                            className="phone-terminal-shortcut-error phone-terminal-touch-error"
                            role="alert"
                          >
                            {touchError.message}
                          </p>
                        )}
                      </div>
                    </section>
                    <div className="mobile-terminal-controls">
                      {activeSession && phase && phase !== "connected" && (
                        <TerminalConnectionFeedback
                          phase={phase}
                          onRetry={() => terminalStatus?.retry()}
                        />
                      )}
                      {activeSession && phase === "connected" && !writable && (
                        <p
                          className="phone-terminal-shortcut-error"
                          role="status"
                        >
                          当前终端暂不可写
                        </p>
                      )}
                      {active && activeSession && (
                        <MobileTerminalToolbar
                          key={`keys:${activeSession.id}`}
                          visible={shortcutsOpen}
                          disabled={
                            !writable || Boolean(terminalInput.draft.delivery)
                          }
                          canPaste={
                            writable &&
                            Boolean(terminalInput.draft.text) &&
                            !terminalInput.draft.delivery
                          }
                          onPaste={() => void terminalInput.send("paste")}
                          onSelectText={() =>
                            setSelectionSessionId(activeSession.id)
                          }
                          onSendInput={terminalInput.sendControl}
                        />
                      )}
                      <MobileAgentComposer
                        key={`composer:${sessionId ?? "empty"}`}
                        input={terminalInput}
                        hasSession={Boolean(activeSession)}
                        writable={writable}
                        shortcutsOpen={shortcutsOpen}
                        onToggleShortcuts={() =>
                          setKeysOverride(!shortcutsOpen)
                        }
                      />
                    </div>
                  </>
                )}
              </div>
            )}
          </section>
        </div>
      </div>

      {sidebarVisible && !docked && (
        <MobileTerminalDialog
          drawer
          title="会话"
          headerContent={modeNavigation}
          onClose={closeDrawer}
        >
          {sessionList()}
        </MobileTerminalDialog>
      )}
      {active && actionsOpen && (
        <MobileTerminalDialog
          title="更多操作"
          onClose={() => setActionsOpen(false)}
        >
          <div
            className="phone-terminal-sheet-actions"
            aria-label="当前会话操作"
            role="group"
          >
            <button
              disabled={!activeSession}
              onClick={() => {
                setActionsOpen(false);
                if (activeSession) setTranscriptSession(activeSession);
              }}
              type="button"
            >
              完整记录
            </button>
            <button
              disabled={!activeSession}
              onClick={() => {
                setActionsOpen(false);
                setChangesOpen(true);
              }}
              type="button"
            >
              变更
            </button>
            <button
              disabled={!activeSession}
              onClick={() => {
                navigate("session");
                setTerminalStatus(null);
                setSessionFilesOpen(true);
              }}
              type="button"
            >
              文件
            </button>
          </div>
          <nav
            className="phone-terminal-sheet-actions"
            aria-label="手机端主导航"
          >
            <button onClick={() => navigate("session")} type="button">
              当前会话
            </button>
            <button onClick={() => navigate("board")} type="button">
              看板
            </button>
            <button onClick={() => navigate("activity")} type="button">
              活动
            </button>
            <button onClick={() => navigate("projects")} type="button">
              项目/文件
            </button>
            <a href="/?mode=terminal&desktop=1">
              {showBrand ? "电脑端 Coding Kanban" : "电脑端"}
            </a>
            {onToggleAgentCompletionNotifications && (
              <button
                aria-pressed={agentCompletionNotificationsEnabled}
                data-testid="mobile-agent-completion-notification-toggle"
                disabled={notificationUnsupported || notificationDenied}
                onClick={onToggleAgentCompletionNotifications}
                type="button"
              >
                {notificationStatusLabel}
              </button>
            )}
          </nav>
          {tmux && (
            <details className="phone-terminal-touch-help">
              <summary>tmux 触控说明</summary>
              <ul>
                <li>点窗格或底部窗口名切换目标。</li>
                <li>单指上下滑动滚屏，按住分隔线再拖动可调整窗格。</li>
                <li>点「操作 tmux」可切到「翻看历史」。双指捏合调整字号。</li>
              </ul>
            </details>
          )}
        </MobileTerminalDialog>
      )}

      {active && changesOpen && activeSession && (
        <div className="mobile-changes-overlay">
          <ChangesPanel
            compact
            session={activeSession}
            onClose={() => setChangesOpen(false)}
          />
        </div>
      )}
      {active && transcriptSession && (
        <AgentTranscriptDialog
          key={transcriptSession.id}
          agentSessionId={transcriptSession.id}
          displayName={transcriptSession.displayName}
          onClose={() => setTranscriptSession(null)}
          terminalFontSize={terminalFontSize}
          useLightweightTerminalPreview={useLightweightTerminalPreview}
        />
      )}
    </main>
  );
}
