import { expect, test, type Locator, type Page } from "@playwright/test";

import type {
  AgentTranscriptEntry,
  AgentTranscriptResponse,
  AgentSessionRecord,
  ListAgentSessionsResponse,
} from "@agent-orchestrator/shared";

test.use({ ignoreHTTPSErrors: true });

function makeSession(
  overrides: Partial<AgentSessionRecord>,
): AgentSessionRecord {
  return {
    id: "session-default",
    workspaceId: "default",
    sourceType: "local",
    agentKind: "codex",
    displayName: "Default Session",
    workingDirectory: "/data01/home/zukang.xu/workspace/coding_kanban",
    connectionState: "online",
    interactionState: "running",
    outputPreview: "ready",
    ...overrides,
  };
}

function buildSnapshot(items: AgentSessionRecord[]): ListAgentSessionsResponse {
  return {
    items,
    activeAgentSessionId: items[0]?.id ?? null,
    updatedAt: new Date().toISOString(),
  };
}

async function installTrackingWebSocket(
  page: Page,
  {
    mockTerminalHttpStream = false,
    stalledTerminalConnections = 0,
  }: {
    mockTerminalHttpStream?: boolean;
    stalledTerminalConnections?: number;
  } = {},
): Promise<void> {
  await page.addInitScript((options: [number, boolean]) => {
    if (!sessionStorage.getItem("coding-kanban-e2e-storage-initialized")) {
      localStorage.clear();
      sessionStorage.setItem("coding-kanban-e2e-storage-initialized", "true");
    }

    const [initialStalledTerminalConnections, mockTerminalHttpStream] = options;
    const trackedWindow = window as Window & {
      __allWebSocketUrls?: string[];
      __closeLatestTerminalWebSocket?: () => void;
      __disableTerminalMonitorDragImageForTest?: boolean;
      __terminalHttpStreamSubscriptions?: string[];
      __terminalWebSocketMaxPendingReplayCount?: number;
      __terminalWebSocketPendingReplayCount?: number;
      __terminalWebSocketClosedUrls?: string[];
      __emitTerminalWebSocketMessages?: (messages: string[]) => void;
      __terminalWebSocketSends?: string[];
      __terminalWebSocketUrls?: string[];
    };
    trackedWindow.__allWebSocketUrls = [];
    trackedWindow.__disableTerminalMonitorDragImageForTest = true;
    trackedWindow.__terminalHttpStreamSubscriptions = [];
    trackedWindow.__terminalWebSocketMaxPendingReplayCount = 0;
    trackedWindow.__terminalWebSocketPendingReplayCount = 0;
    trackedWindow.__terminalWebSocketClosedUrls = [];
    trackedWindow.__terminalWebSocketSends = [];
    trackedWindow.__terminalWebSocketUrls = [];
    const terminalSockets: MockWebSocket[] = [];
    let remainingStalledTerminalConnections = initialStalledTerminalConnections;

    if (mockTerminalHttpStream) {
      const originalFetch = window.fetch.bind(window);
      const encoder = new TextEncoder();
      let streamController: ReadableStreamDefaultController<Uint8Array> | null =
        null;
      const streamId = "fixture-terminal-stream";
      const writeSharedFrame = (
        agentSessionId: string,
        subscriptionId: string,
        frame: string,
      ) => {
        streamController?.enqueue(
          encoder.encode(
            `${JSON.stringify({
              type: "frame",
              agentSessionId,
              subscriptionId,
              frame,
            })}\n`,
          ),
        );
      };

      window.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
        const request = new Request(input, init);
        const url = new URL(request.url, window.location.origin);
        if (url.pathname === "/api/terminal-stream") {
          const stream = new ReadableStream<Uint8Array>({
            start(controller) {
              streamController = controller;
              controller.enqueue(
                encoder.encode(`${JSON.stringify({ type: "ready", streamId })}\n`),
              );
              request.signal.addEventListener(
                "abort",
                () => {
                  if (streamController === controller) {
                    streamController = null;
                  }
                  controller.close();
                },
                { once: true },
              );
            },
          });
          return new Response(stream, {
            status: 200,
            headers: { "content-type": "application/x-ndjson" },
          });
        }

        const subscription = url.pathname.match(
          /^\/api\/terminal-stream\/([^/]+)\/subscriptions(?:\/([^/]+))?$/,
        );
        if (subscription?.[1] === streamId) {
          if (request.method === "POST") {
            const body = (await request.json()) as {
              agentSessionId: string;
              subscriptionId: string;
            };
            trackedWindow.__terminalHttpStreamSubscriptions?.push(
              body.agentSessionId,
            );
            writeSharedFrame(
              body.agentSessionId,
              body.subscriptionId,
              JSON.stringify({
                __agentOrchestrator: "terminal-control",
                event: "replay",
                data: "tracked terminal replay\r\n",
              }),
            );
            writeSharedFrame(
              body.agentSessionId,
              body.subscriptionId,
              JSON.stringify({
                __agentOrchestrator: "terminal-control",
                event: "replay-complete",
              }),
            );
            return new Response(JSON.stringify({ ok: true }), {
              status: 200,
              headers: { "content-type": "application/json" },
            });
          }
          if (request.method === "DELETE") {
            return new Response(null, { status: 204 });
          }
        }

        return originalFetch(input, init);
      }) as typeof window.fetch;
    }

    class MockWebSocket extends EventTarget {
      static CONNECTING = 0;
      static OPEN = 1;
      static CLOSING = 2;
      static CLOSED = 3;

      url: string;
      readyState = MockWebSocket.CONNECTING;
      bufferedAmount = 0;
      extensions = "";
      protocol = "";
      binaryType: BinaryType = "blob";
      onopen: ((event: Event) => void) | null = null;
      onerror: ((event: Event) => void) | null = null;
      onclose: ((event: Event) => void) | null = null;
      onmessage: ((event: MessageEvent) => void) | null = null;
      private terminalReplayPending = false;

      private settleTerminalReplay() {
        if (!this.terminalReplayPending) {
          return;
        }

        this.terminalReplayPending = false;
        trackedWindow.__terminalWebSocketPendingReplayCount = Math.max(
          0,
          (trackedWindow.__terminalWebSocketPendingReplayCount ?? 0) - 1,
        );
      }

      constructor(url: string | URL) {
        super();
        this.url = String(url);

        trackedWindow.__allWebSocketUrls?.push(this.url);
        const isTerminalSocket =
          this.url.includes("/ws/agent-sessions/") &&
          this.url.includes("/terminal");
        if (isTerminalSocket) {
          trackedWindow.__terminalWebSocketUrls?.push(this.url);
          terminalSockets.push(this);
          this.terminalReplayPending = true;
          trackedWindow.__terminalWebSocketPendingReplayCount =
            (trackedWindow.__terminalWebSocketPendingReplayCount ?? 0) + 1;
          trackedWindow.__terminalWebSocketMaxPendingReplayCount = Math.max(
            trackedWindow.__terminalWebSocketMaxPendingReplayCount ?? 0,
            trackedWindow.__terminalWebSocketPendingReplayCount,
          );
        }

        if (isTerminalSocket && remainingStalledTerminalConnections > 0) {
          remainingStalledTerminalConnections -= 1;
          return;
        }

        queueMicrotask(() => {
          this.readyState = MockWebSocket.OPEN;
          const event = new Event("open");
          this.dispatchEvent(event);
          this.onopen?.(event);
          if (this.url.includes("/terminal")) {
            const replay = new MessageEvent("message", {
              data: JSON.stringify({
                __agentOrchestrator: "terminal-control",
                event: "replay",
                data: "tracked terminal replay\r\n",
              }),
            });
            this.dispatchEvent(replay);
            this.onmessage?.(replay);
            const message = new MessageEvent("message", {
              data: JSON.stringify({
                __agentOrchestrator: "terminal-control",
                event: "replay-complete",
              }),
            });
            this.dispatchEvent(message);
            this.onmessage?.(message);
            this.settleTerminalReplay();
          }
        });
      }

      send(data?: unknown) {
        if (this.url.includes("/terminal")) {
          trackedWindow.__terminalWebSocketSends?.push(String(data ?? ""));
        }
      }

      close() {
        if (this.readyState === MockWebSocket.CLOSED) {
          return;
        }
        this.settleTerminalReplay();
        this.readyState = MockWebSocket.CLOSED;
        if (this.url.includes("/terminal")) {
          trackedWindow.__terminalWebSocketClosedUrls?.push(this.url);
        }
        const event = new Event("close");
        this.dispatchEvent(event);
        this.onclose?.(event);
      }
    }

    trackedWindow.__closeLatestTerminalWebSocket = () => {
      terminalSockets.at(-1)?.close();
    };
    trackedWindow.__emitTerminalWebSocketMessages = (messages: string[]) => {
      const socket = terminalSockets.at(-1);
      if (!socket || socket.readyState !== MockWebSocket.OPEN) {
        throw new Error("No open terminal WebSocket is available");
      }

      for (const data of messages) {
        const event = new MessageEvent("message", { data });
        socket.dispatchEvent(event);
        socket.onmessage?.(event);
      }
    };

    Object.defineProperty(window, "WebSocket", {
      configurable: true,
      writable: true,
      value: MockWebSocket,
    });
  }, [stalledTerminalConnections, mockTerminalHttpStream]);
}

async function installFocusReportTimerTracking(page: Page): Promise<void> {
  await page.addInitScript(() => {
    const originalSetTimeout = window.setTimeout.bind(window);
    const originalClearTimeout = window.clearTimeout.bind(window);
    const trackedTimers = new Set<number>();
    const stats = {
      active: 0,
      cleared: 0,
      fired: 0,
      scheduled: 0,
    };
    (
      window as Window & {
        __terminalFocusReportTimerStats?: typeof stats;
      }
    ).__terminalFocusReportTimerStats = stats;

    window.setTimeout = ((handler: TimerHandler, timeout?: number, ...args) => {
      const stack = new Error().stack ?? "";
      const track = stack.includes("scheduleTerminalFocusReport");
      let timerId = 0;
      const wrappedHandler: TimerHandler =
        typeof handler === "function"
          ? (...callbackArgs: unknown[]) => {
              if (track && trackedTimers.delete(timerId)) {
                stats.active -= 1;
              }
              if (track) {
                stats.fired += 1;
              }
              return handler(...callbackArgs);
            }
          : handler;

      timerId = originalSetTimeout(wrappedHandler, timeout, ...args);
      if (track) {
        trackedTimers.add(timerId);
        stats.active += 1;
        stats.scheduled += 1;
      }
      return timerId;
    }) as typeof window.setTimeout;

    window.clearTimeout = ((handle?: number) => {
      if (typeof handle === "number" && trackedTimers.delete(handle)) {
        stats.active -= 1;
        stats.cleared += 1;
      }
      return originalClearTimeout(handle);
    }) as typeof window.clearTimeout;
  });
}

async function mockSessions(
  page: Page,
  sessions: AgentSessionRecord[],
  options?: { stalledTerminalConnections?: number },
): Promise<void> {
  await installTrackingWebSocket(page, options);
  let currentSessions = sessions;
  let activeAgentSessionId = sessions[0]?.id ?? null;

  await page.route("**/api/ssh-hosts", async (route) => {
    await route.fulfill({
      contentType: "application/json",
      body: JSON.stringify({ hosts: [] }),
    });
  });

  await page.route("**/api/agent-sessions", async (route) => {
    if (route.request().method() !== "GET") {
      await route.continue();
      return;
    }

    await route.fulfill({
      contentType: "application/json",
      body: JSON.stringify({
        ...buildSnapshot(currentSessions),
        activeAgentSessionId,
      }),
    });
  });

  await page.route("**/api/agent-sessions/focus", async (route) => {
    const body = route.request().postDataJSON() as {
      agentSessionId: string;
    };
    activeAgentSessionId = body.agentSessionId;
    currentSessions = currentSessions.map((session) =>
      session.id === body.agentSessionId
        ? { ...session, hasUnreadCompletion: false }
        : session,
    );
    await route.fulfill({
      contentType: "application/json",
      body: JSON.stringify({
        ...buildSnapshot(currentSessions),
        activeAgentSessionId,
      }),
    });
  });
}

function goalTranscriptPage({
  entries,
  hasMore = false,
  nextCursor = null,
  sessionId = "codex-fold-transcript",
}: {
  entries: AgentTranscriptEntry[];
  hasMore?: boolean;
  nextCursor?: string | null;
  sessionId?: string;
}): AgentTranscriptResponse {
  return {
    available: true,
    agentKind: "codex",
    sessionId,
    matchedBy: "session-id",
    updatedAt: "2026-09-07T03:00:00.000Z",
    hasMore,
    nextCursor,
    entries,
  };
}

async function mockGoalTranscript(
  page: Page,
  sessionId: string,
  {
    longGoalText,
    routeRequests,
  }: {
    longGoalText: string;
    routeRequests?: string[];
  },
): Promise<void> {
  await page.route(
    `**/api/agent-sessions/${sessionId}/transcript**`,
    async (route) => {
      const url = new URL(route.request().url());
      const cursor = url.searchParams.get("cursor");
      routeRequests?.push(cursor ?? "latest");

      await route.fulfill({
        contentType: "application/json",
        body: JSON.stringify(
          cursor === "older-page"
            ? goalTranscriptPage({
                entries: [
                  {
                    id: "older-context",
                    timestamp: "2026-09-07T02:59:00.000Z",
                    kind: "assistant",
                    title: "Codex",
                    text: "更早的上下文已经加载。",
                    collapsedByDefault: false,
                  },
                ],
                hasMore: false,
                sessionId: "codex-fold-transcript",
              })
            : goalTranscriptPage({
                entries: [
                  {
                    id: "long-goal-input",
                    timestamp: "2026-09-07T03:00:00.000Z",
                    kind: "user",
                    title: "你",
                    text: longGoalText,
                    collapsedByDefault: false,
                  },
                  {
                    id: "assistant-summary",
                    timestamp: "2026-09-07T03:01:00.000Z",
                    kind: "assistant",
                    title: "Codex",
                    text: "我会按这个 goal 继续执行。",
                    collapsedByDefault: false,
                  },
                ],
                hasMore: true,
                nextCursor: "older-page",
                sessionId: "codex-fold-transcript",
              }),
        ),
      });
    },
  );
}

async function terminalWebSocketUrls(page: Page): Promise<string[]> {
  return page.evaluate(() => {
    return [
      ...((window as Window & { __terminalWebSocketUrls?: string[] })
        .__terminalWebSocketUrls ?? []),
    ];
  });
}

async function terminalWebSocketSends(page: Page): Promise<string[]> {
  return page.evaluate(() => {
    return [
      ...((window as Window & { __terminalWebSocketSends?: string[] })
        .__terminalWebSocketSends ?? []),
    ];
  });
}

async function emitTerminalWebSocketMessages(
  page: Page,
  messages: string[],
): Promise<void> {
  await page.evaluate((frames) => {
    (
      window as Window & {
        __emitTerminalWebSocketMessages?: (messages: string[]) => void;
      }
    ).__emitTerminalWebSocketMessages?.(frames);
  }, messages);
}

async function terminalFocusReportTimerStats(page: Page): Promise<{
  active: number;
  cleared: number;
  fired: number;
  scheduled: number;
}> {
  return page.evaluate(() => {
    return {
      ...((window as Window & {
        __terminalFocusReportTimerStats?: {
          active: number;
          cleared: number;
          fired: number;
          scheduled: number;
        };
      }).__terminalFocusReportTimerStats ?? {
        active: 0,
        cleared: 0,
        fired: 0,
        scheduled: 0,
      }),
    };
  });
}

