import { fireEvent, render, screen, within } from "@testing-library/react";
import { expect, it, vi } from "vitest";
import { WorkbenchModeSwitch } from "../../../components/WorkbenchModeSwitch";

it("offers only session and terminal, including from hidden mode deep links", () => {
  const change = vi.fn();
  const view = render(<WorkbenchModeSwitch mode="session" onChange={change} />);
  const group = screen.getByRole("group", { name: "工作模式" });
  const buttons = within(group).getAllByRole("button");
  expect(buttons.map((button) => button.textContent)).toEqual(["会话", "终端"]);
  expect(within(group).queryByRole("switch")).toBeNull();

  for (const [index, mode] of (["session", "terminal"] as const).entries()) {
    view.rerender(<WorkbenchModeSwitch mode={mode} onChange={change} />);
    expect(
      buttons.map((button) => button.getAttribute("aria-pressed")),
    ).toEqual(buttons.map((_, candidate) => String(candidate === index)));
    fireEvent.click(buttons[index]);
    expect(change).toHaveBeenLastCalledWith(mode);
  }
  for (const mode of ["codex", "chatgpt"] as const) {
    view.rerender(<WorkbenchModeSwitch mode={mode} onChange={change} />);
    expect(
      buttons.map((button) => button.getAttribute("aria-pressed")),
    ).toEqual(["false", "false"]);
  }
});

it("selects peer buttons with arrows, Home and End", () => {
  const change = vi.fn();
  render(<WorkbenchModeSwitch mode="terminal" onChange={change} />);
  const session = screen.getByRole("button", { name: "会话" });
  const terminal = screen.getByRole("button", { name: "终端" });
  fireEvent.keyDown(terminal, { key: "ArrowLeft" });
  expect(change).toHaveBeenLastCalledWith("session");
  fireEvent.keyDown(session, { key: "ArrowRight" });
  expect(change).toHaveBeenLastCalledWith("terminal");
  fireEvent.keyDown(terminal, { key: "Home" });
  expect(change).toHaveBeenLastCalledWith("session");
  fireEvent.keyDown(session, { key: "End" });
  expect(change).toHaveBeenLastCalledWith("terminal");
  fireEvent.keyDown(terminal, { key: "ArrowRight" });
  expect(change).toHaveBeenLastCalledWith("terminal");
});

it("blocks disabled mode changes for clicks and keys", () => {
  const change = vi.fn();
  render(<WorkbenchModeSwitch mode="session" onChange={change} disabled />);
  for (const button of screen.getAllByRole("button")) {
    fireEvent.click(button);
    fireEvent.keyDown(button, { key: "End" });
  }
  expect(change).not.toHaveBeenCalled();
  expect(
    screen.getByRole("button", { name: "终端" }).hasAttribute("disabled"),
  ).toBe(true);
  expect(screen.queryByRole("button", { name: "ChatGPT" })).toBeNull();
});
