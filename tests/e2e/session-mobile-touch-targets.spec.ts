import { expect, test, type Locator, type Page } from "@playwright/test";
import { liveStream } from "./session-sse-fixture";
import { installSessionUxFixture, seedSessionUx } from "./session-ux-fixture";

test.use({
  viewport: { width: 390, height: 844 },
  isMobile: true,
  hasTouch: true,
  deviceScaleFactor: 1,
});

async function expectTouchTarget(locator: Locator) {
  await expect(locator).toBeVisible();
  const bounds = await locator.boundingBox();
  expect(bounds?.width, "touch target width").toBeGreaterThanOrEqual(44);
  expect(bounds?.height, "touch target height").toBeGreaterThanOrEqual(44);
  expect(
    await locator.evaluate((element) => {
      const bounds = element.getBoundingClientRect();
      const hit = document.elementFromPoint(
        bounds.left + bounds.width / 2,
        bounds.top + bounds.height / 2,
      );
      return Boolean(hit && (hit === element || element.contains(hit)));
    }),
  ).toBe(true);
}

async function pauseSessionAppModule(page: Page) {
  let release!: () => void;
  const resume = new Promise<void>((resolve) => {
    release = resolve;
  });
  let requested = false;
  await page.route(/\/src\/session-mode\/App\.tsx(?:\?|$)/, async (route) => {
    requested = true;
    await resume;
    await route.continue();
  });
  return { release, requested: () => requested };
}

test("new-chat banner actions have reliable touch targets", async ({
  page,
}) => {
  await installSessionUxFixture(page, 1);
  await page.goto("/?mode=session", { waitUntil: "domcontentloaded" });
  await seedSessionUx(page, 0);

  const banner = page.locator(".session-multi-agent-banner");
  await expect(banner).toBeVisible();
  await expectTouchTarget(banner.getByRole("button", { name: "立即试用" }));
  await expectTouchTarget(
    banner.getByRole("button", { name: "关闭子代理提示" }),
  );
  await expectTouchTarget(
    page.getByRole("button", { name: "附加文件", exact: true }),
  );
});

test("the new-chat banner stays compact and readable at 320px", async ({
  page,
}) => {
  await page.setViewportSize({ width: 320, height: 700 });
  await installSessionUxFixture(page, 1);
  await page.goto("/?mode=session", { waitUntil: "domcontentloaded" });
  await seedSessionUx(page, 0);

  const banner = page.locator(".session-multi-agent-banner");
  await expect(banner).toBeVisible();
  expect((await banner.boundingBox())?.height).toBeLessThanOrEqual(145);
  const title = banner.getByRole("heading", { name: "Codex 子代理" });
  await expect(title).toBeVisible();
  expect((await title.boundingBox())?.height).toBeLessThanOrEqual(22);
  expect(
    (await banner.locator(".session-multi-agent-banner-copy").boundingBox())
      ?.width,
  ).toBeGreaterThanOrEqual(220);
  await expectTouchTarget(banner.getByRole("button", { name: "立即试用" }));
  await expectTouchTarget(
    banner.getByRole("button", { name: "关闭子代理提示" }),
  );
  expect(
    await page.evaluate(() => document.documentElement.scrollWidth),
  ).toBeLessThanOrEqual(320);
});

test("project details in session tabs remain easy to tap", async ({ page }) => {
  await installSessionUxFixture(page, 1);
  await page.goto("/?mode=session", { waitUntil: "domcontentloaded" });
  await seedSessionUx(page, 1);
  await page.evaluate(async () => {
    const url = performance
      .getEntriesByType("resource")
      .findLast((entry) =>
        new URL(entry.name).pathname.endsWith(
          "/src/session-mode/stores/useAgentCenterStore.ts",
        ),
      )?.name;
    if (!url) throw new Error("Agent center store not loaded");
    const { useAgentCenterStore } = await import(url);
    useAgentCenterStore.getState().addAgentCard(
      {
        kind: "codex",
        id: "ux-0",
        cwd: "/fixture/项目/very-long-project-path-for-ui-regression",
        preview: "touch target fixture",
      },
      { activate: true },
    );
  });

  await expect(
    page.locator(".session-tab .session-identity-project-static"),
  ).toBeVisible();
  await expect(
    page.locator(".session-tab button.session-identity-project"),
  ).toBeHidden();
  const actions = page.getByRole("button", { name: /标签操作：/ }).first();
  await expectTouchTarget(actions);
  await actions.click();
  await expect(page.getByRole("menu")).toContainText(
    "/fixture/项目/very-long-project-path-for-ui-regression",
  );
  await expect(
    page.getByRole("menuitem", { name: "在侧栏定位项目" }),
  ).toBeVisible();
  await expect(
    page.getByRole("menuitem", { name: "复制项目路径" }),
  ).toBeVisible();
});

