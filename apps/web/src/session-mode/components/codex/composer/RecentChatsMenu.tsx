import { useEffect, useId, useMemo, useRef, useState } from "react";
import { History } from "lucide-react";
import { openBuiltinInputTarget } from "@session/services/builtinInputNavigation";
import { useCodexStore } from "@session/components/codex/stores/useCodexStore";

export function RecentChatsMenu({ closeComposerMenu }: { closeComposerMenu?: () => void } = {}) {
  const embedded = !!closeComposerMenu;
  const listId = useId();
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const threads = useCodexStore((state) => open ? state.threads : undefined);
  const root = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const visible = useMemo(() => {
    if (!threads) return [];
    const needle = query.trim().toLocaleLowerCase();
    return threads.filter((thread) => !thread.parentThreadId && (!needle || thread.preview.toLocaleLowerCase().includes(needle))).slice(0, 20);
  }, [query, threads]);
  const close = () => {
    setQuery("");
    setOpen(false);
  };
  useEffect(() => {
    if (!open || embedded) return;
    const onPointerDown = (event: PointerEvent) => {
      if (event.target instanceof Node && !root.current?.contains(event.target)) {
        setQuery("");
        setOpen(false);
      }
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      event.preventDefault();
      setQuery("");
      setOpen(false);
      trigger.current?.focus();
    };
    document.addEventListener("pointerdown", onPointerDown);
    document.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("pointerdown", onPointerDown);
      document.removeEventListener("keydown", onKeyDown);
    };
  }, [open, embedded]);
  return (
    <div ref={root} className={embedded ? "session-recent-chats in-composer-menu" : "session-recent-chats"}>
      <button
        ref={trigger}
        type="button"
        aria-label="最近聊天"
        aria-controls={open ? listId : undefined}
        aria-expanded={open}
        onClick={open ? close : () => setOpen(true)}
      >
        {embedded && <History aria-hidden="true" size={16} />}
        最近聊天
      </button>
      {open && (
        <div id={listId} role={embedded ? "group" : "menu"} aria-label="搜索最近聊天" className="session-recent-chats-menu">
          <input aria-label="搜索最近聊天" value={query} placeholder="搜索最近聊天" onChange={(event) => setQuery(event.target.value)} />
          {visible.length === 0 ? <p>{query.trim() ? "还没有匹配的聊天" : "还没有聊天"}</p> : visible.map((thread) => (
            <button
              key={thread.id}
              type="button"
              title={thread.preview || undefined}
              onClick={() => {
                close();
                closeComposerMenu?.();
                openBuiltinInputTarget({ kind: "codex", id: thread.id, cwd: thread.cwd, preview: thread.preview });
              }}
            >
              {thread.preview || "新聊天"}
            </button>
          ))}
        </div>
      )}
    </div>
  );
}
