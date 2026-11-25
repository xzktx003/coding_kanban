import { writeFile } from "node:fs/promises";
import { expect, test, type Page } from "@playwright/test";
import { installSessionUxFixture, seedSessionUx } from "./session-ux-fixture";
import { liveStream } from "./session-sse-fixture";
import {
  installResizeDiagnostics,
  saveResizeDiagnostics,
} from "./resize-observer-diagnostics";

async function prepare(
  page: import("@playwright/test").Page,
  longRows = false,
  width = 1440,
) {
  const fixture = await installSessionUxFixture(page, 1);
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));
  await installResizeDiagnostics(page);
  await page.setViewportSize({ width, height: 1000 });
  await page.goto("/?mode=session");
  await page
    .locator(".session-codex-composer [contenteditable=true]")
    .first()
    .waitFor();
  await seedSessionUx(page, 1);
  await page.evaluate(
    async ({ longRows }) => {
      const module = (path: string) =>
        import(
          performance
            .getEntriesByType("resource")
            .findLast((e) => new URL(e.name).pathname === path)?.name ?? path
        );
      const [{ useCodexStore }, { useLayoutStore }, { useAgentCenterStore }] =
        await Promise.all([
          module("/src/session-mode/components/codex/stores/index.ts"),
          module("/src/session-mode/stores/useLayoutStore.ts"),
          module("/src/session-mode/stores/useAgentCenterStore.ts"),
        ]);
      const events = Array.from({ length: 400 }, (_, index) => ({
        method: "item/completed",
        params: {
          threadId: "ux-0",
          turnId: `smooth-turn-${index}`,
          item: {
            id: `smooth-item-${index}`,
            type: "agentMessage",
            phase: "final_answer",
            text:
              longRows && index % 4 === 0
                ? `长代码消息 ${index}\n\n\x60\x60\x60typescript\n${Array.from({ length: 60 }, (_, line) => `const value${line} = ${index} + ${line};`).join("\n")}\n\x60\x60\x60\n\n代码之后继续阅读 ${index}`
                : `阅读消息 ${index}\n\n正文内容各自保持。`,
          },
        },
      }));
      useLayoutStore.setState({
        isSidebarOpen: false,
        isRightPanelOpen: false,
      });
      useAgentCenterStore.getState().addAgentCard(
        {
          kind: "codex",
          id: "ux-0",
          cwd: "/fixture/项目/very-long-project-path-for-ui-regression",
          preview: "平滑滚动验收",
        },
        { activate: true },
      );
      useAgentCenterStore.setState({ cardsViewMode: "solo" });
      useCodexStore.setState({
        events: { "ux-0": events },
        historyLoadedMap: { "ux-0": true },
        historyLoadingMap: {},
        threadStatusMap: { "ux-0": { type: "idle" } },
        currentThreadId: "ux-0",
      });
      (window as any).__smoothStore = useCodexStore;
      // Match the notification handler's bounded batch path for live deltas.
      (window as any).__smoothDelta = (event: unknown) =>
        useCodexStore.getState().setStreamingAgentDeltas("ux-0", [event]);
    },
    { longRows },
  );
  await expect(page.getByText("阅读消息 399", { exact: true })).toBeVisible();
  const viewport = page
    .locator(".thread-surface")
    .first()
    .locator('xpath=ancestor::*[@data-slot="scroll-area-viewport"]');
  await page
    .locator(".session-codex-composer [contenteditable=true]")
    .first()
    .fill("平滑滚动的会话草稿");
  return { fixture, errors, viewport };
}

for (const width of [1440, 390]) {
  test(`keyboard reaches the Codex conversation from a neighboring control at ${width}px`, async ({
    page,
  }) => {
    const { fixture, errors, viewport } = await prepare(page, false, width);
    const composer = page
      .locator(".session-codex-composer [contenteditable=true]")
      .first();
    await page.locator('[data-tab-key="codex:ux-0"]').focus();
    for (let step = 0; step < 16; step++) {
      await page.keyboard.press("Tab");
      if (await viewport.evaluate((el) => document.activeElement === el)) break;
    }
    await expect(viewport).toBeFocused();
    await expect(viewport).toHaveAccessibleName("对话");
    expect(await viewport.evaluate((el) => el.matches(":focus-visible"))).toBe(true);

    await page.keyboard.press("PageUp");
    await expect
      .poll(() =>
        viewport.evaluate(
          (el) => el.scrollHeight - el.scrollTop - el.clientHeight,
        ),
      )
      .toBeGreaterThan(120);
    const jump = page.getByRole("button", { name: "回到最新", exact: true });
    await expect(jump).toBeVisible();
    await jump.focus();
    await page.keyboard.press("Space");
    await expect(viewport).toBeFocused();
    await expect
      .poll(() =>
        viewport.evaluate(
          (el) => el.scrollHeight - el.scrollTop - el.clientHeight,
        ),
      )
      .toBeLessThanOrEqual(1);
    await expect(page.getByText("阅读消息 399", { exact: true })).toBeVisible();
    await expect(composer).toHaveText("平滑滚动的会话草稿");
    expect(
      fixture.calls.filter(({ path }) =>
        /\/turn\/(start|steer|interrupt)$|\/thread\/resume$/.test(path),
      ),
    ).toEqual([]);
    expect(errors).toEqual([]);
  });
}

test("keyboard activation of the return button retains conversation focus", async ({
  page,
}) => {
  const { viewport } = await prepare(page);
  await viewport.hover();
  await page.mouse.wheel(0, -620);
  const jump = page.getByRole("button").filter({ hasText: "回到最新" });
  await expect(jump).toBeVisible();
  await jump.focus();
  await page.keyboard.press("Enter");
  await expect(viewport).toBeFocused();
  await page.keyboard.press("PageUp");
  await expect(jump).toBeVisible();
});

for (const [width, hasTouch] of [
  [1440, false],
  [390, true],
] as const) {
  test.describe(`keyboard focus during output at ${width}px`, () => {
    test.use({ hasTouch, isMobile: hasTouch });

    test("a focused reply action stays usable as the next reply grows", async ({
      page,
      baseURL,
    }, info) => {
      const stream = await liveStream(page, baseURL!);
      try {
        await page.context().grantPermissions(["clipboard-read", "clipboard-write"], {
          origin: baseURL!,
        });
        const { fixture, errors, viewport } = await prepare(page, false, width);
        await expect.poll(stream.connections).toBeGreaterThan(0);
        const gap = () =>
          viewport.evaluate(
            (el) => el.scrollHeight - el.clientHeight - el.scrollTop,
          );
        const turnId = "focus-live-turn";
        const itemId = "focus-live-reply";
        let sequence = 0;
        stream.emit(++sequence, {
          method: "turn/started",
          params: {
            threadId: "ux-0",
            turn: { id: turnId, status: "inProgress", items: [], error: null },
          },
        });
        const append = (delta: string) =>
          stream.emit(++sequence, {
            method: "item/agentMessage/delta",
            params: { threadId: "ux-0", turnId, itemId, delta },
          });
        const live = viewport.locator("[data-codex-streaming-text]");
        append("开始输出下一条回复。");
        await expect(live).toContainText("开始输出下一条回复。");
        await expect.poll(gap).toBeLessThanOrEqual(1);

        const reply = viewport.locator('[data-owner-item="smooth-item-399"]');
        const copy = reply.locator("button.codex-native-copy");
        await expect(reply).toBeInViewport();
        if (!hasTouch) await reply.hover();
        await reply
          .getByRole("button", { name: "从这里创建聊天分支" })
          .focus({ timeout: 5000 });
        await page.keyboard.press("Shift+Tab");
        await expect(copy).toBeFocused();
        await expect(copy).toBeInViewport({ ratio: 0.5 });
        expect(await copy.evaluate((el) => el.matches(":focus-visible")))
          .toBe(true);

        append("\n\n短输出仍然跟随。");
        await expect(live).toContainText("短输出仍然跟随。");
        await expect.poll(gap).toBeLessThanOrEqual(1);
        await expect(copy).toBeFocused();
        await expect(copy).toBeInViewport({ ratio: 0.5 });

        const tail = "此处可恢复跟随最新回复。";
        append(`\n\n${"新输出持续占用可见空间。\n\n".repeat(95)}${tail}`);
        await expect(live).toContainText(tail);
        const settled = await viewport.evaluate(async (el) => {
          await new Promise<void>((resolve) => {
            requestAnimationFrame(() => requestAnimationFrame(() => resolve()));
          });
          return {
            gap: el.scrollHeight - el.clientHeight - el.scrollTop,
            focused: document.activeElement?.getAttribute("aria-label"),
            liveHeight: el
              .querySelector("[data-codex-live-message]")
              ?.getBoundingClientRect().height,
            viewHeight: el.clientHeight,
          };
        });
        await writeFile(
          info.outputPath("focus-during-output.json"),
          JSON.stringify(settled, null, 2),
        );
        expect(settled.liveHeight).toBeGreaterThan(settled.viewHeight);
        expect(settled.gap).toBeGreaterThan(200);
        await expect(copy).toBeInViewport({ ratio: 0.5 });
        await expect(copy).toBeFocused();
        const jump = page.getByRole("button", { name: /回到最新/ });
        await expect(jump).toBeInViewport();
        await expect(jump).toHaveAttribute("data-new-messages", "");
        const before = (await copy.boundingBox())!.y;
        append("\n\n按键操作期间仍收到增量。");
        await expect(live).toContainText("按键操作期间仍收到增量。");
        await expect(copy).toBeFocused();
        expect(Math.abs((await copy.boundingBox())!.y - before)).toBeLessThan(2);
        await page.keyboard.press("Enter");
        await expect(copy).toHaveAccessibleName("已复制");
        expect(await page.evaluate(() => navigator.clipboard.readText()))
          .toContain("阅读消息 399");

        await jump.focus();
        await page.keyboard.press("Enter");
        await expect(viewport).toBeFocused();
        await expect.poll(gap).toBeLessThanOrEqual(1);
        await expect(jump).toHaveCount(0);
        append("\n\n恢复跟随后收到的增量。");
        await expect(live).toContainText("恢复跟随后收到的增量。");
        await expect.poll(gap).toBeLessThanOrEqual(1);
        await expect(
          page.locator(".session-codex-composer [contenteditable=true]").first(),
        ).toHaveText("平滑滚动的会话草稿");
        expect(
          fixture.calls.filter(({ path }) =>
            /\/turn\/(start|steer|interrupt)$|\/thread\/resume$/.test(path),
          ),
        ).toEqual([]);
        expect(errors).toEqual([]);
        expect(
          await page.evaluate(() => (window as any).__resizeObserverReceipts.errors),
        ).toEqual([]);
      } finally {
        await stream.close();
      }
    });
  });
}