test("project sidebar actions have reliable touch targets", async ({
  page,
}) => {
  await installSessionUxFixture(page, 1);
  await page.goto("/?mode=session", { waitUntil: "domcontentloaded" });
  await seedSessionUx(page, 1);
  await page.getByRole("button", { name: "展开项目列表" }).click();

  const sidebar = page.locator(".session-sidebar-projects");
  await expect(sidebar).toBeVisible();
  for (const control of [
    sidebar.getByRole("button", { name: "会话排序" }),
    sidebar.getByRole("button", { name: "历史项目" }),
    sidebar.getByTitle("添加项目"),
  ])
    await expectTouchTarget(control);

  const projectActions = page
    .locator(".session-project-group")
    .first()
    .locator(".session-project-action");
  await expect(projectActions.first()).toBeVisible();
  for (let index = 0; index < (await projectActions.count()); index += 1)
    await expectTouchTarget(projectActions.nth(index));
  expect(
    await sidebar.evaluate(
      (element) => element.scrollWidth <= element.clientWidth,
    ),
  ).toBe(true);
});

test("opens the project drawer after a single touch while the application is loading", async ({
  page,
}) => {
  const fixture = await installSessionUxFixture(page, 1);
  const module = await pauseSessionAppModule(page);
  try {
    await page.goto("/?mode=session", { waitUntil: "domcontentloaded" });
    await expect.poll(module.requested).toBe(true);
    const opener = page.getByRole("button", {
      name: "展开项目列表",
      exact: true,
    });
    await expect(
      page.getByText("正在准备会话内容…", { exact: true }),
    ).toBeVisible();
    await opener.tap();
    module.release();
    const drawer = page.getByRole("dialog", { name: "项目与会话列表" });
    await expect(drawer).toBeVisible();
    await drawer.getByRole("button", { name: "收起项目列表" }).tap();
    await expect(drawer).toBeHidden();
    await expect(opener).toBeFocused();
    expect(
      fixture.calls.some((call) =>
        /\/thread\/(start|resume)$|\/turn\/start$/.test(call.path),
      ),
    ).toBe(false);
  } finally {
    module.release();
  }
});

test("discards a pending project drawer touch when switching workbench modes", async ({
  page,
}) => {
  await installSessionUxFixture(page, 1);
  await page.route("**/api/agent-sessions", (route) =>
    route.fulfill({
      json: {
        items: [],
        activeAgentSessionId: null,
        updatedAt: "2026-11-23T00:00:00Z",
      },
    }),
  );
  await page.routeWebSocket("**/ws/**", () => {});
  const module = await pauseSessionAppModule(page);
  try {
    await page.goto("/?mode=session", { waitUntil: "domcontentloaded" });
    await expect.poll(module.requested).toBe(true);
    const opener = page.getByRole("button", {
      name: "展开项目列表",
      exact: true,
    });
    const mode = page.getByRole("group", { name: "工作模式" });
    await opener.tap();
    await mode.getByRole("button", { name: "终端", exact: true }).tap();
    await expect(page.locator(".session-mode")).toBeHidden();
    await page.getByRole("button", { name: "打开会话列表", exact: true }).tap();
    await mode.getByRole("button", { name: "会话", exact: true }).tap();
    await expect(
      page.getByText("正在准备会话内容…", { exact: true }),
    ).toBeVisible();
    module.release();
    await expect(
      page.locator('.session-mode [contenteditable="true"]').first(),
    ).toBeVisible();
    const drawer = page.getByRole("dialog", { name: "项目与会话列表" });
    await expect(drawer).toBeHidden();
    await opener.tap();
    await expect(drawer).toBeVisible();
  } finally {
    module.release();
  }
});

function expectNoAgentActions(calls: { path: string }[]) {
  expect(
    calls.filter(({ path }) =>
      /\/thread\/(start|resume)$|\/turn\/(start|interrupt)$|\/followups\/submit$|\/cc\/(send|interrupt)$|\/acp\/(connect|load-session|prompt|disconnect)$/.test(
        path,
      ),
    ),
  ).toEqual([]);
}

