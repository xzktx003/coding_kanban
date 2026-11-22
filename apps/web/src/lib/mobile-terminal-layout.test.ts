import assert from "node:assert/strict";
import { test } from "node:test";

import { resolveMobileTerminalLayout } from "./mobile-terminal-layout.js";

const segment = (left: number, width: number, top = 0, height = 780) => ({
  left,
  width,
  top,
  height,
  right: left + width,
  bottom: top + height,
});

test("continuous viewports dock at 640 CSS px and use a drawer below it", () => {
  assert.equal(resolveMobileTerminalLayout(639).dockable, false);
  assert.equal(resolveMobileTerminalLayout(640).dockable, true);
  assert.equal(resolveMobileTerminalLayout(672).sidebarWidth, 224);
  assert.equal(resolveMobileTerminalLayout(672).terminal, null);
});

test("keeps the terminal in its right segment when the device reports a usable hinge", () => {
  const right = segment(330, 448);
  const layout = resolveMobileTerminalLayout(778, [right, segment(0, 300)]);
  assert.equal(layout.dockable, true);
  assert.equal(layout.gap, 30);
  assert.equal(layout.sidebarWidth, 300);
  assert.deepEqual(layout.terminal, right);
  assert.deepEqual(layout.frame, segment(0, 778));
});

test("uses a single segment when the hinge leaves too little room for the terminal", () => {
  const left = segment(0, 390);
  const layout = resolveMobileTerminalLayout(812, [left, segment(422, 390)]);
  assert.equal(layout.dockable, false);
  assert.deepEqual(layout.frame, left);
  assert.equal(
    resolveMobileTerminalLayout(660, [
      segment(0, 660, 0, 320),
      segment(0, 660, 350, 320),
    ]).dockable,
    false,
  );
});
