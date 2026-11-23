import { Download } from "lucide-react";
import { useEffect, useState } from "react";

import type { GitAutoUpdateStatus } from "@agent-orchestrator/shared";
import { checkForAppUpdate, getAppVersion } from "../../../lib/api";
import { GitUpdateWorktreeDetails } from "../../../components/GitUpdateWorktreeDetails";
import { Popover, PopoverContent, PopoverTrigger } from "../ui/popover";

const VERSION_POLL_INTERVAL_MS = 3_000;

export function SessionRemoteUpdateNotice({
  active,
  onOpenUpdate,
}: {
  active: boolean;
  onOpenUpdate: () => void;
}) {
  const [status, setStatus] = useState<GitAutoUpdateStatus | null>(null);
  const [checking, setChecking] = useState(false);
  const [checkFailed, setCheckFailed] = useState(false);

  useEffect(() => {
    if (!active) return;
    let cancelled = false;
    const refresh = () => {
      void getAppVersion()
        .then((version) => {
          if (cancelled) return;
          setStatus((current) =>
            version.autoUpdate?.phase === "checking"
              ? current
              : (version.autoUpdate ?? null),
          );
        })
        .catch(() => {});
    };
    refresh();
    const intervalId = window.setInterval(refresh, VERSION_POLL_INTERVAL_MS);
    return () => {
      cancelled = true;
      window.clearInterval(intervalId);
    };
  }, [active]);

  if (!active || !status?.enabled) return null;
  const needsAttention =
    status.phase === "available" ||
    status.phase === "conflict" ||
    status.phase === "error";
  if (!needsAttention) return null;

  const label =
    status.phase === "available"
      ? "远程有新版本"
      : status.phase === "conflict"
        ? "远程更新存在冲突"
        : "检查远程更新失败";
  const version = [status.branch, status.remoteHead?.slice(0, 8)]
    .filter(Boolean)
    .join(" @ ");
  const detail =
    status.message?.trim() ||
    (status.conflictReason === "local-changes"
      ? "本地未提交修改会被远程版本覆盖，请先处理本地改动。"
      : status.conflictReason === "diverged"
        ? "本地与远程分支已经分叉，需要手动处理后再更新。"
        : status.conflictReason === "merge-blocked"
          ? "Git 无法安全快进，请切换到终端模式查看。"
          : null);
  const displayLabel =
    status.phase === "conflict"
      ? status.conflictReason === "local-changes"
        ? "本地修改阻止更新"
        : status.conflictReason === "diverged"
          ? "本地与远程已分叉"
          : status.conflictReason === "merge-blocked"
            ? "无法安全快进"
            : "远程更新受阻"
      : label;
  if (status.phase === "conflict" && status.worktree) {
    const recheck = async () => {
      setChecking(true);
      setCheckFailed(false);
      try {
        setStatus(await checkForAppUpdate());
      } catch {
        setCheckFailed(true);
      } finally {
        setChecking(false);
      }
    };
    return (
      <Popover>
        <PopoverTrigger asChild>
          <button type="button" className="session-remote-update-notice" title={detail ?? label}>
            <Download size={15} aria-hidden="true" />
            <span>{displayLabel}</span>
          </button>
        </PopoverTrigger>
        <PopoverContent className="git-update-session-panel" align="end" aria-label="更新受阻详情">
          <p>{detail}</p>
          <GitUpdateWorktreeDetails worktree={status.worktree} />
          <button type="button" className="session-sync-retry" onClick={() => void recheck()} disabled={checking}>
            {checking ? "正在检查" : "重新检查"}
          </button>
          {checkFailed && <p role="status">暂时无法检查，请稍后再试。</p>}
        </PopoverContent>
      </Popover>
    );
  }
  return (
    <button
      type="button"
      className="session-remote-update-notice"
      aria-label={`${label}${detail ? `：${detail}` : ""}，切换到终端模式处理`}
      title={`${label}${version ? `：${version}` : ""}${detail ? `。${detail}` : ""}。切换到终端模式查看`}
      onClick={onOpenUpdate}
    >
      <Download size={15} aria-hidden="true" />
      <span>{displayLabel}</span>
    </button>
  );
}