test.describe("phone return to latest", () => {
  test.use({ hasTouch: true, isMobile: true });

  async function dragTouch(
    page: Page,
    x: number,
    y: number,
    offsets = [25, 50, 75, 100, 125],
  ) {
    const touch = await page.context().newCDPSession(page);
    try {
      await touch.send("Input.dispatchTouchEvent", {
        type: "touchStart",
        touchPoints: [{ x, y }],
      });
      for (const offset of offsets) {
        await touch.send("Input.dispatchTouchEvent", {
          type: "touchMove",
          touchPoints: [{ x, y: y + offset }],
        });
      }
      await touch.send("Input.dispatchTouchEvent", {
        type: "touchEnd",
        touchPoints: [],
      });
    } finally {
      await touch.detach();
    }
  }

  test("keeps the return action recognizable and tappable without a synthesized click", async ({
    page,
  }) => {
    const { fixture, errors, viewport } = await prepare(page, false, 390);
    await page.setViewportSize({ width: 390, height: 844 });
    const gap = () =>
      viewport.evaluate(
        (el) => el.scrollHeight - el.scrollTop - el.clientHeight,
      );
    const jump = page.getByRole("button", { name: /回到最新/ });
    await expect.poll(gap).toBeLessThanOrEqual(1);
    await expect(jump).toHaveCount(0);

    const box = (await viewport.boundingBox())!;
    await dragTouch(
      page,
      Math.round(box.x + box.width / 2),
      Math.round(box.y + 40),
    );
    await expect.poll(gap).toBeGreaterThan(50);
    await expect(jump).toHaveText("回到最新");
    await page.evaluate(() => {
      (window as any).__smoothDelta({
        method: "item/agentMessage/delta",
        params: {
          threadId: "ux-0",
          turnId: "phone-return-live-turn",
          itemId: "phone-return-live-item",
          delta: "翻阅历史期间收到的新输出。",
        },
      });
    });
    await expect(jump).toHaveAccessibleName("有新消息，回到最新");
    await expect.poll(gap).toBeGreaterThan(50);
    await expect(jump).toHaveText("回到最新");
    await expect(jump).toHaveAttribute("data-new-messages", "");
    await expect(jump).toBeInViewport({ ratio: 1 });
    const target = await jump.evaluate((button) => {
      const rect = button.getBoundingClientRect();
      const x = Math.round(rect.x + rect.width / 2);
      const y = Math.round(rect.y + rect.height / 2);
      return { x, y, hit: button.contains(document.elementFromPoint(x, y)) };
    });
    expect(target.hit).toBe(true);
    // A drag that starts and ends on the button is still a scroll gesture.
    await dragTouch(page, target.x, target.y, [-25, -50, 0]);
    await expect(jump).toBeInViewport({ ratio: 1 });
    await expect.poll(gap).toBeGreaterThan(50);
    await jump.evaluate(() => {
      // A browser may deliver the full touch tap without synthesizing click
      // immediately after a fast scroll. Exercise that path deterministically.
      window.addEventListener("click", (event) => event.stopImmediatePropagation(), {
        capture: true,
        once: true,
      });
    });
    await page.touchscreen.tap(target.x, target.y);
    await expect(jump).toHaveCount(0);
    await expect.poll(gap).toBeLessThanOrEqual(1);
    await expect(
      page.getByText("翻阅历史期间收到的新输出。"),
    ).toBeInViewport();
    await expect(
      page.locator(".session-codex-composer [contenteditable=true]").first(),
    ).toHaveText("平滑滚动的会话草稿");
    expect(
      fixture.calls.filter(({ path }) =>
        /\/turn\/(start|steer|interrupt)$|\/thread\/resume$/.test(path),
      ),
    ).toEqual([]);
    expect(errors).toEqual([]);
  });

  for (const layout of ["多会话网格", "会话列表"]) {
    test(`offers a return when only the outer list hides the latest message in ${layout}`, async ({
      page,
    }) => {
      const { fixture, errors, viewport } = await prepare(page, false, 390);
      await page.setViewportSize({ width: 390, height: 844 });
      await page.getByRole("button", { name: "更多功能", exact: true }).tap();
      await page.getByRole("menuitemradio", { name: layout, exact: true }).tap();
      const card = page.locator('[data-session-card="ux-0"]');
      const list = page.locator(".session-card-list");
      const latest = card.locator("[data-session-latest]");
      const lastParagraph = card
        .getByText("阅读消息 399", { exact: true })
        .locator("..")
        .getByText("正文内容各自保持。", { exact: true });
      const jump = card.getByRole("button", { name: "回到最新", exact: true });
      const gap = () =>
        viewport.evaluate(
          (el) => el.scrollHeight - el.scrollTop - el.clientHeight,
        );
      await expect(latest).toBeInViewport();
      await expect.poll(gap).toBeLessThanOrEqual(1);
      await expect(jump).toHaveCount(0);

      const editor = page.locator(
        ".session-native-composer [contenteditable=true]",
      );
      await editor.tap();
      await page.setViewportSize({ width: 390, height: 360 });
      const tapToReturn = async () => {
        await expect(latest).not.toBeInViewport();
        await expect.poll(gap).toBeLessThanOrEqual(1);
        await expect(jump).toBeInViewport({ ratio: 1 });
        const target = (await jump.boundingBox())!;
        await page.touchscreen.tap(
          target.x + target.width / 2,
          target.y + target.height / 2,
        );
        await expect(latest).toBeInViewport();
        await expect(lastParagraph).toBeInViewport({ ratio: 1 });
        await expect.poll(gap).toBeLessThanOrEqual(1);
        await expect(jump).toHaveCount(0);
      };
      await tapToReturn();

      // Drag the list's padding so the outer container alone scrolls.
      const box = (await list.boundingBox())!;
      await dragTouch(page, Math.round(box.x + 3), Math.round(box.y + 18));
      await tapToReturn();
      await expect(editor).toHaveText("平滑滚动的会话草稿");
      expect(
        fixture.calls.filter(({ path }) =>
          /\/turn\/(start|steer|interrupt)$|\/thread\/resume$/.test(path),
        ),
      ).toEqual([]);
      expect(errors).toEqual([]);
    });

    test(`returns to the visible latest message when the keyboard clips a card in ${layout}`, async ({
      page,
    }, info) => {
      const { fixture, errors, viewport } = await prepare(page, false, 390);
      await page.setViewportSize({ width: 390, height: 844 });
      await page.getByRole("button", { name: "更多功能", exact: true }).tap();
      await page.getByRole("menuitemradio", { name: layout, exact: true }).tap();
      const card = page.locator('[data-session-card="ux-0"]');
      const latest = card.locator("[data-session-latest]");
      const gap = () =>
        viewport.evaluate(
          (el) => el.scrollHeight - el.scrollTop - el.clientHeight,
        );
      await expect(latest).toBeInViewport();
      await expect.poll(gap).toBeLessThanOrEqual(1);
      const box = (await viewport.boundingBox())!;
      await dragTouch(
        page,
        Math.round(box.x + box.width * 0.4),
        Math.round(box.y + 20),
      );
      const jump = card.getByRole("button", { name: "回到最新", exact: true });
      await expect.poll(gap).toBeGreaterThan(50);
      await expect(jump).toBeInViewport({ ratio: 1 });
      const editor = page.locator(
        ".session-native-composer [contenteditable=true]",
      );
      await editor.tap();
      if (layout === "多会话网格") {
        // A keyboard may shrink only the visual viewport.
        await page.evaluate(() => {
          const visual = window.visualViewport!;
          Object.defineProperty(visual, "height", {
            configurable: true,
            value: 360,
          });
          visual.dispatchEvent(new Event("resize"));
        });
      } else {
        await page.setViewportSize({ width: 390, height: 360 });
      }
      await expect
        .poll(() =>
          page.locator(".session-mode").evaluate(
            (el) => el.getBoundingClientRect().bottom,
          ),
        )
        .toBeCloseTo(360, 0);
      await expect.poll(gap).toBeGreaterThan(50);
      const measure = () =>
        jump.evaluate((button) => {
          const box = button.getBoundingClientRect();
          const x = box.left + box.width / 2;
          const y = box.top + box.height / 2;
          return {
            x,
            y,
            height: box.height,
            hit: button.contains(document.elementFromPoint(x, y)),
          };
        });
      await writeFile(
        info.outputPath("return-target.json"),
        JSON.stringify(await measure(), null, 2),
      );
      await page.screenshot({
        path: info.outputPath("return-in-short-viewport.png"),
        clip: { x: 0, y: 0, width: 390, height: 360 },
      });
      await expect.poll(measure).toMatchObject({ height: 44, hit: true });
      await expect(jump).toBeInViewport({ ratio: 1 });
      const target = await measure();
      await page.touchscreen.tap(target.x, target.y);
      await expect.poll(gap).toBeLessThanOrEqual(1);
      await expect(latest).toBeInViewport();
      await expect(jump).toHaveCount(0);
      await expect(editor).toHaveText("平滑滚动的会话草稿");
      expect(
        fixture.calls.filter(({ path }) =>
          /\/turn\/(start|steer|interrupt)$|\/thread\/resume$/.test(path),
        ),
      ).toEqual([]);
      expect(errors).toEqual([]);
    });
  }
});

const commandScrollTest = test.extend<{
  detailStream: Awaited<ReturnType<typeof liveStream>>;
}>({
  detailStream: async ({ page, baseURL }, use) => {
    const stream = await liveStream(page, baseURL!);
    try {
      await use(stream);
    } finally {
      await stream.close();
    }
  },
});

