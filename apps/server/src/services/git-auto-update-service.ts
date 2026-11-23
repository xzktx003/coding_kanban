import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { copyFile, lstat, mkdtemp, open, readlink, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { promisify } from "node:util";

import type {
  GitAutoUpdateConflictReason,
  GitAutoUpdatePhase,
  GitAutoUpdateStatus,
  GitUpdateWorktree,
} from "@agent-orchestrator/shared";

const execFileAsync = promisify(execFile);
const MAX_GIT_OUTPUT_BYTES = 64 * 1024;
const GIT_READ_TIMEOUT_MS = 10_000;
const GIT_FETCH_TIMEOUT_MS = 120_000;
const BLOCKED_RECHECK_MS = 15_000;
const WORKTREE_PATH_LIMIT = 32;
const UNTRACKED_COMPARE_LIMIT = 32;
const UNTRACKED_BYTE_LIMIT = 2 * 1024 * 1024;
const SAFE_GIT_REF_PATTERN = /^(?!-)(?!.*\.\.)(?!.*@\{)[A-Za-z0-9._/-]+$/;

interface GitCommandResult {
  stdout: string;
  stderr: string;
  exitCode: number;
}

interface GitUpdateRunResult {
  phase: Extract<
    GitAutoUpdatePhase,
    "idle" | "available" | "updated" | "conflict"
  >;
  branch: string;
  remoteHead: string;
  conflictReason: GitAutoUpdateConflictReason | null;
  message: string | null;
  updated: boolean;
  worktree?: GitUpdateWorktree;
}

type GitUpdateOperationKind = "check" | "apply";

interface GitUpdateOperation {
  kind: GitUpdateOperationKind;
  promise: Promise<GitAutoUpdateStatus>;
}

export interface GitAutoUpdateServiceOptions {
  sourceRoot: string;
  intervalMinutes: 10 | 15 | 30 | null;
  checkRunner?: (sourceRoot: string) => Promise<GitUpdateRunResult>;
  applyRunner?: (sourceRoot: string) => Promise<GitUpdateRunResult>;
  scheduleUpdateFinalize?: (
    sourceRoot: string,
    targetHead: string,
  ) => Promise<() => void>;
  now?: () => Date;
}

class GitCommandError extends Error {
  constructor(
    message: string,
    readonly result: GitCommandResult,
  ) {
    super(message);
  }
}

async function runGit(
  sourceRoot: string,
  args: string[],
  options: {
    allowExitCodes?: number[];
    timeoutMs?: number;
    indexFile?: string;
  } = {},
): Promise<GitCommandResult> {
  try {
    const result = await execFileAsync("git", args, {
      cwd: sourceRoot,
      encoding: "utf8",
      env: {
        ...process.env,
        GIT_TERMINAL_PROMPT: "0",
        GIT_OPTIONAL_LOCKS: "0",
        LC_ALL: "C",
        ...(options.indexFile ? { GIT_INDEX_FILE: options.indexFile } : {}),
      },
      maxBuffer: MAX_GIT_OUTPUT_BYTES,
      timeout: options.timeoutMs ?? GIT_READ_TIMEOUT_MS,
    });
    return {
      stdout: result.stdout,
      stderr: result.stderr,
      exitCode: 0,
    };
  } catch (error) {
    const commandError = error as NodeJS.ErrnoException & {
      code?: number | string;
      stdout?: string;
      stderr?: string;
    };
    const exitCode =
      typeof commandError.code === "number" ? commandError.code : -1;
    const result = {
      stdout: commandError.stdout ?? "",
      stderr: commandError.stderr ?? "",
      exitCode,
    };
    if (options.allowExitCodes?.includes(exitCode)) {
      return result;
    }
    throw new GitCommandError(`git ${args[0] ?? "command"} failed`, result);
  }
}

function requireSafeRef(ref: string, label: string): string {
  if (!SAFE_GIT_REF_PATTERN.test(ref)) {
    throw new Error(`${label} is not a safe Git ref`);
  }
  return ref;
}

function mergeConflictReason(
  result: GitCommandResult,
): GitAutoUpdateConflictReason {
  const diagnostic = `${result.stdout}\n${result.stderr}`;
  return /local changes|would be overwritten|not uptodate|lose untracked|please commit|please stash/i.test(
    diagnostic,
  )
    ? "local-changes"
    : "merge-blocked";
}

function conflictMessage(reason: GitAutoUpdateConflictReason): string {
  if (reason === "local-changes") {
    return "本地文件与上游更新涉及相同路径，Git 暂时无法安全快进。处理文件后会自动重新检查。";
  }
  if (reason === "diverged") {
    return "检测到远程新版本，但本地与远程分支已经分叉，需要手动合并。";
  }
  return "检测到远程新版本，但 Git 无法安全快进，已停止自动更新。";
}

interface GitRepositoryRelation {
  branch: string;
  localHead: string;
  remoteHead: string;
  relation: "equal" | "behind" | "ahead" | "diverged";
}

async function inspectGitRepository(
  sourceRoot: string,
  fetchUpstream = true,
): Promise<GitRepositoryRelation> {
  const branch = requireSafeRef(
    (await runGit(sourceRoot, ["branch", "--show-current"])).stdout.trim(),
    "Current branch",
  );
  if (!branch) {
    throw new Error("Detached HEAD cannot be updated automatically");
  }

  const upstream = requireSafeRef(
    (
      await runGit(sourceRoot, [
        "rev-parse",
        "--abbrev-ref",
        "--symbolic-full-name",
        "@{upstream}",
      ])
    ).stdout.trim(),
    "Upstream branch",
  );

  if (fetchUpstream)
    await runGit(sourceRoot, ["fetch", "--prune"], { timeoutMs: GIT_FETCH_TIMEOUT_MS });

  const localHead = (
    await runGit(sourceRoot, ["rev-parse", "--verify", "HEAD"])
  ).stdout.trim();
  const remoteHead = (
    await runGit(sourceRoot, ["rev-parse", "--verify", upstream])
  ).stdout.trim();

  if (localHead === remoteHead) {
    return { branch, localHead, remoteHead, relation: "equal" };
  }

  const localIsAncestor = await runGit(
    sourceRoot,
    ["merge-base", "--is-ancestor", localHead, remoteHead],
    { allowExitCodes: [0, 1] },
  );
  if (localIsAncestor.exitCode === 0) {
    return { branch, localHead, remoteHead, relation: "behind" };
  }

  const remoteIsAncestor = await runGit(
    sourceRoot,
    ["merge-base", "--is-ancestor", remoteHead, localHead],
    { allowExitCodes: [0, 1] },
  );
  return {
    branch,
    localHead,
    remoteHead,
    relation: remoteIsAncestor.exitCode === 0 ? "ahead" : "diverged",
  };
}

const nulList = (value: string) => value.split("\0").slice(0, -1);
const readOnlyGit = ["-c", "diff.autoRefreshIndex=false", "-c", "core.fsmonitor=false", "--literal-pathspecs"];

async function untrackedMatch(
  root: string, path: string, blob: { mode: string; oid: string }, budget: { bytes: number },
): Promise<boolean | undefined> {
  const file = join(root, path);
  const stat = await lstat(file);
  if (stat.size > budget.bytes || stat.isDirectory()) return undefined;
  let bytes: Uint8Array;
  if (stat.isSymbolicLink()) {
    if (blob.mode !== "120000") return false;
    bytes = await readlink(file, { encoding: "buffer" });
  } else {
    if (!stat.isFile()) return undefined;
    if (blob.mode !== (stat.mode & 0o100 ? "100755" : "100644")) return false;
    const handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const current = await handle.stat();
      if (!current.isFile() || current.ino !== stat.ino || current.dev !== stat.dev)
        return undefined;
      const buffer = Buffer.alloc(stat.size + 1);
      const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
      if (bytesRead !== stat.size) return undefined;
      bytes = buffer.subarray(0, bytesRead);
    } finally {
      await handle.close();
    }
  }
  budget.bytes -= bytes.byteLength;
  return createHash(blob.oid.length === 64 ? "sha256" : "sha1")
    .update(`blob ${bytes.byteLength}\0`).update(bytes).digest("hex") === blob.oid;
}

async function inspectWorktree(sourceRoot: string, repository: GitRepositoryRelation) {
  const { localHead, remoteHead } = repository;
  const changes = nulList((await runGit(sourceRoot, [
    ...readOnlyGit, "diff", "--name-status", "-z", "--no-renames", localHead, remoteHead, "--",
  ])).stdout);
  const changedPaths: string[] = [];
  const incomingPaths = new Set<string>();
  for (let i = 0; i < changes.length; i += 2) {
    const path = changes[i + 1];
    if (!path || path.includes("\ufffd") ||
        path.split("/").some(part => !part || [".", "..", ".git"].includes(part.toLowerCase())))
      throw new Error("Git path cannot be inspected");
    changedPaths.push(path);
    if (changes[i] !== "D") incomingPaths.add(path);
  }
  if (!changedPaths.length) return;
  const status = nulList((await runGit(sourceRoot, [
    ...readOnlyGit, "status", "--porcelain=v1", "-z", "--no-renames", "--untracked-files=all",
    "--ignored=traditional", "--", ...changedPaths,
  ])).stdout);
  const incomingTouches = (path: string) => {
    if (incomingPaths.has(path)) return true;
    for (let end = path.lastIndexOf("/"); end > 0; end = path.lastIndexOf("/", end - 1))
      if (incomingPaths.has(path.slice(0, end))) return true;
    return false;
  };
  // A file or symlink above an incoming file can be missed by exact pathspecs.
  // Inspect only those parent entries, without traversing a symlink.
  const checkedParents = new Map<string, boolean>();
  const changed = new Set(changedPaths);
  const obstructingParents = new Set<string>();
  for (const path of incomingPaths) {
    const parts = path.split("/");
    for (let i = 1; i < parts.length; i++) {
      const parent = parts.slice(0, i).join("/");
      if (!checkedParents.has(parent)) {
        const stat = await lstat(join(sourceRoot, parent)).catch((error: NodeJS.ErrnoException) => {
          if (error.code !== "ENOENT") throw error;
          return undefined;
        });
        if (stat && !stat.isDirectory() && !changed.has(parent)) obstructingParents.add(parent);
        checkedParents.set(parent, stat?.isDirectory() === true);
      }
      if (!checkedParents.get(parent)) break;
    }
  }
  const untracked = status.filter(line => line.startsWith("?? ") || line.startsWith("!! "));
  const ignoredCollision = obstructingParents.size > 0 ||
    untracked.some(line => line.startsWith("!! ") && incomingTouches(line.slice(3).replace(/\/$/, "")));
  const tracked = status.filter(line => !line.startsWith("?? ") && !line.startsWith("!! "));
  const trackedPaths = tracked.map(line => line.slice(3));
  // Name-only fast paths may report a stat-dirty file as different without
  // comparing its bytes to the upstream blob.
  const compareDiff = async (extra: string[]) => new Set(nulList((await runGit(sourceRoot, [
    ...readOnlyGit, "-c", "core.bigFileThreshold=2m", "diff", ...extra,
    "--numstat", "-z", "--no-renames", "--no-ext-diff", "--no-textconv",
    remoteHead, "--", ...trackedPaths,
  ])).stdout).map(line => line.slice(line.indexOf("\t", line.indexOf("\t") + 1) + 1)));
  const trackedDiffs = tracked.length
    ? await Promise.all([compareDiff([]), compareDiff(["--cached"])]).catch(() => undefined)
    : undefined;
  const blobPaths = untracked.map(line => line.slice(3))
    .filter(path => incomingPaths.has(path))
    .slice(0, UNTRACKED_COMPARE_LIMIT);
  const blobs = new Map<string, { mode: string; oid: string }>();
  if (blobPaths.length) {
    const tree = await runGit(sourceRoot, [...readOnlyGit, "ls-tree", "-r", "-z", remoteHead, "--", ...blobPaths])
      .catch(() => undefined);
    for (const item of nulList(tree?.stdout ?? "")) {
      const tab = item.indexOf("\t");
      const [mode, type, oid] = item.slice(0, tab).split(" ");
      if (type === "blob") blobs.set(item.slice(tab + 1), { mode, oid });
    }
  }
  const differentPaths = new Set(obstructingParents);
  const matchingPaths = new Set<string>();
  const unverifiedPaths = new Set<string>();
  for (const line of tracked) {
    const path = line.slice(3);
    if (!trackedDiffs) {
      unverifiedPaths.add(path);
    } else {
      const [worktreeDiff, stagedDiff] = trackedDiffs;
      const different = worktreeDiff.has(path) || (line[0] !== " " && stagedDiff.has(path));
      (different ? differentPaths : matchingPaths).add(path);
    }
  }
  const budget = { bytes: UNTRACKED_BYTE_LIMIT };
  for (const line of untracked) {
    const path = line.slice(3).replace(/\/$/, "");
    if (!incomingTouches(path)) continue;
    const blob = blobs.get(path);
    const matching = blob
      ? await untrackedMatch(sourceRoot, path, blob, budget).catch(() => undefined)
      : incomingPaths.has(path) ? undefined : false;
    (matching === undefined ? unverifiedPaths : matching ? matchingPaths : differentPaths).add(path);
  }
  const listed = [differentPaths, matchingPaths, unverifiedPaths];
  return {
    ignoredCollision,
    worktree: {
      differentPaths: [...differentPaths].sort().slice(0, WORKTREE_PATH_LIMIT),
      matchingPaths: [...matchingPaths].sort().slice(0, WORKTREE_PATH_LIMIT),
      unverifiedPaths: [...unverifiedPaths].sort().slice(0, WORKTREE_PATH_LIMIT),
      omittedPaths: listed.reduce((sum, paths) => sum + Math.max(paths.size - WORKTREE_PATH_LIMIT, 0), 0),
    },
  };
}

async function checkWorktree(sourceRoot: string, repository: GitRepositoryRelation) {
  const directory = await mkdtemp(join(tmpdir(), "kanban-git-preflight-"));
  const indexFile = join(directory, "index");
  let preflight: GitCommandResult;
  try {
    const path = (await runGit(sourceRoot, ["rev-parse", "--git-path", "index"])).stdout.replace(/\n$/, "");
    await copyFile(resolve(sourceRoot, path), indexFile).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== "ENOENT") throw error;
    });
    // merge refreshes index stat data before checkout. Do that on a scratch
    // index so restoring the exact original contents clears the false blocker.
    await runGit(sourceRoot, [...readOnlyGit, "-c", "core.splitIndex=false", "update-index", "--no-split-index", "--refresh"],
      { indexFile, allowExitCodes: [1] });
    preflight = await runGit(sourceRoot, [
      ...readOnlyGit, "read-tree", "--dry-run", "-m", "-u", repository.localHead, repository.remoteHead,
    ], { indexFile, allowExitCodes: [1, 128] });
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
  // The display is supplemental. The real ff-only merge still checks the
  // live index and refuses to overwrite even ignored files.
  const inspection = await inspectWorktree(sourceRoot, repository).catch(() => undefined);
  const conflictReason = preflight.exitCode !== 0 ? mergeConflictReason(preflight)
    : inspection?.ignoredCollision ? "local-changes" as const : null;
  return { conflictReason, worktree: inspection?.worktree };
}

