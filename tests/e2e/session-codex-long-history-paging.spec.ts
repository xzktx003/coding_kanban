import { expect, test, type Locator, type Page } from "@playwright/test";
import { writeFile } from "node:fs/promises";
import { historyGateway } from "./session-history-gateway-fixture";
import { liveStream } from "./session-sse-fixture";
import { installSessionUxFixture, seedSessionUx } from "./session-ux-fixture";

const totalTurns = 143;
const firstEarlierCursor = "history-page:10";

async function selectThread(page: Page) {
  await seedSessionUx(page, 1, { sidebarOpen: false });
  await page.evaluate(async () => {
    const path = "/src/session-mode/stores/useAgentCenterStore.ts";
    const { useAgentCenterStore } = await import(
      performance.getEntriesByType("resource").findLast(
        (entry) => new URL(entry.name).pathname === path,
      )?.name ?? path
    );
    useAgentCenterStore.getState().addAgentCard({
      id: "ux-0",
      kind: "codex",
      cwd: "/fixture/项目/very-long-project-path-for-ui-regression",
      preview: "长会话分页验收",
    });
  });
  const tab = page.locator('[role="tab"][data-tab-key="codex:ux-0"]');
  await tab.click({ position: { x: 24, y: 10 } });
  await expect(tab).toHaveAttribute("aria-selected", "true");
}

async function loadedTurns(page: Page) {
  return page.evaluate(async () => {
    const path = "/src/session-mode/components/codex/stores/index.ts";
    const { useCodexStore } = await import(
      performance.getEntriesByType("resource").findLast(
        (entry) => new URL(entry.name).pathname === path,
      )?.name ?? path
    );
    const events = useCodexStore.getState().events["ux-0"] ?? [];
    return events.flatMap((event: {
      method: string;
      params: { turnId?: string; item?: { type: string } };
    }) => event.method === "item/completed" && event.params.item?.type === "agentMessage"
      ? [event.params.turnId]
      : []);
  });
}

async function transcriptFootprint(page: Page) {
  return page.evaluate(async () => {
    const load = (path: string) => import(
      performance.getEntriesByType("resource").findLast(
        (entry) => new URL(entry.name).pathname === path,
      )?.name ?? path
    );
    const [{ useCodexStore }, { estimateTranscriptBytes }] = await Promise.all([
      load("/src/session-mode/components/codex/stores/index.ts"),
      load("/src/session-mode/services/codexTranscriptMemoryBudget.ts"),
    ]);
    const events = useCodexStore.getState().events["ux-0"] ?? [];
    return { events: events.length, bytes: estimateTranscriptBytes(events) };
  });
}

async function readingPoint(viewport: Locator, continueGesture = false) {
  return viewport.evaluate((node, continued) => {
    const top = node.getBoundingClientRect().top;
    if (continued) {
      // Keep the gesture active at the exact point the delayed page is released,
      // after a real wheel already moved the reading position.
      node.dispatchEvent(new WheelEvent("wheel", { bubbles: true, deltaY: 1 }));
    }
    const row = [...node.querySelectorAll<HTMLElement>("[data-codex-row]")]
      .find((entry) => {
        const rect = entry.getBoundingClientRect();
        return rect.bottom > top && rect.top < top + node.clientHeight;
      });
    return row ? {
      key: row.dataset.codexRow!,
      offset: row.getBoundingClientRect().top - top,
      scrollTop: node.scrollTop,
    } : null;
  }, continueGesture);
}

async function reachHistoryTop(page: Page, viewport: Locator, touch: boolean) {
  if (!touch) {
    await viewport.focus();
    await page.keyboard.press("Home");
    return;
  }
  await viewport.evaluate((node) => {
    // Mobile WebKit has no Playwright swipe API or Home scrolling. Deliver
    // the gesture to the real viewport and model its final native offset.
    const rect = node.getBoundingClientRect();
    const contact = (offset: number) => ({
      identifier: 1,
      clientX: rect.left + rect.width / 2,
      clientY: rect.top + offset,
    });
    const dispatch = (type: string, contacts: ReturnType<typeof contact>[]) => {
      const event = new Event(type, { bubbles: true });
      Object.defineProperty(event, "touches", { value: contacts });
      node.dispatchEvent(event);
    };
    dispatch("touchstart", [contact(32)]);
    dispatch("touchmove", [contact(112)]);
    node.scrollTop = 0;
    dispatch("touchend", []);
  });
}