async function closedTerminalWebSocketUrls(page: Page): Promise<string[]> {
  return page.evaluate(() => {
    return [
      ...((window as Window & { __terminalWebSocketClosedUrls?: string[] })
        .__terminalWebSocketClosedUrls ?? []),
    ];
  });
}

async function terminalHttpStreamSubscriptions(page: Page): Promise<string[]> {
  return page.evaluate(() => {
    return [
      ...((window as Window & { __terminalHttpStreamSubscriptions?: string[] })
        .__terminalHttpStreamSubscriptions ?? []),
    ];
  });
}

async function openResourceSettings(page: Page): Promise<void> {
  await page.getByTestId("settings-menu-toggle").click();
  await page.getByTestId("settings-section-resource").click();
}

async function maximumPendingTerminalReplays(page: Page): Promise<number> {
  return page.evaluate(
    () =>
      (
        window as Window & {
          __terminalWebSocketMaxPendingReplayCount?: number;
        }
      ).__terminalWebSocketMaxPendingReplayCount ?? 0,
  );
}

async function dragRangeToValue(
  page: Page,
  slider: Locator,
  value: number,
): Promise<void> {
  await dragRangeToValueBeforeRelease(page, slider, value);
  await page.mouse.up();
}

async function dragRangeToValueBeforeRelease(
  page: Page,
  slider: Locator,
  value: number,
): Promise<void> {
  const box = await slider.boundingBox();
  if (!box) {
    throw new Error("Range input is not visible");
  }

  const min = Number(await slider.getAttribute("min"));
  const max = Number(await slider.getAttribute("max"));
  const current = Number(await slider.inputValue());
  const valueToX = (nextValue: number) =>
    box.x + (box.width * (nextValue - min)) / (max - min);
  const y = box.y + box.height / 2;

  await page.mouse.move(valueToX(current), y);
  await page.mouse.down();
  await page.mouse.move(valueToX(value), y, { steps: 8 });
}

async function focusedTerminalFontSize(page: Page): Promise<number | null> {
  return page.locator(".focus-main-terminal .terminal-view-live").evaluate(
    (element) =>
      (
        element as HTMLElement & {
          __xterm?: { options?: { fontSize?: number } };
        }
      ).__xterm?.options?.fontSize ?? null,
  );
}

async function dragElementToPane(
  page: Page,
  sourceSelector: string,
  targetSelector: string,
): Promise<void> {
  await page.evaluate(
    ({ sourceSelector, targetSelector }) => {
      const source = document.querySelector(sourceSelector);
      const target = document.querySelector(targetSelector);
      if (!source || !target) {
        throw new Error("Drag source or target not found");
      }

      const dataTransfer = new DataTransfer();
      const dispatchDragEvent = (element: Element, type: string) => {
        const event = new Event(type, {
          bubbles: true,
          cancelable: true,
        });
        Object.defineProperty(event, "dataTransfer", {
          configurable: true,
          value: dataTransfer,
        });
        element.dispatchEvent(event);
      };

      dispatchDragEvent(source, "dragstart");
      if (!dataTransfer.getData("text/plain")) {
        const sourceSession =
          source
            .closest("[data-session-id]")
            ?.getAttribute("data-session-id") ??
          source
            .closest("[data-terminal-pane-session]")
            ?.getAttribute("data-terminal-pane-session");
        if (!sourceSession) {
          throw new Error("Drag source session not found");
        }
        const sourceSlot =
          source
            .closest("[data-terminal-pane-slot]")
            ?.getAttribute("data-terminal-pane-slot") ?? undefined;
        const payload = JSON.stringify({
          sessionId: sourceSession,
          sourceSlotId: sourceSlot,
        });
        dataTransfer.setData(
          "application/x-coding-kanban-terminal-session",
          payload,
        );
        dataTransfer.setData("text/plain", payload);
      }
      dispatchDragEvent(target, "dragover");
      dispatchDragEvent(target, "drop");
      dispatchDragEvent(source, "dragend");
    },
    { sourceSelector, targetSelector },
  );
}

test("grid cards use lightweight terminal previews without opening terminal WebSockets", async ({
  page,
}) => {
  await mockSessions(page, [
    makeSession({
      id: "alpha-session",
      displayName: "Alpha Session",
      outputPreview: "alpha ready",
    }),
    makeSession({
      id: "beta-session",
      displayName: "Beta Session",
      outputPreview: "beta ready",
    }),
  ]);

  await page.goto("/");

  await expect(page.locator(".grid-card")).toHaveCount(2);
  await expect(
    page.locator(".grid-card-terminal .terminal-preview"),
  ).toHaveCount(2);
  await expect(page.locator(".grid-card-terminal .terminal-view")).toHaveCount(
    0,
  );
  await expect(page.locator(".grid-card-terminal .xterm")).toHaveCount(0);
  await expect(
    page.locator(".grid-card", { hasText: "Alpha Session" }),
  ).toContainText("alpha ready");

  expect(await terminalWebSocketUrls(page)).toEqual([]);
});

test("complete transcript starts at the newest page and loads older pages upward", async ({
  page,
}) => {
  const session = makeSession({
    id: "transcript-session",
    displayName: "Transcript Session",
  });
  await mockSessions(page, [session]);

  await page.route(
    "**/api/agent-sessions/transcript-session/transcript**",
    async (route) => {
      const url = new URL(route.request().url());
      const isOlderPage = url.searchParams.has("cursor");
      const start = isOlderPage ? 1 : 31;
      const end = isOlderPage ? 30 : 60;
      await route.fulfill({
        contentType: "application/json",
        body: JSON.stringify({
          available: true,
          agentKind: "codex",
          sessionId: "codex-transcript",
          matchedBy: "session-id",
          updatedAt: "2026-08-23T00:00:00.000Z",
          hasMore: !isOlderPage,
          nextCursor: isOlderPage ? null : "older-page",
          entries: Array.from({ length: end - start + 1 }, (_, index) => ({
            id: `message-${start + index}`,
            timestamp: `2026-08-23T00:00:${String(start + index).padStart(2, "0")}.000Z`,
            kind: "assistant",
            title: "Codex",
            text: Array.from(
              { length: 8 },
              (_, line) => `message-${start + index} line ${line + 1}`,
            ).join("\n"),
            collapsedByDefault: false,
          })),
        }),
      });
    },
  );

  await page.goto("/");
  await page
    .locator(".grid-card", {
      has: page.locator(".grid-card-name", { hasText: session.displayName }),
    })
    .dblclick();
  await expect(page.locator(".focus-main")).toBeVisible();
  await page.getByRole("button", { name: "完整记录" }).click();

  const body = page.locator(".agent-transcript-body");
  await expect(
    body.locator('[data-transcript-entry-id="message-60"]'),
  ).toHaveCount(1);
  await expect(
    body.locator('[data-transcript-entry-id="message-30"]'),
  ).toHaveCount(0);
  await expect(body.locator("[data-transcript-entry-id]")).toHaveCount(30);

  const initialScroll = await body.evaluate((element) => ({
    scrollHeight: element.scrollHeight,
    scrollTop: element.scrollTop,
    clientHeight: element.clientHeight,
  }));
  expect(initialScroll.scrollHeight).toBeGreaterThan(
    initialScroll.clientHeight,
  );
  expect(initialScroll.scrollTop).toBeGreaterThan(0);

  await body.evaluate((element) => {
    element.scrollTop = 0;
    element.dispatchEvent(new Event("scroll", { bubbles: true }));
  });

  await expect(body.locator("[data-transcript-entry-id]")).toHaveCount(60);
  await expect(
    body.locator('[data-transcript-entry-id="message-1"]'),
  ).toHaveCount(1);
  await expect(
    body.locator('[data-transcript-entry-id="message-60"]'),
  ).toHaveCount(1);
  await expect
    .poll(() => body.evaluate((element) => element.scrollTop))
    .toBeGreaterThan(0);
});

test("desktop complete transcript can collapse long goal messages and keep state through fullscreen", async ({
  page,
}, testInfo) => {
  await page.setViewportSize({ width: 1280, height: 820 });
  const session = makeSession({
    id: "desktop-fold-transcript",
    displayName: "Desktop Fold Transcript",
  });
  const routeRequests: string[] = [];
  const longGoalText = [
    "/goal 请完整执行下面的长任务",
    ...Array.from(
      { length: 80 },
      (_, index) =>
        `goal-line-${String(index + 1).padStart(2, "0")} 这是一段很长的 goal 输入，用来验证折叠后不会继续渲染完整正文。`,
    ),
    "GOAL-END-SENTINEL-UNIQUE",
  ].join("\n");

  await mockSessions(page, [session]);
  await mockGoalTranscript(page, session.id, { longGoalText, routeRequests });

  await page.goto("/");
  await page
    .locator(".grid-card", {
      has: page.locator(".grid-card-name", { hasText: session.displayName }),
    })
    .dblclick();
  await page.getByRole("button", { name: "完整记录" }).click();

  const body = page.locator(".agent-transcript-body");
  const entry = body.locator('[data-transcript-entry-id="long-goal-input"]');
  const foldToggle = entry.locator(".agent-transcript-fold-toggle");
  const preview = entry.locator(".agent-transcript-collapsed-preview");

  await expect(entry).toContainText("GOAL-END-SENTINEL-UNIQUE");
  await expect(foldToggle).toHaveAttribute("aria-label", "折叠消息：你");
  await expect(foldToggle).toHaveAttribute("aria-expanded", "true");
  await expect(
    entry.locator("header .agent-transcript-fold-toggle"),
  ).toHaveCount(1);
  await expect
    .poll(() =>
      foldToggle.evaluate((button) => button.getBoundingClientRect().height),
    )
    .toBeLessThanOrEqual(20);
  await expect
    .poll(() =>
      entry
        .locator(".agent-transcript-entry-meta")
        .evaluate((meta) => getComputedStyle(meta).display),
    )
    .toBe("flex");
  await expect
    .poll(() =>
      entry.evaluate((element) => {
        const time = element.querySelector("time")?.getBoundingClientRect();
        const button = element.querySelector("button")?.getBoundingClientRect();
        if (!time || !button) {
          return false;
        }
        return (
          Math.abs(time.y + time.height / 2 - button.y - button.height / 2) < 1
        );
      }),
    )
    .toBe(true);

  const expandedHeight = await entry.evaluate(
    (element) => element.getBoundingClientRect().height,
  );
  await foldToggle.scrollIntoViewIfNeeded();
  await expect
    .poll(async () => {
      const bodyBox = await body.boundingBox();
      const buttonBox = await foldToggle.boundingBox();
      return Boolean(
        bodyBox &&
        buttonBox &&
        buttonBox.y >= bodyBox.y &&
        buttonBox.y + buttonBox.height <= bodyBox.y + bodyBox.height,
      );
    })
    .toBe(true);
  await page.screenshot({
    fullPage: false,
    path: testInfo.outputPath("desktop-expanded-bottom.png"),
  });

  await foldToggle.click();
  await expect(foldToggle).toHaveAttribute("aria-label", "展开消息：你");
  await expect(foldToggle).toHaveAttribute("aria-expanded", "false");
  await expect(preview).toBeVisible();
  await expect(entry).not.toContainText("GOAL-END-SENTINEL-UNIQUE");
  await expect(
    entry.locator('[data-testid="agent-transcript-markdown"]'),
  ).toHaveCount(0);
  const collapsedHeight = await entry.evaluate(
    (element) => element.getBoundingClientRect().height,
  );
  expect(collapsedHeight).toBeLessThan(expandedHeight / 2);

  await page.screenshot({
    fullPage: false,
    path: testInfo.outputPath("desktop-collapsed.png"),
  });

  await page
    .getByRole("button", { name: "全屏查看完整记录", exact: true })
    .click();
  await expect(page.locator(".agent-transcript-fullscreen")).toBeVisible();
  const fullscreenEntry = page.locator(
    '.agent-transcript-fullscreen [data-transcript-entry-id="long-goal-input"]',
  );
  await expect(
    fullscreenEntry.locator(".agent-transcript-fold-toggle"),
  ).toHaveAttribute("aria-label", "展开消息：你");
  await expect(fullscreenEntry).not.toContainText("GOAL-END-SENTINEL-UNIQUE");

  await page.keyboard.press("Escape");
  await expect(page.locator(".agent-transcript-fullscreen")).toHaveCount(0);
  await expect(foldToggle).toHaveAttribute("aria-label", "展开消息：你");

  await body.evaluate((element) => {
    element.scrollTop = 0;
    element.dispatchEvent(new Event("scroll", { bubbles: true }));
  });
  await expect(
    body.locator('[data-transcript-entry-id="older-context"]'),
  ).toBeVisible();
  await expect.poll(() => routeRequests).toContain("older-page");
  await expect(foldToggle).toHaveAttribute("aria-label", "展开消息：你");

  await foldToggle.focus();
  await page.keyboard.press("Enter");
  await expect(foldToggle).toHaveAttribute("aria-label", "折叠消息：你");
  await expect(foldToggle).toHaveAttribute("aria-expanded", "true");
  await expect(entry).toContainText("GOAL-END-SENTINEL-UNIQUE");

  await foldToggle.focus();
  await page.keyboard.press("Space");
  await expect(foldToggle).toHaveAttribute("aria-label", "展开消息：你");
  await expect(foldToggle).toHaveAttribute("aria-expanded", "false");
  await expect(entry).not.toContainText("GOAL-END-SENTINEL-UNIQUE");

  await page.getByRole("button", { name: "刷新" }).click();
  await expect(foldToggle).toHaveAttribute("aria-label", "展开消息：你");
  await expect(foldToggle).toHaveAttribute("aria-expanded", "false");
  await expect(entry).not.toContainText("GOAL-END-SENTINEL-UNIQUE");
});

test("mobile complete transcript can collapse long goal messages", async ({
  page,
}, testInfo) => {
  await page.setViewportSize({ width: 390, height: 844 });
  const session = makeSession({
    id: "mobile-fold-transcript",
    displayName: "Mobile Fold Transcript",
  });
  const longGoalText = [
    "/goal 手机端长输入折叠验证",
    ...Array.from(
      { length: 56 },
      (_, index) =>
        `mobile-goal-line-${String(index + 1).padStart(2, "0")} 这段输入模拟手机端查看很长的 goal 指令。`,
    ),
    "MOBILE-GOAL-END-SENTINEL",
  ].join("\n");

  await mockSessions(page, [session]);
  await mockGoalTranscript(page, session.id, { longGoalText });

  await page.goto("/?view=mobile");
  const logo = page.locator(".kanban-brand-logo");
  await expect(logo).toBeVisible();
  await expect
    .poll(() =>
      logo.evaluate((element) => (element as HTMLImageElement).naturalWidth),
    )
    .toBe(258);
  await expect
    .poll(() => page.evaluate(() => document.documentElement.scrollWidth))
    .toBe(390);
  await page.screenshot({
    path: testInfo.outputPath("mobile-brand.png"),
    animations: "disabled",
  });
  await page.getByRole("button", { name: "完整记录" }).click();

  const dialog = page.locator(".agent-transcript-dialog");
  const entry = dialog.locator('[data-transcript-entry-id="long-goal-input"]');
  const foldToggle = entry.locator(".agent-transcript-fold-toggle");
  await expect(dialog).toBeVisible();
  await expect(entry).toContainText("MOBILE-GOAL-END-SENTINEL");

  await foldToggle.scrollIntoViewIfNeeded();
  await expect(foldToggle).toHaveAttribute("aria-label", "折叠消息：你");
  await expect(foldToggle).toHaveAttribute("aria-expanded", "true");
  await page.screenshot({
    fullPage: false,
    path: testInfo.outputPath("mobile-expanded-bottom.png"),
  });

  await foldToggle.click();
  await expect(foldToggle).toHaveAttribute("aria-label", "展开消息：你");
  await expect(foldToggle).toHaveAttribute("aria-expanded", "false");
  await expect(
    entry.locator(".agent-transcript-collapsed-preview"),
  ).toBeVisible();
  await expect(entry).not.toContainText("MOBILE-GOAL-END-SENTINEL");
  await expect(
    entry.locator('[data-testid="agent-transcript-markdown"]'),
  ).toHaveCount(0);

  await page.screenshot({
    fullPage: false,
    path: testInfo.outputPath("mobile-collapsed.png"),
  });

  await foldToggle.focus();
  await page.keyboard.press("Enter");
  await expect(foldToggle).toHaveAttribute("aria-label", "折叠消息：你");
  await expect(foldToggle).toHaveAttribute("aria-expanded", "true");
  await expect(entry).toContainText("MOBILE-GOAL-END-SENTINEL");
});

