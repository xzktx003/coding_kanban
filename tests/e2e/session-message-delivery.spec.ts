import { expect, test, type Page, type Route } from "@playwright/test";
import { installSessionUxFixture, seedSessionUx } from "./session-ux-fixture";
import { composerAction, openComposerStatus } from "./session-composer-actions";
// These cases inject notifications explicitly. Keep their isolated stream open;
// the generic finite SSE fixture otherwise creates unrelated reconnect/history races.
test.beforeEach(async ({ page }) => {
  await page.addInitScript(() => {
    class Stream {
      onopen: (() => void) | null = null;
      onmessage = null;
      onerror = null;
      closed = false;
      constructor() {
        setTimeout(() => {
          if (!this.closed) this.onopen?.();
        }, 30);
      }
      close() {
        this.closed = true;
      }
    }
    (window as any).EventSource = Stream;
  });
});
const editor = (page: Page) =>
  page.locator(".session-agent-view [contenteditable=true]");
async function selectFirst(page: Page) {
  // seedSessionUx creates history, not followed tabs. Follow through the normal
  // action so concurrent shared-tab restore cannot overwrite the fixture.
  await page.evaluate(async () => {
    const url =
      performance
        .getEntriesByType("resource")
        .findLast(
          (entry) =>
            new URL(entry.name).pathname ===
            "/src/session-mode/stores/useAgentCenterStore.ts",
        )?.name ?? "/src/session-mode/stores/useAgentCenterStore.ts";
    const { useAgentCenterStore } = await import(url);
    useAgentCenterStore.getState().addAgentCard({
      kind: "codex",
      id: "ux-0",
      cwd: "/fixture/项目/very-long-project-path-for-ui-regression",
      preview: "中文会话 0",
    });
  });
  const tab = page.locator('[role=tab][data-tab-key="codex:ux-0"]');
  await tab.click({ position: { x: 24, y: 10 } });
  await page.keyboard.press("Escape");
  await expect(tab).toHaveAttribute("aria-selected", "true");
}

test("slow occupancy and queue reads settle before an archive and a single explicit send", async ({ page }) => {
  test.setTimeout(45_000);
  await page.setViewportSize({ width: 393, height: 852 });
  const fixture = await installSessionUxFixture(page, 2);
  let accessStarted = 0, queueStarted = 0, accessFinished = false;
  let archived = false;
  await page.addInitScript(() => {
    const observed = { accessTimeout: false, queueUnavailable: false };
    Object.assign(window, { observedQueueReadFailures: observed });
    new MutationObserver(() => {
      observed.accessTimeout ||= Array.from(document.querySelectorAll("[data-codex-access]"))
        .some((node) => node.textContent.includes("执行占用状态暂时无法确认"));
      observed.queueUnavailable ||= document.querySelector("[data-queue-read-unavailable]") !== null;
    }).observe(document, { childList: true, subtree: true, characterData: true });
  });
  const queued = {
    id: "native_saved",
    threadId: "ux-0",
    text: "原队列内容",
    images: [],
    parameters: {},
    mode: "queue",
    status: "queued",
    authority: "native",
    nativeQueuedSubmissionId: "saved",
    nativeClientUserMessageId: "saved-client",
    createdAt: 1,
    fingerprint: "saved",
  };
  await page.route("**/api/session/api/codex/thread/access", async (route) => {
    if (route.request().postDataJSON()?.threadId !== "ux-0") return route.fallback();
    if (++accessStarted === 1) {
      await new Promise((resolve) => setTimeout(resolve, 4507));
      accessFinished = true;
    }
    await route.fulfill({ json: { state: "owned", reason: "", generation: 1 } });
  });
  await page.route("**/api/session/followups?threadId=ux-0", async (route) => {
    const first = ++queueStarted === 1;
    if (first) await new Promise((resolve) => setTimeout(resolve, 14475));
    if (archived)
      await route.fulfill({ status: 409, json: {
        code: "FOLLOWUP_THREAD_ARCHIVED", error: "会话已归档",
      } });
    else await route.fulfill({ json: {
      revision: 3, authority: "native", paused: null, items: [queued],
    } });
  });
  await page.goto("/?mode=session", { waitUntil: "domcontentloaded" });
  await editor(page).waitFor();
  await seedSessionUx(page, 2);
  await selectFirst(page);
  await editor(page).fill("保留到明确发送");
  await expect.poll(() => accessFinished).toBe(true);
  await expect(page.getByText(/执行占用状态暂时无法确认/)).toHaveCount(0);
  await expect(page.getByText("原队列内容", { exact: true }).first()).toBeVisible({ timeout: 17_000 });
  await expect(page.locator("[data-queue-read-unavailable]")).toHaveCount(0);
  expect(await page.evaluate(() => (window as any).observedQueueReadFailures))
    .toEqual({ accessTimeout: false, queueUnavailable: false });
  await expect(editor(page)).toHaveText("保留到明确发送");

  archived = true;
  const archive = page.locator("[data-queue-thread-archived]").first();
  await expect(archive).toBeVisible();
  const readsAtArchive = queueStarted;
  await page.waitForTimeout(3300);
  expect(queueStarted).toBe(readsAtArchive);
  await expect(page.getByText("原队列内容", { exact: true }).first()).toBeVisible();
  await expect(editor(page)).toHaveText("保留到明确发送");
  expect(fixture.calls.filter((call) => call.path.endsWith("/followups/submit"))).toHaveLength(0);

  archived = false;
  await archive.getByRole("button", { name: "重试读取队列" }).click();
  await expect(archive).toHaveCount(0);
  const submitted = () => fixture.calls.filter((call) => call.path.endsWith("/followups/submit"));
  await page.getByRole("button", { name: "发送消息", exact: true }).click();
  await expect.poll(() => submitted().length).toBe(1);
  expect(submitted()[0].body).toMatchObject({ threadId: "ux-0", text: "保留到明确发送" });
  await expect(editor(page)).toHaveText("");
  expect(fixture.calls.filter((call) => /\/thread\/(?:resume|unarchive)$/.test(call.path))).toHaveLength(0);
});

