import { expect, test, type Page } from "@playwright/test";
import Fastify from "../../apps/server/node_modules/fastify/fastify.js";
import { registerSessionTabsRoutes } from "../../apps/server/src/routes/session-tabs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { installSessionUxFixture } from "./session-ux-fixture";

test("batch closes synchronize while another device keeps its active conversation and draft", async ({
  browser,
}) => {
  test.setTimeout(60000);
  const dir = await mkdtemp(join(tmpdir(), "tabs-batch-sync-"));
  const server = Fastify();
  registerSessionTabsRoutes(server, { file: join(dir, "tabs.json") });
  const contexts = await Promise.all(
    [0, 1].map(() =>
      browser.newContext({
        ignoreHTTPSErrors: true,
        viewport: { width: 1440, height: 900 },
      }),
    ),
  );
  const pages = await Promise.all(contexts.map((context) => context.newPage()));
  const cwd = "/fixture/项目/very-long-project-path-for-ui-regression";
  const cards = [0, 1, 2, 3].map((index) => ({
    kind: "codex",
    id: `ux-${index}`,
    cwd,
  }));
  const calls: Array<Array<{ path: string }>> = [];
  const ids = async () =>
    (await server.inject("/api/session/tabs"))
      .json()
      .cards.map((card: { id: string }) => card.id);
  const local = (page: Page) =>
    page.evaluate(async () => {
      const path = "/src/session-mode/stores/useAgentCenterStore.ts";
      const url =
        performance
          .getEntriesByType("resource")
          .findLast((entry) => new URL(entry.name).pathname === path)?.name ??
        path;
      const { useAgentCenterStore } = await import(/* @vite-ignore */ url);
      const state = useAgentCenterStore.getState();
      return {
        ids: state.cards.map((card: { id: string }) => card.id),
        selected: state.currentAgentCardId,
        detached: state.detachedCard?.id,
        pending: state.pendingTabOperations.length,
      };
    });
  try {
    await server.inject({
      method: "POST",
      url: "/api/session/tabs",
      payload: { clientId: "seed", seed: cards, operations: [] },
    });
    for (const page of pages) {
      const fixture = await installSessionUxFixture(page, 4);
      calls.push(fixture.calls);
      await page.route("**/api/session/tabs", async (route) => {
        const request = route.request();
        const response = await server.inject({
          method: request.method() as "GET" | "POST",
          url: "/api/session/tabs",
          ...(request.method() === "POST"
            ? { payload: request.postDataJSON() }
            : {}),
        });
        await route.fulfill({
          status: response.statusCode,
          contentType: "application/json",
          body: response.body,
        });
      });
      await page.addInitScript((initialCards) => {
        localStorage.setItem(
          "kanban.session.agent-center-store",
          JSON.stringify({
            version: 5,
            state: {
              cards: initialCards,
              currentAgentCardId: "ux-0",
              currentAgentCardKind: "codex",
              cardsViewMode: "solo",
              sharedTabsInitialized: true,
            },
          }),
        );
      }, cards);
      await page.goto("/?mode=session", { waitUntil: "domcontentloaded" });
      await expect(page.locator(".session-tab-strip [role=tab]")).toHaveCount(
        4,
      );
    }
    const [desktop, other] = pages;
    await other.locator('[data-tab-key="codex:ux-3"]').click();
    await expect(
      other.locator('.session-codex-composer[data-owner-thread="ux-3"]'),
    ).toBeVisible();
    const editor = other
      .locator(".session-agent-view [contenteditable=true]")
      .first();
    await editor.fill("另一设备上的草稿");
    await desktop
      .locator('[data-tab-key="codex:ux-1"]')
      .click({ button: "right" });
    await desktop
      .getByRole("menuitem", { name: "关闭其他标签", exact: true })
      .click();
    await expect.poll(ids, { timeout: 15000 }).toEqual(["ux-1"]);
    await expect
      .poll(async () => (await local(desktop)).pending, { timeout: 15000 })
      .toBe(0);
    await expect
      .poll(async () => (await local(other)).ids, { timeout: 15000 })
      .toEqual(["ux-1"]);
    expect(await local(other)).toMatchObject({
      selected: "ux-3",
      detached: "ux-3",
    });
    await expect(editor).toHaveText("另一设备上的草稿");
    expect(
      calls
        .flat()
        .filter((call) =>
          /interrupt|delete|worktree.*remove|disconnect|\/stop/.test(call.path),
        ),
    ).toEqual([]);
  } finally {
    await Promise.all(contexts.map((context) => context.close()));
    await server.close();
    await rm(dir, { recursive: true, force: true });
  }
});
