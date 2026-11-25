import { expect, test, type Page } from "@playwright/test";
import { liveStream } from "./session-sse-fixture";
import { installSessionUxFixture } from "./session-ux-fixture";

const threadId = "ux-0";

async function openConversation(page: Page, baseURL: string) {
  const fixture = await installSessionUxFixture(page, 1);
  const cwd = fixture.threads[0].cwd;
  const cards = [{ kind: "codex", id: threadId, cwd }];
  await page.route("**/api/session/tabs", (route) =>
    route.fulfill({
      json: { cards, initialized: true, revision: 1, sequence: 0 },
    }),
  );
  await page.addInitScript(
    ({ cards, threadId }) => {
      localStorage.setItem(
        "kanban.session.agent-center-store",
        JSON.stringify({
          version: 5,
          state: {
            cards,
            currentAgentCardId: threadId,
            currentAgentCardKind: "codex",
            cardsViewMode: "solo",
            sharedTabsInitialized: true,
          },
        }),
      );
    },
    { cards, threadId },
  );
  const stream = await liveStream(page, baseURL);
  let sequence = 0;
  return {
    async ready() {
      await page.goto("/?mode=session", { waitUntil: "domcontentloaded" });
      await expect(
        page.locator(`[data-codex-transcript-shell="${threadId}"]`),
      ).toBeVisible();
      await expect.poll(stream.connections).toBeGreaterThan(0);
    },
    emit(method: string, params: object) {
      stream.emit(++sequence, { method, params: { threadId, ...params } });
    },
    reply(itemId: string) {
      return page.locator(
        `[data-message-author="assistant"][data-owner-thread="${threadId}"][data-owner-item="${itemId}"]`,
      );
    },
    expectNoWrites() {
      expect(
        fixture.calls.filter(({ path }) =>
          /\/(?:turn\/(?:start|steer|interrupt)|thread\/(?:start|resume|acquire)|followups\/submit)$/.test(
            path,
          ),
        ),
      ).toEqual([]);
    },
    close: stream.close,
  };
}

function runningTurn(id: string) {
  return {
    id,
    status: "inProgress",
    items: [],
    itemsView: "full",
    error: null,
    startedAt: Math.floor(Date.now() / 1000) - 1,
    completedAt: null,
    durationMs: null,
  };
}

function assistantItem(id: string, text: string) {
  return {
    id,
    type: "agentMessage",
    phase: "final_answer",
    memoryCitation: null,
    text,
  };
}

for (const [width, hasTouch] of [
  [1440, false],
  [393, true],
] as const) {
  test.describe(`Codex replies at ${width}px`, () => {
    test.use({
      viewport: { width, height: 900 },
      hasTouch,
      isMobile: hasTouch,
    });

    test("keeps the received reply through blank completion and uses the later full reply", async ({
      page,
      baseURL,
    }) => {
      const session = await openConversation(page, baseURL!);
      const errors: string[] = [];
      page.on("pageerror", (error) => errors.push(error.message));
      try {
        await session.ready();
        for (const method of ["item/completed", "turn/completed"] as const) {
          const turn = runningTurn(`reply-${method}`);
          const itemId = `answer-${method}`;
          const scope = { turnId: turn.id };
          const placeholder = assistantItem(itemId, " \n");
          session.emit("turn/started", { turn });
          session.emit("item/started", { ...scope, item: placeholder });
          session.emit("item/agentMessage/delta", {
            ...scope,
            itemId,
            delta: "**已经收到的回复**",
          });
          const reply = session.reply(itemId);
          await expect(reply.locator("strong")).toHaveText("已经收到的回复");
          await expect(reply).toHaveAttribute("data-streaming", "true");
          const finish = (text: string) => ({
            ...turn,
            status: "completed",
            items: [assistantItem(itemId, text)],
            completedAt: turn.startedAt + 1,
            durationMs: 1000,
          });
          const completeItem = (text: string) => ({
            ...scope,
            item: assistantItem(itemId, text),
            completedAtMs: Date.now(),
          });
          session.emit(
            method,
            method === "item/completed"
              ? completeItem(placeholder.text)
              : { turn: finish(placeholder.text) },
          );
          await expect(reply).toHaveCount(1);
          await expect(reply).not.toHaveAttribute("data-streaming", "true");
          await expect(reply.locator("strong")).toHaveText("已经收到的回复");
          if (method === "item/completed")
            session.emit("turn/completed", {
              turn: finish("**完整最终回复**"),
            });
          else session.emit("item/completed", completeItem("**完整最终回复**"));
          session.emit("item/completed", completeItem(placeholder.text));
          await expect(reply).toHaveCount(1);
          await expect(reply.locator("strong")).toHaveText("完整最终回复");
        }
        expect(errors).toEqual([]);
        session.expectNoWrites();
      } finally {
        await session.close();
      }
    });

    test("keeps text after a streamed code fence in the conversation body", async ({
      page,
      baseURL,
    }) => {
      const session = await openConversation(page, baseURL!);
      try {
        await session.ready();
        const turn = runningTurn("formatted-reply");
        const itemId = "code-reply";
        const scope = { turnId: turn.id };
        const open = '```ts title="example.ts"\nconst value = 1;';
        const end = "\n```\n\n**回到普通段落**";
        session.emit("turn/started", { turn });
        session.emit("item/started", {
          ...scope,
          item: assistantItem(itemId, ""),
        });
        session.emit("item/agentMessage/delta", {
          ...scope,
          itemId,
          delta: open,
        });
        const reply = session.reply(itemId);
        const code = reply.locator('[data-language="ts"] code');
        await expect(code).toHaveText("const value = 1;");
        session.emit("item/agentMessage/delta", {
          ...scope,
          itemId,
          delta: end,
        });
        await expect(reply.locator("strong")).toHaveText("回到普通段落");
        await expect(reply.locator(".codex-native-code-fence")).toHaveCount(1);
        await expect(code).toHaveText("const value = 1;");
        session.emit("item/completed", {
          ...scope,
          item: assistantItem(itemId, open + end),
          completedAtMs: Date.now(),
        });
        await expect(reply).not.toHaveAttribute("data-streaming", "true");
        await expect(reply.locator("strong")).toHaveText("回到普通段落");
        await expect(code).toHaveText("const value = 1;");
        session.expectNoWrites();
      } finally {
        await session.close();
      }
    });
  });
}