for (const input of ["wheel", "keyboard", "touch"] as const) {
  commandScrollTest.describe(`scrolling command output with ${input}`, () => {
    commandScrollTest.use({
      hasTouch: input === "touch",
      isMobile: input === "touch",
    });
    commandScrollTest(
      "keeps the transcript following while the command output scrolls",
      async ({ page, detailStream }, info) => {
        test.setTimeout(60_000);
        const { fixture, errors, viewport } = await prepare(
          page,
          false,
          input === "touch" ? 390 : 1440,
        );
        await expect.poll(detailStream.connections).toBeGreaterThan(0);
        await page.route("**/api/**/thread/item-detail", async (route) => {
          const identity = route.request().postDataJSON();
          expect(identity).toEqual({
            threadId: "ux-0",
            turnId: "nested-scroll-turn",
            itemId: "nested-scroll-command",
            expectedType: "commandExecution",
          });
          await route.fulfill({
            json: {
              ...identity,
              item: {
                type: "commandExecution",
                id: identity.itemId,
                command: "printf 'fixture log'",
                cwd: "/fixture/项目/very-long-project-path-for-ui-regression",
                status: "completed",
                exitCode: 0,
                durationMs: 12,
                aggregatedOutput: Array.from(
                  { length: 80 },
                  (_, index) => `fixture log ${index + 1}`,
                ).join("\n"),
              },
            },
          });
        });
        await page.evaluate(() => {
          const { addEvent } = (window as any).__smoothStore.getState();
          addEvent("ux-0", {
            method: "turn/started",
            params: {
              threadId: "ux-0",
              turn: {
                id: "nested-scroll-turn",
                status: "inProgress",
                items: [],
                error: null,
              },
            },
          });
          addEvent("ux-0", {
            method: "item/completed",
            params: {
              threadId: "ux-0",
              turnId: "nested-scroll-turn",
              item: {
                type: "commandExecution",
                id: "nested-scroll-command",
                command: "printf 'fixture log'",
                commandActions: [],
                cwd: "/fixture/项目/very-long-project-path-for-ui-regression",
                status: "completed",
                aggregatedOutput: null,
                transcriptMetadataOnly: true,
              },
            },
          });
          addEvent("ux-0", {
            method: "item/completed",
            params: {
              threadId: "ux-0",
              turnId: "nested-scroll-turn",
              item: {
                type: "agentMessage",
                id: "nested-scroll-comment",
                phase: "commentary",
                text: "命令执行完成，继续检查。",
              },
            },
          });
        });
        const row = page.locator('[data-command-id="nested-scroll-command"]');
        await expect(row).toHaveCount(1);
        await row.locator(".codex-command-summary").click();
        const output = row.locator(".codex-command-output");
        await expect(output).toContainText("fixture log 80");
        const jump = page.getByRole("button", {
          name: /回到最新/,
        });
        const bottomDistance = () =>
          viewport.evaluate(
            (el) => el.scrollHeight - el.scrollTop - el.clientHeight,
          );
        await expect.poll(bottomDistance).toBeLessThanOrEqual(1);
        await expect(jump).toHaveCount(0);
        expect(await output.evaluate((el) => el.scrollTop)).toBe(0);
        const box = (await output.boundingBox())!;
        const x = Math.round(box.x + box.width / 2);
        const y = Math.round(box.y + box.height / 4);
        const geometry = await output.evaluate(
          (el, { x, y }) => {
            const style = getComputedStyle(el);
            return {
              hit: el.contains(document.elementFromPoint(x, y)),
              room: el.scrollHeight - el.clientHeight,
              flexDirection: style.flexDirection,
              overflowY: style.overflowY,
            };
          },
          { x, y },
        );
        expect(geometry).toMatchObject({
          hit: true,
          flexDirection: "column-reverse",
          overflowY: "auto",
        });
        expect(geometry.room).toBeGreaterThan(300);
        if (input === "touch") {
          const cdp = await page.context().newCDPSession(page);
          try {
            await cdp.send("Input.dispatchTouchEvent", {
              type: "touchStart",
              touchPoints: [{ x, y }],
            });
            for (const offset of [12, 24, 36, 48, 60]) {
              await cdp.send("Input.dispatchTouchEvent", {
                type: "touchMove",
                touchPoints: [{ x, y: y + offset }],
              });
            }
            await cdp.send("Input.dispatchTouchEvent", {
              type: "touchEnd",
              touchPoints: [],
            });
          } finally {
            await cdp.detach();
          }
        } else if (input === "keyboard") {
          await output.focus();
          await output.press("PageUp");
        } else {
          await page.mouse.move(x, y);
          await page.mouse.wheel(0, -56);
        }
        await expect(jump).toHaveCount(0);
        await expect
          .poll(() => output.evaluate((el) => el.scrollTop))
          .toBeLessThan(-20);
        expect(await bottomDistance()).toBeLessThanOrEqual(1);
        await page.evaluate(() =>
          (window as any).__smoothDelta({
            method: "item/agentMessage/delta",
            params: {
              threadId: "ux-0",
              turnId: "nested-scroll-turn",
              itemId: "nested-scroll-live",
              delta: "\n\n查看命令输出时继续跟随回复。".repeat(5),
            },
          }),
        );
        await expect(page.locator("[data-codex-streaming-text]")).toContainText(
          "查看命令输出时继续跟随回复。",
        );
        await expect.poll(bottomDistance).toBeLessThanOrEqual(1);
        await expect(jump).toHaveCount(0);
        await expect(
          page
            .locator(".session-codex-composer [contenteditable=true]")
            .first(),
        ).toHaveText("平滑滚动的会话草稿");
        expect(
          fixture.calls.filter(({ path }) =>
            /\/turn\/(start|steer|interrupt)$|\/thread\/resume$/.test(path),
          ),
        ).toEqual([]);
        expect(errors).toEqual([]);
        expect(
          await page.evaluate(
            () => (window as any).__resizeObserverReceipts.errors,
          ),
        ).toEqual([]);
        await saveResizeDiagnostics(page, info);
      },
    );
  });
}

async function waitForStoredReadingAnchor(
  viewport: import("@playwright/test").Locator,
) {
  await expect
    .poll(() =>
      viewport.evaluate(async (element) => {
        // A quiet timer can be restarted by late native scroll delivery. Confirm
        // the saved native row and real geometry, rather than waiting a fixed time.
        for (let frame = 0; frame < 4; frame++) {
          await new Promise<void>((resolve) =>
            requestAnimationFrame(() => resolve()),
          );
          const position = JSON.parse(
            localStorage.getItem("kanban.session.read-position.codex:ux-0") ??
              "null",
          );
          if (
            !position ||
            position.atBottom !== false ||
            position.format !== "row"
          )
            return false;
          const row = [
            ...element.querySelectorAll<HTMLElement>("[data-codex-row]"),
          ].find((row) => row.dataset.codexRow === position.anchor);
          if (
            !row ||
            Math.abs(element.scrollTop - position.scrollTop) > 1 ||
            Math.abs(
              row.getBoundingClientRect().top -
                element.getBoundingClientRect().top +
                position.offset,
            ) > 1
          )
            return false;
        }
        return true;
      }),
    )
    .toBe(true);
}

for (const width of [1440, 390]) {
  test(`latest-following keeps only its visible tail and restores a reading buffer at ${width}px`, async ({
    page,
  }, info) => {
    const { fixture, errors, viewport } = await prepare(page);
    await page.setViewportSize({ width, height: 1000 });
    await expect(page.getByText("阅读消息 399", { exact: true })).toBeVisible();
    const sample = () =>
      viewport.evaluate(async (element) => {
        await new Promise((resolve) =>
          requestAnimationFrame(() => requestAnimationFrame(resolve)),
        );
        const area = element.getBoundingClientRect();
        const rows = [
          ...element.querySelectorAll<HTMLElement>("[data-codex-row]"),
        ].map((row) => {
          const rect = row.getBoundingClientRect();
          return {
            index: Number(row.dataset.index),
            top: rect.top,
            bottom: rect.bottom,
          };
        });
        return {
          above: rows.filter((row) => row.bottom <= area.top).length,
          visible: rows.filter(
            (row) => row.top < area.bottom && row.bottom > area.top,
          ).length,
          scrollTop: element.scrollTop,
          distance:
            element.scrollHeight - element.scrollTop - element.clientHeight,
          rows,
        };
      });
    await expect.poll(async () => (await sample()).above).toBe(0);
    // Layout can move a following viewport without any user input. It must
    // regain latest while keeping the reader buffer closed.
    await viewport.evaluate((element) => {
      element.scrollTop -= 40;
    });
    await expect
      .poll(async () => (await sample()).distance)
      .toBeLessThanOrEqual(1);
    await expect.poll(async () => (await sample()).above).toBe(0);
    await expect(
      page.getByRole("button", { name: /回到最新/ }),
    ).toHaveCount(0);
    const latest = await sample();
    expect(latest.visible).toBeGreaterThan(0);
    const area = (await viewport.boundingBox())!;
    await page.mouse.move(area.x + area.width / 2, area.y + area.height / 2);
    await page.mouse.wheel(0, -2);
    await expect(
      page.getByRole("button", { name: /回到最新/ }),
    ).toContainText("回到最新");
    await expect.poll(async () => (await sample()).above).toBeGreaterThan(0);
    const reading = await sample();
    expect(reading.scrollTop).toBeLessThan(latest.scrollTop);
    await page
      .getByRole("button", { name: /回到最新/ })
      .click();
    await expect.poll(async () => (await sample()).above).toBe(0);
    await expect(page.getByText("阅读消息 399", { exact: true })).toBeVisible();
    await expect(
      page.locator(".session-codex-composer [contenteditable=true]").first(),
    ).toHaveText("平滑滚动的会话草稿");
    expect(
      fixture.calls.filter((call) =>
        /\/turn\/(start|interrupt)$|\/thread\/resume$/.test(call.path),
      ),
    ).toEqual([]);
    expect(errors).toEqual([]);
    expect(
      await page.evaluate(
        () => (window as any).__resizeObserverReceipts.errors,
      ),
    ).toEqual([]);
    await writeFile(
      info.outputPath("latest-window.json"),
      JSON.stringify({ latest, reading }, null, 2),
    );
    await saveResizeDiagnostics(page, info);
  });
}

test("a direct upward history jump is not overwritten by newly measured reader rows", async ({
  page,
}, info) => {
  const { fixture, errors, viewport } = await prepare(page);
  await viewport.evaluate((element) => {
    element.dispatchEvent(new WheelEvent("wheel", { deltaY: -1000 }));
    element.scrollTop = 0;
  });
  await expect(page.getByText("阅读消息 0", { exact: true })).toBeVisible();
  await expect(
    page.getByRole("button", { name: /回到最新/ }),
  ).toContainText("回到最新");
  expect(
    await viewport.evaluate((element) => element.scrollTop),
  ).toBeLessThanOrEqual(1);
  await expect(
    page.locator(".session-codex-composer [contenteditable=true]").first(),
  ).toHaveText("平滑滚动的会话草稿");
  expect(
    fixture.calls.filter((call) =>
      /\/turn\/(start|interrupt)$|\/thread\/resume$/.test(call.path),
    ),
  ).toEqual([]);
  expect(errors).toEqual([]);
  expect(
    await page.evaluate(() => (window as any).__resizeObserverReceipts.errors),
  ).toEqual([]);
  await saveResizeDiagnostics(page, info);
});

