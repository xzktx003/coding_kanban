import { expect, test } from "@playwright/test";
import { liveStream } from "./session-sse-fixture";
import { installSessionUxFixture, seedSessionUx } from "./session-ux-fixture";

const threadId = "ux-0";
const turnId = "mcp-detail-turn";
const cwd = "/fixture/项目/very-long-project-path-for-ui-regression";
const call = {
  type: "mcpToolCall",
  id: "lookup",
  server: "fixture",
  tool: "lookup",
  status: "completed",
  arguments: {},
  result: null,
  error: null,
  durationMs: 42,
  transcriptMetadataOnly: true,
};
const expected = {
  threadId,
  turnId,
  itemId: call.id,
  expectedType: "mcpToolCall",
};

for (const width of [390, 1440]) {
  test.describe(`${width}px MCP detail`, () => {
    test.use({
      viewport: { width, height: 844 },
      isMobile: width === 390,
      hasTouch: width === 390,
    });
    test("loads only the selected result and releases it when the activity is closed", async ({
      page,
      baseURL,
    }, info) => {
      const fixture = await installSessionUxFixture(page, 1);
      const stream = await liveStream(page, baseURL!);
      let reads = 0;
      const errors: string[] = [];
      page.on("pageerror", (error) => errors.push(error.message));
      await page.route("**/api/**/thread/item-detail", (route) => {
        expect(route.request().postDataJSON()).toEqual(expected);
        reads++;
        if (reads === 1)
          return route.fulfill({
            status: 502,
            json: { error: "DETAIL_PROTOCOL_ERROR" },
          });
        return route.fulfill({
          json: {
            threadId,
            turnId,
            itemId: call.id,
            item: {
              ...call,
              transcriptMetadataOnly: false,
              result: {
                content: [{ type: "text", text: `Saved tool result ${reads}` }],
                structuredContent: null,
                _meta: null,
              },
            },
          },
        });
      });
      try {
        await page.goto("/?mode=session", { waitUntil: "domcontentloaded" });
        await page
          .locator('.session-mode [contenteditable="true"]')
          .first()
          .waitFor();
        await seedSessionUx(page, 1, { sidebarOpen: false });
        await page.evaluate(
          async ({ threadId, cwd }) => {
            const mounted = (path: string) =>
              performance
                .getEntriesByType("resource")
                .findLast((entry) => new URL(entry.name).pathname === path)
                ?.name ?? path;
            const { useAgentCenterStore } = await import(
              mounted("/src/session-mode/stores/useAgentCenterStore.ts")
            );
            const { useCodexStore } = await import(
              mounted("/src/session-mode/components/codex/stores/index.ts")
            );
            useAgentCenterStore.getState().addAgentCard(
              {
                kind: "codex",
                id: threadId,
                cwd,
                preview: "工具详情验收",
              },
              { activate: true },
            );
            useCodexStore.setState({
              currentThreadId: threadId,
              historyLoadedMap: { [threadId]: true },
            });
          },
          { threadId, cwd },
        );
        await expect(page.locator(".codex-presentation")).toBeVisible();
        await expect.poll(stream.connections).toBe(1);
        stream.emit(1, {
          method: "turn/started",
          params: {
            threadId,
            turn: { id: turnId, status: "inProgress", items: [] },
          },
        });
        stream.emit(2, {
          method: "item/started",
          params: {
            threadId,
            turnId,
            item: {
              type: "commandExecution",
              id: "waiting-command",
              command: "pwd",
              cwd,
              commandActions: [],
              status: "inProgress",
              aggregatedOutput: null,
              exitCode: null,
            },
          },
        });
        stream.emit(3, {
          method: "item/completed",
          params: { threadId, turnId, item: call },
        });
        const group = page.locator(
          `.codex-native-activity-group[data-turn-id="${turnId}"]`,
        );
        const groupButton = group.getByRole("button", {
          name: "正在运行 pwd",
          exact: true,
        });
        await groupButton.click();
        const tool = group.getByRole("button", { name: "Lookup", exact: true });
        await expect(tool).toHaveAttribute("aria-expanded", "false");
        expect(reads).toBe(0);
        if (width === 390) await tool.tap();
        else await tool.press("Enter");
        await group.getByRole("button", { name: "重试", exact: true }).click();
        await expect(
          group.getByText("Saved tool result 2", { exact: true }),
        ).toBeVisible();
        await page.screenshot({ path: info.outputPath("mcp-result.png") });
        await groupButton.click();
        await expect(
          group.getByText("Saved tool result 2", { exact: true }),
        ).toHaveCount(0);
        await groupButton.click();
        await expect(tool).toHaveAttribute("aria-expanded", "true");
        await expect(
          group.getByText("Saved tool result 2", { exact: true }),
        ).toHaveCount(0);
        expect(reads).toBe(2);
        await group
          .getByRole("button", { name: "加载详情", exact: true })
          .click();
        await expect(
          group.getByText("Saved tool result 3", { exact: true }),
        ).toBeVisible();
        expect(reads).toBe(3);
        expect(
          fixture.calls.filter(({ path }) =>
            /\/turn\/(start|steer|interrupt)$/.test(path),
          ),
        ).toEqual([]);
        expect(errors).toEqual([]);
      } finally {
        await stream.close();
      }
    });
  });
}
