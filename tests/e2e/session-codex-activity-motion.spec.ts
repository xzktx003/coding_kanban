import { expect, test, type Page } from "@playwright/test";
import { liveStream } from "./session-sse-fixture";
import { installSessionUxFixture, seedSessionUx } from "./session-ux-fixture";

const threadId = "ux-0";
const turnId = "motion-turn";
const cwd = "/fixture/项目/very-long-project-path-for-ui-regression";
const start = {
  method: "turn/started",
  params: { threadId, turn: { id: turnId, status: "inProgress", items: [] } },
};
const command = (
  id: string,
  text: string,
  action: object,
  status = "inProgress",
) => ({
  method: status === "inProgress" ? "item/started" : "item/completed",
  params: {
    threadId,
    turnId,
    item: {
      type: "commandExecution",
      id,
      command: text,
      commandActions: [action],
      cwd,
      status,
      aggregatedOutput: null,
      exitCode: status === "completed" ? 0 : null,
    },
  },
});

async function openConversation(page: Page, theme: "dark" | "light") {
  await page.goto("/?mode=session", { waitUntil: "domcontentloaded" });
  await page
    .locator('.session-mode [contenteditable="true"]')
    .first()
    .waitFor();
  await seedSessionUx(page, 1, { sidebarOpen: false });
  await page.evaluate(
    async ({ threadId, cwd, theme }) => {
      const mounted = (path: string) =>
        performance
          .getEntriesByType("resource")
          .findLast((entry) => new URL(entry.name).pathname === path)?.name ??
        path;
      const { useAgentCenterStore } = await import(
        mounted("/src/session-mode/stores/useAgentCenterStore.ts")
      );
      const { useCodexStore } = await import(
        mounted("/src/session-mode/components/codex/stores/index.ts")
      );
      const { useThemeStore } = await import(
        mounted("/src/session-mode/stores/settings/useThemeStore.ts")
      );
      useThemeStore.getState().setTheme(theme);
      useAgentCenterStore.getState().addAgentCard({
        kind: "codex",
        id: threadId,
        cwd,
        preview: "活动行验收",
      });
      useCodexStore.setState({
        currentThreadId: threadId,
        historyLoadedMap: { [threadId]: true },
      });
    },
    { threadId, cwd, theme },
  );
  await expect(page.locator(".codex-presentation").first()).toBeVisible();
}

// Full Chromium gives the background tab real blur/focus events. Headless
// shell reports hasFocus() for both pages even with focus emulation disabled.
test.use({
  channel: "chromium",
  launchOptions: {
    executablePath: process.env.CODEX_ACTIVITY_CHROMIUM,
    ignoreDefaultArgs: [
      "--disable-backgrounding-occluded-windows",
      "--disable-renderer-backgrounding",
    ],
  },
});

