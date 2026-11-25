import { expect, test } from "@playwright/test";
import { liveStream } from "./session-sse-fixture";
import { installSessionUxFixture, seedSessionUx } from "./session-ux-fixture";

test("network recovery clears connection and sync warnings without losing the draft", async ({ page }) => {
  await installSessionUxFixture(page, 1);
  let offline = false;
  let failures = 0;
  await page.route("**/api/session/health", route => { if (offline) failures++; return route.fulfill({
    status: offline ? 503 : 200,
    json: offline ? { error: "isolated outage" } : { status: "ok", instance: "fixture" },
  }); });
  await page.route(/\/api\/session\/(tabs|projects)$/, async route => {
    if (offline) await route.fulfill({ status: 503, json: { error: "isolated outage" } });
    else await route.fallback();
  });
  await page.goto("/?mode=session", { waitUntil: "domcontentloaded" });
  const editor = page.locator(".session-mode [contenteditable=true]").first();
  await editor.waitFor();
  await seedSessionUx(page, 1);
  await editor.fill("断线期间保留的草稿");
  await page.clock.install();
  offline = true;
  await page.evaluate(() => window.dispatchEvent(new Event("online")));
  // Let routed HTTP responses settle between timer advances; one large jump
  // can fire request deadlines before the browser processes the mock response.
  await expect.poll(async () => {
    await page.clock.runFor(1_600);
    return page
      .getByRole("button", { name: "立即重试会话服务", exact: true })
      .isVisible();
  }, { timeout: 15_000 }).toBe(true);
  expect(failures).toBeGreaterThanOrEqual(5);
  const outage = page.getByRole("alert").filter({ hasText: "会话服务连接中断" });
  await expect(outage).toBeVisible();
  await expect(outage).toContainText("正在自动重连，草稿已保留。");
  await expect(page.getByRole("button", { name: /同步待重试/ })).toBeVisible();
  await expect(editor).toContainText("断线期间保留的草稿");
  offline = false;
  await page
    .getByRole("button", { name: "立即重试会话服务", exact: true })
    .click();
  await page.clock.runFor(100);
  await expect(page.getByRole("button", { name: /同步待重试/ })).toBeHidden();
  await expect(
    page.getByRole("button", { name: "立即重试会话服务", exact: true }),
  ).toBeHidden();
  await expect(editor).toContainText("断线期间保留的草稿");
});

test("connection and shared sync work without newer AbortSignal static helpers", async ({ page }) => {
  await page.addInitScript(() => {
    Object.defineProperty(AbortSignal, "any", { value: undefined, configurable: true });
    Object.defineProperty(AbortSignal, "timeout", { value: undefined, configurable: true });
  });
  await installSessionUxFixture(page, 1);
  await page.goto("/?mode=session", { waitUntil: "domcontentloaded" });
  await expect(page.locator(".session-mode [contenteditable=true]").first()).toBeVisible({ timeout: 5000 });
  await expect(page.getByText("同步待重试", { exact: true })).toBeHidden();
});

test("a stalled project list recovers with the same document, draft and event stream", async ({ page, baseURL }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  const fixture = await installSessionUxFixture(page, 1);
  const stream = await liveStream(page, baseURL!);
  const path = fixture.threads[0].cwd;
  let phase: "initial" | "outage" | "recovered" = "initial";
  let projectRequests = 0;
  let release!: () => void;
  const heldResponse = new Promise<void>((resolve) => { release = resolve; });
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));
  try {
    await page.route("**/api/session/health", (route) => route.fulfill({
      status: phase === "outage" ? 503 : 200,
      json: { status: phase === "outage" ? "unavailable" : "ok", instance: "same-runtime" },
    }));
    await page.route("**/api/session/api/codex/thread/list", async (route) => {
      const query = route.request().postDataJSON();
      if (query.cwd !== path || query.limit !== 5 || query.cursor) return route.fallback();
      if (phase === "outage") {
        if (++projectRequests === 1) {
          await heldResponse;
          await route.fulfill({ json: {
            data: [{ ...fixture.threads[0], name: "过时的列表回包" }], nextCursor: null,
          } }).catch(() => {});
          return;
        }
        return route.fulfill({ status: 503, json: { error: "isolated outage" } });
      }
      if (phase === "recovered") return route.fulfill({ json: {
        data: [fixture.threads[0], { ...fixture.threads[0], id: "after-timeout", name: "恢复后的会话" }], nextCursor: null,
      } });
      return route.fallback();
    });
    await page.goto("/?mode=session", { waitUntil: "domcontentloaded" });
    const editor = page.locator(".session-agent-view [contenteditable=true]").first();
    await editor.waitFor();
    await seedSessionUx(page, 1);
    const project = page.locator(`[data-project-path="${path}"]`);
    await expect(project.getByText(fixture.threads[0].name, { exact: true })).toBeVisible();
    await editor.fill("项目超时后保留草稿");
    await expect.poll(stream.opens).toBeGreaterThan(0);
    const streamOpens = stream.opens();
    await page.clock.install();
    const documentStartedAt = await page.evaluate(() => performance.timeOrigin);

    const toggle = project.getByRole("button", { name: "very-long-project-path-for-ui-regression", exact: true });
    await toggle.click();
    await expect(toggle).toHaveAttribute("aria-expanded", "false");
    phase = "outage";
    await toggle.click();
    await expect.poll(() => projectRequests).toBe(1);
    await page.evaluate(() => window.dispatchEvent(new Event("online")));
    const outage = page.getByRole("alert").filter({ hasText: "会话服务连接中断" });
    await expect.poll(async () => {
      await page.clock.runFor(1600);
      return outage.isVisible();
    }).toBe(true);
    const listError = project.getByRole("alert").filter({ hasText: "读取项目会话超时" });
    await expect.poll(async () => {
      await page.clock.runFor(500);
      return listError.isVisible();
    }).toBe(true);
    await expect(project.getByText(fixture.threads[0].name, { exact: true })).toBeVisible();

    phase = "recovered";
    release();
    await expect.poll(async () => {
      await page.clock.runFor(500);
      return project.getByText("恢复后的会话").isVisible();
    }).toBe(true);
    await expect(project.getByText("过时的列表回包")).toHaveCount(0);
    await expect(listError).toHaveCount(0);
    await expect(outage).toHaveCount(0);
    await expect(editor).toHaveText("项目超时后保留草稿");
    expect(await page.evaluate(() => performance.timeOrigin)).toBe(documentStartedAt);
    expect(stream.opens()).toBe(streamOpens);
    expect(stream.connections()).toBe(1);
    expect(fixture.calls.filter(({ path }) => /\/thread\/(resume|start)|\/turn\/(start|steer|interrupt)|\/followups\/submit/.test(path))).toEqual([]);
    expect(errors).toEqual([]);
  } finally {
    release();
    await stream.close();
  }
});
