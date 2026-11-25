import {
  expect,
  test,
  type Locator,
  type Page,
  type Route,
} from "@playwright/test";
import { readFile, writeFile } from "node:fs/promises";
import { installSessionUxFixture, seedSessionUx } from "./session-ux-fixture";
const sourceId = "ux-0";
function history(count = 60) {
  return Array.from({ length: count }, (_, index) => ({
    id: `turn-${index}`,
    status: "completed",
    items: [
      {
        type: "userMessage",
        id: `user-${index}`,
        clientId: null,
        content: [
          {
            type: "text",
            text: `用户消息 ${index} ${index === 0 ? "stable target café 中文" : "native request"}`,
            text_elements: [],
          },
        ],
      },
      {
        type: "agentMessage",
        id: `assistant-${index}`,
        text: `完成回复 ${index}\n\nNative complete reply with \`index\`.`,
        phase: "final_answer",
        memoryCitation: null,
      },
    ],
    startedAt: 1,
    durationMs: 1000,
    error: null,
  }));
}
async function configure(page: Page, turns: any[], theme: string) {
  await page.route("**/api/codex/thread/search-occurrences", (route) =>
    route.fulfill({
      status: 501,
      json: { error: "Native thread/searchOccurrences is not supported yet" },
    }),
  );
  await page.evaluate(
    async ({ turns, theme }) => {
      const module = (path: string) =>
        import(
          performance
            .getEntriesByType("resource")
            .findLast((e) => new URL(e.name).pathname === path)?.name ?? path
        );
      const [
        { useCodexStore },
        { useAgentCenterStore },
        { useLayoutStore },
        { useThemeStore },
        { useSessionDraftStore, sessionDraftKey },
      ] = await Promise.all([
        module("/src/session-mode/components/codex/stores/useCodexStore.ts"),
        module("/src/session-mode/stores/useAgentCenterStore.ts"),
        module("/src/session-mode/stores/useLayoutStore.ts"),
        module("/src/session-mode/stores/settings/useThemeStore.ts"),
        module("/src/session-mode/stores/useSessionDraftStore.ts"),
      ]);
      const events = turns.flatMap((turn) => [
        ...turn.items.map((item: any) => ({
          method:
            item.type === "userMessage" ? "item/started" : "item/completed",
          params: { threadId: "ux-0", turnId: turn.id, item },
        })),
        { method: "turn/completed", params: { threadId: "ux-0", turn } },
      ]);
      useThemeStore.getState().setTheme(theme);
      useLayoutStore.setState({
        view: "agent",
        isSidebarOpen: false,
        isRightPanelOpen: false,
      });
      useCodexStore.setState({
        threads: [
          {
            ...(useCodexStore
              .getState()
              .threads.find((thread: any) => thread.id === "ux-0") ?? {}),
            id: "ux-0",
            cwd: "/fixture/项目/very-long-project-path-for-ui-regression",
            name: "Native workflow fixture",
            preview: "Native workflow fixture",
            modelProvider: "openai",
            createdAt: 1,
            updatedAt: 2,
            status: { type: "idle" },
            turns,
          },
          ...useCodexStore
            .getState()
            .threads.filter((thread: any) => thread.id !== "ux-0"),
        ],
        events: { "ux-0": events },
        historyLoadedMap: { "ux-0": true },
        historyLoadingMap: {},
        currentThreadId: "ux-0",
        currentTurnId: null,
        threadStatusMap: { "ux-0": { type: "idle" } },
        turnTimingMap: {},
      });
      useAgentCenterStore.getState().addAgentCard(
        {
          kind: "codex",
          id: "ux-0",
          cwd: "/fixture/项目/very-long-project-path-for-ui-regression",
          preview: "Native workflow fixture",
        },
        { activate: true },
      );
      useAgentCenterStore.setState({ cardsViewMode: "solo" });
      useSessionDraftStore
        .getState()
        .setText(
          sessionDraftKey("codex", "ux-0"),
          "Detached draft stays intact",
        );
    },
    { turns, theme },
  );
}
async function menu(page: Page, label: string) {
  const composer = page.locator(".session-codex-composer:visible");
  await expect(composer).toHaveAttribute(
    "data-draft-owner",
    JSON.stringify(["codex", "", "session", sourceId]),
  );
  // Conversation actions are an item inside the actual attachment/tool menu.
  // Reuse an already-open parent layer; clicking its trigger would close it.
  const conversation = page.getByRole("button", {
    name: "当前会话的更多操作",
    exact: true,
  });
  if (!(await conversation.isVisible())) {
    await composer.getByRole("button", { name: "附加文件", exact: true }).click();
  }
  await conversation.click();
  await page.getByRole("menuitem", { name: label, exact: true }).click();
}

for (const width of [390, 1280]) {
  test.describe(`search result accessibility at ${width}px`, () => {
    const touch = width === 390;
    test.use({
      viewport: { width, height: 840 },
      hasTouch: touch,
      isMobile: touch,
    });

    test("exposes each result as an actionable button and reports the current hit", async ({
      page,
      browserName,
    }, info) => {
      const fixture = await installSessionUxFixture(page, 2);
      const turns = history(4);
      fixture.threads[0].turns = turns;
      await page.goto("/?mode=session");
      const editor = page
        .locator(".session-codex-composer [contenteditable=true]")
        .first();
      await editor.waitFor();
      await seedSessionUx(page, 2);
      await configure(page, turns, "dark");
      await menu(page, "查找聊天");

      const panel = page.getByRole("region", { name: "会话内搜索" });
      const input = panel.getByRole("textbox", { name: "搜索会话正文" });
      const status = panel.getByRole("status");
      const results = panel.getByRole("list", { name: "匹配结果" });
      await input.fill("native request");
      await expect(results.getByRole("listitem")).toHaveCount(3);
      await writeFile(
        info.outputPath("results-aria.yaml"),
        await results.ariaSnapshot(),
      );
      await expect(results.getByRole("button")).toHaveCount(3);
      await expect(status).toHaveText("共 3 条匹配结果");

      const second = results
        .getByRole("listitem")
        .nth(1)
        .getByRole("button", { name: /用户消息 2 native request/ });
      if (touch) await second.tap();
      else {
        await expect(input).toBeFocused();
        for (let step = 0; step < 5; step++) await page.keyboard.press("Tab");
        await expect(second).toBeFocused();
        await page.keyboard.press("Space");
      }
      await expect(second).toHaveAttribute("aria-current", "true");
      await expect(results.locator('[aria-current="true"]')).toHaveCount(1);
      await expect(status).toHaveText("第 2 条匹配。共 3 条匹配结果");
      if (!touch) await expect(second).toBeFocused();
      await expect
        .poll(() =>
          page.evaluate(() => {
            const [range] = [
              ...(CSS.highlights.get("codex-thread-search-active") ?? []),
            ];
            return range instanceof Range
              ? range.startContainer.parentElement
                  ?.closest("[data-owner-turn]")
                  ?.getAttribute("data-owner-turn")
              : null;
          }),
        )
        .toBe("turn-2");
      await writeFile(
        info.outputPath("selected-result-aria.yaml"),
        await panel.ariaSnapshot(),
      );
      if (browserName === "chromium") {
        const accessibility = await page.context().newCDPSession(page);
        try {
          const { nodes } = await accessibility.send("Accessibility.getFullAXTree");
          const announcement = nodes.find(
            (node) => node.name?.value === "第 2 条匹配。共 3 条匹配结果",
          );
          const liveRegion = nodes.find(
            (node) =>
              node.role?.value === "status" &&
              node.childIds?.includes(announcement?.nodeId ?? ""),
          );
          expect(liveRegion?.properties).toContainEqual(
            expect.objectContaining({
              name: "live",
              value: expect.objectContaining({ value: "polite" }),
            }),
          );
        } finally {
          await accessibility.detach();
        }
      }

      await input.fill("no text matches this query");
      await expect(status).toHaveText("没有匹配结果");
      await expect(results).toHaveCount(0);
      await expect(
        panel.getByRole("button", { name: "下一个搜索结果" }),
      ).toBeDisabled();
      await input.fill("");
      await expect(status).toBeEmpty();
      await input.press("Escape");
      await expect(
        page.getByRole("region", { name: "对话", exact: true }),
      ).toBeFocused();
      await expect(editor).toHaveText("Detached draft stays intact");
      expect(
        fixture.calls.filter(({ path }) =>
          /\/turn\/(start|steer|interrupt)$|\/thread\/resume$/.test(path),
        ),
      ).toEqual([]);
    });
  });
}

for (const profile of [
  { width: 1280, changeFocus: false },
  { width: 390, changeFocus: true },
]) {
  test.describe(`keyboard paging search results at ${profile.width}px`, () => {
    const touch = profile.width === 390;
    test.use({
      viewport: { width: profile.width, height: 840 },
      hasTouch: touch,
      isMobile: touch,
    });

    test("retains focus during a final results page", async ({ page }) => {
      const fixture = await installSessionUxFixture(page, 2);
      const turns = history(4);
      fixture.threads[0].turns = turns;
      await page.goto("/?mode=session");
      const editor = page
        .locator(".session-codex-composer [contenteditable=true]")
        .first();
      await editor.waitFor();
      await seedSessionUx(page, 2);
      await configure(page, turns, "dark");

      let finishPage!: () => void;
      const pendingPage = new Promise<void>((resolve) => (finishPage = resolve));
      const cursors: Array<string | undefined> = [];
      await page.route(
        "**/api/codex/thread/search-occurrences",
        async (route) => {
          const { cursor } = route.request().postDataJSON();
          cursors.push(cursor);
          if (cursor) await pendingPage;
          const index = cursor ? 2 : 1;
          await route.fulfill({
            json: {
              data: [
                {
                  turnId: `turn-${index}`,
                  itemId: `user-${index}`,
                  snippet: `用户消息 ${index} native request`,
                  snippetMatchRange: { start: 7, end: 21 },
                  turnCursor: `turn-cursor-${index}`,
                },
              ],
              nextCursor: cursor ? null : "final-results-page",
            },
          });
        },
      );
      try {
        await menu(page, "查找聊天");
        const panel = page.getByRole("region", { name: "会话内搜索" });
        const input = panel.getByRole("textbox", { name: "搜索会话正文" });
        const first = panel.getByRole("button", {
          name: /用户消息 1 native request/,
        });
        const loadMore = panel.getByRole("button", { name: "载入更多搜索结果" });
        await input.fill("native request");
        await expect(loadMore).toBeEnabled();
        await first.focus();
        await page.keyboard.press("Tab");
        await expect(loadMore).toBeFocused();
        await page.keyboard.press("Space");
        await expect
          .poll(() => cursors)
          .toEqual([undefined, "final-results-page"]);
        await expect(loadMore).toBeFocused();
        await expect(loadMore).toBeDisabled();
        await page.keyboard.press("Enter");

        if (profile.changeFocus) {
          await page.keyboard.press("Shift+Tab");
          await expect(first).toBeFocused();
        }
        finishPage();
        await expect(panel.getByRole("status")).toHaveText("共 2 条匹配结果");
        await expect(loadMore).toHaveCount(0);
        await expect(
          profile.changeFocus
            ? first
            : panel.getByRole("button", { name: "下一个搜索结果" }),
        ).toBeFocused();
        expect(cursors).toEqual([undefined, "final-results-page"]);
        await expect(editor).toHaveText("Detached draft stays intact");
        expect(
          fixture.calls.filter(({ path }) =>
            /\/turn\/(start|steer|interrupt)$|\/thread\/resume$/.test(path),
          ),
        ).toEqual([]);
      } finally {
        finishPage();
      }
    });
  });
}

