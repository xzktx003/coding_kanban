import { Ellipsis } from "lucide-react";
import { useEffect, useRef, useState, type PointerEvent } from "react";

import { TerminalInputNotWrittenError } from "../lib/api";
import {
  createMobilePressRepeater,
  exceedsMobileTerminalHoldMovement,
  getMobileTerminalControlInput,
  getMobileTerminalLetterChord,
  isMobileTerminalControlRepeatable,
  MOBILE_TERMINAL_CONTROLS,
  MOBILE_TERMINAL_HOLD_REPEAT_DELAY_MS,
  type MobilePressRepeater,
  type MobileTerminalControlId,
} from "../lib/mobile-terminal-controls";
import { MobileTerminalDialog } from "./MobileTerminalDialog";

const QUICK_KEYS: readonly MobileTerminalControlId[] = [
  "escape",
  "tab",
  "arrow-up",
  "arrow-down",
  "interrupt",
];

export function MobileTerminalToolbar({
  visible,
  disabled = false,
  canPaste,
  onPaste,
  onSelectText,
  onSendInput,
}: {
  visible: boolean;
  disabled?: boolean;
  canPaste: boolean;
  onPaste: () => void;
  onSelectText: () => void;
  onSendInput: (input: string) => Promise<void>;
}) {
  const [showMore, setShowMore] = useState(false);
  const [shifted, setShifted] = useState(false);
  const [modifier, setModifier] = useState<"Ctrl" | "Alt">("Ctrl");
  const [letter, setLetter] = useState("");
  const [inputError, setInputError] = useState<string | null>(null);
  const repeaterRef = useRef<MobilePressRepeater | null>(null);
  const holdRef = useRef<{
    id: MobileTerminalControlId;
    x: number;
    y: number;
  } | null>(null);
  const suppressClickRef = useRef<MobileTerminalControlId | null>(null);

  const stopRepeat = () => {
    repeaterRef.current?.stop();
    repeaterRef.current = null;
    holdRef.current = null;
  };

  useEffect(() => {
    if (!visible || disabled) stopRepeat();
    return stopRepeat;
  }, [visible, disabled]);

  const send = async (input: string) => {
    setInputError(null);
    try {
      await onSendInput(input);
    } catch (error) {
      setInputError(
        error instanceof TerminalInputNotWrittenError
          ? error.message
          : "快捷键发送结果待确认，请查看终端输出",
      );
      throw error;
    }
  };

  const releaseControl = (id: MobileTerminalControlId) => {
    stopRepeat();
    window.setTimeout(() => {
      if (suppressClickRef.current === id) suppressClickRef.current = null;
    }, 0);
  };

  const controlButton = (id: MobileTerminalControlId) => {
    const control = MOBILE_TERMINAL_CONTROLS.find((item) => item.id === id)!;
    const repeats = isMobileTerminalControlRepeatable(id);
    const title = repeats
      ? `${control.description}，按住 3 秒后连续发送`
      : control.description;
    return (
      <button
        aria-label={title}
        className={`phone-terminal-key${control.danger ? " phone-terminal-key--interrupt" : ""}`}
        disabled={disabled}
        key={id}
        title={title}
        type="button"
        onClick={() => {
          if (suppressClickRef.current === id) {
            suppressClickRef.current = null;
            return;
          }
          setShifted(false);
          void send(getMobileTerminalControlInput(id, shifted)).catch(() => {});
        }}
        onPointerDown={(event: PointerEvent<HTMLButtonElement>) => {
          if (event.button !== 0) return;
          if (
            document.activeElement?.classList.contains(
              "mobile-agent-composer-input",
            )
          ) {
            event.preventDefault();
          }
          if (!repeats || disabled) return;
          stopRepeat();
          holdRef.current = { id, x: event.clientX, y: event.clientY };
          const repeater = createMobilePressRepeater(
            () => {
              suppressClickRef.current = id;
              setShifted(false);
              return send(getMobileTerminalControlInput(id, shifted));
            },
            {
              delayMs: 85,
              intervalMs: 85,
              startDelayMs: MOBILE_TERMINAL_HOLD_REPEAT_DELAY_MS,
            },
          );
          repeaterRef.current = repeater;
          repeater.start();
        }}
        onPointerMove={(event) => {
          const hold = holdRef.current;
          if (
            hold?.id === id &&
            exceedsMobileTerminalHoldMovement(
              hold.x,
              hold.y,
              event.clientX,
              event.clientY,
            )
          ) {
            suppressClickRef.current = id;
            stopRepeat();
          }
        }}
        onPointerUp={() => releaseControl(id)}
        onPointerLeave={() => releaseControl(id)}
        onPointerCancel={() => releaseControl(id)}
        onContextMenu={repeats ? (event) => event.preventDefault() : undefined}
      >
        {id === "escape" ? "Esc" : control.label}
      </button>
    );
  };

  const chord = getMobileTerminalLetterChord(modifier, letter);
  return (
    <>
      {(visible || showMore) && (
        <div
          aria-label="手机终端快捷键"
          className="phone-terminal-keybar"
          role="toolbar"
        >
          {QUICK_KEYS.map(controlButton)}
          <button
            aria-label="更多按键"
            aria-expanded={showMore}
            className="phone-terminal-key"
            onPointerDown={(event) => {
              if (
                document.activeElement?.classList.contains(
                  "mobile-agent-composer-input",
                )
              ) {
                event.preventDefault();
              }
            }}
            onClick={(event) => {
              setShowMore(true);
              event.currentTarget.focus({ preventScroll: true });
            }}
            type="button"
          >
            <Ellipsis size={19} aria-hidden />
          </button>
        </div>
      )}
      {inputError && !showMore && (
        <div className="phone-terminal-shortcut-error" role="alert">
          {inputError}
        </div>
      )}
      {showMore && (
        <MobileTerminalDialog
          title="更多按键"
          onClose={() => setShowMore(false)}
        >
          <div className="phone-terminal-key-grid">
            <button
              aria-pressed={shifted}
              className="phone-terminal-key"
              disabled={disabled}
              onClick={() => setShifted((value) => !value)}
              type="button"
            >
              Shift
            </button>
            {MOBILE_TERMINAL_CONTROLS.filter(
              ({ id }) => !QUICK_KEYS.includes(id),
            ).map(({ id }) => controlButton(id))}
          </div>
          <form
            className="phone-terminal-key-chord"
            onSubmit={(event) => {
              event.preventDefault();
              if (!disabled && chord) void send(chord).catch(() => {});
            }}
          >
            <select
              aria-label="组合键修饰键"
              value={modifier}
              onChange={({ currentTarget }) =>
                setModifier(currentTarget.value === "Alt" ? "Alt" : "Ctrl")
              }
            >
              <option>Ctrl</option>
              <option>Alt</option>
            </select>
            <input
              aria-label="组合键字母"
              autoCapitalize="off"
              autoComplete="off"
              maxLength={1}
              onChange={({ currentTarget }) => setLetter(currentTarget.value)}
              placeholder="字母"
              value={letter}
            />
            <button
              className="phone-terminal-key"
              disabled={disabled || !chord}
              type="submit"
            >
              发送组合键
            </button>
          </form>
          {inputError && (
            <div className="phone-terminal-shortcut-error" role="alert">
              {inputError}
            </div>
          )}
          <div className="phone-terminal-sheet-actions">
            <button
              disabled={!canPaste}
              onClick={() => {
                setShowMore(false);
                onPaste();
              }}
              type="button"
            >
              仅粘贴
            </button>
            <button
              onClick={() => {
                setShowMore(false);
                onSelectText();
              }}
              type="button"
            >
              选择并复制
            </button>
          </div>
        </MobileTerminalDialog>
      )}
    </>
  );
}
