import { expect, test } from "@playwright/test";
import { writeFile } from "node:fs/promises";
import { installSessionUxFixture, seedSessionUx } from "./session-ux-fixture";
import { liveStream } from "./session-sse-fixture";
import { openComposerStatus } from "./session-composer-actions";
for (const [width, ambiguous] of [
  [1440, false],
  [393, false],
  [1440, true],
  [393, true],
] as const)
  test(`accepted steer display provenance survives refresh and matches exact native identity at ${width}px${ambiguous ? " with ambiguous IDs" : ""}`, async ({
    page,
    baseURL,
  }, info) => {
    await page.setViewportSize({ width, height: 852 });
    const fixture = await installSessionUxFixture(page, 1),
      reads: string[] = [],
      errors: string[] = [];
    page.on("pageerror", (error) => errors.push(error.message));
    await page.route(
      "**/api/session/followups/steer-receipts?**",
      async (route) => {
        reads.push(route.request().url());
        expect(route.request().method()).toBe("GET");
        expect(
          new URL(route.request().url()).searchParams.get("expectedScope"),
        ).toBe("ux-fixture-native-scope");
        await route.fulfill({
          json: {
            data: ["one", "two"].map((id) => ({
              sourceId: `operation-${id}`,
              operationId: `operation-${id}`,
              clientId: ambiguous ? "client-one" : `client-${id}`,
              threadId: "ux-0",
              turnId: "original-turn",
              scope: "previous-runtime-scope",
              namespace: "ux-fixture-native-domain",
              createdAt: 1,
              status: "accepted",
              nativeIdentityUnique: !ambiguous,
              text: "Original accepted in-turn supplement",
              images: [],
            })),
            nextCursor: null,
          },
        });
      },
    );
    const stream = await liveStream(page, baseURL!);
    try {
      await page.goto("/?mode=session", { waitUntil: "domcontentloaded" });
      await seedSessionUx(page, 1);
      if (width < 768)
        await page
          .getByRole("button", { name: "展开项目列表", exact: true })
          .click();
      await page
        .getByRole("button", { name: /Agent: Codex 中文会话 0/ })
        .first()
        .click();
      // Steer receipts are provenance records for the composer status sheet.
      // They must never be appended to the transcript as a new historical user turn.
      await expect(
        page.locator('[data-steer-receipt="operation-one"]'),
      ).toHaveCount(0);
      await expect(
        page.getByText("已发送的补充说明", { exact: true }),
      ).toHaveCount(0);
      await openComposerStatus(page);
      const statusSheet = page.getByRole("dialog", {
        name: "输入状态与消息队列",
        exact: true,
      });
      await expect(
        statusSheet.locator('[data-steer-receipt="operation-one"]'),
      ).toBeVisible();
      await expect(
        statusSheet.getByText("已发送的补充说明", { exact: true }),
      ).toHaveCount(2);
      const beforeRefresh = reads.length;
      await page.reload({ waitUntil: "domcontentloaded" });
      await expect(
        page.locator('[data-steer-receipt="operation-one"]'),
      ).toHaveCount(0);
      await openComposerStatus(page);
      const refreshedStatusSheet = page.getByRole("dialog", {
        name: "输入状态与消息队列",
        exact: true,
      });
      await expect(
        refreshedStatusSheet.locator('[data-steer-receipt="operation-one"]'),
      ).toBeVisible();
      expect(reads.length).toBeGreaterThan(beforeRefresh);
      await page.evaluate(async () => {
        const path =
          "/src/session-mode/components/codex/stores/useCodexStore.ts";
        const { useCodexStore } = await import(
          performance
            .getEntriesByType("resource")
            .findLast((entry) => new URL(entry.name).pathname === path)?.name ??
            path
        );
        useCodexStore.setState((state: any) => ({
          events: {
            ...state.events,
            "ux-0": [
              ...(state.events["ux-0"] ?? []),
              {
                method: "item/completed",
                params: {
                  threadId: "ux-0",
                  turnId: "unrelated-turn",
                  item: {
                    type: "userMessage",
                    id: "other-turn-item",
                    clientId: "client-one",
                    content: [
                      {
                        type: "text",
                        text: "Original accepted in-turn supplement",
                        text_elements: [],
                      },
                    ],
                  },
                },
              },
            ],
          },
        }));
      });
      await expect(
        refreshedStatusSheet.locator('[data-steer-receipt="operation-one"]'),
      ).toBeVisible();
      await page.evaluate(async () => {
        const path =
          "/src/session-mode/components/codex/stores/useCodexStore.ts";
        const { useCodexStore } = await import(
          performance
            .getEntriesByType("resource")
            .findLast((entry) => new URL(entry.name).pathname === path)?.name ??
            path
        );
        useCodexStore.setState((state: any) => ({
          events: {
            ...state.events,
            "ux-0": [
              ...(state.events["ux-0"] ?? []),
              {
                method: "item/completed",
                params: {
                  threadId: "ux-0",
                  turnId: "original-turn",
                  item: {
                    type: "userMessage",
                    id: "exact-item",
                    clientId: "client-one",
                    content: [
                      {
                        type: "text",
                        text: "Original accepted in-turn supplement",
                        text_elements: [],
                      },
                    ],
                  },
                },
              },
            ],
          },
        }));
      });
      if (ambiguous)
        await expect(
          refreshedStatusSheet.locator('[data-steer-receipt="operation-one"]'),
        ).toBeVisible();
      else
        await expect(
          refreshedStatusSheet.locator('[data-steer-receipt="operation-one"]'),
        ).toHaveCount(0);
      await expect(
        refreshedStatusSheet.locator('[data-steer-receipt="operation-two"]'),
      ).toBeVisible();
      await refreshedStatusSheet
        .getByRole("button", { name: "关闭面板", exact: true })
        .click();
      await expect(
        page.locator('[data-steer-receipt="operation-two"]'),
      ).toHaveCount(0);
      expect(
        fixture.calls.filter((call) =>
          /followups|turn\/(?:start|steer)|thread\/resume/.test(call.path),
        ),
      ).toEqual([]);
      expect(errors).toEqual([]);
      await page.screenshot({
        path: info.outputPath("steer-exact-native-reconciliation.png"),
      });
      await writeFile(
        info.outputPath("steer-display-proof.json"),
        JSON.stringify(
          {
            width,
            reads,
            oldScopeReceiptRestored: true,
            equalTextKept: true,
            otherTurnKept: true,
            exactNativeIdentityHidden: !ambiguous,
            ambiguousSourceRetained: ambiguous,
            writes: 0,
            boundary:
              "Actual Workbench/browser with isolated readonly receipt HTTP. Official native steer and server persistence have separate owner evidence; these rows are explicitly display provenance.",
          },
          null,
          2,
        ),
      );
    } finally {
      await stream.close();
    }
  });