test("search keeps keyboard focus while loading fallback history", async ({
  page,
}) => {
  const fixture = await installSessionUxFixture(page, 2);
  const turns = history(5);
  fixture.threads[0].turns = turns.slice(-3);
  await page.goto("/?mode=session");
  const editor = page
    .locator(".session-codex-composer [contenteditable=true]")
    .first();
  await editor.waitFor();
  await seedSessionUx(page, 2);
  await configure(page, turns.slice(-3), "dark");
  await page.evaluate(async () => {
    const path = "/src/session-mode/stores/useSessionSyncStore.ts";
    const { useSessionSyncStore } = await import(
      performance.getEntriesByType("resource").findLast(
        (entry) => new URL(entry.name).pathname === path,
      )?.name ?? path
    );
    useSessionSyncStore.setState({ cursors: { "ux-0": "search-final-history" } });
  });

  let finishPage!: () => void;
  const pendingPage = new Promise<void>((resolve) => (finishPage = resolve));
  let reads = 0;
  await page.route("**/api/codex/thread/turns/list**", async (route) => {
    if (route.request().postDataJSON()?.cursor !== "search-final-history")
      return route.fallback();
    reads++;
    await pendingPage;
    await route.fulfill({ json: { data: turns.slice(0, 2), nextCursor: null } });
  });
  try {
    await menu(page, "查找聊天");
    const panel = page.getByRole("region", { name: "会话内搜索" });
    const input = panel.getByRole("textbox", { name: "搜索会话正文" });
    const earlier = panel.getByRole("button", { name: "载入更早历史" });
    await input.fill("native request");
    await expect(panel.getByRole("status")).toHaveText(
      "已载入的历史有 3 条匹配结果",
    );
    await panel.getByRole("button", { name: "关闭搜索" }).focus();
    await page.keyboard.press("Tab");
    await expect(earlier).toBeFocused();
    await page.keyboard.press("Enter");
    await expect.poll(() => reads).toBe(1);
    await expect(earlier).toBeFocused();
    await expect(earlier).toBeDisabled();
    await page.keyboard.press("Space");

    finishPage();
    await expect(panel.getByRole("status")).toHaveText("共 4 条匹配结果");
    await expect(earlier).toHaveCount(0);
    await expect(
      panel.getByRole("button", { name: "下一个搜索结果" }),
    ).toBeFocused();
    expect(reads).toBe(1);
    await expect(editor).toHaveText("Detached draft stays intact");
    expect(
      fixture.calls.filter(({ path }) =>
        /\/turn\/(start|steer|interrupt)$|\/thread\/resume$/.test(path),
      ),
    ).toEqual([]);
  } finally {
    finishPage();
  }
});

test.describe("find with the touch keyboard open", () => {
  test.use({ hasTouch: true, isMobile: true });

  for (const profile of [
    { width: 320, visualViewportOffset: 24 },
    { width: 390, visualViewportOffset: 0 },
    { width: 700, visualViewportOffset: null },
  ]) {
    test(`keeps navigation and the matched message in view at ${profile.width}px`, async ({
      page,
    }, info) => {
      const fixture = await installSessionUxFixture(page, 2);
      const turns = history();
      fixture.threads[0].turns = turns;
      await page.setViewportSize({ width: profile.width, height: 844 });
      await page.goto("/?mode=session");
      const editor = page
        .locator(".session-codex-composer [contenteditable=true]")
        .first();
      await editor.waitFor();
      await seedSessionUx(page, 2);
      await configure(page, turns, "dark");
      await menu(page, "查找聊天");

      const panel = page.getByRole("region", { name: "会话内搜索" });
      const input = panel.getByRole("textbox", { name: "搜索会话正文" });
      const close = panel.getByRole("button", { name: "关闭搜索", exact: true });
      const matches = panel.locator(".codex-thread-search-results button");
      const counter = panel.locator(".codex-thread-search-count");
      const transcript = page.getByRole("region", { name: "对话", exact: true });
      await input.tap();
      await input.fill("native request");
      await expect(matches).toHaveCount(59);
      if (profile.visualViewportOffset !== null) {
        await page.evaluate((offsetTop) => {
          const visual = window.visualViewport!;
          Object.defineProperties(visual, {
            height: { configurable: true, value: 360 - offsetTop },
            offsetTop: { configurable: true, value: offsetTop },
          });
          visual.dispatchEvent(new Event("resize"));
        }, profile.visualViewportOffset);
      } else {
        await page.setViewportSize({ width: profile.width, height: 360 });
      }
      const geometry = () =>
        transcript.evaluate((el) => {
          const pane = el.closest(".codex-presentation")!;
          const panel = pane.querySelector(".codex-thread-search")!;
          const input = panel.querySelector("input")!;
          const close = panel.querySelector('[aria-label="关闭搜索"]')!;
          const bounds = el.getBoundingClientRect();
          const rect = close.getBoundingClientRect();
          const hit = document.elementFromPoint(
            rect.left + rect.width / 2,
            rect.top + rect.height / 2,
          );
          const visibleBottom =
            window.visualViewport!.height + window.visualViewport!.offsetTop;
          return {
            paneHeight: pane.getBoundingClientRect().height,
            panelHeight: panel.getBoundingClientRect().height,
            inputBottom: input.getBoundingClientRect().bottom,
            closeTop: rect.top,
            transcriptHeight: Math.max(
              0,
              Math.min(bounds.bottom, visibleBottom) - bounds.top,
            ),
            closeIsTappable: close.contains(hit) && rect.bottom <= visibleBottom,
          };
        });

      await expect
        .poll(() =>
          page.locator(".session-mode").evaluate(
            (el) => el.getBoundingClientRect().bottom,
          ),
        )
        .toBeCloseTo(360, 0);
      await expect(editor).toBeHidden();
      const before = await geometry();
      await input.press("Shift+Enter");
      await expect(counter).toHaveText("59/59");
      const highlightedMatch = () =>
        transcript.evaluate((el) => {
          const range = [
            ...(CSS.highlights.get("codex-thread-search-active") ?? []),
          ][0];
          if (!(range instanceof Range)) return null;
          const match = range.getBoundingClientRect();
          const viewport = el.getBoundingClientRect();
          const visual = window.visualViewport!;
          return {
            text: range.toString(),
            turn: range.startContainer.parentElement
              ?.closest("[data-owner-turn]")
              ?.getAttribute("data-owner-turn"),
            visible:
              match.height > 0 &&
              match.top >= Math.max(viewport.top, visual.offsetTop) &&
              match.bottom <=
                Math.min(viewport.bottom, visual.offsetTop + visual.height),
          };
        });
      await expect
        .poll(highlightedMatch)
        .toEqual({ text: "native request", turn: "turn-59", visible: true });
      await expect(input).toBeFocused();
      await expect(matches.last()).toBeInViewport({ ratio: 1 });
      const after = await geometry();
      expect(after.closeIsTappable).toBe(true);
      expect(after.closeTop).toBeCloseTo(before.closeTop, 0);
      expect(after.transcriptHeight).toBeGreaterThanOrEqual(48);
      await writeFile(
        info.outputPath("keyboard-find-geometry.json"),
        JSON.stringify({ before, after }, null, 2),
      );
      await page.screenshot({
        path: info.outputPath("find-with-keyboard.png"),
        clip: { x: 0, y: 0, width: profile.width, height: 360 },
      });

      const previousResult = matches.nth(57);
      await previousResult.tap();
      await expect(counter).toHaveText("58/59");
      await expect
        .poll(highlightedMatch)
        .toEqual({ text: "native request", turn: "turn-58", visible: true });
      if (profile.visualViewportOffset !== null) await close.tap();
      else await previousResult.press("Escape");
      await expect(panel).toHaveCount(0);
      await expect(transcript).toBeFocused();
      await expect.poll(highlightedMatch).toBeNull();
      await expect(editor).toBeVisible();
      await expect(editor).toHaveText("Detached draft stays intact");
      expect(
        fixture.calls.filter(({ path }) =>
          /\/thread\/(?:start|resume)|\/turn\/(?:start|steer|interrupt)|\/followups\/submit/.test(path),
        ),
      ).toEqual([]);
    });
  }
});

