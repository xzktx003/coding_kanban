import { expect, test as base, type Page } from "@playwright/test";
import { liveStream } from "./session-sse-fixture";
import { installSessionUxFixture, seedSessionUx } from "./session-ux-fixture";

const test = base.extend<{
  activityStream: Awaited<ReturnType<typeof liveStream>>;
}>({
  activityStream: async ({ page, baseURL }, use) => {
    const stream = await liveStream(page, baseURL!);
    try {
      await use(stream);
    } finally {
      await stream.close();
    }
  },
});

const cwd = "/fixture/项目/very-long-project-path-for-ui-regression";
const item = (
  id: string,
  type: string,
  fields: any,
  method = "item/completed",
) => ({
  method,
  params: {
    threadId: "ux-0",
    turnId: "group-turn",
    startedAtMs: Date.now() - 2000,
    item: { id, type, ...fields },
  },
});
const command = (id: string, status = "completed") =>
  item(
    id,
    "commandExecution",
    {
      command: id,
      commandActions: [],
      cwd,
      status,
      aggregatedOutput:
        status === "completed" ? "checks passed" : "live output",
      durationMs: status === "completed" ? 2000 : null,
      exitCode: status === "completed" ? 0 : null,
    },
    status === "inProgress" ? "item/started" : "item/completed",
  );
const read = item("read", "commandExecution", {
  command: "cat file.ts",
  commandActions: [
    {
      type: "read",
      command: "cat file.ts",
      name: "file.ts",
      path: `${cwd}/file.ts`,
    },
  ],
  cwd,
  status: "completed",
  aggregatedOutput: "source",
  exitCode: 0,
  durationMs: 3,
});
const mcp = item("mcp", "mcpToolCall", {
  server: "fixture",
  tool: "lookup",
  status: "completed",
  arguments: { query: "ownership" },
  result: { content: [{ type: "text", text: "Owned tool result" }] },
  durationMs: 10,
});
const patch = item("patch", "fileChange", {
  status: "completed",
  changes: [
    {
      path: `${cwd}/file.py`,
      kind: { type: "update", move_path: null },
      diff: "@@ -115 +115 @@\n-old = 1\n+new = 2\n",
    },
  ],
});
const start = {
  method: "turn/started",
  params: {
    threadId: "ux-0",
    turn: { id: "group-turn", status: "inProgress", items: [] },
  },
};

async function state(page: Page, theme: string, events: any[]) {
  await page.evaluate(
    async ({ theme, events }) => {
      const module = (path: string) =>
        import(
          performance
            .getEntriesByType("resource")
            .findLast((e) => new URL(e.name).pathname === path)?.name ?? path
        );
      const { useThemeStore } = await module(
          "/src/session-mode/stores/settings/useThemeStore.ts",
        ),
        { useCodexStore } = await module(
          "/src/session-mode/components/codex/stores/index.ts",
        ),
        { useLayoutStore } = await module(
          "/src/session-mode/stores/useLayoutStore.ts",
        ),
        { useAgentCenterStore } = await module(
          "/src/session-mode/stores/useAgentCenterStore.ts",
        );
      useThemeStore.getState().setTheme(theme);
      useLayoutStore.setState({
        view: "agent",
        isSidebarOpen: false,
        isRightPanelOpen: false,
      });
      useAgentCenterStore.getState().addAgentCard({
        kind: "codex",
        id: "ux-0",
        cwd: "/fixture/项目/very-long-project-path-for-ui-regression",
        preview: "混合活动分组验收",
      });
      useAgentCenterStore.setState({
        currentAgentCardId: "ux-0",
        currentAgentCardKind: "codex",
        cardsViewMode: "solo",
      });
      useCodexStore.setState({
        events: { "ux-0": events },
        historyLoadedMap: { "ux-0": true },
        historyLoadingMap: {},
        currentThreadId: "ux-0",
      });
    },
    { theme, events },
  );
}

