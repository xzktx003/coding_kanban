import {
  expect,
  test,
  type Locator,
  type Page,
  type TestInfo,
} from "@playwright/test";
import { writeFile } from "node:fs/promises";
import { installSessionUxFixture, seedSessionUx } from "./session-ux-fixture";
import {
  installResizeDiagnostics,
  saveResizeDiagnostics,
} from "./resize-observer-diagnostics";

async function fitsViewport(page: Page, locator: Locator) {
  await expect(locator).toBeVisible({ timeout: 30_000 });
  const viewport = page.viewportSize()!;
  await expect.poll(async () => {
    const box = await locator.boundingBox();
    if (!box) return null;
    const fitsContent = await locator.evaluate((el) => el.scrollWidth <= el.clientWidth + 1).catch(() => false);
    return box.x >= 0 && box.y >= 0 && box.x + box.width <= viewport.width + 1 &&
      box.y + box.height <= viewport.height + 1 && fitsContent;
  }, { timeout: 30_000 }).toBe(true);
}

async function controlsAreReachable(
  composer: Locator,
  info: TestInfo,
  phase: string,
) {
  const controls = await composer
    .locator(".session-composer-toolbar button:visible")
    .evaluateAll((elements) =>
      elements.map((element) => {
        const rect = element.getBoundingClientRect();
        const hit = document.elementFromPoint(
          rect.x + rect.width / 2,
          rect.y + rect.height / 2,
        );
        return {
          name:
            element.getAttribute("aria-label") ?? element.textContent?.trim(),
          x: rect.x,
          y: rect.y,
          width: rect.width,
          height: rect.height,
          disabled: (element as HTMLButtonElement).disabled,
          reachable: hit === element || element.contains(hit),
          interceptedBy: hit?.closest("button")?.getAttribute("aria-label"),
        };
      }),
    );
  await writeFile(
    info.outputPath(`controls-${phase}.json`),
    JSON.stringify(controls, null, 2),
  );
  expect(controls.filter((control) => !control.disabled && !control.reachable)).toEqual([]);
  for (let left = 0; left < controls.length; left++) {
    for (let right = left + 1; right < controls.length; right++) {
      const a = controls[left], b = controls[right];
      const overlapX = Math.min(a.x + a.width, b.x + b.width) - Math.max(a.x, b.x);
      const overlapY = Math.min(a.y + a.height, b.y + b.height) - Math.max(a.y, b.y);
      expect(overlapX > 0.5 && overlapY > 0.5, `${a.name} overlaps ${b.name}`).toBe(false);
    }
  }
}

