import * as pty from "node-pty";
import { execFile, execFileSync } from "node:child_process";
import { devNull } from "node:os";
import { delimiter, dirname, normalize } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { promisify } from "node:util";

import type {
  AgentSessionRecord,
  LaunchLocalAgentInput,
  LaunchSshPtyInput,
} from "@agent-orchestrator/shared";

import { AgentSessionRegistry } from "./agent-session-registry.js";
import {
  DEFAULT_TERMINAL_SCROLLBACK_BYTES,
  DEFAULT_TERMINAL_TMUX_CAPTURE_LINES,
  DEFAULT_TMUX_COMMAND_TIMEOUT_MS,
} from "../config/server-runtime-config.js";
import { resolveCopilotBinary } from "./copilot-binary.js";
import { resolveLocalWorkingDirectory } from "./resolve-local-working-directory.js";
import {
  quoteForPosixShell,
  resolvePreferredShell,
  resolveTmuxBinary,
} from "./runtime-compat.js";
import { buildSshArgs, formatSshDestination } from "./ssh-command.js";
import {
  getTerminalProtocolQueryResponseKinds,
  getTerminalProtocolResponses,
  isTerminalControlPayload,
  isTerminalProtocolResponsePayload,
  sanitizeReplayForTerminal,
  type TerminalProtocolResponseKind,
} from "./terminal-control-filter.js";
import { TerminalInputNotWrittenError } from "./terminal-input-not-written.js";
import { normalizeTmuxSessionName } from "./tmux-display-name.js";
import {
  releaseTerminalConnection as widestRemainingTerminalSize,
  rememberTerminalConnectionSize,
  type TerminalGridSize,
} from "./pty-terminal-size.js";

type PtyDataListener = (data: string) => void;
const execFileAsync = promisify(execFile);
const TMUX_CLIENT_READY_TIMEOUT_MS = 1_000;
const TMUX_CLIENT_READY_POLL_MS = 20;
const TERMINAL_PROTOCOL_REPLY_TIMEOUT_MS = 250;
const SCROLLBACK_COMPACTION_BYTES = 64 * 1024;
const SCROLLBACK_COMPACTION_CHUNKS = 128;
const TMUX_MOUSE_FEATURE = ",xterm*:mouse";

export interface PtyRuntimeManagerOptions {
  maxScrollbackBytes?: number;
  tmuxCaptureLines?: number;
}

export interface PtyScrollbackDiagnostics {
  activeSessions: number;
  maxScrollbackBytes: number;
  totalScrollbackBytes: number;
  totalDroppedScrollbackBytes: number;
  totalDroppedScrollbackChunks: number;
  truncatedSessionCount: number;
  sessions: Array<{
    agentSessionId: string;
    scrollbackBytes: number;
    scrollbackChunks: number;
    droppedScrollbackBytes: number;
    droppedScrollbackChunks: number;
  }>;
}

export interface PtyScrollbackState {
  scrollback: string[];
  scrollbackBytes: number;
  droppedScrollbackBytes: number;
  droppedScrollbackChunks: number;
  /** Internal cursor into scrollback. Entries before it are reclaimed in batches. */
  scrollbackStartIndex?: number;
  /** UTF-8 byte offset into the first active chunk. */
  scrollbackHeadBytes?: number;
  /** JavaScript string offset matching scrollbackHeadBytes. */
  scrollbackHeadCodeUnits?: number;
  /** Cached byte length of the first active chunk. */
  scrollbackHeadChunkBytes?: number;
  /** Whether truncation of the current head chunk was already diagnosed. */
  scrollbackHeadDropCounted?: boolean;
  /** Uncompacted fragments at the tail of scrollback. */
  pendingScrollbackChunks?: number;
  pendingScrollbackBytes?: number;
  /** Cached materialized replay, invalidated by appendPtyScrollback. */
  scrollbackReplayCache?: string;
}

interface PtyHandle extends PtyScrollbackState {
  ptyProcess: pty.IPty;
  dataListeners: Set<PtyDataListener>;
  localTmuxClientReady: boolean;
  localTmuxClientReadyWait?: Promise<boolean>;
  localTmuxSessionName?: string;
  stripAlternateScreen: boolean;
  terminalProtocolQueryRemainder: string;
}

interface PendingTerminalProtocolReplies {
  completion: Promise<void>;
  expectedKinds: TerminalProtocolResponseKind[];
  resolve: () => void;
  timeout: ReturnType<typeof setTimeout>;
}

function buildTerminalProtocolFallback(
  expectedKinds: readonly TerminalProtocolResponseKind[],
): string {
  return expectedKinds
    .map((kind) => {
      switch (kind) {
        case "device-attributes":
          return "\u001b[?1;2c";
        case "status":
          return "\u001b[0n";
        case "cursor-position":
          return "\u001b[1;1R";
      }
    })
    .join("");
}

export interface PtyRuntimeWriteOptions {
  expectedTerminalSize?: TerminalGridSize;
  terminalProtocolResponse?: boolean;
}