for (const width of [390, 1440]) {
  test.describe(`long reply search at ${width}px`, () => {
    const touch = width === 390;
    test.use({
      viewport: { width, height: 844 },
      hasTouch: touch,
      isMobile: touch,
    });

    test("reveals the selected occurrence inside an unmounted Markdown reply", async ({
      page,
    }, info) => {
      const fixture = await installSessionUxFixture(page, 2);
      const turns = history();
      const filler = Array.from(
        { length: 70 },
        (_, index) => `Log entry ${index + 1}. The existing note remains available.`,
      );
      const headers = Array.from(
        { length: 29 },
        (_, index) => `Column ${index + 1}`,
      );
      const table = [
        headers,
        headers.map(() => "---"),
        headers.map((header, index) =>
          index === headers.length - 1 ? "receipt" : `Value for ${header}`,
        ),
      ]
        .map((row) => `| ${row.join(" | ")} |`)
        .join("\n");
      Object.assign(turns[8].items[1], {
        text: [
          "First **receipt** in the reply.",
          ...filler,
          "Final **receipt** in the reply.",
          ["```text", `${"column_".repeat(120)} receipt`, "```"].join("\n"),
          table,
        ].join("\n\n"),
      });
      fixture.threads[0].turns = turns;
      await page.goto("/?mode=session");
      const editor = page
        .locator(".session-codex-composer [contenteditable=true]")
        .first();
      await editor.waitFor();
      await seedSessionUx(page, 2);
      await configure(page, turns, "dark");
      await expect(
        page.locator('.codex-native-assistant[data-owner-turn="turn-8"]'),
      ).toHaveCount(0);

      await menu(page, "查找聊天");
      const panel = page.getByRole("region", { name: "会话内搜索" });
      const counter = panel.locator(".codex-thread-search-count");
      const input = panel.getByRole("textbox", { name: "搜索会话正文" });
      const transcript = page.getByRole("region", { name: "对话", exact: true });
      await input.fill("receipt");
      await expect(
        panel.locator(".codex-thread-search-results button"),
      ).toHaveCount(4);
      if (touch) {
        await page.evaluate(() => {
          const visual = window.visualViewport!;
          Object.defineProperty(visual, "height", {
            configurable: true,
            value: 360,
          });
          visual.dispatchEvent(new Event("resize"));
        });
        await expect(editor).toBeHidden();
      }

      const measure = () =>
        transcript.evaluate((element) => {
          const [range] = [
            ...(CSS.highlights.get("codex-thread-search-active") ?? []),
          ];
          if (!(range instanceof Range)) return null;
          const match = range.getBoundingClientRect();
          const view = element.getBoundingClientRect();
          const node = range.startContainer.parentElement;
          const code = node?.closest("pre");
          const table = node?.closest(".codex-native-table-scroller");
          const scroller = code ?? table;
          const clip = scroller?.getBoundingClientRect() ?? view;
          return {
            text: range.toString(),
            context: node?.closest("p")?.textContent?.trim(),
            block: code ? "code" : table ? "table" : "paragraph",
            scrollLeft: scroller?.scrollLeft,
            matchTop: match.top,
            matchBottom: match.bottom,
            matchLeft: match.left,
            matchRight: match.right,
            clipLeft: clip.left,
            clipRight: clip.right,
            viewTop: view.top,
            viewBottom: view.bottom,
            scrollTop: element.scrollTop,
            visible:
              match.height > 0 &&
              // Browser scroll offsets and glyph rectangles round differently.
              match.top >= view.top - 1 &&
              match.bottom <= view.bottom + 1 &&
              match.left >= Math.max(view.left, clip.left) - 1 &&
              match.right <= Math.min(view.right, clip.right) + 1,
          };
        });

      await input.press("Enter");
      await expect.poll(measure).toMatchObject({
        text: "receipt",
        context: "First receipt in the reply.",
        visible: true,
      });
      const next = panel.getByRole("button", { name: "下一个搜索结果" });
      const activate = (control: Locator) =>
        touch ? control.tap() : control.click();
      await activate(next);
      await expect(counter).toHaveText("2/4");
      await expect.poll(measure).toMatchObject({
        text: "receipt",
        context: "Final receipt in the reply.",
        visible: true,
      });
      const paragraphPosition = await measure();
      if (!touch) {
        const box = (await transcript.boundingBox())!;
        await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
        await page.mouse.wheel(0, -480);
        await expect.poll(measure).toMatchObject({ visible: false });
        // Reconcile the active highlight after a DOM change with the reader
        // still scrolled away from it.
        await transcript.evaluate(async () => {
          const [range] = [
            ...(CSS.highlights.get("codex-thread-search-active") ?? []),
          ];
          if (range instanceof Range)
            range.startContainer.parentElement?.closest("p")?.append(" ");
          await new Promise<void>((resolve) =>
            requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
          );
        });
        expect(await measure()).toMatchObject({
          context: "Final receipt in the reply.",
          visible: false,
        });
      }

      await activate(next);
      await expect(counter).toHaveText("3/4");
      await expect
        .poll(measure)
        .toMatchObject({ text: "receipt", block: "code", visible: true });
      const codePosition = await measure();
      expect(codePosition?.scrollLeft).toBeGreaterThan(0);
      await page.screenshot({
        path: info.outputPath("code-occurrence.png"),
        ...(touch && { clip: { x: 0, y: 0, width, height: 360 } }),
      });

      await activate(next);
      await expect(counter).toHaveText("4/4");
      await expect
        .poll(measure)
        .toMatchObject({ text: "receipt", block: "table", visible: true });
      const tablePosition = await measure();
      expect(tablePosition?.scrollLeft).toBeGreaterThan(0);
      await writeFile(
        info.outputPath("occurrence-position.json"),
        JSON.stringify(
          {
            paragraph: paragraphPosition,
            code: codePosition,
            table: tablePosition,
          },
          null,
          2,
        ),
      );

      const previous = panel.getByRole("button", { name: "上一个搜索结果" });
      await activate(previous);
      await expect(counter).toHaveText("3/4");
      await expect.poll(measure).toMatchObject({ block: "code", visible: true });
      await activate(previous);
      await expect(counter).toHaveText("2/4");
      await expect.poll(measure).toMatchObject({
        context: "Final receipt in the reply.",
        visible: true,
      });
      await activate(previous);
      await expect(counter).toHaveText("1/4");
      await expect.poll(measure).toMatchObject({
        text: "receipt",
        context: "First receipt in the reply.",
        visible: true,
      });
      await expect(editor).toHaveText("Detached draft stays intact");
      expect(
        fixture.calls.filter(({ path }) =>
          /\/thread\/(?:start|resume)|\/turn\/(?:start|steer|interrupt)|\/followups\/submit/.test(path),
        ),
      ).toEqual([]);
    });
  });
}

for (const width of [1440, 700, 390]) {
  test.describe(`navigation gutter ${width}px`, () => {
    test.use({ hasTouch: width === 390, isMobile: width === 390 });
    test("message rail leaves the full text and selection area unobstructed", async ({
      page,
    }) => {
      const fixture = await installSessionUxFixture(page, 2);
      const turns = history();
      fixture.threads[0].turns = turns;
      await page.setViewportSize({ width, height: 844 });
      await page.goto("/?mode=session");
      await page
        .locator(".session-codex-composer [contenteditable=true]")
        .first()
        .waitFor();
      await seedSessionUx(page, 2);
      await configure(page, turns, "dark");
      const rail = page.locator(".codex-thread-user-rail");
      const surface = page.locator(".codex-transcript-surface");
      await expect(surface).toBeVisible();
      if (width === 390) {
        await expect(rail).toBeHidden();
        expect(
          await surface.evaluate(
            (el) =>
              el.getBoundingClientRect().left -
              el.closest(".codex-presentation")!.getBoundingClientRect().left,
          ),
        ).toBeLessThan(32);
      } else {
        await expect(rail).toBeVisible();
        const check = async () => {
          const markerBounds = await rail.boundingBox();
          const textBounds = await surface.boundingBox();
          const gap = textBounds!.x - markerBounds!.x - markerBounds!.width;
          expect(gap).toBeGreaterThanOrEqual(6);
          expect(gap).toBeLessThanOrEqual(6);
        };
        await check();
        const marker = rail.locator("button").nth(30);
        await marker.hover({ timeout: 5000 });
        await check();
        await marker.focus();
        await check();
        await page.screenshot({
          path: `.dev-runtime/session-rail-${width}.png`,
        });
        await marker.click({ timeout: 5000 });
      }
    });
  });
}

for (const width of [1440, 390])
  test.describe(`${width}px workflow`, () => {
    test.use({ hasTouch: width === 390, isMobile: width === 390 });
    for (const theme of ["dark", "light"])
      test(`search uses virtual anchors, native actions and source Markdown (${theme})`, async ({
        page,
      }, info) => {
        test.setTimeout(90000);
        const fixture = await installSessionUxFixture(page, 2);
        const turns = history();
        fixture.threads[0].turns = turns;
        await page.setViewportSize({ width, height: 844 });
        await page.goto("/?mode=session");
        await page
          .locator(".session-codex-composer [contenteditable=true]")
          .first()
          .waitFor({ timeout: 60000 });
        await seedSessionUx(page, 2);
        await configure(page, turns, theme);
        await expect(
          page.locator('[data-thread-workflows="ux-0"]'),
        ).toHaveCount(1);
        await expect(page.locator(".codex-thread-search")).toHaveCount(0);
        await menu(page, "查找聊天");
        const input = page.getByRole("textbox", { name: "搜索会话正文" });
        await expect(input).toBeVisible();
        await input.fill("STABLE TARGET");
        await expect(
          page.locator(".codex-thread-search-results"),
        ).toContainText("stable target café 中文");
        await page
          .locator(".codex-thread-search-results button")
          .first()
          .click();
        await page.getByRole("button", { name: "关闭搜索" }).click();
        await expect(
          page.locator('.codex-native-user[data-owner-turn="turn-0"]'),
        ).toBeVisible();
        await menu(page, "用户消息导航");
        await page
          .locator(".codex-thread-user-navigation")
          .getByRole("button", { name: /用户消息 59/ })
          .click();
        await page.getByRole("button", { name: "关闭用户消息导航" }).click();
        const last = page.locator(
          '.codex-native-user[data-owner-turn="turn-59"]',
        );
        await expect(last).toBeVisible();
        await last.hover();
        await last
          .getByRole("button", { name: /编辑消息|Edit message/ })
          .click();
        await expect(
          page.getByRole("textbox", { name: "编辑消息" }),
        ).toBeVisible();
        await page
          .getByRole("textbox", { name: "编辑消息" })
          .fill("Inline buffer is independent");
        await expect(
          page
            .locator(".session-codex-composer [contenteditable=true]")
            .first(),
        ).toContainText("Detached draft stays intact");
        await page.screenshot({
          path: test.info().outputPath("dialog-inline-edit.png"),
        });
        await page.getByRole("button", { name: "取消", exact: true }).click();
        const download = page.waitForEvent("download");
        await menu(page, "导出 Markdown");
        const file = await download;
        const path = await file.path();
        expect(path).not.toBeNull();
        const exported = await readFile(path!, "utf8");
        expect(exported).toContain("stable target café 中文");
        expect(exported).toContain("完成回复 59");
        expect(exported).not.toMatch(
          /复制回复|从这里创建聊天分支|引用选区|raw reasoning/,
        );
        if (width === 390) {
          const actions = last.locator(".codex-message-native-actions button");
          for (const box of await actions.evaluateAll((elements) =>
            elements.map((el) => ({
              w: el.getBoundingClientRect().width,
              h: el.getBoundingClientRect().height,
            })),
          )) {
            expect(box.w).toBeGreaterThanOrEqual(44);
            expect(box.h).toBeGreaterThanOrEqual(44);
          }
        }
        await expect(page.locator('[role="menu"]')).toHaveCount(0);
        await page.mouse.move(0, 0);
        await page.screenshot({
          path: info.outputPath(`workflow-${width}-${theme}.png`),
          fullPage: true,
        });
      });
  });