test("a preceding history region does not leave a gap in the latest visible rows", async ({
  page,
}, info) => {
  const { fixture, errors, viewport } = await prepare(page);
  await page.addStyleTag({
    content: ".session-earlier-history { min-height: 320px; }",
  });
  await page.evaluate(async () => {
    const path = "/src/session-mode/stores/useSessionSyncStore.ts";
    const { useSessionSyncStore } = await import(
      performance
        .getEntriesByType("resource")
        .findLast((entry) => new URL(entry.name).pathname === path)?.name ??
        path
    );
    useSessionSyncStore.setState({
      cursors: { "ux-0": "fixture-earlier-cursor" },
    });
  });
  await expect(
    page.getByRole("button", { name: "加载更早消息", exact: true }),
  ).toBeAttached();
  const sample = () =>
    viewport.evaluate(async (element) => {
      await new Promise<void>((resolve) =>
        requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
      );
      const area = element.getBoundingClientRect();
      const rows = [
        ...element.querySelectorAll<HTMLElement>("[data-codex-row]"),
      ].map((row) => {
        const rect = row.getBoundingClientRect();
        return {
          index: Number(row.dataset.index),
          top: rect.top,
          bottom: rect.bottom,
        };
      });
      return {
        topGap: Math.max(0, rows[0].top - area.top),
        bottomDistance:
          element.scrollHeight - element.scrollTop - element.clientHeight,
        rows,
      };
    });
  await expect
    .poll(async () => (await sample()).bottomDistance)
    .toBeLessThanOrEqual(1);
  const initial = await sample();
  await writeFile(
    info.outputPath("preceding-history-initial.json"),
    JSON.stringify(initial, null, 2),
  );
  expect(initial.topGap).toBeLessThanOrEqual(1);
  await page.addStyleTag({
    content: ".session-earlier-history { min-height: 640px; }",
  });
  await expect.poll(async () => (await sample()).topGap).toBeLessThanOrEqual(1);
  await expect(page.getByText("阅读消息 399", { exact: true })).toBeVisible();
  expect(
    fixture.calls.filter((call) =>
      /\/turn\/(start|interrupt)$|\/thread\/resume$/.test(call.path),
    ),
  ).toEqual([]);
  expect(errors).toEqual([]);
  expect(
    await page.evaluate(() => (window as any).__resizeObserverReceipts.errors),
  ).toEqual([]);
  await saveResizeDiagnostics(page, info);
});

test("a preceding history region can grow and shrink without moving a detached reading anchor", async ({
  page,
}, info) => {
  const { fixture, errors, viewport } = await prepare(page);
  await page.addStyleTag({
    content: ".session-earlier-history { min-height: 320px; }",
  });
  await page.evaluate(async () => {
    const path = "/src/session-mode/stores/useSessionSyncStore.ts";
    const { useSessionSyncStore } = await import(
      performance
        .getEntriesByType("resource")
        .findLast((entry) => new URL(entry.name).pathname === path)?.name ??
        path
    );
    useSessionSyncStore.setState({
      cursors: { "ux-0": "fixture-earlier-cursor" },
    });
  });
  await expect(
    page.getByRole("button", { name: "加载更早消息", exact: true }),
  ).toBeAttached();
  await viewport.evaluate((element) => {
    element.dispatchEvent(new WheelEvent("wheel", { deltaY: -1000 }));
    element.scrollTop = 8000;
    element.dispatchEvent(new Event("scroll"));
  });
  await expect(
    page.getByRole("button", { name: /回到最新/ }),
  ).toBeVisible();
  await waitForStoredReadingAnchor(viewport);
  const anchor = await viewport.evaluate((element) => {
    const top = element.getBoundingClientRect().top;
    const row = [
      ...element.querySelectorAll<HTMLElement>("[data-codex-row]"),
    ].find((row) => row.getBoundingClientRect().bottom > top)!;
    return {
      key: row.dataset.codexRow!,
      offset: row.getBoundingClientRect().top - top,
    };
  });
  const drift = () =>
    viewport.evaluate((element, anchor) => {
      const row = element.querySelector(`[data-codex-row="${anchor.key}"]`);
      if (!row) return Number.MAX_SAFE_INTEGER;
      return Math.abs(
        row.getBoundingClientRect().top -
          element.getBoundingClientRect().top -
          anchor.offset,
      );
    }, anchor);
  for (const height of [640, 80]) {
    await page.addStyleTag({
      content: `.session-earlier-history { min-height: ${height}px; }`,
    });
    await expect.poll(drift).toBeLessThanOrEqual(2);
  }
  await expect(
    page.locator(".session-codex-composer [contenteditable=true]").first(),
  ).toHaveText("平滑滚动的会话草稿");
  expect(
    fixture.calls.filter((call) =>
      /\/turn\/(start|interrupt)$|\/thread\/resume$/.test(call.path),
    ),
  ).toEqual([]);
  expect(errors).toEqual([]);
  expect(
    await page.evaluate(() => (window as any).__resizeObserverReceipts.errors),
  ).toEqual([]);
  await saveResizeDiagnostics(page, info);
});

test("padding-only transcript origin changes preserve a detached reader through growth and shrink", async ({
  page,
}, info) => {
  const { fixture, errors, viewport } = await prepare(page);
  await viewport.evaluate((element) => {
    element.dispatchEvent(new WheelEvent("wheel", { deltaY: -1000 }));
    element.scrollTop = 8000;
    element.dispatchEvent(new Event("scroll"));
  });
  await expect(
    page.getByRole("button", { name: /回到最新/ }),
  ).toBeVisible();
  await waitForStoredReadingAnchor(viewport);
  const anchor = await viewport.evaluate((element) => {
    const top = element.getBoundingClientRect().top;
    const row = [
      ...element.querySelectorAll<HTMLElement>("[data-codex-row]"),
    ].find((row) => row.getBoundingClientRect().bottom > top)!;
    return {
      key: row.dataset.codexRow!,
      offset: row.getBoundingClientRect().top - top,
    };
  });
  const observations: unknown[] = [];
  for (const padding of [96, 8]) {
    const input = await viewport.evaluate((element, padding) => {
      const surface = element.querySelector<HTMLElement>(".thread-surface")!;
      const contentHeight = () => {
        const style = getComputedStyle(surface);
        return (
          surface.getBoundingClientRect().height -
          parseFloat(style.paddingTop) -
          parseFloat(style.paddingBottom) -
          parseFloat(style.borderTopWidth) -
          parseFloat(style.borderBottomWidth)
        );
      };
      const before = contentHeight();
      surface.style.paddingTop = `${padding}px`;
      return {
        padding,
        beforeContentHeight: before,
        afterContentHeight: contentHeight(),
      };
    }, padding);
    observations.push(input);
    expect(
      Math.abs(input.afterContentHeight - input.beforeContentHeight),
      "input changes padding without changing the observed content box",
    ).toBeLessThanOrEqual(1);
    await expect
      .poll(() =>
        viewport.evaluate((element, anchor) => {
          const row = element.querySelector<HTMLElement>(
            `[data-codex-row="${anchor.key}"]`,
          );
          return row
            ? Math.abs(
                row.getBoundingClientRect().top -
                  element.getBoundingClientRect().top -
                  anchor.offset,
              )
            : Number.MAX_SAFE_INTEGER;
        }, anchor),
      )
      .toBeLessThanOrEqual(2);
  }
  await writeFile(
    info.outputPath("padding-origin-inputs.json"),
    JSON.stringify({ anchor, observations }, null, 2),
  );
  await expect(
    page.locator(".session-codex-composer [contenteditable=true]").first(),
  ).toHaveText("平滑滚动的会话草稿");
  expect(
    fixture.calls.filter((call) =>
      /\/turn\/(start|interrupt)$|\/thread\/resume$/.test(call.path),
    ),
  ).toEqual([]);
  expect(errors).toEqual([]);
  expect(
    await page.evaluate(() => (window as any).__resizeObserverReceipts.errors),
  ).toEqual([]);
  await saveResizeDiagnostics(page, info);
});

test("two earlier message resizes preserve a nonzero reading anchor and its draft", async ({
  page,
}, info) => {
  const { fixture, errors, viewport } = await prepare(page);
  await viewport.evaluate((element) => {
    element.dispatchEvent(new WheelEvent("wheel", { deltaY: -1000 }));
    element.scrollTop = 8000;
    element.dispatchEvent(new Event("scroll"));
  });
  await expect(
    page.getByRole("button", { name: /回到最新/ }),
  ).toBeVisible();
  await waitForStoredReadingAnchor(viewport);
  const anchor = await viewport.evaluate((element) => {
    const top = element.getBoundingClientRect().top;
    const rows = [...element.querySelectorAll<HTMLElement>("[data-codex-row]")];
    const visible = rows.find(
      (row) => row.getBoundingClientRect().bottom > top,
    )!;
    const earlier = rows
      .filter((row) => row.getBoundingClientRect().bottom <= top)
      .slice(-2)
      .map((row) => {
        const identity = /^event-smooth-turn-(\d+)-smooth-item-\1$/.exec(
          row.dataset.codexRow ?? "",
        );
        if (!identity)
          throw new Error("Expected an earlier native fixture message");
        return {
          key: row.dataset.codexRow!,
          index: Number(identity[1]),
          height: row.getBoundingClientRect().height,
        };
      });
    if (!visible || earlier.length !== 2)
      throw new Error("Need a visible anchor and two mounted earlier rows");
    return {
      key: visible.dataset.codexRow!,
      offset: visible.getBoundingClientRect().top - top,
      scrollTop: element.scrollTop,
      earlier,
    };
  });
  expect(anchor.scrollTop).toBeGreaterThan(0);
  const offset = () =>
    viewport.evaluate((element, anchor) => {
      const row = element.querySelector(`[data-codex-row="${anchor.key}"]`);
      if (!row) throw new Error("The reading anchor was removed");
      return (
        row.getBoundingClientRect().top - element.getBoundingClientRect().top
      );
    }, anchor);
  for (const grow of [true, false]) {
    await viewport.evaluate(
      (element, { earlier, grow }) => {
        const store = (window as any).__smoothStore;
        for (const { index } of earlier)
          store.getState().addEvent("ux-0", {
            method: "item/completed",
            params: {
              threadId: "ux-0",
              turnId: `smooth-turn-${index}`,
              item: {
                id: `smooth-item-${index}`,
                type: "agentMessage",
                phase: "final_answer",
                text: `阅读消息 ${index}\n\n正文内容各自保持。${grow ? "\n\n" + Array.from({ length: 8 }, (_, line) => `同批增高正文第 ${line} 段。`).join("\n\n") : ""}`,
              },
            },
          });
      },
      { earlier: anchor.earlier, grow },
    );
    for (const earlier of anchor.earlier) {
      const height = () =>
        viewport
          .locator(`[data-codex-row="${earlier.key}"]`)
          .evaluate((row) => row.getBoundingClientRect().height);
      if (grow) await expect.poll(height).toBeGreaterThan(earlier.height + 100);
      else await expect.poll(height).toBe(earlier.height);
    }
    await expect
      .poll(async () => Math.abs((await offset()) - anchor.offset))
      .toBeLessThanOrEqual(2);
  }
  await expect(
    page.getByRole("button", { name: /回到最新/ }),
  ).toBeVisible();
  await expect(
    page.locator(".session-codex-composer [contenteditable=true]").first(),
  ).toHaveText("平滑滚动的会话草稿");
  expect(
    fixture.calls.filter((call) =>
      /\/turn\/(start|interrupt)$|\/thread\/resume$/.test(call.path),
    ),
  ).toEqual([]);
  expect(errors).toEqual([]);
  expect(
    await page.evaluate(() => (window as any).__resizeObserverReceipts.errors),
  ).toEqual([]);
  await writeFile(
    info.outputPath("two-earlier-row-resizes.json"),
    JSON.stringify({ anchor, finalOffset: await offset() }, null, 2),
  );
  await saveResizeDiagnostics(page, info);
});