test("a stuck attachment database explains the disabled send and retry preserves the text", async ({
  page,
}) => {
  test.setTimeout(45000);
  const fixture = await installSessionUxFixture(page, 2);
  await page.addInitScript(() => {
    const open = IDBFactory.prototype.open;
    (window as any).stallAttachmentDatabase = true;
    IDBFactory.prototype.open = function (...args) {
      if (
        args[0] === "kanban.session.attachments" &&
        (window as any).stallAttachmentDatabase
      )
        return {} as IDBOpenDBRequest;
      return open.apply(this, args);
    };
  });
  await page.goto("/?mode=session", { waitUntil: "domcontentloaded" });
  await editor(page).waitFor();
  await seedSessionUx(page, 2);
  await selectFirst(page);
  await editor(page).fill("附件恢复期间保留的文字");
  const send = page.getByRole("button", { name: "发送消息", exact: true });
  await expect(send).toBeDisabled();
  await expect(
    page.getByText("正在恢复附件草稿…", { exact: true }),
  ).toBeVisible();
  await expect(
    page.getByText("附件草稿保存失败，打开状态面板重试", { exact: true }),
  ).toBeVisible({ timeout: 13000 });
  await expect(editor(page)).toHaveText("附件恢复期间保留的文字");
  await page.evaluate(() => {
    (window as any).stallAttachmentDatabase = false;
  });
  await page.getByRole("button", { name: "附加文件", exact: true }).click();
  await page
    .getByRole("button", { name: "输入状态与消息队列", exact: true })
    .click();
  await page
    .getByRole("button", { name: "重试保存附件草稿", exact: true })
    .click();
  await page.getByRole("button", { name: "关闭面板", exact: true }).click();
  await expect(send).toBeEnabled();
  await send.click();
  await expect
    .poll(
      () =>
        fixture.calls.filter((c) => c.path.endsWith("/followups/submit"))
          .length,
    )
    .toBe(1);
  expect(
    fixture.calls.find((c) => c.path.endsWith("/followups/submit"))!.body,
  ).toMatchObject({ threadId: "ux-0", text: "附件恢复期间保留的文字" });
});

test("a stuck local file drop explains its wait and cannot append late content after recovery", async ({
  page,
}) => {
  test.setTimeout(45000);
  await installSessionUxFixture(page, 2);
  await page.goto("/?mode=session", { waitUntil: "domcontentloaded" });
  await editor(page).waitFor();
  await seedSessionUx(page, 2);
  await selectFirst(page);
  await editor(page).fill("文件读取失败也保留草稿");
  const send = page.getByRole("button", { name: "发送消息", exact: true });
  await expect(send).toBeEnabled();
  await editor(page).evaluate((element) => {
    const file = new File(["late"], "stuck.md", { type: "text/markdown" });
    Object.defineProperty(file, "arrayBuffer", {
      value: () =>
        new Promise((resolve) => {
          (window as any).releaseDroppedFile = resolve;
        }),
    });
    const transfer = new DataTransfer();
    transfer.items.add(file);
    element.dispatchEvent(
      new DragEvent("drop", {
        bubbles: true,
        cancelable: true,
        dataTransfer: transfer,
      }),
    );
  });
  await expect(send).toBeDisabled();
  await expect(
    page.getByText("正在读取文件快照…", { exact: true }),
  ).toBeVisible();
  await expect(send).toBeEnabled({ timeout: 18000 });
  await expect(
    page.getByText("stuck.md：读取超时，请重新选择文件", { exact: true }),
  ).toBeVisible();
  await page.evaluate(() =>
    (window as any).releaseDroppedFile(new TextEncoder().encode("late").buffer),
  );
  await expect(editor(page)).toHaveText("文件读取失败也保留草稿");
  await expect(page.locator(".session-context-chip")).toHaveCount(0);
});
async function push(page: Page, events: any[]) {
  await page.evaluate(async (events) => {
    const url =
      performance
        .getEntriesByType("resource")
        .find(
          (e) =>
            new URL(e.name).pathname ===
            "/src/session-mode/components/codex/stores/index.ts",
        )?.name ?? "/src/session-mode/components/codex/stores/index.ts";
    const { useCodexStore } = await import(url);
    for (const e of events)
      useCodexStore.getState().addEvent(e.params.threadId, e);
  }, events);
}

