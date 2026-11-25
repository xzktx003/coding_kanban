import { SessionRowTitle } from "../common/SessionRowTitle";
import { useAcpStore } from "@session/stores/useAcpStore";
import { SessionAgentBadge } from "../common/SessionAgentBadge";
import { SessionStatus } from "../common/SessionStatus";
import { useSessionNameStore } from "../../stores/useSessionNameStore";
// Pinned threads/sessions across all projects, shown as a collapsible sidebar section.
import { ChevronDown, ChevronRight, Pin, PinOff } from "lucide-react";
import { useCallback, useRef, useState } from "react";
import { Button } from "@session/components/ui/button";
import { useCloseMobileSidebar } from "@session/components/ui/sidebar";
import {
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
} from "@session/components/ui/collapsible";
import { useCCSessionManager } from "@session/hooks/useCCSessionManager";
import { codexService } from "@session/services/codexService";
import { useAgentCenterStore, useLayoutStore } from "@session/stores";
import { useAgentSettingsStore } from "@session/stores/useAgentSettingsStore";
import { type PinnedItem, usePinStore } from "@session/stores/usePinStore";
import { useWorkspaceStore } from "@session/stores/useWorkspaceStore";
import { getFilename } from "@session/utils/getFilename";
import type { SidebarCodexThread } from "@session/services/sidebarCodexActivity";
import {
  isSharedSessionManagementActive,
  setSharedSessionPin,
} from "@session/services/sessionManagementClient";
import { toast } from "@session/components/ui/use-toast";

export function SideBarPinnedList({
  codexThreads,
}: { codexThreads?: readonly SidebarCodexThread[] } = {}) {
  const closeMobileSidebar = useCloseMobileSidebar();
  const names = useSessionNameStore((s) => s.names);
  const pinned = usePinStore((s) => s.pinned);
  const pending = useRef(new Set<string>());
  const [unpinning, setUnpinning] = useState(new Set<string>());
  const { setCwd } = useWorkspaceStore();
  const { setView, setActiveSidebarTab } = useLayoutStore();
  const open = useLayoutStore((s) => s.isPinnedListOpen);
  const setOpen = useLayoutStore((s) => s.setPinnedListOpen);
  const { setSelectedAgent } = useAgentSettingsStore();
  const { addAgentCard, setCurrentAgentCardId } = useAgentCenterStore();
  const { handleSessionSelect } = useCCSessionManager();
  const unpin = async (item: PinnedItem) => {
    if (!item.namespace && !isSharedSessionManagementActive()) {
      usePinStore.getState().unpin(item.id, item.kind);
      return;
    }
    const key = `${item.kind}:${item.id}`;
    if (pending.current.has(key)) return;
    pending.current.add(key);
    setUnpinning(new Set(pending.current));
    try {
      await setSharedSessionPin(item, false);
    } catch (error) {
      toast.error("取消置顶失败", {
        description: error instanceof Error ? error.message : String(error),
      });
    } finally {
      pending.current.delete(key);
      setUnpinning(new Set(pending.current));
    }
  };

  const handleOpen = useCallback(
    async (item: PinnedItem) => {
      setCwd(item.cwd);
      addAgentCard({
        kind: item.kind,
        id: item.id,
        preview: item.title,
        cwd: item.cwd,
      });
      setCurrentAgentCardId(item.id, item.kind);
      useAcpStore.getState().setActive(false);
      setSelectedAgent(item.kind);
      setActiveSidebarTab(item.kind);
      setView("agent");
      closeMobileSidebar();
      if (item.kind === "codex") {
        await codexService.setCurrentThread(item.id);
      } else {
        await handleSessionSelect(item.id, item.cwd);
      }
    },
    [
      addAgentCard,
      closeMobileSidebar,
      handleSessionSelect,
      setActiveSidebarTab,
      setCurrentAgentCardId,
      setCwd,
      setSelectedAgent,
      setView,
    ],
  );

  if (pinned.length === 0) return null;

  return (
    <Collapsible open={open} onOpenChange={setOpen}>
      <CollapsibleTrigger className="flex w-full items-center gap-2 rounded-md px-2.5 py-1.5 text-sm hover:bg-accent/50">
        <Pin className="h-4 w-4" />
        <span className="flex-1 text-left">置顶会话</span>
        {open ? (
          <ChevronDown className="h-3.5 w-3.5" />
        ) : (
          <ChevronRight className="h-3.5 w-3.5" />
        )}
      </CollapsibleTrigger>
      <CollapsibleContent>
        {pinned.map((item) => (
          <div
            key={`${item.kind}:${item.id}`}
            role="button"
            tabIndex={0}
            onClick={() => void handleOpen(item)}
            onKeyDown={(event) => {
              if (event.target !== event.currentTarget) return;
              if (event.key === "Enter" || event.key === " ") {
                event.preventDefault();
                void handleOpen(item);
              }
            }}
            title={`${names[`${item.kind}:${item.id}`] ?? item.title}\n${item.cwd}`}
            className="group/session-row session-nav-row flex w-full items-center gap-2 rounded-md px-2.5 py-1 text-left hover:bg-accent/50"
          >
            <div className="session-nav-title">
              <SessionAgentBadge kind={item.kind} />
              <SessionRowTitle title={names[`${item.kind}:${item.id}`] ?? (item.title || "Untitled")} detail={item.cwd} />
              <SessionStatus
                kind={item.kind}
                id={item.id}
                listedCodexStatus={item.kind === "codex"
                  ? codexThreads?.find((thread) => thread.id === item.id && thread.cwd === item.cwd)?.status
                  : undefined}
                compact
              />
            </div>
            <div className="session-nav-meta">
              <span className="session-pinned-project shrink-0 text-[10px] text-muted-foreground group-hover/session-row:hidden group-focus-within/session-row:hidden">
                {getFilename(item.cwd)}
              </span>
              <Button
                variant="ghost"
                size="icon-xs"
                title="取消置顶"
                aria-label={`取消置顶${names[`${item.kind}:${item.id}`] ?? item.title}`}
                className="session-row-menu"
                disabled={unpinning.has(`${item.kind}:${item.id}`)}
                onClick={(e) => {
                  e.stopPropagation();
                  void unpin(item);
                }}
              >
                <PinOff />
              </Button>
            </div>
          </div>
        ))}
      </CollapsibleContent>
    </Collapsible>
  );
}