test("small upward trackpad increments keep the reader detached during live updates", async ({
  page,
}, info) => {
  const { fixture, errors, viewport } = await prepare(page);
  const box = (await viewport.boundingBox())!;
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  const samples: unknown[] = [];
  for (let step = 0; step < 24; step++) {
    await page.mouse.wheel(0, -2);
    samples.push(
      await viewport.evaluate(async (element, step) => {
        (window as any).__smoothDelta({
          method: "item/agentMessage/delta",
          params: {
            threadId: "ux-0",
            turnId: "live-smooth-turn",
            itemId: "live-smooth-item",
            delta: `实时文本 ${step}。`,
          },
        });
        await new Promise<void>((resolve) =>
          requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
        );
        return {
          step,
          top: element.scrollTop,
          bottomDistance:
            element.scrollHeight - element.clientHeight - element.scrollTop,
        };
      }, step),
    );
  }
  await writeFile(
    info.outputPath("trackpad-live-samples.json"),
    JSON.stringify(samples, null, 2),
  );
  await info.attach("trackpad-live-samples", {
    path: info.outputPath("trackpad-live-samples.json"),
    contentType: "application/json",
  });
  await page.screenshot({ path: info.outputPath("trackpad-live.png") });
  const distance = await viewport.evaluate(
    (el) => el.scrollHeight - el.clientHeight - el.scrollTop,
  );
  expect(distance).toBeGreaterThanOrEqual(40);
  await expect(
    page.getByRole("button", { name: /回到最新/ }),
  ).toHaveAccessibleName("有新消息，回到最新");
  await page.getByRole("button", { name: /回到最新/ }).click();
  await viewport.evaluate(async (el) => {
    (window as any).__smoothDelta({
      method: "item/agentMessage/delta",
      params: {
        threadId: "ux-0",
        turnId: "live-smooth-turn",
        itemId: "live-smooth-item",
        delta: "\n\n末尾主动继续跟随。",
      },
    });
    await new Promise<void>((resolve) =>
      requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
    );
  });
  await expect
    .poll(() =>
      viewport.evaluate(
        (el) => el.scrollHeight - el.clientHeight - el.scrollTop,
      ),
    )
    .toBeLessThanOrEqual(1);
  const liveText = page.locator(
    "[data-codex-live-message] [data-codex-streaming-text]",
  );
  await expect(liveText).toContainText("末尾主动继续跟随。");
  await expect(liveText).toBeVisible();
  expect(errors).toEqual([]);
  expect(
    await page.evaluate(() => (window as any).__resizeObserverReceipts.errors),
  ).toEqual([]);
  await expect(
    page.locator(".session-codex-composer [contenteditable=true]").first(),
  ).toHaveText("平滑滚动的会话草稿");
  expect(
    fixture.calls.filter((call) =>
      /\/turn\/(start|interrupt)$|\/thread\/resume$/.test(call.path),
    ),
  ).toEqual([]);
  await saveResizeDiagnostics(page, info);
});

for (const input of ["wheel", "End"] as const) {
  test(`a positive ${input} action returns a detached reader to latest and follows new text`, async ({
    page,
  }, info) => {
    const { fixture, errors, viewport } = await prepare(page);
    const box = (await viewport.boundingBox())!;
    await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
    await page.mouse.wheel(0, -240);
    await expect
      .poll(() =>
        viewport.evaluate(
          (el) => el.scrollHeight - el.clientHeight - el.scrollTop,
        ),
      )
      .toBeGreaterThan(20);
    await expect(
      page.getByRole("button", { name: /回到最新/ }),
    ).toBeVisible();
    if (input === "wheel") await page.mouse.wheel(0, 1200);
    else {
      await viewport.evaluate((el) => {
        (el as HTMLElement).tabIndex = 0;
      });
      await viewport.focus();
      await page.keyboard.press("End");
    }
    await expect
      .poll(() =>
        viewport.evaluate(
          (el) => el.scrollHeight - el.clientHeight - el.scrollTop,
        ),
      )
      .toBeLessThanOrEqual(1);
    await expect(
      page.getByRole("button", { name: /回到最新/ }),
    ).toHaveCount(0);
    await page.evaluate(
      (input) =>
        (window as any).__smoothDelta({
          method: "item/agentMessage/delta",
          params: {
            threadId: "ux-0",
            turnId: "return-follow-turn",
            itemId: "return-follow-item",
            delta: `${input} 返回后继续跟随。`,
          },
        }),
      input,
    );
    await expect(
      page.locator("[data-codex-live-message] [data-codex-streaming-text]"),
    ).toContainText(`${input} 返回后继续跟随。`);
    await expect(
      page.locator("[data-codex-live-message] [data-codex-streaming-text]"),
    ).toBeVisible();
    await expect
      .poll(() =>
        viewport.evaluate(
          (el) => el.scrollHeight - el.clientHeight - el.scrollTop,
        ),
      )
      .toBeLessThanOrEqual(1);
    await expect(
      page.locator(".session-codex-composer [contenteditable=true]").first(),
    ).toHaveText("平滑滚动的会话草稿");
    expect(
      fixture.calls.filter((call) =>
        /\/turn\/(start|interrupt)$|\/thread\/resume$/.test(call.path),
      ),
    ).toEqual([]);
    expect(errors).toEqual([]);
    expect(
      await page.evaluate(
        () => (window as any).__resizeObserverReceipts.errors,
      ),
    ).toEqual([]);
    await saveResizeDiagnostics(page, info);
  });
}

for (const input of ["wheel", "Shift+Space"] as const) {
  test(`a one-pixel first ${input} upward step stays detached while the wheel continues`, async ({
    page,
  }, info) => {
    const { fixture, errors, viewport } = await prepare(page);
    await viewport.evaluate(async (element, input) => {
      element.dispatchEvent(
        input === "wheel"
          ? new WheelEvent("wheel", { deltaY: -240 })
          : new KeyboardEvent("keydown", {
              key: " ",
              shiftKey: true,
              bubbles: true,
            }),
      );
      element.scrollTop = element.scrollHeight - element.clientHeight - 1;
      await new Promise<void>((resolve) =>
        requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
      );
    }, input);
    await expect(
      page.getByRole("button", { name: /回到最新/ }),
    ).toBeVisible();
    const box = (await viewport.boundingBox())!;
    await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
    await page.mouse.wheel(0, -240);
    await expect
      .poll(() =>
        viewport.evaluate(
          (el) => el.scrollHeight - el.clientHeight - el.scrollTop,
        ),
      )
      .toBeGreaterThan(20);
    await expect(
      page.getByRole("button", { name: /回到最新/ }),
    ).toBeVisible();
    await expect(
      page.locator(".session-codex-composer [contenteditable=true]").first(),
    ).toHaveText("平滑滚动的会话草稿");
    expect(
      fixture.calls.filter((call) =>
        /\/turn\/(start|interrupt)$|\/thread\/resume$/.test(call.path),
      ),
    ).toEqual([]);
    expect(errors).toEqual([]);
    expect(
      await page.evaluate(
        () => (window as any).__resizeObserverReceipts.errors,
      ),
    ).toEqual([]);
    await saveResizeDiagnostics(page, info);
  });
}
for (const input of ["wheel", "End", "touch reversal"] as const) {
  test(`a positive ${input} at the physical bottom restores following without another scroll event`, async ({
    page,
  }, info) => {
    const { fixture, errors, viewport } = await prepare(page);
    await viewport.evaluate((element) => {
      // A negative direction without a representable scrollTop displacement.
      element.dispatchEvent(
        new WheelEvent("wheel", { deltaY: -Number.EPSILON }),
      );
    });
    await expect(
      page.getByRole("button", { name: /回到最新/ }),
    ).toBeVisible();
    expect(
      await viewport.evaluate(
        (el) => el.scrollHeight - el.clientHeight - el.scrollTop,
      ),
    ).toBeLessThanOrEqual(1);
    const box = (await viewport.boundingBox())!;
    await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
    if (input === "wheel") await page.mouse.wheel(0, 120);
    else if (input === "End") {
      await viewport.evaluate((el) => {
        (el as HTMLElement).tabIndex = 0;
      });
      await viewport.focus();
      await page.keyboard.press("End");
    } else {
      await viewport.evaluate((element) => {
        const touch = (type: string, y: number) =>
          element.dispatchEvent(
            Object.assign(new Event(type), {
              touches: [{ clientX: 100, clientY: y }],
            }),
          );
        touch("touchstart", 100);
        touch("touchmove", 114);
        touch("touchmove", 110);
        element.dispatchEvent(
          Object.assign(new Event("touchend"), { touches: [] }),
        );
      });
    }
    await expect(
      page.getByRole("button", { name: /回到最新/ }),
    ).toHaveCount(0);
    await page.evaluate(() =>
      (window as any).__smoothDelta({
        method: "item/agentMessage/delta",
        params: {
          threadId: "ux-0",
          turnId: "physical-return-turn",
          itemId: "physical-return-item",
          delta: "物理底部恢复后的新增正文。",
        },
      }),
    );
    await expect(
      page.locator("[data-codex-live-message] [data-codex-streaming-text]"),
    ).toBeVisible();
    await expect
      .poll(() =>
        viewport.evaluate(
          (el) => el.scrollHeight - el.clientHeight - el.scrollTop,
        ),
      )
      .toBeLessThanOrEqual(1);
    await expect(
      page.locator(".session-codex-composer [contenteditable=true]").first(),
    ).toHaveText("平滑滚动的会话草稿");
    expect(
      fixture.calls.filter((call) =>
        /\/turn\/(start|interrupt)$|\/thread\/resume$/.test(call.path),
      ),
    ).toEqual([]);
    expect(errors).toEqual([]);
    expect(
      await page.evaluate(
        () => (window as any).__resizeObserverReceipts.errors,
      ),
    ).toEqual([]);
    await saveResizeDiagnostics(page, info);
  });
}