test("a completed turn with a lost submit response releases send after receipt recovery and preserves the next draft", async ({
  page,
}) => {
  test.setTimeout(60000);
  const fixture = await installSessionUxFixture(page, 2);
  const submissions: any[] = [];
  const receipt = { revision: 0, paused: null, items: [] as any[] };
  await page.route("**/api/session/followups?*", (route) =>
    route.fulfill({ json: receipt }),
  );
  await page.route("**/api/session/followups/submit", async (route) => {
    const submitted = route.request().postDataJSON();
    submissions.push(submitted);
    receipt.items.push({
      ...submitted,
      status: "sent",
      turnId: `receipt-turn-${submissions.length}`,
      createdAt: Date.now(),
      fingerprint: "fixture",
    });
    receipt.revision++;
    // The server accepted the message, but its POST response never reaches the
    // browser. A successful GET receipt must release the original sending lock.
    if (submissions.length > 1) await route.fulfill({ json: receipt });
  });
  await page.goto("/?mode=session", { waitUntil: "domcontentloaded" });
  await editor(page).waitFor();
  await seedSessionUx(page, 2);
  await selectFirst(page);
  const send = page.getByRole("button", { name: "发送消息", exact: true });
  await editor(page).fill("第一轮已送达但回包丢失");
  await send.click();
  await expect.poll(() => submissions.length).toBe(1);
  const turn = {
    id: "receipt-turn-1",
    status: "completed",
    items: [],
    startedAt: 1,
    durationMs: 1,
    error: null,
  };
  (fixture.threads[0].turns as any[]).push(turn);
  await push(page, [
    {
      method: "turn/started",
      params: { threadId: "ux-0", turn: { ...turn, status: "inProgress" } },
    },
    { method: "turn/completed", params: { threadId: "ux-0", turn } },
  ]);
  await editor(page).fill("完成后输入的下一条消息");
  await expect(send).toBeEnabled({ timeout: 22000 });
  await expect(editor(page)).toHaveText("完成后输入的下一条消息");
  expect(submissions).toHaveLength(1);
  await send.click();
  await expect.poll(() => submissions.length).toBe(2);
  expect(submissions[1].text).toBe("完成后输入的下一条消息");
  expect(submissions[1].threadId).toBe("ux-0");
  expect(submissions[1].id).not.toBe(submissions[0].id);
  await expect(editor(page)).toHaveText("");
});

test("clears the captured draft from an exact queue receipt when working events arrive first", async ({
  page,
}) => {
  test.setTimeout(45000);
  await installSessionUxFixture(page, 2);
  let submitted: any;
  await page.route("**/api/session/followups/submit", async (route) => {
    submitted = route.request().postDataJSON();
    const turn = {
      id: "fast-receipt-turn",
      status: "inProgress",
      items: [],
      startedAt: 1,
      durationMs: null,
      error: null,
    };
    // The work notification is allowed to reach the UI before the complete
    // queue read. It is not itself the acceptance proof.
    await push(page, [
      { method: "turn/started", params: { threadId: "ux-0", turn } },
    ]);
    await route.fulfill({
      json: {
        authority: "native",
        revision: 1,
        paused: null,
        snapshotComplete: false,
        accepted: {
          id: submitted.id,
          status: "queued",
          nativeQueuedSubmissionId: "native-fast-receipt",
        },
        items: [
          {
            ...submitted,
            authority: "native",
            nativeQueuedSubmissionId: "native-fast-receipt",
            nativeClientUserMessageId: submitted.id,
            status: "queued",
            createdAt: 0,
            fingerprint: "fixture-fast-receipt",
          },
        ],
      },
    });
  });
  await page.goto("/?mode=session", { waitUntil: "domcontentloaded" });
  await editor(page).waitFor();
  await seedSessionUx(page, 2);
  await selectFirst(page);
  await editor(page).fill("工作事件先到但准确回执已到");
  await page.getByRole("button", { name: "发送消息", exact: true }).click();
  await expect.poll(() => submitted?.text).toBe("工作事件先到但准确回执已到");
  // The exact native queue/add receipt settles only the captured version. A
  // complete queue snapshot may arrive later without holding the composer.
  await expect(editor(page)).toHaveText("");
  await expect(page.locator("[data-delivery-echo]")).toHaveCount(0);
});

async function runningSteerFixture(page: Page) {
  const fixture = await installSessionUxFixture(page, 2);
  const turn = {
    id: "steering-turn",
    status: "inProgress",
    items: [{
      type: "userMessage",
      id: "initial-input",
      content: [{ type: "text", text: "继续检查会话回显", text_elements: [] }],
    }],
    startedAt: Math.floor(Date.now() / 1000) - 5,
    durationMs: null,
    error: null,
  };
  Object.assign(fixture.threads[0], {
    status: { type: "active", activeFlags: [] },
    turns: [turn],
  });
  return { fixture, turn };
}

async function openSteerFixture(page: Page) {
  await page.goto("/?mode=session", { waitUntil: "domcontentloaded" });
  await seedSessionUx(page, 2);
  await selectFirst(page);
}

async function holdComposerDraftFlush(page: Page, threadId: string) {
  await page.evaluate(async (target) => {
    const mounted = (path: string) => import(
      performance.getEntriesByType("resource").findLast(
        (entry) => new URL(entry.name).pathname === path,
      )?.name ?? path
    );
    const [{ composerDrafts }, { sessionDraftKey }] = await Promise.all([
      mounted("/src/session-mode/components/codex/composer/v2/drafts.ts"),
      mounted("/src/session-mode/stores/useSessionDraftStore.ts"),
    ]);
    const owner = sessionDraftKey("codex", target);
    const flush = composerDrafts.flush;
    const state = { started: false, release: () => {} };
    const waiting = new Promise<void>((resolve) => { state.release = resolve; });
    Object.assign(window, { steerDraftFlush: state });
    composerDrafts.flush = async (key: string) => {
      if (key === owner) {
        state.started = true;
        await waiting;
      }
      return flush(key);
    };
  }, threadId);
  return {
    started: () => page.evaluate(() => (window as any).steerDraftFlush.started),
    release: () => page.evaluate(() => (window as any).steerDraftFlush.release()),
  };
}

