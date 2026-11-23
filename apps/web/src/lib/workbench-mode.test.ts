import assert from "node:assert/strict";
import test from "node:test";

import { resolveWorkbenchMode, workbenchModeUrl } from "./workbench-mode";

test("explicit mode takes precedence over the saved mode", () => {
  assert.equal(resolveWorkbenchMode("?mode=terminal", "session"), "terminal");
  assert.equal(resolveWorkbenchMode("?mode=session", "terminal"), "session");
  assert.equal(resolveWorkbenchMode("?other=1", "session"), "session");
});

test("Codex deep links can open the hidden workbench", () => {
  assert.equal(resolveWorkbenchMode("?mode=codex", "session"), "codex");
  assert.equal(
    workbenchModeUrl("/mobile?session=abc&mode=session#details", "codex"),
    "/mobile?session=abc&mode=codex#details",
  );
});

test("ChatGPT deep links can open the hidden workbench", () => {
  assert.equal(resolveWorkbenchMode("?mode=chatgpt", "session"), "chatgpt");
  assert.equal(
    workbenchModeUrl("/mobile?session=abc&mode=codex#details", "chatgpt"),
    "/mobile?session=abc&mode=chatgpt#details",
  );
});

test("saved hidden modes fall back to terminal without an explicit link", () => {
  for (const saved of ["codex", "chatgpt"]) {
    assert.equal(resolveWorkbenchMode("", saved), "terminal");
    assert.equal(resolveWorkbenchMode("?mode=unknown", saved), "terminal");
    assert.equal(resolveWorkbenchMode("?mode=session", saved), "session");
  }
});

test("invalid persisted or URL values fall back safely", () => {
  assert.equal(resolveWorkbenchMode("", "unknown"), "terminal");
  assert.equal(resolveWorkbenchMode("?mode=unknown", "session"), "session");
  assert.equal(resolveWorkbenchMode("", null), "terminal");
});

test("switching mode preserves the mobile route, other parameters and hash", () => {
  assert.equal(
    workbenchModeUrl("/mobile?session=abc#details", "session"),
    "/mobile?session=abc&mode=session#details",
  );
  assert.equal(
    workbenchModeUrl("/?mode=session", "terminal"),
    "/?mode=terminal",
  );
});
