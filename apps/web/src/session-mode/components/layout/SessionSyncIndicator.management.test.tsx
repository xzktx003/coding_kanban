import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, expect, test } from "vitest";
import { SessionSyncIndicator } from "./SessionSyncIndicator";
import { startSessionManagementSync, useSessionManagementSyncStatus } from "../../services/sessionManagementClient";
import { MANAGEMENT_OPERATION_PREFIX } from "../../services/sessionManagementSync";

let close: (() => void) | undefined;
beforeEach(() => {
  localStorage.clear();
  useSessionManagementSyncStatus.setState({ pending: 0, blocked: 0, review: [], error: undefined });
});
afterEach(() => close?.());
test("an unknown management receipt is visible without promising an automatic retry", async () => {
  useSessionManagementSyncStatus.setState({ pending: 1, blocked: 1, error: "操作结果待核对，未自动重复执行" });
  render(<SessionSyncIndicator />);
  fireEvent.click(screen.getByRole("button", { name: /同步/ }));
  expect(await screen.findByText("操作结果待核对，未自动重复执行")).toBeTruthy();
  expect(screen.getByRole("button", { name: "核对共享状态" })).toBeTruthy();
  expect(screen.queryByText("修改已保存在本机，连接恢复后自动同步。")).toBeNull();
});

test("each row updates its reason even when the summary and first row stay the same", async () => {
  const now = Date.now();
  for (const [index, operationId] of ["first", "second"].entries()) {
    localStorage.setItem(MANAGEMENT_OPERATION_PREFIX + operationId, JSON.stringify({
      operationId, windowId: "expired", target: { namespace: "native", kind: "codex", id: operationId },
      action: { type: "read", replyId: "old-reply", manualUnreadRevision: 0 },
      state: "unknown", createdAt: now - 20 + index, expiresAt: now - 10,
    }));
  }
  let secondReason = "busy";
  close = startSessionManagementSync(async (_url, init) => {
    if (init?.method === "POST") {
      const { operationId, windowId, target } = JSON.parse(String(init.body));
      return Response.json({ operationId, windowId, target, outcome: "unresolved",
        reason: operationId === "first" ? "insufficient-evidence" : secondReason });
    }
    return Response.json({ revision: 0, operationWindow: { id: "current", expiresAt: now + 60_000 },
      namespaces: { codex: "native", cc: "local", acp: "local" }, entries: [] });
  });
  await waitFor(() => expect(useSessionManagementSyncStatus.getState().blocked).toBe(2));
  render(<SessionSyncIndicator />);
  fireEvent.click(screen.getByRole("button", { name: /同步待重试/ }));
  expect(await screen.findByText("共享管理核对繁忙，稍后重试")).toBeTruthy();
  secondReason = "reply-unverified";
  fireEvent.click(screen.getByRole("button", { name: "核对共享状态" }));
  expect(await screen.findByText("在最近的原生轮次中未核实原回复")).toBeTruthy();
  expect(screen.getByText("当前状态不足以确认这条旧操作，记录已保留")).toBeTruthy();
});
