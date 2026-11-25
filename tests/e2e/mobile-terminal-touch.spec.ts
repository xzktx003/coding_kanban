import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { isAbsolute } from "node:path";

import { expect, test, type BrowserContext, type Page } from "@playwright/test";

test.use({
  hasTouch: true,
  isMobile: true,
  viewport: { width: 390, height: 844 },
});

type Cell = { column: number; row: number };

async function cellPoint(
  page: Page,
  cell: Cell,
): Promise<{ x: number; y: number }> {
  return page.locator(".terminal-view").evaluate((node, { column, row }) => {
    const terminal = (
      node as HTMLElement & {
        __xterm: { cols: number; rows: number };
      }
    ).__xterm;
    const screen = node.querySelector(".xterm-screen")!.getBoundingClientRect();
    return {
      x: screen.left + ((column - 0.5) * screen.width) / terminal.cols,
      y: screen.top + ((row - 0.5) * screen.height) / terminal.rows,
    };
  }, cell);
}

for (const transport of ["local", "ssh"] as const) {
  test(`phone touch over ${transport} selects panes and windows, scrolls copy mode and resizes safely`, async ({
    page,
    request,
    browserName,
    context,
  }) => {
    const sshPort = process.env.MOBILE_TERMINAL_SSH_PORT;
    const sshUser = process.env.MOBILE_TERMINAL_SSH_USER;
    const sshKey = process.env.MOBILE_TERMINAL_SSH_TEST_KEY;
    test.skip(
      transport === "ssh" && (!sshPort || !sshUser || !sshKey),
      "Run against a dedicated loopback SSH fixture",
    );
    const tmuxDir = process.env.MOBILE_TERMINAL_TMUX_SOCKET_DIR;
    test.skip(
      !tmuxDir || !isAbsolute(tmuxDir),
      "Run the gateway against a dedicated tmux socket directory",
    );
    const tmux = (args: string[]) =>
      execFileSync("tmux", ["-f", "/dev/null", ...args], {
        env: { ...process.env, TMUX: "", TMUX_PANE: "", TMUX_TMPDIR: tmuxDir },
        encoding: "utf8",
      }).trim();
    const name = `phone-touch-${randomUUID()}`;
    let sessionId: string | undefined;
    try {
      const shell = "bash --noprofile --norc -i";
      const first = tmux([
        "new-session",
        "-d",
        "-P",
        "-F",
        "#{pane_id}",
        "-s",
        name,
        "-n",
        "work",
        "-x",
        "100",
        "-y",
        "42",
        shell,
      ]);
      const second = tmux([
        "split-window",
        "-d",
        "-h",
        "-t",
        first,
        "-P",
        "-F",
        "#{pane_id}",
        shell,
      ]);
      tmux([
        "new-window",
        "-d",
        "-t",
        `${name}:`,
        "-n",
        "logs",
        `seq 1 250; exec ${shell}`,
      ]);
      tmux(["set-option", "-t", name, "status-left", ""]);
      tmux(["set-option", "-t", name, "status-right", ""]);
      tmux([
        "set-option",
        "-w",
        "-t",
        `${name}:work`,
        "automatic-rename",
        "off",
      ]);
      tmux([
        "set-option",
        "-w",
        "-t",
        `${name}:logs`,
        "automatic-rename",
        "off",
      ]);
      tmux(["set-option", "-t", name, "mouse", "on"]);

      const pty = {
        workspaceId: "default",
        displayName: "Tmux touch acceptance",
        agentKind: "shell",
        tmuxSessionName: name,
        workingDirectory: process.cwd(),
      };
      const attachCommand = `tmux attach -t '${name}'`;
      const created =
        transport === "local"
          ? await request.post("/api/agent-launch/pty", {
              data: { ...pty, command: attachCommand },
            })
          : await request.post("/api/agent-launch/ssh-pty", {
              data: {
                ...pty,
                remoteCommand: attachCommand,
                sshTarget: {
                  host: "127.0.0.1",
                  port: Number(sshPort),
                  username: sshUser,
                  identityFile: sshKey,
                },
              },
            });
      expect(created.ok(), await created.text()).toBeTruthy();
      ({ id: sessionId } = await created.json());
      const focus = await request.post("/api/agent-sessions/focus", {
        data: { agentSessionId: sessionId },
      });
      expect(focus.ok()).toBeTruthy();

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
      await expect(rows).toContainText("logs");
      await expect(
        page.getByRole("textbox", { name: "输入文字或命令" }),
      ).toBeEnabled();
      const rightPaneColumn =
        Number(tmux(["display-message", "-p", "-t", second, "#{pane_left}"])) +
        3;
      const selectRight = await cellPoint(page, {
        column: rightPaneColumn,
        row: 4,
      });
      await page.touchscreen.tap(selectRight.x, selectRight.y);
      await expect
        .poll(() =>
          tmux(["display-message", "-p", "-t", `${name}:work`, "#{pane_id}"]),
        )
        .toBe(second);
      await expect(
        page.getByRole("textbox", { name: "输入文字或命令" }),
      ).not.toBeFocused();

      const statusCell = await page.waitForFunction(() => {
        const term = (
          document.querySelector(".terminal-view") as HTMLElement & {
            __xterm?: {
              rows: number;
              buffer: {
                active: {
                  viewportY: number;
                  getLine: (
                    index: number,
                  ) => { translateToString: () => string } | undefined;
                };
              };
            };
          }
        ).__xterm;
        if (!term) return false;
        const buffer = term.buffer.active;
        for (let row = term.rows; row > 0; row--) {
          const line = buffer
            .getLine(buffer.viewportY + row - 1)
            ?.translateToString();
          const column = (line?.indexOf("1:logs") ?? -1) + 1;
          if (column > 0) return { row, column: column + 2 };
        }
        return false;
      });
      const logsCell = (await statusCell.jsonValue()) as Cell;
      const logsPoint = await cellPoint(page, logsCell);
      const reported = page.waitForRequest((written) =>
        written.url().endsWith(`/${sessionId}/pointer`),
      );
      await page.touchscreen.tap(logsPoint.x, logsPoint.y);
      expect((await reported).postDataJSON().input).toBe(
        `\x1b[<0;${logsCell.column};${logsCell.row}M\x1b[<0;${logsCell.column};${logsCell.row}m`,
      );
      await expect
        .poll(() =>
          tmux(["display-message", "-p", "-t", name, "#{window_name}"]),
        )
        .toBe("logs");

      const upper = await cellPoint(page, { column: 6, row: 5 });
      const lower = await cellPoint(page, { column: 6, row: 13 });
      const helperTextarea = page.locator(
        ".terminal-view .xterm-helper-textarea",
      );
      const composer = page.getByRole("textbox", { name: "输入文字或命令" });
      await moveTouch(page, context, browserName, [upper, lower]);
      await expect
        .poll(() =>
          tmux([
            "display-message",
            "-p",
            "-t",
            `${name}:logs`,
            "#{pane_in_mode}",
          ]),
        )
        .toBe("1");
      expect(
        Number(
          tmux([
            "display-message",
            "-p",
            "-t",
            `${name}:logs`,
            "#{scroll_position}",
          ]),
        ),
      ).toBeGreaterThan(0);
      await expect(helperTextarea).not.toBeFocused();
      await expect(composer).not.toBeFocused();

      const touchMode = page.getByRole("button", { name: "通过触控操作 tmux" });
      await touchMode.click();
      await expect(touchMode).toHaveAttribute("aria-pressed", "false");
      const screen = page.locator(".xterm-screen");
      await screen.evaluate((node) => {
        node.addEventListener(
          "touchend",
          (event) => {
            node.setAttribute(
              "data-touch-end-canceled",
              String(event.defaultPrevented),
            );
          },
          { once: true },
        );
      });
      await moveTouch(page, context, browserName, [upper, lower]);
      await expect
        .soft(screen)
        .toHaveAttribute("data-touch-end-canceled", "true");

      // Model a compatibility mouse event delivered after the finger lifts.
      const mouse = { clientX: lower.x, clientY: lower.y, button: 0 };
      await screen.dispatchEvent("mousedown", { ...mouse, buttons: 1 });
      await screen.dispatchEvent("mouseup", { ...mouse, buttons: 0 });
      await expect.soft(helperTextarea).not.toBeFocused();
      await expect(composer).not.toBeFocused();

      const sent = page
        .waitForRequest(
          (candidate) => candidate.url().endsWith(`/${sessionId}/pointer`),
          { timeout: 750 },
        )
        .catch(() => null);
      await page.touchscreen.tap(logsPoint.x, logsPoint.y);
      expect(await sent).toBeNull();
      await expect(touchMode).toHaveText("翻看历史");

      await touchMode.click();
      await expect(touchMode).toHaveAttribute("aria-pressed", "true");
      tmux(["select-window", "-t", `${name}:work`]);
      await expect(rows).toContainText("work*");
      const paneWidth = () =>
        Number(tmux(["display-message", "-p", "-t", first, "#{pane_width}"]));
      const widthBefore = paneWidth();
      const border = await cellPoint(page, { column: widthBefore + 1, row: 6 });
      const middle = await cellPoint(page, { column: widthBefore + 3, row: 6 });
      const end = await cellPoint(page, { column: widthBefore + 7, row: 6 });
      await moveTouch(page, context, browserName, [border, middle, end], 510);
      await expect.poll(paneWidth).toBeGreaterThan(widthBefore);
      tmux(["select-pane", "-t", first]);
      const activePane = () =>
        tmux(["display-message", "-p", "-t", `${name}:work`, "#{pane_id}"]);
      const updatedRight = await cellPoint(page, {
        column:
          Number(
            tmux(["display-message", "-p", "-t", second, "#{pane_left}"]),
          ) + 3,
        row: 4,
      });

      const clientWidth = () =>
        Number(tmux(["list-clients", "-t", name, "-F", "#{client_width}"]));
      const phoneWidth = clientWidth();
      await page.evaluate(async (id) => {
        const url = new URL(`/ws/agent-sessions/${id}/terminal`, location.href);
        url.protocol = location.protocol === "https:" ? "wss:" : "ws:";
        const other = new WebSocket(url);
        await new Promise<void>((resolve, reject) => {
          other.onopen = () => resolve();
          other.onerror = reject;
        });
        other.send(JSON.stringify({ type: "resize", cols: 92, rows: 28 }));
      }, sessionId);
      await expect.poll(clientWidth).toBe(92);
      const frame = page.locator(".mobile-terminal-frame");
      const frameHeight = () => frame.evaluate((element) => element.clientHeight);
      const heightBeforeRefit = await frameHeight();
      const staleTouch = page.waitForResponse((candidate) =>
        candidate.url().endsWith(`/${sessionId}/pointer`),
      );
      await page.touchscreen.tap(updatedRight.x, updatedRight.y);
      const rejected = await staleTouch;
      expect(rejected.status()).toBe(409);
      expect(rejected.headers()["x-terminal-input-rejected"]).toBe("1");
      await expect(page.getByRole("alert")).toContainText("终端已重新适配手机");
      expect(await frameHeight()).toBe(heightBeforeRefit);
      await expect.poll(clientWidth).toBe(phoneWidth);
      expect(activePane()).toBe(first);
      const refittedRight = await cellPoint(page, {
        column:
          Number(
            tmux(["display-message", "-p", "-t", second, "#{pane_left}"]),
          ) + 3,
        row: 4,
      });
      const freshTouch = page.waitForResponse((candidate) =>
        candidate.url().endsWith(`/${sessionId}/pointer`),
      );
      await page.touchscreen.tap(refittedRight.x, refittedRight.y);
      expect((await freshTouch).status()).toBe(204);
      await expect.poll(activePane).toBe(second);
      await expect(helperTextarea).toBeDisabled();
      await expect(helperTextarea).toHaveAttribute("inputmode", "none");
      await expect(page.locator("body")).not.toHaveAttribute(
        "data-terminal-input-focused",
        "true",
      );
      await composer.tap();
      await expect(composer).toBeFocused();
      await moveTouch(page, context, browserName, [
        refittedRight,
        { x: refittedRight.x + 18, y: refittedRight.y },
      ]);
      await expect(composer).not.toBeFocused();
      await composer.tap();
      await expect(composer).toBeFocused();

      const readKey = [
        "printf '\\nKEY?\\n'",
        "IFS= read -rsn 1 single_key",
        "printf '\\nGOT:%s\\n' \"$single_key\"",
      ].join("; ");
      tmux(["send-keys", "-t", second, "-l", readKey]);
      tmux(["send-keys", "-t", second, "Enter"]);
      const paneOutput = (pane: string) => tmux(["capture-pane", "-p", "-t", pane]);
      await expect.poll(() => paneOutput(second)).toMatch(/^KEY\?$/m);
      const sentKeys: string[] = [];
      page.on("request", (candidate) => {
        if (candidate.url().endsWith(`/${sessionId}/stdin`))
          sentKeys.push(candidate.postDataJSON().input);
      });
      await composer.fill("q");
      await page.getByRole("button", { name: "发送单键", exact: true }).tap();
      await expect.poll(() => paneOutput(second)).toMatch(/^GOT:q$/m);
      await expect(composer).toHaveValue("");
      expect(paneOutput(first)).not.toMatch(/^GOT:/m);
      expect(sentKeys).toEqual(["q"]);
    } finally {
      if (sessionId) await request.delete(`/api/agent-sessions/${sessionId}`);
      try {
        tmux(["kill-session", "-t", name]);
      } catch {
        // Gateway deletion can already have stopped the exact fixture session.
      }
    }
  });
}

