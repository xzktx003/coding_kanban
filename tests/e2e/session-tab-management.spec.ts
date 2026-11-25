import { expect, test, type Page } from "@playwright/test";
import { installSessionUxFixture, seedSessionUx } from "./session-ux-fixture";

async function openTabs(page: Page, count: number) {
  const fixture = await installSessionUxFixture(page, count);
  await page.goto("/?mode=session", { waitUntil: "domcontentloaded" });
  await page.locator(".session-mode [contenteditable=true]").first().waitFor();
  await seedSessionUx(page, count);
  for (let i = 0; i < count; i++)
    await page
      .locator(".session-nav-row[role=button]")
      .filter({ hasText: `中文会话 ${i} ` })
      .first()
      .click();
  await expect(page.locator(".session-tab-strip [role=tab]")).toHaveCount(
    count,
  );
  return fixture;
}

async function tabKeys(page: Page) {
  return page
    .locator(".session-tab-strip [role=tab]")
    .evaluateAll((tabs) => tabs.map((tab) => tab.getAttribute("data-tab-key")));
}

async function waitForTabSync(page: Page) {
  await expect
    .poll(
      () =>
        page.evaluate(async () => {
          const path = "/src/session-mode/stores/useAgentCenterStore.ts";
          const url =
            performance
              .getEntriesByType("resource")
              .findLast((entry) => new URL(entry.name).pathname === path)
              ?.name ?? path;
          const { useAgentCenterStore } = await import(/* @vite-ignore */ url);
          return useAgentCenterStore.getState().pendingTabOperations.length;
        }),
      { timeout: 15000 },
    )
    .toBe(0);
}

const cases = [
  {
    action: "关闭左侧标签",
    remaining: ["ux-1", "ux-2", "ux-3"],
    target: "ux-3",
  },
  { action: "关闭右侧标签", remaining: ["ux-0", "ux-1"], target: "ux-1" },
  { action: "关闭其他标签", remaining: ["ux-1"], target: "ux-1" },
];

for (const scenario of cases) {
  test(`right-click on a background tab: ${scenario.action}`, async ({
    page,
  }, testInfo) => {
    test.setTimeout(60000);
    await page.setViewportSize({ width: 1440, height: 900 });
    const fixture = await openTabs(page, 4);
    const draft = page
      .locator(".session-agent-view [contenteditable=true]")
      .first();
    await expect(page.locator(".session-codex-composer")).toHaveAttribute(
      "data-owner-thread",
      "ux-3",
    );
    await draft.fill("批量关闭前的草稿");
    const callStart = fixture.calls.length;
    await page
      .locator('[data-tab-key="codex:ux-1"]')
      .click({ button: "right" });
    await expect(page.locator(".session-codex-composer")).toHaveAttribute(
      "data-owner-thread",
      "ux-3",
    );
    if (scenario.action === "关闭左侧标签")
      await page.screenshot({
        path: testInfo.outputPath("desktop-menu.png"),
        animations: "disabled",
      });
    await page
      .getByRole("menuitem", { name: scenario.action, exact: true })
      .click();
    await expect
      .poll(() => tabKeys(page))
      .toEqual(scenario.remaining.map((id) => `codex:${id}`));
    await expect(page.locator(".session-codex-composer")).toHaveAttribute(
      "data-owner-thread",
      scenario.target,
    );
    await waitForTabSync(page);
    await page.reload({ waitUntil: "domcontentloaded" });
    await expect
      .poll(() => tabKeys(page), { timeout: 15000 })
      .toEqual(scenario.remaining.map((id) => `codex:${id}`));
    await expect(page.locator(".session-codex-composer")).toHaveAttribute(
      "data-owner-thread",
      scenario.target,
    );
    if (scenario.target !== "ux-3") {
      await page
        .locator(".session-nav-row[role=button]")
        .filter({ hasText: "中文会话 3 " })
        .first()
        .click();
      await expect(
        page.locator(".session-agent-view [contenteditable=true]").first(),
      ).toHaveText("批量关闭前的草稿");
    } else {
      await expect(draft).toHaveText("批量关闭前的草稿");
    }
    expect(
      fixture.calls
        .slice(callStart)
        .filter((call) =>
          /interrupt|delete|worktree.*remove|disconnect|\/stop/.test(call.path),
        ),
    ).toEqual([]);
  });
}