test("fullscreen transcript scrolls with the wheel above the underlying terminal", async ({
  page,
}) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  const session = makeSession({
    id: "fullscreen-wheel",
    displayName: "Wheel transcript",
  });
  await mockSessions(page, [session]);
  await page.route(
    "**/api/agent-sessions/fullscreen-wheel/transcript**",
    (route) =>
      route.fulfill({
        json: {
          available: true,
          agentKind: "codex",
          sessionId: "codex-wheel-transcript",
          matchedBy: "session-id",
          updatedAt: "2026-09-07T00:00:00.000Z",
          hasMore: false,
          nextCursor: null,
          entries: Array.from({ length: 40 }, (_, index) => ({
            id: `wheel-${index}`,
            kind: "user",
            title: "你",
            timestamp: "2026-09-07T00:00:00.000Z",
            text: `记录 ${index}\n用于验证全屏记录的鼠标滚动。`,
            collapsedByDefault: false,
          })),
        },
      }),
  );
  await page.goto("/");
  await page
    .locator(".grid-card", {
      has: page.locator(".grid-card-name", { hasText: session.displayName }),
    })
    .dblclick();
  await page
    .getByRole("button", {
      name: `查看 ${session.displayName} 的完整记录`,
      exact: true,
    })
    .click();
  const terminal = page
    .locator(".focus-terminal-pane-terminal .xterm-screen")
    .first();
  await expect(terminal).toBeVisible();
  const bounds = await terminal.boundingBox();
  expect(bounds).not.toBeNull();
  await page
    .getByRole("button", { name: "全屏查看完整记录", exact: true })
    .click();
  const body = page.locator(
    ".agent-transcript-fullscreen .agent-transcript-body",
  );
  await expect(body).toBeVisible();
  await body.evaluate((element) => {
    element.scrollTop = 600;
  });
  await page.mouse.move(
    bounds!.x + bounds!.width / 2,
    bounds!.y + bounds!.height / 2,
  );
  const start = await body.evaluate((element) => element.scrollTop);
  await page.mouse.wheel(0, 400);
  await expect
    .poll(() => body.evaluate((element) => element.scrollTop))
    .toBeGreaterThan(start);
  const afterDown = await body.evaluate((element) => element.scrollTop);
  await page.mouse.wheel(0, -400);
  await expect
    .poll(() => body.evaluate((element) => element.scrollTop))
    .toBeLessThan(afterDown);
  await page.keyboard.press("Escape");
  await expect(page.locator(".agent-transcript-fullscreen")).toHaveCount(0);
  await expect(page.locator(".agent-transcript-panel")).toBeVisible();
});

test("complete transcript controls stay visible in a compact desktop side panel", async ({
  page,
}) => {
  await page.setViewportSize({ width: 880, height: 480 });
  const session = makeSession({
    id: "compact-transcript-session",
    displayName: "Compact Transcript Session",
  });
  await mockSessions(page, [session]);
  let transcriptRequests = 0;
  await page.route(
    "**/api/agent-sessions/compact-transcript-session/transcript**",
    async (route) => {
      transcriptRequests += 1;
      await route.fulfill({
        contentType: "application/json",
        body: JSON.stringify({
          available: true,
          agentKind: "codex",
          sessionId: "codex-compact-transcript",
          matchedBy: "session-id",
          updatedAt: "2026-08-27T00:00:00.000Z",
          hasMore: false,
          nextCursor: null,
          entries: [],
        }),
      });
    },
  );

  await page.goto("/");
  await page
    .locator(".grid-card", {
      has: page.locator(".grid-card-name", { hasText: session.displayName }),
    })
    .dblclick();
  await page.getByRole("button", { name: "完整记录" }).click();

  const panel = page.locator(".agent-transcript-panel");
  const refresh = page.getByRole("button", { name: "刷新" });
  const close = page.getByRole("button", { name: "关闭", exact: true });
  await expect(panel).toBeVisible();
  await expect(panel).toHaveAttribute(
    "aria-label",
    "Compact Transcript Session 完整记录",
  );

  for (const control of [refresh, close]) {
    const bounds = await control.boundingBox();
    expect(bounds).not.toBeNull();
    expect(bounds?.y ?? -1).toBeGreaterThanOrEqual(0);
    expect((bounds?.y ?? 0) + (bounds?.height ?? 0)).toBeLessThanOrEqual(480);
  }

  const transcriptRequestsBeforeRefresh = transcriptRequests;
  await refresh.click();
  await expect
    .poll(() => transcriptRequests)
    .toBeGreaterThan(transcriptRequestsBeforeRefresh);
  await close.click();
  await expect(panel).toHaveCount(0);
});

test("complete transcript follows the selected monitor pane", async ({
  page,
}) => {
  const transcriptRequests: string[] = [];
  await mockSessions(page, [
    makeSession({ id: "left-session", displayName: "Left Session" }),
    makeSession({ id: "right-session", displayName: "xh3_refmodel" }),
  ]);
  await page.route("**/api/agent-sessions/*/transcript**", async (route) => {
    const match = new URL(route.request().url()).pathname.match(
      /\/api\/agent-sessions\/([^/]+)\/transcript$/,
    );
    const sessionId = match?.[1] ?? "unknown-session";
    transcriptRequests.push(sessionId);
    await route.fulfill({
      contentType: "application/json",
      body: JSON.stringify({
        available: true,
        agentKind: "codex",
        sessionId: `codex-${sessionId}`,
        matchedBy: "session-id",
        updatedAt: "2026-08-25T00:00:00.000Z",
        hasMore: false,
        nextCursor: null,
        entries: [
          {
            id: `entry-${sessionId}`,
            timestamp: "2026-08-25T00:00:00.000Z",
            kind: "assistant",
            title: "Codex",
            text: sessionId,
            collapsedByDefault: false,
          },
        ],
      }),
    });
  });

  await page.goto("/");
  await page
    .locator(".grid-card", {
      has: page.locator(".grid-card-name", { hasText: "Left Session" }),
    })
    .dblclick();
  await expect(page.locator(".focus-main")).toBeVisible();
  await page
    .locator('[data-testid^="focus-page-tab-"][aria-pressed="true"]')
    .click();
  await page.getByRole("menuitemradio", { name: /左右双屏/ }).click();

  const rightPane = page.locator(
    '[data-terminal-pane-slot="terminal-monitor-slot-2"]',
  );
  await expect(rightPane).toHaveAttribute(
    "data-terminal-pane-session",
    "right-session",
  );
  await rightPane.locator(".focus-terminal-pane-header").click({
    position: { x: 10, y: 15 },
  });
  await expect(rightPane).toHaveAttribute("data-active-terminal-pane", "true");
  await expect(page.locator("[data-transcript-session-id]")).toHaveAttribute(
    "data-transcript-session-id",
    "right-session",
  );

  await page.getByRole("button", { name: "完整记录" }).click();
  await expect(page.locator(".agent-transcript-panel")).toHaveAttribute(
    "aria-label",
    "xh3_refmodel 完整记录",
  );
  await expect.poll(() => transcriptRequests.at(-1)).toBe("right-session");
  await expect(
    page.locator("[data-transcript-entry-id='entry-right-session']"),
  ).toHaveCount(1);
});

test("selects a top-middle-bottom three-pane monitor layout", async ({
  page,
}) => {
  await mockSessions(page, [
    makeSession({ id: "top-session", displayName: "Top Session" }),
    makeSession({ id: "middle-session", displayName: "Middle Session" }),
    makeSession({ id: "bottom-session", displayName: "Bottom Session" }),
  ]);

  await page.goto("/");
  await page
    .locator(".grid-card", {
      has: page.locator(".grid-card-name", { hasText: "Top Session" }),
    })
    .dblclick();
  await expect(page.locator(".focus-main")).toBeVisible();

  await page
    .locator('[data-testid^="focus-page-tab-"][aria-pressed="true"]')
    .click();
  await expect(
    page.getByRole("menuitemradio", { name: /上中下三屏/ }),
  ).toBeVisible();
  await page.getByRole("menuitemradio", { name: /上中下三屏/ }).click();

  const layout = page.locator(".focus-terminal-layout--triple-vertical");
  await expect(layout).toBeVisible();
  const panes = layout.locator(".focus-terminal-pane:visible");
  await expect(panes).toHaveCount(3);
  const boxes = await panes.evaluateAll((elements) =>
    elements.map((element) => {
      const box = element.getBoundingClientRect();
      return { x: box.x, y: box.y, width: box.width, height: box.height };
    }),
  );
  expect(boxes[0]?.width).toBeGreaterThan(0);
  expect(boxes[0]?.height).toBeGreaterThan(0);
  expect(boxes[1]?.x).toBeCloseTo(boxes[0]?.x ?? -1, 0);
  expect(boxes[2]?.x).toBeCloseTo(boxes[0]?.x ?? -1, 0);
  expect(boxes[1]?.y).toBeGreaterThan(boxes[0]?.y ?? Number.POSITIVE_INFINITY);
  expect(boxes[2]?.y).toBeGreaterThan(boxes[1]?.y ?? Number.POSITIVE_INFINITY);
});

test("group arrangement reveals a collapsed transcript panel for the active pane", async ({
  page,
}) => {
  const sessions = [
    makeSession({ id: "group-left-session", displayName: "CodeCharon Left" }),
    makeSession({ id: "group-right-session", displayName: "CodeCharon" }),
  ];
  const transcriptRequests: string[] = [];
  await mockSessions(page, sessions);
  await page.addInitScript(() => {
    localStorage.setItem(
      "coding-kanban-session-groups-v1",
      JSON.stringify({
        groups: [{ id: "group-codecharon", name: "CodeCharon" }],
        assignments: {
          "session:group-left-session": "group-codecharon",
          "session:group-right-session": "group-codecharon",
        },
        collapsedGroupIds: [],
      }),
    );
    localStorage.setItem(
      "terminal-monitor-workspace-v1",
      JSON.stringify({
        mode: "dual",
        arrangementMode: "group",
        arrangementGroupId: "group-codecharon",
        groupSessionOrderByGroupId: {},
        slots: [],
        activeSlotId: "terminal-monitor-slot-1",
        closedSlotIds: [],
      }),
    );
    localStorage.setItem(
      "file-browser-ui-state",
      JSON.stringify({
        width: 520,
        sideCollapsed: true,
        mainCollapsed: false,
      }),
    );
  });
  await page.route("**/api/agent-sessions/*/transcript**", async (route) => {
    const match = new URL(route.request().url()).pathname.match(
      /\/api\/agent-sessions\/([^/]+)\/transcript$/,
    );
    const sessionId = match?.[1] ?? "unknown-session";
    transcriptRequests.push(sessionId);
    await route.fulfill({
      contentType: "application/json",
      body: JSON.stringify({
        available: true,
        agentKind: "codex",
        sessionId: `codex-${sessionId}`,
        matchedBy: "session-id",
        updatedAt: "2026-09-04T00:00:00.000Z",
        hasMore: false,
        nextCursor: null,
        entries: [],
      }),
    });
  });

  await page.goto("/");
  await page
    .locator(".grid-card", {
      has: page.locator(".grid-card-name", { hasText: "CodeCharon Left" }),
    })
    .dblclick();

  const layout = page.locator(
    '.focus-terminal-layout[data-terminal-arrangement="group"]',
  );
  const rightPane = layout.locator(
    '[data-terminal-pane-session="group-right-session"]',
  );
  await expect(rightPane).toBeVisible();
  await rightPane.getByRole("button", { name: "设为输入" }).click();
  await expect(
    page.getByRole("button", { name: "查看 CodeCharon 的完整记录" }),
  ).toBeVisible();

  await page
    .getByRole("button", { name: "查看 CodeCharon 的完整记录" })
    .click();

  await expect(page.locator(".file-browser-shell")).not.toHaveClass(
    /file-browser-shell--collapsed/,
  );
  await expect(page.locator(".agent-transcript-panel")).toHaveAttribute(
    "aria-label",
    "CodeCharon 完整记录",
  );
  await expect
    .poll(() => transcriptRequests.at(-1))
    .toBe("group-right-session");

  await page.getByTestId("side-panel-collapse-toggle").click();
  await expect(page.locator(".file-browser-shell")).toHaveClass(
    /file-browser-shell--collapsed/,
  );
  await page
    .getByRole("button", { name: "查看 CodeCharon 的完整记录" })
    .click();
  await expect(page.locator(".file-browser-shell")).not.toHaveClass(
    /file-browser-shell--collapsed/,
  );
  await expect(page.locator(".agent-transcript-panel")).toHaveAttribute(
    "aria-label",
    "CodeCharon 完整记录",
  );
});

test("focused terminal reconnects after an unexpected WebSocket close and accepts input", async ({
  page,
}) => {
  const session = makeSession({
    id: "reconnect-session",
    displayName: "Reconnect Session",
    outputPreview: "ready",
  });
  await mockSessions(page, [session]);
  await page.goto("/");

  const card = page.locator(".grid-card", {
    has: page.locator(".grid-card-name", { hasText: session.displayName }),
  });
  await card.dblclick();
  await expect(page.locator(".focus-main")).toBeVisible();
  await expect.poll(() => terminalWebSocketUrls(page)).toHaveLength(1);

  await page.evaluate(() => {
    (
      window as Window & { __closeLatestTerminalWebSocket?: () => void }
    ).__closeLatestTerminalWebSocket?.();
  });

  await expect
    .poll(() => terminalWebSocketUrls(page), { timeout: 5_000 })
    .toHaveLength(2);

  const textarea = page.locator(
    '[data-active-terminal-pane="true"] .xterm-helper-textarea',
  );
  await textarea.click();
  await page.keyboard.type("reconnected-input");
  await expect
    .poll(async () => (await terminalWebSocketSends(page)).join(""))
    .toContain("reconnected-input");
});