async function runGitCheck(sourceRoot: string, fetchUpstream = true): Promise<GitUpdateRunResult> {
  const repository = await inspectGitRepository(sourceRoot, fetchUpstream);
  const local = repository.relation === "behind"
    ? await checkWorktree(sourceRoot, repository)
    : undefined;
  const conflictReason = repository.relation === "diverged" ? "diverged" : local?.conflictReason ?? null;
  const available = repository.relation === "behind";
  return {
    phase: conflictReason ? "conflict" : available ? "available" : "idle",
    branch: repository.branch,
    remoteHead: repository.remoteHead,
    conflictReason,
    worktree: local?.worktree,
    message: conflictReason ? conflictMessage(conflictReason) : available ? "远程有新版本，等待用户确认后再拉取。" : null,
    updated: false,
  };
}

async function runGitApply(
  sourceRoot: string,
  scheduleUpdateFinalize?: GitAutoUpdateServiceOptions["scheduleUpdateFinalize"],
): Promise<GitUpdateRunResult> {
  const repository = await inspectGitRepository(sourceRoot);
  if (repository.relation === "equal" || repository.relation === "ahead") {
    return {
      phase: "idle",
      branch: repository.branch,
      remoteHead: repository.remoteHead,
      conflictReason: null,
      message: null,
      updated: false,
    };
  }

  if (repository.relation === "diverged") {
    return {
      phase: "conflict",
      branch: repository.branch,
      remoteHead: repository.remoteHead,
      conflictReason: "diverged",
      message: conflictMessage("diverged"),
      updated: false,
    };
  }

  const { conflictReason, worktree } = await checkWorktree(sourceRoot, repository);
  const blocked = (reason: GitAutoUpdateConflictReason): GitUpdateRunResult => ({
    phase: "conflict", branch: repository.branch, remoteHead: repository.remoteHead,
    conflictReason: reason, worktree, message: conflictMessage(reason), updated: false,
  });
  if (conflictReason) return blocked(conflictReason);
  const cancelFinalizer = await scheduleUpdateFinalize?.(
    sourceRoot,
    repository.remoteHead,
  );
  try {
    const current = await inspectGitRepository(sourceRoot, false);
    if (current.branch !== repository.branch || current.localHead !== repository.localHead ||
        current.remoteHead !== repository.remoteHead) {
      cancelFinalizer?.();
      return blocked("merge-blocked");
    }
    await runGit(sourceRoot, ["-c", "submodule.recurse=false", "merge", "--ff-only", "--no-autostash", "--no-overwrite-ignore", repository.remoteHead], {
      timeoutMs: GIT_READ_TIMEOUT_MS,
    });
  } catch (error) {
    cancelFinalizer?.();
    if (!(error instanceof GitCommandError)) {
      throw error;
    }
    return blocked(mergeConflictReason(error.result));
  }

  return {
    phase: "updated",
    branch: repository.branch,
    remoteHead: repository.remoteHead,
    conflictReason: null,
    message: "远程新版本已安全拉取，正在安装依赖并重启应用。",
    updated: true,
  };
}

