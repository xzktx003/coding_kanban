import { expect, test, type Page } from "@playwright/test";
import { installSessionUxFixture } from "./session-ux-fixture";

const sessionRoot = (page: Page) => page.locator(".session-mode");
const sessionNavigation = (page: Page) =>
  page.getByRole("navigation", { name: "会话工作台导航" });

async function startSession(page: Page) {
  await installSessionUxFixture(page, 1);
  await page.goto("/?mode=session", { waitUntil: "domcontentloaded" });
  await expect(sessionNavigation(page)).toBeVisible();
}

async function toggleMobileTheme(page: Page, label: string) {
  const navigation = sessionNavigation(page);
  await navigation.getByRole("button", { name: "更多功能" }).click();
  await page.getByRole("menuitem", { name: label, exact: true }).click();
}

test("reopens in the saved colors from the first session screen on independent devices", async ({
  page,
  browser,
  baseURL,
}) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  const phoneContext = await browser.newContext({
    baseURL,
    viewport: { width: 390, height: 844 },
    isMobile: true,
    hasTouch: true,
  });
  try {
    const phone = await phoneContext.newPage();
    await startSession(page);
    await sessionNavigation(page)
      .getByRole("button", { name: "切换为浅色模式" })
      .click();
    await expect(sessionRoot(page)).toHaveCSS("color-scheme", "light");

    await startSession(phone);
    await expect(sessionRoot(phone)).toHaveCSS("color-scheme", "dark");
    await toggleMobileTheme(phone, "切换为浅色模式");
    await expect(sessionRoot(phone)).toHaveCSS("color-scheme", "light");
    await toggleMobileTheme(phone, "切换为深色模式");
    await expect(sessionRoot(phone)).toHaveCSS("color-scheme", "dark");
    await expect(sessionRoot(page)).toHaveCSS("color-scheme", "light");

    const desktopContext = page.context();
    await page.close();
    const reopened = await desktopContext.newPage();
    await installSessionUxFixture(reopened, 1);
    let release!: () => void;
    const workbenchDelay = new Promise<void>((resolve) => (release = resolve));
    await reopened.route(
      /\/src\/session-mode\/SessionWorkbench\.tsx(?:\?|$)/,
      async (route) => {
        await workbenchDelay;
        await route.continue();
      },
    );
    try {
      await reopened.goto("/?mode=session", { waitUntil: "commit" });
      await expect(
        reopened.getByRole("status").filter({ hasText: "正在加载会话工作台" }),
      ).toBeVisible();
      await expect(sessionRoot(reopened)).toHaveCSS("color-scheme", "light");
      await expect(sessionRoot(reopened)).toHaveCSS(
        "background-color",
        "rgb(255, 255, 255)",
      );
    } finally {
      release();
    }
    await expect(sessionNavigation(reopened)).toBeVisible();
    await expect(sessionRoot(reopened)).toHaveCSS("color-scheme", "light");
    await phone.reload({ waitUntil: "domcontentloaded" });
    await expect(sessionNavigation(phone)).toBeVisible();
    await expect(sessionRoot(phone)).toHaveCSS("color-scheme", "dark");
  } finally {
    await phoneContext.close();
  }
});

test("changing an accent in another tab preserves the latest color mode", async ({
  page,
  context,
}) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await startSession(page);
  const other = await context.newPage();
  await other.setViewportSize({ width: 1440, height: 900 });
  await installSessionUxFixture(other, 1);
  await other.goto("/?mode=session&view=settings", {
    waitUntil: "domcontentloaded",
  });
  const blue = other.getByRole("button", {
    name: "Use Blue accent color",
    exact: true,
  });
  await expect(blue).toBeVisible();

  await sessionNavigation(page)
    .getByRole("button", { name: "切换为浅色模式" })
    .click();
  await blue.click();

  await page.reload({ waitUntil: "domcontentloaded" });
  await expect(sessionNavigation(page)).toBeVisible();
  await expect(sessionRoot(page)).toHaveCSS("color-scheme", "light");
  await expect(sessionRoot(page)).toHaveClass(/\baccent-blue\b/);
  await expect(sessionRoot(other)).toHaveCSS("color-scheme", "light");
});