test("focused terminal coalesces focus-report timers across burst output and cancels on unmount", async ({
  page,
}) => {
  const session = makeSession({
    id: "focus-report-burst-session",
    displayName: "Focus Report Burst Session",
    outputPreview: "ready",
  });
  await installFocusReportTimerTracking(page);
  await mockSessions(page, [session]);
  await page.goto("/");

  await page
    .locator(".grid-card", {
      has: page.locator(".grid-card-name", { hasText: session.displayName }),
    })
    .dblclick();
  await expect(page.locator(".focus-main")).toBeVisible();
  await expect.poll(() => terminalWebSocketUrls(page)).toHaveLength(1);

  const initialStats = await terminalFocusReportTimerStats(page);
  await emitTerminalWebSocketMessages(
    page,
    Array.from({ length: 8 }, (_, index) => `burst-output-${index}\r\n`),
  );
  const burstStats = await terminalFocusReportTimerStats(page);
  expect(burstStats.scheduled - initialStats.scheduled).toBeLessThanOrEqual(1);
  expect(burstStats.active).toBeLessThanOrEqual(1);

  await expect
    .poll(async () => (await terminalFocusReportTimerStats(page)).active)
    .toBe(0);

  const textarea = page.locator(
    '[data-active-terminal-pane="true"] .xterm-helper-textarea',
  );
  await textarea.click();
  await page.keyboard.type("focus-report-input");
  await expect
    .poll(async () => (await terminalWebSocketSends(page)).join(""))
    .toContain("focus-report-input");

  const beforeUnmount = await terminalFocusReportTimerStats(page);
  await page.evaluate(() => {
    const emit = (
      window as Window & {
        __emitTerminalWebSocketMessages?: (messages: string[]) => void;
      }
    ).__emitTerminalWebSocketMessages;
    emit?.(["pending-before-unmount-1\r\n", "pending-before-unmount-2\r\n"]);
    document.querySelector<HTMLButtonElement>(".focus-exit-btn")?.click();
  });
  await expect(page.locator(".agent-grid")).toBeVisible();
  await page.waitForTimeout(30);
  const afterUnmount = await terminalFocusReportTimerStats(page);
  expect(afterUnmount.scheduled - beforeUnmount.scheduled).toBeLessThanOrEqual(
    1,
  );
  expect(afterUnmount.fired - beforeUnmount.fired).toBe(0);
  expect(afterUnmount.active).toBe(0);
});