for (const action of ["tap", "Enter", "Space"] as const) {
  test(`choosing a conversation with ${action} closes the mobile project drawer`, async ({
    page,
  }) => {
    const fixture = await installSessionUxFixture(page, 2);
    await page.goto("/?mode=session", { waitUntil: "domcontentloaded" });
    await seedSessionUx(page, 2);
    const opener = page.getByRole("button", {
      name: "展开项目列表",
      exact: true,
    });
    await opener.tap();

    const sidebar = page.getByRole("dialog", { name: "项目与会话列表" });
    const rows = sidebar.locator(".session-sidebar-projects .session-nav-row");
    await expect(rows).toHaveCount(2);
    await rows.first().locator(".session-row-menu").tap();
    await expect(page.getByRole("menu")).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(sidebar).toBeVisible();

    const target = rows.filter({ hasText: "中文会话 1 " });
    if (action === "tap") await target.tap();
    else await target.press(action);
    await expect(page.locator(".session-codex-composer")).toHaveAttribute(
      "data-owner-thread",
      "ux-1",
    );
    await expect(sidebar).toBeHidden();
    await expect(opener).toBeFocused();
    expectNoAgentActions(fixture.calls);
  });
}

test("opening a pinned conversation with the keyboard closes the drawer", async ({
  page,
}) => {
  const fixture = await installSessionUxFixture(page, 2);
  await page.goto("/?mode=session", { waitUntil: "domcontentloaded" });
  await seedSessionUx(page, 2);
  const opener = page.getByRole("button", { name: "展开项目列表", exact: true });
  await opener.tap();
  const sidebar = page.getByRole("dialog", { name: "项目与会话列表" });
  await sidebar
    .locator(".session-sidebar-projects .session-nav-row")
    .filter({ hasText: "中文会话 1 " })
    .locator(".session-row-menu")
    .tap();
  await page.getByRole("menuitem", { name: "置顶", exact: true }).tap();
  const pinned = sidebar
    .locator(".session-nav-row")
    .filter({ has: page.getByRole("button", { name: /^取消置顶/ }) });
  await expect(pinned).toBeVisible();
  await pinned.press("Enter");
  await expect(page.locator(".session-codex-composer")).toHaveAttribute(
    "data-owner-thread",
    "ux-1",
  );
  await expect(sidebar).toBeHidden();
  await expect(opener).toBeFocused();
  expectNoAgentActions(fixture.calls);
});

test("search cancellation returns to the project drawer and opening a result returns to chat", async ({
  page,
}) => {
  const fixture = await installSessionUxFixture(page, 2);
  await page.goto("/?mode=session", { waitUntil: "domcontentloaded" });
  await seedSessionUx(page, 2);
  const opener = page.getByRole("button", { name: "展开项目列表", exact: true });
  await opener.tap();
  const sidebar = page.locator('[data-sidebar="sidebar"][data-mobile="true"]');
  const search = sidebar.getByRole("button", { name: "搜索和管理会话" });
  const manager = page.getByRole("dialog", { name: "管理会话", exact: true });
  await search.tap();
  await expect(manager).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(manager).toBeHidden();
  await expect(sidebar).toBeVisible();
  await expect(search).toBeFocused();

  await search.press("Enter");
  await manager.getByRole("textbox", { name: "搜索会话" }).fill("中文会话 1");
  await manager.getByText(/^中文会话 1 /).tap();
  await expect(page.locator(".session-codex-composer")).toHaveAttribute(
    "data-owner-thread",
    "ux-1",
  );
  await expect(manager).toBeHidden();
  await expect(sidebar).toBeHidden();
  await expect(opener).toBeFocused();
  await opener.tap();
  await expect(sidebar).toBeVisible();
  expectNoAgentActions(fixture.calls);
});

