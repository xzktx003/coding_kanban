import { expect, test } from "@playwright/test";
import { installSessionUxFixture } from "./session-ux-fixture";

const terminalUrl = "/?view=agent&mode=terminal";

for (const width of [390, 1440]) {
  test(`stalled terminal startup leaves a way into the workspace (${width}px)`, async ({
    page,
  }) => {
    await page.setViewportSize({ width, height: 900 });
    const fixture = await installSessionUxFixture(page, 0);
    await page.clock.install();
    let releaseTerminal!: () => void;
    const pendingModule = new Promise<void>((resolve) => {
      releaseTerminal = resolve;
    });
    const prematurePreloads: string[] = [];
    let switchingToSession = false;
    page.on("request", (request) => {
      const path = new URL(request.url()).pathname;
      if (
        !switchingToSession &&
        /\/src\/session-mode\/(?:SessionWorkbench|App)\.tsx$/.test(path)
      )
        prematurePreloads.push(path);
    });
    await page.route((url) => url.pathname.endsWith("/src/App.tsx"), async (route) => {
      await pendingModule;
      await route.continue();
    });
    try {
      await page.goto(terminalUrl);
      const terminal = page.locator(".workbench-terminal");
      const status = terminal.locator(".workbench-state").getByRole("status");
      await expect(status).toHaveText("正在加载终端工作台…");
      const documentStartedAt = await page.evaluate(() => performance.timeOrigin);
      await page.clock.fastForward(15_000);
      expect.soft(prematurePreloads).toEqual([]);
      await expect(status).toHaveText("终端工作台加载时间较长");
      await expect(
        terminal.getByRole("button", { name: "重新加载界面" }),
      ).toBeVisible();

      switchingToSession = true;
      await terminal.getByRole("button", { name: "切换到会话模式" }).click();
      await expect(
        page.getByRole("navigation", { name: "会话工作台导航" }),
      ).toBeVisible();
      releaseTerminal();
      await page
        .getByRole("group", { name: "工作模式" })
        .getByRole("button", { name: "终端", exact: true })
        .click();
      await expect(terminal.locator(".workbench-state")).toHaveCount(0);
      const terminalEntry =
        width < 768 ? ".phone-terminal-open-sidebar" : ".workbench-header";
      await expect(terminal.locator(terminalEntry)).toBeVisible();
      expect(await page.evaluate(() => performance.timeOrigin)).toBe(documentStartedAt);
      expect(
        fixture.calls.filter(({ path }) =>
          /\/turn\/(?:start|steer|interrupt)$|\/thread\/(?:resume|start)$|\/agent-sessions\/(?:restore|launch|reconnect)$/.test(path),
        ),
      ).toEqual([]);
    } finally {
      releaseTerminal();
    }
  });
}

test("explicit reload recovers a rejected terminal module", async ({ page }) => {
  await installSessionUxFixture(page, 0);
  let moduleRequests = 0;
  let navigations = 0;
  page.on("request", (request) => {
    if (request.isNavigationRequest() && request.frame() === page.mainFrame())
      navigations++;
  });
  await page.route((url) => url.pathname.endsWith("/src/App.tsx"), async (route) => {
    if (++moduleRequests === 1) await route.fulfill({ status: 503, body: "" });
    else await route.continue();
  });
  await page.goto(terminalUrl);
  const terminal = page.locator(".workbench-terminal");
  await expect(terminal.getByRole("heading", { name: "终端界面加载失败" })).toBeVisible();
  await expect(terminal.getByRole("button", { name: "切换到会话模式" })).toBeVisible();
  expect(navigations).toBe(1);
  await terminal.getByRole("button", { name: "重新加载界面" }).click();
  await expect(terminal.locator(".workbench-header")).toBeVisible();
  expect(navigations).toBe(2);
});

for (const width of [375, 1440]) {
  test(`explicit reload recovers a rejected Session module without dispatching tasks (${width}px)`, async ({
    page,
  }) => {
    await page.setViewportSize({ width, height: 900 });
    await installSessionUxFixture(page, 1);
    await page.addInitScript(() => {
      if (!localStorage.getItem("workbench-recovery-draft"))
        localStorage.setItem("workbench-recovery-draft", "preserved draft");
    });
    let failed = false;
    let documents = 0;
    const writes: string[] = [];
    page.on("request", (request) => {
      if (request.isNavigationRequest() && request.frame() === page.mainFrame())
        documents++;
      const path = new URL(request.url()).pathname;
      if (
        /\/codex\/(?:turn\/(?:start|steer|interrupt)|thread\/(?:resume|start))$/.test(
          path,
        )
      )
        writes.push(path);
    });
    await page.route(
      (url) => url.pathname.endsWith("/SessionWorkbench.tsx"),
      async (route) => {
        if (!failed) {
          failed = true;
          await route.fulfill({
            status: 503,
            contentType: "text/javascript",
            body: "",
          });
        } else await route.continue();
      },
    );
    await page.goto("/?mode=session");
    await expect(
      page.getByRole("heading", { name: "会话界面加载失败" }),
    ).toBeVisible();
    await page.getByText("错误详情", { exact: true }).click();
    await expect(page.locator(".workbench-error-details pre").first()).toContainText(
      /module|import/i,
    );
    expect(documents).toBe(1);
    await page
      .getByRole("button", { name: "重新加载界面", exact: true })
      .click();
    await expect(
      page.getByRole("button", { name: "会话", exact: true }),
    ).toBeVisible();
    await expect(
      page.getByRole("heading", { name: "会话界面加载失败" }),
    ).toHaveCount(0);
    expect(documents).toBe(2);
    expect(
      await page.evaluate(() =>
        localStorage.getItem("workbench-recovery-draft"),
      ),
    ).toBe("preserved draft");
    expect(writes).toEqual([]);
  });
}