for (const width of [393, 1440])
  test(`shows a supplement before draft save and the native steering reply (${width}px)`, async ({ page }) => {
    await page.setViewportSize({ width, height: 852 });
    const { fixture, turn } = await runningSteerFixture(page);
    let submission: Route | undefined;
    await page.route("**/api/session/followups/submit", (route) => { submission = route; });
    await openSteerFixture(page);

    const input = editor(page);
    const text = "先确认本轮回显，再检查下一步";
    await input.fill(text);
    await expect(page.getByRole("button", { name: "加入队列", exact: true })).toBeEnabled();
    const draft = await holdComposerDraftFlush(page, "ux-0");
    if (width === 393) await composerAction(page, "立即引导当前任务");
    else await input.press("Control+Shift+Enter");
    const transcript = page.locator(".session-agent-view .codex-transcript-surface");
    const preparing = transcript.locator(`[data-steering-turn="${turn.id}"]`);
    await expect.poll(draft.started).toBe(true);
    await expect(preparing.getByText(text, { exact: true })).toBeInViewport({ timeout: 2500 });
    await expect(preparing.getByRole("status")).toHaveText("正在引导");
    expect(submission).toBeUndefined();
    const bubble = await preparing.elementHandle();
    await draft.release();
    await expect.poll(() => !!submission).toBe(true);
    const { id, mode, threadId, expectedTurnId } = submission!.request().postDataJSON();
    expect({ mode, threadId, expectedTurnId }).toEqual({
      mode: "steer", threadId: "ux-0", expectedTurnId: turn.id,
    });
    const echo = transcript.locator(`[data-delivery-echo="${id}"]`);
    await expect(echo.getByText(text, { exact: true })).toBeVisible({ timeout: 4000 });
    expect(await echo.evaluate((node, previous) => node === previous, bubble)).toBe(true);
    await expect(echo.getByRole("status")).toHaveText("正在引导");
    await expect(input).toHaveText(text);
    const accepted = { id, status: "sent", turnId: turn.id };
    await submission!.fulfill({
      json: {
        authority: "native", revision: 1, paused: null, accepted,
        ...(width === 393 ? {
          snapshotComplete: false,
          items: [{ ...accepted, threadId, mode, authority: "native", receiptOnly: true, text: "", images: [] }],
        } : { items: [] }),
      },
    });
    await expect(input).toHaveText("");
    await expect(echo.getByText(text, { exact: true })).toBeVisible();

    const final = {
      type: "agentMessage", id: "steered-answer", phase: "final_answer", text: "本轮已按补充说明检查",
    };
    const nextInput = {
      type: "userMessage", id: "next-input", clientId: id,
      content: [{ type: "text", text: "另一轮的输入", text_elements: [] }],
    };
    const nextTurn = { ...turn, id: "next-turn", items: [nextInput] };
    const completedTurn = {
      ...turn, status: "completed", items: [...turn.items, final], durationMs: 6000,
    };
    fixture.threads[0].turns = [completedTurn, nextTurn];
    await push(page, [
      { method: "item/completed", params: { threadId, turnId: turn.id, item: final } },
      { method: "turn/completed", params: { threadId, turn: completedTurn } },
      { method: "turn/started", params: { threadId, turn: nextTurn } },
      { method: "item/completed", params: { threadId, turnId: nextTurn.id, item: nextInput } },
    ]);
    await expect(transcript.getByText(nextInput.content[0].text, { exact: true })).toBeVisible();
    await expect(echo).toBeVisible();
    await expect(transcript.getByText(final.text, { exact: true })).toBeVisible();
    const answer = await transcript.getByText(final.text, { exact: true }).elementHandle();
    expect(await echo.evaluate((node, reply) =>
      !!(node.compareDocumentPosition(reply!) & Node.DOCUMENT_POSITION_FOLLOWING), answer)).toBe(true);

    const item = {
      type: "userMessage", id: "native-steering-input", clientId: id,
      content: [{ type: "text", text, text_elements: [] }],
    };
    completedTurn.items.splice(1, 0, item);
    await push(page, [
      { method: "item/started", params: { threadId, turnId: turn.id, item } },
      { method: "item/completed", params: { threadId, turnId: turn.id, item } },
    ]);
    await expect(echo).toHaveCount(0);
    await expect(transcript.getByText(text, { exact: true })).toHaveCount(1);
  });

for (const { width, panel } of [
  { width: 393, panel: null },
  { width: 1440, panel: null },
  { width: 393, panel: "queue" },
  { width: 393, panel: "status" },
])
  test(`shows a queued message at once when steering and removes it on refusal (${width}px, ${panel ?? "inline"})`, async ({ page }) => {
    await page.setViewportSize({ width, height: 900 });
    const { turn } = await runningSteerFixture(page);
    const queued = {
      id: "native_queued-input", nativeQueuedSubmissionId: "queued-input",
      nativeClientUserMessageId: "original-client", threadId: "ux-0", authority: "native",
      text: "从队列引导本轮", images: [], parameters: {}, mode: "queue", status: "queued",
      createdAt: 1, fingerprint: "fixture",
    };
    await page.route("**/api/session/followups?**", (route) =>
      route.fulfill({ json: { authority: "native", revision: 1, paused: null, items: [queued] } }),
    );
    let mutation: Route | undefined;
    let writes = 0;
    await page.route("**/api/session/followups/change", (route) => {
      mutation = route;
      writes++;
    });
    await openSteerFixture(page);
    if (panel === "queue")
      await page.getByRole("button", { name: "查看发送配置与上下文", exact: true }).click();
    if (panel === "status") await openComposerStatus(page);
    const dialog = panel
      ? page.getByRole("dialog", { name: panel === "queue" ? "待发送消息 · 1" : "输入状态与消息队列" })
      : undefined;
    const steer = (dialog ?? page).getByRole("button", { name: "立即引导", exact: true });
    await expect(steer).toBeEnabled();
    let access: Route | undefined;
    await page.route("**/api/codex/thread/access", (route) => { access = route; });
    await steer.click();
    await expect.poll(() => !!access).toBe(true);
    if (dialog) await expect(dialog).toBeHidden({ timeout: 2500 });
    await expect(page.locator(`.codex-transcript-surface [data-steering-turn="${turn.id}"]`)
      .getByText(queued.text, { exact: true })).toBeInViewport({ timeout: 2000 });
    expect(mutation).toBeUndefined();
    await page.unroute("**/api/codex/thread/access");
    await access!.fulfill({ json: { state: "owned", reason: "", generation: 1 } });
    await expect.poll(() => !!mutation).toBe(true);
    const { action, operationId } = mutation!.request().postDataJSON();
    expect(action).toEqual({ type: "steer", id: queued.id, expectedTurnId: turn.id });
    const echo = page.locator(`.codex-transcript-surface [data-delivery-echo="queued_steer_${operationId}"]`);
    await expect(echo.getByText(queued.text, { exact: true })).toBeVisible({ timeout: 4000 });
    await mutation!.fulfill({ json: {
      authority: "native", revision: 1, paused: null, items: [queued],
      operation: { id: operationId, status: "rejected", error: "当前轮次已变化" },
    } });
    await expect(echo).toHaveCount(0);
    await expect(page.locator(".session-followup-text").filter({ visible: true })).toHaveText(queued.text);
    await expect(page.locator(".session-queue-shelf").getByRole("button", { name: "立即引导", exact: true })).toBeEnabled();
    expect(writes).toBe(1);
  });