test("opening a search result while unfolded leaves the drawer closed when folded again", async ({
  page,
}) => {
  const fixture = await installSessionUxFixture(page, 2);
  await page.goto("/?mode=session", { waitUntil: "domcontentloaded" });
  await seedSessionUx(page, 2);
  const opener = page.getByRole("button", { name: "展开项目列表", exact: true });
  await opener.tap();
  const drawer = page.locator('[data-sidebar="sidebar"][data-mobile="true"]');
  await drawer.getByRole("button", { name: "搜索和管理会话" }).tap();
  const manager = page.getByRole("dialog", { name: "管理会话", exact: true });
  await expect(manager).toBeVisible();

  await page.setViewportSize({ width: 900, height: 844 });
  await expect(drawer).toHaveCount(0);
  await manager.getByRole("textbox", { name: "搜索会话" }).fill("中文会话 1");
  await manager.getByText(/^中文会话 1 /).tap();
  await expect(manager).toBeHidden();
  const composer = page.locator(".session-codex-composer");
  await expect(composer).toHaveAttribute("data-owner-thread", "ux-1");

  await page.setViewportSize({ width: 390, height: 844 });
  await expect(drawer).toBeHidden();
  await expect(opener).toBeVisible();
  await expect(composer).toHaveAttribute("data-owner-thread", "ux-1");
  expectNoAgentActions(fixture.calls);
});

for (const agent of ["Claude", "ACP"] as const) {
  test(`keyboard selection of ${agent} history returns to the conversation`, async ({
    page,
    baseURL,
  }) => {
    const fixture = await installSessionUxFixture(page, 1);
    const cwd = fixture.threads[0].cwd;
    const title = `${agent} 只读会话`;
    const id = "project-list-history";
    const savedMessage = "只读历史中已保存的消息";
    await page.route(/\/cc\/sessions\?/, (route) =>
      route.fulfill({
        json: {
          sessions: [
            { session_id: id, cwd, summary: title, last_modified: 1 },
          ],
          total: 1,
        },
      }),
    );
    if (agent === "ACP") {
      const stream = await liveStream(page, baseURL!);
      page.once("close", () => void stream.close());
      await page.route(/\/acp\/sessions$/, (route) =>
        route.fulfill({
          json: [
            {
              sessionId: id,
              agentId: "fixture-agent",
              agentTitle: agent,
              cwd,
              title,
              createdAt: "2026-11-01T00:00:00Z",
              updatedAt: "2026-11-01T00:00:00Z",
            },
          ],
        }),
      );
      await page.route(/\/acp\/session\?view=recent$/, (route) =>
        route.fulfill({
          json: {
            data:
              route.request().postDataJSON().session_id === id
                ? [{ id: "saved-message", role: "agent", text: savedMessage }]
                : [],
            nextCursor: null,
            revision: "stored",
            truncated: false,
            projection: "acp-entries",
            metadata: {},
          },
        }),
      );
    }
    await page.goto("/?mode=session", { waitUntil: "domcontentloaded" });
    await seedSessionUx(page, 1);
    await page.evaluate(
      async ({ agent, cwd }) => {
        const loadStore = (path: string) =>
          import(
            performance
              .getEntriesByType("resource")
              .findLast((entry) => new URL(entry.name).pathname === path)
              ?.name ?? path
          );
        if (agent === "Claude") {
          const { useAgentSettingsStore } = await loadStore(
            "/src/session-mode/stores/useAgentSettingsStore.ts",
          );
          useAgentSettingsStore.setState({ selectedAgent: "cc" });
        } else {
          const { useAcpStore } = await loadStore(
            "/src/session-mode/stores/useAcpStore.ts",
          );
          useAcpStore.setState({
            active: true,
            inheritedHistory: {
              sessionId: "previous",
              title: "先前会话",
              cwd,
              viewOnly: true,
            },
          });
        }
      },
      { agent, cwd },
    );
    const opener = page.getByRole("button", {
      name: "展开项目列表",
      exact: true,
    });
    await opener.tap();
    const drawer = page.getByRole("dialog", { name: "项目与会话列表" });
    const row = drawer.locator(".session-nav-row").filter({ hasText: title });
    await expect(row).toBeVisible();
    const start = fixture.calls.length;
    await row.press("Enter");
    await expect(drawer).toBeHidden();
    if (agent === "Claude") {
      await expect(page.locator(`[data-tab-key="cc:${id}"]`)).toHaveAttribute(
        "aria-selected",
        "true",
      );
    } else {
      const source = page.locator(`[data-acp-readonly-source="${id}"]`);
      await expect(source).toContainText(`原会话记录（仅查看）：${title}`);
      await expect(source.getByText(savedMessage, { exact: true })).toBeVisible();
      await expect(page.getByRole("button", { name: "发送消息" })).toBeDisabled();
    }
    await expect(opener).toBeFocused();
    if (agent === "ACP") {
      await page.setViewportSize({ width: 1280, height: 900 });
      await expect(page.getByText(savedMessage, { exact: true })).toBeVisible();
    }
    expectNoAgentActions(fixture.calls.slice(start));
  });
}