export class GitAutoUpdateService {
  private status: GitAutoUpdateStatus;
  private inFlight: GitUpdateOperation | undefined;
  private timer: NodeJS.Timeout | undefined;
  private localRecheck: NodeJS.Timeout | undefined;
  private readonly checkRunner: (
    sourceRoot: string,
  ) => Promise<GitUpdateRunResult>;
  private readonly applyRunner: (
    sourceRoot: string,
  ) => Promise<GitUpdateRunResult>;
  private readonly now: () => Date;

  constructor(private readonly options: GitAutoUpdateServiceOptions) {
    this.checkRunner = options.checkRunner ?? runGitCheck;
    this.applyRunner =
      options.applyRunner ??
      ((sourceRoot) => runGitApply(sourceRoot, options.scheduleUpdateFinalize));
    this.now = options.now ?? (() => new Date());
    this.status = {
      enabled: options.intervalMinutes !== null,
      intervalMinutes: options.intervalMinutes,
      phase: options.intervalMinutes === null ? "disabled" : "idle",
      branch: null,
      remoteHead: null,
      lastCheckedAt: null,
      lastUpdatedAt: null,
      conflictReason: null,
      message: null,
    };
  }

  getStatus(): GitAutoUpdateStatus {
    return { ...this.status };
  }

