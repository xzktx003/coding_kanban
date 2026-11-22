import { mkdirSync } from "node:fs";
import { join } from "node:path";

import { expect, test, type Page } from "@playwright/test";

const screenshotDir =
  process.env.MOBILE_TERMINAL_SCREENSHOT_DIR ??
  join(process.cwd(), ".dev-runtime", "mobile-terminal-screenshots");

test.use({
  hasTouch: true,
  ignoreHTTPSErrors: true,
  viewport: { width: 390, height: 844 },
});

async function shot(page: Page, name: string) {
  mkdirSync(screenshotDir, { recursive: true });
  await expect(page.getByText("Internal Server Error")).toHaveCount(0);
  await page.screenshot({ path: join(screenshotDir, name) });
}

const field = (page: Page) =>
  page.getByRole("textbox", { name: "输入文字或命令" });
const terminal = (page: Page) => page.locator(".mobile-terminal-surface");

test("a real PTY receives shell text and Enter in order and runs the command", async ({
  page,
  request,
}) => {
  const launch = await request.post("/api/agent-launch/pty", {
    data: {
      workspaceId: "default",
      displayName: "Mobile shell E2E",
      agentKind: "shell",
      command: "bash --noprofile --norc -i",
      workingDirectory: process.cwd(),
    },
  });
  expect(launch.ok()).toBeTruthy();
  const { id } = (await launch.json()) as { id: string };

  try {
    const input: string[] = [];
    page.on("request", (request) => {
      if (
        request.method() === "POST" &&
        new URL(request.url()).pathname === `/api/agent-sessions/${id}/stdin`
      ) {
        input.push(request.postDataJSON().input);
      }
    });
    await request.post("/api/agent-sessions/focus", {
      data: { agentSessionId: id },
    });
    await page.goto("/?mode=terminal");
    await expect(terminal(page)).toBeVisible();
    await expect(
      page.getByRole("toolbar", { name: "手机终端快捷键" }),
    ).toHaveCount(0);
    const line = "printf '%s\\n' 'mobile-shell-e2e-proof'";
    await field(page).fill(line);
    await page.getByRole("button", { name: "发送", exact: true }).click();
    await expect(
      terminal(page)
        .locator(".xterm-rows")
        .getByText("mobile-shell-e2e-proof", { exact: true }),
    ).toBeVisible();
    expect(input).toEqual([`\x1b[200~${line}\x1b[201~`, "\r"]);
    await expect(field(page)).toHaveValue("");
    await shot(page, "portrait-terminal.png");

    await page
      .getByRole("button", { name: "打开会话列表", exact: true })
      .click();
    await expect(
      page.getByRole("button", { name: /Mobile shell E2E/ }),
    ).toBeVisible();
    await shot(page, "portrait-sidebar.png");
    await page.keyboard.press("Escape");
    await page.setViewportSize({ width: 672, height: 780 });
    await expect(
      page.getByRole("navigation", { name: "选择终端会话" }),
    ).toBeVisible();
    await shot(page, "foldable-docked.png");
    await page
      .getByRole("button", { name: "收起会话列表", exact: true })
      .click();
    await shot(page, "foldable-full-terminal.png");

    await page.getByRole("button", { name: "更多操作" }).click();
    await page.getByRole("button", { name: "看板", exact: true }).click();
    await expect(
      page.getByRole("heading", { name: "手机工作区" }),
    ).toBeVisible();
    await expect(page.locator(".terminal-view")).toHaveCount(0);
    await page.getByRole("button", { name: "返回终端" }).click();
    await expect(terminal(page).locator(".xterm-rows")).toContainText(
      "mobile-shell-e2e-proof",
    );
  } finally {
    await request.delete(`/api/agent-sessions/${id}`);
  }
});

test("desktop override keeps the desktop app available even on a touch viewport", async ({
  page,
}) => {
  await page.goto("/?mode=terminal&desktop=1");
  await expect(page.locator(".phone-terminal-page")).toHaveCount(0);
  await expect(page.locator(".workbench-terminal")).toBeVisible();
});

test("short landscape fits the accessory row and leaves the real terminal readable", async ({
  page,
  request,
}) => {
  const launch = await request.post("/api/agent-launch/pty", {
    data: {
      workspaceId: "default",
      displayName: "Mobile landscape E2E",
      agentKind: "shell",
      command: "node scripts/mock-terminal-agent.mjs raw",
      workingDirectory: process.cwd(),
    },
  });
  expect(launch.ok()).toBeTruthy();
  const { id } = (await launch.json()) as { id: string };
  try {
    await request.post("/api/agent-sessions/focus", {
      data: { agentSessionId: id },
    });
    await page.setViewportSize({ width: 844, height: 390 });
    await page.goto("/?view=mobile");
    await expect(terminal(page).locator(".xterm-rows")).toContainText(
      "raw-ready",
    );
    await page.getByRole("button", { name: "终端快捷键" }).click();
    await expect(terminal(page).locator(".xterm-rows")).toContainText(
      "raw-ready",
    );
    const toolbar = page.getByRole("toolbar", { name: "手机终端快捷键" });
    await expect(toolbar).toBeVisible();
    const terminalBox = (await terminal(page).boundingBox())!;
    const toolbarBox = (await toolbar.boundingBox())!;
    expect(terminalBox.height).toBeGreaterThan(140);
    expect(terminalBox.y + terminalBox.height).toBeLessThanOrEqual(
      toolbarBox.y,
    );
    for (const button of await toolbar.getByRole("button").all()) {
      const rect = (await button.boundingBox())!;
      expect(rect.height).toBeGreaterThanOrEqual(44);
      expect(rect.x + rect.width).toBeLessThanOrEqual(844);
    }
    await shot(page, "landscape-terminal.png");
  } finally {
    await request.delete(`/api/agent-sessions/${id}`);
  }
});