test("expanded editing reveals the steering message before draft verification and keeps the draft on refusal", async ({ page }) => {
  await page.setViewportSize({ width: 393, height: 844 });
  const { turn } = await runningSteerFixture(page);
  let submission: Route | undefined;
  let writes = 0;
  await page.route("**/api/session/followups/submit", (route) => {
    writes++;
    submission = route;
  });
  await openSteerFixture(page);
  const input = editor(page);
  const text = "请先完成刚才展开编辑的补充说明";
  await input.fill(text);
  await page.getByRole("button", { name: "附加文件", exact: true }).click();
  await page.getByLabel("运行中发送方式", { exact: true }).selectOption("steer");
  await page.keyboard.press("Escape");
  await expect(page.getByLabel("运行中发送方式", { exact: true })).toBeHidden();
  await composerAction(page, "展开编辑");
  const expanded = page.getByRole("dialog", { name: "展开编辑", exact: true });
  const draft = await holdComposerDraftFlush(page, "ux-0");
  await expanded.getByRole("button", { name: "引导当前任务", exact: true }).click();
  await expect.poll(draft.started).toBe(true);
  expect(writes).toBe(0);
  await expect(expanded).toBeHidden({ timeout: 2500 });
  const echo = page.locator(`.codex-transcript-surface [data-steering-turn="${turn.id}"]`);
  await expect(echo.getByText(text, { exact: true })).toBeInViewport();
  await expect(echo.getByRole("status")).toHaveText("正在引导");

  await draft.release();
  await expect.poll(() => writes).toBe(1);
  const { expectedTurnId, mode, threadId } = submission!.request().postDataJSON();
  expect({ expectedTurnId, mode, threadId }).toEqual({
    expectedTurnId: turn.id, mode: "steer", threadId: "ux-0",
  });
  await submission!.fulfill({
    status: 409,
    json: { error: "当前轮次已结束", deliveryStage: "not-started" },
  });
  await expect(echo).toHaveCount(0);
  await expect(input).toHaveText(text);
  await expect(page.getByText("当前轮次已结束", { exact: true })).toBeVisible();
  expect(writes).toBe(1);
});

for (const width of [393, 1440])
  test(`shows steering below the current plan while the write is pending (${width}px)`, async ({ page }) => {
    await page.setViewportSize({ width, height: 780 });
    const { turn } = await runningSteerFixture(page);
    let submission: Route | undefined;
    await page.route("**/api/session/followups/submit", (route) => { submission = route; });
    await openSteerFixture(page);
    const plan = Array.from({ length: 40 }, (_, index) => ({
      step: `验收步骤 ${index + 1}`,
      status: index === 0 ? "inProgress" : "pending",
    }));
    await push(page, [{
      method: "turn/plan/updated",
      params: { threadId: "ux-0", turnId: turn.id, explanation: "当前工作计划", plan },
    }]);
    const transcript = page.locator(".session-agent-view .codex-transcript-surface");
    const lastStep = transcript.getByText(plan.at(-1)!.step, { exact: true });
    await expect(lastStep).toBeInViewport();
    const text = "先执行第一项，其余步骤稍后再做";
    await editor(page).fill(text);
    await expect(page.getByRole("button", { name: "加入队列", exact: true })).toBeEnabled();
    if (width === 393) await composerAction(page, "立即引导当前任务");
    else await editor(page).press("Control+Shift+Enter");
    await expect.poll(() => !!submission).toBe(true);
    const { id, expectedTurnId } = submission!.request().postDataJSON();
    expect(expectedTurnId).toBe(turn.id);
    const echo = transcript.locator(`[data-delivery-echo="${id}"]`);
    await expect(echo.getByText(text, { exact: true })).toBeInViewport({
      ratio: 0.9,
      timeout: 2000,
    });
    const planTail = await lastStep.elementHandle();
    expect(await echo.evaluate((node, tail) =>
      !!(tail!.compareDocumentPosition(node) & Node.DOCUMENT_POSITION_FOLLOWING), planTail)).toBe(true);
    await expect(echo.getByRole("status")).toHaveText("正在引导");
    await submission!.fulfill({
      json: {
        authority: "native", revision: 1, paused: null, items: [],
        accepted: { id, status: "sent", turnId: turn.id },
      },
    });
    await expect(editor(page)).toHaveText("");
    await expect(echo.getByText(text, { exact: true })).toBeInViewport();
    await push(page, [{
      method: "turn/plan/updated",
      params: {
        threadId: "ux-0", turnId: turn.id, explanation: "根据引导更新计划",
        plan: plan.slice(0, 2),
      },
    }]);
    const laterPlan = transcript.getByText("根据引导更新计划", { exact: true });
    await expect(laterPlan).toBeVisible();
    const later = await laterPlan.elementHandle();
    expect(await echo.evaluate((node, element) =>
      !!(node.compareDocumentPosition(element!) & Node.DOCUMENT_POSITION_FOLLOWING), later)).toBe(true);
  });