  start(): void {
    if (this.options.intervalMinutes === null || this.timer) {
      return;
    }

    void this.checkNow();
    this.timer = setInterval(
      () => void this.checkNow(),
      this.options.intervalMinutes * 60_000,
    );
    this.timer.unref();
  }

  stop(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = undefined;
    }
    clearTimeout(this.localRecheck);
    this.localRecheck = undefined;
  }

  async checkNow(): Promise<GitAutoUpdateStatus> {
    if (this.options.intervalMinutes === null) {
      return this.getStatus();
    }
    if (this.inFlight) {
      return this.inFlight.promise;
    }
    return this.runOperation("check", this.checkRunner);
  }

  async applyUpdate(): Promise<GitAutoUpdateStatus> {
    if (this.options.intervalMinutes === null) {
      return this.getStatus();
    }

    const operation = this.inFlight;
    if (operation?.kind === "apply") {
      return operation.promise;
    }
    if (operation?.kind === "check") {
      await operation.promise;
      return this.applyUpdate();
    }

    return this.runOperation("apply", this.applyRunner);
  }

  private async runOperation(
    kind: GitUpdateOperationKind,
    runner: (sourceRoot: string) => Promise<GitUpdateRunResult>,
  ): Promise<GitAutoUpdateStatus> {
    clearTimeout(this.localRecheck);
    this.localRecheck = undefined;
    this.status = {
      ...this.status,
      phase: "checking",
      conflictReason: null,
      message: null,
    };
    const promise = runner(this.options.sourceRoot)
      .then((result) => {
        const checkedAt = this.now().toISOString();
        this.status = {
          ...this.status,
          phase: result.phase,
          branch: result.branch,
          remoteHead: result.remoteHead,
          lastCheckedAt: checkedAt,
          lastUpdatedAt: result.updated ? checkedAt : this.status.lastUpdatedAt,
          conflictReason: result.conflictReason,
          message: result.message,
          worktree: result.worktree,
        };
        return this.getStatus();
      })
      .catch(() => {
        this.status = {
          ...this.status,
          phase: "error",
          lastCheckedAt: this.now().toISOString(),
          conflictReason: null,
          worktree: undefined,
          message:
            kind === "apply"
              ? "拉取远程版本失败，请检查 Git 上游分支、网络或凭证配置。"
              : "自动检查远程版本失败，请检查 Git 上游分支、网络或凭证配置。",
        };
        return this.getStatus();
      });
    this.inFlight = { kind, promise };

    try {
      return await promise;
    } finally {
      if (this.inFlight?.promise === promise) {
        this.inFlight = undefined;
      }
      if (this.timer && this.status.conflictReason === "local-changes") {
        this.localRecheck = setTimeout(() => {
          void this.runOperation("check", this.options.checkRunner ?? (root => runGitCheck(root, false)));
        }, BLOCKED_RECHECK_MS);
        this.localRecheck.unref();
      }
    }
  }
}