test("desktop right-click works across tab hit areas", async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await openTabs(page, 4);
  const background = page.locator('[data-session-drag-key="codex:ux-1"]');
  const active = page.locator('[data-session-drag-key="codex:ux-3"]');
  const targets = [
    background.getByRole("tab"),
    background.getByRole("button", { name: /^项目详情：/ }),
    active.getByRole("tab"),
    active.getByRole("button", { name: /^标签操作：/ }),
    active.getByRole("button", { name: /^关闭标签：/ }),
  ];
  for (const target of targets) {
    await target.click({ button: "right" });
    await expect(
      page.getByRole("menuitem", { name: "关闭其他标签", exact: true }),
    ).toBeVisible();
    await expect(page.locator(".session-codex-composer")).toHaveAttribute(
      "data-owner-thread",
      "ux-3",
    );
    await page.keyboard.press("Escape");
  }
});

test("right-clicking a different tab retargets an open context menu", async ({
  page,
}) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await openTabs(page, 4);
  const first = page.locator('[data-tab-key="codex:ux-0"]');
  const second = page.locator('[data-tab-key="codex:ux-1"]');
  const firstBox = (await first.boundingBox())!;
  await second.click({ button: "right" });
  const left = page.getByRole("menuitem", {
    name: "关闭左侧标签",
    exact: true,
  });
  await expect(left).not.toHaveAttribute("data-disabled");
  await page.mouse.click(firstBox.x + firstBox.width / 2, firstBox.y + 10, {
    button: "right",
  });
  await expect(left).toHaveAttribute("data-disabled");
  await expect(page.locator(".session-codex-composer")).toHaveAttribute(
    "data-owner-thread",
    "ux-3",
  );
});

test("right-clicking another tab while the tab action menu is open", async ({
  page,
}) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await openTabs(page, 4);
  const first = page.locator('[data-tab-key="codex:ux-0"]');
  const firstBox = (await first.boundingBox())!;
  await page.locator(".session-tab-mobile-menu:visible").click();
  const left = page.getByRole("menuitem", {
    name: "关闭左侧标签",
    exact: true,
  });
  await expect(left).not.toHaveAttribute("data-disabled");
  await page.mouse.click(firstBox.x + firstBox.width / 2, firstBox.y + 10, {
    button: "right",
  });
  await expect(left).toHaveAttribute("data-disabled");
});

test("desktop tab context menu works after returning to session mode", async ({
  page,
}) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await openTabs(page, 3);
  await page.getByRole("button", { name: "终端", exact: true }).first().click();
  await page.getByRole("button", { name: "会话", exact: true }).first().click();
  await page.locator('[data-tab-key="codex:ux-1"]').click({ button: "right" });
  await expect(
    page.getByRole("menuitem", { name: "关闭其他标签", exact: true }),
  ).toBeVisible();
});

test("a control-click on a tab is not intercepted as a drag", async ({
  page,
}) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await openTabs(page, 3);
  const tab = page.locator('[data-tab-key="codex:ux-1"]');
  await tab.hover();
  await page.evaluate(() => {
    document.addEventListener(
      "pointerdown",
      (event) => {
        (window as any).__controlClickPrevented = event.defaultPrevented;
      },
      { once: true },
    );
  });
  await page.keyboard.down("Control");
  await page.mouse.down();
  await page.mouse.up();
  await page.keyboard.up("Control");
  expect
    .soft(await page.evaluate(() => (window as any).__controlClickPrevented))
    .toBe(false);
  await expect(page.locator(".session-codex-composer")).toHaveAttribute(
    "data-owner-thread",
    "ux-2",
  );
  const box = (await tab.boundingBox())!;
  await tab.dispatchEvent("contextmenu", {
    button: 0,
    ctrlKey: true,
    clientX: box.x + box.width / 2,
    clientY: box.y + box.height / 2,
  });
  await expect(
    page.getByRole("menuitem", { name: "关闭其他标签", exact: true }),
  ).toBeVisible();
});

