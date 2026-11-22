import {
  SessionIdentityTitle,
  SessionProjectLabel,
  useSessionProject,
} from "./SessionIdentity";
import {
  memo,
  useCallback,
  useEffect,
  useRef,
  useState,
  type KeyboardEvent,
} from "react";
import { Copy, LocateFixed, MoreHorizontal, Plus, X } from "lucide-react";
import { useCodexStore } from "@session/components/codex/stores";
import { useSessionTabActions } from "@session/hooks/useSessionTabs";
import {
  agentCardKey,
  selectedAgentCard,
  useAgentCenterStore,
  type AgentCenterCard,
} from "@session/stores/useAgentCenterStore";
import {
  useSessionNameStore,
  useSessionName,
} from "@session/stores/useSessionNameStore";
import { NewAgentButton } from "../common/NewAgentButton";
import { RenameSessionButton } from "../common/RenameSessionButton";
import { SessionStatus } from "../common/SessionStatus";
import {
  splitGroups,
  useSessionSplitStore,
} from "@session/stores/useSessionSplitStore";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "../ui/dropdown-menu";
import {
  ContextMenu,
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuLabel,
  ContextMenuSeparator,
  ContextMenuTrigger,
} from "../ui/context-menu";
import { FollowedSessionsMenu } from "./FollowedSessionsMenu";
import {
  sessionTabDrag,
  sessionDragKey,
  sessionDragCard,
  sessionDropTarget,
  placeSessionDrag,
  SESSION_TAB_MIME,
} from "./sessionTabDrag";
import { createSessionTabInsertionMarker } from "./sessionTabPreview";
import { toast } from "sonner";
import { writeNativeMarkdownClipboard } from "../codex/presentation/nativeMarkdownClipboard";

type BatchClose = "left" | "right" | "others" | "all";
function batchCloseItems(index: number, count: number) {
  return [
    { action: "left" as const, label: "关闭左侧标签", disabled: index === 0 },
    {
      action: "right" as const,
      label: "关闭右侧标签",
      disabled: index === count - 1,
    },
    { action: "others" as const, label: "关闭其他标签", disabled: count <= 1 },
    {
      action: "all" as const,
      label: "关闭此组所有标签",
      disabled: count === 0,
    },
  ];
}

