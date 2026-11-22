import { describe, it } from "node:test";
import assert from "node:assert/strict";

import {
  buildMobileTerminalMouseDrag,
  buildMobileTerminalMouseInput,
  clampMobileTerminalFontSize,
  computeMobilePinchFontSize,
  computeMobileTerminalScrollLines,
  getMobileTerminalCursorOptions,
  initializeMobileTerminalCursor,
  measureTouchDistance,
  mobileTerminalMouseCell,
} from "./mobile-terminal-touch.js";

describe("mobile terminal touch helpers", () => {
  it("only maps touches within the current xterm grid to one-based cells", () => {
    const bounds = { left: 224, top: 98, width: 320, height: 640 };
    assert.deepEqual(
      mobileTerminalMouseCell({ clientX: 224, clientY: 98 }, bounds, 40, 40),
      {
        column: 1,
        row: 1,
      },
    );
    assert.deepEqual(
      mobileTerminalMouseCell({ clientX: 543, clientY: 737 }, bounds, 40, 40),
      {
        column: 40,
        row: 40,
      },
    );
    assert.equal(
      mobileTerminalMouseCell({ clientX: 544, clientY: 200 }, bounds, 40, 40),
      null,
    );
    assert.equal(
      mobileTerminalMouseCell({ clientX: 223, clientY: 100 }, bounds, 40, 40),
      null,
    );
  });

  it("encodes tap, bounded wheel input and a complete tmux drag", () => {
    const start = { column: 17, row: 8 };
    assert.equal(
      buildMobileTerminalMouseInput(start),
      "\x1b[<0;17;8M\x1b[<0;17;8m",
    );
    assert.equal(
      buildMobileTerminalMouseInput(start, -20),
      "\x1b[<64;17;8M".repeat(8),
    );
    assert.equal(
      buildMobileTerminalMouseInput(start, 2),
      "\x1b[<65;17;8M".repeat(2),
    );
    assert.equal(
      buildMobileTerminalMouseDrag(start, [{ column: 23, row: 8 }]),
      "\x1b[<0;17;8M\x1b[<32;23;8M\x1b[<0;23;8m",
    );
    assert.equal(buildMobileTerminalMouseDrag(start, []), "");
  });
  it("converts downward drag into xterm scrollback movement", () => {
    const result = computeMobileTerminalScrollLines({
      accumulatedDeltaY: 34,
      lineHeight: 16,
    });

    assert.deepEqual(result, {
      remainingDeltaY: 2,
      scrollLines: -2,
    });
  });

  it("keeps sub-line touch movement accumulated", () => {
    const result = computeMobileTerminalScrollLines({
      accumulatedDeltaY: 7,
      lineHeight: 16,
    });

    assert.deepEqual(result, {
      remainingDeltaY: 7,
      scrollLines: 0,
    });
  });

  it("measures pinch distance and clamps font size", () => {
    assert.equal(
      measureTouchDistance(
        { clientX: 0, clientY: 0 },
        { clientX: 3, clientY: 4 },
      ),
      5,
    );
    assert.equal(clampMobileTerminalFontSize(8), 11);
    assert.equal(clampMobileTerminalFontSize(99), 24);
    assert.equal(
      computeMobilePinchFontSize({
        currentDistance: 160,
        startDistance: 80,
        startFontSize: 12,
      }),
      24,
    );
  });

  it("keeps an underline cursor visible while mobile controls own focus", () => {
    assert.deepEqual(getMobileTerminalCursorOptions(true), {
      cursorInactiveStyle: "underline",
      cursorStyle: "underline",
    });
    assert.deepEqual(getMobileTerminalCursorOptions(false), {
      cursorInactiveStyle: "outline",
      cursorStyle: "block",
    });
  });

  it("initializes the xterm cursor without leaving the monitor focused", () => {
    const calls: string[] = [];
    const terminal = {
      blur: () => calls.push("blur"),
      focus: () => calls.push("focus"),
    };

    assert.equal(
      initializeMobileTerminalCursor({
        inputEnabled: false,
        mobileTouchMode: true,
        terminal,
      }),
      true,
    );
    assert.deepEqual(calls, ["focus", "blur"]);

    calls.length = 0;
    assert.equal(
      initializeMobileTerminalCursor({
        inputEnabled: false,
        mobileTouchMode: false,
        terminal,
      }),
      false,
    );
    assert.deepEqual(calls, []);

    assert.equal(
      initializeMobileTerminalCursor({
        inputEnabled: true,
        mobileTouchMode: true,
        terminal,
      }),
      false,
    );
    assert.deepEqual(calls, []);
  });
});