test("secondary pointer press on a tab project label is not cancelled", async ({
  page,
}) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await openTabs(page, 3);
  const project = page
    .locator('[data-session-drag-key="codex:ux-1"]')
    .getByRole("button", { name: /^项目详情：/ });
  const accepted = await project.evaluate((element) =>
    element.dispatchEvent(
      new PointerEvent("pointerdown", {
        bubbles: true,
        cancelable: true,
        pointerType: "mouse",
        button: 2,
        buttons: 2,
      }),
    ),
  );
  expect(accepted).toBe(true);
  await project.click({ button: "right" });
  await expect(
    page.getByRole("menuitem", { name: "关闭其他标签", exact: true }),
  ).toBeVisible();
  await page.keyboard.press("Escape");
  const acceptedControl = await project.evaluate((element) =>
    element.dispatchEvent(
      new PointerEvent("pointerdown", {
        bubbles: true,
        cancelable: true,
        pointerType: "mouse",
        button: 0,
        buttons: 1,
        ctrlKey: true,
      }),
    ),
  );
  expect(acceptedControl).toBe(true);
  await project.dispatchEvent("click", { button: 0, ctrlKey: true });
  await expect(page.getByRole("menu")).toHaveCount(0);
  await project.dispatchEvent("contextmenu", { button: 0, ctrlKey: true });
  await expect(
    page.getByRole("menuitem", { name: "关闭其他标签", exact: true }),
  ).toBeVisible();
});

test("desktop right-click remains responsive with many followed tabs", async ({
  page,
}) => {
  test.setTimeout(60000);
  await page.setViewportSize({ width: 1440, height: 900 });
  await installSessionUxFixture(page, 72);
  const cards = Array.from({ length: 72 }, (_, index) => ({
    kind: "codex",
    id: `ux-${index}`,
    cwd: "/fixture/项目/very-long-project-path-for-ui-regression",
  }));
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));
  await page.route("**/api/session/tabs", async (route) => {
    await route.fulfill({
      json: { initialized: true, revision: 1, sequence: 0, cards },
    });
  });
  await page.addInitScript((initialCards) => {
    localStorage.setItem(
      "kanban.session.agent-center-store",
      JSON.stringify({
        version: 5,
        state: {
          cards: initialCards,
          currentAgentCardId: "ux-71",
          currentAgentCardKind: "codex",
          cardsViewMode: "solo",
          sharedTabsInitialized: true,
        },
      }),
    );
  }, cards);
  await page.goto("/?mode=session", { waitUntil: "domcontentloaded" });
  await expect(page.locator(".session-tab-strip [role=tab]")).toHaveCount(72);
  for (const id of ["ux-0", "ux-71"]) {
    const tab = page.locator(`[data-tab-key="codex:${id}"]`);
    await tab.scrollIntoViewIfNeeded();
    await tab.click({ button: "right" });
    await expect(
      page.getByRole("menuitem", { name: "关闭其他标签", exact: true }),
    ).toBeVisible();
    await page.keyboard.press("Escape");
  }
  expect(errors).toEqual([]);
});

test("mouse right-click works after an interrupted touch on the tab menu", async ({
  page,
}) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await openTabs(page, 3);
  const menu = page.locator(".session-tab-mobile-menu:visible");
  const box = (await menu.boundingBox())!;
  const interruptedTouch = () =>
    menu.dispatchEvent("pointerdown", {
      pointerType: "touch",
      pointerId: 42,
      isPrimary: true,
      clientX: box.x + box.width / 2,
      clientY: box.y + box.height / 2,
    });
  await interruptedTouch();
  await menu.click({ button: "right" });
  await expect(
    page.getByRole("menuitem", { name: "关闭其他标签", exact: true }),
  ).toBeVisible();
  await page.keyboard.press("Escape");
  await interruptedTouch();
  await page.evaluate(() => window.dispatchEvent(new Event("blur")));
  await menu.focus();
  await page.keyboard.press("Shift+F10");
  await expect(
    page.getByRole("menuitem", { name: "关闭其他标签", exact: true }),
  ).toBeVisible();
});