test("a busy shared status worker does not turn an unstarted receipt read into a timeout", async ({
  page,
  baseURL,
}) => {
  test.setTimeout(90_000);
  const fixture = await installSessionUxFixture(page, 1);
  let receiptReads = 0;
  await page.route(
    "**/api/session/followups/steer-receipts?**",
    async (route) => {
      receiptReads++;
      await route.fulfill({
        json: {
          data: [
            {
              sourceId: "queued-operation",
              operationId: "queued-operation",
              clientId: "queued-client",
              threadId: "ux-0",
              turnId: "original-turn",
              scope: "fixture-old-scope",
              namespace: "ux-fixture-native-domain",
              createdAt: 1,
              status: "accepted",
              nativeIdentityUnique: true,
              text: "Receipt restored after the busy worker",
              images: [],
            },
          ],
          nextCursor: null,
        },
      });
    },
  );
  const stream = await liveStream(page, baseURL!);
  try {
    await page.goto("/?mode=session", { waitUntil: "domcontentloaded" });
    await seedSessionUx(page, 1);
    await page.evaluate(async () => {
      const path = "/src/session-mode/services/sessionReadQueue.ts";
      const { enqueueSessionRead } = await import(
        performance
          .getEntriesByType("resource")
          .findLast((entry) => new URL(entry.name).pathname === path)?.name ??
          path
      );
      let started!: () => void;
      const active = new Promise<void>((resolve) => {
        started = resolve;
      });
      void enqueueSessionRead(
        "status",
        "isolated-steer-busy-worker",
        () =>
          new Promise<void>((resolve) => {
            (window as any).__releaseSteerBusyWorker = resolve;
            started();
          }),
      );
      await active;
    });
    await page
      .getByRole("button", { name: /Agent: Codex 中文会话 0/ })
      .first()
      .click();
    await openComposerStatus(page);
    const statusSheet = page.getByRole("dialog", {
      name: "输入状态与消息队列",
      exact: true,
    });
    await page.waitForTimeout(10_500);
    expect(receiptReads).toBe(0);
    await expect(page.getByText("补充说明读取超时，请重试。")).toHaveCount(0);
    await page.evaluate(() => (window as any).__releaseSteerBusyWorker());
    await expect(
      statusSheet.locator('[data-steer-receipt="queued-operation"]'),
    ).toBeVisible({ timeout: 20_000 });
    expect(receiptReads).toBe(1);
    expect(
      fixture.calls.filter((call) =>
        /turn\/(?:start|steer)|thread\/resume/.test(call.path),
      ),
    ).toEqual([]);
  } finally {
    await page
      .evaluate(() => (window as any).__releaseSteerBusyWorker?.())
      .catch(() => {});
    await stream.close();
  }
});