test("fork selection captures original source and delayed response cannot switch another tab or overwrite draft", async ({
  page,
}) => {
  test.setTimeout(90000);
  const fixture = await installSessionUxFixture(page, 2);
  const turns = history(2);
  fixture.threads[0].turns = turns;
  const calls: any[] = [];
  let finish!: () => void;
  const response = new Promise<void>((resolve) => (finish = resolve));
  await page.route("**/api/session/api/codex/thread/fork", async (route) => {
    calls.push(route.request().postDataJSON());
    await response;
    const thread = {
      ...fixture.threads[0],
      id: "forked-turn-1",
      turns: [turns[0], turns[1]],
    };
    fixture.threads.push(thread);
    await route.fulfill({
      json: { thread, model: "fixture-model", reasoningEffort: "medium" },
    });
  });
  await page.goto("/?mode=session");
  await page
    .locator(".session-codex-composer [contenteditable=true]")
    .first()
    .waitFor({ timeout: 60000 });
  await seedSessionUx(page, 2);
  await configure(page, turns, "dark");
  const reply = page.locator('.codex-assistant[data-owner-turn="turn-1"]');
  await reply.hover();
  await page.screenshot({
    path: test.info().outputPath("dialog-message-actions.png"),
  });
  await reply.getByRole("button", { name: "从这里创建聊天分支" }).click();
  await expect.poll(() => calls.length).toBe(1);
  await page.evaluate(async () => {
    const module = (path: string) =>
      import(
        performance
          .getEntriesByType("resource")
          .findLast((e) => new URL(e.name).pathname === path)?.name ?? path
      );
    const { useCodexStore } = await module(
      "/src/session-mode/components/codex/stores/index.ts",
    );
    const { useSessionDraftStore, sessionDraftKey } = await module(
      "/src/session-mode/stores/useSessionDraftStore.ts",
    );
    const { useAgentCenterStore } = await module(
      "/src/session-mode/stores/useAgentCenterStore.ts",
    );
    useAgentCenterStore.getState().addAgentCard(
      {
        kind: "codex",
        id: "ux-1",
        cwd: "/fixture/项目/very-long-project-path-for-ui-regression",
        preview: "Other thread",
      },
      { activate: true },
    );
    useCodexStore.getState().setCurrentThreadId("ux-1");
    useSessionDraftStore
      .getState()
      .setText(sessionDraftKey("codex", "ux-1"), "Other draft");
  });
  finish();
  expect(calls[0]).toMatchObject({
    threadId: "ux-0",
    lastTurnId: "turn-1",
    deferGoalContinuation: true,
  });
  await expect
    .poll(() =>
      page.evaluate(async () => {
        const { useCodexStore } = await import(
          performance
            .getEntriesByType("resource")
            .findLast(
              (e) =>
                new URL(e.name).pathname ===
                "/src/session-mode/components/codex/stores/index.ts",
            )!.name
        );
        return useCodexStore.getState().currentThreadId;
      }),
    )
    .toBe("ux-1");
});

test("native last-user edit preserves original remote attachment and settings across delayed rollback while detached draft stays intact", async ({
  page,
}) => {
  test.setTimeout(90000);
  const fixture = await installSessionUxFixture(page, 2);
  const turns = history(1);
  const image = {
    type: "image",
    url: "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aB9kAAAAASUVORK5CYII=",
  };
  turns[0].items[0].content.push(image as any);
  fixture.threads[0].turns = turns;
  const calls: any[] = [];
  let finish!: () => void;
  const delayed = new Promise<void>((resolve) => (finish = resolve));
  await page.route(
    "**/api/session/api/codex/thread/rollback",
    async (route) => {
      calls.push({ kind: "rollback", body: route.request().postDataJSON() });
      await delayed;
      fixture.threads[0].turns = [];
      await route.fulfill({ json: { thread: fixture.threads[0] } });
    },
  );
  await page.route("**/api/session/api/codex/turn/start", async (route) => {
    calls.push({ kind: "start", body: route.request().postDataJSON() });
    const turn = {
      id: "replacement",
      status: "completed",
      items: [],
      startedAt: 2,
      durationMs: 10,
      error: null,
    };
    fixture.threads[0].turns = [turn];
    await route.fulfill({ json: { turn } });
  });
  await page.goto("/?mode=session");
  await page
    .locator(".session-codex-composer [contenteditable=true]")
    .first()
    .waitFor({ timeout: 60000 });
  await seedSessionUx(page, 2);
  await configure(page, turns, "dark");
  await page.evaluate(async () => {
    const path = "/src/session-mode/stores/useThreadModelStore.ts",
      { changeThreadModel } = await import(
        performance
          .getEntriesByType("resource")
          .findLast((e) => new URL(e.name).pathname === path)?.name ?? path
      );
    changeThreadModel("ux-0", {
      model: "owner-model",
      reasoningEffort: "high",
      serviceTier: "fast",
      sandbox: "read-only",
      approvalPolicy: "on-request",
      webSearchRequest: true,
      collaborationMode: "default",
    });
  });
  const user = page.locator('.codex-native-user[data-owner-turn="turn-0"]');
  await user.hover();
  await user.getByRole("button", { name: "编辑消息" }).click();
  await page
    .getByRole("textbox", { name: "编辑消息" })
    .fill("Edited independent message");
  await page
    .locator(".codex-native-inline-editor")
    .getByRole("button", { name: "发送", exact: true })
    .click();
  await expect
    .poll(() => calls.filter((call) => call.kind === "rollback").length)
    .toBe(1);
  await page.evaluate(async () => {
    const module = (path: string) =>
      import(
        performance
          .getEntriesByType("resource")
          .findLast((e) => new URL(e.name).pathname === path)?.name ?? path
      );
    const [
      { changeThreadModel },
      { useCodexStore },
      { useAgentCenterStore },
      { useWorkspaceStore },
    ] = await Promise.all([
      module("/src/session-mode/stores/useThreadModelStore.ts"),
      module("/src/session-mode/components/codex/stores/index.ts"),
      module("/src/session-mode/stores/useAgentCenterStore.ts"),
      module("/src/session-mode/stores/useWorkspaceStore.ts"),
    ]);
    changeThreadModel("ux-0", {
      model: "changed-owner-model",
      serviceTier: "flex",
      sandbox: "workspace-write",
      webSearchRequest: false,
      collaborationMode: "plan",
    });
    changeThreadModel("ux-1", {
      model: "other-model",
      serviceTier: "flex",
      sandbox: "danger-full-access",
      approvalPolicy: "never",
      collaborationMode: "plan",
    });
    useAgentCenterStore.getState().addAgentCard(
      {
        kind: "codex",
        id: "ux-1",
        cwd: "/fixture/other",
        preview: "Other target",
      },
      { activate: true },
    );
    useCodexStore.getState().setCurrentThreadId("ux-1");
    useWorkspaceStore.setState({ cwd: "/fixture/other" });
  });
  finish();
  await expect
    .poll(() => calls.filter((call) => call.kind === "start").length)
    .toBe(1);
  expect(calls[0]).toEqual({
    kind: "rollback",
    body: { threadId: "ux-0", numTurns: 1, beforeTurnId: "turn-0" },
  });
  const start = calls.find((call) => call.kind === "start").body;
  expect(start.threadId).toBe("ux-0");
  expect(start.input).toEqual([
    { type: "text", text: "Edited independent message", text_elements: [] },
    image,
  ]);
  expect(start).toMatchObject({
    model: "owner-model",
    effort: "high",
    serviceTier: "fast",
    approvalPolicy: "on-request",
    sandboxPolicy: { type: "readOnly", networkAccess: true },
    collaborationMode: {
      mode: "default",
      settings: { model: "owner-model", reasoning_effort: "high" },
    },
  });
  expect(
    await page.evaluate(async () => {
      const module = (path: string) =>
        import(
          performance
            .getEntriesByType("resource")
            .findLast((e) => new URL(e.name).pathname === path)?.name ?? path
        );
      const [{ useCodexStore }, { readDraft, sessionDraftKey }] =
        await Promise.all([
          module("/src/session-mode/components/codex/stores/index.ts"),
          module("/src/session-mode/stores/useSessionDraftStore.ts"),
        ]);
      return {
        current: useCodexStore.getState().currentThreadId,
        draft: readDraft(sessionDraftKey("codex", "ux-0")).text,
      };
    }),
  ).toEqual({ current: "ux-1", draft: "Detached draft stays intact" });
});

test("unknown native edit send preserves accessible buffer after rollback and never repeats the mutation", async ({
  page,
}) => {
  test.setTimeout(90000);
  const fixture = await installSessionUxFixture(page, 1);
  const turns = history(1);
  fixture.threads[0].turns = turns;
  let rollback = 0,
    start = 0;
  await page.route(
    "**/api/session/api/codex/thread/rollback",
    async (route) => {
      rollback++;
      fixture.threads[0].turns = [];
      await route.fulfill({ json: { thread: fixture.threads[0] } });
    },
  );
  await page.route("**/api/session/api/codex/turn/start", async (route) => {
    start++;
    await route.fulfill({
      status: 503,
      json: { error: "Connection lost after possible execution" },
    });
  });
  await page.goto("/?mode=session");
  await page
    .locator(".session-codex-composer [contenteditable=true]")
    .first()
    .waitFor({ timeout: 60000 });
  await seedSessionUx(page, 1);
  await configure(page, turns, "dark");
  const user = page.locator('.codex-native-user[data-owner-turn="turn-0"]');
  await user.hover();
  await user.getByRole("button", { name: "编辑消息" }).click();
  await page
    .getByRole("textbox", { name: "编辑消息" })
    .fill("Retained unknown edit");
  await page
    .locator(".codex-native-inline-editor")
    .getByRole("button", { name: "发送", exact: true })
    .click();
  const recovery = page.locator(".codex-thread-edit-recovery");
  await expect(recovery).toContainText("编辑结果待确认");
  await recovery.locator("summary").click();
  await expect(recovery).toContainText("Retained unknown edit");
  await expect(recovery).toContainText("确认执行结果前不会重复");
  expect(rollback).toBe(1);
  expect(start).toBe(1);
  await expect(
    page.locator(".session-codex-composer [contenteditable=true]").first(),
  ).toContainText("Detached draft stays intact");
  await menu(page, "查找聊天");
  await page.getByRole("button", { name: "关闭搜索" }).click();
  expect(rollback).toBe(1);
  expect(start).toBe(1);
});