test("the tab context menu is usable from the keyboard", async ({ page }) => {
  await openTabs(page, 3);
  const tab = page.locator('[data-tab-key="codex:ux-2"]');
  await tab.focus();
  await page.keyboard.press("Shift+F10");
  await expect(
    page.getByRole("menuitem", { name: "关闭左侧标签", exact: true }),
  ).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(tab).toBeFocused();
  await expect(page.locator(".session-codex-composer")).toHaveAttribute(
    "data-owner-thread",
    "ux-2",
  );
  const menuButton = page.locator(".session-tab-mobile-menu:visible");
  await menuButton.focus();
  await page.keyboard.press("Enter");
  await expect(menuButton).toHaveAttribute("aria-expanded", "true");
  await page.keyboard.press("Escape");
  await expect(menuButton).toBeFocused();
});

async function openSplitTabs(page: Page) {
  const groups = page.locator("[data-session-group]");
  await expect(groups).toHaveCount(1);
  const body = groups.first().locator("[data-session-group-body]");
  const box = (await body.boundingBox())!;
  await page.locator('[data-tab-key="codex:ux-3"]').hover();
  await page.mouse.down();
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2, {
    steps: 8,
  });
  await page.mouse.move(box.x + box.width - 8, box.y + box.height / 2, {
    steps: 8,
  });
  await page.mouse.up();
  await expect(groups).toHaveCount(2);
}

for (const action of ["click", "Enter"] as const) {
  test(`selecting a tab with ${action} in an inactive split group keeps the exact input target`, async ({
    page,
  }) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    const fixture = await openTabs(page, 4);
    const composer = page.locator(".session-codex-composer");
    const editor = composer.locator("[contenteditable=true]");
    const tab = page.locator('[data-tab-key="codex:ux-1"]');
    await tab.click();
    await expect(composer).toHaveAttribute("data-owner-thread", "ux-1");
    await editor.fill("有一个属于左侧会话的草稿");
    await page.locator('[data-tab-key="codex:ux-3"]').click();
    await openSplitTabs(page);
    const group = page.locator("[data-session-group]").filter({ has: tab });
    await expect(group).toHaveAttribute("data-group-active", "false");
    await expect(tab).toHaveAttribute("aria-selected", "false");
    await expect(composer).toHaveAttribute("data-owner-thread", "ux-3");
    await editor.fill("有一个属于右侧会话的草稿");

    if (action === "click") await tab.click();
    else await tab.press("Enter");

    await expect(tab).toHaveAttribute("aria-selected", "true");
    await expect(group).toHaveAttribute("data-group-active", "true");
    await expect(composer).toHaveAttribute("data-owner-thread", "ux-1");
    await expect(editor).toHaveText("有一个属于左侧会话的草稿");
    await expect(editor).toBeFocused();
    const rightBody = page.locator("[data-session-group-body]").last();
    await rightBody.click({ position: { x: 20, y: 20 } });
    await expect(composer).toHaveAttribute("data-owner-thread", "ux-3");
    await expect(editor).toHaveText("有一个属于右侧会话的草稿");
    expect(
      fixture.calls.filter(({ path }) =>
        /\/turn\/(start|steer|interrupt)$|\/thread\/(resume|archive)$/.test(path),
      ),
    ).toEqual([]);
  });
}

