import { fireEvent, render, screen } from "@testing-library/react";
import { it, expect, vi } from "vitest";
import { AccessModePopover } from "./AccessModePopover";
const native = vi.hoisted(() => ({
  access: vi.fn(),
  reviewer: vi.fn(),
  openUrl: vi.fn(),
  post: vi.fn(),
  mode: "plan",
}));

vi.mock("react-i18next", () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}));
vi.mock("@session/components/codex/stores", () => ({
  useCodexStore: (selector: (state: unknown) => unknown) =>
    selector({ threads: [{ id: "owner", cwd: "/fixture/project" }] }),
}));
vi.mock("@session/browser-opener", () => ({ openUrl: native.openUrl }));
vi.mock("@session/services/apiAdapt/shared", async (original) => ({
  ...(await original<object>()),
  postJsonWithOptions: native.post,
}));
vi.mock("@session/hooks/useThreadModelSettings", () => ({
  useThreadModelSettings: () => ({
    sandbox: "workspace-write",
    collaborationMode: native.mode,
    approvalsReviewer: "user",
    autoReviewCapability: null,
    setAccessMode: native.access,
    setApprovalsReviewer: native.reviewer,
    setCollaborationMode: vi.fn(),
  }),
}));
it("keeps the active native planning mode visible in the compact permission trigger", () => {
  render(<AccessModePopover threadId="owner" />);
  expect(screen.getByRole("button", { name: "执行权限：plan" })).toBeDefined();
});
it("keeps only approval and full access on the official first permission level", async () => {
  native.mode = "default";
  render(<AccessModePopover threadId="owner" />);
  fireEvent.keyDown(screen.getByRole("button", { name: /执行权限/ }), { key: "ArrowDown" });
  expect(await screen.findByRole("menuitemradio", { name: /请求批准/ })).toBeDefined();
  expect(screen.getByRole("menuitemradio", { name: /完全访问权限/ })).toBeDefined();
  expect(screen.queryByRole("menuitemradio", { name: /帮我批准/ })).toBeNull();
  expect(screen.queryByRole("menuitemradio", { name: "只读" })).toBeNull();
  expect(screen.queryByRole("menuitem", { name: "计划模式" })).toBeNull();
});

it("opens the native permissions documentation without changing the selected permission or closing the menu", async () => {
  native.mode = "default";
  native.access.mockClear();
  native.reviewer.mockClear();
  render(<AccessModePopover threadId="owner" />);
  fireEvent.keyDown(screen.getByRole("button", { name: /执行权限/ }), { key: "ArrowDown" });
  expect(await screen.findByText("编辑外部文件和使用互联网时始终询问")).toBeDefined();
  expect(screen.getByText("可不受限制地访问互联网和你电脑上的任何文件")).toBeDefined();
  fireEvent.click(screen.getByRole("menuitem", { name: "了解更多" }));
  expect(screen.getByText("编辑外部文件和使用互联网时始终询问")).toBeDefined();
  expect(native.openUrl).toHaveBeenCalledExactlyOnceWith(
    "https://developers.openai.com/codex/concepts/sandboxing#how-you-control-it",
  );
  expect(native.access).not.toHaveBeenCalled();
  expect(native.reviewer).not.toHaveBeenCalled();
});

it("uses real default permissions and does not enable native auto approval without an authoritative capability", async () => {
  native.mode = "default";
  render(<AccessModePopover threadId="owner" />);
  fireEvent.keyDown(screen.getByRole("button", { name: /执行权限/ }), {
    key: "ArrowDown",
  });
  fireEvent.click(screen.getByRole("menuitem", { name: "更多权限" }));
  expect(
    (
      await screen.findByRole("menuitemradio", { name: /帮我批准/ })
    ).getAttribute("data-disabled"),
  ).not.toBeNull();
  fireEvent.click(screen.getByRole("menuitemradio", { name: /请求批准/ }));
  expect(native.access).toHaveBeenCalledWith("workspace-write");
  expect(native.reviewer).toHaveBeenCalledWith("user");
});

it("keeps permission profile loading explicit and exposes retry to the menu keyboard navigation", async () => {
  native.post.mockReset()
    .mockRejectedValueOnce(new Error("profile read unavailable"))
    .mockResolvedValueOnce({ data: [{ id: "fixture-read", allowed: true }], nextCursor: null });
  render(<AccessModePopover threadId="owner" />);
  fireEvent.keyDown(screen.getByRole("button", { name: /执行权限/ }), { key: "ArrowDown" });
  fireEvent.click(await screen.findByRole("menuitem", { name: "更多权限" }));
  expect(native.post).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole("menuitem", { name: "选择权限配置…" }));
  await screen.findByText("权限配置暂不可用");
  fireEvent.click(screen.getByRole("menuitem", { name: "重试读取" }));
  expect(await screen.findByRole("menuitemradio", { name: "fixture-read" })).toBeDefined();
  expect(native.post).toHaveBeenCalledTimes(2);
  for (const [path, body] of native.post.mock.calls)
    expect([path, body]).toEqual([
      "/api/codex/permissionProfile/list",
      { cwd: "/fixture/project", cursor: null, limit: 50 },
    ]);
});
