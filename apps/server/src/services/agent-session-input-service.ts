import type {
  AgentSessionRecord,
  TerminalPointerInput,
} from "@agent-orchestrator/shared";

import type { AgentSessionRegistry } from "./agent-session-registry.js";
import type { LocalProcessRuntimeManager } from "./local-process-runtime-manager.js";
import type { LocalTmuxAdapter } from "./local-tmux-adapter.js";
import type { LocalTmuxInputRouter } from "./local-tmux-input-router.js";
import type { PtyRuntimeManager } from "./pty-runtime-manager.js";
import type { SshRuntimeManager } from "./ssh-runtime-manager.js";
import { TerminalInputNotWrittenError } from "./terminal-input-not-written.js";
import {
  isTerminalFocusPayload,
  isTerminalMousePayload,
  isTerminalPtyControlPayload,
  isTerminalPointerInput,
  stripTerminalResponsePayload,
} from "./terminal-control-filter.js";

interface AgentSessionInputServiceOptions {
  registry: Pick<AgentSessionRegistry, "get">;
  tmuxAdapter: Pick<LocalTmuxAdapter, "writeInput">;
  localTmuxInputRouter: Pick<LocalTmuxInputRouter, "write">;
  sshRuntimeManager: Pick<SshRuntimeManager, "writeInput">;
  ptyRuntimeManager: Pick<PtyRuntimeManager, "has" | "write">;
  processRuntimeManager: Pick<LocalProcessRuntimeManager, "writeInput">;
}

const BRACKETED_PASTE_START = "\x1b[200~";
const BRACKETED_PASTE_END = "\x1b[201~";
const PTY_PROMPT_SETTLE_MS = 50;

/**
 * Mark automated prompts as one paste operation so TUI paste-burst detection
 * cannot absorb a following Enter as part of the pasted text.
 */
export function buildInteractivePromptInput(prompt: string): string {
  return `${BRACKETED_PASTE_START}${prompt}${BRACKETED_PASTE_END}`;
}

function waitForPtyPromptToSettle(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, PTY_PROMPT_SETTLE_MS));
}

export class AgentSessionInputService {
  constructor(private readonly options: AgentSessionInputServiceOptions) {}

  private getInputTarget(sessionId: string): AgentSessionRecord {
    try {
      return this.options.registry.get(sessionId);
    } catch (error) {
      throw new TerminalInputNotWrittenError(
        error instanceof Error ? error.message : "没有找到终端会话",
      );
    }
  }

  async writePointer(
    sessionId: string,
    pointer: TerminalPointerInput,
  ): Promise<void> {
    if (!isTerminalPointerInput(pointer)) {
      throw new TerminalInputNotWrittenError("触控坐标或终端尺寸无效");
    }
    const session = this.getInputTarget(sessionId);
    if (
      session.controlMode === "observe" ||
      session.connectionState === "offline" ||
      session.interactionState === "exited"
    ) {
      throw new TerminalInputNotWrittenError("当前终端暂不可写");
    }
    if (
      !session.transportRef?.tmuxSession ||
      session.sourceType === "remote-tmux-discovered" ||
      !this.options.ptyRuntimeManager.has(sessionId)
    ) {
      throw new TerminalInputNotWrittenError("需要附着 tmux 终端后才能触控");
    }
    const expectedTerminalSize = { cols: pointer.cols, rows: pointer.rows };
    if (session.sshTarget) {
      await this.options.ptyRuntimeManager.write(sessionId, pointer.input, {
        expectedTerminalSize,
      });
      return;
    }
    await this.options.localTmuxInputRouter.write(
      session,
      { input: pointer.input },
      { forcePty: true, expectedTerminalSize },
    );
  }

  async write(sessionId: string, input: string): Promise<AgentSessionRecord> {
    const agentSession = this.getInputTarget(sessionId);
    const sanitizedInput = stripTerminalResponsePayload(input);
    if (!sanitizedInput) {
      return agentSession;
    }

    const sanitizedBody = { input: sanitizedInput };
    if (agentSession.sourceType === "remote-tmux-discovered") {
      if (isTerminalMousePayload(sanitizedInput)) {
        throw new TerminalInputNotWrittenError(
          "需要附着 tmux 终端后才能使用鼠标或触控操作",
        );
      }
      return this.options.tmuxAdapter.writeInput(agentSession, sanitizedBody);
    }
    if (
      agentSession.sourceType === "remote-connect" &&
      agentSession.transportRef?.runtimeId?.startsWith("ssh:")
    ) {
      return this.options.sshRuntimeManager.writeInput(
        sessionId,
        sanitizedBody,
      );
    }
    if (agentSession.transportRef?.tmuxSession && !agentSession.sshTarget) {
      if (isTerminalFocusPayload(sanitizedInput)) {
        return agentSession;
      }
      if (isTerminalPtyControlPayload(sanitizedInput)) {
        return this.options.localTmuxInputRouter.write(
          agentSession,
          sanitizedBody,
          { forcePty: true },
        );
      }
      return this.options.localTmuxInputRouter.write(
        agentSession,
        sanitizedBody,
      );
    }
    if (this.options.ptyRuntimeManager.has(sessionId)) {
      await this.options.ptyRuntimeManager.write(sessionId, sanitizedInput);
      return this.options.registry.get(sessionId);
    }
    return this.options.processRuntimeManager.writeInput(
      sessionId,
      sanitizedBody,
    );
  }

  /**
   * Deliver a prompt and submit it using the terminal semantics supported by
   * the target runtime. Interactive PTY/tmux sessions need a distinct Enter
   * write because some TUI clients consume a same-packet CR as plain input.
   * Legacy direct process/SSH pipes instead receive one newline-delimited
   * payload so they do not get an extra blank command.
   */
  async writePrompt(
    sessionId: string,
    prompt: string,
  ): Promise<AgentSessionRecord> {
    const agentSession = this.options.registry.get(sessionId);
    const isInteractiveTerminal =
      this.options.ptyRuntimeManager.has(sessionId) ||
      agentSession.sourceType === "remote-tmux-discovered" ||
      Boolean(agentSession.transportRef?.tmuxSession);

    if (!isInteractiveTerminal) {
      return this.write(sessionId, `${prompt}\n`);
    }

    await this.write(sessionId, buildInteractivePromptInput(prompt));
    // node-pty queues writes asynchronously and exposes no drain callback.
    // Give the paste frame one short event boundary before submitting it.
    if (this.options.ptyRuntimeManager.has(sessionId)) {
      await waitForPtyPromptToSettle();
    }
    return this.write(sessionId, "\r");
  }
}
