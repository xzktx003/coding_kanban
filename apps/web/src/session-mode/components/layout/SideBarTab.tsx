import { AcpSessionList } from '@session/components/acp/AcpSessionList';
import { SessionList } from '@session/components/cc/session';
import { ThreadList } from '@session/components/codex/thread/ThreadList';
import { useCCSessionManager } from '@session/hooks/useCCSessionManager';
import { SideBarProjectList } from './SideBarProjectList';
import { useMemo } from "react";
import type { SidebarCodexActivity, SidebarCodexThread } from "@session/services/sidebarCodexActivity";

type SideBarClaudeTabProps = {
  onStartNewSession: (directory: string) => void;
};

export function SideBarClaudeTab({ onStartNewSession }: SideBarClaudeTabProps) {
  const { handleSessionSelect } = useCCSessionManager();

  return (
    <SideBarProjectList
      onNewAction={onStartNewSession}
      newActionTitle={(name) => `Start new session in ${name}`}
      renderList={(directory) => (
        <SessionList directory={directory} onSelectSession={handleSessionSelect} />
      )}
    />
  );
}

type SideBarCodexTabProps = {
  onCreateNewThread: (project: string) => void;
  activity?: SidebarCodexActivity;
  projectPageDepths?: Map<string, number>;
  visible?: boolean;
};

export function SideBarCodexTab({
  onCreateNewThread,
  activity,
  projectPageDepths,
  visible,
}: SideBarCodexTabProps) {
  const byProject = useMemo(() => {
    const groups = new Map<string, SidebarCodexThread[]>();
    for (const thread of activity?.threads ?? []) {
      const group = groups.get(thread.cwd);
      if (group) group.push(thread);
      else groups.set(thread.cwd, [thread]);
    }
    return groups;
  }, [activity?.threads]);
  const loadedIds = useMemo(
    () => activity?.loadedIds ? new Set(activity.loadedIds) : undefined,
    [activity?.loadedIds],
  );
  return (
    <>
      {activity?.error && (
        <p role="status" className="px-3 pb-1 text-xs text-muted-foreground">
          运行状态等待同步
        </p>
      )}
      <SideBarProjectList
        onNewAction={onCreateNewThread}
        newActionTitle={(name) => `Start new thread in ${name}`}
        runningCount={(project) =>
          byProject.get(project)?.filter((thread) => thread.status.type === "active").length ?? 0
        }
        renderList={(project) => (
          <ThreadList
            cwd={project}
            loadedThreads={byProject.get(project)}
            loadedIds={loadedIds}
            projectPageDepths={projectPageDepths}
            visible={visible}
          />
        )}
      />
    </>
  );
}

type SideBarAcpTabProps = {
  onStartNewSession: (directory: string) => void;
};

export function SideBarAcpTab({ onStartNewSession }: SideBarAcpTabProps) {
  return (
    <SideBarProjectList
      onNewAction={onStartNewSession}
      newActionTitle={(name) => `Start new ACP session in ${name}`}
      renderList={(project) => <AcpSessionList directory={project} />}
    />
  );
}
