import { ChevronDown, Ellipsis, FolderInput, Plus, Search } from "lucide-react";
import { useId, useLayoutEffect, useRef, useState } from "react";
import type { AgentSessionRecord } from "@agent-orchestrator/shared";
import {
  getSessionGroupId,
  groupSessions,
  isSessionGroupCollapsed,
  UNGROUPED_SESSION_GROUP_ID,
  type SessionGroup,
  type SessionGroupState,
} from "../lib/session-groups";

export interface MobileSessionGroupActions {
  saveName: (name: string, groupId?: string) => string | undefined;
  remove: (groupId: string) => void;
  move: (sessionId: string, groupId: string | null) => void;
  toggle: (groupId: string) => void;
}

type GroupEditor =
  | { type: "name"; group?: SessionGroup }
  | { type: "actions" | "delete"; group: SessionGroup }
  | { type: "move"; session: AgentSessionRecord };

export function MobileSessionSwitcher({
  activeSession,
  actions,
  getStatusLabel,
  isLoading,
  onSearchChange,
  onSelectSession,
  search,
  sessions,
  sessionGroups,
  syncError,
}: {
  activeSession?: AgentSessionRecord;
  actions?: MobileSessionGroupActions;
  getStatusLabel: (session: AgentSessionRecord) => string;
  isLoading?: boolean;
  onSearchChange: (search: string) => void;
  onSelectSession: (session: AgentSessionRecord) => void;
  search: string;
  sessions: AgentSessionRecord[];
  sessionGroups: SessionGroupState;
  syncError?: string | null;
}) {
  const [editor, setEditor] = useState<GroupEditor | null>(null);
  const [error, setError] = useState("");
  const createButton = useRef<HTMLButtonElement>(null);
  const editorRef = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const groupContentId = useId();
  const query = search.trim().toLocaleLowerCase();
  const groups = groupSessions(sessions, sessionGroups);

  const beginEdit = (next: GroupEditor, source?: HTMLButtonElement) => {
    if (source) trigger.current = source;
    setError("");
    setEditor(next);
  };
  const closeEditor = () => {
    setEditor(null);
    const previous = trigger.current;
    if (previous?.isConnected) previous.focus({ preventScroll: true });
    else createButton.current?.focus({ preventScroll: true });
  };

  useLayoutEffect(() => {
    editorRef.current?.scrollIntoView({ block: "nearest" });
    editorRef.current
      ?.querySelector<HTMLElement>("input, select, button")
      ?.focus({ preventScroll: true });
  }, [editor]);

  return (
    <nav
      aria-label="选择终端会话"
      className="phone-terminal-session-list"
      id="mobile-session-picker-list"
      onKeyDown={(event) => {
        if (editor && event.key === "Escape") {
          event.preventDefault();
          event.stopPropagation();
          closeEditor();
        }
      }}
    >
      <div className="phone-terminal-list-tools">
        <label className="phone-terminal-search">
          <Search size={16} aria-hidden />
          <input
            aria-label="搜索终端会话"
            onChange={(event) => onSearchChange(event.target.value)}
            placeholder="搜索会话"
            type="search"
            value={search}
          />
        </label>
        {actions && (
          <button
            aria-label="新建分组"
            className="phone-terminal-icon phone-terminal-create-group"
            onClick={(event) =>
              beginEdit({ type: "name" }, event.currentTarget)
            }
            title="新建分组"
            type="button"
            ref={createButton}
          >
            <Plus size={19} aria-hidden />
            <span>分组</span>
          </button>
        )}
      </div>
      {syncError && (
        <p className="phone-terminal-group-error" role="status">
          {syncError}
        </p>
      )}
      {editor && actions && (
        <div
          className="phone-terminal-group-editor"
          ref={editorRef}
          role="group"
          aria-label="会话分组操作"
        >
          {editor.type === "name" && (
            <form
              onSubmit={(event) => {
                event.preventDefault();
                const name = String(
                  new FormData(event.currentTarget).get("groupName") ?? "",
                );
                const issue = actions.saveName(name, editor.group?.id);
                if (issue) return setError(issue);
                if (!editor.group) onSearchChange("");
                closeEditor();
              }}
            >
              <label>
                分组名称
                <input
                  name="groupName"
                  defaultValue={editor.group?.name}
                  maxLength={256}
                  required
                />
              </label>
              <button type="submit">保存分组</button>
            </form>
          )}
          {editor.type === "actions" && (
            <>
              <strong>{editor.group.name}</strong>
              <button
                type="button"
                onClick={() => beginEdit({ type: "name", group: editor.group })}
              >
                重命名
              </button>
              <button
                type="button"
                onClick={() =>
                  beginEdit({ type: "delete", group: editor.group })
                }
              >
                删除分组
              </button>
            </>
          )}
          {editor.type === "delete" && (
            <>
              <p>删除「{editor.group.name}」后，组内会话将回到未分组。</p>
              <button
                type="button"
                onClick={() => {
                  actions.remove(editor.group.id);
                  trigger.current = null;
                  closeEditor();
                }}
              >
                确认删除分组
              </button>
            </>
          )}
          {editor.type === "move" && (
            <form
              onSubmit={(event) => {
                event.preventDefault();
                const groupId = String(
                  new FormData(event.currentTarget).get("groupId") ?? "",
                );
                actions.move(
                  editor.session.id,
                  groupId === UNGROUPED_SESSION_GROUP_ID ? null : groupId,
                );
                trigger.current = null;
                closeEditor();
              }}
            >
              <label>
                目标分组
                <select
                  name="groupId"
                  defaultValue={getSessionGroupId(
                    editor.session,
                    sessionGroups,
                  )}
                >
                  <option value={UNGROUPED_SESSION_GROUP_ID}>未分组</option>
                  {sessionGroups.groups.map((group) => (
                    <option key={group.id} value={group.id}>
                      {group.name}
                    </option>
                  ))}
                </select>
              </label>
              <button type="submit">移动会话</button>
            </form>
          )}
          {error && (
            <p className="phone-terminal-group-error" role="alert">
              {error}
            </p>
          )}
          <button type="button" onClick={closeEditor}>
            取消
          </button>
        </div>
      )}
      <div className="phone-terminal-session-scroll">
        {groups.length === 0 && (
          <p className="phone-terminal-list-empty">
            {isLoading ? "正在加载会话…" : "暂无会话"}
          </p>
        )}
        {query &&
          groups.length > 0 &&
          !groups.some(
            (group) =>
              group.name.toLocaleLowerCase().includes(query) ||
              group.sessions.some((session) => matchesSession(session, query)),
          ) && (
            <p className="phone-terminal-list-empty" role="status">
              没有匹配的会话或分组
            </p>
          )}
        {groups.map((group, index) => {
          const groupMatch =
            query && group.name.toLocaleLowerCase().includes(query);
          const matches =
            !query || groupMatch
              ? group.sessions
              : group.sessions.filter((session) =>
                  matchesSession(session, query),
                );
          if (query && !groupMatch && matches.length === 0) return null;
          const collapsed =
            !query &&
            isSessionGroupCollapsed(sessionGroups, group.id, "mobile-terminal");
          const contentId = `${groupContentId}-${index}`;
          return (
            <section
              aria-label={group.name}
              className="phone-terminal-session-group"
              key={group.id}
            >
              <div className="phone-terminal-group-header">
                <button
                  aria-controls={contentId}
                  aria-expanded={!collapsed}
                  className="phone-terminal-group-toggle"
                  disabled={!actions || Boolean(query)}
                  onClick={() => actions?.toggle(group.id)}
                  type="button"
                >
                  <ChevronDown size={15} aria-hidden />
                  <span className="phone-terminal-group-name">
                    {group.name}
                  </span>
                  <span className="phone-terminal-group-count">
                    {matches.length}
                  </span>
                </button>
                {actions && group.id !== UNGROUPED_SESSION_GROUP_ID && (
                  <button
                    aria-label={`管理 ${group.name} 分组`}
                    className="phone-terminal-icon"
                    onClick={(event) =>
                      beginEdit({ type: "actions", group }, event.currentTarget)
                    }
                    type="button"
                  >
                    <Ellipsis size={18} aria-hidden />
                  </button>
                )}
              </div>
              <div hidden={collapsed} id={contentId}>
                {matches.length === 0 && (
                  <p className="phone-terminal-list-empty">此分组暂无会话</p>
                )}
                {matches.map((session) => (
                  <div className="phone-terminal-session-row" key={session.id}>
                    <button
                      aria-current={
                        session.id === activeSession?.id || undefined
                      }
                      className="phone-terminal-session-entry"
                      onClick={() => onSelectSession(session)}
                      title={session.displayName}
                      type="button"
                    >
                      <span>{session.displayName}</span>
                      <small
                        className="phone-terminal-status"
                        data-state={
                          session.hasUnreadCompletion
                            ? "review"
                            : session.interactionState
                        }
                      >
                        {getStatusLabel(session)}
                      </small>
                    </button>
                    {actions && sessionGroups.groups.length > 0 && (
                      <button
                        aria-label={`将 ${session.displayName} 移到分组`}
                        className="phone-terminal-icon"
                        onClick={(event) =>
                          beginEdit(
                            { type: "move", session },
                            event.currentTarget,
                          )
                        }
                        type="button"
                      >
                        <FolderInput size={17} aria-hidden />
                      </button>
                    )}
                  </div>
                ))}
              </div>
            </section>
          );
        })}
      </div>
    </nav>
  );
}

function matchesSession(session: AgentSessionRecord, query: string) {
  return [
    session.displayName,
    session.projectName,
    session.workingDirectory,
    session.transportRef?.tmuxSession,
  ].some((value) => value?.toLocaleLowerCase().includes(query));
}