for (const width of [1440, 390])
  test.describe(`${width}px plan window`, () => {
    test.use({ hasTouch: width === 390, isMobile: width === 390 });
    for (const theme of ["dark", "light"])
      test(`completed plan opens an actual owner-scoped independent window with code, file link and isolated visualize (${theme})`, async ({
        page,
      }, info) => {
        test.setTimeout(90000);
        page.on("pageerror", (error) =>
          console.error("plan popup pageerror", error.message),
        );
        page.on("console", (message) => {
          if (message.type() === "error")
            console.error("plan popup console", message.text());
        });
        const fixture = await installSessionUxFixture(page, 1);
        const turns = history(1);
        await page.setViewportSize({ width, height: 844 });
        const imageUrl = new URL(
          "/native-plan-fixture.png",
          info.project.use.baseURL as string,
        ).href;
        let imageRequests = 0;
        await page.context().route("**/native-plan-fixture.png", (route) => {
          imageRequests++;
          return route.fulfill({
            contentType: "image/png",
            body: Buffer.from(
              "iVBORw0KGgoAAAANSUhEUgAAAHgAAABICAIAAACyfKYoAAABBklEQVR4nO3QoZGFMAAFwF/QFUEJiBSAREYiEEx0RBQ6miqvhyeidmYr2N/ffsW2vcXK3mPn/sbufcbG/sV+okWLFi1atGjRokWLFi1atOg10ccV244WK0ePnccbu48ZG8cXEy1atGjRokWLFi1atGjRokUviq5XbKstVmqPnfWN3XXGRv1iokWLFi1atGjRokWLFi1atOhF0c8V254WK0+Pnc8bu58ZG88XEy1atGjRokWLFi1atGjRokUvih5XbBstVkaPneON3WPGxvhiokWLFi1atGjRokWLFi1atOhF0fOKbbPFyuyxc76xe87YmF9MtGjRokWLFi1atGjRokWLFr0k+h8jd1cCNT+MqwAAAABJRU5ErkJggg==",
              "base64",
            ),
          });
        });
        const root = "/fixture/项目/very-long-project-path-for-ui-regression",
          vizPath = `${root}/popup.html`;
        const serveVisualization = async (route: Route) => {
          expect(route.request().postDataJSON()).toMatchObject({
            root,
            path: vizPath,
          });
          const content =
            '<div style="height:420px"><button id="popup-fixture">Popup visualize</button></div><script>document.querySelector("button").addEventListener("click",()=>document.querySelector("button").textContent="Clicked safely");</script>';
          await route.fulfill({
            json: {
              path: vizPath,
              version: "fixture",
              content,
              size: content.length,
            },
          });
        };
        await page
          .context()
          .route(
            "**/api/session/workspace-files/visualization",
            serveVisualization,
          );
        await page.route(
          "**/api/session/workspace-files/visualization",
          serveVisualization,
        );
        const text =
          `# Plan\n\n[Owner file](src/owned.ts:42:3)\n\n\`\`\`ts\nconst saved = 42;\n\`\`\`\n\n![image](${imageUrl})` +
          `\n\n|A|B|\n|-|-|\n|1|2|\n\nvisualize${JSON.stringify({ path: vizPath, mode: "wide", title: "Popup fixture" })}`;
        (turns[0].items as any[]).push({ type: "plan", id: "plan", text });
        fixture.threads[0].turns = turns;
        await page.goto("/?mode=session");
        await page
          .locator(".session-codex-composer [contenteditable=true]")
          .first()
          .waitFor({ timeout: 60000 });
        await seedSessionUx(page, 1);
        await configure(page, turns, theme);
        const popupMutations: string[] = [],
          popupErrors: string[] = [];
        page.context().on("page", (child) => {
          child.on("request", (request) => {
            if (
              /\/api\/session\/.*(?:initialize|turn\/(?:start|steer)|thread\/(?:start|resume|fork|rollback|revert|access)|followups\/submit)/.test(
                new URL(request.url()).pathname,
              )
            )
              popupMutations.push(request.url());
          });
          child.on("pageerror", (error) => popupErrors.push(error.message));
        });
        const popupEvent = page.waitForEvent("popup");
        await page
          .locator('button[aria-label="在新窗口打开计划"]:not(:disabled)')
          .click();
        const popup = await popupEvent;
        await popup.setViewportSize({
          width: Math.min(width, 960),
          height: 844,
        });
        await expect(popup.locator(".codex-plan-window")).toContainText("Plan");
        expect(
          await popup.locator("#root > .session-mode").evaluate((root) => {
            const bounds = root.getBoundingClientRect();
            return {
              x: bounds.x,
              y: bounds.y,
              width: bounds.width,
              viewport: innerWidth,
            };
          }),
        ).toEqual({
          x: 0,
          y: 0,
          width: Math.min(width, 960),
          viewport: Math.min(width, 960),
        });
        await expect(popup.locator(".session-codex-composer")).toHaveCount(0);
        expect(new URL(popup.url()).searchParams.get("planWindow")).toMatch(
          /^[\da-f-]{36}$/,
        );
        await expect(popup.locator(".codex-plan-window code")).toContainText(
          "const saved = 42;",
        );
        await expect(
          popup.getByRole("link", { name: "Owner file" }),
        ).toBeVisible();
        await expect(popup.locator("table")).toHaveCount(1);
        await page
          .context()
          .grantPermissions(["clipboard-read", "clipboard-write"]);
        const codeFence = popup.locator(".codex-native-code-fence");
        await codeFence.hover();
        await codeFence
          .getByRole("button", { name: "启用自动换行", exact: true })
          .click();
        await expect(codeFence.locator("pre")).toHaveAttribute(
          "data-wrap",
          "true",
        );
        await codeFence
          .getByRole("button", { name: "复制代码", exact: true })
          .click();
        await expect
          .poll(async () =>
            (await popup.evaluate(() => navigator.clipboard.readText())).trim(),
          )
          .toBe("const saved = 42;");
        await codeFence
          .getByRole("button", { name: "代码块更多操作", exact: true })
          .click();
        await expect(popup.getByRole("menu")).toBeVisible().catch(async error => {
          await test.info().attach("plan-table-menu.json", { contentType: "application/json", body: JSON.stringify(await popup.evaluate(() => ({
            pointerEvents: document.body.style.pointerEvents,
            computedPointerEvents: getComputedStyle(document.body).pointerEvents,
            trigger: document.querySelector('.codex-native-table [data-slot="dropdown-menu-trigger"]')?.outerHTML,
            layers: [...document.querySelectorAll('[data-slot$="-content"]')].map(n => n.outerHTML.slice(0, 600)),
            root: document.querySelector('.session-mode')?.getAttribute('class'),
          }))) });
          throw error;
        });
        expect(
          await popup
            .getByRole("menu")
            .evaluate((element) => !!element.closest(".session-mode")),
        ).toBe(true);
        await expect(page.getByRole("menu")).toHaveCount(0);
        const codeDownload = popup.waitForEvent("download");
        await popup
          .getByRole("menuitem", { name: "下载代码", exact: true })
          .click();
        const codeFile = await codeDownload;
        expect(codeFile.suggestedFilename()).toBe("code.ts");
        expect((await readFile((await codeFile.path())!, "utf8")).trim()).toBe(
          "const saved = 42;",
        );
        const table = popup.locator(".codex-native-table");
        await table.hover();
        await table
          .getByRole("button", { name: "表格更多操作", exact: true })
          .click();
        await expect(popup.getByRole("menu")).toBeVisible();
        await expect(page.getByRole("menu")).toHaveCount(0);
        await popup
          .getByRole("menuitem", { name: "复制 · TSV", exact: true })
          .click();
        await expect
          .poll(async () =>
            (await popup.evaluate(() => navigator.clipboard.readText())).trim(),
          )
          .toBe("A\tB\n1\t2");
        await table
          .getByRole("button", { name: "表格更多操作", exact: true })
          .click();
        const tableDownload = popup.waitForEvent("download");
        await popup
          .getByRole("menuitem", { name: "下载 · CSV", exact: true })
          .click();
        const tableFile = await tableDownload;
        expect(tableFile.suggestedFilename()).toBe("table.csv");
        expect((await readFile((await tableFile.path())!, "utf8")).trim()).toBe(
          "A,B\n1,2",
        );
        await expect
          .poll(() =>
            popup
              .getByRole("img", { name: "image", exact: true })
              .evaluate(
                (el: HTMLImageElement) => el.complete && el.naturalWidth > 0,
              ),
          )
          .toBe(true);
        expect(imageRequests).toBeGreaterThan(0);
        expect(await popup.evaluate(() => window.opener)).toBeNull();
        const frame = popup.locator(
          'iframe[title="可视化预览：Popup fixture"]',
        );
        await expect(frame).toHaveAttribute("sandbox", "allow-scripts");
        await expect(
          popup
            .frameLocator('iframe[title="可视化预览：Popup fixture"]')
            .getByRole("button", { name: "Popup visualize" }),
        ).toBeVisible();
        await popup
          .frameLocator('iframe[title="可视化预览：Popup fixture"]')
          .getByRole("button", { name: "Popup visualize" })
          .click();
        await expect(
          popup
            .frameLocator('iframe[title="可视化预览：Popup fixture"]')
            .getByRole("button", { name: "Clicked safely" }),
        ).toBeVisible();
        await expect
          .poll(() => frame.evaluate((el) => el.getBoundingClientRect().height))
          .toBeGreaterThan(400);
        await popup.getByRole("button", { name: "展开可视化" }).click();
        await expect(
          popup.getByRole("dialog", { name: "Popup fixture" }),
        ).toBeVisible();
        await expect(page.getByRole("dialog")).toHaveCount(0);
        await popup.getByRole("button", { name: "Close", exact: true }).click();
        await expect(popup.getByRole("dialog")).toHaveCount(0);
        await popup.getByRole("link", { name: "Owner file" }).click();
        await expect
          .poll(() =>
            page.evaluate(async () => {
              const path = "/src/session-mode/stores/useEditorStore.ts",
                { useEditorStore } = await import(
                  performance
                    .getEntriesByType("resource")
                    .findLast((e) => new URL(e.name).pathname === path)?.name ??
                    path
                );
              return useEditorStore.getState().activeFile;
            }),
          )
          .toBe(
            "/fixture/项目/very-long-project-path-for-ui-regression/src/owned.ts",
          );
        await popup.evaluate(async () => {
          await document.fonts.ready;
          await new Promise<void>((resolve) =>
            requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
          );
        });
        const canvas = await popup.evaluate(() => {
          const root = document.querySelector("#root > .session-mode")!;
          return {
            rootBottom: root.getBoundingClientRect().bottom + scrollY,
            rootScrollHeight: root.scrollHeight,
            rootClientHeight: root.clientHeight,
            rootRectHeight: root.getBoundingClientRect().height,
            bodyBottom: document.body.getBoundingClientRect().bottom + scrollY,
            bodyScrollHeight: document.body.scrollHeight,
            paneBottom: document.querySelector(".codex-plan-window")!.getBoundingClientRect().bottom + scrollY,
            documentRectBottom: document.documentElement.getBoundingClientRect().bottom + scrollY,
            documentHeight: document.documentElement.scrollHeight,
            rootBackground: getComputedStyle(root).backgroundColor,
            bodyBackground: getComputedStyle(document.body).backgroundColor,
            paneBackground: getComputedStyle(
              document.querySelector(".codex-plan-window")!,
            ).backgroundColor,
          };
        });
        await info.attach("canvas-geometry", { body: JSON.stringify(canvas, null, 2), contentType: "application/json" });
        // DOMRect retains fractional layout units; scroll/client sizes are integers.
        // Compare like coordinate systems without introducing pixel tolerance.
        expect(canvas.rootBottom).toBeGreaterThanOrEqual(canvas.documentRectBottom);
        expect(canvas.rootClientHeight).toBeGreaterThanOrEqual(canvas.documentHeight);
        expect(canvas.rootBackground).not.toBe("rgba(0, 0, 0, 0)");
        expect(canvas.bodyBackground).not.toBe("rgba(0, 0, 0, 0)");
        expect(canvas.bodyBackground).toBe(canvas.paneBackground);
        // Capture the popup canvas below its fold without rewriting its content or rendering inputs.
        const popupScreenshot = await popup.context().newCDPSession(popup);
        const rendered = await popupScreenshot.send("Page.captureScreenshot", {
          format: "png",
          captureBeyondViewport: true,
          fromSurface: true,
          clip: {
            x: 0,
            y: 0,
            width: Math.min(width, 960),
            height: Math.ceil(canvas.rootBottom),
            scale: 1,
          },
        });
        await writeFile(
          info.outputPath(`plan-popup-${width}-${theme}.png`),
          Buffer.from(rendered.data, "base64"),
        );
        await popupScreenshot.detach();
        await popup.close();
        expect(popupMutations).toEqual([]);
        expect(popupErrors).toEqual([]);
        await expect(
          page
            .locator(".session-codex-composer [contenteditable=true]")
            .first(),
        ).toContainText("Detached draft stays intact");
      });
  });

