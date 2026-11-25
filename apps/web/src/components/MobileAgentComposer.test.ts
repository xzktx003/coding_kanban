import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";

import type { MobileTerminalInput } from "../lib/use-mobile-terminal-input";
import { MobileAgentComposer } from "./MobileAgentComposer.js";

const emptyInput: Pick<MobileTerminalInput, "draft" | "resolve" | "retry" | "send" | "setText"> = {
  draft: { text: "" },
  setText: () => {},
  send: async () => {},
  retry: () => undefined,
  resolve: () => {},
};

function render(input = emptyInput) {
  return renderToStaticMarkup(
    createElement(MobileAgentComposer, {
      input,
      hasSession: true,
      writable: true,
      shortcutsOpen: false,
      onToggleShortcuts: () => {},
    }),
  );
}

describe("MobileAgentComposer", () => {
  it("shows the textarea, a shortcut toggle, and send as the primary action", () => {
    const markup = render();
    assert.match(markup, /aria-label="输入文字或命令"/);
    assert.match(markup, /aria-label="终端快捷键" aria-expanded="false"/);
    assert.match(markup, /disabled=""[^>]*>发送<\/button>/);
    assert.doesNotMatch(markup, /粘贴/);
  });

  it("offers direct single-key input alongside ordinary send for one printable key", () => {
    const markup = render({ ...emptyInput, draft: { text: "q" } });
    assert.match(markup, /aria-label="发送单键"[^>]*type="button">按键<\/button>/);
    assert.match(markup, />发送<\/button>/);
    assert.doesNotMatch(render({ ...emptyInput, draft: { text: "pwd" } }), /发送单键/);
  });

  it("keeps a draft with uncertain delivery locked until its receipt is checked", () => {
    const markup = render({
      ...emptyInput,
      draft: {
        text: "pwd",
        delivery: {
          mode: "send",
          token: "1",
          nextFrame: 1,
          status: "uncertain",
        },
      },
    });
    assert.match(markup, /发送结果待确认/);
    assert.match(markup, /核对后编辑/);
    assert.match(markup, /标记已处理/);
    assert.doesNotMatch(markup, /重试发送|仅重试回车/);
    assert.match(markup, /readonly=""/i);
    assert.match(markup, />pwd<\/textarea>/);
  });
});