test("a positive wheel at latest keeps before-paint following when the reply grows", async ({
  page,
}, info) => {
  const { viewport, fixture, errors } = await prepare(page);
  const liveSelector = "[data-codex-live-message]";
  await page.evaluate(() =>
    (window as any).__smoothDelta({
      method: "item/agentMessage/delta",
      params: {
        threadId: "ux-0",
        turnId: "positive-smooth-turn",
        itemId: "positive-smooth-item",
        delta: "正向滚轮跟随短回复。",
      },
    }),
  );
  await expect(
    page.getByText("正向滚轮跟随短回复。", { exact: true }),
  ).toBeVisible();
  await expect
    .poll(() =>
      viewport.evaluate(
        (el) => el.scrollHeight - el.clientHeight - el.scrollTop,
      ),
    )
    .toBeLessThanOrEqual(1);
  const initial = await viewport.evaluate((el, liveSelector) => {
    (window as any).__positiveWheel = { wheels: [], scrolls: 0 };
    el.addEventListener(
      "wheel",
      (event) =>
        (window as any).__positiveWheel.wheels.push({
          deltaY: (event as WheelEvent).deltaY,
          trusted: event.isTrusted,
        }),
      { passive: true },
    );
    el.addEventListener(
      "scroll",
      () => (window as any).__positiveWheel.scrolls++,
    );
    return {
      scrollTop: el.scrollTop,
      height: el.querySelector(liveSelector)!.getBoundingClientRect().height,
    };
  }, liveSelector);
  const bounds = (await viewport.boundingBox())!;
  await page.mouse.move(
    bounds.x + bounds.width / 2,
    bounds.y + bounds.height / 2,
  );
  await page.mouse.wheel(0, 220);
  await viewport.evaluate(async () => {
    for (let frame = 0; frame < 4; frame++)
      await new Promise<void>((resolve) =>
        requestAnimationFrame(() => resolve()),
      );
  });
  const wheel = await viewport.evaluate((el) => ({
    ...(window as any).__positiveWheel,
    scrollTop: el.scrollTop,
  }));
  expect(
    wheel.wheels.some(
      (event: { deltaY: number; trusted: boolean }) =>
        event.deltaY > 0 && event.trusted,
    ),
  ).toBe(true);
  expect(wheel.scrolls).toBe(0);
  expect(wheel.scrollTop).toBe(initial.scrollTop);
  const samples = await viewport.evaluate(async (el, liveSelector) => {
    const snapshot = () => {
      const row = el.querySelector(liveSelector);
      if (!row)
        throw new Error("Latest reply disappeared during positive following");
      return {
        at: performance.now(),
        bottomDistance: el.scrollHeight - el.clientHeight - el.scrollTop,
        height: row.getBoundingClientRect().height,
      };
    };
    type Delivery = {
      deliveredAt: number;
      targets: Array<{ target: string; height: number }>;
      microtask: ReturnType<typeof snapshot>;
    };
    const initialDeliveries: Delivery[] = [];
    const growthDeliveries: Delivery[] = [];
    let growing = false;
    let resolveInitial!: () => void;
    const firstDelivery = new Promise<void>((resolve) => {
      resolveInitial = resolve;
    });
    const row = el.querySelector(liveSelector)!;
    const surface = el.querySelector(".thread-surface")!;
    // The production observers are already registered. Witness a real native
    // delivery and its microtask, separately from RAF/zero-task ordering.
    const observer = new ResizeObserver((entries) => {
      const deliveredAt = performance.now();
      const targets = entries.map((entry) => ({
        target: entry.target === row ? "latest-row" : "thread-surface",
        height: entry.contentRect.height,
      }));
      const destination = growing ? growthDeliveries : initialDeliveries;
      queueMicrotask(() => {
        destination.push({ deliveredAt, targets, microtask: snapshot() });
        if (destination === initialDeliveries) resolveInitial();
      });
    });
    observer.observe(row);
    observer.observe(surface);
    await firstDelivery;
    // Finish the initial observer delivery before injecting a new stream update.
    // Mutating the ancestor from that RO microtask manufactures a depth-order
    // loop even in plain DOM. This wait precedes growth; every growth-time
    // before-paint, native RO microtask and zero-error assertion stays intact.
    await new Promise<void>((resolve) =>
      requestAnimationFrame(() => resolve()),
    );
    growing = true;
    (window as any).__smoothDelta({
      method: "item/agentMessage/delta",
      params: {
        threadId: "ux-0",
        turnId: "positive-smooth-turn",
        itemId: "positive-smooth-item",
        delta:
          "\n\n" +
          Array.from(
            { length: 12 },
            (_, index) => `正向滑动之后第${index}段，回复增高仍保持底部。`,
          ).join("\n\n"),
      },
    });
    const frames: Array<{
      rawRAF: ReturnType<typeof snapshot>;
      afterRO: ReturnType<typeof snapshot>;
    }> = [];
    for (let frame = 0; frame < 12; frame++) {
      await new Promise<void>((resolve) =>
        requestAnimationFrame(() => resolve()),
      );
      const rawRAF = snapshot();
      // Retain the original zero-task samples too. React may commit between
      // RAF and this task, before the new height has actually been delivered.
      // Only the independent native RO microtask anchors delivery ordering.
      const afterRO = await new Promise<ReturnType<typeof snapshot>>(
        (resolve) => setTimeout(() => resolve(snapshot()), 0),
      );
      frames.push({ rawRAF, afterRO });
    }
    observer.disconnect();
    return { frames, initialDeliveries, growthDeliveries };
  }, liveSelector);
  await writeFile(
    info.outputPath("positive-wheel-before-paint.json"),
    JSON.stringify({ initial, wheel, samples }, null, 2),
  );
  expect(
    Math.max(
      ...samples.growthDeliveries.map((sample) => sample.microtask.height),
    ),
  ).toBeGreaterThan(initial.height + 200);
  expect(samples.initialDeliveries.length).toBeGreaterThan(0);
  expect(
    samples.growthDeliveries.some((delivery) =>
      delivery.targets.some(
        (target) =>
          target.target === "latest-row" &&
          target.height > initial.height + 200,
      ),
    ),
  ).toBe(true);
  expect(
    Math.max(
      ...samples.growthDeliveries.map(
        (sample) => sample.microtask.bottomDistance,
      ),
    ),
  ).toBeLessThanOrEqual(1);
  const liveText = page.locator(
    "[data-codex-live-message] [data-codex-streaming-text]",
  );
  await expect(liveText).toContainText(
    "正向滑动之后第11段，回复增高仍保持底部。",
  );
  await expect(liveText).toBeVisible();
  await expect(
    page.locator(".session-codex-composer [contenteditable=true]").first(),
  ).toHaveText("平滑滚动的会话草稿");
  expect(errors).toEqual([]);
  expect(
    await page.evaluate(() => (window as any).__resizeObserverReceipts.errors),
  ).toEqual([]);
  expect(
    fixture.calls.filter((call) =>
      /\/turn\/(start|interrupt)$|\/thread\/resume$/.test(call.path),
    ),
  ).toEqual([]);
  await page.screenshot({
    path: info.outputPath("positive-wheel-before-paint.png"),
  });
  await saveResizeDiagnostics(page, info);
});

test("new mixed-size rows settle without first-frame overlap or blank seams during native wheel scrolling", async ({
  page,
}, info) => {
  test.setTimeout(90000);
  const { fixture, errors, viewport } = await prepare(page, true);
  const box = (await viewport.boundingBox())!;
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  await viewport.evaluate((el) => {
    (window as any).__smoothFrames = [];
    let last = performance.now();
    const sample = (at: number) => {
      const frames = (window as any).__smoothFrames;
      const bounds = el.getBoundingClientRect();
      const rows = [...el.querySelectorAll<HTMLElement>("[data-codex-row]")]
        .map((row) => ({
          index: Number(row.dataset.index),
          key: row.dataset.codexRow,
          top: row.getBoundingClientRect().top,
          bottom: row.getBoundingClientRect().bottom,
          height: row.getBoundingClientRect().height,
        }))
        .sort((a, b) => a.index - b.index);
      const seams = rows
        .slice(1)
        .map((row, index) => ({
          index: row.index,
          delta: row.top - rows[index].bottom,
          visible: row.top > bounds.top && row.top < bounds.bottom,
        }))
        .filter((seam) => seam.visible && Math.abs(seam.delta) > 2);
      frames.push({
        at,
        elapsed: at - last,
        top: el.scrollTop,
        seams,
        mounted: rows.length,
      });
      last = at;
      if (frames.length < 1000)
        (window as any).__smoothFrame = requestAnimationFrame(sample);
    };
    (window as any).__smoothFrame = requestAnimationFrame(sample);
  });
  // Actual wheel defaults, including normal wheel and fast reversals; no scrollTop teleport.
  for (const delta of [
    -280, -280, -700, -1200, -1200, 1100, -900, 1300, -1200, 900,
  ]) {
    await page.mouse.wheel(0, delta);
    await page.waitForTimeout(55);
  }
  for (let step = 0; step < 20; step++) {
    await page.mouse.wheel(0, step < 10 ? -16 : 16);
    await page.waitForTimeout(18);
  }
  await page.waitForTimeout(200);
  const frames = await page.evaluate(() => {
    cancelAnimationFrame((window as any).__smoothFrame);
    return (window as any).__smoothFrames;
  });
  const metrics = {
    frames: frames.length,
    seamFrames: frames.filter((f: any) => f.seams.length),
    maxFrameMs: Math.max(...frames.map((f: any) => f.elapsed)),
    mountedMax: Math.max(...frames.map((f: any) => f.mounted)),
  };
  await writeFile(
    info.outputPath("native-wheel-frame-metrics.json"),
    JSON.stringify({ metrics, frames }, null, 2),
  );
  await info.attach("native-wheel-frame-metrics", {
    path: info.outputPath("native-wheel-frame-metrics.json"),
    contentType: "application/json",
  });
  await page.screenshot({ path: info.outputPath("mixed-native-wheel.png") });
  expect(metrics.seamFrames).toHaveLength(0);
  expect(metrics.mountedMax).toBeLessThan(40);
  expect(errors).toEqual([]);
  expect(
    await page.evaluate(() => (window as any).__resizeObserverReceipts.errors),
  ).toEqual([]);
  await expect(
    page.locator(".session-codex-composer [contenteditable=true]").first(),
  ).toHaveText("平滑滚动的会话草稿");
  expect(
    fixture.calls.filter((call) =>
      /\/turn\/(start|interrupt)$|\/thread\/resume$/.test(call.path),
    ),
  ).toEqual([]);
  await saveResizeDiagnostics(page, info);
});