test("copied conversation URL reads native history, opens a followed tab and reaches the exact turn without ownership or execution", async ({
  page,
  browser,
}, info) => {
  test.setTimeout(90000);
  const sourceFixture = await installSessionUxFixture(page, 2);
  const turns = history();
  sourceFixture.threads[0].turns = turns;
  await page.goto("/?mode=session");
  await page
    .locator(".session-codex-composer [contenteditable=true]")
    .first()
    .waitFor({ timeout: 60000 });
  await seedSessionUx(page, 2);
  await configure(page, turns, "dark");
  await page.context().grantPermissions(["clipboard-read", "clipboard-write"]);
  await menu(page, "复制会话链接");
  await expect(page.getByText("会话链接已复制", { exact: true })).toBeVisible();
  const copied = await page.evaluate(() => navigator.clipboard.readText());
  const link = new URL(copied);
  expect(link.searchParams.get("mode")).toBe("session");
  expect(link.searchParams.get("thread")).toBe("ux-0");
  expect(link.searchParams.get("cwd")).toBeNull();
  // A native turn boundary remains opaque and is resolved from actual verified history.
  link.searchParams.set("turn", "turn-0");
  const context = await browser.newContext({
    ignoreHTTPSErrors: true,
    viewport: { width: 1440, height: 844 },
  });
  try {
    const linked = await context.newPage();
    const fixture = await installSessionUxFixture(linked, 2);
    fixture.threads[0].turns = turns;
    await linked.goto(link.toString());
    await expect(
      linked.locator('.codex-native-user[data-owner-turn="turn-0"]'),
    ).toBeVisible({ timeout: 60000 });
    const state = await linked.evaluate(async () => {
      const module = (path: string) =>
        import(
          performance
            .getEntriesByType("resource")
            .findLast((e) => new URL(e.name).pathname === path)?.name ?? path
        );
      const [
        { useCodexStore },
        { useAgentCenterStore },
        { useWorkspaceStore },
        { useThreadLinkStore },
      ] = await Promise.all([
        module("/src/session-mode/components/codex/stores/useCodexStore.ts"),
        module("/src/session-mode/stores/useAgentCenterStore.ts"),
        module("/src/session-mode/stores/useWorkspaceStore.ts"),
        module(
          "/src/session-mode/features/thread-workflows/threadLinkStore.ts",
        ),
      ]);
      return {
        thread: useCodexStore.getState().currentThreadId,
        cards: useAgentCenterStore.getState().cards,
        cwd: useWorkspaceStore.getState().cwd,
        target: useThreadLinkStore.getState().target,
      };
    });
    expect(state.thread).toBe("ux-0");
    expect(state.cards).toContainEqual(
      expect.objectContaining({ kind: "codex", id: "ux-0" }),
    );
    expect(state.cwd).toBe(fixture.threads[0].cwd);
    expect(state.target).toBeNull();
    expect(
      fixture.calls.filter((call) =>
        /\/(?:thread\/(?:resume|start|fork|rollback|revert)|turn\/(?:start|steer)|followups\/submit)$/.test(
          call.path,
        ),
      ),
    ).toEqual([]);
    // The existing notice polls a readonly status endpoint; it never acquires or releases authority.
    expect(
      fixture.calls
        .filter((call) => call.path.endsWith("/thread/access"))
        .every((call) => call.body.release === false),
    ).toBe(true);
    expect(
      fixture.calls.some(
        (call) =>
          call.path.endsWith("/thread/read") && call.body.threadId === "ux-0",
      ),
    ).toBe(true);
    await linked.screenshot({
      path: info.outputPath("copied-link-followed-tab-exact-turn.png"),
      fullPage: true,
    });
    await expect(
      page.locator(".session-codex-composer [contenteditable=true]").first(),
    ).toContainText("Detached draft stays intact");
  } finally {
    await context.close();
  }
});

