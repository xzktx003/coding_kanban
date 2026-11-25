import { expect, test } from "@playwright/test";
import { installSessionUxFixture, seedSessionUx } from "./session-ux-fixture";

const transcriptModule =
  /\/src\/session-mode\/components\/codex\/thread\/CodexTranscript\.tsx(?:\?|$)/;

for (const [width, touch] of [
  [1440, false],
  [393, true],
] as const) {
  test.describe(`recovery from a stalled transcript at ${width}px`, () => {
    test.use({
      viewport: { width, height: 860 },
      hasTouch: touch,
      isMobile: touch,
    });

    test("opens the full view in place after a module request stalls", async ({
      page,
    }) => {
      const fixture = await installSessionUxFixture(page, 2);
      for (const thread of fixture.threads) {
        thread.turns = [
          {
            id: `turn-${thread.id}`,
            status: "completed",
            startedAt: 1,
            durationMs: 10,
            items: [
              {
                id: `answer-${thread.id}`,
                type: "agentMessage",
                text: `**缓存正文 ${thread.id}**`,
                phase: "final_answer",
              },
            ],
          },
        ];
      }
      const cards = fixture.threads.map(({ id, cwd }) => ({
        kind: "codex",
        id,
        cwd,
      }));
      await page.route("**/api/session/tabs", (route) =>
        route.fulfill({
          json: { cards, initialized: true, revision: 1, sequence: 0 },
        }),
      );
      await page.addInitScript((cards) => {
        localStorage.setItem(
          "kanban.session.agent-center-store",
          JSON.stringify({
            version: 5,
            state: {
              cards,
              currentAgentCardId: "ux-0",
              currentAgentCardKind: "codex",
              cardsViewMode: "solo",
              sharedTabsInitialized: true,
            },
          }),
        );
        localStorage.setItem(
          "kanban.session.layout-storage",
          JSON.stringify({
            version: 0,
            state: {
              view: "agent",
              isSidebarOpen: false,
              isRightPanelOpen: false,
            },
          }),
        );
      }, cards);
      const requests: string[] = [];
      let release!: () => void;
      const held = new Promise<void>((resolve) => {
        release = resolve;
      });
      await page.route(transcriptModule, async (route) => {
        requests.push(route.request().url());
        if (requests.length === 1) {
          await held;
          await route.abort().catch(() => {});
        } else {
          await route.continue();
        }
      });
      try {
        await page.goto("/?mode=session", { waitUntil: "domcontentloaded" });
        const preview = (id: string) =>
          page.locator(`[data-transcript-preparing="${id}"]`);
        await expect(preview("ux-0")).toContainText("缓存正文 ux-0");
        await page.evaluate(() =>
          Reflect.set(window, "transcriptTestDocument", "kept"),
        );
        const originalDraft = page
          .locator(
            '.session-codex-composer[data-owner-thread="ux-0"] [contenteditable=true]',
          )
          .first();
        await originalDraft.fill("原会话未发送的草稿");
        await page
          .locator('[data-tab-key="codex:ux-1"]')
          .click({ position: { x: 20, y: 12 } });
        await expect(preview("ux-1")).toContainText("缓存正文 ux-1");
        const rich = (id: string) =>
          page.locator(`[data-codex-transcript-shell="${id}"] .thread-surface`);
        await expect(rich("ux-1")).toContainText("缓存正文 ux-1", {
          timeout: 12_000,
        });
        await expect(preview("ux-1")).toHaveCount(0);
        release();
        await page
          .locator('[data-tab-key="codex:ux-0"]')
          .click({ position: { x: 20, y: 12 } });
        await expect(rich("ux-0")).toContainText("缓存正文 ux-0");
        await expect(originalDraft).toHaveText("原会话未发送的草稿");
        expect(
          await page.evaluate(() =>
            Reflect.get(window, "transcriptTestDocument"),
          ),
        ).toBe("kept");
        expect(requests).toHaveLength(2);
        expect(new Set(requests).size).toBe(2);
        expect(
          fixture.calls.filter(({ path }) =>
            /\/(?:thread\/(?:start|resume|acquire)|turn\/(?:start|interrupt|steer))$/.test(
              path,
            ),
          ),
        ).toEqual([]);
      } finally {
        release();
      }
    });
  });
}

test("a failed full-transcript module load refreshes the module while preserving the conversation and draft", async ({
  page,
}) => {
  const fixture = await installSessionUxFixture(page, 1);
  fixture.threads[0].turns = [
    {
      id: "cached-turn",
      status: "completed",
      startedAt: 1,
      durationMs: 1,
      error: null,
      items: [
        {
          id: "cached-answer",
          type: "agentMessage",
          text: "近期缓存正文仍可见",
          phase: "final_answer",
        },
      ],
    },
  ];
  let transcriptRequests = 0;
  let allowLoading = false;
  await page.route(transcriptModule, async (route) => {
    transcriptRequests++;
    if (!allowLoading) {
      await route.fulfill({
        status: 503,
        contentType: "application/javascript",
        body: "transcript module temporarily unavailable",
      });
      return;
    }
    await route.continue();
  });

  await page.goto("/?mode=session", { waitUntil: "domcontentloaded" });
  await seedSessionUx(page, 1);
  await page.evaluate(async () => {
    const moduleUrl = (path: string) =>
      performance
        .getEntriesByType("resource")
        .findLast((entry) => new URL(entry.name).pathname === path)?.name ??
      path;
    const { useCodexStore } = await import(
      moduleUrl("/src/session-mode/components/codex/stores/index.ts")
    );
    const { useAgentCenterStore } = await import(
      moduleUrl("/src/session-mode/stores/useAgentCenterStore.ts")
    );
    const threadId = "ux-0";
    useCodexStore.setState({
      events: {
        [threadId]: [
          {
            method: "item/completed",
            params: {
              threadId,
              turnId: "cached-turn",
              item: {
                type: "agentMessage",
                id: "cached-answer",
                text: "近期缓存正文仍可见",
                phase: "final_answer",
                memoryCitation: null,
              },
            },
          },
        ],
      },
      historyLoadedMap: { [threadId]: true },
    });
    useAgentCenterStore.getState().addAgentCard(
      {
        kind: "codex",
        id: threadId,
        cwd: "/fixture/项目/very-long-project-path-for-ui-regression",
        preview: "transcript recovery",
      },
      { activate: true },
    );
  });

  const preparing = page.locator('[data-transcript-preparing="ux-0"]');
  await expect(preparing).toContainText("完整消息视图暂时无法加载");
  await expect(preparing).toContainText("近期缓存正文仍可见");
  await expect(preparing.getByText("查看错误详情")).toBeVisible();
  await expect(preparing.getByRole("button", { name: "刷新页面" })).toHaveCount(
    0,
  );
  const editor = page
    .locator(".session-codex-composer [contenteditable=true]")
    .first();
  await editor.fill("重试期间保留的草稿");

  expect(transcriptRequests).toBe(2);
  allowLoading = true;
  await preparing.getByRole("button", { name: "刷新并重试完整消息" }).click();
  await expect.poll(() => transcriptRequests).toBeGreaterThanOrEqual(3);
  await expect(
    page.locator('[data-codex-transcript-shell="ux-0"] .thread-surface'),
  ).toContainText("近期缓存正文仍可见");
  await expect(page.locator('[data-transcript-preparing="ux-0"]')).toHaveCount(
    0,
  );
  await expect(editor).toHaveText("重试期间保留的草稿");
  expect(
    fixture.calls.filter((call) =>
      /\/(?:thread\/start|turn\/start|turn\/interrupt)$/.test(call.path),
    ),
  ).toEqual([]);
});
