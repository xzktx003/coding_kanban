import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";

import { MobileTerminalToolbar } from "./MobileTerminalToolbar.js";

function render(visible: boolean) {
  return renderToStaticMarkup(
    createElement(MobileTerminalToolbar, {
      visible,
      canPaste: true,
      onPaste: () => {},
      onSelectText: () => {},
      onSendInput: async () => {},
    }),
  );
}

describe("MobileTerminalToolbar", () => {
  it("keeps reading mode clear and presents the five frequent keys in order when open", () => {
    assert.equal(render(false), "");
    const markup = render(true);
    assert.match(markup, /role="toolbar"/);
    assert.match(
      markup,
      /<button[^>]+>Esc<\/button>.*>Tab<\/button>.*>↑<\/button>.*>↓<\/button>.*>Ctrl\+C<\/button>/,
    );
    assert.match(markup, /aria-label="更多按键"/);
    assert.match(markup, /中断当前输出或命令/);
    assert.match(markup, /按住 3 秒后连续发送/);
    assert.doesNotMatch(markup, />Ctrl\+B<\/button>|仅粘贴/);
  });
});
