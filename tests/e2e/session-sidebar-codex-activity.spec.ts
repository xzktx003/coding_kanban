import { expect, test } from "@playwright/test";
import { liveStream } from "./session-sse-fixture";
import { installSessionUxFixture, seedSessionUx } from "./session-ux-fixture";

const projectPath = "/fixture/项目/very-long-project-path-for-ui-regression";

for (const width of [1440, 393]) {
  test(`project sidebar discovers external activity and searches unlisted history at ${width}px`, async ({ page, baseURL }) => {
    await page.setViewportSize({ width, height: 900 });
    const fixture = await installSessionUxFixture(page, 26);
    const stream = await liveStream(page, baseURL!);
    const failures: string[] = [];
    page.on("pageerror", (error) => failures.push(error.message));

    const external = {
      ...fixture.threads[0],
      id: "native-prerouter",
      name: "PreRouter",
      source: "cli",
      status: { type: "active", activeFlags: [] as string[] },
    };
    const child = {
      ...external,
      id: "native-child",
      name: "隐去的子任务",
      parentThreadId: external.id,
    };
    const olderElsewhere = {
      ...external,
      id: "other-history",
      name: "跨项目 PreRouter 历史",
      cwd: "/fixture/elsewhere",
      status: { type: "notLoaded" },
    };
    let checked = 0;
    let loaded = [external.id, child.id];
    let savedExternal = false;
    let oldPageCursors = 0;
    const searchCalls: unknown[] = [];
    try {
      await page.route("**/api/session/api/codex/thread/loaded/list", (route) => {
        checked++;
        return route.fulfill({ json: { data: loaded, nextCursor: null } });
      });
      await page.route(/\/api\/session\/api\/codex\/thread\/metadata(?:\?|$)/, (route) => {
        const id = route.request().postDataJSON().threadId;
        const thread = [external, child].find((item) => item.id === id);
        return thread ? route.fulfill({ json: { thread } }) : route.fallback();
      });
      await page.route("**/api/session/api/codex/thread/list", async (route) => {
        const query = route.request().postDataJSON();
        if (query.searchTerm) searchCalls.push(query);
        const catalog = savedExternal ? [external, ...fixture.threads] : fixture.threads;
        const candidates = query.searchTerm ? [...catalog, olderElsewhere] : catalog;
        const data = candidates.filter((thread) =>
          (!query.cwd || thread.cwd === query.cwd) &&
          (!query.searchTerm || thread.name.toLowerCase().includes(query.searchTerm.toLowerCase())),
        );
        const offset = Number(query.cursor ?? 0);
        if (query.cwd === projectPath && offset) oldPageCursors++;
        return route.fulfill({ json: {
          data: data.slice(offset, offset + query.limit),
          nextCursor: offset + query.limit < data.length ? String(offset + query.limit) : null,
        } });
      });

      await page.goto("/?mode=session", { waitUntil: "domcontentloaded" });
      const editor = page.locator(".session-agent-view [contenteditable=true]").first();
      await editor.waitFor();
      await seedSessionUx(page, 0, { sidebarOpen: false });
      await editor.fill("侧栏搜索和活动更新期间保留草稿");
      await page.getByRole("button", { name: "展开项目列表", exact: true }).first().click();
      const project = page.locator(`[data-project-path="${projectPath}"]`);
      const target = project.locator(".session-nav-row").filter({ hasText: /^PreRouter/ });
      await expect(target.getByLabel("运行中")).toBeVisible();
      await expect(target).toHaveCount(1);
      await expect(project.getByText("隐去的子任务")).toHaveCount(0);
      const heading = project.getByRole("button", { name: "very-long-project-path-for-ui-regression", exact: true });
      await heading.click();
      await expect(target).toHaveCount(0);
      await expect(project.getByRole("img", { name: "1 个会话运行中或待处理" })).toBeVisible();
      await heading.click();
      await expect(target).toBeVisible();

      const loadMore = project.getByRole("button", { name: "加载更多", exact: true });
      const olderRow = project.getByText(/^中文会话 24 /);
      await expect(loadMore).toHaveText("加载更多");
      await expect(olderRow).toHaveCount(0);
      await loadMore.click();
      await expect.poll(() => oldPageCursors).toBe(1);
      await expect(olderRow).toBeVisible();
      await heading.click();
      await expect(olderRow).toBeHidden();
      await heading.click();
      await expect(olderRow).toBeVisible();

      external.status = { type: "active", activeFlags: ["waitingOnApproval"] };
      stream.emit(1, { method: "thread/status/changed", params: { threadId: external.id, status: external.status } });
      await expect(target.getByLabel("待处理")).toBeVisible();
      loaded = [];
      external.status = { type: "notLoaded", activeFlags: [] };
      savedExternal = true;
      stream.emit(2, { method: "thread/closed", params: { threadId: external.id } });
      await expect(project.getByRole("img", { name: "1 个会话运行中或待处理" })).toHaveCount(0);
      await expect(target).toHaveCount(1);
      await expect(target.getByLabel(/运行中|待处理/)).toHaveCount(0);
      await expect(olderRow).toBeVisible();

      await page.getByRole("button", { name: "搜索和管理会话" }).click();
      const dialog = page.getByRole("dialog").filter({ has: page.getByRole("button", { name: "Codex 会话" }) });
      await dialog.getByRole("button", { name: "Codex 会话" }).click();
      await dialog.getByRole("textbox", { name: "搜索会话" }).fill("PreRouter");
      await expect(dialog.getByText(olderElsewhere.name)).toBeVisible();
      await expect.poll(() => searchCalls).toContainEqual(expect.objectContaining({
        cwd: null,
        modelProviders: [],
        searchTerm: "PreRouter",
        useStateDbOnly: true,
      }));
      await page.keyboard.press("Escape");
      if (width < 768) await page.getByRole("button", { name: "收起项目列表", exact: true }).first().click();
      await expect(editor).toHaveText("侧栏搜索和活动更新期间保留草稿");
      expect(checked).toBeGreaterThanOrEqual(3);
      expect(fixture.calls.filter(({ path }) =>
        /\/thread\/(resume|start|archive|delete)|\/turn\/(start|steer|interrupt)|\/subagents\/stop/.test(path),
      )).toEqual([]);
      expect(failures).toEqual([]);
    } finally {
      await stream.close();
    }
  });
}
