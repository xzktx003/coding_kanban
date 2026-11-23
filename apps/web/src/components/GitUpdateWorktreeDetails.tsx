import type { GitUpdateWorktree } from "@agent-orchestrator/shared";

export function GitUpdateWorktreeDetails({ worktree }: { worktree: GitUpdateWorktree }) {
  const groups = [
    { label: "与上游内容或文件状态不同", paths: worktree.differentPaths },
    { label: "内容已一致，Git 仍可能要求处理暂存或未跟踪状态", paths: worktree.matchingPaths },
    { label: "内容暂未核实", paths: worktree.unverifiedPaths },
  ];
  return (
    <div className="git-update-worktree-details">
      {groups.filter(({ paths }) => paths.length > 0).map(({ label, paths }) => (
        <div key={label}>
          <strong>{label}</strong>
          <ul>{paths.map(path => <li key={path}><code>{path}</code></li>)}</ul>
        </div>
      ))}
      {worktree.omittedPaths > 0 && <p>另有 {worktree.omittedPaths} 个路径未列出。</p>}
    </div>
  );
}