for (const width of [1440, 390])
  test.describe(`${width}px native activity groups`, () => {
    test.use({ hasTouch: width === 390, isMobile: width === 390 });
    for (const theme of ["dark", "light"])
      test(`mixed tools keep state, patch hover and detached input (${theme})`, async ({
        page,
        activityStream,
      }, info) => {
        test.setTimeout(90000);
        const errors: string[] = [];
        page.on("pageerror", (e) => errors.push(e.message));
        await installSessionUxFixture(page);
        const runningCommand = command("pnpm test", "inProgress");
        const finishedCommand = command("pnpm test");
        let commandSnapshot = runningCommand;
        const detailReads: string[] = [];
        await page.route("**/api/**/thread/item-detail", (route) => {
          const request = route.request().postDataJSON();
          const source =
            request.itemId === mcp.params.item.id ? mcp : commandSnapshot;
          const { threadId, turnId, item } = source.params;
          expect(request).toEqual({
            threadId,
            turnId,
            itemId: item.id,
            expectedType: item.type,
          });
          detailReads.push(item.id);
          return route.fulfill({
            json: { threadId, turnId, itemId: item.id, item },
          });
        });
        await page.setViewportSize({ width, height: 844 });
        await page.goto("/?mode=session", { waitUntil: "domcontentloaded" });
        await page
          .locator(".session-mode [contenteditable=true]")
          .first()
          .waitFor({ timeout: 60000 });
        await seedSessionUx(page);
        await expect.poll(activityStream.connections).toBe(1);
        const initial = [start, read, mcp, patch, runningCommand];
        await state(page, theme, initial);
        const editor = page
          .locator(".session-codex-composer [contenteditable=true]")
          .first();
        const group = page.locator(".codex-native-activity-group").first();
        await expect(group).toHaveAttribute("data-activity-state", "active");
        const header = group.getByRole("button", {
          name: "正在运行 pnpm test",
          exact: true,
        });
        await expect(header).toHaveAttribute("aria-expanded", "false");
        await header.click();
        await expect(
          group.getByRole("link", { name: "file.ts", exact: true }),
        ).toBeVisible();
        expect(detailReads).toEqual([]);
        const inlineDiff = group.getByRole("button", {
          name: "展开或收起 file.py Diff",
          exact: true,
        });
        await expect(inlineDiff).toBeEnabled();
        if (width === 390) await inlineDiff.tap();
        else await inlineDiff.press("Enter");
        const inlineCard = group.locator(".codex-chat-file-diff");
        const addedLine = inlineCard.locator(
          '.codex-diff-line[data-kind="add"]',
        );
        await expect(addedLine).toContainText("new = 2");
        await expect(addedLine.locator(".codex-diff-number").last()).toHaveText(
          "115",
        );
        await addedLine.scrollIntoViewIfNeeded();
        await expect(addedLine).toBeInViewport();
        expect(detailReads).toEqual([]);
        await page.screenshot({
          path: info.outputPath(`group-inline-diff-${width}-${theme}.png`),
        });
        if (width === 390) await inlineDiff.tap();
        else await inlineDiff.press("Enter");
        await expect(inlineCard).toHaveCount(0);
        await group
          .getByRole("button", { name: "Lookup", exact: true })
          .click();
        await expect(
          group.getByText("Owned tool result", { exact: true }),
        ).toBeVisible();
        const commandRow = group.locator('[data-command-id="pnpm test"]');
        await expect(commandRow).toBeVisible();
        await commandRow.locator(".codex-command-summary").click();
        await expect(commandRow.getByTestId("exec-shell-body")).toBeVisible();
        await expect(commandRow.locator(".codex-command-output")).toHaveText(
          "live output",
        );
        const body = group.locator(":scope > .codex-activity-body");
        await expect(body).toBeVisible();
        expect(
          await body.evaluate((el) => el.clientHeight),
        ).toBeLessThanOrEqual(224);
        await page.screenshot({
          path: info.outputPath(`group-active-${width}-${theme}.png`),
          fullPage: true,
        });
        commandSnapshot = finishedCommand;
        await state(page, theme, [...initial, finishedCommand]);
        await expect(group).toHaveAttribute("data-activity-state", "thinking");
        await expect(
          group.getByRole("button", {
            name: "正在运行 pnpm test",
            exact: true,
          }),
        ).toHaveAttribute("aria-expanded", "true");
        await expect(
          group.getByText("Owned tool result", { exact: true }),
        ).toBeVisible();
        await expect(commandRow.getByTestId("exec-shell-body")).toBeVisible();
        const end = {
          method: "turn/completed",
          params: {
            threadId: "ux-0",
            turn: {
              id: "group-turn",
              status: "completed",
              items: [],
              completedAt: Date.now() / 1000,
              durationMs: 3000,
              error: null,
            },
          },
        };
        await state(page, theme, [...initial, finishedCommand, end]);
        // Completed process rows live behind the actual per-turn work disclosure.
        // The saved-file summary remains available outside that disclosure.
        const work = page.locator(
          'button.codex-turn-work-header[data-turn-work="group-turn"]',
        );
        await expect(work).toBeVisible();
        await expect(work).toHaveAttribute("aria-expanded", "false");
        await expect(group).toHaveCount(0);
        const preview = page.getByRole("button", {
          name: "预览 file.py Diff",
          exact: true,
        });
        await expect(preview).toBeVisible();
        await page.screenshot({
          path: info.outputPath(`group-turn-collapsed-${width}-${theme}.png`),
          fullPage: true,
        });
        if (width === 390) await work.tap();
        else await work.click();
        await expect(work).toHaveAttribute("aria-expanded", "true");
        await expect(group).toHaveAttribute("data-activity-state", "summary");
        await expect(
          group.getByRole("button", {
            name: "已使用 Fixture 集成编辑了多个文件读取文件运行了命令",
            exact: true,
          }),
        ).toHaveAttribute("aria-expanded", "true");
        await expect(
          group.getByText("Owned tool result", { exact: true }),
        ).toHaveCount(0);
        expect(detailReads).toEqual(["mcp", "pnpm test"]);
        await group
          .locator(".codex-native-mcp")
          .getByRole("button", { name: "加载详情", exact: true })
          .click();
        await expect(
          group.getByText("Owned tool result", { exact: true }),
        ).toBeVisible();
        await commandRow
          .getByRole("button", { name: "加载详情", exact: true })
          .click();
        await expect(commandRow.locator(".codex-command-output")).toHaveText(
          "checks passed",
        );
        await expect(
          commandRow.getByText("成功", { exact: true }),
        ).toBeVisible();
        expect(detailReads).toEqual(["mcp", "pnpm test", "mcp", "pnpm test"]);
        // Existing saved-turn hover remains outside the collapsed tool trace.
        await preview.click();
        await expect(
          page
            .locator(".codex-file-preview .codex-diff-number")
            .filter({ hasText: "115" })
            .first(),
        ).toBeVisible();
        // Inspect the finished popover rather than an in-flight fade-in frame.
        await expect(page.locator(".codex-file-preview").first()).toHaveCSS(
          "opacity",
          "1",
        );
        await page.screenshot({
          path: info.outputPath(`group-summary-${width}-${theme}.png`),
          fullPage: true,
        });
        expect(
          await page.evaluate(() =>
            document.activeElement?.matches(
              "textarea,input,[contenteditable=true]",
            ),
          ),
        ).toBe(false);
        const detached = await page.evaluate(() => {
          const composer = document.querySelector(".session-codex-composer");
          return !composer?.closest(".codex-transcript-surface");
        });
        expect(detached).toBe(true);
        await expect(editor).toBeVisible();
        expect(errors).toEqual([]);
      });

    test("reads an omitted file diff only on demand and releases it with the activity", async ({
      page,
      activityStream,
    }, info) => {
      const fixture = await installSessionUxFixture(page, 1);
      const filename = "generated-report-with-a-long-file-name-to-preview.ts";
      const path = `${cwd}/${filename}`;
      const kind = { type: "update", move_path: null };
      const projected = item("large-patch", "fileChange", {
        status: "completed",
        changes: [{ path, kind, diff: "", transcriptMetadataOnly: true }],
      });
      const { threadId, turnId, item: projectedItem } = projected.params;
      const filler = Array.from(
        { length: 270 },
        (_, index) =>
          `+// generated entry ${index}: ${"report-field ".repeat(8)}\n`,
      ).join("");
      const reads: unknown[] = [];
      await page.route("**/api/session/workspace-files/*", (route) => {
        const action = new URL(route.request().url()).pathname
          .split("/")
          .at(-1);
        if (action !== "resolve" && action !== "read") return route.fallback();
        expect(route.request().postDataJSON()).toEqual({ root: cwd, path });
        if (action === "resolve")
          return route.fulfill({ json: { root: cwd, path } });
        const content = "// working file\n".repeat(160);
        return route.fulfill({
          json: { path, content, size: content.length, version: "fixture" },
        });
      });
      await page.route("**/api/**/thread/item-detail", (route) => {
        const request = route.request().postDataJSON();
        expect(request).toEqual({
          threadId,
          turnId,
          itemId: projectedItem.id,
          expectedType: "fileChange",
        });
        reads.push(request);
        if (reads.length === 1) return route.fulfill({ status: 429, json: {} });
        const diff = `@@ -115 +115,271 @@\n-before\n+saved_patch_${reads.length}\n${filler}`;
        expect(diff.length).toBeGreaterThan(24_000);
        return route.fulfill({
          json: {
            threadId,
            turnId,
            itemId: projectedItem.id,
            item: {
              ...projectedItem,
              changes: [
                { path, kind, diff },
                {
                  path: `/another/${filename}`,
                  kind,
                  diff: "@@ -1 +1 @@\n-before\n+foreign_patch\n",
                },
              ],
            },
          },
        });
      });
      await page.setViewportSize({ width, height: 844 });
      await page.goto("/?mode=session", { waitUntil: "domcontentloaded" });
      await page
        .locator('.session-mode [contenteditable="true"]')
        .first()
        .waitFor();
      await seedSessionUx(page, 1);
      await state(page, width === 390 ? "light" : "dark", []);
      await expect.poll(activityStream.connections).toBe(1);
      activityStream.emit(1, start);
      activityStream.emit(2, command("pwd", "inProgress"));
      activityStream.emit(3, projected);

      const group = page.locator(
        `.codex-native-activity-group[data-turn-id="${turnId}"]`,
      );
      const groupToggle = group.getByRole("button", {
        name: "正在运行 pwd",
        exact: true,
      });
      await groupToggle.click();
      const disclosure = group.getByRole("button", {
        name: `展开或收起 ${filename} Diff`,
        exact: true,
      });
      await expect(disclosure).toBeEnabled();
      expect(reads).toHaveLength(0);
      if (width === 390) await disclosure.tap();
      else await disclosure.press("Enter");
      await expect(
        group.getByText("其他详情正在读取，请稍后重试", { exact: true }),
      ).toBeVisible();
      await group.getByRole("button", { name: "重试", exact: true }).click();
      const card = group.locator(".codex-chat-file-diff");
      const line = card
        .locator('.codex-diff-line[data-kind="add"]')
        .filter({ hasText: "saved_patch_2" });
      await expect(line.locator(".codex-diff-number").last()).toHaveText("115");
      await line.scrollIntoViewIfNeeded();
      await expect(line).toBeInViewport();
      await expect(
        card.getByText("foreign_patch", { exact: true }),
      ).toHaveCount(0);
      await page.screenshot({ path: info.outputPath("saved-file-diff.png") });

      await groupToggle.click();
      await expect(card).toHaveCount(0);
      await groupToggle.click();
      await expect(disclosure).toHaveAttribute("aria-expanded", "true");
      await expect(card).toHaveCount(0);
      expect(reads).toHaveLength(2);
      await group
        .getByRole("button", { name: "加载详情", exact: true })
        .click();
      await expect(
        card.getByText("saved_patch_3", { exact: true }),
      ).toBeVisible();
      expect(reads).toHaveLength(3);
      const openSource = card.getByRole("button", {
        name: filename,
        exact: true,
      });
      if (width === 390) await openSource.tap();
      else await openSource.press("Enter");
      const editor = page.locator(".session-mode .ace_editor:visible");
      await expect(editor).toBeVisible();
      await expect
        .poll(() =>
          editor.evaluate(
            (el) => (el as any).env.editor.getCursorPosition().row,
          ),
        )
        .toBe(114);
      expect(reads).toHaveLength(3);
      expect(
        fixture.calls.filter(({ path }) =>
          /\/turn\/(start|steer|interrupt)$/.test(path),
        ),
      ).toEqual([]);
    });
  });
