import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";

import type { AgentSessionRecord } from "@agent-orchestrator/shared";

import { useSettingsStore } from "../session-mode/stores/settings/useSettingsStore.js";
import { TOP_BAR_SETTINGS_SECTIONS, TopBar } from "./TopBar.js";

function installDocumentStub() {
  Object.defineProperty(globalThis, "document", {
    configurable: true,
    value: {
      fullscreenElement: null,
      addEventListener: () => {},
      removeEventListener: () => {},
      documentElement: {
        requestFullscreen: () => Promise.resolve(),
      },
      exitFullscreen: () => Promise.resolve(),
    },
  });
}

function makeSession(
  id: string,
  interactionState:
    | AgentSessionRecord["interactionState"]
    | "awaiting_input" = "running",
): AgentSessionRecord {
  return {
    id,
    workspaceId: "default",
    sourceType: "local",
    agentKind: "codex",
    displayName: id,
    connectionState: "online",
    interactionState,
  } as unknown as AgentSessionRecord;
}

function renderTopBar(overrides: Partial<Parameters<typeof TopBar>[0]> = {}) {
  installDocumentStub();

  return renderToStaticMarkup(
    createElement(TopBar, {
      sessions: [makeSession("alpha"), makeSession("beta")],
      collapsed: false,
      sshHosts: [],
      fileBrowserAvailable: true,
      fileBrowserOpen: false,
      vscodeAvailable: true,
      vscodeOpen: false,
      vscodeIframeCacheMode: "memory-saving",
      vscodeCacheReleaseAvailable: false,
      useLightweightTerminalPreview: true,
      terminalFontSize: 16,
      agentCompletionNotificationsEnabled: false,
      agentCompletionNotificationPermission: "default",
      feishuNotificationSettings: {
        configured: true,
        destinationType: "user",
        enabled: true,
        replyConfigured: true,
        replyEnabled: false,
      },
      feishuNotificationSettingsUpdating: false,
      onToggleCollapsed: () => {},
      onToggleFileBrowser: () => {},
      onToggleVsCode: () => {},
      onToggleVsCodeIframeCacheMode: () => {},
      onReleaseVsCodeIframeCache: () => {},
      onToggleTerminalPreviewMode: () => {},
      onTerminalFontSizeChange: () => {},
      onToggleAgentCompletionNotifications: () => {},
      onToggleFeishuNotifications: () => {},
      onToggleFeishuReplies: () => {},
      onOpenNewSession: () => {},
      onScanTmux: () => {},
      onScanApps: () => {},
      ...overrides,
    }),
  );
}