test("remote tmux panes enable browser mouse reports when the remote handshake omits them", async ({
  page,
}) => {
  const session = makeSession({
    id: "remote-tmux-mouse-session",
    displayName: "research_26",
    sourceType: "remote-connect",
    sshTarget: { host: "remote.test", port: 22, username: "developer" },
    transportRef: {
      runtimeId: "ssh-pty:remote-tmux-mouse",
      tmuxSession: "research_26",
    },
    outputPreview: "remote tmux ready",
  });
  await mockSessions(page, [session]);
  await page.goto("/");

  await page
    .locator(".grid-card", {
      has: page.locator(".grid-card-name", { hasText: session.displayName }),
    })
    .dblclick();

  const terminal = page.locator(".focus-main .terminal-view-live");
  const screen = terminal.locator(".xterm-screen");
  await expect(terminal).toBeVisible();
  await expect(screen).toBeVisible();
  await expect
    .poll(() =>
      page.evaluate(() => {
        const terminalElement = document.querySelector(
          ".focus-main .terminal-view-live",
        ) as
          | (HTMLElement & {
              __xterm?: { modes?: { mouseTrackingMode?: string } };
            })
          | null;
        return terminalElement?.__xterm?.modes?.mouseTrackingMode ?? "none";
      }),
    )
    .not.toBe("none");

  const box = await screen.boundingBox();
  if (!box) {
    throw new Error("remote tmux terminal screen has no bounding box");
  }
  await screen.click({
    position: {
      x: Math.min(90, box.width / 2),
      y: Math.min(50, box.height / 2),
    },
  });

  await expect
    .poll(async () => {
      const sends = await terminalWebSocketSends(page);
      return sends.some((frame) => /\u001b\[<0;\d+;\d+[mM]/.test(frame));
    })
    .toBeTruthy();
});

test("activating the other monitor pane keeps both terminal instances mounted", async ({
  page,
}) => {
  const focusRequestSessionIds: string[] = [];
  page.on("request", (request) => {
    if (!request.url().endsWith("/api/agent-sessions/focus")) {
      return;
    }
    const body = request.postDataJSON() as { agentSessionId?: string } | null;
    if (body?.agentSessionId) {
      focusRequestSessionIds.push(body.agentSessionId);
    }
  });

  await mockSessions(page, [
    makeSession({
      id: "left-session",
      displayName: "Left Session",
      outputPreview: "left ready",
    }),
    makeSession({
      id: "right-session",
      displayName: "Right Session",
      outputPreview: "right ready",
    }),
  ]);
  await page.goto("/");

  await page
    .locator(".grid-card", {
      has: page.locator(".grid-card-name", { hasText: "Left Session" }),
    })
    .dblclick();
  await expect.poll(() => focusRequestSessionIds).toHaveLength(1);
  await page
    .locator('[data-testid^="focus-page-tab-"][aria-pressed="true"]')
    .click();
  await page.getByRole("menuitemradio", { name: /左右双屏/ }).click();
  await page.keyboard.press("Escape");

  const leftPane = page.locator(
    '[data-terminal-pane-slot="terminal-monitor-slot-1"]',
  );
  const rightPane = page.locator(
    '[data-terminal-pane-slot="terminal-monitor-slot-2"]',
  );
  const leftTerminal = leftPane.locator(".terminal-view-live");
  const rightTerminal = rightPane.locator(".terminal-view-live");
  await expect(leftTerminal).toHaveCount(1);
  await expect(rightTerminal).toHaveCount(1);
  await expect.poll(() => terminalWebSocketUrls(page)).toHaveLength(2);

  await leftTerminal.evaluate((element) => {
    const terminalElement = element as HTMLElement & {
      __testXterm?: object;
      __xterm?: object;
    };
    terminalElement.__testXterm = terminalElement.__xterm;
  });
  await rightTerminal.evaluate((element) => {
    const terminalElement = element as HTMLElement & {
      __testXterm?: object;
      __xterm?: object;
    };
    terminalElement.__testXterm = terminalElement.__xterm;
  });

  await leftTerminal.evaluate((element) => {
    const terminalElement = element as HTMLElement & {
      __testRefreshCount?: number;
      __xterm?: {
        refresh: (start: number, end: number) => void;
      };
    };
    const terminal = terminalElement.__xterm;
    if (!terminal) {
      throw new Error("Left xterm instance is missing");
    }
    const refresh = terminal.refresh.bind(terminal);
    terminalElement.__testRefreshCount = 0;
    terminal.refresh = (start, end) => {
      terminalElement.__testRefreshCount =
        (terminalElement.__testRefreshCount ?? 0) + 1;
      refresh(start, end);
    };
  });
  await rightTerminal.evaluate((element) => {
    const terminalElement = element as HTMLElement & {
      __testRefreshCount?: number;
      __xterm?: {
        refresh: (start: number, end: number) => void;
      };
    };
    const terminal = terminalElement.__xterm;
    if (!terminal) {
      throw new Error("Right xterm instance is missing");
    }
    const refresh = terminal.refresh.bind(terminal);
    terminalElement.__testRefreshCount = 0;
    terminal.refresh = (start, end) => {
      terminalElement.__testRefreshCount =
        (terminalElement.__testRefreshCount ?? 0) + 1;
      refresh(start, end);
    };
  });
  await page.waitForTimeout(100);

  const focusRequestCountBeforePaneActivation = focusRequestSessionIds.length;
  const refreshCountsBeforePaneActivation = await Promise.all([
    leftTerminal.evaluate(
      (element) =>
        (element as HTMLElement & { __testRefreshCount?: number })
          .__testRefreshCount ?? 0,
    ),
    rightTerminal.evaluate(
      (element) =>
        (element as HTMLElement & { __testRefreshCount?: number })
          .__testRefreshCount ?? 0,
    ),
  ]);
  await rightPane.locator(".focus-terminal-pane-header").click({
    position: { x: 10, y: 15 },
  });
  await expect(rightPane).toHaveAttribute("data-active-terminal-pane", "true");
  await expect(leftPane).toHaveAttribute("data-active-terminal-pane", "false");
  await expect
    .poll(() =>
      leftTerminal.evaluate((element) => {
        const terminalElement = element as HTMLElement & {
          __testXterm?: object;
          __xterm?: object;
        };
        return terminalElement.__testXterm === terminalElement.__xterm;
      }),
    )
    .toBe(true);
  await expect
    .poll(() =>
      rightTerminal.evaluate((element) => {
        const terminalElement = element as HTMLElement & {
          __testXterm?: object;
          __xterm?: object;
        };
        return terminalElement.__testXterm === terminalElement.__xterm;
      }),
    )
    .toBe(true);
  await expect.poll(() => terminalWebSocketUrls(page)).toHaveLength(2);
  expect(focusRequestSessionIds).toHaveLength(
    focusRequestCountBeforePaneActivation,
  );
  expect(
    await Promise.all([
      leftTerminal.evaluate(
        (element) =>
          (element as HTMLElement & { __testRefreshCount?: number })
            .__testRefreshCount ?? 0,
      ),
      rightTerminal.evaluate(
        (element) =>
          (element as HTMLElement & { __testRefreshCount?: number })
            .__testRefreshCount ?? 0,
      ),
    ]),
  ).toEqual(refreshCountsBeforePaneActivation);
});

test("split layouts do not render unavailable sessions as black live panes", async ({
  page,
}) => {
  await mockSessions(page, [
    makeSession({
      id: "offline-session",
      displayName: "Offline Session",
      connectionState: "offline",
      interactionState: "detached",
      outputPreview: "恢复失败：tmux 会话不存在或当前不可访问",
    }),
    makeSession({
      id: "focused-session",
      displayName: "Focused Session",
      outputPreview: "focused ready",
    }),
  ]);
  await page.goto("/");

  await page
    .locator(".grid-card", {
      has: page.locator(".grid-card-name", { hasText: "Focused Session" }),
    })
    .dblclick();
  await page
    .locator('[data-testid^="focus-page-tab-"][aria-pressed="true"]')
    .click();
  await page.getByRole("menuitemradio", { name: /左右双屏/ }).click();

  const unavailablePane = page.locator(
    '[data-terminal-pane-session="offline-session"]',
  );
  await expect(unavailablePane).toBeVisible();
  await expect(unavailablePane.locator(".terminal-view-live")).toHaveCount(0);
  await expect(unavailablePane.locator(".terminal-preview")).toBeVisible();
  await expect(unavailablePane).toContainText("恢复失败");
  await expect.poll(() => terminalWebSocketUrls(page)).toHaveLength(1);
});

test("split layouts fill available sessions before stale sessions", async ({
  page,
}) => {
  await mockSessions(page, [
    makeSession({
      id: "offline-session",
      displayName: "Offline Session",
      connectionState: "offline",
      interactionState: "detached",
      outputPreview: "恢复失败：tmux 会话不存在或当前不可访问",
    }),
    makeSession({
      id: "focused-session",
      displayName: "Focused Session",
    }),
    makeSession({
      id: "available-session",
      displayName: "Available Session",
    }),
  ]);
  await page.goto("/");

  await page
    .locator(".grid-card", {
      has: page.locator(".grid-card-name", { hasText: "Focused Session" }),
    })
    .dblclick();
  await page
    .locator('[data-testid^="focus-page-tab-"][aria-pressed="true"]')
    .click();
  await page.getByRole("menuitemradio", { name: /左右双屏/ }).click();

  const layout = page.locator(".focus-terminal-layout--dual");
  await expect(
    layout.locator('[data-terminal-pane-session="available-session"]'),
  ).toBeVisible();
  await expect(
    layout.locator('[data-terminal-pane-session="offline-session"]'),
  ).toHaveCount(0);
  await expect.poll(() => terminalWebSocketUrls(page)).toHaveLength(2);
});

test("focused terminal retries a WebSocket that never finishes connecting", async ({
  page,
}) => {
  const session = makeSession({
    id: "connecting-session",
    displayName: "Connecting Session",
    outputPreview: "ready",
  });
  await mockSessions(page, [session], { stalledTerminalConnections: 1 });
  await page.goto("/");

  const card = page.locator(".grid-card", {
    has: page.locator(".grid-card-name", { hasText: session.displayName }),
  });
  await card.dblclick();
  await expect(page.locator(".focus-main")).toBeVisible();
  await expect
    .poll(() => terminalWebSocketUrls(page), { timeout: 6_000 })
    .toHaveLength(2);

  const textarea = page.locator(
    '[data-active-terminal-pane="true"] .xterm-helper-textarea',
  );
  await textarea.click();
  await page.keyboard.type("recovered-from-connecting");
  await expect
    .poll(async () => (await terminalWebSocketSends(page)).join(""))
    .toContain("recovered-from-connecting");
});

test("multi-pane layout bounds initial replays and keeps queued panes visible", async ({
  page,
}) => {
  const sessions = Array.from({ length: 8 }, (_, index) =>
    makeSession({
      id: `multi-load-session-${index + 1}`,
      displayName: `Multi Load ${index + 1}`,
      outputPreview: `preview ${index + 1}`,
    }),
  );
  await page.setViewportSize({ width: 1920, height: 1080 });
  await mockSessions(page, sessions, {
    mockTerminalHttpStream: true,
    stalledTerminalConnections: 2,
  });
  await page.goto("/");

  await page
    .locator(".grid-card", {
      has: page.locator(".grid-card-name", { hasText: "Multi Load 1" }),
    })
    .dblclick();
  await page
    .locator('[data-testid^="focus-page-tab-"][aria-pressed="true"]')
    .click();
  await page.getByRole("menuitemradio", { name: /八屏/ }).click();
  await page.keyboard.press("Escape");

  const layout = page.locator(".focus-terminal-layout--eight");
  await expect(layout.locator("[data-terminal-pane-session]")).toHaveCount(8);
  await expect.poll(() => terminalWebSocketUrls(page)).toHaveLength(2);
  await expect(layout.locator(".terminal-pane-loading-status")).toHaveCount(8);
  await expect(
    layout.locator('[data-terminal-render-mode="loading"]'),
  ).toHaveCount(6);

  await expect
    .poll(() => terminalWebSocketUrls(page), { timeout: 8_000 })
    .toHaveLength(8);
  await expect
    .poll(() => terminalHttpStreamSubscriptions(page), { timeout: 8_000 })
    .toHaveLength(2);
  await expect(layout.locator('[data-terminal-ready="true"]')).toHaveCount(8);
  await expect(layout.locator(".terminal-pane-loading-status")).toHaveCount(0);
  expect(await maximumPendingTerminalReplays(page)).toBeLessThanOrEqual(2);
  expect(await terminalWebSocketUrls(page)).toEqual(
    expect.arrayContaining(
      sessions.map((session) =>
        expect.stringMatching(
          new RegExp(
            `/agent-sessions/${session.id}/terminal\\?replayBytes=524288$`,
          ),
        ),
      ),
    ),
  );
  expect(await terminalHttpStreamSubscriptions(page)).toEqual([
    "multi-load-session-1",
    "multi-load-session-2",
  ]);
});

test("manual layout switches reuse terminal sockets already opened on this page", async ({
  page,
}) => {
  const sessions = Array.from({ length: 6 }, (_, index) =>
    makeSession({
      id: `retained-layout-session-${index + 1}`,
      displayName: `Retained Layout ${index + 1}`,
      outputPreview: `preview ${index + 1}`,
    }),
  );
  await page.setViewportSize({ width: 1920, height: 1080 });
  await mockSessions(page, sessions);
  await page.goto("/");

  await page
    .locator(".grid-card", {
      has: page.locator(".grid-card-name", { hasText: "Retained Layout 1" }),
    })
    .dblclick();
  await page
    .locator('[data-testid^="focus-page-tab-"][aria-pressed="true"]')
    .click();
  await page.getByRole("menuitemradio", { name: /六屏/ }).click();
  await page.keyboard.press("Escape");

  const layout = page.locator(".focus-terminal-layout");
  await expect(layout.locator("[data-terminal-pane-session]")).toHaveCount(6);
  await expect
    .poll(() => terminalWebSocketUrls(page), { timeout: 8_000 })
    .toHaveLength(6);
  expect(await closedTerminalWebSocketUrls(page)).toHaveLength(0);

  await page
    .locator('[data-testid^="focus-page-tab-"][aria-pressed="true"]')
    .click();
  await page.getByRole("menuitemradio", { name: /单屏/ }).click();
  await page.keyboard.press("Escape");
  await expect(layout.locator("[data-terminal-pane-session]")).toHaveCount(1);
  await expect(layout.locator(".focus-terminal-pane:visible")).toHaveCount(1);
  await expect.poll(() => terminalWebSocketUrls(page)).toHaveLength(6);
  await expect.poll(() => closedTerminalWebSocketUrls(page)).toHaveLength(5);
  expect(await closedTerminalWebSocketUrls(page)).toEqual(
    expect.arrayContaining(
      sessions
        .slice(1)
        .map((session) =>
          expect.stringMatching(
            new RegExp(
              `/agent-sessions/${session.id}/terminal\\?replayBytes=524288$`,
            ),
          ),
        ),
    ),
  );

  await page
    .locator('[data-testid^="focus-page-tab-"][aria-pressed="true"]')
    .click();
  await page.getByRole("menuitemradio", { name: /六屏/ }).click();
  await page.keyboard.press("Escape");
  await expect(layout.locator("[data-terminal-pane-session]")).toHaveCount(6);
  await expect(layout.locator(".focus-terminal-pane:visible")).toHaveCount(6);
  await expect.poll(() => terminalWebSocketUrls(page)).toHaveLength(11);
  const urls = await terminalWebSocketUrls(page);
  const countForSession = (sessionId: string) =>
    urls.filter((url) => url.includes(`/agent-sessions/${sessionId}/terminal`))
      .length;
  expect(countForSession("retained-layout-session-1")).toBe(1);
  for (const session of sessions.slice(1)) {
    expect(countForSession(session.id)).toBe(2);
  }
  expect(await closedTerminalWebSocketUrls(page)).toHaveLength(5);
});

test("narrow multi-pane layouts preserve terminal height and scroll the pane list", async ({
  page,
}) => {
  const sessions = Array.from({ length: 6 }, (_, index) =>
    makeSession({
      id: `narrow-layout-session-${index + 1}`,
      displayName: `Narrow Layout ${index + 1}`,
      outputPreview: `preview ${index + 1}`,
    }),
  );
  await page.setViewportSize({ width: 760, height: 800 });
  await mockSessions(page, sessions);
  await page.goto("/");

  await page
    .locator(".grid-card", {
      has: page.locator(".grid-card-name", { hasText: "Narrow Layout 1" }),
    })
    .dblclick();
  await page
    .locator('[data-testid^="focus-page-tab-"][aria-pressed="true"]')
    .click();
  await page.getByRole("menuitemradio", { name: /六屏/ }).click();

  const layout = page.locator(".focus-terminal-layout--six");
  await expect(layout.locator(".focus-terminal-pane")).toHaveCount(6);
  const metrics = await layout.evaluate((element) => {
    const pane = element.querySelector<HTMLElement>(".focus-terminal-pane");
    const style = getComputedStyle(element);
    return {
      clientHeight: element.clientHeight,
      columnCount: style.gridTemplateColumns.split(" ").length,
      overflowY: style.overflowY,
      paneHeight: pane?.getBoundingClientRect().height ?? 0,
      scrollHeight: element.scrollHeight,
    };
  });
  expect(metrics.columnCount).toBe(1);
  expect(metrics.overflowY).toBe("auto");
  expect(metrics.paneHeight).toBeGreaterThanOrEqual(
    metrics.clientHeight * 0.45,
  );
  expect(metrics.scrollHeight).toBeGreaterThan(metrics.clientHeight * 2.5);

  await layout.hover();
  await page.mouse.wheel(0, 320);
  await expect
    .poll(() => layout.evaluate((element) => element.scrollTop))
    .toBeGreaterThan(0);
});

test("grid sorts sessions into four status columns and stacks them on narrow screens", async ({
  page,
}) => {
  await page.setViewportSize({ width: 1280, height: 720 });
  await mockSessions(page, [
    makeSession({
      id: "response-session",
      displayName: "Needs Response",
      interactionState: "awaiting_input",
    }),
    makeSession({
      id: "working-session",
      displayName: "Working Session",
      interactionState: "running",
    }),
    makeSession({
      id: "review-session",
      displayName: "Review Session",
      interactionState: "idle",
      hasUnreadCompletion: true,
    }),
    makeSession({
      id: "ready-session",
      displayName: "Ready Session",
      interactionState: "idle",
    }),
    makeSession({
      id: "exited-session",
      displayName: "Exited Session",
      interactionState: "exited",
    }),
    makeSession({
      id: "available-session",
      displayName: "Available Session",
      interactionState: "detached",
    }),
  ]);

  await page.goto("/");

  const board = page.getByTestId("agent-grid");
  const response = board.locator('[data-kanban-column="response"]');
  const executing = board.locator('[data-kanban-column="executing"]');
  const review = board.locator('[data-kanban-column="review"]');
  const ready = board.locator('[data-kanban-column="ready"]');

  await expect(board.locator(".agent-kanban-column")).toHaveCount(4);
  await expect(response).toContainText("需响应1");
  await expect(response).toContainText("Needs Response");
  await expect(response).not.toContainText("Review Session");
  await expect(executing).toContainText("执行中1");
  await expect(executing).toContainText("Working Session");
  await expect(review).toContainText("待验收1");
  await expect(review).toContainText("Review Session");
  await expect(ready).toContainText("可继续3");
  await expect(ready).toContainText("Ready Session");
  await expect(ready).toContainText("Exited Session");
  await expect(ready).toContainText("Available Session");
  await expect
    .poll(() =>
      board.evaluate(
        (element) =>
          getComputedStyle(element).gridTemplateColumns.split(" ").length,
      ),
    )
    .toBe(4);

  await page.setViewportSize({ width: 800, height: 720 });

  await expect
    .poll(() =>
      board.evaluate(
        (element) =>
          getComputedStyle(element).gridTemplateColumns.split(" ").length,
      ),
    )
    .toBe(1);
  await expect
    .poll(async () => {
      const responseBox = await response.boundingBox();
      const executingBox = await executing.boundingBox();
      return Boolean(
        responseBox && executingBox && executingBox.y > responseBox.y,
      );
    })
    .toBe(true);
});

test("viewing an unread completion moves it from review to ready", async ({
  page,
}) => {
  await mockSessions(page, [
    makeSession({
      id: "review-session",
      displayName: "Review Result",
      interactionState: "idle",
      hasUnreadCompletion: true,
    }),
  ]);

  await page.goto("/");

  const review = page.locator('[data-kanban-column="review"]');
  const ready = page.locator('[data-kanban-column="ready"]');
  await expect(review).toContainText("Review Result");
  await expect(review).toContainText("待验收");

  await page.locator(".grid-card", { hasText: "Review Result" }).dblclick();
  await expect(page.locator(".focus-view")).toBeVisible();
  await page.getByRole("button", { name: "返回宫格" }).click();

  await expect(ready).toContainText("Review Result");
  await expect(review).not.toContainText("Review Result");
});

test("viewing a response-required session keeps it in response", async ({
  page,
}) => {
  await mockSessions(page, [
    makeSession({
      id: "response-required-session",
      displayName: "Answer Required",
      interactionState: "awaiting_input",
    }),
  ]);

  await page.goto("/");

  const response = page.locator('[data-kanban-column="response"]');
  await expect(response).toContainText("Answer Required");

  await page.locator(".grid-card", { hasText: "Answer Required" }).dblclick();
  await expect(page.locator(".focus-view")).toBeVisible();
  await page.getByRole("button", { name: "返回宫格" }).click();

  await expect(response).toContainText("Answer Required");
  await expect(page.locator('[data-kanban-column="ready"]')).not.toContainText(
    "Answer Required",
  );
});

test("opening an unread completion on mobile acknowledges it", async ({
  page,
}) => {
  await mockSessions(page, [
    makeSession({
      id: "mobile-review-session",
      displayName: "Mobile Review Result",
      interactionState: "idle",
      hasUnreadCompletion: true,
    }),
  ]);

  await page.goto("/?view=mobile");

  await expect(page.locator(".mobile-workbench-page")).toContainText(
    "Mobile Review Result",
  );
  await page.getByRole("link", { name: "电脑端 Coding Kanban" }).click();

  const review = page.locator('[data-kanban-column="review"]');
  const ready = page.locator('[data-kanban-column="ready"]');
  await expect(ready).toContainText("Mobile Review Result");
  await expect(review).not.toContainText("Mobile Review Result");
});

test("monitor session switcher groups choices and marks occupied panes", async ({
  page,
}) => {
  const sessions = [
    makeSession({ id: "session-alpha", displayName: "Alpha" }),
    makeSession({ id: "session-beta", displayName: "Beta" }),
    makeSession({ id: "session-gamma", displayName: "Gamma" }),
    makeSession({ id: "session-delta", displayName: "Delta" }),
    ...[
      "Epsilon",
      "Zeta",
      "Eta",
      "Theta",
      "Iota",
      "Kappa",
      "Lambda",
      "Mu",
      "Nu",
      "Xi",
      "Omicron",
      "Pi",
    ].map((displayName) =>
      makeSession({
        id: `session-${displayName.toLowerCase()}`,
        displayName,
      }),
    ),
  ];
  await mockSessions(page, sessions);
  await page.addInitScript(
    ({ sessionIds }) => {
      localStorage.setItem(
        "coding-kanban-session-groups-v1",
        JSON.stringify({
          groups: [
            { id: "group-research", name: "模型与量化" },
            { id: "group-platform", name: "工程与平台" },
          ],
          assignments: {
            "session:session-alpha": "group-research",
            "session:session-beta": "group-research",
            "session:session-epsilon": "group-research",
            "session:session-zeta": "group-research",
            "session:session-eta": "group-research",
            "session:session-theta": "group-research",
            "session:session-gamma": "group-platform",
            "session:session-iota": "group-platform",
          },
          collapsedGroupIds: [],
        }),
      );
      localStorage.setItem(
        "terminal-monitor-workspace-v1",
        JSON.stringify({
          mode: "dual",
          slots: [
            { id: "terminal-monitor-slot-1", sessionId: sessionIds[0] },
            { id: "terminal-monitor-slot-2", sessionId: sessionIds[1] },
          ],
          activeSlotId: "terminal-monitor-slot-1",
          closedSlotIds: [],
        }),
      );
    },
    { sessionIds: sessions.map((session) => session.id) },
  );
  await page.goto("/");

  const alphaCard = page.locator(".grid-card", {
    has: page.locator(".grid-card-name", { hasText: "Alpha" }),
  });
  await alphaCard.dblclick();

  const firstPane = page.locator(
    '[data-terminal-pane-slot="terminal-monitor-slot-1"]',
  );
  const firstPaneSwitcher = firstPane.getByRole("combobox", {
    name: "选择第 1 个监控终端",
  });
  await expect(firstPaneSwitcher).toHaveAttribute(
    "title",
    "点击切换第 1 个窗格会话",
  );
  const switcherAppearance = await firstPaneSwitcher.evaluate((element) => {
    const style = getComputedStyle(element);
    return {
      height: element.getBoundingClientRect().height,
      fontSize: Number.parseFloat(style.fontSize),
      fontWeight: Number.parseInt(style.fontWeight, 10),
      borderColor: style.borderTopColor,
      textAlign: style.textAlign,
    };
  });
  expect(switcherAppearance.height).toBeGreaterThanOrEqual(34);
  expect(switcherAppearance.fontSize).toBeGreaterThanOrEqual(12);
  expect(switcherAppearance.fontWeight).toBeGreaterThanOrEqual(700);
  expect(switcherAppearance.borderColor).not.toBe("rgba(255, 255, 255, 0.22)");
  expect(switcherAppearance.textAlign).toBe("center");
  await firstPaneSwitcher.click();

  const menu = page.getByRole("dialog", {
    name: "切换第 1 个监控终端",
  });
  await expect(menu).toBeVisible();
  const searchInput = menu.getByRole("searchbox", {
    name: "搜索会话或分组",
  });
  await expect(searchInput).toBeFocused();
  await searchInput.fill("平台");
  await expect(
    menu.locator('[data-terminal-switch-group-id="group-platform"]'),
  ).toContainText("工程与平台2");
  await expect(
    menu.locator('[data-terminal-switch-group-id="group-research"]'),
  ).toHaveCount(0);
  await searchInput.fill("Delta");
  await expect(
    menu.locator('[data-terminal-switch-group-id="__ungrouped__"]'),
  ).toContainText("未分组1");
  await expect(
    menu.locator('[data-terminal-switch-session-id="session-delta"]'),
  ).toBeVisible();
  await searchInput.fill("");
  const groupedList = menu.getByRole("listbox", {
    name: "第 1 个终端可选会话",
  });
  await expect(
    groupedList.locator(":scope > [data-terminal-switch-group-id]"),
  ).toHaveCount(3);
  await expect(
    menu.locator('[data-terminal-switch-group-id="group-research"]'),
  ).toContainText("模型与量化6");
  await expect(
    menu.locator('[data-terminal-switch-group-id="group-platform"]'),
  ).toContainText("工程与平台2");
  await expect(
    menu.locator('[data-terminal-switch-group-id="__ungrouped__"]'),
  ).toContainText("未分组8");
  await expect(
    menu.locator('[data-terminal-switch-session-id="session-alpha"]'),
  ).toContainText("当前");
  await expect(
    menu.locator('[data-terminal-switch-session-id="session-beta"]'),
  ).toContainText("窗格 2");
  await expect(
    menu.locator('[data-terminal-switch-session-id="session-beta"]'),
  ).toBeDisabled();
  await groupedList.evaluate((element) => {
    element.scrollTop = 0;
  });
  await groupedList.hover();
  await page.mouse.wheel(0, 420);
  await expect
    .poll(() => groupedList.evaluate((element) => element.scrollTop))
    .toBeGreaterThan(0);
  const researchHeader = menu
    .locator('[data-terminal-switch-group-id="group-research"]')
    .locator(".terminal-session-switch-group-header");
  await groupedList.evaluate((element) => {
    element.scrollTop = 96;
  });
  await expect
    .poll(async () => {
      const [listBox, headerBox, paddingTop] = await Promise.all([
        groupedList.boundingBox(),
        researchHeader.boundingBox(),
        groupedList.evaluate((element) =>
          Number.parseFloat(getComputedStyle(element).paddingTop),
        ),
      ]);
      return Math.abs(
        (headerBox?.y ?? -1000) - (listBox?.y ?? 1000) - paddingTop,
      );
    })
    .toBeLessThan(3);

  const platformHeader = menu
    .locator('[data-terminal-switch-group-id="group-platform"]')
    .locator(".terminal-session-switch-group-header");
  await groupedList.evaluate((element) => {
    const platformGroup = element.querySelector<HTMLElement>(
      '[data-terminal-switch-group-id="group-platform"]',
    );
    if (!platformGroup) {
      throw new Error("platform group is missing");
    }
    const paddingTop = Number.parseFloat(getComputedStyle(element).paddingTop);
    element.scrollTop +=
      platformGroup.getBoundingClientRect().top -
      element.getBoundingClientRect().top -
      paddingTop +
      12;
  });
  await expect
    .poll(async () => {
      const [listBox, headerBox, paddingTop] = await Promise.all([
        groupedList.boundingBox(),
        platformHeader.boundingBox(),
        groupedList.evaluate((element) =>
          Number.parseFloat(getComputedStyle(element).paddingTop),
        ),
      ]);
      return Math.abs(
        (headerBox?.y ?? -1000) - (listBox?.y ?? 1000) - paddingTop,
      );
    })
    .toBeLessThan(3);
  await expect
    .poll(async () => {
      const [researchBox, platformBox] = await Promise.all([
        researchHeader.boundingBox(),
        platformHeader.boundingBox(),
      ]);
      return (researchBox?.y ?? 1000) < (platformBox?.y ?? -1000);
    })
    .toBe(true);
  const finalUngroupedOption = menu.locator(
    '[data-terminal-switch-session-id="session-pi"]',
  );
  await finalUngroupedOption.scrollIntoViewIfNeeded();
  await expect(finalUngroupedOption).toBeVisible();

  await menu
    .locator('[data-terminal-switch-session-id="session-delta"]')
    .click();
  await expect(firstPane).toHaveAttribute(
    "data-terminal-pane-session",
    "session-delta",
  );
  await expect(menu).toBeHidden();

  const secondPane = page.locator(
    '[data-terminal-pane-slot="terminal-monitor-slot-2"]',
  );
  await secondPane
    .getByRole("combobox", { name: "选择第 2 个监控终端" })
    .click();
  await page
    .locator('[data-terminal-switch-session-id="session-beta"]')
    .click();
  await expect(firstPane).toHaveAttribute("data-active-terminal-pane", "true");
  await expect(secondPane).toHaveAttribute(
    "data-active-terminal-pane",
    "false",
  );
});

test("a new grouped page supports a full-size single pane and restores its input target", async ({
  page,
}) => {
  const groupedSessions = [1, 2, 3].map((index) =>
    makeSession({
      id: `single-group-${index}`,
      displayName: `Single group ${index}`,
    }),
  );
  const outsideSession = makeSession({
    id: "single-group-outside",
    displayName: "Outside the single group",
  });
  await page.route("**/api/**", (route) => route.fulfill({ json: {} }));
  await mockSessions(page, [outsideSession, ...groupedSessions]);
  await page.route("**/api/session-groups", (route) =>
    route.fulfill({
      json: {
        initialized: true,
        revision: 1,
        groups: [{ id: "single-group", name: "单屏验证组" }],
        assignments: Object.fromEntries(
          groupedSessions.map(({ id }) => [`session:${id}`, "single-group"]),
        ),
        collapsedGroupIds: [],
      },
    }),
  );

  await page.goto("/?mode=terminal");
  await page
    .locator(".grid-card", { hasText: outsideSession.displayName })
    .dblclick();
  const layout = page.locator(".focus-terminal-layout");
  const defaultPage = page.getByTestId("focus-page-tab-terminal-monitor-page-1");
  const groupPage = page.getByTestId("focus-page-tab-terminal-monitor-page-2");
  const single = page.getByRole("menuitemradio", { name: /^单屏/ });
  const dual = page.getByRole("menuitemradio", { name: /^左右双屏/ });
  const activePane = layout.locator('[data-active-terminal-pane="true"]');

  await defaultPage.click();
  await dual.click();
  await page.getByTestId("focus-page-add").click();
  await groupPage.click();
  await page.getByRole("menuitemradio", { name: /^分组：单屏验证组/ }).click();

  await expect(single).toBeEnabled();
  await expect(single).toHaveAttribute("aria-checked", "true");
  await expect(groupPage.locator(".focus-page-tab-count")).toHaveText("1");
  await expect(layout).toHaveAttribute("data-terminal-arrangement", "group");
  await expect(layout).toHaveClass(/\bfocus-terminal-layout--single\b/);
  await expect(layout.locator("[data-terminal-pane-session]")).toHaveCount(3);
  await expect(
    layout.locator(`[data-terminal-pane-session="${outsideSession.id}"]`),
  ).toHaveCount(0);
  const panes = await layout
    .locator("[data-terminal-pane-session]")
    .evaluateAll((items) =>
      items.map((item) => {
        const { height, left, top, width } = item.getBoundingClientRect();
        return { height, left, top, width };
      }),
    );
  const layoutHeight = await layout.evaluate((element) => element.clientHeight);
  for (const pane of panes) {
    expect(pane.height).toBeCloseTo(layoutHeight, 0);
    expect(pane.left).toBeCloseTo(panes[0].left, 0);
    expect(pane.width).toBeCloseTo(panes[0].width, 0);
  }
  expect(panes[1].top).toBeGreaterThanOrEqual(panes[0].top + panes[0].height);

  await groupPage.click();
  await layout.hover();
  await page.mouse.wheel(0, 160);
  await expect
    .poll(() => layout.evaluate(({ scrollTop }) => scrollTop))
    .toBeGreaterThan(0);
  await expect(activePane).toHaveAttribute(
    "data-terminal-pane-session",
    groupedSessions[0].id,
  );

  await page.getByTestId("focus-sidebar-collapse-toggle").click();
  const target = groupedSessions[2];
  await page
    .getByRole("button", { name: `切换到会话 ${target.displayName}` })
    .click();
  await expect(activePane).toHaveAttribute(
    "data-terminal-pane-session",
    target.id,
  );
  await expect(activePane).toBeInViewport({ ratio: 0.98 });

  await groupPage.click();
  await dual.click();
  await expect(layout).toHaveClass(/\bfocus-terminal-layout--dual\b/);
  await single.click();
  await expect(activePane).toBeInViewport({ ratio: 0.98 });

  await defaultPage.click();
  await expect(layout).toHaveAttribute("data-terminal-arrangement", "manual");
  await expect(layout).toHaveClass(/\bfocus-terminal-layout--dual\b/);
  await groupPage.click();
  await expect(activePane).toHaveAttribute(
    "data-terminal-pane-session",
    target.id,
  );

  await page.reload();
  await expect(groupPage).toHaveAttribute("aria-pressed", "true");
  await expect(layout).toHaveClass(/\bfocus-terminal-layout--single\b/);
  await expect(layout).toHaveAttribute("data-terminal-arrangement", "group");
  await expect(activePane).toHaveAttribute(
    "data-terminal-pane-session",
    target.id,
  );
  await expect(activePane).toBeInViewport({ ratio: 0.98 });
});

test("group arrangement renders only one group and scrolls through overflow", async ({
  page,
}) => {
  const groupedSessions = Array.from({ length: 6 }, (_, index) =>
    makeSession({
      id: `group-session-${index + 1}`,
      displayName: `Research ${index + 1}`,
    }),
  );
  const outsideSession = makeSession({
    id: "outside-session",
    displayName: "Outside group",
  });
  const sessions = [...groupedSessions, outsideSession];

  await page.route("**/api/**", (route) => route.fulfill({ json: {} }));
  await mockSessions(page, sessions);
  await page.route("**/api/session-groups", (route) =>
    route.fulfill({
      json: {
        initialized: true,
        revision: 1,
        groups: [{ id: "group-research", name: "研究" }],
        assignments: Object.fromEntries(
          groupedSessions.map(({ id }) => [`session:${id}`, "group-research"]),
        ),
        collapsedGroupIds: [],
      },
    }),
  );
  await page.addInitScript(() => {
    if (!localStorage.getItem("terminal-monitor-workspace-v1")) {
      localStorage.setItem(
        "terminal-monitor-workspace-v1",
        JSON.stringify({
          mode: "triple",
          arrangementMode: "manual",
          arrangementGroupId: null,
          slots: [],
          activeSlotId: "terminal-monitor-slot-1",
          closedSlotIds: [],
        }),
      );
    }
  });
  await page.goto("/");

  await page
    .locator(".grid-card", {
      has: page.locator(".grid-card-name", { hasText: "Research 1" }),
    })
    .dblclick();

  const activePage = page.locator(
    '[data-testid^="focus-page-tab-"][aria-pressed="true"]',
  );
  await activePage.click();
  await page.getByRole("menuitemradio", { name: /分组：研究/ }).click();
  await expect(
    page.getByRole("menuitemradio", { name: /分组：研究/ }),
  ).toHaveAttribute("aria-checked", "true");
  await expect(
    page.getByRole("menuitemradio", { name: /^单屏/ }),
  ).toBeEnabled();
  await activePage.click();

  const layout = page.locator(
    '.focus-terminal-layout[data-terminal-arrangement="group"]',
  );
  await expect(layout).toBeVisible();
  await expect(layout).toHaveAttribute(
    "data-terminal-scroll-mode",
    "wheel-layout-shift-terminal",
  );
  await expect(layout.locator("[data-terminal-pane-session]")).toHaveCount(6);
  await expect(
    layout.locator('[data-terminal-pane-session="outside-session"]'),
  ).toHaveCount(0);
  await expect(
    layout.locator('[data-active-terminal-pane="true"]'),
  ).toHaveAttribute("data-terminal-pane-session", "group-session-1");

  await expect
    .poll(() =>
      layout.evaluate((element) => element.scrollHeight - element.clientHeight),
    )
    .toBeGreaterThan(20);
  await layout.hover();
  await page.mouse.wheel(0, 420);
  await expect
    .poll(() => layout.evaluate((element) => element.scrollTop))
    .toBeGreaterThan(0);

  const scrollState = await layout.evaluate((element) => ({
    scrollTop: element.scrollTop,
    maxScrollTop: element.scrollHeight - element.clientHeight,
  }));
  expect(scrollState.scrollTop).toBeLessThan(scrollState.maxScrollTop);

  const firstPane = layout.locator(
    '[data-terminal-pane-session="group-session-1"]',
  );
  await firstPane
    .getByRole("combobox", { name: "选择第 1 个监控终端" })
    .click();
  const switcher = page.getByRole("dialog", {
    name: "切换第 1 个监控终端",
  });
  await expect(switcher).toBeVisible();
  await expect(
    switcher.locator('[data-terminal-switch-session-id="outside-session"]'),
  ).toHaveCount(0);
  const fifthSessionOption = switcher.locator(
    '[data-terminal-switch-session-id="group-session-5"]',
  );
  await expect(fifthSessionOption).toBeEnabled();
  await fifthSessionOption.click();
  const placementActions = page.getByTestId(
    "terminal-session-placement-actions",
  );
  await expect(placementActions).toContainText("Research 5");
  await expect(
    placementActions.getByRole("button", { name: "跳到对应位置" }),
  ).toBeVisible();
  await expect(
    placementActions.getByRole("button", { name: "与当前位置交换" }),
  ).toBeVisible();
  await placementActions
    .getByRole("button", { name: "跳到对应位置" })
    .press("Escape");
  await expect(placementActions).toBeHidden();
  await expect(switcher.getByRole("searchbox")).toBeFocused();
  await fifthSessionOption.click();
  await placementActions.getByRole("button", { name: "跳到对应位置" }).click();
  await expect(
    layout.locator(
      '[data-terminal-pane-session="group-session-5"][data-active-terminal-pane="true"]',
    ),
  ).toHaveCount(1);
  await expect
    .poll(() => layout.evaluate((element) => element.scrollTop))
    .toBeGreaterThan(0);
  await expect(
    layout
      .locator("[data-terminal-pane-session]")
      .evaluateAll((panes) =>
        panes.map((pane) => pane.getAttribute("data-terminal-pane-session")),
      ),
  ).resolves.toEqual(groupedSessions.map((session) => session.id));

  const firstVisualPane = layout.locator("[data-terminal-pane-session]").nth(0);
  await firstVisualPane
    .getByRole("combobox", { name: "选择第 1 个监控终端" })
    .click();
  await page
    .getByRole("dialog", { name: "切换第 1 个监控终端" })
    .locator('[data-terminal-switch-session-id="group-session-6"]')
    .click();
  await page
    .getByTestId("terminal-session-placement-actions")
    .getByRole("button", { name: "与当前位置交换" })
    .click();

  const expectedSwappedOrder = [
    "group-session-6",
    "group-session-2",
    "group-session-3",
    "group-session-4",
    "group-session-5",
    "group-session-1",
  ];
  await expect(
    layout
      .locator("[data-terminal-pane-session]")
      .evaluateAll((panes) =>
        panes.map((pane) => pane.getAttribute("data-terminal-pane-session")),
      ),
  ).resolves.toEqual(expectedSwappedOrder);
  await expect(firstVisualPane).toHaveAttribute(
    "data-terminal-pane-session",
    "group-session-6",
  );
  await expect(firstVisualPane).toHaveAttribute(
    "data-active-terminal-pane",
    "true",
  );
  await expect
    .poll(() =>
      page.evaluate(() => {
        const raw = localStorage.getItem("terminal-monitor-pages-v1");
        if (!raw) return null;
        const { activePageId, pages } = JSON.parse(raw) as {
          activePageId: string;
          pages: Array<{
            id: string;
            state: {
              arrangementGroupId: string | null;
              arrangementMode: string;
              groupSessionOrderByGroupId: Record<string, string[]>;
            };
          }>;
        };
        const state = pages.find(({ id }) => id === activePageId)?.state;
        if (!state) return null;
        return {
          arrangementGroupId: state.arrangementGroupId ?? null,
          arrangementMode: state.arrangementMode ?? null,
          order: state.groupSessionOrderByGroupId?.["group-research"] ?? null,
        };
      }),
    )
    .toEqual({
      arrangementGroupId: "group-research",
      arrangementMode: "group",
      order: expectedSwappedOrder,
    });

  await page.reload();
  const restoredLayout = page.locator(
    '.focus-terminal-layout[data-terminal-arrangement="group"]',
  );
  await expect(restoredLayout).toBeVisible();
  await expect(
    restoredLayout
      .locator("[data-terminal-pane-session]")
      .evaluateAll((panes) =>
        panes.map((pane) => pane.getAttribute("data-terminal-pane-session")),
      ),
  ).resolves.toEqual(expectedSwappedOrder);
});

test("renders distinct group colors consistently across board and switcher", async ({
  page,
}) => {
  const sessions = Array.from({ length: 14 }, (_, index) =>
    makeSession({
      id: `color-session-${index}`,
      displayName: `Color Session ${index}`,
    }),
  );
  const groups = sessions.map((_, index) => ({
    id: `color-group-${index}`,
    name: `颜色组 ${index}`,
  }));

  await mockSessions(page, sessions);
  await page.addInitScript(
    ({ groups: configuredGroups, sessionIds }) => {
      localStorage.setItem(
        "coding-kanban-session-groups-v1",
        JSON.stringify({
          groups: configuredGroups,
          assignments: Object.fromEntries(
            sessionIds.map((sessionId, index) => [
              `session:${sessionId}`,
              `color-group-${index}`,
            ]),
          ),
          collapsedGroupIds: [],
        }),
      );
    },
    { groups, sessionIds: sessions.map((session) => session.id) },
  );
  await page.goto("/");

  const boardHeaders = page.locator(
    '.session-group-header[data-session-group-id^="color-group-"]',
  );
  await expect(boardHeaders).toHaveCount(groups.length);
  const headingAppearance = await boardHeaders.first().evaluate((element) => {
    const headerStyle = getComputedStyle(element);
    const heading = element.querySelector<HTMLElement>(
      ".session-group-heading",
    );
    const name = element.querySelector<HTMLElement>(".session-group-name");
    const headerBox = element.getBoundingClientRect();
    const headingBox = heading?.getBoundingClientRect();
    return {
      display: headerStyle.display,
      fontSize: Number.parseFloat(
        getComputedStyle(name as HTMLElement).fontSize,
      ),
      fontWeight: Number.parseInt(
        getComputedStyle(name as HTMLElement).fontWeight,
        10,
      ),
      textAlign: getComputedStyle(name as HTMLElement).textAlign,
      centerOffset: Math.abs(
        (headingBox?.left ?? 0) +
          (headingBox?.width ?? 0) / 2 -
          (headerBox.left + headerBox.width / 2),
      ),
    };
  });
  expect(headingAppearance.display).toBe("grid");
  expect(headingAppearance.fontSize).toBeGreaterThanOrEqual(16);
  expect(headingAppearance.fontWeight).toBeGreaterThanOrEqual(700);
  expect(headingAppearance.textAlign).toBe("center");
  expect(headingAppearance.centerOffset).toBeLessThan(12);
  const boardColors = await boardHeaders.evaluateAll((elements) =>
    elements.map((element) =>
      getComputedStyle(element)
        .getPropertyValue("--session-group-accent")
        .trim(),
    ),
  );
  expect(new Set(boardColors).size).toBe(groups.length);

  await page.locator(".grid-card").first().dblclick();
  const firstPane = page.locator(
    '[data-terminal-pane-slot="terminal-monitor-slot-1"]',
  );
  await firstPane
    .getByRole("combobox", { name: "选择第 1 个监控终端" })
    .click();

  const menu = page.getByRole("dialog", {
    name: "切换第 1 个监控终端",
  });
  const switchGroups = menu.locator(
    '.terminal-session-switch-group[data-terminal-switch-group-id^="color-group-"]',
  );
  await expect(switchGroups).toHaveCount(groups.length);
  const switcherColors = await switchGroups.evaluateAll((elements) =>
    elements.map((element) =>
      getComputedStyle(element)
        .getPropertyValue("--terminal-switch-group-accent")
        .trim(),
    ),
  );
  expect(new Set(switcherColors).size).toBe(groups.length);
  expect(switcherColors).toEqual(boardColors);
});

test("keeps a session in its group after a restarted snapshot changes runtime ids", async ({
  page,
}) => {
  const initialSession = makeSession({
    id: "stable-session",
    displayName: "Restarted Session",
    agentSessionId: "agent-before",
    transportRef: {
      runtimeId: "pty:1001",
      tmuxSession: "stable-tmux",
      tmuxPane: "%1",
    },
  });
  const restoredSession = {
    ...initialSession,
    agentSessionId: "agent-after",
    transportRef: {
      runtimeId: "pty:2048",
      tmuxSession: "stable-tmux",
      tmuxPane: "%2",
    },
  };
  let currentSession = initialSession;

  await installTrackingWebSocket(page);
  await page.route("**/api/ssh-hosts", async (route) => {
    await route.fulfill({
      contentType: "application/json",
      body: JSON.stringify({ hosts: [] }),
    });
  });
  await page.route("**/api/agent-sessions", async (route) => {
    if (route.request().method() !== "GET") {
      await route.continue();
      return;
    }

    await route.fulfill({
      contentType: "application/json",
      body: JSON.stringify(buildSnapshot([currentSession])),
    });
  });
  await page.addInitScript(() => {
    localStorage.setItem(
      "coding-kanban-session-groups-v1",
      JSON.stringify({
        groups: [{ id: "group-research", name: "模型与量化" }],
        assignments: {
          "session:stable-session": "group-research",
          "agent-session:agent-before": "group-research",
        },
        collapsedGroupIds: [],
      }),
    );
  });

  await page.goto("/");
  const groupSection = page.locator(".agent-group-section").filter({
    has: page.locator('[data-session-group-id="group-research"]'),
  });
  await expect(groupSection).toContainText("Restarted Session");

  currentSession = restoredSession;
  await page.reload();
  await expect(
    page.locator(".agent-group-section").filter({
      has: page.locator('[data-session-group-id="group-research"]'),
    }),
  ).toContainText("Restarted Session");
});

test("preview mode toggle restores full terminal previews on demand", async ({
  page,
}) => {
  await mockSessions(page, [
    makeSession({
      id: "alpha-session",
      displayName: "Alpha Session",
      outputPreview: "alpha ready",
    }),
    makeSession({
      id: "beta-session",
      displayName: "Beta Session",
      outputPreview: "beta ready",
    }),
  ]);

  await page.goto("/");

  await openResourceSettings(page);
  const toggle = page.getByTestId("terminal-preview-mode-toggle");
  const toggleLabel = toggle.locator("span").first();
  await expect(toggleLabel).toHaveText("轻量预览：开");
  expect(await terminalWebSocketUrls(page)).toEqual([]);

  await toggle.click();

  await expect(toggleLabel).toHaveText("完整预览");
  await expect(page.locator(".grid-card-terminal .terminal-view")).toHaveCount(
    2,
  );
  await expect(
    page.locator(".grid-card-terminal .terminal-preview"),
  ).toHaveCount(0);
  await expect
    .poll(() => terminalWebSocketUrls(page))
    .toContainEqual(expect.stringContaining("/alpha-session/terminal"));
  expect(await terminalWebSocketUrls(page)).toContainEqual(
    expect.stringContaining("/beta-session/terminal"),
  );
  await expect
    .poll(() =>
      page.evaluate(() => localStorage.getItem("terminal-preview-mode")),
    )
    .toBe("full");
});

test("grid virtualizes full terminal previews when many tmux sessions are joined", async ({
  page,
}) => {
  const sessions = Array.from({ length: 30 }, (_, index) =>
    makeSession({
      id: `bulk-session-${index + 1}`,
      displayName: `Bulk Session ${index + 1}`,
      outputPreview: `bulk ${index + 1} ready`,
      sourceType: "remote-tmux-discovered",
      transportRef: {
        tmuxSession: `bulk-${index + 1}`,
      },
    }),
  );

  await page.setViewportSize({ width: 1280, height: 720 });
  await mockSessions(page, sessions);
  await page.goto("/");

  await openResourceSettings(page);
  await page.getByTestId("terminal-preview-mode-toggle").click();

  const grid = page.getByTestId("agent-grid");
  await expect(grid).toHaveAttribute("data-virtualized", "true");
  await expect
    .poll(async () =>
      page.locator(".grid-card-terminal .terminal-view").count(),
    )
    .toBeGreaterThan(0);

  const initiallyMountedCards = await page.locator(".grid-card").count();
  const initiallyMountedTerminals = await page
    .locator(".grid-card-terminal .terminal-view")
    .count();
  expect(initiallyMountedCards).toBeLessThan(sessions.length);
  expect(initiallyMountedTerminals).toBeLessThan(sessions.length);
  expect((await terminalWebSocketUrls(page)).length).toBeLessThan(
    sessions.length,
  );

  await grid.evaluate((element) => {
    element.scrollTop = element.scrollHeight;
    element.dispatchEvent(new Event("scroll", { bubbles: true }));
  });

  await expect(
    page.locator(".grid-card", { hasText: "Bulk Session 30" }),
  ).toBeVisible();
});

test("VS Code preserve-state profile restores full terminal previews for running panes", async ({
  page,
}) => {
  await mockSessions(page, [
    makeSession({
      id: "alpha-session",
      displayName: "Alpha Session",
      outputPreview: "alpha ready",
    }),
    makeSession({
      id: "beta-session",
      displayName: "Beta Session",
      outputPreview: "beta ready",
    }),
  ]);

  await page.goto("/");

  await openResourceSettings(page);
  const vscodeProfileToggle = page.getByTestId("vscode-cache-mode-toggle");
  const vscodeProfileLabel = vscodeProfileToggle.locator("span").first();
  await expect(vscodeProfileLabel).toHaveText("VS Code 省内存");
  const terminalPreviewToggle = page.getByTestId(
    "terminal-preview-mode-toggle",
  );
  const terminalPreviewLabel = terminalPreviewToggle.locator("span").first();
  await expect(terminalPreviewLabel).toHaveText("轻量预览：开");
  await expect(
    page.locator(".grid-card-terminal .terminal-preview"),
  ).toHaveCount(2);
  expect(await terminalWebSocketUrls(page)).toEqual([]);

  await vscodeProfileToggle.click();

  await expect(vscodeProfileLabel).toHaveText("VS Code 保持状态");
  await expect(terminalPreviewLabel).toHaveText("完整预览");
  await expect(page.locator(".grid-card-terminal .terminal-view")).toHaveCount(
    2,
  );
  await expect(
    page.locator(".grid-card-terminal .terminal-preview"),
  ).toHaveCount(0);
  await expect
    .poll(() => terminalWebSocketUrls(page))
    .toContainEqual(expect.stringContaining("/alpha-session/terminal"));
  expect(await terminalWebSocketUrls(page)).toContainEqual(
    expect.stringContaining("/beta-session/terminal"),
  );
  await expect
    .poll(() =>
      page.evaluate(() => localStorage.getItem("vscode-iframe-cache-mode")),
    )
    .toBe("preserve-state");
  await expect
    .poll(() =>
      page.evaluate(() => localStorage.getItem("terminal-preview-mode")),
    )
    .toBe("full");
});

test("focus view keeps every sidebar card lightweight while only the main pane opens a real terminal", async ({
  page,
}) => {
  await mockSessions(page, [
    makeSession({
      id: "focused-session",
      displayName: "Focused Session",
      outputPreview: "focused ready",
    }),
    makeSession({
      id: "sidebar-session",
      displayName: "Sidebar Session",
      outputPreview: "sidebar ready",
    }),
  ]);

  await page.goto("/");

  const focusedCard = page.locator(".grid-card", {
    has: page.locator(".grid-card-name", { hasText: "Focused Session" }),
  });
  await expect(focusedCard).toBeVisible();
  await focusedCard.dblclick();

  await expect(
    page.locator(".focus-main-terminal .terminal-view-live"),
  ).toBeVisible();
  await expect(
    page.locator(".focus-sidebar-terminal .terminal-preview"),
  ).toHaveCount(2);
  await expect(
    page.locator(".focus-sidebar-terminal .terminal-view"),
  ).toHaveCount(0);
  await expect(
    page.getByTestId("terminal-preview-focused-session"),
  ).toContainText("focused ready");
  await expect(
    page.getByTestId("terminal-preview-sidebar-session"),
  ).toContainText("sidebar ready");

  await expect
    .poll(() => terminalWebSocketUrls(page))
    .toContainEqual(expect.stringContaining("/focused-session/terminal"));
  expect(await terminalWebSocketUrls(page)).not.toContainEqual(
    expect.stringContaining("/sidebar-session/terminal"),
  );
});

test("single pane reuses a warm terminal and closes its transport after idle expiry", async ({
  page,
}) => {
  await mockSessions(page, [
    makeSession({ id: "alpha-session", displayName: "Alpha Session" }),
    makeSession({ id: "beta-session", displayName: "Beta Session" }),
  ]);

  await page.goto("/");
  await page.locator(".grid-card", { hasText: "Alpha Session" }).dblclick();
  await expect
    .poll(() => terminalWebSocketUrls(page))
    .toContainEqual(expect.stringContaining("/alpha-session/terminal"));

  const pane = page.locator(
    '[data-terminal-pane-slot="terminal-monitor-slot-1"]',
  );
  await expect(
    pane.locator('[data-terminal-cache-active="true"] .terminal-view-live'),
  ).toBeVisible();
  await pane
    .locator('[data-terminal-cache-active="true"] .terminal-view-live')
    .evaluate((element) => {
      (window as any).__warmTerminal = (element as any).__xterm;
    });
  await pane.getByRole("combobox").click();
  await page
    .locator('[data-terminal-switch-session-id="beta-session"]')
    .click();

  await expect
    .poll(() => terminalWebSocketUrls(page))
    .toContainEqual(expect.stringContaining("/beta-session/terminal"));
  await expect(
    pane.locator('[data-terminal-cache-active="true"]'),
  ).toHaveAttribute("data-terminal-ready", "true");
  await expect
    .poll(
      async () =>
        (await terminalWebSocketUrls(page)).filter((url) =>
          url.includes("/beta-session/terminal"),
        ).length,
    )
    .toBe(1);
  await pane
    .locator('[data-terminal-cache-active="true"] .terminal-view-live')
    .evaluate((element) => {
      (window as any).__warmBetaTerminal = (element as any).__xterm;
    });
  expect(await closedTerminalWebSocketUrls(page)).not.toContainEqual(
    expect.stringContaining("/alpha-session/terminal"),
  );
  await pane.getByRole("combobox").click();
  await page
    .locator('[data-terminal-switch-session-id="alpha-session"]')
    .click();
  await expect(
    pane.locator('[data-terminal-cache-active="true"] .terminal-view-live'),
  ).toBeVisible();
  expect(
    await pane
      .locator('[data-terminal-cache-active="true"] .terminal-view-live')
      .evaluate(
        (element) =>
          Boolean((window as any).__warmTerminal) &&
          (element as any).__xterm === (window as any).__warmTerminal,
      ),
  ).toBe(true);
  expect(
    (await terminalWebSocketUrls(page)).filter((url) =>
      url.includes("/alpha-session/terminal"),
    ),
  ).toHaveLength(1);
  await expect(
    pane.locator('[data-terminal-cache-active="false"] .terminal-view-live'),
  ).toHaveCount(1);
  expect(
    await pane
      .locator('[data-terminal-cache-active="false"] .terminal-view-live')
      .evaluate(
        (element) =>
          (element as any).__xterm === (window as any).__warmBetaTerminal,
      ),
  ).toBe(true);
  expect(
    (await terminalWebSocketUrls(page)).filter((url) =>
      url.includes("/beta-session/terminal"),
    ),
  ).toHaveLength(1);
  expect(await closedTerminalWebSocketUrls(page)).not.toContainEqual(
    expect.stringContaining("/beta-session/terminal"),
  );
  await expect
    .poll(() => closedTerminalWebSocketUrls(page), { timeout: 20_000 })
    .toContainEqual(expect.stringContaining("/beta-session/terminal"));
});

test("top font-size slider adjusts the focused terminal font size", async ({
  page,
}) => {
  await mockSessions(page, [
    makeSession({
      id: "focused-session",
      displayName: "Focused Session",
      outputPreview: "focused ready",
    }),
  ]);

  await page.goto("/");

  const focusedCard = page.locator(".grid-card", {
    has: page.locator(".grid-card-name", { hasText: "Focused Session" }),
  });
  await expect(focusedCard).toBeVisible();
  await focusedCard.dblclick();

  await expect(
    page.locator(".focus-main-terminal .terminal-view-live"),
  ).toBeVisible();
  await expect.poll(() => focusedTerminalFontSize(page)).toBe(14);

  const slider = page.getByTestId("terminal-font-size-slider");
  await expect(slider).toBeVisible();
  await expect(slider).toHaveValue("14");

  await dragRangeToValue(page, slider, 21);
  await expect
    .poll(async () => Number(await slider.inputValue()))
    .toBeGreaterThan(18);

  const selectedFontSize = Number(await slider.inputValue());
  await expect.poll(() => focusedTerminalFontSize(page)).toBe(selectedFontSize);
  await expect
    .poll(() => page.evaluate(() => localStorage.getItem("terminal-font-size")))
    .toBe(String(selectedFontSize));
});

test("top font-size slider defers terminal resize until the drag is released", async ({
  page,
}) => {
  await mockSessions(page, [
    makeSession({
      id: "deferred-font-session",
      displayName: "Deferred Font Session",
      outputPreview: "deferred font ready",
    }),
  ]);

  await page.goto("/");

  const focusedCard = page.locator(".grid-card", {
    has: page.locator(".grid-card-name", { hasText: "Deferred Font Session" }),
  });
  await expect(focusedCard).toBeVisible();
  await focusedCard.dblclick();

  await expect(
    page.locator(".focus-main-terminal .terminal-view-live"),
  ).toBeVisible();
  await expect.poll(() => focusedTerminalFontSize(page)).toBe(14);
  await expect
    .poll(() => page.evaluate(() => localStorage.getItem("terminal-font-size")))
    .toBe("14");

  const slider = page.getByTestId("terminal-font-size-slider");
  await expect(slider).toBeVisible();
  await expect(slider).toHaveValue("14");

  await dragRangeToValueBeforeRelease(page, slider, 21);
  await expect
    .poll(async () => Number(await slider.inputValue()))
    .toBeGreaterThan(18);
  const selectedFontSize = Number(await slider.inputValue());

  await expect.poll(() => focusedTerminalFontSize(page)).toBe(14);
  await expect
    .poll(() => page.evaluate(() => localStorage.getItem("terminal-font-size")))
    .toBe("14");

  await page.mouse.up();

  await expect.poll(() => focusedTerminalFontSize(page)).toBe(selectedFontSize);
  await expect
    .poll(() => page.evaluate(() => localStorage.getItem("terminal-font-size")))
    .toBe(String(selectedFontSize));
});

test("focus monitor panes accept dragged sidebar sessions and swap dragged panes", async ({
  page,
}) => {
  await mockSessions(page, [
    makeSession({
      id: "alpha-session",
      displayName: "Alpha Session",
      outputPreview: "alpha ready",
    }),
    makeSession({
      id: "beta-session",
      displayName: "Beta Session",
      outputPreview: "beta ready",
    }),
    makeSession({
      id: "gamma-session",
      displayName: "Gamma Session",
      outputPreview: "gamma ready",
    }),
  ]);

  await page.goto("/");

  await page
    .locator(".grid-card", {
      has: page.locator(".grid-card-name", { hasText: "Alpha Session" }),
    })
    .dblclick();
  await page
    .locator('[data-testid^="focus-page-tab-"][aria-pressed="true"]')
    .click();
  await page.getByRole("menuitemradio", { name: /左右双屏/ }).click();

  const firstPane = page.locator(
    '[data-terminal-pane-slot="terminal-monitor-slot-1"]',
  );
  const secondPane = page.locator(
    '[data-terminal-pane-slot="terminal-monitor-slot-2"]',
  );

  await expect(firstPane).toHaveAttribute(
    "data-terminal-pane-session",
    "alpha-session",
  );
  await expect(secondPane).toHaveAttribute(
    "data-terminal-pane-session",
    "beta-session",
  );

  await dragElementToPane(
    page,
    '[data-session-id="gamma-session"] .focus-sidebar-card-header',
    '[data-terminal-pane-slot="terminal-monitor-slot-1"]',
  );

  await expect(firstPane).toHaveAttribute(
    "data-terminal-pane-session",
    "gamma-session",
  );
  await expect(secondPane).toHaveAttribute(
    "data-terminal-pane-session",
    "beta-session",
  );
  await expect(
    page.locator(".focus-sidebar-card", { hasText: "Alpha Session" }),
  ).toBeVisible();

  await dragElementToPane(
    page,
    '[data-terminal-pane-slot="terminal-monitor-slot-1"] .focus-terminal-pane-header',
    '[data-terminal-pane-slot="terminal-monitor-slot-2"]',
  );

  await expect(firstPane).toHaveAttribute(
    "data-terminal-pane-session",
    "beta-session",
  );
  await expect(secondPane).toHaveAttribute(
    "data-terminal-pane-session",
    "gamma-session",
  );
});

test("links sidebar cards to monitor panes without moving monitored sessions", async ({
  page,
}) => {
  await mockSessions(page, [
    makeSession({
      id: "alpha-session",
      displayName: "alpha",
      outputPreview: "alpha ready",
      transportRef: {
        runtimeId: "tmux:alpha",
        tmuxSession: "alpha",
      },
    }),
    makeSession({
      id: "beta-session",
      displayName: "Beta Session",
      outputPreview: "beta ready",
    }),
    makeSession({
      id: "gamma-session",
      displayName: "Gamma Session",
      outputPreview: "gamma ready",
    }),
  ]);

  await page.goto("/");
  await page
    .locator(".grid-card", {
      has: page.locator(".grid-card-name", { hasText: "alpha" }),
    })
    .dblclick();
  await page
    .locator('[data-testid^="focus-page-tab-"][aria-pressed="true"]')
    .click();
  await page.getByRole("menuitemradio", { name: /左右双屏/ }).click();

  const firstPane = page.locator(
    '[data-terminal-pane-slot="terminal-monitor-slot-1"]',
  );
  const secondPane = page.locator(
    '[data-terminal-pane-slot="terminal-monitor-slot-2"]',
  );
  const alphaCard = page.locator(
    '.focus-sidebar-card[data-session-id="alpha-session"]',
  );
  const betaCard = page.locator(
    '.focus-sidebar-card[data-session-id="beta-session"]',
  );
  const gammaCard = page.locator(
    '.focus-sidebar-card[data-session-id="gamma-session"]',
  );

  await expect(alphaCard).toHaveAttribute("data-monitor-index", "1");
  await expect(alphaCard.locator(".focus-sidebar-card-name")).toHaveText(
    "alpha",
  );
  await expect(alphaCard.locator(".focus-sidebar-transport-tag")).toHaveText(
    "tmux",
  );
  await expect(betaCard.locator(".focus-sidebar-transport-tag")).toHaveCount(0);
  await expect(alphaCard).toHaveAttribute(
    "data-active-monitor-session",
    "true",
  );
  await expect(firstPane).toHaveCSS(
    "border-top-color",
    "rgba(255, 152, 0, 0.95)",
  );
  await expect(alphaCard).toHaveCSS(
    "border-top-color",
    "rgba(255, 152, 0, 0.95)",
  );
  await expect(betaCard).toHaveAttribute("data-monitor-index", "2");
  await expect(gammaCard).not.toHaveAttribute("data-monitor-index", /.+/);

  await betaCard.click();
  await expect(secondPane).toHaveAttribute("data-active-terminal-pane", "true");
  await expect(betaCard).toHaveAttribute("data-active-monitor-session", "true");
  await expect(betaCard).toHaveCSS(
    "border-top-color",
    "rgba(255, 152, 0, 0.95)",
  );
  await expect(firstPane).toHaveAttribute(
    "data-terminal-pane-session",
    "alpha-session",
  );
  await expect(secondPane).toHaveAttribute(
    "data-terminal-pane-session",
    "beta-session",
  );

  await gammaCard.click();
  await expect(firstPane).toHaveAttribute(
    "data-terminal-pane-session",
    "alpha-session",
  );
  await expect(secondPane).toHaveAttribute(
    "data-terminal-pane-session",
    "gamma-session",
  );
  await expect(gammaCard).toHaveAttribute("data-monitor-index", "2");
  await expect(gammaCard).toHaveAttribute(
    "data-active-monitor-session",
    "true",
  );
  await expect(betaCard).not.toHaveAttribute("data-monitor-index", /.+/);
});

test("focus sidebar double-click replaces the active monitor pane only once", async ({
  page,
}) => {
  await mockSessions(page, [
    makeSession({
      id: "alpha-session",
      displayName: "Alpha Session",
      outputPreview: "alpha ready",
    }),
    makeSession({
      id: "beta-session",
      displayName: "Beta Session",
      outputPreview: "beta ready",
    }),
    makeSession({
      id: "gamma-session",
      displayName: "Gamma Session",
      outputPreview: "gamma ready",
    }),
  ]);

  await page.goto("/");

  await page
    .locator(".grid-card", {
      has: page.locator(".grid-card-name", { hasText: "Alpha Session" }),
    })
    .dblclick();
  await page
    .locator('[data-testid^="focus-page-tab-"][aria-pressed="true"]')
    .click();
  await page.getByRole("menuitemradio", { name: /左右双屏/ }).click();

  const firstPane = page.locator(
    '[data-terminal-pane-slot="terminal-monitor-slot-1"]',
  );
  const secondPane = page.locator(
    '[data-terminal-pane-slot="terminal-monitor-slot-2"]',
  );

  await expect(firstPane).toHaveAttribute(
    "data-terminal-pane-session",
    "alpha-session",
  );
  await expect(secondPane).toHaveAttribute(
    "data-terminal-pane-session",
    "beta-session",
  );

  await page
    .locator(".focus-sidebar-card", { hasText: "Gamma Session" })
    .dblclick();

  await expect(firstPane).toHaveAttribute(
    "data-terminal-pane-session",
    "gamma-session",
  );
  await expect(secondPane).toHaveAttribute(
    "data-terminal-pane-session",
    "beta-session",
  );
  await expect(
    page.locator(".focus-sidebar-card", { hasText: "Alpha Session" }),
  ).toBeVisible();

  await page.waitForTimeout(300);

  await expect(firstPane).toHaveAttribute(
    "data-terminal-pane-session",
    "gamma-session",
  );
  await expect(secondPane).toHaveAttribute(
    "data-terminal-pane-session",
    "beta-session",
  );
});

test("focus sidebar single click switches the main pane without a debounce delay", async ({
  page,
}) => {
  const focusRequests: string[] = [];
  page.on("request", (request) => {
    if (request.url().endsWith("/api/agent-sessions/focus")) {
      focusRequests.push(request.postData() ?? "");
    }
  });

  await mockSessions(page, [
    makeSession({
      id: "alpha-session",
      displayName: "Alpha Session",
      outputPreview: "alpha ready",
    }),
    makeSession({
      id: "beta-session",
      displayName: "Beta Session",
      outputPreview: "beta ready",
    }),
  ]);

  await page.goto("/");
  await page
    .locator(".grid-card", {
      has: page.locator(".grid-card-name", { hasText: "Alpha Session" }),
    })
    .dblclick();
  await expect(page.locator(".focus-main-name")).toContainText("Alpha Session");
  focusRequests.length = 0;

  const betaCard = page.locator(".focus-sidebar-card", {
    hasText: "Beta Session",
  });
  const startedAt = await page.evaluate(() => performance.now());
  await betaCard.click();
  await expect(betaCard).toHaveAttribute("data-active-monitor-session", "true");
  await expect(page.locator(".focus-main-name")).toContainText("Beta Session");
  await expect.poll(() => focusRequests.length).toBe(1);
  const elapsed = await page.evaluate(
    (start) => performance.now() - start,
    startedAt,
  );

  expect(elapsed).toBeLessThan(300);
});

test("focus header follows the active monitor terminal session", async ({
  page,
}) => {
  await mockSessions(page, [
    makeSession({
      id: "alpha-session",
      displayName: "Alpha Session",
      outputPreview: "alpha ready",
    }),
    makeSession({
      id: "beta-session",
      displayName: "Beta Session",
      outputPreview: "beta ready",
    }),
  ]);

  await page.goto("/");

  await page
    .locator(".grid-card", {
      has: page.locator(".grid-card-name", { hasText: "Alpha Session" }),
    })
    .dblclick();
  await page
    .locator('[data-testid^="focus-page-tab-"][aria-pressed="true"]')
    .click();
  await page.getByRole("menuitemradio", { name: /左右双屏/ }).click();

  await expect(page.locator(".focus-main-name")).toHaveText("Alpha Session");

  const secondPane = page.locator(
    '[data-terminal-pane-slot="terminal-monitor-slot-2"]',
  );
  await secondPane.getByRole("button", { name: "设为输入" }).click();

  await expect(page.locator(".focus-main-name")).toHaveText("Beta Session");

  let renameDefaultValue = "";
  page.once("dialog", async (dialog) => {
    renameDefaultValue = dialog.defaultValue();
    await dialog.dismiss();
  });
  await page.locator(".focus-rename-btn").click({ force: true });
  await expect.poll(() => renameDefaultValue).toBe("Beta Session");
});

test("focus sidebar drag uses a single preview for the dragged session", async ({
  page,
}) => {
  await mockSessions(page, [
    makeSession({
      id: "alpha-session",
      displayName: "Alpha Session",
      outputPreview: "alpha ready",
    }),
    makeSession({
      id: "beta-session",
      displayName: "Beta Session",
      outputPreview: "beta ready",
    }),
    makeSession({
      id: "gamma-session",
      displayName: "Gamma Session",
      outputPreview: "gamma line 1\ngamma line 2\ngamma line 3",
    }),
  ]);

  await page.goto("/");

  await page
    .locator(".grid-card", {
      has: page.locator(".grid-card-name", { hasText: "Alpha Session" }),
    })
    .dblclick();
  await page
    .locator('[data-testid^="focus-page-tab-"][aria-pressed="true"]')
    .click();
  await page.getByRole("menuitemradio", { name: /左右双屏/ }).click();

  await page.evaluate(() => {
    const trackedWindow = window as Window & {
      __forceTerminalMonitorDragImageForTest?: boolean;
      __terminalMonitorDragImages?: Array<{
        height: number;
        previewKind: string | undefined;
        sessionId: string | undefined;
        tagName: string;
        width: number;
        x: number;
        y: number;
      }>;
      __terminalMonitorDragImagePatched?: boolean;
    };
    trackedWindow.__terminalMonitorDragImages = [];
    trackedWindow.__forceTerminalMonitorDragImageForTest = true;
    if (trackedWindow.__terminalMonitorDragImagePatched) {
      return;
    }

    const originalSetDragImage = DataTransfer.prototype.setDragImage;
    DataTransfer.prototype.setDragImage = function (
      image: Element,
      x: number,
      y: number,
    ) {
      const element = image as HTMLElement;
      const canvas = image as HTMLCanvasElement;
      trackedWindow.__terminalMonitorDragImages?.push({
        height: canvas.height,
        previewKind: element.dataset.previewKind,
        sessionId: element.dataset.sessionId,
        tagName: element.tagName,
        width: canvas.width,
        x,
        y,
      });
      return originalSetDragImage.call(this, image, x, y);
    };
    trackedWindow.__terminalMonitorDragImagePatched = true;
  });

  const draggedCard = page.locator(".focus-sidebar-card", {
    hasText: "Gamma Session",
  });
  await draggedCard.evaluate((element) => {
    const event = new DragEvent("dragstart", {
      bubbles: true,
      cancelable: true,
      dataTransfer: new DataTransfer(),
    });
    element.dispatchEvent(event);
  });

  await expect
    .poll(() =>
      page.evaluate(() => {
        return (
          (
            window as Window & {
              __terminalMonitorDragImages?: unknown[];
            }
          ).__terminalMonitorDragImages ?? []
        );
      }),
    )
    .toEqual([
      expect.objectContaining({
        previewKind: "terminal-monitor-session",
        sessionId: "gamma-session",
        tagName: "CANVAS",
        x: 132,
        y: 44,
      }),
    ]);
  await expect(
    page.locator('canvas[data-preview-kind="terminal-monitor-session"]'),
  ).toHaveAttribute("data-session-id", "gamma-session");

  await draggedCard.evaluate((element) => {
    element.dispatchEvent(new DragEvent("dragend", { bubbles: true }));
  });
  await expect(
    page.locator('canvas[data-preview-kind="terminal-monitor-session"]'),
  ).toHaveCount(0);
});
