import { expect, test, type Locator, type Page } from "@playwright/test";
import { installSessionUxFixture, seedSessionUx } from "./session-ux-fixture";

const longLine = `const value = "${"UnbrokenCode".repeat(40)}";`;
const patch = [
  "--- a/preview.ts",
  "+++ b/preview.ts",
  "@@ -81,51 +81,51 @@",
  '-const value = "before";',
  `+${longLine}`,
  ...Array.from({ length: 50 }, (_, index) => ` // context ${index + 1}`),
  "",
].join("\n");

async function openConversation(
  page: Page,
  mobile: boolean,
  options: { multiple?: boolean; unifiedDiff?: string } = {},
) {
  const fixture = await installSessionUxFixture(page);
  const thread = fixture.threads[0];
  const changes = [
    {
      path: `${thread.cwd}/preview.ts`,
      kind: { type: "update", move_path: null },
      diff: options.unifiedDiff ?? patch,
    },
  ];
  if (options.multiple) {
    changes.push({
      path: `${thread.cwd}/other.ts`,
      kind: { type: "update", move_path: null },
      diff: "@@ -1 +1 @@\n-previous\n+another file\n",
    });
  }
  Object.assign(thread, {
    turns: [
      {
        id: "preview-turn",
        status: "completed",
        items: [
          {
            type: "fileChange",
            id: "preview-item",
            status: "completed",
            changes,
          },
        ],
      },
    ],
  });
  await page.goto("/?mode=session", { waitUntil: "domcontentloaded" });
  await seedSessionUx(page);
  const row = page.locator(".session-nav-row").filter({ hasText: "中文会话 0 " });
  if (mobile) {
    await page.getByRole("button", { name: "展开项目列表", exact: true }).tap();
    await row.tap();
  } else {
    await row.click();
  }
  await expect(page.locator(".session-codex-composer")).toHaveAttribute(
    "data-owner-thread",
    thread.id,
  );
  return fixture;
}

async function expectWrappedLine(code: Locator) {
  await expect(code).toHaveText(longLine);
  await expect.poll(() =>
    code.evaluate((element) => ({
      wrapped:
        element.clientHeight > 2 * parseFloat(getComputedStyle(element).lineHeight),
      fits: element.scrollWidth <= element.clientWidth + 1,
    })),
  ).toEqual({ wrapped: true, fits: true });
}

