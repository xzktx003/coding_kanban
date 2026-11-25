import { useEffect, useState, type ReactNode } from "react";
import { useAgentInteractionVisible } from "@session/session-dom";
import { NativeCadencedShimmer } from "./NativeCadencedShimmer";
import {
  NativeToolActivityGlyph,
  type ToolActivityMotion,
} from "./NativeToolActivityGlyph";

type Caption = {
  kind: "active" | "thinking" | "summary" | "answer";
  label: string;
  icon: ReactNode;
  motion?: ToolActivityMotion;
  itemKey?: string;
};

/** IDE timeline handoff. Keep only the visible caption and its glyph. */
export function NativeActivityCaption({
  caption,
  paused,
  id,
  disclosure,
}: {
  caption: Caption;
  paused: boolean;
  id: string;
  disclosure?: {
    fallbackLabel: string;
    expanded: boolean;
    onToggle: () => void;
  };
}) {
  const [shown, setShown] = useState<Caption | null>(() =>
    caption.kind === "thinking" || caption.kind === "answer" ? null : caption,
  );
  const [sweeping, setSweeping] = useState(false);
  const [gapReady, setGapReady] = useState(false);
  const visible = useAgentInteractionVisible();
  const inGap = caption.kind === "thinking";
  const waitingForCaption = inGap && shown === null;
  useEffect(() => {
    if (!waitingForCaption || !visible || paused) return;
    const timer = setTimeout(() => setGapReady(true), 1000);
    return () => clearTimeout(timer);
  }, [waitingForCaption, visible, paused]);

  const settled = caption.kind === "summary" || caption.kind === "answer";
  const same =
    shown?.kind === caption.kind &&
    shown.label === caption.label &&
    shown.motion === caption.motion;
  const accept =
    settled ||
    (!inGap && (!sweeping || paused)) ||
    (waitingForCaption && gapReady);
  const displayed = same || accept ? caption : shown;
  if (accept && !same && caption.kind !== "answer") setShown(caption);
  const animateText = !settled && !paused;
  // A correction for the visible item can change its source and glyph while
  // the outgoing caption finishes sweeping.
  const glyph =
    caption.itemKey && caption.itemKey === displayed?.itemKey
      ? caption
      : displayed;

  return (
    <>
      {disclosure && (
        <button
          type="button"
          className="codex-native-activity-disclosure"
          aria-label={disclosure.fallbackLabel}
          aria-labelledby={displayed?.label ? id : undefined}
          aria-expanded={disclosure.expanded}
          onClick={disclosure.onToggle}
        />
      )}
      <span className="codex-command-summary-content" id={id}>
        {glyph?.motion ? (
          <NativeToolActivityGlyph
            motion={glyph.motion}
            active={!inGap && animateText}
          >
            {glyph.icon}
          </NativeToolActivityGlyph>
        ) : (
          glyph?.icon
        )}
        <span
          className="codex-command-summary-label"
          role={animateText ? "status" : undefined}
        >
          {animateText && displayed ? (
            <NativeCadencedShimmer
              key={displayed.label}
              startWithSweep
              onSweepChange={setSweeping}
            >
              {displayed.label}
            </NativeCadencedShimmer>
          ) : (
            displayed?.label
          )}
        </span>
      </span>
    </>
  );
}
