import {
  expect,
  test,
  type Page,
  type Route,
  type WebSocketRoute,
} from "@playwright/test";

import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Fastify from "../../apps/server/node_modules/fastify/fastify.js";
import { registerSessionGroupsRoutes } from "../../apps/server/src/routes/session-groups";
import { DEFAULT_TERMINAL_OUTPUT_BACKPRESSURE_LIMITS } from "../../apps/web/src/lib/terminal-output-backpressure";

const sessions = ["alpha", "beta"].map((id) => ({
  id,
  workspaceId: "default",
  sourceType: "local",
  agentKind: "shell",
  displayName: id === "alpha" ? "Shell Alpha" : "Shell Beta",
  connectionState: "online",
  interactionState: "idle",
}));

async function mockTerminals(page: Page, items = sessions) {
  const snapshot = {
    activeAgentSessionId: items[0]?.id ?? null,
    items,
    updatedAt: "2026-11-20T00:00:00Z",
  };
  const writes: Array<{ id: string; input: string }> = [];
  const sockets: Array<{ id: string; socket: WebSocketRoute }> = [];
  await page.route("**/api/**", (route) => route.fulfill({ json: {} }));
  await page.route("**/api/agent-sessions", (route) =>
    route.fulfill({ json: snapshot }),
  );
  await page.route("**/api/session-groups", (route) =>
    route.fulfill({
      json: {
        initialized: true,
        revision: 1,
        sequence: 0,
        groups: [],
        assignments: {},
        collapsedGroupIds: [],
      },
    }),
  );
  const handleWrite = async (route: Route) => {
    const id = new URL(route.request().url()).pathname.split("/")[3];
    writes.push({ id, ...route.request().postDataJSON() });
    await route.fulfill({
      json: items.find((session) => session.id === id) ?? {},
    });
  };
  await page.route("**/api/agent-sessions/*/stdin", handleWrite);
  await page.routeWebSocket("**/ws/**", () => {});
  await page.routeWebSocket("**/ws/agent-sessions", (socket) =>
    socket.send(JSON.stringify({ type: "snapshot", payload: snapshot })),
  );
  await page.routeWebSocket(
    /\/ws\/agent-sessions\/[^/]+\/terminal(?:\?|$)/,
    (socket) => {
      const id = new URL(socket.url()).pathname.split("/")[3];
      sockets.push({ id, socket });
      socket.send(
        Array.from(
          { length: 100 },
          (_, line) => `${id} output line ${line}\r\n`,
        ).join(""),
      );
    },
  );
  return { writes, sockets };
}

const field = (page: Page) =>
  page.getByRole("textbox", { name: "输入文字或命令" });
const picker = (page: Page) =>
  page.getByRole("navigation", { name: "选择终端会话" });
const openSessions = (page: Page) =>
  page.getByRole("button", { name: "打开会话列表", exact: true });
const send = (page: Page) =>
  page.getByRole("button", { name: "发送", exact: true });
const modeSwitch = (page: Page) =>
  page.getByRole("group", { name: "工作模式" });

test.use({
  viewport: { width: 390, height: 844 },
  hasTouch: true,
  isMobile: true,
});

test("switches modes from the phone drawer and restores the terminal target, draft and opener focus", async ({
  page,
}) => {
  await mockTerminals(page);
  await page.addInitScript(() =>
    localStorage.setItem("coding-kanban-workbench-mode-v1", "session"),
  );
  await page.goto("/?view=mobile");
  const terminalMode = page.locator(".workbench-terminal");
  await field(page).fill("mobile mode switch draft");
  await expect(modeSwitch(page)).toHaveCount(0);
  await expect(terminalMode.locator(".xterm-helper-textarea")).toHaveAttribute(
    "tabindex",
    "-1",
  );
  await openSessions(page).click();
  const drawer = page.getByRole("dialog", { name: "会话" });
  const drawerModes = drawer.getByRole("group", { name: "工作模式" });
  await expect(drawerModes).toBeVisible();
  await expect(
    drawerModes.getByRole("button", { name: "终端", exact: true }),
  ).toHaveAttribute("aria-pressed", "true");
  await expect(drawerModes.getByRole("button")).toHaveText(["会话", "终端"]);
  await drawerModes.getByRole("button", { name: "会话", exact: true }).click();
  const sessionMode = page.locator(".workbench-shell > .session-mode");
  await expect(sessionMode).toBeVisible();
  await expect(terminalMode).toBeHidden();
  await expect(terminalMode.locator(".xterm")).toHaveCount(0);
  await expect(page.locator("body")).not.toHaveClass(/mobile-terminal-route/);
  await sessionMode
    .getByRole("group", { name: "工作模式" })
    .getByRole("button", { name: "终端", exact: true })
    .click();
  await expect(terminalMode).toBeVisible();
  await expect(field(page)).toHaveValue("mobile mode switch draft");
  await expect(page.locator(".xterm-rows")).toContainText(
    "alpha output line 99",
  );
  await expect(drawer).toHaveCount(0);
  await expect(modeSwitch(page)).toHaveCount(0);
  await expect(openSessions(page)).toBeFocused();
});

