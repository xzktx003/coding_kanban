import type {
  AgentSessionRecord,
  StdinAgentSessionInput,
} from "@agent-orchestrator/shared";

import type { AgentSessionRegistry } from "./agent-session-registry.js";
import type { LocalTmuxAdapter } from "./local-tmux-adapter.js";
import type { TmuxClientPromptBinding } from "./local-tmux-adapter.js";
import { TerminalInputNotWrittenError } from "./terminal-input-not-written.js";
import {
  isTerminalMouseMotionPayload,
  isTerminalProtocolResponsePayload,
} from "./terminal-control-filter.js";
import type {
  PtyRuntimeManager,
  PtyRuntimeWriteOptions,
} from "./pty-runtime-manager.js";

interface LocalTmuxInputRouterDependencies {
  registry: Pick<AgentSessionRegistry, "get">;
  tmuxAdapter: Pick<LocalTmuxAdapter, "clearInputState" | "writeInput"> &
    Partial<Pick<LocalTmuxAdapter, "getClientPromptBinding">>;
  ptyRuntimeManager: Pick<PtyRuntimeManager, "has"> & {
    write(
      agentSessionId: string,
      input: string,
      options?: PtyRuntimeWriteOptions,
    ): void | Promise<void>;
  } & Partial<
      Pick<PtyRuntimeManager, "waitForTmuxClientReady" | "isTmuxClientReady">
    >;
}

interface LocalTmuxInputOptions {
  forcePty?: boolean;
  expectedTerminalSize?: PtyRuntimeWriteOptions["expectedTerminalSize"];
}

function isTmuxPrefixInput(input: string): boolean {
  return input === "\x01" || input === "\x02";
}

function isTmuxClientEscapeInput(input: string): boolean {
  return input === "\x1b";
}

function isTmuxClientCancelInput(input: string): boolean {
  return input === "\x03";
}