export function appendPtyScrollback(
  state: PtyScrollbackState,
  data: string,
  maxScrollbackBytes: number,
): void {
  if (!data) {
    return;
  }

  const dataBytes = Buffer.byteLength(data, "utf8");
  state.scrollback.push(data);
  state.scrollbackBytes += dataBytes;
  state.pendingScrollbackChunks = (state.pendingScrollbackChunks ?? 0) + 1;
  state.pendingScrollbackBytes =
    (state.pendingScrollbackBytes ?? 0) + dataBytes;
  state.scrollbackReplayCache = undefined;

  compactPendingScrollback(state);
  const normalizedMaxScrollbackBytes = Math.max(
    0,
    Math.floor(maxScrollbackBytes),
  );
  const excessBytes = state.scrollbackBytes - normalizedMaxScrollbackBytes;
  const bytesBeforePending =
    state.scrollbackBytes - (state.pendingScrollbackBytes ?? 0);
  if (excessBytes > bytesBeforePending) {
    compactPendingScrollback(state, true);
  }
  truncatePtyScrollback(state, normalizedMaxScrollbackBytes);
  reclaimDroppedScrollback(state);
}

export function readPtyScrollback(state: PtyScrollbackState): string {
  if (state.scrollbackReplayCache !== undefined) {
    return state.scrollbackReplayCache;
  }

  const startIndex = state.scrollbackStartIndex ?? 0;
  if (startIndex >= state.scrollback.length) {
    state.scrollbackReplayCache = "";
    return "";
  }

  const headBytes = state.scrollbackHeadBytes ?? 0;
  const headCodeUnits = state.scrollbackHeadCodeUnits ?? 0;
  const firstChunk = state.scrollback[startIndex]!;
  const first = headBytes ? firstChunk.slice(headCodeUnits) : firstChunk;
  const replay =
    startIndex + 1 < state.scrollback.length
      ? first + state.scrollback.slice(startIndex + 1).join("")
      : first;

  state.scrollbackReplayCache = replay;
  return replay;
}

function compactPendingScrollback(
  state: PtyScrollbackState,
  force = false,
): void {
  const pendingChunks = state.pendingScrollbackChunks ?? 0;
  const pendingBytes = state.pendingScrollbackBytes ?? 0;
  if (pendingChunks === 0) {
    return;
  }
  if (
    !force &&
    pendingChunks < SCROLLBACK_COMPACTION_CHUNKS &&
    pendingBytes < SCROLLBACK_COMPACTION_BYTES
  ) {
    return;
  }

  const activeStart = state.scrollbackStartIndex ?? 0;
  let compactedBytes = pendingBytes;
  let compactedStart = state.scrollback.length - pendingChunks;
  while (compactedStart > activeStart) {
    const previousIndex = compactedStart - 1;
    if (previousIndex === activeStart && (state.scrollbackHeadBytes ?? 0) > 0) {
      break;
    }

    const previousBytes = Buffer.byteLength(
      state.scrollback[previousIndex]!,
      "utf8",
    );
    if (compactedBytes + previousBytes > SCROLLBACK_COMPACTION_BYTES) {
      break;
    }

    compactedStart = previousIndex;
    compactedBytes += previousBytes;
  }

  const compacted = state.scrollback.slice(compactedStart).join("");
  state.scrollback.splice(
    compactedStart,
    state.scrollback.length - compactedStart,
    compacted,
  );
  state.pendingScrollbackChunks = 0;
  state.pendingScrollbackBytes = 0;
}

function truncatePtyScrollback(
  state: PtyScrollbackState,
  maxScrollbackBytes: number,
): void {
  let startIndex = state.scrollbackStartIndex ?? 0;
  let headBytes = state.scrollbackHeadBytes ?? 0;
  let headCodeUnits = state.scrollbackHeadCodeUnits ?? 0;
  let headChunkBytes = state.scrollbackHeadChunkBytes;
  let headDropCounted = state.scrollbackHeadDropCounted ?? false;

  while (
    state.scrollbackBytes > maxScrollbackBytes &&
    startIndex < state.scrollback.length
  ) {
    const chunk = state.scrollback[startIndex]!;
    headChunkBytes ??= Buffer.byteLength(chunk, "utf8");
    const availableBytes = headChunkBytes - headBytes;
    const excessBytes = state.scrollbackBytes - maxScrollbackBytes;

    if (availableBytes <= excessBytes) {
      state.scrollbackBytes -= availableBytes;
      state.droppedScrollbackBytes += availableBytes;
      if (!headDropCounted) {
        state.droppedScrollbackChunks += 1;
      }
      startIndex += 1;
      headBytes = 0;
      headCodeUnits = 0;
      headChunkBytes = undefined;
      headDropCounted = false;
      continue;
    }

    const advanced = advanceUtf8StringOffset(chunk, headCodeUnits, excessBytes);
    const removedBytes = advanced.bytes;
    state.scrollbackBytes -= removedBytes;
    state.droppedScrollbackBytes += removedBytes;
    if (!headDropCounted) {
      state.droppedScrollbackChunks += 1;
      headDropCounted = true;
    }
    headBytes += removedBytes;
    headCodeUnits = advanced.codeUnits;
  }

  state.scrollbackStartIndex = startIndex;
  state.scrollbackHeadBytes = headBytes;
  state.scrollbackHeadCodeUnits = headCodeUnits;
  state.scrollbackHeadChunkBytes = headChunkBytes;
  state.scrollbackHeadDropCounted = headDropCounted;
}

function advanceUtf8StringOffset(
  value: string,
  startCodeUnits: number,
  minimumBytes: number,
): { bytes: number; codeUnits: number } {
  let bytes = 0;
  let codeUnits = startCodeUnits;

  while (bytes < minimumBytes && codeUnits < value.length) {
    const codePoint = value.codePointAt(codeUnits)!;
    bytes +=
      codePoint <= 0x7f
        ? 1
        : codePoint <= 0x7ff
          ? 2
          : codePoint <= 0xffff
            ? 3
            : 4;
    codeUnits += codePoint > 0xffff ? 2 : 1;
  }

  return { bytes, codeUnits };
}