for (const touch of [false, true])
  test.describe(touch ? "phone controls" : "360px desktop composer", () => {
    test.use({
      hasTouch: touch,
      isMobile: touch,
      viewport: { width: touch ? 390 : 1440, height: 900 },
    });
    for (const theme of ["light", "dark"])
      test(`capacity, native donut, all menus and mentions preserve geometry (${theme})`, async ({
        page,
      }, info) => {
        test.setTimeout(90_000);
        await installResizeDiagnostics(page);
        const fixture = await installSessionUxFixture(page, 2);
        const errors: string[] = [];
        page.on("pageerror", (error) => errors.push(error.message));
        await page.route(/\/codex\/skills\/list$/, (route) =>
          route.fulfill({
            json: {
              data: [
                {
                  cwd: fixture.threads[0].cwd,
                  errors: [],
                  skills: [
                    {
                      name: "fixture-skill",
                      path: "/fixture/skill/SKILL.md",
                      description: "Long skill description for a narrow editor",
                      shortDescription: "隔离技能候选",
                      enabled: true,
                      scope: "user",
                      interface: null,
                    },
                  ],
                },
              ],
            },
          }),
        );
        await page.goto("/?mode=session");
        const composer = page.locator(".session-codex-composer").first();
        const editor = composer.locator("[contenteditable=true]").first();
        await editor.waitFor({ timeout: 60_000 });
        await seedSessionUx(page, 2);
        await page.evaluate(async (theme) => {
          const module = (path: string) =>
            import(
              performance
                .getEntriesByType("resource")
                .findLast((e) => new URL(e.name).pathname === path)?.name ??
                path
            );
          const [{ useLayoutStore }, { useThemeStore }, { useAgentCenterStore }] = await Promise.all([
            module("/src/session-mode/stores/useLayoutStore.ts"),
            module("/src/session-mode/stores/settings/useThemeStore.ts"),
            module("/src/session-mode/stores/useAgentCenterStore.ts"),
          ]);
          useAgentCenterStore.setState({
            cards: [{ kind: "codex", id: "ux-0", cwd: "/fixture/项目/very-long-project-path-for-ui-regression", preview: "布局测试" }],
            currentAgentCardId: "ux-0",
            currentAgentCardKind: "codex",
            cardsViewMode: "solo",
          });
          useLayoutStore.setState({
            isSidebarOpen: false,
            isRightPanelOpen: false,
          });
          useThemeStore.getState().setTheme(theme);
        }, theme);
        if (!touch)
          await page
            .locator(".session-composer-width")
            .evaluate((el) => ((el as HTMLElement).style.width = "360px"));
        await editor.fill("保留原会话草稿");
        if (touch) {
          const railToggleTarget = await page.evaluate(() => {
            const mode = document.createElement("div");
            mode.className = "session-mode";
            Object.assign(mode.style, {
              position: "relative",
              width: "300px",
              height: "100px",
              margin: "200px auto",
            });
            const rail = document.createElement("div");
            rail.className = "session-composer-rail";
            const button = document.createElement("button");
            button.className = "session-composer-rail-toggle";
            button.textContent = "展开";
            const content = document.createElement("div");
            content.className = "session-composer-rail-content";
            const item = document.createElement("div");
            item.dataset.composerRailItem = "present";
            content.append(item);
            rail.append(button, content);
            mode.append(rail);
            document.body.append(mode);
            const rect = button.getBoundingClientRect();
            mode.remove();
            return { width: rect.width, height: rect.height };
          });
          expect(railToggleTarget.width).toBeGreaterThanOrEqual(44);
          expect(railToggleTarget.height).toBeGreaterThanOrEqual(44);
          const sourcesTarget = await page.evaluate(() => {
            const mode = document.createElement("div");
            mode.className = "session-mode";
            const button = document.createElement("button");
            button.className =
              "codex-sources-trigger inline-flex items-center gap-1 rounded px-2 py-1 text-xs text-muted-foreground hover:bg-muted focus-visible:outline-2";
            button.textContent = "来源";
            mode.append(button);
            document.body.append(mode);
            const rect = button.getBoundingClientRect();
            mode.remove();
            return { width: rect.width, height: rect.height };
          });
          expect(sourcesTarget.width).toBeGreaterThanOrEqual(44);
          expect(sourcesTarget.height).toBeGreaterThanOrEqual(44);
          const plus = composer.getByRole("button", { name: "附加文件", exact: true });
          const workspace = composer.getByRole("button", {
            name: "配置本地工作环境",
            exact: true,
          });
          for (const target of [plus, workspace]) {
            const box = await target.boundingBox();
            expect(box?.height).toBeGreaterThanOrEqual(44);
          }
          await expect(composer.locator(".session-composer-header-tools")).toBeHidden();
          await plus.click();
          const tools = page.locator(".session-composer-menu");
          const recentChats = tools.getByRole("button", { name: "最近聊天", exact: true });
          const settings = tools.getByRole("button", { name: "Codex 设置", exact: true });
          const shortcuts = tools.getByRole("button", { name: "键盘快捷键", exact: true });
          for (const target of [recentChats, settings, shortcuts]) {
            await expect(target).toBeVisible();
            await expect.poll(async () => (await target.boundingBox())?.height ?? 0).toBeGreaterThanOrEqual(44);
          }
          await recentChats.click();
          const recentMenu = tools.getByRole("group", {
            name: "搜索最近聊天",
            exact: true,
          });
          await expect(recentMenu).toBeVisible();
          const searchBox = await recentMenu
            .getByRole("textbox", { name: "搜索最近聊天", exact: true })
            .boundingBox();
          expect(searchBox?.height).toBeGreaterThanOrEqual(44);
          const recentRows = await recentMenu.locator("button").evaluateAll(
            (buttons) => buttons.map((button) => button.getBoundingClientRect().height),
          );
          expect(recentRows.every((height) => height >= 44)).toBe(true);
          await recentChats.click();
          await shortcuts.click();
          await expect(page.getByRole("textbox", { name: "搜索键盘快捷键" })).toBeVisible();
          await page.keyboard.press("Escape");
          await expect(page.getByRole("textbox", { name: "搜索键盘快捷键" })).toBeHidden();
        } else {
          await expect(composer.getByRole("button", { name: "最近聊天", exact: true })).toBeVisible();
          await expect(composer.getByRole("button", { name: "Codex 菜单", exact: true })).toBeVisible();
        }
        const frame = composer.locator(".session-compact-frame");
        const originalHeight = (await frame.boundingBox())!.height;
        expect(originalHeight).toBe(124);
        await expect(
          composer.locator(".session-native-context-usage"),
        ).toHaveCount(0);
        await page.evaluate(async () => {
          const path = "/src/session-mode/components/codex/stores/index.ts";
          const { useCodexStore } = await import(
            performance
              .getEntriesByType("resource")
              .findLast((e) => new URL(e.name).pathname === path)?.name ?? path
          );
          const modelsPath = "/src/session-mode/stores/useThreadModelStore.ts";
          const { useThreadModelStore, getThreadModelSettings } = await import(
            performance
              .getEntriesByType("resource")
              .findLast((e) => new URL(e.name).pathname === modelsPath)?.name ??
              modelsPath
          );
          useThreadModelStore.setState({
            threads: {
              "ux-0": {
                ...getThreadModelSettings("ux-0"),
                model: "gpt-fixture-long-model-identity-for-layout",
                reasoningEffort: "xhigh",
                revision: 1,
                pending: false,
              },
            },
          });
          const breakdown = (totalTokens: number) => ({
            totalTokens,
            inputTokens: totalTokens,
            outputTokens: 0,
            cachedInputTokens: 0,
            reasoningOutputTokens: 0,
          });
          useCodexStore.setState({
            currentThreadId: "ux-0",
            tokenUsageMap: {
              "ux-0": {
                total: breakdown(1_000_000),
                last: breakdown(25_000),
                modelContextWindow: 100_000,
              },
              "ux-1": {
                total: breakdown(800_000),
                last: breakdown(75_000),
                modelContextWindow: null,
              },
            },
          });
        });
        const capacity = page.getByRole("button", {
          name: "上下文用量：25%",
          exact: true,
        });
        await expect(capacity).toBeVisible();
        await expect(
          composer.locator(".session-composer-actions > .session-native-context-usage"),
        ).toBeVisible();
        const editorBox = (await editor.boundingBox())!;
        const capacityBox = (await capacity.boundingBox())!;
        expect(capacityBox.x).toBeGreaterThanOrEqual(editorBox.x + editorBox.width - 1);
        await controlsAreReachable(composer, info, "idle");
        expect(
          await capacity
            .locator("circle")
            .last()
            .getAttribute("stroke-dashoffset"),
        ).toBe("75");
        const iconSize = await capacity.locator("svg").evaluate((svg) => ({
          width: Number.parseFloat(getComputedStyle(svg).width),
          height: Number.parseFloat(getComputedStyle(svg).height),
        }));
        expect(iconSize.width).toBe(12);
        expect(iconSize.height).toBe(12);
        if (touch) {
          const targetSize = await capacity.evaluate((button) => ({
            width: Number.parseFloat(getComputedStyle(button).width),
            height: Number.parseFloat(getComputedStyle(button).height),
          }));
          expect(targetSize).toEqual({ width: 44, height: 44 });
          const voice = composer.getByRole("button", {
            name: "语音对话",
            exact: true,
          });
          await expect(voice).toBeVisible();
          const voiceTarget = await voice.boundingBox();
          expect(voiceTarget?.width).toBe(44);
          expect(voiceTarget?.height).toBe(44);
        }
        await capacity.click();
        const tooltip = page.getByRole("tooltip");
        await expect(tooltip).toContainText("背景信息窗口：");
        await expect(tooltip).toContainText("25% 已用（剩余 75%）");
        await expect(tooltip).toContainText("已用 25k 标记，共 100k");
        const visibleTooltip = page.locator(
          ".session-native-context-tooltip[data-slot=tooltip-content]",
        );
        const tooltipGeometry = {
          accessible: await tooltip.evaluate((el) => ({
            tag: el.tagName,
            width: el.clientWidth,
            scroll: el.scrollWidth,
            css: el.getAttribute("style"),
          })),
          visible: await visibleTooltip.evaluate((el) => ({
            tag: el.tagName,
            width: el.clientWidth,
            scroll: el.scrollWidth,
            css: el.getAttribute("style"),
          })),
        };
        await writeFile(
          info.outputPath("tooltip-geometry.json"),
          JSON.stringify(tooltipGeometry, null, 2),
        );
        await fitsViewport(page, visibleTooltip);
        await page.screenshot({
          path: info.outputPath(
            `capacity-${touch ? "phone" : "360-pane"}-${theme}.png`,
          ),
          fullPage: true,
        });
        await page.keyboard.press("Escape");
        await expect(tooltip).toBeHidden();
        const composerMenu = page.locator(".session-composer-menu");
        if (await composerMenu.isVisible()) await page.keyboard.press("Escape");
        await expect(composerMenu).toBeHidden();
        for (const [trigger, menu] of [
          [
            composer.getByRole("button", { name: /^模型：/ }),
            page.locator(".session-native-model-menu"),
          ],
          [
            composer.getByRole("button", { name: /^执行权限：/ }),
            page.locator(".session-native-permission-menu"),
          ],
          [
            composer.getByRole("button", { name: "附加文件", exact: true }),
            page.locator(".session-composer-menu"),
          ],
        ] as const) {
          await trigger.click();
          await fitsViewport(page, menu);
          expect((await frame.boundingBox())!.height).toBe(originalHeight);
          await page.screenshot({
            path: info.outputPath(
              `menu-${menu === undefined ? "unknown" : await menu.getAttribute("class").then((value) => value!.split(" ").find((item) => item.startsWith("session-")))}-${touch ? "phone" : "360-pane"}-${theme}.png`,
            ),
            fullPage: true,
          });
          await page.keyboard.press("Escape");
        }
        await editor.fill("");
        await editor.pressSequentially("$fixture", { delay: 20 });
        await expect(editor).toHaveText("$fixture");
        const mentions = page.locator('[data-composer-suggestions="mentions"]');
        await fitsViewport(page, mentions);
        await expect(
          mentions.getByRole("option", { name: /fixture-skill/ }),
        ).toBeVisible();
        await mentions.getByRole("option", { name: /fixture-skill/ }).click();
        await expect(editor).toContainText("fixture-skill");
        expect((await frame.boundingBox())!.height).toBe(originalHeight);
        await page.evaluate(async () => {
          const path = "/src/session-mode/components/codex/stores/index.ts";
          const { useCodexStore } = await import(
            performance
              .getEntriesByType("resource")
              .findLast((e) => new URL(e.name).pathname === path)?.name ?? path
          );
          useCodexStore.setState({
            currentTurnId: "narrow-active-turn",
            threadStatusMap: { "ux-0": { type: "active", activeFlags: [] } },
          });
        });
        await expect(composer.locator(".session-composer-stop")).toHaveCount(0);
        await expect(
          composer.getByRole("button", { name: "加入队列", exact: true }),
        ).toBeVisible();
        await composer
          .getByRole("button", { name: "附加文件", exact: true })
          .click();
        await expect(
          page
            .locator(".session-composer-menu")
            .getByRole("button", { name: "停止生成", exact: true }),
        ).toBeVisible();
        await page.keyboard.press("Escape");
        await expect(page.locator(".session-composer-menu")).toBeHidden();
        await controlsAreReachable(composer, info, "running-long-model");
        expect((await frame.boundingBox())!.height).toBe(originalHeight);
        await page.screenshot({
          path: info.outputPath(
            `running-${touch ? "phone" : "360-pane"}-${theme}.png`,
          ),
          fullPage: true,
        });
        expect(
          await page.evaluate(
            () => document.documentElement.scrollWidth <= innerWidth,
          ),
        ).toBe(true);
        expect(
          fixture.calls.filter((call) =>
            /\/followups\/submit$|\/turn\/start$/.test(call.path),
          ),
        ).toEqual([]);
        await saveResizeDiagnostics(page, info);
        expect(errors).toEqual([]);
        await info.attach("control-geometry", {
          body: JSON.stringify({
            theme,
            touch,
            frame: await frame.boundingBox(),
            iconSize,
          }),
          contentType: "application/json",
        });
      });
  });