for (const width of [390, 740, 1440]) {
  test.describe(`${width}px Codex activity`, () => {
    test.use({
      viewport: { width, height: 844 },
      isMobile: width < 800,
      hasTouch: width < 800,
    });
    test("follows the live operation and closes through the native event stream", async ({
      page,
      baseURL,
    }, info) => {
      const fixture = await installSessionUxFixture(page, 1);
      const stream = await liveStream(page, baseURL!);
      const errors: string[] = [];
      page.on("pageerror", (error) => errors.push(error.message));
      let sequence = 0;
      const emit = (event: object) => stream.emit(++sequence, event);
      const request = (kind: string, payload: object) =>
        stream.envelope(++sequence, kind, payload);
      try {
        await openConversation(page, width === 740 ? "light" : "dark");
        await expect.poll(stream.connections).toBe(1);
        emit(start);
        const thinking = page.locator('[data-codex-turn-status="thinking"]');
        await expect(thinking).toBeVisible();
        await expect(thinking.locator("svg")).toHaveCount(0);
        await expect(thinking.locator(".is-sweeping")).toBeVisible();

        const commentary = {
          type: "agentMessage",
          phase: "commentary",
          id: "comment",
          text: "正在检查项目状态。",
        };
        emit({
          method: "item/completed",
          params: { threadId, turnId, item: commentary },
        });
        const longCommand = `printf '%s' ${"status-check ".repeat(15).trim()}`;
        const shell = { type: "unknown", command: longCommand };
        emit(command("shell", longCommand, shell));
        const row = page.locator(
          `.codex-native-activity-group[data-turn-id="${turnId}"]`,
        );
        const playing = row.locator('[data-playing="true"]');
        await expect(thinking).toHaveCount(0);
        await expect(row.getByRole("status")).toContainText("正在运行 printf");
        await expect(playing).toHaveAttribute(
          "data-activity-motion",
          "command",
        );
        await expect(
          playing.locator(".codex-tool-activity-alternate"),
        ).toHaveCSS("animation-duration", "1.66667s");
        const label = row.locator(
          ".codex-command-summary-label .codex-cadenced-shimmer",
        );
        const layout = await label.evaluate((el) => ({
          overflow: el.scrollWidth > el.clientWidth,
          ellipsis: getComputedStyle(el).textOverflow,
          whiteSpace: getComputedStyle(el).whiteSpace,
        }));
        expect(layout).toEqual({
          overflow: true,
          ellipsis: "ellipsis",
          whiteSpace: "nowrap",
        });
        if (width === 740)
          await page.screenshot({ path: info.outputPath("running-command.png") });

        const read = {
          type: "read",
          command: "cat file.ts",
          name: "file.ts",
          path: `${cwd}/file.ts`,
        };
        emit(command("read", "cat file.ts", read));
        await expect(row.getByRole("status")).toContainText("正在读取 file.ts");
        await expect(playing).toHaveAttribute("data-activity-motion", "read");
        await expect(
          playing.locator(".codex-tool-activity-alternate"),
        ).toHaveCSS("animation-duration", "0.6s");
        emit(command("read", "cat file.ts", read, "completed"));
        await expect(playing).toHaveAttribute(
          "data-activity-motion",
          "command",
        );

        const search = {
          type: "search",
          command: "rg term",
          query: "term",
          path: "./src",
        };
        emit(command("search", "rg term", search));
        await expect(playing).toHaveAttribute("data-activity-motion", "search");
        await expect(
          playing.locator(".codex-tool-activity-alternate"),
        ).toHaveCSS("animation-duration", "1.2s");
        await page.emulateMedia({ reducedMotion: "reduce" });
        await expect(playing).toHaveCount(0);
        await expect(row.locator(".is-sweeping")).toHaveCount(0);
        await page.emulateMedia({ reducedMotion: "no-preference" });
        await expect(playing).toHaveCount(1);

        if (width === 1440) {
          const focus = await page.context().newCDPSession(page);
          const background = await page.context().newPage();
          try {
            const otherFocus = await page.context().newCDPSession(background);
            await Promise.all(
              [focus, otherFocus].map((session) =>
                session.send("Emulation.setFocusEmulationEnabled", {
                  enabled: false,
                }),
              ),
            );
            await background.bringToFront();
            await expect
              .poll(() => page.evaluate(() => document.hasFocus()))
              .toBe(false);
            await expect(playing).toHaveCount(0);
            await page.bringToFront();
            await expect(playing).toHaveCount(1);
          } finally {
            await background.close();
            await focus.detach();
          }
        }

        request("codex/approval-request", {
          type: "commandExecution",
          requestId: 1,
          threadId,
          turnId,
          itemId: "search",
          command: "rg term",
          cwd,
          reason: "fixture approval",
        });
        await expect(playing).toHaveCount(0);
        request("codex/pending-requests-snapshot", { requests: [] });
        await expect(playing).toHaveCount(1);
        request("codex/request-user-input", {
          requestId: 2,
          threadId,
          turnId,
          itemId: "question",
          questions: [
            {
              id: "fixture",
              header: "确认",
              question: "选择一项",
              isOther: false,
              isSecret: false,
              options: [],
            },
          ],
        });
        await expect(row.locator(".codex-command-summary-label")).toHaveText(
          "正在等待你的回答",
        );
        await expect(playing).toHaveCount(0);
        request("codex/pending-requests-snapshot", { requests: [] });
        await expect(playing).toHaveAttribute("data-activity-motion", "search");

        emit(command("shell", longCommand, shell, "completed"));
        emit(command("search", "rg term", search, "completed"));
        await expect(row).toHaveAttribute("data-activity-state", "thinking");
        await expect(row.getByRole("status")).toContainText("正在搜索");
        await expect(playing).toHaveCount(0);
        await expect(
          row.locator('[data-activity-motion="search"][data-playing="false"]'),
        ).toHaveCount(1);

        const answer = {
          type: "agentMessage",
          phase: "final_answer",
          id: "answer",
          text: "",
        };
        emit({
          method: "item/started",
          params: { threadId, turnId, item: answer },
        });
        emit({
          method: "item/agentMessage/delta",
          params: { threadId, turnId, itemId: answer.id, delta: "检查完成。" },
        });
        await expect(
          page.getByText("检查完成。", { exact: true }),
        ).toBeVisible();
        await expect(row).toHaveAttribute("data-activity-state", "summary");
        await expect(page.locator("[data-codex-turn-status]")).toHaveCount(0);
        emit({
          method: "turn/completed",
          params: {
            threadId,
            turn: {
              id: turnId,
              status: "completed",
              items: [],
              durationMs: 5000,
            },
          },
        });
        await expect(
          page.locator(`[data-turn-work="${turnId}"]`),
        ).not.toHaveAttribute("data-running", "true");
        const nextTurnId = "cancelled-turn";
        emit({
          ...start,
          params: { threadId, turn: { ...start.params.turn, id: nextTurnId } },
        });
        const next = command("cancel-command", "pwd", {
          type: "unknown",
          command: "pwd",
        });
        emit({ ...next, params: { ...next.params, turnId: nextTurnId } });
        await expect(
          page.locator(`[data-turn-id="${nextTurnId}"] [data-playing="true"]`),
        ).toHaveCount(1);
        emit({
          method: "turn/completed",
          params: {
            threadId,
            turn: {
              id: nextTurnId,
              status: "interrupted",
              items: [],
              durationMs: 500,
            },
          },
        });
        await expect(
          page.locator(`[data-turn-work="${nextTurnId}"]`),
        ).not.toHaveAttribute("data-running", "true");
        emit({
          ...next,
          params: {
            ...next.params,
            turnId: nextTurnId,
            item: { ...next.params.item, id: "late" },
          },
        });
        await expect(
          page.locator('[data-playing="true"], [data-codex-turn-status]'),
        ).toHaveCount(0);
        expect(errors).toEqual([]);
        expect(
          fixture.calls.filter(({ path }) =>
            /\/turn\/(start|steer|interrupt)$/.test(path),
          ),
        ).toEqual([]);
      } finally {
        await stream.close();
      }
    });
  });
}
