import { expect, test } from "@playwright/test";
import { installSessionUxFixture } from "./session-ux-fixture";
import { liveStream } from "./helpers/session-render-recovery-stream";

for (const width of [375, 1440]) {
  test(`automatic history retries keep the failed view and draft in place (${width}px)`, async ({
    page,
    baseURL,
  }) => {
    await page.setViewportSize({ width, height: 1000 });
    const fixture = await installSessionUxFixture(page, 1);
    const thread = fixture.threads[0];
    const cards = [{ kind: "codex", id: thread.id, cwd: thread.cwd }];
    await page.route("**/api/session/tabs", (route) =>
      route.fulfill({ json: { cards, initialized: true, revision: 1, sequence: 0 } }),
    );
    const stream = await liveStream(page, baseURL!);
    let holdRetry = false;
    let recovered = false;
    let heldReads = 0;
    let releaseRetry!: () => void;
    const retryRelease = new Promise<void>((resolve) => {
      releaseRetry = resolve;
    });
    const errors: string[] = [];
    page.on("pageerror", (error) => errors.push(error.message));
    await page.route("**/api/session/api/codex/thread/turns/list?*", async (route) => {
      if (holdRetry) {
        heldReads++;
        await retryRelease;
      }
      await route.fulfill(recovered ? {
        json: {
          data: [{
            id: "recovered-turn",
            status: "completed",
            startedAt: 1,
            durationMs: 100,
            items: [{ id: "answer", type: "agentMessage", text: "自动重试取回的回复" }],
          }],
          nextCursor: null,
        },
      } : { status: 502, json: { error: "CHAT_HISTORY_PROTOCOL_ERROR" } });
    });
    try {
      const link = new URLSearchParams({
        mode: "session",
        agent: "codex",
        cwd: thread.cwd,
        thread: thread.id,
      });
      await page.goto(`/?${link}`);
      const editor = page.locator(".session-agent-view [contenteditable=true]");
      const notice = page.getByRole("alert").filter({ hasText: "无法加载消息" });
      await expect(notice).toBeVisible();
      await expect.poll(stream.opens).toBeGreaterThan(0);
      await editor.fill("等待历史恢复的草稿");
      const documentStartedAt = await page.evaluate(() => performance.timeOrigin);
      holdRetry = true;
      await expect.poll(() => heldReads, { timeout: 12_000 }).toBeGreaterThan(0);
      await expect.soft(notice).toBeVisible({ timeout: 2_000 });
      await expect(editor).toHaveText("等待历史恢复的草稿");

      recovered = true;
      releaseRetry();
      await expect(page.getByText("自动重试取回的回复", { exact: true })).toBeVisible();
      await expect(notice).toHaveCount(0);
      await expect(editor).toHaveText("等待历史恢复的草稿");
      expect(await page.evaluate(() => performance.timeOrigin)).toBe(documentStartedAt);
      expect(errors).toEqual([]);
      expect(fixture.calls.filter(({ path }) =>
        /\/turn\/(?:start|interrupt)|\/thread\/resume|followups\/submit/.test(path),
      )).toEqual([]);
    } finally {
      releaseRetry();
      await page.close();
      await stream.close();
    }
  });

  test(`partial native SSE cannot hide a failed history read (${width}px)`, async ({ page, baseURL }, info) => {
    test.setTimeout(90000);
    await page.setViewportSize({ width, height: 1000 });
    const fixture = await installSessionUxFixture(page, 1);
    const cards = fixture.threads.map(t => ({ kind: "codex", id: t.id, cwd: t.cwd, preview: t.name }));
    await page.route("**/api/session/tabs", r => r.fulfill({ json: { cards, initialized: true, revision: 1, sequence: 0 } }));
    await page.addInitScript(cards => localStorage.setItem("kanban.session.agent-center-store", JSON.stringify({ version: 5, state: { cards, currentAgentCardId: "ux-0", currentAgentCardKind: "codex", cardsViewMode: "solo", sharedTabsInitialized: true } })), cards);
    const stream = await liveStream(page, baseURL!);
    let failed = true;
    let reads = 0;
    const forbidden: string[] = [];
    page.on("request", req => { if (/\/turn\/(start|interrupt)|\/thread\/resume|followups\/submit/.test(new URL(req.url()).pathname)) forbidden.push(req.url()); });
    await page.route("**/api/session/api/codex/thread/turns/list?*", async r => {
      reads++;
      await r.fulfill(failed ? { status: 503, json: { error: "isolated history offline" } } : { json: { data: [{ id: "turn", status: "inProgress", startedAt: 1, items: [{ id: "answer", type: "agentMessage", text: "历史已恢复，最新回复可见" }], error: null, durationMs: null }], nextCursor: null } });
    });
    await page.route("**/api/session/api/codex/thread/read", r => r.fulfill(failed ? { status: 503, json: { error: "isolated history offline" } } : { json: { thread: fixture.threads[0] } }));
    let bridgeReady = false;
    page.on("console", m => { if (m.text().includes("[useSseEventBridge] Setting up")) bridgeReady = true; });
    try {
      await page.goto("/?mode=session");
      const editor = page.locator(".session-agent-view [contenteditable=true]");
      await expect(editor).toBeVisible({ timeout: 60000 });
      await editor.fill("恢复期间保留的草稿");
      await expect.poll(stream.opens).toBeGreaterThan(0);
      await expect.poll(() => bridgeReady).toBe(true);
      await expect.poll(() => reads).toBeGreaterThan(0);
      stream.emit(1, { method: "turn/started", params: { threadId: "ux-0", turn: { id: "turn", status: "inProgress", items: [], startedAt: Math.floor(Date.now() / 1000), durationMs: null, error: null } } });
      for (const [i, status] of ["completed", "inProgress"].entries()) stream.emit(i + 2, { method: i ? "item/started" : "item/completed", params: { threadId: "ux-0", turnId: "turn", item: { id: `wait-${i}`, type: "collabAgentToolCall", tool: "wait", status, receiverThreadIds: ["bg-child"], agentsStates: {} } } });
      // A live ordinary message is also insufficient evidence of full hydration.
      stream.emit(4, { method: "item/completed", params: { threadId: "ux-0", turnId: "turn", item: { id: "live", type: "agentMessage", text: "恢复期间仍接收实时回复" } } });
      await expect(page.getByText("恢复期间仍接收实时回复", { exact: true })).toBeVisible();
      await expect(page.getByRole("alert").filter({ hasText: "无法加载消息" })).toBeVisible();
      await expect(page.getByText(/等待子任务/)).toHaveCount(0);
      await page.screenshot({ path: info.outputPath("history-failed.png"), fullPage: true });
      const notice = page.locator(".session-native-composer-status");
      await expect(notice).toBeVisible();
      const compact = width === 375;
      if (compact)
        await page.getByRole("button", { name: "附加文件", exact: true }).click();
      const summary = page.getByRole("button", { name: /^子智能体 · / });
      await expect(summary).toBeVisible();
      if (compact) await page.keyboard.press("Escape");
      else {
        const statusBox = (await notice.boundingBox())!;
        const summaryBox = (await summary.boundingBox())!;
        expect(
          statusBox.x < summaryBox.x + summaryBox.width &&
          statusBox.x + statusBox.width > summaryBox.x &&
          statusBox.y < summaryBox.y + summaryBox.height &&
          statusBox.y + statusBox.height > summaryBox.y,
        ).toBe(false);
      }
      failed = false;
      const documentStartedAt = await page.evaluate(() => performance.timeOrigin);
      await page.getByRole("alert").filter({ hasText: "无法加载消息" }).getByRole("button", { name: "重试", exact: true }).click();
      await expect(page.getByText("历史已恢复，最新回复可见", { exact: true })).toBeVisible();
      await expect(page.getByRole("alert").filter({ hasText: "无法加载消息" })).toHaveCount(0);
      await expect(page.getByText("同步延迟，正在重试", { exact: true })).toHaveCount(0);
      await expect(editor).toHaveText("恢复期间保留的草稿");
      expect(await page.evaluate(() => performance.timeOrigin)).toBe(documentStartedAt);
      expect(forbidden).toEqual([]);
      await page.screenshot({ path: info.outputPath("history-recovered.png"), fullPage: true });
    } finally {
      await page.close();
      await stream.close();
    }
  });
}