test("an actual scrollbar thumb drag controls the reader instead of being pulled to latest", async ({
  page,
}, info) => {
  const { viewport, errors } = await prepare(page);
  const bounds = (await viewport.boundingBox())!;
  await page.mouse.move(
    bounds.x + bounds.width - 2,
    bounds.y + bounds.height / 2,
  );
  const thumb = page.locator('[data-slot="scroll-area-thumb"]').first();
  await expect(thumb).toBeVisible();
  const box = (await thumb.boundingBox())!;
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  await page.mouse.down();
  await page.mouse.move(box.x + box.width / 2, box.y - 140, { steps: 12 });
  await page.mouse.up();
  await page.waitForTimeout(200);
  const distance = await viewport.evaluate(
    (el) => el.scrollHeight - el.clientHeight - el.scrollTop,
  );
  await writeFile(
    info.outputPath("scrollbar-drag.json"),
    JSON.stringify({ distance, thumb: box }),
  );
  await page.screenshot({ path: info.outputPath("scrollbar-drag.png") });
  expect(distance).toBeGreaterThan(100);
  expect(errors).toEqual([]);
  expect(
    await page.evaluate(() => (window as any).__resizeObserverReceipts.errors),
  ).toEqual([]);
  await expect(
    page.locator(".session-codex-composer [contenteditable=true]").first(),
  ).toHaveText("平滑滚动的会话草稿");
});

test("a partially visible reading row grows below the reading point without a compensating jump", async ({
  page,
}, info) => {
  const { viewport, errors } = await prepare(page, true);
  const bounds = (await viewport.boundingBox())!;
  await page.mouse.move(
    bounds.x + bounds.width / 2,
    bounds.y + bounds.height / 2,
  );
  await page.mouse.wheel(0, -120);
  // WebKit may finish a native wheel on the next frame. Separate that input
  // movement from the subsequent size change; the anchor tolerance stays 2px.
  const wheelSettling = await viewport.evaluate(async (el) => {
    const samples: number[] = [];
    let stable = 0,
      previous = el.scrollTop;
    for (let frame = 0; frame < 60; frame++) {
      await new Promise<void>((resolve) =>
        requestAnimationFrame(() => resolve()),
      );
      const top = el.scrollTop;
      samples.push(top);
      stable = Math.abs(top - previous) < 0.1 ? stable + 1 : 0;
      previous = top;
      if (stable >= 4) return samples;
    }
    throw new Error(
      "Native wheel did not settle before the independent row update",
    );
  });
  await writeFile(
    info.outputPath("partial-row-wheel-settling.json"),
    JSON.stringify(wheelSettling),
  );
  const anchor = await viewport.evaluate((el) => {
    const top = el.getBoundingClientRect().top;
    const row = [...el.querySelectorAll<HTMLElement>("[data-codex-row]")].find(
      (row) => row.getBoundingClientRect().bottom > top,
    )!;
    return {
      key: row.dataset.codexRow!,
      index: Number(row.dataset.index),
      offset: row.getBoundingClientRect().top - top,
    };
  });
  expect(anchor.index % 4).toBe(0);
  expect(anchor.offset).toBeLessThan(-10);
  const samples = await viewport.evaluate(async (el, anchor) => {
    const offsets: { offset: number; top: number }[] = [];
    (window as any).__smoothStore.getState().addEvent("ux-0", {
      method: "item/completed",
      params: {
        threadId: "ux-0",
        turnId: `smooth-turn-${anchor.index}`,
        item: {
          id: `smooth-item-${anchor.index}`,
          type: "agentMessage",
          phase: "final_answer",
          text: `长代码消息 ${anchor.index}\n\n\x60\x60\x60typescript\n${Array.from({ length: 90 }, (_, line) => `const value${line} = ${anchor.index} + ${line};`).join("\n")}\n\x60\x60\x60\n\n代码之后继续阅读 ${anchor.index}`,
        },
      },
    });
    for (let frame = 0; frame < 12; frame++) {
      await new Promise<void>((resolve) =>
        requestAnimationFrame(() => resolve()),
      );
      const node = el.querySelector<HTMLElement>(
        `[data-codex-row="${anchor.key}"]`,
      )!;
      offsets.push({
        offset:
          node.getBoundingClientRect().top - el.getBoundingClientRect().top,
        top: el.scrollTop,
      });
    }
    return offsets;
  }, anchor);
  const metrics = {
    anchor,
    samples,
    maximumDrift: Math.max(
      ...samples.map((sample) => Math.abs(sample.offset - anchor.offset)),
    ),
  };
  await writeFile(
    info.outputPath("partial-reading-row.json"),
    JSON.stringify(metrics, null, 2),
  );
  await page.screenshot({ path: info.outputPath("partial-reading-row.png") });
  expect(metrics.maximumDrift).toBeLessThanOrEqual(2);
  expect(errors).toEqual([]);
  expect(
    await page.evaluate(() => (window as any).__resizeObserverReceipts.errors),
  ).toEqual([]);
  await expect(
    page.locator(".session-codex-composer [contenteditable=true]").first(),
  ).toHaveText("平滑滚动的会话草稿");
});

test("inline text editing navigation and consumed keys retain positive latest following", async ({
  page,
}, info) => {
  const { viewport, errors, fixture } = await prepare(page);
  await page.evaluate(() =>
    (window as any).__smoothStore.getState().addEvent("ux-0", {
      method: "item/completed",
      params: {
        threadId: "ux-0",
        turnId: "inline-smooth-turn",
        item: {
          id: "inline-smooth-user",
          type: "userMessage",
          content: [
            {
              type: "text",
              text: "原生内联编辑\n保留此处输入",
              text_elements: [],
            },
          ],
        },
      },
    }),
  );
  const user = page.locator(
    '.codex-native-user[data-owner-turn="inline-smooth-turn"]',
  );
  await user.hover();
  await user.getByRole("button", { name: "编辑消息", exact: true }).click();
  const inline = page.getByRole("textbox", {
    name: "编辑消息",
    exact: true,
  });
  await inline.fill("输入区方向键\nHome保留编辑草稿");
  const inlineBaseline = await inline.evaluate(async (el) => {
    const path = "/src/session-mode/features/thread-workflows/delivery.ts";
    const { useThreadWorkflowStore } = await import(
      performance
        .getEntriesByType("resource")
        .findLast((e) => new URL(e.name).pathname === path)?.name ?? path
    );
    return {
      dom: (el as HTMLElement).innerText,
      draft: JSON.stringify(useThreadWorkflowStore.getState().inlineEdits),
    };
  });
  await expect
    .poll(() =>
      viewport.evaluate(
        (el) => el.scrollHeight - el.clientHeight - el.scrollTop,
      ),
    )
    .toBeLessThanOrEqual(1);
  const samples: unknown[] = [];
  for (const key of ["ArrowUp", "Home"]) {
    await inline.press(key);
    await page.evaluate(
      (key) =>
        (window as any).__smoothDelta({
          method: "item/agentMessage/delta",
          params: {
            threadId: "ux-0",
            turnId: "inline-live-turn",
            itemId: "inline-live-item",
            delta: `\n\n${key} 导航期间的实时回复。`,
          },
        }),
      key,
    );
    const liveText = page.locator(
      "[data-codex-live-message] [data-codex-streaming-text]",
    );
    await expect(liveText).toContainText(`${key} 导航期间的实时回复。`);
    await expect(liveText).toBeVisible();
    await viewport.evaluate(
      () =>
        new Promise<void>((resolve) =>
          requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
        ),
    );
    await expect
      .poll(() =>
        viewport.evaluate(
          (el) => el.scrollHeight - el.clientHeight - el.scrollTop,
        ),
      )
      .toBeLessThanOrEqual(1);
    samples.push({
      key,
      bottomDistance: await viewport.evaluate(
        (el) => el.scrollHeight - el.clientHeight - el.scrollTop,
      ),
    });
  }
  await viewport.evaluate((el) => {
    (el as HTMLElement).tabIndex = 0;
    el.addEventListener("keydown", (event) => event.preventDefault(), {
      capture: true,
      once: true,
    });
  });
  await viewport.focus();
  await page.keyboard.press("Home");
  await page.evaluate(() =>
    (window as any).__smoothDelta({
      method: "item/agentMessage/delta",
      params: {
        threadId: "ux-0",
        turnId: "inline-live-turn",
        itemId: "inline-live-item",
        delta: "\n\n已处理的按键继续跟随新回复。",
      },
    }),
  );
  const liveText = page.locator(
    "[data-codex-live-message] [data-codex-streaming-text]",
  );
  await expect(liveText).toContainText("已处理的按键继续跟随新回复。");
  await expect(liveText).toBeVisible();
  await viewport.evaluate(
    () =>
      new Promise<void>((resolve) =>
        requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
      ),
  );
  await expect
    .poll(() =>
      viewport.evaluate(
        (el) => el.scrollHeight - el.clientHeight - el.scrollTop,
      ),
    )
    .toBeLessThanOrEqual(1);
  await expect
    .poll(() => inline.evaluate((el) => (el as HTMLElement).innerText))
    .toBe(inlineBaseline.dom);
  const savedEdit = await page.evaluate(async () => {
    const path = "/src/session-mode/features/thread-workflows/delivery.ts";
    const { useThreadWorkflowStore } = await import(
      performance
        .getEntriesByType("resource")
        .findLast((e) => new URL(e.name).pathname === path)?.name ?? path
    );
    return JSON.stringify(useThreadWorkflowStore.getState().inlineEdits);
  });
  expect(savedEdit).toBe(inlineBaseline.draft);
  expect(errors).toEqual([]);
  expect(
    await page.evaluate(() => (window as any).__resizeObserverReceipts.errors),
  ).toEqual([]);
  expect(
    fixture.calls.filter((call) =>
      /\/turn\/(start|interrupt)$|\/thread\/(resume|rollback)$/.test(call.path),
    ),
  ).toEqual([]);
  await writeFile(
    info.outputPath("inline-key-following.json"),
    JSON.stringify({ inlineBaseline, samples }),
  );
  await page.screenshot({ path: info.outputPath("inline-key-following.png") });
});