for (const width of [1440, 393]) {
  test.describe(`file preview at ${width}px`, () => {
    const mobile = width === 393;
    test.use({ viewport: { width, height: 844 }, hasTouch: mobile, isMobile: mobile });

    test("explicit preview supports keyboard actions, wrapped reading and return to the transcript", async ({
      page,
    }) => {
      const fixture = await openConversation(page, mobile, { multiple: mobile });
      const opener = page.getByRole("button", {
        name: "预览 preview.ts Diff",
        exact: true,
      });
      await opener.scrollIntoViewIfNeeded();
      const transcript = page
        .locator('[data-codex-transcript-shell="ux-0"]')
        .getByRole("region", { name: "对话", exact: true });
      const readingPosition = await transcript.evaluate((element) => element.scrollTop);
      if (mobile) await opener.tap();
      else await opener.press("Enter");

      const preview = page.locator(".codex-file-preview:visible");
      const copy = preview.getByRole("button", { name: "Copy", exact: true });
      await expect(copy).toBeVisible();
      await expect(copy).toBeFocused();
      await expect(opener).toHaveAttribute("aria-expanded", "true");
      await expectWrappedLine(preview.locator('[data-new-line="81"] code'));

      const menuButton = preview.getByRole("button", {
        name: "预览文件操作",
        exact: true,
      });
      await page.keyboard.press("Tab");
      await expect(menuButton).toBeFocused();
      await page.keyboard.press("Enter");
      await expect(page.getByRole("menuitem", { name: "关闭自动换行" })).toBeVisible();
      await page.keyboard.press("Escape");
      await expect(menuButton).toBeFocused();
      await expect(preview).toBeVisible();

      const body = preview.getByRole("region", { name: "Diff 正文", exact: true });
      await menuButton.press("Enter");
      await page.getByRole("menuitem", { name: "关闭自动换行" }).click();
      await expect.poll(() => body.evaluate((element) => element.scrollWidth - element.clientWidth)).toBeGreaterThan(100);
      await menuButton.press("Enter");
      await page.getByRole("menuitem", { name: "自动换行", exact: true }).click();
      await expectWrappedLine(preview.locator('[data-new-line="81"] code'));
      await body.press("PageDown");
      await expect.poll(() => body.evaluate((element) => element.scrollTop)).toBeGreaterThan(20);
      if (mobile) {
        await preview.getByRole("button", { name: "关闭 Diff 预览" }).tap();
      } else {
        await page.keyboard.press("Escape");
      }
      await expect(preview).toHaveCount(0);
      await expect(opener).toBeFocused();
      await expect(opener).toHaveAttribute("aria-expanded", "false");
      expect(await transcript.evaluate((element) => element.scrollTop)).toBeCloseTo(readingPosition, 0);
      expect(fixture.calls.filter(({ path }) => /\/saved-patches\/apply$|\/turn\/(start|interrupt)$/.test(path))).toEqual([]);
    });

    test("saved review wraps long lines in unified and side-by-side views", async ({
      page,
    }) => {
      await openConversation(page, mobile);
      await page.getByRole("button", { name: "查看变更", exact: true }).click();
      const review = page.getByRole("region", { name: "保存的轮次变更" });
      const actions = review.getByRole("button", { name: "文件操作", exact: true });
      await actions.click();
      await page.getByRole("menuitem", { name: "自动换行", exact: true }).click();
      const code = review.locator('[data-new-line="81"] code');
      await expectWrappedLine(code);
      await review.getByRole("button", { name: "并排视图", exact: true }).click();
      await expectWrappedLine(review.locator('[data-diff-side="new"] [data-new-line="81"] code'));
    });
  });
}

test.describe("long preview in a short touch viewport", () => {
  test.use({ viewport: { width: 393, height: 844 }, hasTouch: true, isMobile: true });

  test("the preview scrolls one bounded list and keeps its close control visible", async ({
    page,
  }, info) => {
    const count = 1_350;
    const unifiedDiff = [
      "--- a/preview.ts",
      "+++ b/preview.ts",
      `@@ -0,0 +1,${count} @@`,
      ...Array.from({ length: count }, (_, index) => `+line ${index + 1}`),
      "",
    ].join("\n");
    await openConversation(page, true, { unifiedDiff });
    const opener = page.getByRole("button", { name: "预览 preview.ts Diff", exact: true });
    await opener.tap();
    const preview = page.getByRole("dialog", { name: "preview.ts Diff 预览" });
    const body = preview.getByRole("region", { name: "Diff 正文" });
    const close = preview.getByRole("button", { name: "关闭 Diff 预览" });
    await expect(body).toHaveAttribute("data-diff-virtual", "true");
    await expect.poll(() => body.locator(".codex-diff-line").count()).toBeLessThan(120);
    await page.setViewportSize({ width: 320, height: 414 });
    await expect(close).toBeInViewport({ ratio: 1 });
    const filename = preview.getByText("preview.ts", { exact: true });
    await expect.poll(() => filename.evaluate((element) => element.scrollWidth - element.clientWidth)).toBeLessThanOrEqual(1);
    const target = (await close.boundingBox())!;
    expect(target.width).toBeGreaterThanOrEqual(44);
    expect(target.height).toBeGreaterThanOrEqual(44);
    await body.press("End");
    await expect(body.getByText("line 1350", { exact: true })).toBeInViewport();
    await expect(close).toBeInViewport({ ratio: 1 });
    await preview.screenshot({ path: info.outputPath("short-viewport-diff.png") });
    await body.press("Home");
    await expect(body.getByText("line 1", { exact: true })).toBeInViewport();
    await close.tap();
    await expect(preview).toHaveCount(0);
    await expect(opener).toBeFocused();
  });
});