async function moveTouch(
  page: Page,
  context: BrowserContext,
  browserName: string,
  points: { x: number; y: number }[],
  holdMs = 0,
) {
  const [start, ...moves] = points;
  if (browserName === "chromium") {
    const cdp = await context.newCDPSession(page);
    try {
      await cdp.send("Input.dispatchTouchEvent", {
        type: "touchStart",
        touchPoints: [start],
      });
      if (holdMs) await new Promise((resolve) => setTimeout(resolve, holdMs));
      for (const point of moves)
        await cdp.send("Input.dispatchTouchEvent", {
          type: "touchMove",
          touchPoints: [point],
        });
      await cdp.send("Input.dispatchTouchEvent", {
        type: "touchEnd",
        touchPoints: [],
      });
    } finally {
      await cdp.detach();
    }
    return;
  }
  // WebKit's automation exposes real taps, but has no CDP swipe interface.
  await page.locator(".xterm-screen").evaluate(
    async (node, { start, moves, holdMs }) => {
      const send = (type: string, point: { x: number; y: number }) => {
        const touch = {
          identifier: 1,
          target: node,
          clientX: point.x,
          clientY: point.y,
        };
        const event = new Event(type, { bubbles: true, cancelable: true });
        Object.defineProperties(event, {
          changedTouches: { value: [touch] },
          touches: { value: type === "touchend" ? [] : [touch] },
        });
        node.dispatchEvent(event);
      };
      send("touchstart", start);
      if (holdMs) await new Promise((resolve) => setTimeout(resolve, holdMs));
      for (const point of moves) send("touchmove", point);
      send("touchend", moves.at(-1) ?? start);
    },
    { start, moves, holdMs },
  );
}
