import { resolveSessionDataHome } from "./services/session-data-home.js";
import { createSessionThreadLookup } from "./services/session-codex-completion-check.js";
import { SessionRuntimeManager } from "./services/session-runtime-manager.js";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { config as loadDotenv } from "dotenv";

import {
  resolveServerRuntimeConfig,
  resolveServerStorageRuntimeConfig,
  resolveGitAutoPullIntervalMinutes,
} from "./config/server-runtime-config.js";
import { AppVersionService } from "./services/app-version-service.js";
import { ScriptFeishuCompletionSender } from "./services/agent-completion-feishu-notifier.js";
import { GitAutoUpdateService } from "./services/git-auto-update-service.js";
import { scheduleOnlineUpdateFinalizer } from "./services/online-update-finalizer.js";
import { FeishuNotificationSettingsService } from "./services/feishu-notification-settings-service.js";
import { FeishuQuickReplyStore } from "./services/feishu-quick-reply-store.js";
import { FeishuReplyBindingStore } from "./services/feishu-reply-binding-store.js";
import { installGracefulShutdown } from "./services/server-lifecycle.js";
import { FileSessionStateStore } from "./services/session-state-store.js";
import { ensureSharedPackageBuilt } from "./services/shared-package-builder.js";

const currentDirectory = dirname(fileURLToPath(import.meta.url));
const repositoryRoot = resolve(currentDirectory, "../../..");
loadDotenv({ path: resolve(repositoryRoot, ".env"), override: false });

async function awaitGatewayActivation(): Promise<void> {
  const send = process.send?.bind(process);
  if (!send || process.env.KANBAN_GATEWAY_WAIT_FOR_ACTIVATION !== "1") return;
  delete process.env.KANBAN_GATEWAY_WAIT_FOR_ACTIVATION;
  await new Promise<void>((activate, reject) => {
    const cleanup = () => {
      process.off("message", onMessage);
      process.off("disconnect", onDisconnect);
    };
    const onDisconnect = () => {
      cleanup();
      reject(new Error("Gateway watcher disconnected before activation"));
    };
    const onMessage = (message: unknown) => {
      if (message !== "gateway-activate") return;
      cleanup();
      activate();
    };
    process.on("message", onMessage);
    process.once("disconnect", onDisconnect);
    send("gateway-prepared", (error) => {
      if (!error) return;
      cleanup();
      reject(error);
    });
  });
}

async function main(): Promise<void> {
  // Pulls can change shared source and server imports in the same update.
  // Ensure the output is current before importing the app, without rewriting
  // an already-current dist and retriggering legacy tsx watchers.
  await ensureSharedPackageBuilt(repositoryRoot);

  const { buildServer } = await import("./app.js");
  const { host, port } = resolveServerRuntimeConfig(process.env);
  const { appSourceRoot, sessionStatePath } = resolveServerStorageRuntimeConfig(
    process.env,
    repositoryRoot,
  );
  const gitAutoPullIntervalMinutes = resolveGitAutoPullIntervalMinutes(
    process.env,
  );
  // The watcher may load this module graph while the old gateway serves.
  // Defer all runtime, terminal and persistent state work to exclusive activation.
  await awaitGatewayActivation();

  const feishuNotificationSettingsService =
    new FeishuNotificationSettingsService({
      env: process.env,
      statePath: resolve(
        repositoryRoot,
        ".dev-runtime/feishu-notification-settings.json",
      ),
    });
  feishuNotificationSettingsService.activateKanbanDelivery();
  const feishuReplyBindingStore = new FeishuReplyBindingStore({
    statePath: resolve(
      repositoryRoot,
      ".dev-runtime/feishu-reply-bindings.json",
    ),
  });
  const feishuQuickReplyStore = new FeishuQuickReplyStore({
    filePath: resolve(
      appSourceRoot,
      process.env.FEISHU_QUICK_REPLIES_FILE?.trim() ||
        ".dev-runtime/feishu-quick-replies.json",
    ),
  });
  const sessionRuntime = new SessionRuntimeManager(repositoryRoot);
  let sessionRuntimeOrigin: string | undefined;
  try {
    sessionRuntimeOrigin = await sessionRuntime.start();
  } catch (error) {
    console.error(
      "[session-mode]",
      error instanceof Error ? error.message : error,
    );
  }
  const { app } = buildServer({
    sessionRuntimeOrigin,
    ensureSessionRuntime: async () => {
      sessionRuntimeOrigin = await sessionRuntime.start();
      return sessionRuntimeOrigin;
    },
    sessionAttachmentRoot: resolve(
      resolveSessionDataHome(repositoryRoot, process.env.SESSION_DATA_HOME),
      "uploads",
    ),
    appVersionService: new AppVersionService({
      sourceRoot: appSourceRoot,
    }),
    gitAutoUpdateService: new GitAutoUpdateService({
      sourceRoot: appSourceRoot,
      intervalMinutes: gitAutoPullIntervalMinutes,
      scheduleUpdateFinalize: (sourceRoot, targetHead) =>
        scheduleOnlineUpdateFinalizer({
          repositoryRoot,
          sourceRoot,
          targetHead,
        }),
    }),
    sessionStateStore: new FileSessionStateStore(sessionStatePath),
    feishuNotificationSettingsService,
    feishuReplyBindingStore,
    feishuQuickReplyStore,
    ...(process.env.FEISHU_NOTIFY_USER_ID?.trim()
      ? { feishuReplyAllowedUserId: process.env.FEISHU_NOTIFY_USER_ID.trim() }
      : {}),
    feishuCompletionSender: new ScriptFeishuCompletionSender({
      isSessionThread: createSessionThreadLookup({
        origin: () => sessionRuntimeOrigin,
        fetch: globalThis.fetch,
      }),
      scriptPath: resolve(repositoryRoot, "scripts/codex-feishu-notify.mjs"),
      fallbackWorkingDirectory: repositoryRoot,
      deliveryHistory: feishuReplyBindingStore,
      quickRepliesAvailable: () => {
        const settings = feishuNotificationSettingsService.get();
        return (
          settings.destinationType === "user" &&
          settings.replyConfigured &&
          settings.replyEnabled &&
          feishuQuickReplyStore.read().items.length > 0
        );
      },
    }),
  });

  installGracefulShutdown({
    app,
    logError(error) {
      app.log.error(error);
    },
  });

  await app.listen({ port, host });
}

void main().catch((error: unknown) => {
  console.error("[server] startup failed", error);
  process.exit(1);
});