function reclaimDroppedScrollback(state: PtyScrollbackState): void {
  const startIndex = state.scrollbackStartIndex ?? 0;
  if (startIndex === 0) {
    return;
  }

  if (startIndex >= state.scrollback.length) {
    state.scrollback = [];
    state.scrollbackStartIndex = 0;
    state.scrollbackHeadBytes = 0;
    state.scrollbackHeadCodeUnits = 0;
    state.scrollbackHeadChunkBytes = undefined;
    state.scrollbackHeadDropCounted = false;
    state.pendingScrollbackChunks = 0;
    state.pendingScrollbackBytes = 0;
    return;
  }

  if (
    startIndex >= SCROLLBACK_COMPACTION_CHUNKS ||
    startIndex * 2 >= state.scrollback.length
  ) {
    state.scrollback = state.scrollback.slice(startIndex);
    state.scrollbackStartIndex = 0;
  }
}

export function buildRemoteTmuxCaptureCommand(
  tmuxSessionName: string,
  tmuxPaneId: string | undefined,
  tmuxCaptureLines: number,
): string {
  const target = tmuxPaneId ?? tmuxSessionName;

  return [
    `tmux set-option -t ${quoteForPosixShell(tmuxSessionName)} history-limit ${tmuxCaptureLines} 2>/dev/null || true`,
    `tmux capture-pane -p -t ${quoteForPosixShell(target)} -S -${tmuxCaptureLines}`,
  ].join("; ");
}

