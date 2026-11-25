import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";

import {
  getMobileSessionStateLabel,
  getMobileSessionSummary,
  MobileAttentionGroupSection,
  MobileSessionCard,
  NarrowMobileWorkbenchPage,
  sortMobileSessionPickerSessions,
  sortMobileSessionsByAttention,
} from "./NarrowMobileWorkbenchPage.js";
import { MobileSessionSwitcher } from "./MobileSessionSwitcher.js";

describe("MobileWorkbenchPage", () => {
  it("renders a single accessible list with the current session selected", () => {
    const sessions = [
      {
        id: "active",
        workspaceId: "default",
        sourceType: "local" as const,
        agentKind: "codex",
        displayName: "Active Codex",
        connectionState: "online" as const,
        interactionState: "running" as const,
      },
      {
        id: "ready",
        workspaceId: "default",
        sourceType: "local" as const,
        agentKind: "shell",
        displayName: "Ready Shell",
        connectionState: "online" as const,
        interactionState: "idle" as const,
      },
    ];

    const markup = renderToStaticMarkup(
      createElement(MobileSessionSwitcher, {
        activeSession: sessions[0],
        getStatusLabel: getMobileSessionStateLabel,
        search: "",
        onSearchChange: () => {},
        sessions,
        sessionGroups: { groups: [], assignments: {}, collapsedGroupIds: [] },
        onSelectSession: () => {},
      }),
    );

    assert.doesNotMatch(markup, /<select/);
    assert.match(markup, /<nav aria-label="选择终端会话"/);
    assert.equal((markup.match(/class="phone-terminal-session-entry"/g) ?? []).length, 2);
    assert.match(markup, /aria-current="true"[^>]*>.*Active Codex.*执行中/);
  });

  it("groups sessions in the mobile picker when custom groups exist", () => {
    const sessions = [
      {
        id: "backend",
        workspaceId: "default",
        sourceType: "local" as const,
        agentKind: "codex",
        displayName: "Backend Agent",
        connectionState: "online" as const,
        interactionState: "idle" as const,
      },
      {
        id: "frontend",
        workspaceId: "default",
        sourceType: "local" as const,
        agentKind: "codex",
        displayName: "Frontend Agent",
        connectionState: "online" as const,
        interactionState: "idle" as const,
      },
    ];

    const markup = renderToStaticMarkup(
      createElement(MobileSessionSwitcher, {
        activeSession: sessions[0],
        getStatusLabel: getMobileSessionStateLabel,
        search: "",
        onSearchChange: () => {},
        sessions,
        sessionGroups: {
          groups: [
            { id: "group-backend", name: "后端" },
            { id: "group-frontend", name: "前端" },
          ],
          assignments: {
            "session:backend": "group-backend",
            "session:frontend": "group-frontend",
          },
          collapsedGroupIds: [],
        },
        onSelectSession: () => {},
      }),
    );

    assert.match(markup, /phone-terminal-session-group/);
    assert.match(markup, /后端/);
    assert.match(markup, /前端/);
    assert.match(markup, /Backend Agent/);
    assert.match(markup, /Frontend Agent/);
    assert.equal((markup.match(/class="phone-terminal-session-entry"/g) ?? []).length, 2);
  });

  it("presents mobile board sessions as compact terminal cards", () => {
    const markup = renderToStaticMarkup(
      createElement(MobileSessionCard, {
        session: {
          id: "mobile-card",
          workspaceId: "default",
          sourceType: "local",
          agentKind: "codex",
          displayName: "Review agent",
          connectionState: "online",
          interactionState: "idle",
          hasUnreadCompletion: true,
          workingDirectory: "/data01/home/tester/projects/coding_kanban",
          projectName: "coding_kanban",
          gitBranch: "feature/mobile-card",
          gitChangedFiles: 3,
          gitAddedLines: 18,
          gitDeletedLines: 4,
          lastUserMessageSummary: "把桌面终端卡片适配到手机端",
          lastAgentMessageSummary: "正在整理紧凑的状态与预览层级",
          outputPreview: "first\nsecond\nthird\nfourth",
        },
        onOpen: () => {},
      }),
    );

    assert.match(markup, /mobile-session-card--review/);
    assert.match(markup, /mobile-session-card-state[^>]*>待验收</);
    assert.match(markup, /mobile-session-card-summary-row[^>]*>.*任务/);
    assert.match(markup, /把桌面终端卡片适配到手机端/);
    assert.match(markup, /mobile-session-card-summary-row--agent/);
    assert.match(markup, /正在整理紧凑的状态与预览层级/);
    assert.match(markup, /feature\/mobile-card/);
    assert.match(markup, /3 文件/);
    assert.match(markup, /\+18/);
    assert.match(markup, /-4/);
    assert.match(markup, /aria-label="Review agent 终端轻量预览"/);
    assert.doesNotMatch(markup, /first/);
    assert.match(markup, /second/);
    assert.match(markup, /third/);
    assert.match(markup, /fourth/);

    const css = readFileSync(new URL("../app.css", import.meta.url), "utf8");
    assert.match(
      css,
      /\.mobile-session-card-terminal\s*{[^}]*font-family:[^}]*IBM Plex Mono/s,
    );
    assert.match(
      css,
      /\.mobile-session-card:active\s*{[^}]*transform:\s*scale\(0\.99\)/s,
    );
  });

  it("collapses each mobile attention group from its status header", () => {
    const sessions = [
      {
        id: "review-session",
        workspaceId: "default",
        sourceType: "local" as const,
        agentKind: "codex",
        displayName: "Review session",
        connectionState: "online" as const,
        interactionState: "idle" as const,
        hasUnreadCompletion: true,
        outputPreview: "等待验收",
      },
    ];

    const collapsedMarkup = renderToStaticMarkup(
      createElement(MobileAttentionGroupSection, {
        collapsed: true,
        group: {
          id: "review",
          label: "待验收",
          description: "Agent 已完成，等待查看",
        },
        onOpenSession: () => {},
        onToggle: () => {},
        sessions,
      }),
    );

    assert.match(collapsedMarkup, /aria-expanded="false"/);
    assert.match(
      collapsedMarkup,
      /aria-controls="mobile-attention-group-review"/,
    );
    assert.match(
      collapsedMarkup,
      /mobile-attention-group-chevron mobile-attention-group-chevron--collapsed/,
    );
    assert.match(
      collapsedMarkup,
      /class="mobile-session-list" hidden="" id="mobile-attention-group-review"/,
    );
    assert.doesNotMatch(collapsedMarkup, /data-session-id="review-session"/);

    const expandedMarkup = renderToStaticMarkup(
      createElement(MobileAttentionGroupSection, {
        collapsed: false,
        group: {
          id: "review",
          label: "待验收",
          description: "Agent 已完成，等待查看",
        },
        onOpenSession: () => {},
        onToggle: () => {},
        sessions,
      }),
    );

    assert.match(expandedMarkup, /aria-expanded="true"/);
    assert.match(expandedMarkup, /class="mobile-attention-group-chevron"/);
    assert.match(expandedMarkup, /id="mobile-attention-group-review"/);
    assert.match(expandedMarkup, /data-session-id="review-session"/);

    const css = readFileSync(new URL("../app.css", import.meta.url), "utf8");
    assert.match(
      css,
      /\.mobile-attention-group-toggle\s*{[^}]*min-height:\s*52px;/s,
    );
    assert.match(
      css,
      /\.mobile-attention-group-toggle:active\s*{[^}]*background:/s,
    );
  });

  it("ignores persisted Codex summaries on OpenCode mobile cards", () => {
    assert.equal(
      getMobileSessionSummary({
        id: "opencode-summary",
        workspaceId: "default",
        sourceType: "local",
        agentKind: "opencode",
        displayName: "OpenCode",
        connectionState: "online",
        interactionState: "running",
        transportRef: { tmuxSession: "opencode-tmux" },
        lastAgentMessageSummary: "错误匹配的 Codex 回复",
        outputPreview: "OpenCode 正在等待输入",
      }),
      "OpenCode 正在等待输入",
    );
  });

  it("opens on the terminal with a compact composer and secondary actions closed", () => {
    const markup = renderToStaticMarkup(
      createElement(NarrowMobileWorkbenchPage, {
        activeSessionId: "mobile-session",
        isLoading: false,
        sessions: [
          {
            id: "mobile-session",
            workspaceId: "default",
            sourceType: "local",
            agentKind: "codex",
            displayName: "Mobile Codex",
            connectionState: "online",
            interactionState: "idle",
          },
        ],
        onSwitchSession: () => {},
      }),
    );
    assert.match(markup, /Mobile Codex/);
    assert.match(markup, /mobile-terminal-surface/);
    assert.match(markup, /aria-label="输入文字或命令"/);
    assert.match(markup, /aria-label="更多操作"/);
    assert.doesNotMatch(markup, /role="toolbar"|手机端主导航/);
  });

  it("sorts response and review sessions ahead of executing and ready sessions", () => {
    const sessions = [
      {
        id: "ready",
        workspaceId: "default",
        sourceType: "local" as const,
        agentKind: "shell",
        displayName: "Ready",
        connectionState: "online" as const,
        interactionState: "idle" as const,
      },
      {
        id: "running",
        workspaceId: "default",
        sourceType: "local" as const,
        agentKind: "codex",
        displayName: "Running",
        connectionState: "online" as const,
        interactionState: "running" as const,
      },
      {
        id: "review",
        workspaceId: "default",
        sourceType: "local" as const,
        agentKind: "codex",
        displayName: "Review",
        connectionState: "online" as const,
        interactionState: "idle" as const,
        hasUnreadCompletion: true,
      },
      {
        id: "response",
        workspaceId: "default",
        sourceType: "local" as const,
        agentKind: "copilot",
        displayName: "Response",
        connectionState: "online" as const,
        interactionState: "awaiting_input" as const,
      },
    ];

    assert.deepEqual(
      sortMobileSessionsByAttention(sessions).map((session) => session.id),
      ["response", "review", "running", "ready"],
    );
  });

  it("sorts the session picker by name so activity changes do not move a row", () => {
    const sessions = [
      {
        id: "running-zulu",
        workspaceId: "default",
        sourceType: "local" as const,
        agentKind: "codex",
        displayName: "Zulu running",
        connectionState: "online" as const,
        interactionState: "running" as const,
      },
      {
        id: "ready-zulu",
        workspaceId: "default",
        sourceType: "local" as const,
        agentKind: "shell",
        displayName: "Zulu ready",
        connectionState: "online" as const,
        interactionState: "idle" as const,
      },
      {
        id: "running-alpha",
        workspaceId: "default",
        sourceType: "local" as const,
        agentKind: "codex",
        displayName: "alpha running",
        connectionState: "online" as const,
        interactionState: "running" as const,
      },
      {
        id: "ready-alpha",
        workspaceId: "default",
        sourceType: "local" as const,
        agentKind: "shell",
        displayName: "alpha ready",
        connectionState: "online" as const,
        interactionState: "idle" as const,
      },
      {
        id: "response",
        workspaceId: "default",
        sourceType: "local" as const,
        agentKind: "copilot",
        displayName: "Needs response",
        connectionState: "online" as const,
        interactionState: "awaiting_input" as const,
      },
    ];

    assert.deepEqual(
      sortMobileSessionPickerSessions(sessions).map((session) => session.id),
      [
        "ready-alpha",
        "running-alpha",
        "response",
        "ready-zulu",
        "running-zulu",
      ],
    );
  });
});
