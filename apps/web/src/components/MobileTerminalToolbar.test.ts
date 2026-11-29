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
  it("keeps reading mode clear and presents all keys in one row with frequent keys first when open", () => {
    assert.equal(render(false), "");
    const markup = render(true);
    assert.match(markup, /role="toolbar"/);
    assert.match(
      markup,
      /<button[^>]+>Enter<\/button>.*>Tab<\/button>.*>Esc<\/button>.*>↑<\/button>.*>↓<\/button>.*>←<\/button>.*>→<\/button>.*>⌫<\/button>.*>Shift<\/button>.*>Ctrl\+C<\/button>/,
    );
    assert.doesNotMatch(markup, /更多按键|role="dialog"/);
    assert.match(markup, /中断当前输出或命令/);
    assert.match(markup, /按住 3 秒后连续发送/);
    assert.match(
      markup,
      />Ctrl\+B<\/button>.*发送组合键.*仅粘贴.*选择并复制/,
    );
  });
});
