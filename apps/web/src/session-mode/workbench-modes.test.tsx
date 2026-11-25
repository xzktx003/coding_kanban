import {
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { beforeEach, expect, it, vi } from "vitest";
import type { ReactNode } from "react";
import type { WorkbenchMode } from "../lib/workbench-mode";
import { WORKBENCH_MODE_KEY } from "../lib/workbench-mode";
import { WorkbenchShell } from "../components/WorkbenchShell";

const lifecycle = vi.hoisted(() => ({
  mounts: { terminal: 0, session: 0, codex: 0, chatgpt: 0 },
  failChatgpt: false,
}));
vi.mock("../App", async () => {
  const { useEffect } = await import("react");
  return {
    default: ({
      active,
      navigation,
    }: {
      active: boolean;
      navigation: ReactNode;
    }) => {
      useEffect(() => {
        lifecycle.mounts.terminal += 1;
      }, []);
      return (
        <div data-testid="terminal-app" data-active={String(active)}>
          {navigation}
          <input aria-label="终端草稿" />
        </div>
      );
    },
  };
});
vi.mock("./SessionWorkbench", async () => {
  const { useEffect } = await import("react");
  const { WorkbenchModeSwitch } =
    await import("../components/WorkbenchModeSwitch");
  return {
    default: ({
      active,
      onModeChange,
    }: {
      active: boolean;
      onModeChange: (mode: WorkbenchMode) => void;
    }) => {
      useEffect(() => {
        lifecycle.mounts.session += 1;
      }, []);
      return (
        <div data-testid="session-app" data-active={String(active)}>
          <WorkbenchModeSwitch mode="session" onChange={onModeChange} />
          <input aria-label="会话草稿" />
        </div>
      );
    },
  };
});
vi.mock("../codex-mode/CodexWorkbench", async () => {
  const { useEffect } = await import("react");
  const { WorkbenchModeSwitch } =
    await import("../components/WorkbenchModeSwitch");
  return {
    default: ({
      active,
      onModeChange,
    }: {
      active: boolean;
      onModeChange: (mode: WorkbenchMode) => void;
    }) => {
      useEffect(() => {
        lifecycle.mounts.codex += 1;
      }, []);
      return (
        <div data-testid="codex-app" data-active={String(active)}>
          <WorkbenchModeSwitch mode="codex" onChange={onModeChange} />
          <input aria-label="Codex 草稿" />
        </div>
      );
    },
  };
});
vi.mock("../chatgpt-mode/ChatgptModeApp", async () => {
  const { useEffect } = await import("react");
  const { WorkbenchModeSwitch } =
    await import("../components/WorkbenchModeSwitch");
  return {
    default: ({
      active,
      onModeChange,
    }: {
      active: boolean;
      onModeChange: (mode: WorkbenchMode) => void;
    }) => {
      useEffect(() => {
        lifecycle.mounts.chatgpt += 1;
      }, []);
      if (lifecycle.failChatgpt) throw new Error("ChatGPT fixture failed");
      return (
        <div data-testid="chatgpt-app" data-active={String(active)}>
          <WorkbenchModeSwitch mode="chatgpt" onChange={onModeChange} />
          <input aria-label="ChatGPT 草稿" />
        </div>
      );
    },
  };
});

beforeEach(() => {
  lifecycle.mounts = { terminal: 0, session: 0, codex: 0, chatgpt: 0 };
  lifecycle.failChatgpt = false;
  localStorage.clear();
  history.replaceState(null, "", "/?mode=codex");
  document.title = "Agent Orchestrator";
});

it("opens Codex directly without starting either unvisited workbench", async () => {
  render(<WorkbenchShell />);
  const codex = await screen.findByTestId("codex-app");
  expect(codex.getAttribute("data-active")).toBe("true");
  expect(codex.closest(".codex-mode")?.hasAttribute("inert")).toBe(false);
  expect(lifecycle.mounts).toEqual({
    terminal: 0,
    session: 0,
    codex: 1,
    chatgpt: 0,
  });
});

it("opens ChatGPT directly without mounting other workbenches", async () => {
  history.replaceState(null, "", "/?mode=chatgpt");
  render(<WorkbenchShell />);
  const chatgpt = await screen.findByTestId("chatgpt-app");
  expect(chatgpt.getAttribute("data-active")).toBe("true");
  expect(chatgpt.closest(".chatgpt-mode")?.hasAttribute("inert")).toBe(false);
  expect(within(chatgpt).queryByRole("button", { name: "ChatGPT" })).toBeNull();
  expect(lifecycle.mounts).toEqual({
    terminal: 0,
    session: 0,
    codex: 0,
    chatgpt: 1,
  });
});

it("offers only session and terminal and preserves drafts when switching", async () => {
  render(<WorkbenchShell />);
  const codex = await screen.findByTestId("codex-app");
  const modeButtons = (workbench: HTMLElement) =>
    within(within(workbench).getByRole("group", { name: "工作模式" }))
      .getAllByRole("button")
      .map((button) => button.textContent);
  expect(modeButtons(codex)).toEqual(["会话", "终端"]);
  fireEvent.change(within(codex).getByRole("textbox"), {
    target: { value: "保留原生输入" },
  });
  const toSession = within(codex).getByRole("button", { name: "会话" });
  toSession.focus();
  fireEvent.click(toSession);
  const session = await screen.findByTestId("session-app");
  expect(modeButtons(session)).toEqual(["会话", "终端"]);
  const sessionButton = within(session).getByRole("button", { name: "会话" });
  await waitFor(() => expect(document.activeElement).toBe(sessionButton));
  fireEvent.change(within(session).getByRole("textbox"), {
    target: { value: "保留会话输入" },
  });
  const toTerminal = within(session).getByRole("button", { name: "终端" });
  toTerminal.focus();
  fireEvent.click(toTerminal);
  const terminal = await screen.findByTestId("terminal-app");
  expect(modeButtons(terminal)).toEqual(["会话", "终端"]);
  const terminalButton = within(terminal).getByRole("button", { name: "终端" });
  await waitFor(() => expect(document.activeElement).toBe(terminalButton));
  fireEvent.change(within(terminal).getByRole("textbox"), {
    target: { value: "保留终端输入" },
  });
  fireEvent.keyDown(terminalButton, { key: "Home" });
  await waitFor(() => expect(document.activeElement).toBe(sessionButton));
  for (const inactive of [codex, terminal]) {
    expect(inactive.getAttribute("data-active")).toBe("false");
    expect(inactive.closest("[hidden][inert]")).not.toBeNull();
  }
  expect(screen.getByTestId("codex-app")).toBe(codex);
  expect(
    (within(codex).getByRole("textbox", { hidden: true }) as HTMLInputElement)
      .value,
  ).toBe("保留原生输入");
  expect((within(session).getByRole("textbox") as HTMLInputElement).value).toBe(
    "保留会话输入",
  );
  expect(
    (
      within(terminal).getByRole("textbox", {
        hidden: true,
      }) as HTMLInputElement
    ).value,
  ).toBe("保留终端输入");
  expect(lifecycle.mounts).toEqual({
    terminal: 1,
    session: 1,
    codex: 1,
    chatgpt: 0,
  });
  expect(localStorage.getItem(WORKBENCH_MODE_KEY)).toBe("session");
  expect(location.search).toBe("?mode=session");
});

it("synchronizes Codex deep links with mobile history without duplicate mounts", async () => {
  history.replaceState(null, "", "/mobile?session=abc&mode=codex#details");
  render(<WorkbenchShell />);
  const codex = await screen.findByTestId("codex-app");
  const changed = vi.fn();
  window.addEventListener("workbench-mode-changed", changed);
  try {
    history.replaceState(null, "", "/mobile?session=abc&mode=terminal#details");
    fireEvent.popState(window);
    const terminal = await screen.findByTestId("terminal-app");
    expect(document.title).toBe("终端 · Agent Orchestrator");
    expect(codex.closest("[hidden][inert]")).not.toBeNull();
    history.replaceState(null, "", "/mobile?session=abc&mode=codex#details");
    fireEvent.popState(window);
    await waitFor(() => expect(codex.getAttribute("data-active")).toBe("true"));
    expect(document.title).toBe("Agent Orchestrator");
    expect(terminal.getAttribute("data-active")).toBe("false");
    expect(changed.mock.calls.map(([event]) => event.detail)).toEqual([
      "terminal",
      "codex",
    ]);
    expect(lifecycle.mounts).toEqual({
      terminal: 1,
      session: 0,
      codex: 1,
      chatgpt: 0,
    });
    expect(location.hash).toBe("#details");
  } finally {
    window.removeEventListener("workbench-mode-changed", changed);
  }
});

it.each(["codex", "chatgpt"])(
  "does not restore the hidden %s mode on the home page",
  async (mode) => {
    localStorage.setItem(WORKBENCH_MODE_KEY, mode);
    history.replaceState(null, "", "/");
    render(<WorkbenchShell />);
    const terminal = await screen.findByTestId("terminal-app");
    expect(terminal.getAttribute("data-active")).toBe("true");
    expect(lifecycle.mounts).toEqual({
      terminal: 1,
      session: 0,
      codex: 0,
      chatgpt: 0,
    });
  },
);

it("isolates a fourth-mode render failure and offers an explicit terminal fallback", async () => {
  const log = vi.spyOn(console, "error").mockImplementation(() => {});
  lifecycle.failChatgpt = true;
  try {
    history.replaceState(null, "", "/?mode=chatgpt");
    render(<WorkbenchShell />);
    const heading = await screen.findByRole("heading", {
      name: "ChatGPT界面加载失败",
    });
    fireEvent.click(
      within(heading.parentElement!).getByRole("button", {
        name: "切换到终端模式",
      }),
    );
    const terminal = await screen.findByTestId("terminal-app");
    expect(terminal.getAttribute("data-active")).toBe("true");
    // The fallback is terminal-only. Do not require the unvisited Codex mode
    // to mount as a side effect of recovering from the ChatGPT error.
    expect(screen.queryByTestId("codex-app")).toBeNull();
    expect(lifecycle.mounts.codex).toBe(0);
  } finally {
    log.mockRestore();
  }
});