test("closing an unselected tab in an inactive split group keeps the input destination", async ({
  page,
}) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  const fixture = await openTabs(page, 4);
  await openSplitTabs(page);
  const composer = page.locator(".session-codex-composer");
  const editor = composer.locator("[contenteditable=true]");
  await expect(composer).toHaveAttribute("data-owner-thread", "ux-3");
  await editor.fill("继续写右侧会话");
  const row = page.locator('[data-session-drag-key="codex:ux-1"]');
  await expect(row.getByRole("tab")).toHaveAttribute("aria-selected", "false");
  await row.hover();
  await row.getByRole("button", { name: /^关闭标签：/ }).click();
  await expect(row).toHaveCount(0);
  await expect(composer).toHaveAttribute("data-owner-thread", "ux-3");
  await expect(editor).toHaveText("继续写右侧会话");
  expect(
    fixture.calls.filter(({ path }) =>
      /\/turn\/(start|steer|interrupt)$|\/thread\/(resume|archive)$/.test(path),
    ),
  ).toEqual([]);
});

test("batch close affects only the clicked split group", async ({ page }) => {
  test.setTimeout(60000);
  await page.setViewportSize({ width: 1440, height: 900 });
  const fixture = await openTabs(page, 4);
  await openSplitTabs(page);
  const groups = page.locator("[data-session-group]");
  await expect(page.locator(".session-codex-composer")).toHaveAttribute(
    "data-owner-thread",
    "ux-3",
  );
  const callStart = fixture.calls.length;
  await page.locator('[data-tab-key="codex:ux-1"]').click({ button: "right" });
  await page
    .getByRole("menuitem", { name: "关闭其他标签", exact: true })
    .click();
  await expect.poll(() => tabKeys(page)).toEqual(["codex:ux-1", "codex:ux-3"]);
  await expect(page.locator(".session-codex-composer")).toHaveAttribute(
    "data-owner-thread",
    "ux-3",
  );
  await expect(groups).toHaveCount(2);
  await waitForTabSync(page);
  await page.reload({ waitUntil: "domcontentloaded" });
  await expect(groups).toHaveCount(2);
  await expect.poll(() => tabKeys(page)).toEqual(["codex:ux-1", "codex:ux-3"]);
  await expect(page.locator(".session-codex-composer")).toHaveAttribute(
    "data-owner-thread",
    "ux-3",
  );
  expect(
    fixture.calls
      .slice(callStart)
      .filter((call) =>
        /interrupt|delete|worktree.*remove|disconnect|\/stop/.test(call.path),
      ),
  ).toEqual([]);
});