export function stripAlternateScreenSwitches(data: string): string {
  return data.replace(/\u001b\[\?(?:1047|1048|1049)[hl]/g, "");
}
export { sanitizeReplayForTerminal } from "./terminal-control-filter.js";

interface LocalPtySpawnPlan {
  file: string;
  args: string[];
  env: Record<string, string>;
  sendInitialCommand: boolean;
}

function buildPtyEnv(agentKind?: string): Record<string, string> {
  const env = { ...(process.env as Record<string, string | undefined>) };

  for (const key of Object.keys(env)) {
    if (/^npm_config_/i.test(key)) {
      delete env[key];
    }
  }

  // Prevent "sessions should be nested with care" error when the server
  // itself runs inside a tmux session and a PTY tries to run `tmux attach`.
  delete env.TMUX;
  delete env.TMUX_PANE;

  if (agentKind === "copilot") {
    env.NPM_CONFIG_USERCONFIG = devNull;
    env.NPM_CONFIG_GLOBALCONFIG = devNull;
    env.npm_config_userconfig = devNull;
    env.npm_config_globalconfig = devNull;
  }

  const preferredCopilot = resolveCopilotBinary(env);
  if (preferredCopilot) {
    const preferredDir = dirname(preferredCopilot);
    const pathEntries = (env.PATH ?? "").split(delimiter).filter(Boolean);
    const normalizedPreferredDir = normalize(preferredDir);
    const remainingEntries = pathEntries.filter(
      (entry) => normalize(entry) !== normalizedPreferredDir,
    );

    env.PATH = [preferredDir, ...remainingEntries].join(delimiter);
  }

  return Object.fromEntries(
    Object.entries(env).filter(([, value]) => value !== undefined),
  ) as Record<string, string>;
}

function parseDirectCopilotArgs(command: string): string[] | null {
  const match = command
    .trim()
    .match(/^(?:cd\s+.+\s+&&\s+)?copilot(?:\s+(--resume=\S+))?$/);

  if (!match) {
    return null;
  }

  return match[1] ? [match[1]] : [];
}

export function buildLocalSpawnPlan(
  shell: string,
  input: LaunchLocalAgentInput,
): LocalPtySpawnPlan {
  if (input.tmuxSessionName && input.command) {
    return {
      file: "/bin/sh",
      args: ["-c", `exec ${input.command}`],
      env: buildPtyEnv(input.agentKind),
      sendInitialCommand: false,
    };
  }

  if (
    input.agentKind === "copilot" &&
    !input.tmuxSessionName &&
    input.command
  ) {
    const directArgs = parseDirectCopilotArgs(input.command);
    if (directArgs) {
      const env = buildPtyEnv("copilot");
      return {
        file: resolveCopilotBinary(env) ?? "copilot",
        args: directArgs,
        env,
        sendInitialCommand: false,
      };
    }
  }

  if (input.command) {
    return {
      file: "/bin/sh",
      args: ["-c", input.command],
      env: buildPtyEnv(input.agentKind),
      sendInitialCommand: false,
    };
  }

  return {
    file: shell,
    args: [],
    env: buildPtyEnv(),
    sendInitialCommand: true,
  };
}

export class PtyRuntimeManager {
  private readonly pendingTerminalProtocolReplies = new Map<
    string,
    PendingTerminalProtocolReplies
  >();
  private readonly writeQueues = new Map<string, Promise<void>>();
  private readonly handles = new Map<string, PtyHandle>();
  private readonly terminalConnectionSizes = new Map<
    string,
    Map<string, TerminalGridSize>
  >();
  private readonly maxScrollbackBytes: number;
  private readonly tmuxCaptureLines: number;

  constructor(
    private readonly registry: AgentSessionRegistry,
    options: PtyRuntimeManagerOptions = {},
  ) {
    this.maxScrollbackBytes =
      options.maxScrollbackBytes ?? DEFAULT_TERMINAL_SCROLLBACK_BYTES;
    this.tmuxCaptureLines =
      options.tmuxCaptureLines ?? DEFAULT_TERMINAL_TMUX_CAPTURE_LINES;
  }

  launch(input: LaunchLocalAgentInput): AgentSessionRecord {
    const tmuxSessionName = normalizeTmuxSessionName(input.tmuxSessionName);
    const normalizedInput = { ...input, tmuxSessionName };
    const shell = resolvePreferredShell();
    const resolvedWorkingDirectory = resolveLocalWorkingDirectory(
      input.workingDirectory,
    );
    const spawnPlan = buildLocalSpawnPlan(shell, normalizedInput);
    this.configureLocalTmuxHistory(tmuxSessionName);
    this.configureLocalTmuxMouse(tmuxSessionName);
    const tmuxScrollback = this.captureLocalTmuxScrollback(normalizedInput);

    const ptyProcess = pty.spawn(spawnPlan.file, spawnPlan.args, {
      name: "xterm-256color",
      cols: 120,
      rows: 30,
      cwd: resolvedWorkingDirectory,
      env: spawnPlan.env,
    });

    const agentSession = this.registry.register({
      workspaceId: input.workspaceId,
      hostId: input.hostId ?? "local",
      sourceType: "local",
      agentKind: input.agentKind,
      displayName: input.displayName,
      workingDirectory: resolvedWorkingDirectory,
      connectionState: "online",
      interactionState: "running",
      stateConfidence: "medium",
      outputPreview: `启动中: ${input.command}`,
      controlMode: "control",
      transportRef: {
        processId: ptyProcess.pid,
        tmuxSession: tmuxSessionName,
        tmuxPane: input.tmuxPaneId,
        runtimeId: `pty:${ptyProcess.pid}`,
      },
    });

    const handle = this.createHandle(ptyProcess, {
      localTmuxSessionName: tmuxSessionName,
      stripAlternateScreen: Boolean(tmuxSessionName),
    });

    this.handles.set(agentSession.id, handle);
    this.seedScrollback(agentSession.id, handle, tmuxScrollback);

    ptyProcess.onData((data: string) => {
      if (
        this.handles.get(agentSession.id) !== handle ||
        !this.registry.has(agentSession.id)
      ) {
        return;
      }

      this.noteTerminalProtocolQueries(agentSession.id, handle, data);

      const output = this.normalizePtyOutput(handle, data);
      if (!output) {
        return;
      }

      this.appendScrollback(handle, output);

      for (const listener of handle.dataListeners) {
        listener(output);
      }

      this.registry.appendOutput(agentSession.id, output, "stdout");
    });

    ptyProcess.onExit(({ exitCode }) => {
      if (this.handles.get(agentSession.id) !== handle) {
        return;
      }

      this.handles.delete(agentSession.id);

      if (!this.registry.has(agentSession.id)) {
        return;
      }

      this.registry.markExited(agentSession.id, exitCode, null);
    });

    // Send initial command if provided
    if (spawnPlan.sendInitialCommand && input.command) {
      ptyProcess.write(input.command + "\n");
    }

    return this.registry.get(agentSession.id);
  }

  launchRemote(input: LaunchSshPtyInput): AgentSessionRecord {
    const tmuxSessionName = normalizeTmuxSessionName(input.tmuxSessionName);
    const normalizedInput = { ...input, tmuxSessionName };
    const tmuxScrollback = this.captureRemoteTmuxScrollback(normalizedInput);
    const args = buildSshArgs(input.sshTarget, {
      requestTty: true,
      remoteCommand: input.remoteCommand,
    });
    const userHost = formatSshDestination(input.sshTarget);

    const ptyProcess = pty.spawn("ssh", args, {
      name: "xterm-256color",
      cols: 120,
      rows: 30,
      cwd: process.env.HOME ?? process.cwd(),
      env: buildPtyEnv(),
    });

    const agentSession = this.registry.register({
      workspaceId: input.workspaceId,
      hostId: input.sshTarget.host,
      sourceType: "remote-connect",
      agentKind: input.agentKind,
      displayName: input.displayName,
      workingDirectory: input.workingDirectory,
      connectionState: "online",
      interactionState: "running",
      stateConfidence: "medium",
      outputPreview: `SSH → ${userHost}: ${input.remoteCommand}`,
      controlMode: "control",
      transportRef: {
        processId: ptyProcess.pid,
        tmuxSession: tmuxSessionName,
        tmuxPane: input.tmuxPaneId,
        runtimeId: `ssh-pty:${ptyProcess.pid}`,
        sshHost: input.sshTarget.host,
        sshPort: input.sshTarget.port,
        sshUsername: input.sshTarget.username,
      },
      agentSessionId: input.agentSessionId,
      sshTarget: input.sshTarget,
      remoteCommand: input.remoteCommand,
    });

    const handle = this.createHandle(ptyProcess, {
      stripAlternateScreen: Boolean(tmuxSessionName),
    });

    this.handles.set(agentSession.id, handle);
    this.seedScrollback(agentSession.id, handle, tmuxScrollback);

    ptyProcess.onData((data: string) => {
      if (
        this.handles.get(agentSession.id) !== handle ||
        !this.registry.has(agentSession.id)
      ) {
        return;
      }

      this.noteTerminalProtocolQueries(agentSession.id, handle, data);

      const output = this.normalizePtyOutput(handle, data);
      if (!output) {
        return;
      }

      this.appendScrollback(handle, output);

      for (const listener of handle.dataListeners) {
        listener(output);
      }

      this.registry.appendOutput(agentSession.id, output, "stdout");
    });

    ptyProcess.onExit(({ exitCode }) => {
      if (this.handles.get(agentSession.id) !== handle) {
        return;
      }

      this.handles.delete(agentSession.id);

      if (!this.registry.has(agentSession.id)) {
        return;
      }

      this.registry.markExited(agentSession.id, exitCode, null);
    });

    return this.registry.get(agentSession.id);
  }

  write(
    agentSessionId: string,
    data: string,
    options: PtyRuntimeWriteOptions = {},
  ): Promise<void> {
    if (
      options.terminalProtocolResponse ||
      isTerminalProtocolResponsePayload(data)
    ) {
      return this.writeTerminalProtocolResponse(agentSessionId, data);
    }

    const previous = this.writeQueues.get(agentSessionId) ?? Promise.resolve();
    const operation = previous
      .catch(() => {})
      .then(async () => {
        const handle = this.handles.get(agentSessionId);

        if (!handle) {
          throw new TerminalInputNotWrittenError(
            `没有找到 PTY 运行时: ${agentSessionId}`,
          );
        }

        const expected = options.expectedTerminalSize;
        if (
          expected &&
          (handle.ptyProcess.cols !== expected.cols ||
            handle.ptyProcess.rows !== expected.rows)
        ) {
          this.resize(agentSessionId, expected.cols, expected.rows);
          throw new TerminalInputNotWrittenError(
            "终端已重新适配手机，画面更新后请再次触控",
          );
        }

        if (!isTerminalControlPayload(data)) {
          this.registry.noteUserInput(agentSessionId, data);
        }
        handle.ptyProcess.write(data);
      });
    const queueTail = operation.then(
      () => undefined,
      () => undefined,
    );

    this.writeQueues.set(agentSessionId, queueTail);
    void queueTail.then(() => {
      if (this.writeQueues.get(agentSessionId) === queueTail) {
        this.writeQueues.delete(agentSessionId);
      }
    });

    return operation;
  }

  resize(
    agentSessionId: string,
    cols: number,
    rows: number,
    connectionId?: string,
  ): void {
    const handle = this.handles.get(agentSessionId);

    if (!handle) {
      return;
    }

    if (connectionId) {
      rememberTerminalConnectionSize(
        this.terminalConnectionSizes,
        agentSessionId,
        connectionId,
        cols,
        rows,
      );
    }
    handle.ptyProcess.resize(cols, rows);

    try {
      // Some interactive programs, especially ssh -> tmux, only propagate the
      // new window size after the foreground process receives SIGWINCH.
      process.kill(handle.ptyProcess.pid, "SIGWINCH");
    } catch {
      /* ignore processes that have already exited */
    }
  }

  releaseTerminalConnection(
    agentSessionId: string,
    connectionId: string,
  ): void {
    const restored = widestRemainingTerminalSize(
      this.terminalConnectionSizes,
      agentSessionId,
      connectionId,
    );
    if (!restored) {
      return;
    }

    this.resize(agentSessionId, restored.cols, restored.rows);
  }

  getScrollback(agentSessionId: string): string {
    const handle = this.handles.get(agentSessionId);

    if (!handle) {
      throw new Error(`没有找到 PTY 运行时: ${agentSessionId}`);
    }

    return readPtyScrollback(handle);
  }

  subscribe(
    agentSessionId: string,
    listener: PtyDataListener,
    options?: { replay?: boolean },
  ): () => void {
    const handle = this.handles.get(agentSessionId);

    if (!handle) {
      throw new Error(`没有找到 PTY 运行时: ${agentSessionId}`);
    }

    // Replay scrollback buffer to the new subscriber
    if (options?.replay !== false && handle.scrollbackBytes > 0) {
      const replay = sanitizeReplayForTerminal(readPtyScrollback(handle));
      if (replay) {
        listener(replay);
      }
    }

    handle.dataListeners.add(listener);

    return () => {
      handle.dataListeners.delete(listener);
    };
  }

  has(agentSessionId: string): boolean {
    return this.handles.has(agentSessionId);
  }

  isTmuxClientReady(agentSessionId: string): boolean {
    const handle = this.handles.get(agentSessionId);
    if (!handle) return false;
    if (!handle.localTmuxSessionName || handle.localTmuxClientReady)
      return true;
    // Readiness belongs to this PTY handle, never to a session-ID cache that
    // can outlive reconnect. The shared probe is retried after a timeout.
    void this.waitForTmuxClientReady(agentSessionId).catch(() => {});
    return false;
  }

  async waitForTmuxClientReady(agentSessionId: string): Promise<boolean> {
    const handle = this.handles.get(agentSessionId);

    if (!handle) {
      return false;
    }

    if (!handle.localTmuxSessionName || handle.localTmuxClientReady) {
      return true;
    }

    if (!handle.localTmuxClientReadyWait) {
      const wait = this.waitForLocalTmuxClient(agentSessionId, handle);
      handle.localTmuxClientReadyWait = wait;
      void wait.finally(() => {
        if (this.handles.get(agentSessionId) === handle) {
          handle.localTmuxClientReadyWait = undefined;
        }
      });
    }

    const ready = await handle.localTmuxClientReadyWait;
    return ready && this.handles.get(agentSessionId) === handle;
  }

  kill(agentSessionId: string): void {
    const handle = this.handles.get(agentSessionId);
    if (handle) {
      handle.ptyProcess.kill();
      this.handles.delete(agentSessionId);
    }
    this.writeQueues.delete(agentSessionId);
    this.clearTerminalProtocolReplies(agentSessionId);
  }

  dispose(): void {
    const handles = Array.from(this.handles.values());
    this.handles.clear();
    this.writeQueues.clear();
    this.clearAllTerminalProtocolReplies();

    for (const handle of handles) {
      try {
        handle.ptyProcess.kill();
      } catch {
        // Shutdown must continue even if a PTY exited between collection and kill.
      }
    }
  }

  reconnectRemote(
    agentSessionId: string,
    input: LaunchSshPtyInput,
  ): AgentSessionRecord {
    this.kill(agentSessionId);
    const tmuxSessionName = normalizeTmuxSessionName(input.tmuxSessionName);
    const normalizedInput = { ...input, tmuxSessionName };
    const tmuxScrollback = this.captureRemoteTmuxScrollback(normalizedInput);

    const args = buildSshArgs(input.sshTarget, {
      requestTty: true,
      remoteCommand: input.remoteCommand,
    });
    const userHost = formatSshDestination(input.sshTarget);

    const ptyProcess = pty.spawn("ssh", args, {
      name: "xterm-256color",
      cols: 120,
      rows: 30,
      cwd: process.env.HOME ?? process.cwd(),
      env: buildPtyEnv(),
    });

    const handle = this.createHandle(ptyProcess, {
      stripAlternateScreen: Boolean(tmuxSessionName),
    });
    this.handles.set(agentSessionId, handle);
    this.seedScrollback(agentSessionId, handle, tmuxScrollback);

    this.registry.updateSession(agentSessionId, {
      connectionState: "online",
      interactionState: "running",
      stateConfidence: "medium",
      outputPreview: `重新连接中: SSH → ${userHost}`,
      transportRef: {
        processId: ptyProcess.pid,
        tmuxSession: tmuxSessionName,
        tmuxPane: input.tmuxPaneId,
        runtimeId: `ssh-pty:${ptyProcess.pid}`,
        sshHost: input.sshTarget.host,
        sshPort: input.sshTarget.port,
        sshUsername: input.sshTarget.username,
      },
    });

    ptyProcess.onData((data: string) => {
      if (
        this.handles.get(agentSessionId) !== handle ||
        !this.registry.has(agentSessionId)
      ) {
        return;
      }

      this.noteTerminalProtocolQueries(agentSessionId, handle, data);

      const output = this.normalizePtyOutput(handle, data);
      if (!output) {
        return;
      }

      this.appendScrollback(handle, output);
      for (const listener of handle.dataListeners) {
        listener(output);
      }
      this.registry.appendOutput(agentSessionId, output, "stdout");
    });

    ptyProcess.onExit(({ exitCode }) => {
      if (this.handles.get(agentSessionId) !== handle) {
        return;
      }

      this.handles.delete(agentSessionId);

      if (!this.registry.has(agentSessionId)) {
        return;
      }

      this.registry.markExited(agentSessionId, exitCode, null);
    });

    return this.registry.get(agentSessionId);
  }

  reconnectLocal(
    agentSessionId: string,
    input: LaunchLocalAgentInput,
  ): AgentSessionRecord {
    this.kill(agentSessionId);

    const tmuxSessionName = normalizeTmuxSessionName(input.tmuxSessionName);
    const normalizedInput = { ...input, tmuxSessionName };

    const shell = resolvePreferredShell();
    const resolvedWorkingDirectory = resolveLocalWorkingDirectory(
      input.workingDirectory,
    );
    const spawnPlan = buildLocalSpawnPlan(shell, normalizedInput);
    this.configureLocalTmuxHistory(tmuxSessionName);
    this.configureLocalTmuxMouse(tmuxSessionName);
    const tmuxScrollback = this.captureLocalTmuxScrollback(normalizedInput);
    const ptyProcess = pty.spawn(spawnPlan.file, spawnPlan.args, {
      name: "xterm-256color",
      cols: 120,
      rows: 30,
      cwd: resolvedWorkingDirectory,
      env: spawnPlan.env,
    });

    const handle = this.createHandle(ptyProcess, {
      localTmuxSessionName: tmuxSessionName,
      stripAlternateScreen: Boolean(tmuxSessionName),
    });
    this.handles.set(agentSessionId, handle);
    this.seedScrollback(agentSessionId, handle, tmuxScrollback);

    this.registry.updateSession(agentSessionId, {
      connectionState: "online",
      interactionState: "running",
      stateConfidence: "medium",
      outputPreview: `重新连接中: ${input.command}`,
      workingDirectory: resolvedWorkingDirectory,
      transportRef: {
        processId: ptyProcess.pid,
        tmuxSession: tmuxSessionName,
        tmuxPane: input.tmuxPaneId,
        runtimeId: `pty:${ptyProcess.pid}`,
      },
    });

    ptyProcess.onData((data: string) => {
      if (
        this.handles.get(agentSessionId) !== handle ||
        !this.registry.has(agentSessionId)
      ) {
        return;
      }

      this.noteTerminalProtocolQueries(agentSessionId, handle, data);

      const output = this.normalizePtyOutput(handle, data);
      if (!output) {
        return;
      }

      this.appendScrollback(handle, output);
      for (const listener of handle.dataListeners) {
        listener(output);
      }
      this.registry.appendOutput(agentSessionId, output, "stdout");
    });

    ptyProcess.onExit(({ exitCode }) => {
      if (this.handles.get(agentSessionId) !== handle) {
        return;
      }

      this.handles.delete(agentSessionId);

      if (!this.registry.has(agentSessionId)) {
        return;
      }

      this.registry.markExited(agentSessionId, exitCode, null);
    });

    if (spawnPlan.sendInitialCommand && input.command) {
      ptyProcess.write(input.command + "\n");
    }

    return this.registry.get(agentSessionId);
  }

  getScrollbackDiagnostics(): PtyScrollbackDiagnostics {
    const sessions = [...this.handles.entries()].map(
      ([agentSessionId, handle]) => ({
        agentSessionId,
        droppedScrollbackBytes: handle.droppedScrollbackBytes,
        droppedScrollbackChunks: handle.droppedScrollbackChunks,
        scrollbackBytes: handle.scrollbackBytes,
        scrollbackChunks:
          handle.scrollback.length - (handle.scrollbackStartIndex ?? 0),
      }),
    );

    return {
      activeSessions: sessions.length,
      maxScrollbackBytes: this.maxScrollbackBytes,
      sessions,
      totalDroppedScrollbackBytes: sessions.reduce(
        (sum, session) => sum + session.droppedScrollbackBytes,
        0,
      ),
      totalDroppedScrollbackChunks: sessions.reduce(
        (sum, session) => sum + session.droppedScrollbackChunks,
        0,
      ),
      totalScrollbackBytes: sessions.reduce(
        (sum, session) => sum + session.scrollbackBytes,
        0,
      ),
      truncatedSessionCount: sessions.filter(
        (session) => session.droppedScrollbackChunks > 0,
      ).length,
    };
  }

  private createHandle(
    ptyProcess: pty.IPty,
    options: {
      localTmuxSessionName?: string;
      stripAlternateScreen?: boolean;
    } = {},
  ): PtyHandle {
    return {
      ptyProcess,
      dataListeners: new Set(),
      droppedScrollbackBytes: 0,
      droppedScrollbackChunks: 0,
      localTmuxClientReady: false,
      localTmuxSessionName: options.localTmuxSessionName,
      scrollback: [],
      scrollbackBytes: 0,
      stripAlternateScreen: Boolean(options.stripAlternateScreen),
      terminalProtocolQueryRemainder: "",
    };
  }

  private appendScrollback(handle: PtyHandle, data: string): void {
    appendPtyScrollback(handle, data, this.maxScrollbackBytes);
  }

  private noteTerminalProtocolQueries(
    agentSessionId: string,
    handle: PtyHandle,
    data: string,
  ): void {
    const combined = `${handle.terminalProtocolQueryRemainder}${data}`;
    const remainder = combined.match(/\u001b(?:\[(?:\?)?[\d;]*)?$/u)?.[0] ?? "";
    handle.terminalProtocolQueryRemainder = remainder;
    const completeData = remainder
      ? combined.slice(0, Math.max(0, combined.length - remainder.length))
      : combined;
    const expectedKinds = getTerminalProtocolQueryResponseKinds(completeData);

    if (expectedKinds.length === 0) {
      return;
    }

    const pending = this.pendingTerminalProtocolReplies.get(agentSessionId);
    if (pending) {
      pending.expectedKinds.push(...expectedKinds);
      return;
    }

    let resolve!: () => void;
    const completion = new Promise<void>((done) => {
      resolve = done;
    });
    const timeout = setTimeout(() => {
      const current = this.pendingTerminalProtocolReplies.get(agentSessionId);
      if (!current || current.completion !== completion) {
        return;
      }

      const fallback = buildTerminalProtocolFallback(current.expectedKinds);
      const handle = this.handles.get(agentSessionId);
      if (fallback && handle) {
        // A TUI can start before any browser terminal is mounted. In that
        // case replay sanitization intentionally removes the old query, so
        // no xterm instance can answer it. Use conservative VT replies after
        // the normal browser-response grace period instead of leaving the
        // process blocked forever. A real xterm reply clears this state first.
        this.registry.noteUserInput(agentSessionId, fallback);
        handle.ptyProcess.write(fallback);
      }

      this.pendingTerminalProtocolReplies.delete(agentSessionId);
      current.resolve();
    }, TERMINAL_PROTOCOL_REPLY_TIMEOUT_MS);
    timeout.unref();

    this.pendingTerminalProtocolReplies.set(agentSessionId, {
      completion,
      expectedKinds,
      resolve,
      timeout,
    });
  }

  private writeTerminalProtocolResponse(
    agentSessionId: string,
    data: string,
  ): Promise<void> {
    const pending = this.pendingTerminalProtocolReplies.get(agentSessionId);
    if (!pending) {
      // Responses are only meaningful for a query emitted by this PTY. An
      // xterm instance can finish an old handshake after reconnect, and
      // forwarding that stale reply writes escape fragments into the shell.
      return Promise.resolve();
    }

    const responses = getTerminalProtocolResponses(data);
    const matchingPayload = responses
      .filter((response) => {
        if (pending.expectedKinds[0] !== response.kind) {
          return false;
        }

        pending.expectedKinds.shift();
        return true;
      })
      .map((response) => response.payload)
      .join("");

    if (!matchingPayload) {
      return Promise.resolve();
    }

    const handle = this.handles.get(agentSessionId);
    if (!handle) {
      return Promise.reject(
        new Error(`没有找到 PTY 运行时: ${agentSessionId}`),
      );
    }

    this.registry.noteUserInput(agentSessionId, matchingPayload);
    handle.ptyProcess.write(matchingPayload);
    this.resolveTerminalProtocolReplies(agentSessionId);
    return Promise.resolve();
  }

  private resolveTerminalProtocolReplies(agentSessionId: string): void {
    const pending = this.pendingTerminalProtocolReplies.get(agentSessionId);
    if (!pending) {
      return;
    }

    if (pending.expectedKinds.length > 0) {
      return;
    }

    this.clearTerminalProtocolReplies(agentSessionId);
  }

  private clearTerminalProtocolReplies(agentSessionId: string): void {
    const pending = this.pendingTerminalProtocolReplies.get(agentSessionId);
    if (!pending) {
      return;
    }

    this.pendingTerminalProtocolReplies.delete(agentSessionId);
    clearTimeout(pending.timeout);
    pending.resolve();
  }

  private clearAllTerminalProtocolReplies(): void {
    for (const agentSessionId of this.pendingTerminalProtocolReplies.keys()) {
      this.clearTerminalProtocolReplies(agentSessionId);
    }
  }

  private normalizePtyOutput(handle: PtyHandle, data: string): string {
    return handle.stripAlternateScreen
      ? stripAlternateScreenSwitches(data)
      : data;
  }

  private async waitForLocalTmuxClient(
    agentSessionId: string,
    handle: PtyHandle,
  ): Promise<boolean> {
    const deadline = Date.now() + TMUX_CLIENT_READY_TIMEOUT_MS;

    while (
      Date.now() < deadline &&
      this.handles.get(agentSessionId) === handle
    ) {
      if (await this.isLocalTmuxClientAttached(handle.ptyProcess.pid)) {
        handle.localTmuxClientReady = true;
        return true;
      }

      await sleep(TMUX_CLIENT_READY_POLL_MS);
    }

    return false;
  }

  private async isLocalTmuxClientAttached(
    ptyProcessId: number,
  ): Promise<boolean> {
    try {
      // Session names can change before the first input/readiness probe.
      // Match this handle's exact client PID across attached sessions; a stale
      // launch name must not silently disable mouse or prefix input.
      const { stdout } = await execFileAsync(
        resolveTmuxBinary(),
        ["list-clients", "-F", "#{client_pid}"],
        {
          encoding: "utf8",
          env: buildPtyEnv(),
          timeout: TMUX_CLIENT_READY_POLL_MS * 4,
        },
      );

      return String(stdout)
        .split("\n")
        .some((clientPid) => Number.parseInt(clientPid, 10) === ptyProcessId);
    } catch {
      return false;
    }
  }

  private configureLocalTmuxHistory(tmuxSessionName?: string): void {
    if (!tmuxSessionName) {
      return;
    }

    try {
      execFileSync(
        resolveTmuxBinary(),
        [
          "set-option",
          "-t",
          tmuxSessionName,
          "history-limit",
          String(this.tmuxCaptureLines),
        ],
        {
          stdio: "ignore",
          env: buildPtyEnv(),
          timeout: DEFAULT_TMUX_COMMAND_TIMEOUT_MS,
          killSignal: "SIGKILL",
        },
      );
    } catch {}
  }

  private configureLocalTmuxMouse(tmuxSessionName?: string): void {
    if (!tmuxSessionName) {
      return;
    }

    const tmuxBinary = resolveTmuxBinary();
    const options = {
      stdio: "ignore" as const,
      env: buildPtyEnv(),
      timeout: DEFAULT_TMUX_COMMAND_TIMEOUT_MS,
      killSignal: "SIGKILL" as const,
    };

    try {
      execFileSync(
        tmuxBinary,
        ["set-option", "-ga", "terminal-features", TMUX_MOUSE_FEATURE],
        options,
      );
    } catch {}

    try {
      execFileSync(
        tmuxBinary,
        ["set-option", "-t", tmuxSessionName, "mouse", "on"],
        options,
      );
    } catch {}
  }

  private captureLocalTmuxScrollback(input: LaunchLocalAgentInput): string {
    if (!input.tmuxSessionName) {
      return "";
    }

    const target = input.tmuxPaneId ?? input.tmuxSessionName;

    try {
      return execFileSync(
        resolveTmuxBinary(),
        ["capture-pane", "-p", "-t", target, "-S", `-${this.tmuxCaptureLines}`],
        {
          encoding: "utf8",
          env: buildPtyEnv(),
          timeout: DEFAULT_TMUX_COMMAND_TIMEOUT_MS,
          killSignal: "SIGKILL",
          maxBuffer: Math.max(
            this.maxScrollbackBytes,
            this.tmuxCaptureLines * 1024,
          ),
        },
      );
    } catch {
      return "";
    }
  }

  private captureRemoteTmuxScrollback(input: LaunchSshPtyInput): string {
    if (!input.tmuxSessionName) {
      return "";
    }

    try {
      return execFileSync(
        "ssh",
        buildSshArgs(input.sshTarget, {
          batchMode: true,
          connectTimeoutSeconds: 5,
          remoteCommand: buildRemoteTmuxCaptureCommand(
            input.tmuxSessionName,
            input.tmuxPaneId,
            this.tmuxCaptureLines,
          ),
        }),
        {
          encoding: "utf8",
          env: buildPtyEnv(),
          timeout: DEFAULT_TMUX_COMMAND_TIMEOUT_MS * 2,
          killSignal: "SIGKILL",
          maxBuffer: Math.max(
            this.maxScrollbackBytes,
            this.tmuxCaptureLines * 1024,
          ),
        },
      );
    } catch {
      return "";
    }
  }

  private seedScrollback(
    agentSessionId: string,
    handle: PtyHandle,
    scrollback: string,
  ): void {
    if (!scrollback.trim()) {
      return;
    }

    const normalizedScrollback = scrollback.endsWith("\n")
      ? scrollback
      : `${scrollback}\n`;

    this.appendScrollback(handle, normalizedScrollback);
    this.registry.appendOutput(agentSessionId, normalizedScrollback, "stdout");
  }
}