for (const layout of ["多会话网格", "会话列表"]) {
  test(`reveals a steering message when the mobile keyboard clips a card in ${layout}`, async ({ page }) => {
    await page.setViewportSize({ width: 393, height: 844 });
    const { turn } = await runningSteerFixture(page);
    let submission: Route | undefined;
    let writes = 0;
    await page.route("**/api/session/followups/submit", (route) => {
      writes++;
      submission = route;
    });
    await openSteerFixture(page);
    await page.getByRole("button", { name: "更多功能", exact: true }).click();
    await page.getByRole("menuitemradio", { name: layout, exact: true }).click();
    // Reopen a card whose height the user previously set in the grid.
    await page.evaluate(async () => {
      const path = "/src/session-mode/stores/useAgentCenterStore.ts";
      const { useAgentCenterStore } = await import(
        performance.getEntriesByType("resource").findLast(
          (entry) => new URL(entry.name).pathname === path,
        )?.name ?? path
      );
      useAgentCenterStore.getState().setCardSize("ux-0", { width: 340, height: 460 });
    });
    const card = page.locator('[data-session-card="ux-0"]');
    const latest = card.locator("[data-session-latest]");
    const viewport = card.locator(".codex-transcript-scroll-area [data-slot='scroll-area-viewport']");
    await push(page, [{
      method: "turn/plan/updated",
      params: {
        threadId: "ux-0",
        turnId: turn.id,
        explanation: "等待处理的长计划",
        plan: Array.from({ length: 40 }, (_, index) => ({
          step: `继续检查第 ${index + 1} 项`,
          status: index === 0 ? "inProgress" : "pending",
        })),
      },
    }]);
    await expect(latest).toBeInViewport();
    const input = editor(page);
    const text = "先验证这个卡片中的最新步骤";
    await input.fill(text);
    const draft = await holdComposerDraftFlush(page, "ux-0");
    // Model an open keyboard shrinking the usable screen around a fixed-height
    // conversation card. Only its outer list is hiding the newest content.
    await page.setViewportSize({ width: 393, height: 360 });
    await expect.poll(() => latest.evaluate((node) =>
      node.getBoundingClientRect().bottom -
        node.closest(".session-card-list")!.getBoundingClientRect().bottom)).toBeGreaterThan(100);
    await expect.poll(() => viewport.evaluate((node) =>
      node.scrollHeight - node.clientHeight - node.scrollTop)).toBeLessThanOrEqual(1);
    await input.press("Control+Shift+Enter");
    await expect.poll(draft.started).toBe(true);
    expect(writes).toBe(0);
    const echo = card.locator(`[data-steering-turn="${turn.id}"]`);
    await expect(echo.getByRole("status")).toHaveText("正在引导");
    await expect(echo.getByText(text, { exact: true })).toBeInViewport({ ratio: 0.9, timeout: 2500 });
    await expect(input).toBeFocused();

    await draft.release();
    await expect.poll(() => writes).toBe(1);
    const { id, threadId, expectedTurnId, mode } = submission!.request().postDataJSON();
    expect({ threadId, expectedTurnId, mode }).toEqual({
      threadId: "ux-0", expectedTurnId: turn.id, mode: "steer",
    });
    await submission!.fulfill({
      json: {
        authority: "native", revision: 1, paused: null, items: [],
        accepted: { id, status: "sent", turnId: turn.id },
      },
    });
    await expect(input).toHaveText("");
    await expect(echo.getByText(text, { exact: true })).toBeInViewport();
  });
}

