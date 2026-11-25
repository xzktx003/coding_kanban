import { UsersRound } from "lucide-react";
import { Button } from "@session/components/ui/button";
import { useSubagentFamily } from "./hooks";
import { closeSubagents, openSubagents } from "./service";
import { useSubagentStore } from "./store";
import type { ChildState } from "./model";
import "./subagents.css";

const DONE: ReadonlySet<ChildState> = new Set([
  "completed",
  "failed",
  "stopped",
]);

export function SubagentSummary({
  root,
  inMenu = false,
  onSelect,
}: {
  root: string | null;
  inMenu?: boolean;
  onSelect?: (wasOpen: boolean) => void;
}) {
  const { rows, family } = useSubagentFamily(root);
  const open = useSubagentStore((s) => !!root && s.panelRoot === root);
  if (!root) return null;
  const active = rows.filter((row) => !DONE.has(row.state));
  const uncertain =
    !family?.complete || rows.some((row) => row.state === "unknown");
  const status = uncertain ? "待确认" : active.length;
  return (
    <Button
      type="button"
      variant="ghost"
      className={
        inMenu
          ? "min-h-11 justify-start gap-2 px-2"
          : "session-subagent-summary"
      }
      aria-expanded={open}
      aria-label={`子智能体 · ${status}`}
      title={
        open
          ? "收起子智能体"
          : `查看子智能体 · ${uncertain ? "状态待确认" : `${active.length} 个活动中`}`
      }
      onClick={() => {
        onSelect?.(open);
        if (open) closeSubagents();
        else openSubagents(root, null);
      }}
    >
      <UsersRound className={inMenu ? "size-4" : "size-3.5"} aria-hidden="true" />
      {inMenu && <span className="flex-1 text-left">子智能体</span>}
      <span
        aria-hidden="true"
        className={inMenu ? "text-xs text-muted-foreground" : undefined}
      >
        {uncertain && !inMenu ? "?" : status}
      </span>
    </Button>
  );
}