for (const width of [1440, 393]) {
  test(`pages a long Codex conversation through the read-only gateway at ${width}px`, async ({ page, baseURL }, info) => {
    test.setTimeout(120_000);
    page.setDefaultTimeout(7000);
    await page.setViewportSize({ width, height: 830 });
    const fixture = await installSessionUxFixture(page, 1);
    const stream = await liveStream(page, baseURL!);
    const repeatedCursor = width === 393;
    const gateway = await historyGateway(80, { turns: totalTurns, repeatFirstEarlierPage: repeatedCursor });
    const errors: string[] = [];
    page.on("pageerror", (error) => errors.push(error.message));
    let releaseEarlier!: () => void;
    const holdEarlier = new Promise<void>((resolve) => { releaseEarlier = resolve; });
    let earlierHeld = false;
    const pages: { cursor: string | null; bytes: number; rawToolBody: boolean }[] = [];
    await page.route("**/api/session/api/codex/thread/turns/list?view=chat", async (route) => {
      const cursor = route.request().postDataJSON()?.cursor ?? null;
      const response = await route.fetch({
        url: gateway.origin + "/api/session/api/codex/thread/turns/list?view=chat",
      });
      const body = await response.body();
      pages.push({
        cursor,
        bytes: body.byteLength,
        rawToolBody: body.includes("private-tool-body-for-projection"),
      });
      if (!repeatedCursor && cursor === firstEarlierCursor) {
        earlierHeld = true;
        await holdEarlier;
      }
      await route.fulfill({ response, body });
    });
    let anchorAfterGesture: Awaited<ReturnType<typeof readingPoint>>;
    let restoredReading: Awaited<ReturnType<typeof readingPoint>>;
    try {
      await page.goto("/?mode=session", { waitUntil: "domcontentloaded" });
      await page.locator(".session-agent-view [contenteditable=true]").first().waitFor();
      await selectThread(page);
      const viewport = page.locator('[data-codex-transcript-shell="ux-0"] .codex-transcript-scroll-area [data-slot="scroll-area-viewport"]');
      const latest = viewport.getByText(`历史会话答复结束 ${totalTurns - 1}`, { exact: true });
      await expect(latest).toBeInViewport();
      const input = page.locator(".session-agent-view [contenteditable=true]");
      await input.fill("翻读历史期间保留这份草稿");
      await expect.poll(() => loadedTurns(page)).toHaveLength(10);

      await reachHistoryTop(page, viewport, repeatedCursor);
      if (repeatedCursor) {
        await expect.poll(async () => (await gateway.reads()).find(
          (entry) => entry.cursor === firstEarlierCursor,
        )?.returnedCursor).toBe(firstEarlierCursor);
        const retry = viewport.getByRole("button", { name: "重试加载更早消息", exact: true });
        await expect(retry).toBeInViewport({ timeout: 4500 });
        await expect(viewport.locator(".session-earlier-history [role=status]")).toContainText(/游标|cursor/i);
        expect(await loadedTurns(page)).toHaveLength(10);
        expect(pages.filter(({ cursor }) => cursor === firstEarlierCursor)).toHaveLength(1);
        await retry.click();
      } else {
        await expect.poll(() => earlierHeld).toBe(true);
        const start = await readingPoint(viewport);
        expect(start).not.toBeNull();
        const bounds = (await viewport.boundingBox())!;
        await page.mouse.move(bounds.x + bounds.width / 2, bounds.y + bounds.height / 2);
        await page.mouse.wheel(0, Math.round(bounds.height * 1.25));
        await expect.poll(async () => (await readingPoint(viewport))?.key).not.toBe(start!.key);
        anchorAfterGesture = await readingPoint(viewport, true);
        expect(anchorAfterGesture).not.toBeNull();
        expect(anchorAfterGesture!.scrollTop).toBeGreaterThan(240);
        releaseEarlier();
      }
      await expect.poll(() => loadedTurns(page)).toHaveLength(20);
      if (anchorAfterGesture) {
        await expect.poll(async () => (await readingPoint(viewport))?.key).toBe(anchorAfterGesture!.key);
        await expect.poll(async () => {
          const current = await readingPoint(viewport);
          return current?.key === anchorAfterGesture!.key
            ? Math.abs(current.offset - anchorAfterGesture!.offset)
            : Infinity;
        }).toBeLessThanOrEqual(2);
        restoredReading = await readingPoint(viewport);
      }

      // Repeated navigation to the top pages the next native cursor. Each page
      // prepend the exact contiguous range and preserve the newest response.
      for (let count = 30; count < totalTurns + 10; count += 10) {
        const expected = Math.min(count, totalTurns);
        await reachHistoryTop(page, viewport, repeatedCursor);
        await expect.poll(() => loadedTurns(page)).toEqual(
          Array.from({ length: expected }, (_, index) => `turn-${totalTurns - expected + index}`),
        );
        if (expected === totalTurns) break;
      }
      await reachHistoryTop(page, viewport, repeatedCursor);
      await expect(viewport.getByText("历史会话请求 0", { exact: true })).toBeInViewport();
      await expect(viewport.locator(".session-earlier-history")).toHaveCount(0);
      expect(await viewport.locator("[data-codex-row]").count()).toBeLessThan(50);
      await page.locator('[data-codex-transcript-shell="ux-0"]')
        .getByRole("button", { name: "回到最新", exact: true }).click();
      await expect(latest).toBeInViewport();
      await expect(input).toHaveText("翻读历史期间保留这份草稿");

      const native = await gateway.reads();
      const expectedCursors = Array.from({ length: Math.ceil(totalTurns / 10) - 1 }, (_, index) => `history-page:${10 * (index + 1)}`);
      if (repeatedCursor) expectedCursors.unshift(firstEarlierCursor);
      expect(native.filter((entry) => entry.cursor !== null).map((entry) => entry.cursor)).toEqual(expectedCursors);
      expect(native.every((entry) => entry.method === "thread/turns/list" && entry.limit === 10 && entry.itemsView === "full")).toBe(true);
      const projectedBytes = pages.reduce((sum, entry) => sum + entry.bytes, 0);
      const upstreamBytes = native.reduce((sum, entry) => sum + entry.responseBytes, 0);
      expect(projectedBytes).toBeGreaterThan(1_000_000);
      expect(upstreamBytes - projectedBytes).toBeGreaterThan(3_000_000);
      expect(pages.some((entry) => entry.rawToolBody)).toBe(false);
      expect(fixture.calls.filter(({ path }) =>
        /\/(?:thread\/(?:start|resume|read|rollback|fork)|turn\/(?:start|steer|interrupt)|followups\/(?:submit|change|stop))$/.test(path),
      )).toEqual([]);
      expect(errors).toEqual([]);
      await writeFile(info.outputPath("long-history-evidence.json"), JSON.stringify({
        width, totalTurns, projectedBytes, upstreamBytes, pages, anchorAfterGesture, restoredReading,
        nativeCursors: native.map(({ cursor, returnedCursor }) => [cursor, returnedCursor]),
        errors,
      }, null, 2));
    } finally {
      releaseEarlier();
      await stream.close();
      const stopped = await gateway.close();
      expect(stopped.alive).toEqual([]);
    }
  });
}