test("keeps a steering update with the side chat and blocks replay after an unknown outcome", async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  const { fixture, turn } = await runningSteerFixture(page);
  let mutation: Route | undefined;
  let writes = 0;
  await page.route("**/api/session/followups/submit", (route) => {
    mutation = route;
    writes++;
  });
  await openSteerFixture(page);
  const mainInput = editor(page);
  await mainInput.fill("主会话的草稿");
  await composerAction(page, "当前会话的更多操作");
  await page.getByRole("menuitem", { name: "侧边聊天", exact: true }).click();
  const side = page.getByRole("region", { name: "侧边聊天", exact: true });
  await expect(side).toBeVisible();
  const sideTurn = { ...turn, id: "side-active-turn", items: [] };
  const earlier = Array.from({ length: 16 }, (_, index) => ({
    method: "item/completed",
    params: {
      threadId: "ux-side",
      turnId: `old-side-turn-${index}`,
      item: {
        type: "agentMessage", id: `old-side-output-${index}`,
        text: `侧边历史 ${index + 1}\n\n${"这是侧边会话的阅读记录。".repeat(30)}`,
      },
    },
  }));
  Object.assign(fixture.threads.find((thread) => thread.id === "ux-side")!, {
    status: { type: "active", activeFlags: [] }, turns: [sideTurn],
  });
  await push(page, [
    ...earlier,
    { method: "thread/status/changed", params: {
      threadId: "ux-side", status: { type: "active", activeFlags: [] },
    } },
    { method: "turn/started", params: { threadId: "ux-side", turn: sideTurn } },
  ]);
  const input = side.getByRole("textbox", { name: "侧边聊天输入" });
  const text = "只引导侧边会话";
  await input.fill(text);
  const submit = side.getByRole("button", { name: "排队侧边消息", exact: true });
  await expect(submit).toBeEnabled();
  const viewport = side.locator(".codex-transcript-scroll-area [data-slot='scroll-area-viewport']");
  await expect(side.getByText("侧边历史 16", { exact: true })).toBeInViewport();
  await viewport.evaluate((node) => {
    node.dispatchEvent(new WheelEvent("wheel", { deltaY: -500, bubbles: true }));
    node.scrollTop = 0;
  });
  await expect(side.getByText("侧边历史 1", { exact: true })).toBeInViewport();
  const mainViewport = page.locator("[data-codex-transcript-shell='ux-0'] [data-slot='scroll-area-viewport']");
  const mainScrollTop = await mainViewport.evaluate((node) => node.scrollTop);
  const draft = await holdComposerDraftFlush(page, "ux-side");
  await input.press("Control+Shift+Enter");
  await expect.poll(draft.started).toBe(true);
  await expect(side.locator(`[data-steering-turn="${sideTurn.id}"]`)
    .getByText(text, { exact: true })).toBeInViewport({ ratio: 0.9, timeout: 2500 });
  expect(await mainViewport.evaluate((node) => node.scrollTop)).toBe(mainScrollTop);
  expect(mutation).toBeUndefined();
  await draft.release();
  await expect.poll(() => !!mutation).toBe(true);
  const { id, mode, threadId, expectedTurnId } = mutation!.request().postDataJSON();
  expect({ mode, threadId, expectedTurnId }).toEqual({
    mode: "steer", threadId: "ux-side", expectedTurnId: sideTurn.id,
  });
  const echo = side.locator(`.codex-transcript-surface [data-delivery-echo="${id}"]`);
  await expect(echo.getByText(text, { exact: true })).toBeVisible();
  await expect(page.locator(".codex-transcript-surface").getByText(text, { exact: true })).toHaveCount(1);
  await mutation!.fulfill({
    status: 409,
    json: { error: "引导结果待核对", deliveryStage: "outcome-unknown" },
  });
  await expect(echo.getByRole("status")).toHaveText("引导结果待确认");
  await expect(input).toHaveValue(text);
  await expect(mainInput).toHaveText("主会话的草稿");
  await expect(submit).toBeDisabled();
  await input.press("Control+Shift+Enter");
  await expect(echo).toHaveCount(1);
  expect(writes).toBe(1);
});

for (const width of [375, 1440])
  test(`Codex send stays visible through slow ACK, delayed/repeated events and refresh (${width}px)`, async ({
    page,
  }) => {
    test.setTimeout(60000);
    await page.setViewportSize({ width, height: 850 });
    const fixture = await installSessionUxFixture(page, 2);
    const errors: string[] = [];
    page.on("pageerror", (e) => errors.push(e.message));
    let pending: any = null;
    await page.route("**/api/session/followups/submit", async (route) => {
      pending = route;
    });
    await page.goto("/?mode=session", { waitUntil: "domcontentloaded" });
    await editor(page).waitFor();
    await seedSessionUx(page, 2);
    await selectFirst(page);
    const text = "发送回显回归：相同内容也要保留独立消息";
    for (let i = 0; i < 2; i++) {
      pending = null;
      await editor(page).fill(text);
      const send = page.getByRole("button", { name: "发送消息", exact: true });
      await send.click();
      await expect.poll(() => !!pending).toBe(true);
      const request = pending.request().postDataJSON();
      // The unacknowledged draft stays in the composer while the request is
      // pending. An echo is added only after the server confirms acceptance.
      await expect(editor(page)).toHaveText(text);
      await expect(send).toBeDisabled();
      await expect(page.locator("[data-delivery-echo]")).toHaveCount(0);
      const turnId = `delivery-${i}`;
      await pending.fulfill({
        json: {
          revision: i + 1,
          paused: null,
          items: [
            {
              ...request,
              status: "sent",
              turnId,
              createdAt: Date.now(),
              fingerprint: "fixture",
            },
          ],
        },
      });
      await expect(editor(page)).toHaveText("");
      await expect(page.locator("[data-delivery-echo]")).toHaveCount(1);
      await expect(
        page.getByText("已接收，等待消息同步", { exact: true }),
      ).toBeVisible();
      const item = {
        id: `native-${i}`,
        type: "userMessage",
        clientId: request.id,
        content: [{ type: "text", text, text_elements: [] }],
      };
      const completed = {
        method: "item/completed",
        params: { threadId: "ux-0", turnId, item },
      };
      // Native history already contains an item before its event reaches the
      // browser; background reads must see the same authoritative transcript.

      // Native history is durable before its notification is emitted.
      (fixture.threads[0].turns as any[]).push({
        id: turnId,
        status: "completed",
        items: [item],
        startedAt: 1,
        durationMs: 1,
        error: null,
      });
      await push(page, [completed]);
      await expect(page.locator("[data-delivery-echo]")).toHaveCount(0);
      await push(page, [{ ...completed, method: "item/started" }, completed]);
      await expect(
        page.locator("[data-codex-row]").filter({ hasText: text }),
      ).toHaveCount(i + 1);
    }
    await page.reload({ waitUntil: "domcontentloaded" });
    await editor(page).waitFor();
    await expect(
      page.locator("[data-codex-row]").filter({ hasText: text }),
    ).toHaveCount(2);
    expect(errors).toEqual([]);
  });
