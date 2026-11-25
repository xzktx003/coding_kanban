import { expect, test } from "@playwright/test";
import { installSessionUxFixture } from "./session-ux-fixture";

test("browser tab titles follow the mode in each tab", async ({
  page,
  context,
}) => {
  test.setTimeout(90_000);
  const otherTab = await context.newPage();
  await installSessionUxFixture(page, 0);
  await installSessionUxFixture(otherTab, 0);
  await Promise.all([
    page.goto("/?mode=session"),
    otherTab.goto("/?mode=terminal"),
  ]);
  await expect(page.locator(".workbench-shell")).toHaveAttribute(
    "data-mode", "session",
  );
  await expect(otherTab.locator(".workbench-shell")).toHaveAttribute(
    "data-mode", "terminal",
  );

  const sessionTitle = "会话 · Agent Orchestrator";
  const terminalTitle = "终端 · Agent Orchestrator";
  await expect(page).toHaveTitle(sessionTitle);
  await expect(otherTab).toHaveTitle(terminalTitle);

  await otherTab
    .getByRole("group", { name: "工作模式", exact: true })
    .getByRole("button", { name: "会话", exact: true })
    .click();
  await expect(otherTab).toHaveTitle(sessionTitle);
  await page
    .getByRole("group", { name: "工作模式", exact: true })
    .getByRole("button", { name: "终端", exact: true })
    .click();
  await expect(page).toHaveTitle(terminalTitle);
  await expect(otherTab).toHaveTitle(sessionTitle);

  await Promise.all([page.reload(), otherTab.reload()]);
  await expect(page).toHaveTitle(terminalTitle);
  await expect(otherTab).toHaveTitle(sessionTitle);
});

test("only session and terminal are visible and preserve focus and drafts across widths", async ({
  page,
}) => {
  test.setTimeout(90000);
  await installSessionUxFixture(page, 0);
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));
  await page.goto("/?mode=session");
  // The development module graph can load after DOM ready. Start the composer
  // and mode-interaction checks only once the isolated workbench is mounted.
  await expect(
    page.getByRole("navigation", { name: "会话工作台导航" }),
  ).toBeVisible({ timeout: 30_000 });
  const editor = page.locator(".session-mode [contenteditable=true]").first();
  await expect(editor).toBeVisible();
  await editor.fill("切换模式后保留的草稿");

  for (const width of [1440, 390, 320]) {
    await page.setViewportSize({ width, height: 900 });
    const group = page.getByRole("group", { name: "工作模式", exact: true });
    await expect(group.getByRole("button")).toHaveText(["会话", "终端"]);
    const session = group.getByRole("button", { name: "会话", exact: true });
    const terminal = group.getByRole("button", { name: "终端", exact: true });
    const openSessions = page.getByRole("button", {
      name: "打开会话列表",
      exact: true,
    });
    const checkTerminalSwitch = async () => {
      if (width < 768) {
        await expect(openSessions).toBeFocused();
        await openSessions.click();
      } else {
        await expect(terminal).toBeFocused();
      }
      await expect(group.getByRole("button")).toHaveText(["会话", "终端"]);
      await expect(terminal).toHaveAttribute("aria-pressed", "true");
    };
    await expect(session).toHaveAttribute("aria-pressed", "true");
    await expect(group.getByRole("switch")).toHaveCount(0);
    const geometry = await group.getByRole("button").evaluateAll((buttons) =>
      buttons.map((button) => {
        const rect = button.getBoundingClientRect();
        return {
          y: rect.y,
          width: rect.width,
          height: rect.height,
          fits: button.scrollWidth <= button.clientWidth,
        };
      }),
    );
    for (const button of geometry) {
      expect(Math.abs(button.y - geometry[0].y)).toBeLessThanOrEqual(1);
      expect(button.width).toBeGreaterThanOrEqual(44);
      expect(button.height).toBe(geometry[0].height);
      expect(button.fits).toBe(true);
    }
    await expect(group).toBeInViewport();
    await group.screenshot({
      path: `.dev-runtime/mode-buttons/session-${width}.png`,
    });

    await terminal.click();
    await checkTerminalSwitch();
    await group.screenshot({
      path: `.dev-runtime/mode-buttons/terminal-${width}.png`,
    });
    await terminal.press("Home");
    await expect(session).toBeFocused();
    await session.press("End");
    await checkTerminalSwitch();
    await session.click();
    await expect(session).toBeFocused();
    await expect(editor).toContainText("切换模式后保留的草稿");
    expect(
      await page.evaluate(() => document.documentElement.scrollWidth),
    ).toBeLessThanOrEqual(width);
  }
  await expect(page.locator(".codex-mode, .chatgpt-mode")).toHaveCount(0);
  expect(errors).toEqual([]);
});