for (const width of [1440, 393]) {
  test(`continues through dense earlier pages and recovers released history at ${width}px`, async ({ page, baseURL, isMobile }, info) => {
    test.setTimeout(90_000);
    page.setDefaultTimeout(8000);
    await page.setViewportSize({ width, height: 830 });
    const fixture = await installSessionUxFixture(page, 1);
    const stream = await liveStream(page, baseURL!);
    const turnCount = 43;
    const touch = width === 393;
    // Start the narrow view with a short native page so its real pager fits
    // on screen. The rest of that path continues with an upward gesture.
    const latestPageSize = touch ? 1 : 10;
    const gateway = await historyGateway(100, {
      turns: turnCount,
      denseTurnsBefore: turnCount - latestPageSize,
      latestPageSize,
    });
    const projected: { cursor: string | null; bytes: number }[] = [];
    const errors: string[] = [];
    page.on("pageerror", (error) => errors.push(error.message));
    try {
      await page.route("**/api/session/api/codex/thread/turns/list?view=chat", async (route) => {
        const cursor = route.request().postDataJSON()?.cursor ?? null;
        const response = await route.fetch({
          url: gateway.origin + "/api/session/api/codex/thread/turns/list?view=chat",
        });
        const body = await response.body();
        expect(response.ok()).toBe(true);
        expect(body.includes("private-tool-body-for-projection")).toBe(false);
        projected.push({ cursor, bytes: body.byteLength });
        await route.fulfill({ response, body });
      });
      await page.goto("/?mode=session", { waitUntil: "domcontentloaded" });
      await page.locator(".session-agent-view [contenteditable=true]").first().waitFor();
      await selectThread(page);
      const shell = page.locator('[data-codex-transcript-shell="ux-0"]');
      const viewport = shell.locator(".codex-transcript-scroll-area [data-slot=scroll-area-viewport]");
      const latest = viewport.getByText("历史会话答复结束 42", { exact: true });
      const pager = viewport.getByRole("button", { name: "加载更早消息", exact: true });
      await expect(latest).toBeInViewport();
      await expect.poll(() => loadedTurns(page)).toHaveLength(latestPageSize);
      const draft = page.locator(".session-agent-view [contenteditable=true]");
      await draft.fill("点击翻页期间保留这份草稿");
      const footprints = [await transcriptFootprint(page)];
      const contiguousTail = (count: number) => Array.from(
        { length: count },
        (_, index) => `turn-${turnCount - count + index}`,
      );
      const status = viewport.locator(".session-earlier-history [role=status]");
      const displayedTurns = async () =>
        await status.count() ? await status.textContent() : await loadedTurns(page);
      const earlierCursors: string[] = [];
      for (let boundary = latestPageSize; boundary < turnCount; boundary += 10) {
        if (touch && boundary > latestPageSize) {
          await reachHistoryTop(page, viewport, touch);
        } else if (isMobile) {
          await expect(pager).toBeInViewport();
          await pager.tap();
        } else {
          await pager.click();
        }
        await expect.poll(displayedTurns).toEqual(contiguousTail(Math.min(boundary + 10, turnCount)));
        earlierCursors.push(`history-page:${boundary}`);
        footprints.push(await transcriptFootprint(page));
      }
      expect(footprints[1].events).toBeGreaterThan(3000);
      expect(footprints[1].bytes).toBeGreaterThan(8 * 1024 * 1024);
      const firstPrompt = viewport.getByText("历史会话请求 0", { exact: true });
      await expect(viewport.locator(".session-earlier-history")).toHaveCount(0);
      await reachHistoryTop(page, viewport, touch);
      await expect(firstPrompt).toBeInViewport();
      const firstPass = await gateway.reads();
      expect(firstPass.filter((entry) => entry.cursor !== null).map((entry) => entry.cursor))
        .toEqual(earlierCursors);

      await shell.getByRole("button", { name: "回到最新", exact: true }).click();
      await expect(latest).toBeInViewport();
      await expect(draft).toHaveText("点击翻页期间保留这份草稿");
      await expect.poll(async () => (await transcriptFootprint(page)).bytes, { timeout: 8000 }).toBeLessThanOrEqual(8 * 1024 * 1024);
      const afterLatest = await transcriptFootprint(page);
      expect(afterLatest.events).toBeLessThanOrEqual(3000);

      // The budget released old turns. Starting at the retained boundary, the
      // recovery cursor must still reach every page with the same order.
      let restored = await loadedTurns(page);
      expect(restored.length).toBeLessThan(turnCount);
      expect(restored).toEqual(contiguousTail(restored.length));
      const recoveredCounts: number[] = [];
      for (let step = 0; step < earlierCursors.length && restored.length < turnCount; step++) {
        const previous = restored.length;
        await reachHistoryTop(page, viewport, touch);
        await expect.poll(async () => (await loadedTurns(page)).length).toBeGreaterThan(previous);
        await expect(status).toHaveCount(0);
        restored = await loadedTurns(page);
        expect(restored).toEqual(contiguousTail(restored.length));
        recoveredCounts.push(restored.length);
      }
      expect(restored).toEqual(contiguousTail(turnCount));
      await expect(viewport.locator(".session-earlier-history")).toHaveCount(0);
      await reachHistoryTop(page, viewport, touch);
      await expect(firstPrompt).toBeInViewport();
      await expect(draft).toHaveText("点击翻页期间保留这份草稿");
      const reads = await gateway.reads();
      expect(reads.slice(firstPass.length).some((entry) => entry.itemsView === "summary")).toBe(true);
      expect(fixture.calls.filter(({ path }) =>
        /\/(?:thread\/(?:start|resume|read|rollback|fork)|turn\/(?:start|steer|interrupt)|followups\/(?:submit|change|stop))$/.test(path),
      )).toEqual([]);
      expect(errors).toEqual([]);
      await writeFile(info.outputPath("manual-dense-history-evidence.json"), JSON.stringify({
        width, turnCount, latestPageSize, footprints, projected, afterLatest, recoveredCounts,
        native: reads.map(({ cursor, itemsView, returnedCursor, responseBytes }) => ({ cursor, itemsView, returnedCursor, responseBytes })),
      }, null, 2));
    } finally {
      await stream.close();
      expect((await gateway.close()).alive).toEqual([]);
    }
  });
}