function requiresTmuxPaneAdapter(input: string): boolean {
  // tmux clients without extended-keys support consume CSI-u modified keys
  // before they reach the active pane. send-keys -l preserves these bytes.
  return /^(?:\x1b\[\d+(?:;\d+)+u)+$/u.test(input);
}

function containsTmuxClientPromptTerminator(input: string): boolean {
  return /[\r\n\x03]/u.test(input);
}

const DEFAULT_TMUX_CLIENT_PROMPT_INPUTS = new Set([
  "\x06",
  "$",
  "'",
  ",",
  ".",
  "/",
  ":",
  "f",
]);
export class LocalTmuxInputRouter {
  private readonly bracketedPasteSessions = new Set<string>();
  private readonly clientPromptBySessionId = new Map<
    string,
    TmuxClientPromptBinding
  >();
  private readonly pendingPrefixSessionIds = new Set<string>();
  private readonly writeQueues = new Map<string, Promise<void>>();

  constructor(
    private readonly dependencies: LocalTmuxInputRouterDependencies,
  ) {}

  write(
    agentSession: AgentSessionRecord,
    input: StdinAgentSessionInput,
    options: LocalTmuxInputOptions = {},
  ): Promise<AgentSessionRecord> {
    if (isTerminalMouseMotionPayload(input.input)) {
      return Promise.resolve(this.dependencies.registry.get(agentSession.id));
    }

    if (isTerminalProtocolResponsePayload(input.input)) {
      return this.writeTerminalProtocolResponse(agentSession, input);
    }

    return this.enqueue(agentSession.id, () =>
      this.writeNow(agentSession, input, options),
    );
  }

  clear(agentSessionId: string): Promise<void> {
    return this.enqueue(agentSessionId, async () => {
      this.bracketedPasteSessions.delete(agentSessionId);
      const hadPendingPrefix =
        this.pendingPrefixSessionIds.delete(agentSessionId);
      const hadClientPrompt =
        this.clientPromptBySessionId.delete(agentSessionId);

      try {
        if (
          (hadPendingPrefix || hadClientPrompt) &&
          this.dependencies.ptyRuntimeManager.has(agentSessionId)
        ) {
          // Escape cancels tmux's one-shot prefix state. Ctrl+C is reserved
          // for an open tmux command/confirm prompt; sending it for a bare
          // prefix can leak an interrupt into the active pane instead.
          const cleanupInputs = [
            ...(hadPendingPrefix ? ["\x1b"] : []),
            ...(hadClientPrompt ? ["\x03"] : []),
          ];
          for (const cleanupInput of cleanupInputs) {
            try {
              await this.dependencies.ptyRuntimeManager.write(
                agentSessionId,
                cleanupInput,
              );
            } catch {
              // The PTY can exit between has() and write(); state cleanup must
              // still complete so reconnect and delete operations can proceed.
            }
          }
        }
      } finally {
        this.dependencies.tmuxAdapter.clearInputState(agentSessionId);
      }
    });
  }

  private enqueue<Result>(
    agentSessionId: string,
    operationFactory: () => Promise<Result> | Result,
  ): Promise<Result> {
    const previous = this.writeQueues.get(agentSessionId) ?? Promise.resolve();
    const operation = previous.catch(() => {}).then(operationFactory);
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

  private async writeNow(
    agentSession: AgentSessionRecord,
    input: StdinAgentSessionInput,
    options: LocalTmuxInputOptions,
  ): Promise<AgentSessionRecord> {
    const { registry, ptyRuntimeManager } = this.dependencies;
    const ptyAvailable = ptyRuntimeManager.has(agentSession.id);
    const clientPrompt = this.clientPromptBySessionId.get(agentSession.id);
    const hadClientPrompt = clientPrompt !== undefined;
    const hadPendingPrefix = this.pendingPrefixSessionIds.has(agentSession.id);
    const isPrefixInput = isTmuxPrefixInput(input.input);
    const isClientEscapeInput = isTmuxClientEscapeInput(input.input);
    const isClientCancelInput = isTmuxClientCancelInput(input.input);
    const requiresAttachedClient =
      options.forcePty === true ||
      hadClientPrompt ||
      hadPendingPrefix ||
      isPrefixInput ||
      isClientEscapeInput ||
      isClientCancelInput;
    let ptyReady =
      ptyAvailable &&
      (ptyRuntimeManager.isTmuxClientReady?.(agentSession.id) ?? true);

    if (
      ptyAvailable &&
      !ptyReady &&
      requiresAttachedClient &&
      ptyRuntimeManager.waitForTmuxClientReady
    ) {
      try {
        ptyReady = await ptyRuntimeManager.waitForTmuxClientReady(
          agentSession.id,
        );
      } catch {
        ptyReady = false;
      }
    }

    if (options.expectedTerminalSize) {
      if (!ptyReady) {
        throw new TerminalInputNotWrittenError(
          "tmux 终端正在连接，请稍后再次触控",
        );
      }
      await ptyRuntimeManager.write(agentSession.id, input.input, {
        expectedTerminalSize: options.expectedTerminalSize,
      });
      return registry.get(agentSession.id);
    }

    // A tmux client may consume paste delimiters. Keep the full paste on the
    // pane adapter even if attachment becomes ready between input frames.
    if (
      !requiresAttachedClient &&
      (this.bracketedPasteSessions.has(agentSession.id) ||
        input.input.includes("\x1b[200~"))
    ) {
      if (input.input.includes("\x1b[201~"))
        this.bracketedPasteSessions.delete(agentSession.id);
      else this.bracketedPasteSessions.add(agentSession.id);
      return this.writeThroughAdapter(agentSession, input);
    }

    // Scrollback replay can reach the browser before `tmux attach` has
    // finished. Ordinary text goes straight to the active pane without
    // waiting. Prefix/prompt control still waits for the attached client,
    // because send-keys would deliver those bytes to the pane application.
    if (ptyAvailable && !ptyReady && !requiresAttachedClient) {
      return this.writeThroughAdapter(agentSession, input);
    }

    const prefixCommandInput = input.input.slice(0, 1);
    const openedClientPrompt =
      hadPendingPrefix &&
      (await this.getClientPromptBinding(prefixCommandInput));

    if (hadPendingPrefix) {
      this.pendingPrefixSessionIds.delete(agentSession.id);
    } else if (!hadClientPrompt && isPrefixInput) {
      this.pendingPrefixSessionIds.add(agentSession.id);
    }

    if (
      openedClientPrompt &&
      !containsTmuxClientPromptTerminator(input.input.slice(1))
    ) {
      this.clientPromptBySessionId.set(agentSession.id, openedClientPrompt);
    } else if (
      clientPrompt === "confirm-before" ||
      (clientPrompt === "command-prompt" &&
        containsTmuxClientPromptTerminator(input.input))
    ) {
      this.clientPromptBySessionId.delete(agentSession.id);
    }

    const shouldUsePty =
      (ptyReady && !requiresTmuxPaneAdapter(input.input)) ||
      options.forcePty === true ||
      hadClientPrompt ||
      hadPendingPrefix ||
      isPrefixInput ||
      isClientEscapeInput ||
      isClientCancelInput;

    if (shouldUsePty) {
      if (!ptyReady) {
        this.pendingPrefixSessionIds.delete(agentSession.id);
        this.clientPromptBySessionId.delete(agentSession.id);
        return options.forcePty || hadClientPrompt || openedClientPrompt
          ? registry.get(agentSession.id)
          : this.writeThroughAdapter(agentSession, input);
      }

      await ptyRuntimeManager.write(agentSession.id, input.input);
      return registry.get(agentSession.id);
    }

    try {
      return await this.writeThroughAdapter(agentSession, input);
    } catch (error) {
      if (!ptyRuntimeManager.has(agentSession.id)) {
        throw error;
      }

      await ptyRuntimeManager.write(agentSession.id, input.input);
      return registry.get(agentSession.id);
    }
  }

  private async writeTerminalProtocolResponse(
    agentSession: AgentSessionRecord,
    input: StdinAgentSessionInput,
  ): Promise<AgentSessionRecord> {
    const { ptyRuntimeManager, registry } = this.dependencies;
    const ptyAvailable = ptyRuntimeManager.has(agentSession.id);
    // Protocol replies bypass the input queue and wait for the attached client.
    // Ordinary text can already reach the active pane through the adapter.
    const ptyReady =
      ptyAvailable &&
      ((await ptyRuntimeManager.waitForTmuxClientReady?.(agentSession.id)) ??
        true);
    if (ptyReady && ptyRuntimeManager.has(agentSession.id)) {
      await ptyRuntimeManager.write(agentSession.id, input.input, {
        terminalProtocolResponse: true,
      });
    }
    return registry.get(agentSession.id);
  }

  private async getClientPromptBinding(
    input: string,
  ): Promise<TmuxClientPromptBinding | null> {
    if (!input) {
      return null;
    }

    const detector = this.dependencies.tmuxAdapter.getClientPromptBinding;
    if (!detector) {
      return DEFAULT_TMUX_CLIENT_PROMPT_INPUTS.has(input)
        ? "command-prompt"
        : null;
    }

    try {
      return await detector.call(this.dependencies.tmuxAdapter, input);
    } catch {
      return DEFAULT_TMUX_CLIENT_PROMPT_INPUTS.has(input)
        ? "command-prompt"
        : null;
    }
  }

  private writeThroughAdapter(
    agentSession: AgentSessionRecord,
    input: StdinAgentSessionInput,
  ): Promise<AgentSessionRecord> {
    if (
      this.dependencies.ptyRuntimeManager.has(agentSession.id) &&
      agentSession.transportRef?.tmuxSession
    ) {
      const { tmuxPane: _fixedPane, ...activePaneTarget } =
        agentSession.transportRef;
      return this.dependencies.tmuxAdapter.writeInput(
        {
          ...agentSession,
          transportRef: activePaneTarget,
        },
        input,
      );
    }

    return this.dependencies.tmuxAdapter.writeInput(agentSession, input);
  }
}