test("a real turn lifecycle preserves process reading and a restored expanded header collapses on its first click", async ({
  page,
}, info) => {
  test.setTimeout(90000);
  const { viewport, fixture, errors } = await prepare(page);
  const turnId = "lifecycle-smooth-turn";
  const processKey = `event-${turnId}-lifecycle-process`;
  const startedAt = Math.floor(Date.now() / 1_000) - 5;
  const process = {
    type: "agentMessage",
    id: "lifecycle-process",
    phase: "commentary",
    memoryCitation: null,
    text: `正在阅读本轮过程\n\n\x60\x60\x60typescript\n${Array.from({ length: 80 }, (_, line) => `const lifecycle${line} = ${line};`).join("\n")}\n\x60\x60\x60`,
  };
  const report = {
    type: "agentMessage",
    id: "lifecycle-report",
    phase: "final_answer",
    memoryCitation: null,
    text: `本轮最终报告\n\n\x60\x60\x60typescript\n${Array.from({ length: 60 }, (_, line) => `const report${line} = ${line};`).join("\n")}\n\x60\x60\x60`,
  };
  const turn = {
    id: turnId,
    status: "inProgress",
    items: [],
    itemsView: "full",
    error: null,
    startedAt,
    completedAt: null,
    durationMs: null,
  };
  await page.evaluate((turn) => {
    (window as any).__smoothStore.getState().addEvent("ux-0", {
      method: "turn/started",
      params: { threadId: "ux-0", turn },
    });
  }, turn);
  const header = page.locator(`[data-turn-work="${turnId}"]`);
  await expect(header).toHaveAttribute("data-running", "true");
  // The process can grow past the viewport and virtualize the heading away.
  // Confirm the start notification before injecting the long native update.
  await page.evaluate(
    ({ turnId, process }) => {
      (window as any).__smoothStore.getState().addEvent("ux-0", {
        method: "item/completed",
        params: {
          threadId: "ux-0",
          turnId,
          completedAtMs: Date.now(),
          item: process,
        },
      });
    },
    { turnId, process },
  );
  await expect(viewport.locator(`[data-codex-row="${processKey}"]`)).toBeAttached();
  await expect
    .poll(() =>
      viewport.evaluate(
        (el) => el.scrollHeight - el.clientHeight - el.scrollTop,
      ),
    )
    .toBeLessThanOrEqual(1);
  const bounds = (await viewport.boundingBox())!;
  await page.mouse.move(
    bounds.x + bounds.width / 2,
    bounds.y + bounds.height / 2,
  );
  await page.mouse.wheel(0, -260);
  // Persist actual native-wheel reading before completing the turn. Both
  // engines must settle before measuring the independent lifecycle update.
  const anchor = await viewport.evaluate(async (el, processKey) => {
    let previous = el.scrollTop,
      stable = 0;
    for (let frame = 0; frame < 60; frame++) {
      await new Promise<void>((resolve) =>
        requestAnimationFrame(() => resolve()),
      );
      const top = el.scrollTop;
      stable = Math.abs(top - previous) < 0.1 ? stable + 1 : 0;
      previous = top;
      if (stable >= 4) break;
      if (frame === 59) throw new Error("Lifecycle wheel did not settle");
    }
    const node = el.querySelector<HTMLElement>(
      `[data-codex-row="${processKey}"]`,
    );
    if (!node) throw new Error("Expected the running process to be mounted");
    return {
      key: processKey,
      offset: node.getBoundingClientRect().top - el.getBoundingClientRect().top,
      scrollTop: el.scrollTop,
    };
  }, processKey);
  expect(anchor.offset).toBeLessThan(0);
  await expect
    .poll(() =>
      page.evaluate(
        () =>
          JSON.parse(
            localStorage.getItem("kanban.session.read-position.codex:ux-0") ??
              "null",
          )?.anchor,
      ),
    )
    .toBe(processKey);
  const completed = {
    ...turn,
    status: "completed",
    completedAt: startedAt + 5,
    durationMs: 5_000,
    items: [process, report],
  };
  const samples = await viewport.evaluate(
    async (el, { completed, report, anchor }) => {
      const store = (window as any).__smoothStore;
      store.getState().addEvent("ux-0", {
        method: "item/completed",
        params: {
          threadId: "ux-0",
          turnId: completed.id,
          item: report,
          completedAtMs: Date.now(),
        },
      });
      store.getState().addEvent("ux-0", {
        method: "turn/completed",
        params: { threadId: "ux-0", turn: completed },
      });
      const offsets: Array<{ offset: number; scrollTop: number }> = [];
      for (let frame = 0; frame < 12; frame++) {
        await new Promise<void>((resolve) =>
          requestAnimationFrame(() => resolve()),
        );
        const node = el.querySelector<HTMLElement>(
          `[data-codex-row="${anchor.key}"]`,
        );
        if (!node)
          throw new Error("Turn completion removed the process reading anchor");
        offsets.push({
          offset:
            node.getBoundingClientRect().top - el.getBoundingClientRect().top,
          scrollTop: el.scrollTop,
        });
      }
      return offsets;
    },
    { completed, report, anchor },
  );
  const maximumDrift = Math.max(
    ...samples.map((sample) => Math.abs(sample.offset - anchor.offset)),
  );
  expect(maximumDrift).toBeLessThanOrEqual(2);
  await expect(header).toHaveAttribute("aria-expanded", "true");
  const beforeReloadResizeErrors = await page.evaluate(
    () => (window as any).__resizeObserverReceipts.errors,
  );
  expect(beforeReloadResizeErrors).toEqual([]);

  // Cold restore has no in-memory openedWork set. A valid process anchor can
  // request its row below the viewport edge; leave the header visible so the
  // first real pointer click tests the restored disclosure without scrolling.
  // Native reload must carry its own preceding history. In a genuinely cold
  // cache the process cannot restore 120px below the viewport if its turn is
  // the first content: scrollTop would need to be negative.
  const priorCompleted = {
    ...completed,
    id: "lifecycle-prior-turn",
    startedAt: startedAt - 10,
    completedAt: startedAt - 9,
    durationMs: 1_000,
    items: [
      {
        ...report,
        id: "lifecycle-prior-report",
        text: `前一轮真实报告\n\n\x60\x60\x60typescript\n${Array.from({ length: 40 }, (_, line) => `const prior${line} = ${line};`).join("\n")}\n\x60\x60\x60`,
      },
    ],
  };
  Object.assign(fixture.threads[0], { turns: [priorCompleted, completed] });
  await page.evaluate(
    async ({ anchor }) => {
      const path = "/src/session-mode/services/sessionTranscriptCache.ts";
      const { saveReadingPosition } = await import(
        performance
          .getEntriesByType("resource")
          .findLast((entry) => new URL(entry.name).pathname === path)?.name ??
          path
      );
      saveReadingPosition("codex:ux-0", {
        atBottom: false,
        anchor: anchor.key,
        offset: -120,
        scrollTop: anchor.scrollTop,
        format: "row",
      });
    },
    { anchor },
  );
  await page.reload({ waitUntil: "domcontentloaded" });
  await expect(header).toHaveAttribute("aria-expanded", "true");
  const restoredOffset = () =>
    viewport.evaluate((el, key) => {
      const node = el.querySelector(`[data-codex-row="${key}"]`);
      return node
        ? node.getBoundingClientRect().top - el.getBoundingClientRect().top
        : null;
    }, processKey);
  await expect
    .poll(async () => Math.abs(((await restoredOffset()) ?? Infinity) - 120))
    .toBeLessThanOrEqual(2);
  const headerOffset = () =>
    header.evaluate((el) => {
      const viewport = el.closest('[data-slot="scroll-area-viewport"]')!;
      return (
        el.getBoundingClientRect().top - viewport.getBoundingClientRect().top
      );
    });
  const headerBefore = await headerOffset();
  expect(headerBefore).toBeGreaterThan(0);
  expect(headerBefore).toBeLessThan(120);
  await header.click();
  await expect(header).toHaveAttribute("aria-expanded", "false");
  await expect(
    viewport.locator(`[data-codex-row="${processKey}"]`),
  ).toHaveCount(0);
  await expect
    .poll(async () => Math.abs((await headerOffset()) - headerBefore))
    .toBeLessThanOrEqual(2);
  await expect(page.getByText("本轮最终报告", { exact: true })).toBeVisible();
  await expect(
    page.locator(".session-codex-composer [contenteditable=true]").first(),
  ).toHaveText("平滑滚动的会话草稿");
  expect(errors).toEqual([]);
  expect(
    await page.evaluate(() => (window as any).__resizeObserverReceipts.errors),
  ).toEqual([]);
  expect(
    fixture.calls.filter((call) =>
      /\/turn\/(start|interrupt)$|\/thread\/(resume|rollback)$/.test(call.path),
    ),
  ).toEqual([]);
  await writeFile(
    info.outputPath("turn-lifecycle-reading.json"),
    JSON.stringify(
      {
        anchor,
        samples,
        maximumDrift,
        restoredProcessOffset: 120,
        headerBefore,
        headerAfter: await headerOffset(),
        beforeReloadResizeErrors,
      },
      null,
      2,
    ),
  );
  await page.screenshot({
    path: info.outputPath("turn-lifecycle-reading.png"),
  });
  await saveResizeDiagnostics(page, info);
});

test("scrolling up to the top pages in earlier history without a click", async ({
  page,
}, info) => {
  const { fixture, errors, viewport } = await prepare(page);
  // Only a server page cursor is available here, which is the ordinary case for
  // a thread whose older turns were never read.
  await page.evaluate(async () => {
    const path = "/src/session-mode/stores/useSessionSyncStore.ts";
    const { useSessionSyncStore } = await import(
      performance
        .getEntriesByType("resource")
        .findLast((entry) => new URL(entry.name).pathname === path)?.name ??
        path
    );
    useSessionSyncStore.setState({ cursors: { "ux-0": "0" } });
  });
  await expect(
    page.getByRole("button", { name: "加载更早消息", exact: true }),
  ).toBeAttached();

  const pagedReads = () =>
    fixture.calls.filter(
      (call) =>
        call.path.endsWith("/thread/turns/list") && call.body?.cursor === "0",
    );
  // Reading the newest rows must not page on its own.
  expect(pagedReads()).toEqual([]);

  await viewport.evaluate((element) => {
    element.dispatchEvent(new WheelEvent("wheel", { deltaY: -1000 }));
    element.scrollTop = 0;
    element.dispatchEvent(new Event("scroll"));
  });

  // The wheel alone reaches older turns: no press of the inline control.
  await expect.poll(() => pagedReads().length).toBeGreaterThanOrEqual(1);
  await expect(page.getByText("阅读消息 0", { exact: true })).toBeVisible();
  // Paging is not a turn action, and the composer draft survives it.
  expect(
    fixture.calls.filter((call) =>
      /\/turn\/(start|interrupt)$|\/thread\/(resume|rollback)$/.test(call.path),
    ),
  ).toEqual([]);
  await expect(
    page.locator(".session-codex-composer [contenteditable=true]").first(),
  ).toHaveText("平滑滚动的会话草稿");
  expect(errors).toEqual([]);
  await writeFile(
    info.outputPath("wheel-earlier-history.json"),
    JSON.stringify({ pagedReads: pagedReads().length }, null, 2),
  );
  await saveResizeDiagnostics(page, info);
});