test("phone groups support search, create, rename, move and explicit delete across devices", async ({
  page,
  browser,
  baseURL,
}) => {
  const { writes, sockets } = await mockTerminals(page);
  const directory = await mkdtemp(join(tmpdir(), "mobile-groups-e2e-"));
  const store = Fastify();
  registerSessionGroupsRoutes(store, { file: join(directory, "groups.json") });
  const mountGroupRoutes = (device: Page) =>
    device.route("**/api/session-groups", async (route) => {
      const request = route.request();
      const response = await store.inject({
        path: "/api/session-groups",
        method: request.method() as "GET" | "POST",
        ...(request.method() === "POST" && { payload: request.postDataJSON() }),
      });
      await route.fulfill({
        status: response.statusCode,
        json: response.json(),
      });
    });
  const stored = async () => (await store.inject("/api/session-groups")).json();
  try {
    const seed = await store.inject({
      method: "POST",
      path: "/api/session-groups",
      payload: {
        clientId: "mobile_fixture_seed",
        operations: [],
        seed: {
          groups: [{ id: "work", name: "开发工作" }],
          assignments: { "session:alpha": "work" },
          collapsedGroupIds: [],
        },
      },
    });
    expect(seed.statusCode).toBe(200);
    await mountGroupRoutes(page);
    await page.goto("/?view=mobile");
    await expect(field(page)).toBeVisible();
    await openSessions(page).click();
    const drawer = page.getByRole("dialog", { name: "会话" });
    const group = drawer.getByRole("button", { name: /^开发工作/ });
    await expect(group).toHaveAttribute("aria-expanded", "true");
    await group.click();
    await expect(group).toHaveAttribute("aria-expanded", "false");
    await expect
      .poll(async () => (await stored()).collapsedGroupIds)
      .toContain("kanban:mobile-terminal:work");
    const entries = drawer.locator(".phone-terminal-session-entry");
    await expect(entries.filter({ hasText: "Shell Alpha" })).toBeHidden();
    await drawer.getByRole("searchbox", { name: "搜索终端会话" }).fill("Alpha");
    await expect(entries.filter({ hasText: "Shell Alpha" })).toBeVisible();
    await expect(entries.filter({ hasText: "Shell Beta" })).toBeHidden();

    await drawer.getByRole("button", { name: "新建分组" }).click();
    await drawer.getByRole("textbox", { name: "分组名称" }).fill("开发工作");
    await drawer.getByRole("button", { name: "保存分组" }).click();
    await expect(drawer.getByRole("alert")).toContainText("分组名称已存在");
    await drawer.getByRole("textbox", { name: "分组名称" }).fill("验收分组");
    await drawer.getByRole("button", { name: "保存分组" }).click();
    await expect(
      drawer.getByRole("region", { name: "验收分组" }),
    ).toBeVisible();

    await drawer.getByRole("button", { name: "管理 验收分组 分组" }).click();
    await drawer.getByRole("button", { name: "重命名" }).click();
    await drawer.getByRole("textbox", { name: "分组名称" }).fill("移动验收");
    await drawer.getByRole("button", { name: "保存分组" }).click();
    await drawer
      .getByRole("button", { name: "将 Shell Beta 移到分组" })
      .click();
    await drawer
      .getByRole("combobox", { name: "目标分组" })
      .selectOption({ label: "移动验收" });
    await drawer.getByRole("button", { name: "移动会话" }).click();
    const newGroup = drawer.getByRole("region", { name: "移动验收" });
    await expect(
      newGroup.getByRole("button", { name: /^Shell Beta/ }),
    ).toBeVisible();
    await expect
      .poll(async () => {
        const state = await stored();
        return state.groups.find(
          (group: { id: string }) =>
            group.id === state.assignments["session:beta"],
        )?.name;
      })
      .toBe("移动验收");

    await drawer.getByRole("button", { name: "管理 移动验收 分组" }).click();
    await drawer.getByRole("button", { name: "删除分组", exact: true }).click();
    await page.keyboard.press("Escape");
    await expect(newGroup).toBeVisible();
    expect(writes).toHaveLength(0);
    expect(sockets).toHaveLength(1);
    await page.close();

    const device = await browser.newContext({
      baseURL,
      isMobile: true,
      hasTouch: true,
      ignoreHTTPSErrors: true,
      viewport: { width: 390, height: 844 },
    });
    try {
      const freshPage = await device.newPage();
      await mockTerminals(freshPage);
      await mountGroupRoutes(freshPage);
      await freshPage.goto("/?view=mobile");
      await openSessions(freshPage).click();
      const freshDrawer = freshPage.getByRole("dialog", { name: "会话" });
      const freshGroup = freshDrawer.getByRole("region", { name: "移动验收" });
      await expect(
        freshGroup.getByRole("button", { name: /^Shell Beta/ }),
      ).toBeVisible();
      await freshDrawer
        .getByRole("button", { name: "管理 移动验收 分组" })
        .click();
      await freshDrawer
        .getByRole("button", { name: "删除分组", exact: true })
        .click();
      await freshDrawer.getByRole("button", { name: "确认删除分组" }).click();
      await expect(freshGroup).toHaveCount(0);
      await expect(
        freshDrawer
          .getByRole("region", { name: "未分组" })
          .getByRole("button", { name: /^Shell Beta/ }),
      ).toBeVisible();
      await expect
        .poll(async () => (await stored()).assignments["session:beta"] ?? null)
        .toBeNull();
    } finally {
      await device.close();
    }
  } finally {
    await store.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test("both old bookmarks and the bare mobile route load a single terminal", async ({
  page,
}) => {
  const { sockets } = await mockTerminals(page);
  for (const url of [
    "/?view=mobile",
    "/m?layout=wide",
    "/?layout=wide",
    "/?layout=narrow",
    "/?view=mobile&layout=narrow",
  ]) {
    await page.goto(url);
    await expect(field(page)).toBeVisible({ timeout: 4000 });
    await expect(page.locator(".xterm-rows")).toContainText(
      "alpha output line 99",
    );
    await expect(picker(page)).toHaveCount(0);
    await expect(
      page.getByRole("toolbar", { name: "手机终端快捷键" }),
    ).toHaveCount(0);
    await expect(openSessions(page)).toBeVisible();
    const frameColor = await page.locator(".mobile-terminal-frame").evaluate(
      (element) => getComputedStyle(element).backgroundColor,
    );
    await expect(page.locator(".xterm-viewport")).toHaveCSS(
      "background-color",
      frameColor,
    );
  }
  expect([...new Set(sockets.map(({ id }) => id))]).toEqual(["alpha"]);
});

test("touch can read an observed tmux preview without acquiring control or writing mouse bytes", async ({
  page,
}) => {
  const observed = {
    ...sessions[0],
    sourceType: "remote-tmux-discovered",
    controlMode: "observe",
    transportRef: { runtimeId: "tmux:fixture", tmuxSession: "fixture" },
  };
  const { writes } = await mockTerminals(page, [observed]);
  const unwanted: string[] = [];
  page.on("request", (request) => {
    if (
      request.method() !== "GET" &&
      /\/pointer$|\/takeover$/.test(request.url())
    ) {
      unwanted.push(request.url());
    }
  });
  await page.goto("/?view=mobile");
  await expect(page.locator(".xterm-rows")).toContainText(
    "alpha output line 99",
  );
  await expect(
    page.getByRole("button", { name: "通过触控操作 tmux" }),
  ).toHaveCount(0);
  await expect(send(page)).toBeDisabled();
  await expect(page.getByText("当前终端暂不可写")).toBeVisible();
  await page.locator(".xterm-screen").tap({ position: { x: 25, y: 40 } });
  expect(writes).toHaveLength(0);
  expect(unwanted).toEqual([]);
});

test("uses a modal drawer on a phone and docks it on unfolding, without remounting the terminal", async ({
  page,
}) => {
  const { sockets } = await mockTerminals(page);
  await page.goto("/?view=mobile&layout=narrow");
  await expect(field(page)).toBeVisible({ timeout: 4000 });
  await expect(page.locator(".xterm-rows")).toContainText(
    "alpha output line 99",
  );
  await field(page).fill("Alpha 的草稿");
  await page
    .locator(".xterm")
    .evaluate((node) => node.setAttribute("data-mount-marker", "first"));
  await openSessions(page).click();
  const drawer = page.getByRole("dialog", { name: "会话" });
  await expect(
    drawer.getByRole("button", { name: /Shell Alpha/ }),
  ).toHaveAttribute("aria-current", "true");
  await page.keyboard.press("Escape");
  await expect(drawer).toHaveCount(0);
  await expect(openSessions(page)).toBeFocused();
  await openSessions(page).click();
  await expect(drawer).toBeVisible();
  await page.mouse.click(377, 100);
  await expect(drawer).toHaveCount(0);
  const connections = sockets.length;

  await page.setViewportSize({ width: 672, height: 780 });
  await expect(picker(page)).toBeVisible();
  await expect(drawer).toHaveCount(0);
  const sidebar = page.getByRole("complementary", { name: "会话" });
  const collapse = sidebar.getByRole("button", {
    name: "收起会话列表",
    exact: true,
  });
  const mainHeader = page.locator(".phone-terminal-chrome");
  const sidebarModes = sidebar.getByRole("group", { name: "工作模式" });
  await expect(sidebarModes).toBeVisible();
  const modeBounds = (await sidebarModes.boundingBox())!;
  const lastModeBounds = (await sidebarModes
    .getByRole("button")
    .last()
    .boundingBox())!;
  expect(
    modeBounds.x + modeBounds.width - lastModeBounds.x - lastModeBounds.width,
  ).toBeLessThan(4);
  await expect(mainHeader.getByRole("group", { name: "工作模式" })).toHaveCount(
    0,
  );
  await expect(collapse).toBeVisible();
  await expect(
    mainHeader.getByRole("button", { name: "更多操作" }),
  ).toBeVisible();
  expect((await mainHeader.boundingBox())!.height).toBeLessThanOrEqual(56);
  const activePane = page.locator(".mobile-terminal-surface");
  await expect
    .poll(async () => (await activePane.boundingBox())?.x)
    .toBeGreaterThanOrEqual(216);
  await expect(page.locator(".xterm[data-mount-marker=first]")).toHaveCount(1);
  expect(sockets.length).toBe(connections);
  await collapse.click();
  await expect(picker(page)).toHaveCount(0);
  await expect(modeSwitch(page)).toHaveCount(0);
  await expect(openSessions(page)).toBeFocused();
  await expect
    .poll(async () => (await activePane.boundingBox())?.x)
    .toBeLessThan(24);
  await page.setViewportSize({ width: 390, height: 844 });
  await page.setViewportSize({ width: 768, height: 850 });
  await expect(openSessions(page)).toBeVisible();
  await expect(picker(page)).toHaveCount(0);
  await openSessions(page).click();
  await expect(picker(page)).toBeVisible();
  await expect(collapse).toBeFocused();
  await expect(field(page)).toHaveValue("Alpha 的草稿");
  await expect(page.locator(".xterm[data-mount-marker=first]")).toHaveCount(1);
  expect(sockets.length).toBe(connections);
});

test("keeps pending sends and persistent drafts bound to the selected terminal", async ({
  page,
}) => {
  const { writes } = await mockTerminals(page);
  let releaseFirstFrame!: () => void;
  const firstFrame = new Promise<void>((resolve) => {
    releaseFirstFrame = resolve;
  });
  await page.route("**/api/agent-sessions/alpha/stdin", async (route) => {
    const { input } = route.request().postDataJSON();
    writes.push({ id: "alpha", input });
    if (input !== "\r") await firstFrame;
    await route.fulfill({ json: sessions[0] });
  });

  await page.goto("/?view=mobile&layout=narrow");
  await expect(field(page)).toBeVisible({ timeout: 4000 });
  await field(page).fill("检查测试");
  await expect(send(page)).toBeEnabled();
  await send(page).click();
  await expect.poll(() => writes.length).toBe(1);
  await openSessions(page).click();
  await picker(page)
    .getByRole("button", { name: /Shell Beta/ })
    .click();
  await expect(picker(page)).toHaveCount(0);
  await expect(field(page)).toHaveValue("");
  await field(page).fill("pwd");
  releaseFirstFrame();
  await expect
    .poll(() => writes)
    .toEqual([
      { id: "alpha", input: "\x1b[200~检查测试\x1b[201~" },
      { id: "alpha", input: "\r" },
    ]);
  await expect(field(page)).toHaveValue("pwd");
  await page.reload();
  await expect(field(page)).toHaveValue("pwd");
  await openSessions(page).click();
  await picker(page)
    .getByRole("button", { name: /Shell Alpha/ })
    .click();
  await expect(field(page)).toHaveValue("");
});

test("keeps the mobile terminal search across drawer and docked sidebar transitions", async ({
  page,
}) => {
  const { writes, sockets } = await mockTerminals(page);
  await page.goto("/?view=mobile");
  await expect(page.locator(".xterm-rows")).toContainText("alpha output line 99");
  const connected = sockets.length;
  const terminal = await page.locator(".xterm").elementHandle();
  await field(page).fill("Alpha 的未发送草稿");
  await openSessions(page).tap();
  const search = picker(page).getByRole("searchbox", { name: "搜索终端会话" });
  const checkFilter = async () => {
    await expect(search).toHaveValue("Beta");
    await expect(picker(page).getByRole("button", { name: /Shell Beta/ })).toBeVisible();
    await expect(picker(page).getByRole("button", { name: /Shell Alpha/ })).toHaveCount(0);
  };
  await search.fill("Beta");
  await checkFilter();

  await page.setViewportSize({ width: 768, height: 850 });
  const sidebar = page.getByRole("complementary", { name: "会话" });
  await expect(sidebar).toBeVisible();
  await checkFilter();
  await sidebar.getByRole("button", { name: "收起会话列表" }).tap();
  await expect(picker(page)).toHaveCount(0);
  await openSessions(page).tap();
  await checkFilter();

  await page.setViewportSize({ width: 390, height: 844 });
  await expect(sidebar).toHaveCount(0);
  await openSessions(page).tap();
  await checkFilter();
  await page.getByRole("button", { name: "关闭会话列表" }).tap();
  await expect(openSessions(page)).toBeFocused();
  await expect(field(page)).toHaveValue("Alpha 的未发送草稿");
  expect(await page.locator(".xterm").evaluate((node, before) => node === before, terminal)).toBe(true);
  expect(sockets).toHaveLength(connected);
  expect(writes).toEqual([]);
});

test("preserves IME composition, sends commands or paste exactly once, and keeps controls in the visible viewport", async ({
  page,
}) => {
  const { writes } = await mockTerminals(page);
  await page.goto("/?view=mobile&layout=narrow");
  await expect(field(page)).toBeVisible({ timeout: 4000 });
  await field(page).fill("查看日志");
  await expect(send(page)).toBeEnabled();
  await field(page).evaluate((node) => {
    node.dispatchEvent(
      new CompositionEvent("compositionstart", { bubbles: true }),
    );
    node.dispatchEvent(
      new KeyboardEvent("keydown", {
        bubbles: true,
        key: "Enter",
        isComposing: true,
        keyCode: 229,
      }),
    );
    node.dispatchEvent(
      new CompositionEvent("compositionend", {
        bubbles: true,
        data: "查看日志",
      }),
    );
  });
  expect(writes).toEqual([]);

  // Simulate a keyboard shrinking only the visual viewport, as on iOS Safari.
  await field(page).focus();
  await page.evaluate(() => {
    const visual = window.visualViewport!;
    Object.defineProperties(visual, {
      height: { configurable: true, get: () => 530 },
      offsetTop: { configurable: true, get: () => 35 },
    });
    visual.dispatchEvent(new Event("resize"));
    visual.dispatchEvent(new Event("scroll"));
  });
  const toolbar = page.getByRole("toolbar", { name: "手机终端快捷键" });
  await expect(toolbar).toHaveCount(1);
  await expect(toolbar).toBeVisible();
  const sendBox = await send(page).boundingBox();
  expect(sendBox!.y + sendBox!.height).toBeLessThanOrEqual(565);
  await field(page).press("Enter");
  await expect
    .poll(() => writes)
    .toEqual([
      { id: "alpha", input: "\x1b[200~查看日志\x1b[201~" },
      { id: "alpha", input: "\r" },
    ]);
  await expect(field(page)).toHaveValue("");

  await field(page).fill("pwd");
  const bar = (await toolbar.boundingBox())!;
  const touch = await page.context().newCDPSession(page);
  const y = Math.round(bar.y + bar.height / 2);
  const start = Math.round(bar.x + bar.width - 24);
  await touch.send("Input.dispatchTouchEvent", {
    type: "touchStart",
    touchPoints: [{ x: start, y }],
  });
  for (let step = 1; step <= 6; step++) {
    await touch.send("Input.dispatchTouchEvent", {
      type: "touchMove",
      touchPoints: [{ x: start - step * 43, y }],
    });
  }
  await touch.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
  await expect.poll(() => toolbar.evaluate((node) => node.scrollLeft)).toBeGreaterThan(100);
  await expect(toolbar.getByRole("button", { name: /tmux 默认用作前缀键/ })).toBeInViewport();
  await expect(field(page)).toBeFocused();
  expect(writes).toHaveLength(2);
  await toolbar.getByRole("button", { name: "仅粘贴" }).click();
  await expect
    .poll(() => writes)
    .toEqual([
      { id: "alpha", input: "\x1b[200~查看日志\x1b[201~" },
      { id: "alpha", input: "\r" },
      { id: "alpha", input: "\x1b[200~pwd\x1b[201~" },
    ]);
});

test("only retries a frame that the gateway explicitly rejected and persists an uncertain receipt", async ({
  page,
}) => {
  const { writes } = await mockTerminals(page);
  let rejectEnter = true;
  let loseReceipt = false;
  await page.route("**/api/agent-sessions/alpha/stdin", async (route) => {
    const { input } = route.request().postDataJSON();
    writes.push({ id: "alpha", input });
    if (loseReceipt) {
      await route.abort("connectionclosed");
    } else if (input === "\r" && rejectEnter) {
      rejectEnter = false;
      await route.fulfill({
        status: 409,
        headers: { "x-terminal-input-rejected": "1" },
        json: { error: "PTY temporarily unavailable" },
      });
    } else {
      await route.fulfill({ json: sessions[0] });
    }
  });
  await page.goto("/?view=mobile");
  await field(page).fill("pwd");
  await send(page).click();
  await expect(page.getByRole("alert")).toContainText("文字已写入，回车未发送");
  await page.getByRole("button", { name: "仅重试回车" }).click();
  await expect(field(page)).toHaveValue("");
  expect(writes.map(({ input }) => input)).toEqual([
    "\x1b[200~pwd\x1b[201~",
    "\r",
    "\r",
  ]);

  loseReceipt = true;
  await field(page).fill("git status");
  await send(page).click();
  await expect(page.getByRole("alert")).toContainText("发送结果待确认");
  await expect(send(page)).toBeDisabled();
  await page.reload();
  await expect(page.getByRole("alert")).toContainText("发送结果待确认");
  await expect(field(page)).toHaveValue("git status");
  expect(writes.map(({ input }) => input)).toEqual([
    "\x1b[200~pwd\x1b[201~",
    "\r",
    "\r",
    "\x1b[200~git status\x1b[201~",
  ]);
  await page.getByRole("button", { name: "标记已处理" }).click();
  await expect(field(page)).toHaveValue("");
});

test("single-key input only retries a confirmed rejection and preserves an uncertain receipt on reload", async ({
  page,
}) => {
  const { writes } = await mockTerminals(page);
  await page.route("**/api/agent-sessions/alpha/stdin", async (route) => {
    const { input } = route.request().postDataJSON();
    writes.push({ id: "alpha", input });
    if (writes.length === 1) {
      await route.fulfill({
        status: 409,
        headers: { "x-terminal-input-rejected": "1" },
        json: { error: "PTY temporarily unavailable" },
      });
    } else if (writes.length === 2) {
      await route.fulfill({ json: sessions[0] });
    } else {
      await route.abort("connectionclosed");
    }
  });
  await page.goto("/?view=mobile");
  const key = page.getByRole("button", { name: "发送单键", exact: true });
  await field(page).fill("q");
  await key.tap();
  await expect(page.getByRole("alert")).toContainText("按键未发送");
  await page.getByRole("button", { name: "重试发送" }).tap();
  await expect(field(page)).toHaveValue("");

  await field(page).fill("j");
  await key.tap();
  await expect(page.getByRole("alert")).toContainText("发送结果待确认");
  await page.reload();
  await expect(page.getByRole("alert")).toContainText("发送结果待确认");
  await expect(field(page)).toHaveValue("j");
  await expect(key).toHaveCount(0);
  expect(writes).toEqual([
    { id: "alpha", input: "q" },
    { id: "alpha", input: "q" },
    { id: "alpha", input: "j" },
  ]);
});

test("retains output and permits editing a draft while a terminal connection is down", async ({
  page,
}) => {
  const { sockets, writes } = await mockTerminals(page);
  let accept = false;
  await page.routeWebSocket(
    /\/ws\/agent-sessions\/alpha\/terminal(?:\?|$)/,
    (socket) => {
      sockets.push({ id: "alpha", socket });
      if (accept || sockets.length === 1) socket.send("initial output\r\n");
    },
  );
  await page.goto("/?view=mobile");
  await expect(page.locator(".xterm-rows")).toContainText("initial output");
  await field(page).fill("status");
  await expect(send(page)).toBeEnabled();
  await sockets[0].socket.close({ code: 1011, reason: "fixture disconnect" });
  await expect(send(page)).toBeDisabled();
  await expect(page.locator(".xterm-rows")).toContainText("initial output");
  await expect(field(page)).toHaveValue("status");
  await field(page).fill("git status --short");
  expect(writes).toHaveLength(0);
  accept = true;
  await expect.poll(() => sockets.length).toBeGreaterThan(1);
  sockets.at(-1)!.socket.send("connection restored\r\n");
  await expect(send(page)).toBeEnabled();
  await expect(field(page)).toHaveValue("git status --short");
});

test("follows output on demand and keeps the history anchor while the layout changes", async ({
  page,
  browserName,
}) => {
  test.skip(browserName !== "chromium", "Requires native touch through CDP");
  const { sockets } = await mockTerminals(page);
  await page.goto("/?view=mobile");
  const rows = page.locator(".xterm-rows");
  await expect(rows).toContainText("alpha output line 99");
  const bottom = page.getByRole("button", { name: "回到底部" });
  await expect(bottom).toHaveCount(0);
  const firstLine = rows.locator(":scope > div").first();
  const liveAnchor = await firstLine.textContent();
  const screen = (await page.locator(".xterm-screen").boundingBox())!;
  const x = Math.round(screen.x + screen.width / 2);
  const y = Math.round(screen.y + screen.height * 0.25);
  const touch = await page.context().newCDPSession(page);
  try {
    await touch.send("Input.dispatchTouchEvent", {
      type: "touchStart",
      touchPoints: [{ x, y }],
    });
    for (const offset of [30, 60, 90, 120, 150]) {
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
  await expect(bottom).toBeVisible();
  await expect(firstLine).not.toHaveText(liveAnchor!);
  const anchor = await firstLine.textContent();
  expect(anchor).toMatch(/alpha output line/);
  sockets.at(-1)!.socket.send("appended while reading\r\n");
  await expect
    .poll(() =>
      page.locator(".terminal-view").evaluate((element) => {
        const view = element as HTMLElement & {
          __xterm: {
            buffer: {
              active: {
                length: number;
                getLine: (
                  index: number,
                ) => { translateToString: () => string } | undefined;
              };
            };
          };
        };
        const buffer = view.__xterm.buffer.active;
        return Array.from(
          { length: Math.min(4, buffer.length) },
          (_, index) =>
            buffer.getLine(buffer.length - 1 - index)?.translateToString() ??
            "",
        ).join("\n");
      }),
    )
    .toContain("appended while reading");
  await expect(firstLine).toHaveText(anchor!);
  await page.setViewportSize({ width: 672, height: 780 });
  await expect(picker(page)).toBeVisible();
  await expect
    .poll(async () =>
      (await rows.locator(":scope > div").allTextContents()).slice(0, 8),
    )
    .toContain(anchor);
  await bottom.tap();
  await expect(bottom).toHaveCount(0);
  await expect(rows).toContainText("appended while reading");
});

test("rebuilding the phone terminal during a swipe never focuses its hidden input", async ({
  page,
  browserName,
}) => {
  test.skip(browserName !== "chromium", "Requires native touch through CDP");
  const tmuxSession = {
    ...sessions[0],
    transportRef: { tmuxSession: "fixture", runtimeId: "pty:fixture" },
  };
  const { sockets } = await mockTerminals(page, [tmuxSession]);
  await page.addInitScript(() => {
    document.addEventListener("focusin", ({ target }) => {
      if (
        target instanceof HTMLElement &&
        target.matches(".xterm-helper-textarea")
      ) {
        document.body.dataset.terminalInputFocused = "true";
      }
    });
  });
  await page.goto("/?view=mobile&mode=terminal");
  const rows = page.locator(".xterm-rows");
  const body = page.locator("body");
  await expect(rows).toContainText("alpha output line 99");
  await expect(rows.locator(".xterm-cursor-underline")).toHaveCount(1);
  await expect.soft(body).not.toHaveAttribute(
    "data-terminal-input-focused",
    "true",
  );
  await body.evaluate((element) =>
    element.removeAttribute("data-terminal-input-focused"),
  );

  const screen = (await page.locator(".xterm-screen").boundingBox())!;
  const composer = field(page);
  const input = (await composer.boundingBox())!;
  const x = Math.round(input.x + input.width / 2);
  const y = Math.round(screen.y + screen.height * 0.7);
  const touch = await page.context().newCDPSession(page);
  try {
    await touch.send("Input.dispatchTouchEvent", {
      type: "touchStart",
      touchPoints: [{ x, y }],
    });
    await touch.send("Input.dispatchTouchEvent", {
      type: "touchMove",
      touchPoints: [{ x, y: y + 32 }],
    });
    const socketCount = sockets.length;
    sockets.at(-1)!.socket.send(
      " ".repeat(DEFAULT_TERMINAL_OUTPUT_BACKPRESSURE_LIMITS.maxPendingChars + 1),
    );
    await expect.poll(() => sockets.length).toBeGreaterThan(socketCount);
    await expect(rows).toContainText("alpha output line 99");
    await touch.send("Input.dispatchTouchEvent", {
      type: "touchMove",
      touchPoints: [{ x, y: Math.round(input.y + input.height / 2) }],
    });
    await touch.send("Input.dispatchTouchEvent", {
      type: "touchEnd",
      touchPoints: [],
    });
  } finally {
    await touch.detach();
  }
  await expect.soft(body).not.toHaveAttribute(
    "data-terminal-input-focused",
    "true",
  );
  await expect(composer).not.toBeFocused();
  await expect(rows.locator(".xterm-cursor-underline")).toHaveCount(1);
  await composer.tap();
  await expect(composer).toBeFocused();
});

test("a phone terminal swipe releases composer focus left behind by a closed keyboard", async ({
  page,
  browserName,
}) => {
  test.skip(browserName !== "chromium", "Requires native touch through CDP");
  const tmuxSession = {
    ...sessions[0],
    transportRef: { tmuxSession: "fixture", runtimeId: "pty:fixture" },
  };
  const { writes } = await mockTerminals(page, [tmuxSession]);
  await page.goto("/?view=mobile&mode=terminal");
  await expect(page.locator(".xterm-rows")).toContainText("alpha output line 99");
  const composer = field(page);
  const phone = page.locator(".phone-terminal-page");
  const touchMode = page.getByRole("button", { name: "通过触控操作 tmux" });
  await expect(touchMode).toHaveAttribute("aria-pressed", "true");
  await composer.tap();
  await composer.fill("未发送的草稿");

  const setKeyboardVisible = (visible: boolean) =>
    page.evaluate((visible) => {
      const viewport = window.visualViewport!;
      Object.defineProperty(viewport, "height", {
        configurable: true,
        value: window.innerHeight - (visible ? 260 : 0),
      });
      viewport.dispatchEvent(new Event("resize"));
    }, visible);
  await setKeyboardVisible(true);
  await expect(phone).toHaveAttribute("data-keyboard-open", "true");

  const touch = await page.context().newCDPSession(page);
  const swipe = async () => {
    const screen = (await page.locator(".xterm-screen").boundingBox())!;
    const x = Math.round(screen.x + screen.width / 2);
    const y = Math.round(screen.y + screen.height / 3);
    await touch.send("Input.dispatchTouchEvent", {
      type: "touchStart",
      touchPoints: [{ x, y }],
    });
    await touch.send("Input.dispatchTouchEvent", {
      type: "touchMove",
      touchPoints: [{ x, y: y + 65 }],
    });
    await touch.send("Input.dispatchTouchEvent", {
      type: "touchEnd",
      touchPoints: [],
    });
  };
  try {
    await swipe();
    await expect(composer).toBeFocused();
    await setKeyboardVisible(false);
    await expect(phone).not.toHaveAttribute("data-keyboard-open", "true");
    await expect(composer).toBeFocused();
    await swipe();
    await expect(composer).not.toBeFocused();
  } finally {
    await touch.detach();
  }
  await expect(composer).toHaveValue("未发送的草稿");
  await expect(touchMode).toHaveAttribute("aria-pressed", "true");
  expect(writes).toEqual([]);
  await composer.tap();
  await expect(composer).toBeFocused();
});

test("puts both terminal and composer beyond a reported hinge and supports empty drawers", async ({
  page,
}) => {
  await mockTerminals(page, []);
  await page.setViewportSize({ width: 810, height: 810 });
  await page.addInitScript(() => {
    Object.defineProperty(window, "viewport", {
      value: {
        segments: [new DOMRect(0, 0, 330, 810), new DOMRect(360, 0, 450, 810)],
      },
    });
  });
  await page.goto("/?view=mobile");
  await expect(picker(page)).toContainText("暂无会话");
  const sidebar = await picker(page).boundingBox();
  const surface = await page.locator(".mobile-terminal-surface").boundingBox();
  expect(sidebar!.x + sidebar!.width).toBeLessThanOrEqual(330);
  expect(surface!.x).toBeGreaterThanOrEqual(360);
  const modes = (await modeSwitch(page).boundingBox())!;
  expect(modes.x + modes.width).toBeLessThanOrEqual(330);
  await expect(field(page)).toBeDisabled();
  await page.getByRole("button", { name: "收起会话列表", exact: true }).click();
  await expect(picker(page)).toHaveCount(0);
  expect((await field(page).boundingBox())!.x).toBeGreaterThanOrEqual(360);
  await openSessions(page).click();
  await expect(picker(page)).toBeVisible();
});

test("copies only the dragged terminal selection and sends explicit terminal shortcuts", async ({
  page,
}) => {
  const { writes } = await mockTerminals(page);
  await page.addInitScript(() => {
    Object.defineProperty(navigator, "clipboard", {
      value: {
        writeText: async (text: string) => {
          document.body.dataset.copiedTerminalText = text;
        },
      },
    });
  });
  await page.goto("/?view=mobile");
  await expect(page.locator(".xterm-rows")).toContainText(
    "alpha output line 99",
  );
  await page.getByRole("button", { name: "终端快捷键" }).click();
  const keys = page.getByRole("toolbar", { name: "手机终端快捷键" });
  await keys.getByRole("button", { name: "中断当前输出或命令" }).click();
  await expect.poll(() => writes.map(({ input }) => input)).toEqual(["\x03"]);
  await expect(page.getByRole("dialog", { name: "更多按键" })).toHaveCount(0);
  await keys.getByRole("button", { name: /tmux 默认用作前缀键/ }).click();
  await expect
    .poll(() => writes.map(({ input }) => input))
    .toEqual(["\x03", "\x02"]);
  await keys.getByRole("button", { name: "选择并复制" }).click();
  const copy = page.getByRole("group", { name: "选择并复制终端文本" });
  await expect(
    copy.getByRole("button", { name: "复制", exact: true }),
  ).toBeDisabled();
  const screen = (await page.locator(".xterm-screen").boundingBox())!;
  const cell = await page.locator(".terminal-view").evaluate((element) => {
    const term = (
      element as HTMLElement & { __xterm: { cols: number; rows: number } }
    ).__xterm;
    return { cols: term.cols, rows: term.rows };
  });
  const charWidth = screen.width / cell.cols;
  const firstRow = screen.y + screen.height / cell.rows / 2;
  await page.mouse.move(screen.x + charWidth / 2, firstRow);
  await page.mouse.down();
  await page.mouse.move(screen.x + charWidth * 4.5, firstRow, { steps: 4 });
  await page.mouse.up();
  await copy.getByRole("button", { name: "复制", exact: true }).click();
  await expect(page.locator("body")).toHaveAttribute(
    "data-copied-terminal-text",
    "alpha",
  );
  await expect(copy).toHaveCount(0);
});

test("shows autosized keys across a keyboard that resizes the layout viewport", async ({
  page,
}) => {
  await mockTerminals(page);
  await page.goto("/?view=mobile");
  await field(page).fill("pwd");
  await page.setViewportSize({ width: 390, height: 520 });
  const keys = page.getByRole("toolbar", { name: "手机终端快捷键" });
  await expect(keys).toBeVisible();
  await expect(keys).toHaveCount(1);
  expect(
    (await send(page).boundingBox())!.y +
      (await send(page).boundingBox())!.height,
  ).toBeLessThanOrEqual(520);
  await page.setViewportSize({ width: 390, height: 844 });
  await expect(keys).toHaveCount(0);
  await expect(field(page)).toHaveValue("pwd");

  await page.setViewportSize({ width: 390, height: 520 });
  await expect(keys).toBeVisible();
  await page.getByRole("button", { name: "终端快捷键" }).click();
  await expect(keys).toHaveCount(0);
  await expect(field(page)).toBeFocused();
  await page.setViewportSize({ width: 390, height: 844 });
  await expect(
    page.locator(".phone-terminal-page[data-keyboard-open]"),
  ).toHaveCount(0);
  await page.setViewportSize({ width: 390, height: 520 });
  await expect(keys).toBeVisible();
});

test("keeps multiple output rows and the send action above a short landscape keyboard", async ({
  page,
}) => {
  await mockTerminals(page);
  await page.setViewportSize({ width: 844, height: 390 });
  await page.goto("/?view=mobile");
  const sessionContext = page.locator(".phone-terminal-context");
  await expect(sessionContext).toBeVisible();
  await field(page).fill("pwd");
  await page.evaluate(() => {
    const viewport = window.visualViewport!;
    Object.defineProperty(viewport, "height", {
      configurable: true,
      get: () => 220,
    });
    viewport.dispatchEvent(new Event("resize"));
  });
  await expect(
    page.getByRole("toolbar", { name: "手机终端快捷键" }),
  ).toBeVisible();
  await expect
    .poll(
      async () =>
        (await page.locator(".mobile-terminal-surface").boundingBox())
          ?.height ?? 0,
    )
    .toBeGreaterThanOrEqual(54);
  const button = (await send(page).boundingBox())!;
  expect(button.y + button.height).toBeLessThanOrEqual(220);
  await expect(page.getByRole("group", { name: "工作模式" })).toBeVisible();
  await expect(sessionContext).toBeVisible();
  await page.evaluate(() => {
    const viewport = window.visualViewport!;
    Reflect.deleteProperty(viewport, "height");
    viewport.dispatchEvent(new Event("resize"));
  });
  await expect(sessionContext).toBeVisible();
  await expect(field(page)).toHaveValue("pwd");
});

test("a multiline draft leaves readable output above a short landscape keyboard", async ({
  page,
}, info) => {
  const { writes, sockets } = await mockTerminals(page);
  await page.setViewportSize({ width: 844, height: 390 });
  await page.goto("/?view=mobile");
  await expect(page.locator(".xterm-rows")).toContainText("alpha output line 99");
  const connected = sockets.length;
  const text = ["待核对的第一行", "待核对的第二行", "待核对的第三行", "待核对的第四行"].join("\n");
  const input = field(page);
  const surface = page.locator(".mobile-terminal-surface");
  await input.fill(text);
  const normalHeight = (await input.boundingBox())!.height;
  expect(normalHeight).toBeGreaterThan(66);
  await page.evaluate(() => {
    const viewport = window.visualViewport!;
    Object.defineProperty(viewport, "height", { configurable: true, get: () => 220 });
    viewport.dispatchEvent(new Event("resize"));
  });
  await expect(page.getByRole("toolbar", { name: "手机终端快捷键" })).toBeVisible();
  await info.attach("short-keyboard-layout", {
    body: JSON.stringify({
      output: await surface.boundingBox(),
      input: await input.boundingBox(),
      send: await send(page).boundingBox(),
    }),
    contentType: "application/json",
  });
  await expect.poll(async () => (await surface.boundingBox())?.height ?? 0)
    .toBeGreaterThanOrEqual(54);
  const sendBox = (await send(page).boundingBox())!;
  expect(sendBox.y + sendBox.height).toBeLessThanOrEqual(220);
  expect(await input.evaluate((element) => element.scrollHeight > element.clientHeight)).toBe(true);
  await expect(input).toBeFocused();
  await expect(input).toHaveValue(text);

  await page.evaluate(() => {
    const viewport = window.visualViewport!;
    Reflect.deleteProperty(viewport, "height");
    viewport.dispatchEvent(new Event("resize"));
  });
  await expect.poll(async () => (await input.boundingBox())?.height ?? 0).toBe(normalHeight);
  await expect(input).toHaveValue(text);
  expect(sockets).toHaveLength(connected);
  expect(writes).toEqual([]);
});