test("sending from an older reading position reveals the submitted message, and stale history cannot erase it", async ({
  page,
}) => {
  test.setTimeout(60000);
  await installSessionUxFixture(page, 2);
  await page.goto("/?mode=session", { waitUntil: "domcontentloaded" });
  await editor(page).waitFor();
  await seedSessionUx(page, 2);
  await selectFirst(page);
  await push(
    page,
    Array.from({ length: 35 }, (_, i) => ({
      method: "item/completed",
      params: {
        threadId: "ux-0",
        turnId: `old-${i}`,
        item: {
          type: "agentMessage",
          id: `old-${i}`,
          text: `历史 ${i} ${"用于验证发送后的可见位置。".repeat(50)}`,
        },
      },
    })),
  );
  const viewport = page
    .locator('.session-mode [data-slot="scroll-area-viewport"]')
    .filter({ has: page.locator("[data-session-latest]") });
  await viewport.evaluate((el) => {
    el.dispatchEvent(new WheelEvent("wheel", { deltaY: -500, bubbles: true }));
    el.scrollTop = 0;
    el.dispatchEvent(new Event("scroll"));
  });
  await expect.poll(() => viewport.evaluate((el) => el.scrollTop)).toBe(0);
  await editor(page).fill("从历史位置发送的新消息");
  await page.getByRole("button", { name: "发送消息", exact: true }).click();
  await expect(page.locator("[data-delivery-echo]")).toBeVisible();
  await expect
    .poll(() =>
      viewport.evaluate(
        (el) => el.scrollHeight - el.scrollTop - el.clientHeight,
      ),
    )
    .toBeLessThan(8);
  let pending: any = null;
  await page.route(/\/api\/codex\/thread\/read(?:\?.*)?$/, async (route) => {
    pending = route;
  });
  await page.evaluate(async () => {
    const url =
      performance
        .getEntriesByType("resource")
        .find(
          (e) =>
            new URL(e.name).pathname ===
            "/src/session-mode/services/codexService.ts",
        )?.name ?? "/src/session-mode/services/codexService.ts";
    const { codexService } = await import(url);
    (window as any).diagnosticRead = codexService.loadThreadHistory("ux-0");
  });
  await expect.poll(() => !!pending).toBe(true);
  const message = {
    method: "item/started",
    params: {
      threadId: "ux-0",
      turnId: "during-load",
      item: {
        type: "userMessage",
        id: "live",
        clientId: "live-client",
        content: [
          { type: "text", text: "历史请求期间收到的消息", text_elements: [] },
        ],
      },
    },
  };
  await push(page, [message]);
  await pending.fulfill({
    json: { thread: { id: "ux-0", status: { type: "idle" }, turns: [] } },
  });
  await page.evaluate(async () => await (window as any).diagnosticRead);
  await expect(
    page
      .locator("[data-codex-row]")
      .filter({ hasText: "历史请求期间收到的消息" }),
  ).toHaveCount(1);
});

test("late send receipt keeps text and image with the original session without clearing the new draft", async ({
  page,
}) => {
  await installSessionUxFixture(page, 2);
  const png =
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a1XkAAAAASUVORK5CYII=";
  await page.route("**/api/session/api/filesystem/asset?*", (route) =>
    route.fulfill({
      contentType: "image/png",
      body: Buffer.from(png, "base64"),
    }),
  );
  let pending: any = null;
  await page.route("**/api/session/followups/submit", async (route) => {
    pending = route;
  });
  await page.goto("/?mode=session", { waitUntil: "domcontentloaded" });
  await editor(page).waitFor();
  await seedSessionUx(page, 2);
  await selectFirst(page);
  await editor(page).fill("A 的图片消息");
  await editor(page).evaluate((element, png) => {
    const bytes = Uint8Array.from(atob(png), (c) => c.charCodeAt(0));
    const data = new DataTransfer();
    data.items.add(new File([bytes], "echo.png", { type: "image/png" }));
    element.dispatchEvent(
      new ClipboardEvent("paste", {
        clipboardData: data,
        bubbles: true,
        cancelable: true,
      }),
    );
  }, png);
  await expect(
    page.locator(".session-context-chip[data-state=ready]"),
  ).toHaveCount(1);
  await page.getByRole("button", { name: "发送消息", exact: true }).click();
  await expect.poll(() => !!pending).toBe(true);
  const request = pending.request().postDataJSON();
  expect(request.images).toHaveLength(1);
  await page
    .locator(".session-nav-row[role=button]")
    .filter({ hasText: "中文会话 1 " })
    .first()
    .click();
  await editor(page).fill("B 写到一半");
  await pending.fulfill({
    json: {
      revision: 1,
      paused: null,
      items: [
        {
          ...request,
          status: "sent",
          turnId: "late-turn",
          createdAt: 1,
          fingerprint: "test",
        },
      ],
    },
  });
  await expect(editor(page)).toHaveText("B 写到一半");
  await expect(
    page.locator('[role=tab][data-tab-key="codex:ux-1"]'),
  ).toHaveAttribute("aria-selected", "true");
  await expect(page.locator("[data-delivery-echo]")).toHaveCount(0);
  await page.locator('[role=tab][data-tab-key="codex:ux-0"]').click();
  await expect(page.locator("[data-delivery-echo]")).toContainText(
    "A 的图片消息",
  );
  await expect(page.locator("[data-delivery-echo] img")).toHaveCount(1);
  await expect(page.locator("[data-delivery-echo] img")).toHaveJSProperty(
    "naturalWidth",
    1,
  );
  await expect(editor(page)).toHaveText("");
  await page.locator('[role=tab][data-tab-key="codex:ux-1"]').click();
  await expect(editor(page)).toHaveText("B 写到一半");
});