const SessionTab = memo(function SessionTab({
  card,
  selected,
  tabbable,
  onSelect,
  onClose,
  onBatchClose,
  onKeyDown,
  draggableProject,
  index,
  count,
}: {
  card: AgentCenterCard;
  selected: boolean;
  tabbable: boolean;
  onSelect: (card: AgentCenterCard) => void;
  onClose: (card: AgentCenterCard) => void;
  onBatchClose: (card: AgentCenterCard, action: BatchClose) => void;
  onKeyDown: (
    event: KeyboardEvent<HTMLButtonElement>,
    card: AgentCenterCard,
    index: number,
  ) => void;
  draggableProject: boolean;
  index: number;
  count: number;
}) {
  const project = useSessionProject(card);
  const renameRef = useRef<HTMLSpanElement>(null);
  const [windowAction, setWindowAction] = useState<
    | typeof import("@session/services/openSessionWindow").openSessionWindow
    | null
  >(null);
  const [tabMenuOpen, setTabMenuOpen] = useState(false);
  const menuTouch = useRef<{ pointerId: number; x: number; y: number } | null>(
    null,
  );
  useEffect(() => {
    if (!selected) {
      setTabMenuOpen(false);
      menuTouch.current = null;
      return;
    }
    const clearTouch = () => {
      menuTouch.current = null;
    };
    const onVisibilityChange = () => {
      if (document.hidden) clearTouch();
    };
    window.addEventListener("blur", clearTouch);
    document.addEventListener("visibilitychange", onVisibilityChange);
    return () => {
      window.removeEventListener("blur", clearTouch);
      document.removeEventListener("visibilitychange", onVisibilityChange);
    };
  }, [selected]);
  const changeTabMenuOpen = (open: boolean) => {
    setTabMenuOpen(open);
    if (open && !windowAction)
      void import("@session/services/openSessionWindow").then(
        (module) => setWindowAction(() => module.openSessionWindow),
        () => toast.error("新窗口入口未能加载，请关闭菜单后重试。"),
      );
  };
  const groupTree = useSessionSplitStore((s) => (selected ? s.tree : null));
  const groups = groupTree ? splitGroups(groupTree) : [];
  const threads = useCodexStore((s) => s.threads);
  const names = useSessionNameStore((s) => s.names);
  const cards = useAgentCenterStore((s) => s.cards);
  const nativeTitle =
    card.kind === "codex"
      ? (() => {
          const thread = threads.find((t) => t.id === card.id);
          return thread?.name || thread?.preview;
        })()
      : undefined;
  const title = useSessionName(
    card.kind,
    card.id,
    nativeTitle || card.preview || card.id.slice(0, 12),
    nativeTitle || undefined,
  );
  const duplicate = cards.some((other) => {
    if (other.cwd === card.cwd || agentCardKey(other) === agentCardKey(card))
      return false;
    const native =
      other.kind === "codex"
        ? threads.find((t) => t.id === other.id)
        : undefined;
    return (
      (names[agentCardKey(other)] ??
        native?.name ??
        native?.preview ??
        other.preview ??
        other.id.slice(0, 12)) === title
    );
  });
  const projectPath = project.path;
  return (
    <>
      <button
        type="button"
        role="tab"
        aria-label={duplicate ? `${title} · ${project.label}` : title}
        aria-describedby={`tab-project-${agentCardKey(card)}`}
        aria-selected={selected}
        tabIndex={tabbable ? 0 : -1}
        className="session-tab-select"
        data-tab-key={agentCardKey(card)}
        title={`${card.kind === "codex" ? "Codex" : "Claude"} · ${title}\n${card.cwd ?? ""}\n拖动到正文边缘分屏；拖到标签排序；Alt+Shift+左右键移动标签`}
        onClick={(event) => {
          // Control-click is a context-menu gesture on macOS, not a selection.
          if (event.ctrlKey) {
            event.stopPropagation();
            return;
          }
          event.currentTarget.focus();
          onSelect(card);
        }}
        onKeyDown={(event) => onKeyDown(event, card, index)}
      >
        <SessionIdentityTitle kind={card.kind} title={title} />
        <SessionStatus kind={card.kind} id={card.id} compact />
      </button>
      <SessionProjectLabel
        card={card}
        id={`tab-project-${agentCardKey(card)}`}
        draggableTab={draggableProject}
      />
      <span className="session-tab-actions" ref={renameRef}>
        <RenameSessionButton kind={card.kind} id={card.id} title={title} />
        <button
          type="button"
          className="session-tab-close"
          title="关闭标签，后台任务继续运行"
          aria-label={`关闭标签：${title}`}
          onClick={() => onClose(card)}
        >
          <X size={13} />
        </button>
      </span>
      {selected && (
        <DropdownMenu open={tabMenuOpen} onOpenChange={changeTabMenuOpen}>
          <DropdownMenuTrigger asChild>
            <button
              type="button"
              className="session-tab-mobile-menu"
              aria-label={`标签操作：${title}`}
              onPointerDown={(event) => {
                if (event.pointerType !== "touch") {
                  menuTouch.current = null;
                  return;
                }
                // Radix normally opens on pointerdown. Defer touch until a
                // completed tap so a swipe can still scroll the tab strip.
                event.preventDefault();
                event.stopPropagation();
                menuTouch.current = event.isPrimary
                  ? {
                      pointerId: event.pointerId,
                      x: event.clientX,
                      y: event.clientY,
                    }
                  : null;
              }}
              onPointerMove={(event) => {
                const start = menuTouch.current;
                if (
                  start?.pointerId === event.pointerId &&
                  Math.hypot(event.clientX - start.x, event.clientY - start.y) >
                    8
                )
                  menuTouch.current = null;
              }}
              onPointerCancel={() => {
                menuTouch.current = null;
              }}
              onPointerUp={(event) => {
                const start = menuTouch.current;
                if (!start || start.pointerId !== event.pointerId) return;
                menuTouch.current = null;
                const bounds = event.currentTarget.getBoundingClientRect();
                if (
                  Math.hypot(
                    event.clientX - start.x,
                    event.clientY - start.y,
                  ) <= 8 &&
                  event.clientX >= bounds.left &&
                  event.clientX <= bounds.right &&
                  event.clientY >= bounds.top &&
                  event.clientY <= bounds.bottom
                )
                  changeTabMenuOpen(!tabMenuOpen);
              }}
              onContextMenu={(event) => {
                const pointerType = (event.nativeEvent as PointerEvent)
                  .pointerType;
                if (pointerType && pointerType !== "touch") {
                  menuTouch.current = null;
                  return;
                }
                if (!menuTouch.current) return;
                menuTouch.current = null;
                event.preventDefault();
                event.stopPropagation();
              }}
            >
              <MoreHorizontal size={16} />
            </button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end" className="session-tab-project-menu">
            <DropdownMenuLabel className="session-project-full-path">
              {projectPath || "项目未知：这条会话尚无项目目录，请先确认项目。"}
            </DropdownMenuLabel>
            {projectPath && (
              <>
                <DropdownMenuItem
                  onSelect={() => {
                    window.dispatchEvent(new Event("session-open-projects"));
                    requestAnimationFrame(() =>
                      window.dispatchEvent(
                        new CustomEvent("session-reveal-project", {
                          detail: project.projectPath || projectPath,
                        }),
                      ),
                    );
                  }}
                >
                  <LocateFixed size={14} />
                  在侧栏定位项目
                </DropdownMenuItem>
                <DropdownMenuItem
                  onSelect={() => {
                    if (!projectPath) return;
                    void writeNativeMarkdownClipboard(projectPath).catch(() =>
                      toast.error("复制失败，请从项目详情中重试。"),
                    );
                  }}
                >
                  <Copy size={14} />
                  复制项目路径
                </DropdownMenuItem>
              </>
            )}
            <DropdownMenuItem
              disabled={!windowAction}
              onSelect={() => {
                try {
                  windowAction?.({
                    kind: card.kind,
                    id: card.id,
                    cwd: card.worktreePath || card.cwd,
                  });
                } catch (error) {
                  toast.error(
                    error instanceof Error ? error.message : "无法打开新窗口",
                  );
                }
              }}
            >
              在新窗口打开
            </DropdownMenuItem>
            <DropdownMenuItem
              onSelect={() =>
                renameRef.current
                  ?.querySelector<HTMLButtonElement>("button")
                  ?.click()
              }
            >
              改名
            </DropdownMenuItem>
            <DropdownMenuItem onSelect={() => onClose(card)}>
              关闭标签
            </DropdownMenuItem>
            <DropdownMenuSeparator />
            {batchCloseItems(index, count).map(
              ({ action, label, disabled }) => (
                <DropdownMenuItem
                  key={action}
                  disabled={disabled}
                  onSelect={() => onBatchClose(card, action)}
                >
                  {label}
                </DropdownMenuItem>
              ),
            )}
            <DropdownMenuLabel className="session-tab-close-menu-help">
              仅关闭本组标签，后台任务继续运行
            </DropdownMenuLabel>
            {groups.length > 1 &&
              groups.map(
                (g, i) =>
                  !g.keys.includes(agentCardKey(card)) && (
                    <DropdownMenuItem
                      key={g.id}
                      onSelect={() => {
                        useSessionSplitStore
                          .getState()
                          .place(agentCardKey(card), g.id, "center");
                        onSelect(card);
                      }}
                    >
                      移动到窗口组 {i + 1}
                    </DropdownMenuItem>
                  ),
              )}
          </DropdownMenuContent>
        </DropdownMenu>
      )}
    </>
  );
});