describe("TopBar", () => {
  it("keeps workbench navigation inside the toolbar when expanded or collapsed", () => {
    for (const collapsed of [false, true]) {
      const markup = renderTopBar({
        showBrand: false,
        collapsed,
        navigation: createElement(
          "div",
          { className: "workbench-header" },
          "模式切换",
        ),
      });
      assert.match(
        markup,
        /<header[^>]*>.*<div class="workbench-header">模式切换<\/div>/,
      );
      assert.equal((markup.match(/<header/g) ?? []).length, 1);
      assert.match(markup, collapsed ? /top-bar-expand/ : /new-session-toggle/);
    }
  });

  it("groups tools, resource tuning, and Feishu notifications under settings", () => {
    assert.deepEqual(
      TOP_BAR_SETTINGS_SECTIONS.map(({ id, label }) => ({ id, label })),
      [
        { id: "tools", label: "工具" },
        { id: "resource", label: "资源调节" },
        { id: "feishu", label: "飞书通知" },
      ],
    );
  });

  it("keeps only grouped high-level actions visible by default", () => {
    const markup = renderTopBar();

    assert.match(markup, /电脑端 Coding Kanban/);
    assert.match(markup, /src="\/houmo-logo.png"/);
    assert.match(markup, /手机端 Coding Kanban/);
    assert.match(markup, /共 <strong>2<\/strong> 个会话/);
    assert.match(markup, /data-testid="new-session-toggle"/);
    assert.match(markup, /data-testid="scan-menu-toggle"/);
    assert.match(markup, /data-testid="settings-menu-toggle"/);
    assert.doesNotMatch(markup, /data-testid="tools-menu-toggle"/);
    assert.doesNotMatch(markup, /完成通知/);
    assert.doesNotMatch(markup, /data-testid="resource-tuning-menu-toggle"/);
    assert.match(markup, /data-testid="terminal-font-size-slider"/);
    assert.match(markup, /aria-label="终端字号"/);
    assert.match(markup, /value="16"/);
    assert.match(markup, /侧边内容/);
    assert.match(markup, /快捷链接/);
    assert.doesNotMatch(markup, /data-testid="file-browser-toggle"/);
    assert.doesNotMatch(markup, /data-testid="vscode-toggle"/);
    assert.doesNotMatch(markup, /VS Code 省内存/);
    assert.doesNotMatch(markup, /释放 VS Code 缓存/);
    assert.doesNotMatch(markup, />资源诊断</);
    assert.doesNotMatch(markup, />轻量预览：开</);
  });

  it("hides the total session count at mobile widths", () => {
    const markup = renderTopBar();
    const css = readFileSync(new URL("../app.css", import.meta.url), "utf8");

    assert.match(markup, /class="stat-item top-bar-session-count"/);
    assert.match(
      css,
      /@media \(max-width: 900px\)[\s\S]*?\.top-bar-session-count\s*\{\s*display:\s*none;/,
    );
  });

  it("keeps desktop chrome compact so split terminals can use more space", () => {
    const css = readFileSync(new URL("../app.css", import.meta.url), "utf8");

    assert.match(
      css,
      /\.top-bar\s*{[^}]*gap:\s*8px;[^}]*padding:\s*6px 10px;/s,
    );
    assert.match(
      css,
      /\.kanban-brand-logo\s*{[^}]*height:\s*24px;[^}]*width:\s*auto;/s,
    );
    assert.match(
      css,
      /\.top-bar-title\s*{[^}]*font-size:\s*14px;[^}]*line-height:\s*24px;/s,
    );
    assert.match(css, /\.main-content\s*{[^}]*padding:\s*6px;/s);
  });

  it("does not render an awaiting-input stat even if stale session data contains that state", () => {
    const markup = renderTopBar({
      sessions: [makeSession("session-1", "awaiting_input")],
      fileBrowserAvailable: false,
      vscodeAvailable: false,
    });

    assert.doesNotMatch(markup, /stat-awaiting/);
    assert.doesNotMatch(markup, /等待输入/);
  });

  it("keeps agent completion notification controls inside the tools menu", () => {
    const markup = renderTopBar({
      agentCompletionNotificationsEnabled: true,
    });

    assert.match(markup, /data-testid="settings-menu-toggle"/);
    assert.doesNotMatch(
      markup,
      /data-testid="agent-completion-notification-toggle"/,
    );
  });

  it("exposes the shared session and terminal notification sound setting", () => {
    const previousMode = useSettingsStore.getState().enableTaskCompleteBeep;
    useSettingsStore.setState({ enableTaskCompleteBeep: "unfocused" });

    try {
      const source = readFileSync(
        new URL("./TopBar.tsx", import.meta.url),
        "utf8",
      );
      assert.match(source, /data-testid="terminal-notification-sound"/);
      assert.match(source, /aria-label="通知音"/);
      assert.match(source, /会话和终端共用任务完成提示音/);
      assert.equal(
        useSettingsStore.getState().enableTaskCompleteBeep,
        "unfocused",
      );
    } finally {
      useSettingsStore.setState({ enableTaskCompleteBeep: previousMode });
    }
  });

  it("omits return-last-focus when no callback is provided", () => {
    const markup = renderTopBar();

    assert.doesNotMatch(markup, /data-testid="return-last-focus"/);
    assert.doesNotMatch(markup, /返回上次/);
  });

  it("renders 返回上次 immediately before the fullscreen toggle when a callback is provided", () => {
    const markup = renderTopBar({
      onReturnToLastFocus: () => {},
    });

    assert.match(
      markup,
      /data-testid="return-last-focus"[^>]*>返回上次<\/button>\s*<button[^>]*data-testid="fullscreen-toggle"/,
    );
  });
});

describe("embedded workbench branding", () => {
  it("keeps terminal actions and statistics without repeating the shell brand", () => {
    const markup = renderTopBar({ showBrand: false });
    assert.doesNotMatch(markup, /src="\/houmo-logo.png"/);
    assert.doesNotMatch(markup, /电脑端 Coding Kanban/);
    assert.match(markup, /data-testid="new-session-toggle"/);
    assert.match(markup, /共 <strong>2<\/strong> 个会话/);
  });
});

describe("toolbar update status", () => {
  for (const collapsed of [false, true]) {
    it(`keeps update feedback in the ${collapsed ? "collapsed" : "expanded"} toolbar`, () => {
      const markup = renderTopBar({
        collapsed,
        updateIndicator: createElement(
          "button",
          { className: "app-update-indicator" },
          "更新",
        ),
      });
      assert.match(
        markup,
        /<header[^>]*>[\s\S]*class="top-bar-update-status"[\s\S]*class="app-update-indicator"/,
      );
      assert.match(markup, /更新/);
    });
  }
});