test.describe("touch-sized menu", () => {
  test.use({
    hasTouch: true,
    isMobile: true,
    viewport: { width: 1440, height: 900 },
  });
  test("a swipe starting on the tab menu scrolls without opening it", async ({
    page,
    context,
  }) => {
    test.setTimeout(60000);
    await openTabs(page, 6);
    await page.setViewportSize({ width: 390, height: 844 });
    const menu = page.locator(".session-tab-mobile-menu:visible");
    await menu.scrollIntoViewIfNeeded();
    const strip = page.locator(".session-tab-strip").first();
    const scrollBefore = await strip.evaluate((element) => element.scrollLeft);
    expect(scrollBefore).toBeGreaterThan(0);
    const box = (await menu.boundingBox())!;
    const x = box.x + box.width / 2;
    const y = box.y + box.height / 2;
    const touch = await context.newCDPSession(page);
    await touch.send("Input.dispatchTouchEvent", {
      type: "touchStart",
      touchPoints: [{ x, y }],
    });
    await expect(menu).toHaveAttribute("aria-expanded", "false");
    // A long touch must not open the parent tab's context menu either.
    await page.waitForTimeout(750);
    await expect(page.getByRole("menu")).toHaveCount(0);
    await touch.send("Input.dispatchTouchEvent", {
      type: "touchMove",
      touchPoints: [{ x: x + 35, y }],
    });
    await touch.send("Input.dispatchTouchEvent", {
      type: "touchMove",
      touchPoints: [{ x: x + 65, y }],
    });
    await touch.send("Input.dispatchTouchEvent", {
      type: "touchEnd",
      touchPoints: [],
    });
    await expect(menu).toHaveAttribute("aria-expanded", "false");
    await expect
      .poll(() => strip.evaluate((element) => element.scrollLeft))
      .toBeLessThan(scrollBefore);
    await menu.scrollIntoViewIfNeeded();
    const cancelBox = (await menu.boundingBox())!;
    const cancelX = cancelBox.x + cancelBox.width / 2;
    const cancelY = cancelBox.y + cancelBox.height / 2;
    await touch.send("Input.dispatchTouchEvent", {
      type: "touchStart",
      touchPoints: [{ x: cancelX, y: cancelY }],
    });
    await touch.send("Input.dispatchTouchEvent", {
      type: "touchCancel",
      touchPoints: [],
    });
    await expect(menu).toHaveAttribute("aria-expanded", "false");
    await touch.send("Input.dispatchTouchEvent", {
      type: "touchStart",
      touchPoints: [{ x: cancelX, y: cancelY }],
    });
    await touch.send("Input.dispatchTouchEvent", {
      type: "touchMove",
      touchPoints: [{ x: cancelX, y: cancelY + 35 }],
    });
    await touch.send("Input.dispatchTouchEvent", {
      type: "touchEnd",
      touchPoints: [],
    });
    await expect(menu).toHaveAttribute("aria-expanded", "false");
    await menu.tap();
    await expect(menu).toHaveAttribute("aria-expanded", "true");
    await expect(
      page.getByRole("menuitem", { name: "关闭左侧标签", exact: true }),
    ).toBeVisible();
    await touch.send("Input.dispatchTouchEvent", {
      type: "touchStart",
      touchPoints: [{ x: cancelX, y: cancelY }],
    });
    await touch.send("Input.dispatchTouchEvent", {
      type: "touchEnd",
      touchPoints: [],
    });
    await expect(menu).toHaveAttribute("aria-expanded", "false");
    await touch.send("Input.dispatchTouchEvent", {
      type: "touchStart",
      touchPoints: [{ x: cancelX, y: cancelY }],
    });
    await touch.send("Input.dispatchTouchEvent", {
      type: "touchMove",
      touchPoints: [{ x: cancelX + 3, y: cancelY + 2 }],
    });
    await touch.send("Input.dispatchTouchEvent", {
      type: "touchEnd",
      touchPoints: [],
    });
    await expect(menu).toHaveAttribute("aria-expanded", "true");
    await touch.detach();
  });
  test("the selected tab menu closes left and all on a narrow viewport", async ({
    page,
  }) => {
    test.setTimeout(60000);
    const fixture = await openTabs(page, 4);
    await page.setViewportSize({ width: 390, height: 844 });
    const menu = page.locator(".session-tab-mobile-menu:visible");
    const box = (await menu.boundingBox())!;
    expect(box.width).toBeGreaterThanOrEqual(44);
    expect(box.height).toBeGreaterThanOrEqual(44);
    const callStart = fixture.calls.length;
    await menu.tap();
    const left = page.getByRole("menuitem", {
      name: "关闭左侧标签",
      exact: true,
    });
    // The menu opens with a scale animation; measure its settled touch target.
    await expect
      .poll(async () => (await left.boundingBox())?.height ?? 0)
      .toBeGreaterThanOrEqual(44);
    await left.tap();
    await expect.poll(() => tabKeys(page)).toEqual(["codex:ux-3"]);
    await menu.tap();
    await expect(
      page.getByRole("menuitem", { name: "关闭其他标签", exact: true }),
    ).toHaveAttribute("data-disabled");
    await page
      .getByRole("menuitem", { name: "关闭此组所有标签", exact: true })
      .tap();
    await expect.poll(() => tabKeys(page)).toEqual([]);
    expect(
      await page.evaluate(
        () => document.documentElement.scrollWidth <= innerWidth,
      ),
    ).toBe(true);
    expect(
      fixture.calls
        .slice(callStart)
        .filter((call) =>
          /interrupt|delete|worktree.*remove|disconnect|\/stop/.test(call.path),
        ),
    ).toEqual([]);
  });
});