export function SessionTabs({ groupId }: { groupId?: string } = {}) {
  const tabs = useAgentCenterStore();
  const active = selectedAgentCard(tabs);
  const layout = useSessionSplitStore();
  const ownGroup = groupId
    ? splitGroups(layout.tree).find((g) => g.id === groupId)
    : undefined;
  const visibleCards = ownGroup
    ? ownGroup.keys
        .map(
          (key) =>
            tabs.cards.find((c) => agentCardKey(c) === key) ??
            (tabs.detachedCard && agentCardKey(tabs.detachedCard) === key
              ? tabs.detachedCard
              : undefined),
        )
        .filter((c): c is AgentCenterCard => Boolean(c))
    : tabs.cards;
  const activeKey = ownGroup
    ? layout.activeGroupId === groupId && !active
      ? null
      : ownGroup.selected
    : active
      ? agentCardKey(active)
      : null;
  const { selectTab, closeTab, closeTabs } = useSessionTabActions();
  const strip = useRef<HTMLDivElement>(null);
  const dragKey = useRef<string | null>(null);
  const [dropKey, setDropKey] = useState<string | null>(null);
  const nativeMarker =
    useRef<ReturnType<typeof createSessionTabInsertionMarker>>(undefined);
  // Stable event functions read the latest group/order without changing every
  // inactive tab's props when selection or sync bookkeeping changes.
  const handlers = useRef({
    select: (_card: AgentCenterCard) => {},
    close: (_card: AgentCenterCard) => {},
    batch: (_card: AgentCenterCard, _action: BatchClose) => {},
    keyDown: (
      _event: KeyboardEvent<HTMLButtonElement>,
      _card: AgentCenterCard,
      _index: number,
    ) => {},
  });
  const selectCard = useCallback(
    (card: AgentCenterCard) => handlers.current.select(card),
    [],
  );
  const closeCard = useCallback(
    (card: AgentCenterCard) => handlers.current.close(card),
    [],
  );
  const closeBatch = useCallback(
    (card: AgentCenterCard, action: BatchClose) =>
      handlers.current.batch(card, action),
    [],
  );
  const onTabKeyDown = useCallback(
    (
      event: KeyboardEvent<HTMLButtonElement>,
      card: AgentCenterCard,
      index: number,
    ) => handlers.current.keyDown(event, card, index),
    [],
  );
  useEffect(() => {
    const clear = () => {
      nativeMarker.current?.destroy();
      nativeMarker.current = undefined;
    };
    window.addEventListener("dragend", clear);
    return () => {
      window.removeEventListener("dragend", clear);
      clear();
    };
  }, []);
  const focusTab = (key: string | null) =>
    requestAnimationFrame(() => {
      const button = Array.from(
        strip.current?.querySelectorAll<HTMLButtonElement>("[role=tab]") ?? [],
      ).find((el) => el.dataset.tabKey === key);
      if (button) button.focus();
      else if (!key)
        strip.current?.parentElement
          ?.querySelector<HTMLButtonElement>(":scope > button")
          ?.focus();
    });
  useEffect(() => {
    const selected = strip.current?.querySelector<HTMLElement>(
      "[aria-selected=true]",
    )?.parentElement;
    // Scroll only the strip; scrollIntoView would also move the surrounding workspace.
    const container = strip.current;
    if (!selected || !container) return;
    const reveal = () => {
      const bounds = selected.getBoundingClientRect(),
        parent = container.getBoundingClientRect();
      if (bounds.left < parent.left)
        container.scrollLeft -= parent.left - bounds.left;
      else if (bounds.right > parent.right)
        container.scrollLeft += bounds.right - parent.right;
    };
    reveal();
    const observer = new ResizeObserver(reveal);
    observer.observe(container);
    return () => observer.disconnect();
  }, [activeKey, tabs.cards]);

  const close = (card: AgentCenterCard) => {
    void closeTab(card);
    const next = selectedAgentCard(useAgentCenterStore.getState());
    focusTab(next ? agentCardKey(next) : null);
  };
  const keyDown = (
    event: KeyboardEvent<HTMLButtonElement>,
    card: AgentCenterCard,
    index: number,
  ) => {
    const direction =
      event.key === "ArrowLeft" ? -1 : event.key === "ArrowRight" ? 1 : 0;
    if (event.key === "Delete") {
      event.preventDefault();
      event.stopPropagation();
      close(card);
      return;
    }
    if (!direction && event.key !== "Home" && event.key !== "End") return;
    event.preventDefault();
    event.stopPropagation();
    if (event.altKey && event.shiftKey && direction) {
      const target = visibleCards[index + direction];
      if (target) {
        tabs.moveCard(card, target);
        if (groupId)
          layout.place(
            agentCardKey(card),
            groupId,
            "center",
            direction < 0 ? agentCardKey(target) : ownGroup?.keys[index + 2],
          );
      }
      focusTab(agentCardKey(card));
      return;
    }
    const target =
      visibleCards[
        event.key === "Home"
          ? 0
          : event.key === "End"
            ? visibleCards.length - 1
            : (index + direction + visibleCards.length) % visibleCards.length
      ];
    if (target) {
      void selectTab(target);
      focusTab(agentCardKey(target));
    }
  };
  handlers.current = {
    select: (card) => {
      if (groupId) useSessionSplitStore.getState().focusGroup(groupId);
      void selectTab(card);
    },
    close,
    batch: (card, action) => {
      // Re-read both membership and order when the action is chosen: another
      // page or a drag can change the visible group while the menu is open.
      const state = useAgentCenterStore.getState();
      const group = groupId
        ? splitGroups(useSessionSplitStore.getState().tree).find(
            (item) => item.id === groupId,
          )
        : undefined;
      if (groupId && !group) return;
      const available = [
        ...state.cards,
        ...(state.detachedCard ? [state.detachedCard] : []),
      ];
      const currentCards = group
        ? group.keys
            .map((key) => available.find((item) => agentCardKey(item) === key))
            .filter((item): item is AgentCenterCard => Boolean(item))
        : state.cards;
      const index = currentCards.findIndex(
        (item) => agentCardKey(item) === agentCardKey(card),
      );
      if (index < 0) return;
      const targets =
        action === "left"
          ? currentCards.slice(0, index)
          : action === "right"
            ? currentCards.slice(index + 1)
            : action === "others"
              ? currentCards.filter((_, itemIndex) => itemIndex !== index)
              : currentCards;
      void closeTabs(targets, action === "all" ? undefined : card);
      if (action === "all") {
        const next = selectedAgentCard(useAgentCenterStore.getState());
        focusTab(next ? agentCardKey(next) : null);
      }
    },
    keyDown,
  };
  return (
    <div className="session-tabs">
      <div
        className="session-tab-strip"
        role="tablist"
        aria-label="关注会话"
        ref={strip}
        onDragOver={(event) => {
          if (
            !sessionTabDrag.key &&
            !Array.from(event.dataTransfer.types ?? []).includes(
              SESSION_TAB_MIME,
            )
          )
            return;
          event.preventDefault();
          if (groupId) {
            const root = event.currentTarget.closest<HTMLElement>(
              ".session-split-workspace",
            );
            const target = root
              ? sessionDropTarget(root, event.clientX, event.clientY)
              : null;
            if (target?.strip) {
              nativeMarker.current ??= createSessionTabInsertionMarker(
                event.currentTarget,
              );
              nativeMarker.current?.show(target);
            }
          }
          const bounds = event.currentTarget.getBoundingClientRect();
          if (event.clientX < bounds.left + 28)
            event.currentTarget.scrollLeft -= 18;
          else if (event.clientX > bounds.right - 28)
            event.currentTarget.scrollLeft += 18;
        }}
        onDragLeave={(event) => {
          if (
            !(event.relatedTarget instanceof Node) ||
            !event.currentTarget.contains(event.relatedTarget)
          ) {
            nativeMarker.current?.destroy();
            nativeMarker.current = undefined;
          }
        }}
        onDrop={(event) => {
          if (!groupId) return;
          const key = sessionDragKey(event.dataTransfer);
          if (!key) return;
          event.preventDefault();
          event.stopPropagation();
          const root = event.currentTarget.closest<HTMLElement>(
            ".session-split-workspace",
          );
          const target = root
            ? sessionDropTarget(root, event.clientX, event.clientY)
            : null;
          const source = target?.strip
            ? placeSessionDrag(key, target)
            : undefined;
          if (source) void selectTab(source);
          nativeMarker.current?.destroy();
          nativeMarker.current = undefined;
          dragKey.current = null;
          sessionTabDrag.key = null;
          setDropKey(null);
        }}
      >
        {visibleCards.map((card, index) => {
          const key = agentCardKey(card);
          return (
            <ContextMenu key={key}>
              <ContextMenuTrigger asChild>
                <div
                  className="session-tab"
                  data-active={key === activeKey}
                  data-drop={key === dropKey}
                  data-session-drag-key={key}
                  draggable={!groupId || typeof PointerEvent === "undefined"}
                  onDragStart={(event) => {
                    dragKey.current = key;
                    sessionTabDrag.key = key;
                    event.dataTransfer.effectAllowed = "move";
                    event.dataTransfer.setData(SESSION_TAB_MIME, key);
                  }}
                  onDragOver={(event) => {
                    if (groupId) return;
                    if (!sessionTabDrag.key) return;
                    event.preventDefault();
                    setDropKey(key);
                  }}
                  onDrop={(event) => {
                    if (groupId) return; // The strip handles precise insertion and empty space.
                    event.preventDefault();
                    const draggedKey = sessionDragKey(event.dataTransfer);
                    const source = draggedKey
                      ? sessionDragCard(draggedKey)
                      : undefined;
                    if (source) {
                      tabs.moveCard(source, card);
                      if (groupId) {
                        layout.place(
                          agentCardKey(source),
                          groupId,
                          "center",
                          key,
                        );
                        void selectTab(source);
                      }
                    }
                    dragKey.current = null;
                    sessionTabDrag.key = null;
                    setDropKey(null);
                  }}
                  onDragEnd={() => {
                    dragKey.current = null;
                    sessionTabDrag.key = null;
                    setDropKey(null);
                  }}
                >
                  <SessionTab
                    card={card}
                    selected={key === activeKey}
                    tabbable={key === activeKey || (!activeKey && index === 0)}
                    index={index}
                    onSelect={selectCard}
                    onClose={closeCard}
                    onBatchClose={closeBatch}
                    onKeyDown={onTabKeyDown}
                    draggableProject={Boolean(groupId)}
                    count={visibleCards.length}
                  />
                </div>
              </ContextMenuTrigger>
              <ContextMenuContent className="session-tab-project-menu">
                <ContextMenuItem onSelect={() => closeCard(card)}>
                  关闭标签
                </ContextMenuItem>
                <ContextMenuSeparator />
                {batchCloseItems(index, visibleCards.length).map(
                  ({ action, label, disabled }) => (
                    <ContextMenuItem
                      key={action}
                      disabled={disabled}
                      onSelect={() => closeBatch(card, action)}
                    >
                      {label}
                    </ContextMenuItem>
                  ),
                )}
                <ContextMenuLabel className="session-tab-close-menu-help">
                  仅关闭本组标签，后台任务继续运行
                </ContextMenuLabel>
              </ContextMenuContent>
            </ContextMenu>
          );
        })}
        {!activeKey && <span className="session-tab-draft">新聊天</span>}
        {activeKey &&
          !tabs.cards.some((card) => agentCardKey(card) === activeKey) && (
            <span className="session-tab-draft">当前会话未关注</span>
          )}
      </div>
      <FollowedSessionsMenu />
      <span
        className="session-new-tab"
        onClickCapture={() => {
          if (groupId) layout.focusGroup(groupId);
        }}
      >
        <NewAgentButton icon={Plus} />
      </span>
    </div>
  );
}