async function coldLinkState(page: Page) {
  return page.evaluate(async () => {
    const module = (path: string) =>
      import(
        performance
          .getEntriesByType("resource")
          .findLast((entry) => new URL(entry.name).pathname === path)?.name ??
          path
      );
    const [
      { useCodexStore },
      { useThreadLinkStore },
      { useAgentCenterStore },
      { readDraft, sessionDraftKey },
    ] = await Promise.all([
      module("/src/session-mode/components/codex/stores/useCodexStore.ts"),
      module("/src/session-mode/features/thread-workflows/threadLinkStore.ts"),
      module("/src/session-mode/stores/useAgentCenterStore.ts"),
      module("/src/session-mode/stores/useSessionDraftStore.ts"),
    ]);
    const codex = useCodexStore.getState();
    return {
      hasAccount: codex.hasAccount,
      current: codex.currentThreadId,
      loading: useThreadLinkStore.getState().loading,
      error: useThreadLinkStore.getState().error,
      retained: useThreadLinkStore.getState().retainedThreadId,
      cached:
        codex.threads.find((thread: any) => thread.id === "ux-0")?.turns
          .length ?? 0,
      cards: useAgentCenterStore.getState().cards.map((card: any) => card.id),
      otherDraft: readDraft(sessionDraftKey("codex", "ux-1")).text,
    };
  });
}
for (const switchOwner of [false, true]) {
  test(`cold URL waits for the first account observation (${switchOwner ? "changed owner" : "unchanged owner"})`, async ({
    page,
  }, info) => {
    test.setTimeout(60000);
    const fixture = await installSessionUxFixture(page, 2);
    const requestEvidence: any[] = [];
    const network = await page.context().newCDPSession(page);
    await network.send("Network.enable");
    network.on("Network.requestWillBeSent", (event) => {
      if (
        /\/thread\/(?:read|metadata)$/.test(new URL(event.request.url).pathname) &&
        JSON.parse(event.request.postData ?? "{}").threadId === "ux-0"
      )
        requestEvidence.push({
          url: event.request.url,
          body: event.request.postData,
          initiator: event.initiator,
        });
    });
    fixture.threads[0].turns = history(2);
    const held = fixture.holdRead("ux-0");
    let releaseAccount!: () => void;
    const accountReady = new Promise<void>((resolve) => {
      releaseAccount = resolve;
    });
    let accountRequests = 0;
    await page.route("**/api/session/api/codex/account/get", async (route) => {
      accountRequests++;
      await accountReady;
      await route.fallback();
    });
    const reads = () =>
      fixture.calls.filter(
        (call) =>
          call.path.endsWith("/thread/read") && call.body?.threadId === "ux-0",
      );
    const metadataReads = () =>
      fixture.calls.filter(
        (call) =>
          call.path.endsWith("/thread/metadata") && call.body?.threadId === "ux-0",
      );
    try {
      await page.goto("/?mode=session&thread=ux-0&turn=turn-0", {
        waitUntil: "domcontentloaded",
      });
      await expect.poll(() => accountRequests).toBeGreaterThan(0);
      await expect(page.locator(".session-mode:visible")).toBeVisible();
      await expect
        .poll(async () => {
          const state = await coldLinkState(page);
          return { loading: state.loading, hasAccount: state.hasAccount };
        })
        .toEqual({ loading: true, hasAccount: null });
      expect(
        reads(),
        "No history request may precede the first account observation",
      ).toHaveLength(0);
      expect(metadataReads()).toHaveLength(0);
      if (switchOwner) {
        await page.evaluate(async () => {
          const module = (path: string) =>
            import(
              performance
                .getEntriesByType("resource")
                .findLast((entry) => new URL(entry.name).pathname === path)
                ?.name ?? path
            );
          const [
            { useCodexStore },
            { useAgentCenterStore },
            { useWorkspaceStore },
            { useAgentSettingsStore },
            { useSessionDraftStore, sessionDraftKey },
          ] = await Promise.all([
            module(
              "/src/session-mode/components/codex/stores/useCodexStore.ts",
            ),
            module("/src/session-mode/stores/useAgentCenterStore.ts"),
            module("/src/session-mode/stores/useWorkspaceStore.ts"),
            module("/src/session-mode/stores/useAgentSettingsStore.ts"),
            module("/src/session-mode/stores/useSessionDraftStore.ts"),
          ]);
          useCodexStore.setState({ currentThreadId: "ux-1" });
          useAgentSettingsStore.setState({ selectedAgent: "codex" });
          useAgentCenterStore.getState().addAgentCard(
            {
              kind: "codex",
              id: "ux-1",
              cwd: "/fixture/new-owner",
              preview: "Chosen while account is pending",
            },
            { activate: true },
          );
          useWorkspaceStore.setState({ cwd: "/fixture/new-owner" });
          useSessionDraftStore
            .getState()
            .setText(
              sessionDraftKey("codex", "ux-1"),
              "Cold URL must preserve this draft",
            );
        });
      }
      releaseAccount();
      await expect.poll(() => held.seen()).toBe(true);
      expect((await coldLinkState(page)).hasAccount).toBe(true);
      expect(reads()).toHaveLength(1);
      held.release();
      await expect
        .poll(async () => (await coldLinkState(page)).loading)
        .toBe(false);
      const state = await coldLinkState(page);
      expect(state.cached).toBe(2);
      if (switchOwner) {
        expect(state).toMatchObject({
          current: "ux-1",
          retained: "ux-0",
          otherDraft: "Cold URL must preserve this draft",
        });
        expect(state.cards).not.toContain("ux-0");
        await expect(
          page.getByText(
            "输入目标在读取链接期间已改变；历史已缓存，未自动加入关注或切换会话。",
            { exact: true },
          ),
        ).toBeVisible();
        await expect(
          page
            .locator(".session-codex-composer:visible [contenteditable=true]")
            .first(),
        ).toContainText("Cold URL must preserve this draft");
      } else {
        expect(state).toMatchObject({ current: "ux-0", error: null });
        expect(state.cards).toContain("ux-0");
        await expect(
          page.locator('.codex-native-user[data-owner-turn="turn-0"]'),
        ).toBeVisible();
      }
      // Selecting a transcript fetches missing model metadata through its
      // bounded endpoint, without a second URL open or full body read.
      const expectedReads = switchOwner ? 1 : 2;
      await expect.poll(() => reads().length).toBe(1);
      await expect.poll(() => metadataReads().length).toBe(switchOwner ? 0 : 1);
      const frames = (request: any) =>
        request.initiator.stack?.callFrames ?? [];
      const fromLink = requestEvidence.filter((request) =>
        frames(request).some((frame: any) =>
          new URL(frame.url).pathname.endsWith("/threadLinkService.ts"),
        ),
      );
      const fromMetadata = requestEvidence.filter((request) =>
        new URL(request.url).pathname.endsWith("/thread/metadata") &&
        frames(request).some(
          (frame: any) => frame.functionName === "readInitialThreadMetadata",
        ),
      );
      expect(fromLink).toHaveLength(1);
      expect(fromMetadata).toHaveLength(switchOwner ? 0 : 1);
      expect(requestEvidence).toHaveLength(expectedReads);
      await info.attach("cold-link-request-initiators", {
        body: JSON.stringify(requestEvidence, null, 2),
        contentType: "application/json",
      });
      expect(
        fixture.calls.filter((call) =>
          /\/(?:thread\/(?:resume|start|fork|rollback|revert)|turn\/(?:start|steer)|followups\/submit)$/.test(
            call.path,
          ),
        ),
      ).toEqual([]);
      await page.screenshot({
        path: info.outputPath("cold-url-account-settled.png"),
        fullPage: true,
      });
    } finally {
      releaseAccount();
      held.release();
    }
  });
}

test("a late URL history result cannot add interest or steal a newly chosen owner", async ({
  browser,
}, info) => {
  test.setTimeout(90000);
  // openThreadLink records a module-level processed flag. A fresh context is
  // the only way this case sees the read that a real new tab would issue.
  const context = await browser.newContext({
    ignoreHTTPSErrors: true,
    viewport: { width: 1440, height: 844 },
  });
  const page = await context.newPage();
  const fixture = await installSessionUxFixture(page, 2);
  fixture.threads[0].turns = history(2);
  const held = fixture.holdRead("ux-0");
  await page.goto("/?mode=session&thread=ux-0&turn=turn-0", {
    waitUntil: "domcontentloaded",
  });
  // openThreadLink aborts the read after 15s. The hold must be observed before that.
  await expect.poll(() => held.seen(), { timeout: 10000 }).toBe(true);
  await page.evaluate(async () => {
    const module = (path: string) =>
      import(
        performance
          .getEntriesByType("resource")
          .findLast((e) => new URL(e.name).pathname === path)?.name ?? path
      );
    const [
      { useCodexStore },
      { useAgentCenterStore },
      { useWorkspaceStore },
      { useAgentSettingsStore },
      { useSessionDraftStore, sessionDraftKey },
    ] = await Promise.all([
      module("/src/session-mode/components/codex/stores/useCodexStore.ts"),
      module("/src/session-mode/stores/useAgentCenterStore.ts"),
      module("/src/session-mode/stores/useWorkspaceStore.ts"),
      module("/src/session-mode/stores/useAgentSettingsStore.ts"),
      module("/src/session-mode/stores/useSessionDraftStore.ts"),
    ]);
    useCodexStore.setState({ currentThreadId: "ux-1" });
    useAgentSettingsStore.setState({ selectedAgent: "codex" });
    useAgentCenterStore.getState().addAgentCard(
      {
        kind: "codex",
        id: "ux-1",
        cwd: "/fixture/new-owner",
        preview: "Deliberately chosen owner",
      },
      { activate: true },
    );
    useWorkspaceStore.setState({ cwd: "/fixture/new-owner" });
    useSessionDraftStore
      .getState()
      .setText(sessionDraftKey("codex", "ux-1"), "New owner unsent draft");
  });
  held.release();
  await expect(
    page.getByText(
      "输入目标在读取链接期间已改变；历史已缓存，未自动加入关注或切换会话。",
      { exact: true },
    ),
  ).toBeVisible();
  const state = await page.evaluate(async () => {
    const module = (path: string) =>
      import(
        performance
          .getEntriesByType("resource")
          .findLast((e) => new URL(e.name).pathname === path)?.name ?? path
      );
    const [{ useCodexStore }, { useAgentCenterStore }, { useWorkspaceStore }] =
      await Promise.all([
        module("/src/session-mode/components/codex/stores/useCodexStore.ts"),
        module("/src/session-mode/stores/useAgentCenterStore.ts"),
        module("/src/session-mode/stores/useWorkspaceStore.ts"),
      ]);
    return {
      thread: useCodexStore.getState().currentThreadId,
      cards: useAgentCenterStore.getState().cards,
      cwd: useWorkspaceStore.getState().cwd,
      cached: (useCodexStore.getState().threads.find((item) => item.id === "ux-0")?.turns.length ?? 0) > 0,
    };
  });
  expect(state).toMatchObject({
    thread: "ux-1",
    cwd: "/fixture/new-owner",
    cached: true,
  });
  expect(state.cards).not.toContainEqual(
    expect.objectContaining({ kind: "codex", id: "ux-0" }),
  );
  await expect(
    page.locator(".session-codex-composer [contenteditable=true]").first(),
  ).toContainText("New owner unsent draft");
  await page.screenshot({
    path: info.outputPath("copied-link-late-owner-cas.png"),
    fullPage: true,
  });
  await context.close();
});

