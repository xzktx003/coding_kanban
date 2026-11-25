import { useRef } from "react";
import { Keyboard } from "lucide-react";

import type { MobileTerminalInput } from "../lib/use-mobile-terminal-input";
import { isMobileComposerSingleKey } from "../lib/mobile-terminal-controls";

interface MobileAgentComposerProps {
  input: Pick<MobileTerminalInput, "draft" | "resolve" | "retry" | "send" | "setText">;
  hasSession: boolean;
  writable: boolean;
  shortcutsOpen: boolean;
  onToggleShortcuts: () => void;
}

export function MobileAgentComposer({
  input,
  hasSession,
  writable,
  shortcutsOpen,
  onToggleShortcuts,
}: MobileAgentComposerProps) {
  const composingRef = useRef(false);
  const { text, delivery } = input.draft;
  const canSend = writable && text.length > 0 && !delivery;
  const showSingleKey = isMobileComposerSingleKey(text) && !delivery;

  const sendDraft = (mode: "send" | "key") => {
    if (canSend && !composingRef.current) void input.send(mode);
  };

  return (
    <form
      className="phone-terminal-composer"
      onSubmit={(event) => {
        event.preventDefault();
        sendDraft("send");
      }}
    >
      {delivery?.status === "rejected" && (
        <div className="phone-terminal-composer-notice" role="alert">
          <span>
            {delivery.nextFrame === 1
              ? "文字已写入，回车未发送"
              : delivery.mode === "key" ? "按键未发送" : "文字未发送"}
            {delivery.message && ` · ${delivery.message}`}
          </span>
          <button
            disabled={!writable}
            type="button"
            onClick={() => void input.retry()}
          >
            {delivery.nextFrame === 1 ? "仅重试回车" : "重试发送"}
          </button>
          <button type="button" onClick={() => input.resolve(true)}>
            核对后编辑
          </button>
        </div>
      )}
      {delivery?.status === "uncertain" && (
        <div className="phone-terminal-composer-notice" role="alert">
          <span>发送结果待确认，请先查看终端输出</span>
          <button type="button" onClick={() => input.resolve(true)}>
            核对后编辑
          </button>
          <button type="button" onClick={() => input.resolve(false)}>
            标记已处理
          </button>
        </div>
      )}
      <div className="phone-terminal-input-row">
        <button
          aria-label="终端快捷键"
          aria-expanded={shortcutsOpen}
          className="phone-terminal-icon"
          disabled={!hasSession}
          onPointerDown={(event) => event.preventDefault()}
          onClick={onToggleShortcuts}
          type="button"
        >
          <Keyboard size={21} aria-hidden />
        </button>
        <textarea
          aria-label="输入文字或命令"
          className="mobile-agent-composer-input"
          disabled={!hasSession}
          readOnly={Boolean(delivery)}
          enterKeyHint="send"
          onChange={(event) => input.setText(event.currentTarget.value)}
          onCompositionStart={() => {
            composingRef.current = true;
          }}
          onCompositionEnd={() => {
            composingRef.current = false;
          }}
          onKeyDown={(event) => {
            if (
              event.key !== "Enter" ||
              event.shiftKey ||
              event.nativeEvent.isComposing ||
              event.nativeEvent.keyCode === 229 ||
              composingRef.current
            )
              return;
            event.preventDefault();
            sendDraft("send");
          }}
          placeholder="输入文字或命令"
          rows={Math.min(4, text.split("\n").length)}
          value={text}
        />
        {showSingleKey && (
          <button
            aria-label="发送单键"
            className="phone-terminal-key phone-terminal-send-key"
            disabled={!canSend}
            onClick={() => sendDraft("key")}
            onPointerDown={(event) => event.preventDefault()}
            title="向当前终端发送单个按键"
            type="button"
          >
            按键
          </button>
        )}
        <button
          className="phone-terminal-send"
          disabled={!canSend}
          onPointerDown={(event) => event.preventDefault()}
          type="submit"
        >
          {delivery?.status === "sending" ? "发送中" : "发送"}
        </button>
      </div>
    </form>
  );
}