test("the real file editor adds captured Codex selection context and rejects another project's pinned file", async ({
  page,
}, info) => {
  test.setTimeout(90000);
  const fixture = await installSessionUxFixture(page, 2);
  fixture.threads[0].turns = history(2);
  fixture.threads[1].cwd = "/other-owner";
  const root = fixture.threads[0].cwd,
    filePath = `${root}/src/selection.ts`;
  await page.route("**/api/filesystem/canonicalize-path", (route) =>
    route.fulfill({ json: route.request().postDataJSON().path }),
  );
  await page.route("**/api/filesystem/read-directory", (route) =>
    route.fulfill({ json: [] }),
  );
  await page.route("**/workspace-files/read", (route) =>
    route.fulfill({
      json: {
        path: filePath,
        content: "const captured = 42;\nconst original = captured;\n",
        version: "fixture-version",
        size: 52,
      },
    }),
  );
  await page.goto("/?mode=session");
  await page
    .locator(".session-codex-composer [contenteditable=true]")
    .first()
    .waitFor({ timeout: 60000 });
  await seedSessionUx(page, 2);
  await configure(page, fixture.threads[0].turns, "dark");
  await page.evaluate(
    async ({ root, filePath }) => {
      const module = (path: string) =>
        import(
          performance
            .getEntriesByType("resource")
            .findLast((e) => new URL(e.name).pathname === path)?.name ?? path
        );
      const [{ useEditorStore }, { useLayoutStore }, { useWorkspaceStore }] =
        await Promise.all([
          module("/src/session-mode/stores/useEditorStore.ts"),
          module("/src/session-mode/stores/useLayoutStore.ts"),
          module("/src/session-mode/stores/useWorkspaceStore.ts"),
        ]);
      useWorkspaceStore.setState({ cwd: root });
      useEditorStore.getState().revealFile(filePath, root);
      useLayoutStore.getState().setActiveRightPanelTab("files");
      useLayoutStore.setState({ isRightPanelOpen: true });
    },
    { root, filePath },
  );
  const ace = page.locator(".session-mode .ace_editor").first();
  await expect(ace).toBeVisible();
  await ace.evaluate((element: any) => {
    element.env.editor.focus();
    element.env.editor.clearSelection();
    element.env.editor.selectAll();
  });
  await page.getByRole("button", { name: "将代码选区加入当前会话" }).click();
  const originalContext = await page.evaluate(async () => {
    const path = "/src/session-mode/stores/useSessionDraftStore.ts";
    const { readDraft, sessionDraftKey } = await import(
      performance
        .getEntriesByType("resource")
        .findLast((e) => new URL(e.name).pathname === path)?.name ?? path
    );
    const contextPath =
      "/src/session-mode/components/codex/composer/v2/drafts.ts";
    const { composerDrafts } = await import(
      performance
        .getEntriesByType("resource")
        .findLast((e) => new URL(e.name).pathname === contextPath)?.name ??
        contextPath
    );
    return {
      ...readDraft(sessionDraftKey("codex", "ux-0")),
      ...composerDrafts.read(sessionDraftKey("codex", "ux-0")),
    };
  });
  expect(originalContext.text).toBe("Detached draft stays intact");
  expect(originalContext.contexts).toContainEqual(
    expect.objectContaining({
      path: filePath,
      text: "const captured = 42;\nconst original = captured;\n",
      range: { start: 1, end: 2 },
    }),
  );
  await page.evaluate(async () => {
    const module = (path: string) =>
      import(
        performance
          .getEntriesByType("resource")
          .findLast((e) => new URL(e.name).pathname === path)?.name ?? path
      );
    const [
      { useCodexStore },
      { useWorkspaceStore },
      { useSessionDraftStore, sessionDraftKey },
      { useAgentCenterStore },
    ] = await Promise.all([
      module("/src/session-mode/components/codex/stores/useCodexStore.ts"),
      module("/src/session-mode/stores/useWorkspaceStore.ts"),
      module("/src/session-mode/stores/useSessionDraftStore.ts"),
      module("/src/session-mode/stores/useAgentCenterStore.ts"),
    ]);
    useCodexStore.setState((state) => ({
      currentThreadId: "ux-1",
      threads: state.threads.map((thread: any) =>
        thread.id === "ux-1" ? { ...thread, cwd: "/other-owner" } : thread,
      ),
    }));
    useWorkspaceStore.setState({ cwd: "/other-owner" });
    useAgentCenterStore.getState().addAgentCard(
      {
        kind: "codex",
        id: "ux-1",
        cwd: "/other-owner",
        preview: "Deliberately chosen owner",
      },
      { activate: true },
    );
    useSessionDraftStore
      .getState()
      .setText(sessionDraftKey("codex", "ux-1"), "Other owner stays intact");
  });
  await ace.evaluate((element: any) => {
    element.env.editor.focus();
    element.env.editor.clearSelection();
    element.env.editor.selectAll();
  });
  await page.getByRole("button", { name: "将代码选区加入当前会话" }).click();
  await expect(
    page.getByRole("alert").filter({ hasText: "未添加到输入区" }),
  ).toBeVisible();
  const after = await page.evaluate(async () => {
    const path = "/src/session-mode/stores/useSessionDraftStore.ts";
    const { readDraft, sessionDraftKey } = await import(
      performance
        .getEntriesByType("resource")
        .findLast((e) => new URL(e.name).pathname === path)?.name ?? path
    );
    const contextPath =
      "/src/session-mode/components/codex/composer/v2/drafts.ts";
    const { composerDrafts } = await import(
      performance
        .getEntriesByType("resource")
        .findLast((e) => new URL(e.name).pathname === contextPath)?.name ??
        contextPath
    );
    return {
      original: {
        ...readDraft(sessionDraftKey("codex", "ux-0")),
        ...composerDrafts.read(sessionDraftKey("codex", "ux-0")),
      },
      current: {
        ...readDraft(sessionDraftKey("codex", "ux-1")),
        ...composerDrafts.read(sessionDraftKey("codex", "ux-1")),
      },
    };
  });
  expect(after.original.contexts).toEqual(originalContext.contexts);
  expect(after.current.text).toBe("Other owner stays intact");
  expect(after.current.contexts).toEqual([]);
  await page.screenshot({
    path: info.outputPath("file-editor-captured-context-owner-rejection.png"),
    fullPage: true,
  });
  expect(
    fixture.calls.filter((call) =>
      /\/(?:turn\/start|thread\/resume|followups\/submit)$/.test(call.path),
    ),
  ).toEqual([]);
});

test("native remote search resolves only the actual item and inclusive history cursor before virtual navigation", async ({
  page,
}, info) => {
  test.setTimeout(90000);
  const fixture = await installSessionUxFixture(page, 2),
    turns = history();
  fixture.threads[0].turns = turns;
  await page.goto("/?mode=session");
  await page
    .locator(".session-codex-composer [contenteditable=true]")
    .first()
    .waitFor({ timeout: 60000 });
  await seedSessionUx(page, 2);
  await configure(page, turns.slice(-5), "dark");
  const searchCalls: any[] = [],
    historyCalls: any[] = [];
  await page.route("**/api/**/thread/search-occurrences", async (route) => {
    searchCalls.push(route.request().postDataJSON());
    await route.fulfill({
      json: {
        data: [
          {
            turnId: "turn-0",
            itemId: "user-0",
            snippet: "stable target café 中文",
            snippetMatchRange: { start: 0, end: 13 },
            turnCursor: "actual-inclusive-native-cursor",
          },
        ],
        nextCursor: null,
      },
    });
  });
  await page.route("**/api/**/thread/turns/list**", async (route) => {
    const body = route.request().postDataJSON();
    if (body.cursor !== "actual-inclusive-native-cursor")
      return route.fallback();
    historyCalls.push(body);
    await route.fulfill({ json: { data: [turns[0]], nextCursor: null } });
  });
  await expect(
    page.locator('.codex-native-user[data-owner-turn="turn-0"]'),
  ).toHaveCount(0);
  await menu(page, "查找聊天");
  await page
    .getByRole("textbox", { name: "搜索会话正文" })
    .fill("stable target");
  await expect(page.locator(".codex-thread-search-results mark")).toHaveText(
    "stable target",
  );
  await page.locator(".codex-thread-search-results button").first().click();
  await expect(
    page.locator('.codex-native-user[data-owner-turn="turn-0"]'),
  ).toBeVisible();
  expect(searchCalls).toEqual([
    { threadId: "ux-0", searchTerm: "stable target", limit: 250 },
  ]);
  expect(historyCalls).toEqual([
    {
      threadId: "ux-0",
      cursor: "actual-inclusive-native-cursor",
      limit: 10,
      sortDirection: "desc",
      itemsView: "full",
    },
  ]);
  await expect
    .poll(() =>
      page.evaluate(() =>
        Array.from(
          (CSS as any).highlights.get("codex-thread-search-active") ?? [],
        ).map((range: Range) => range.toString()),
      ),
    )
    .toEqual(["stable target"]);
  const targetBox = await page
    .locator('.codex-native-user[data-owner-turn="turn-0"]')
    .boundingBox();
  const searchBox = await page.locator(".codex-thread-search").boundingBox();
  expect(targetBox!.y).toBeGreaterThanOrEqual(searchBox!.y + searchBox!.height);
  await expect(
    page.locator(".session-codex-composer [contenteditable=true]").first(),
  ).toContainText("Detached draft stays intact");
  await page.screenshot({
    path: info.outputPath(
      "native-search-readonly-real-cursor-virtual-highlight.png",
    ),
    fullPage: true,
  });
  expect(
    fixture.calls.filter((call) =>
      /\/(?:turn\/start|thread\/resume|followups\/submit)$/.test(call.path),
    ),
  ).toEqual([]);
});

test("a newer native user turn keeps the earlier independent edit buffer reachable without sending or changing the detached draft", async ({
  page,
}, info) => {
  test.setTimeout(90000);
  const fixture = await installSessionUxFixture(page, 1),
    turns = history(2);
  fixture.threads[0].turns = turns;
  await page.goto("/?mode=session");
  await page
    .locator(".session-codex-composer [contenteditable=true]")
    .first()
    .waitFor({ timeout: 60000 });
  await seedSessionUx(page, 1);
  await configure(page, turns, "dark");
  const last = page.locator('.codex-native-user[data-owner-turn="turn-1"]');
  await last.hover();
  await last.getByRole("button", { name: /编辑消息|Edit message/ }).click();
  await page
    .getByRole("textbox", { name: "编辑消息" })
    .fill("Earlier edit remains independently reachable");
  const later = history(3)[2];
  await page.evaluate(async (later) => {
    const path = "/src/session-mode/components/codex/stores/useCodexStore.ts";
    const { useCodexStore } = await import(
      performance
        .getEntriesByType("resource")
        .findLast((e) => new URL(e.name).pathname === path)?.name ?? path
    );
    const incoming = [
      ...later.items.map((item: any) => ({
        method: item.type === "userMessage" ? "item/started" : "item/completed",
        params: { threadId: "ux-0", turnId: later.id, item },
      })),
      { method: "turn/completed", params: { threadId: "ux-0", turn: later } },
    ];
    useCodexStore.setState((state) => ({
      events: {
        ...state.events,
        "ux-0": [...state.events["ux-0"], ...incoming],
      },
    }));
  }, later);
  await expect(
    page.getByRole("textbox", { name: "编辑消息" }),
  ).toHaveCount(0);
  await page.getByText("未完成的消息编辑已保留", { exact: true }).click();
  await expect(page.locator(".codex-thread-edit-recovery pre")).toHaveText(
    "Earlier edit remains independently reachable",
  );
  await expect(
    page.getByRole("button", { name: "复制保留的编辑内容" }),
  ).toBeVisible();
  await expect(
    page.locator(".session-codex-composer [contenteditable=true]").first(),
  ).toContainText("Detached draft stays intact");
  expect(
    fixture.calls.filter((call) =>
      /\/(?:turn\/start|thread\/resume|thread\/rollback|followups\/submit)$/.test(
        call.path,
      ),
    ),
  ).toEqual([]);
  await page.screenshot({
    path: info.outputPath("native-edit-new-turn-preserved-buffer.png"),
    fullPage: true,
  });
});
