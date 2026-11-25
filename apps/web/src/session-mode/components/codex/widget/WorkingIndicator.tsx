import { useEffect, useState } from "react";
import { MessageCircle } from "lucide-react";
import { useTranslation } from "react-i18next";
import { useAgentInteractionVisible } from "@session/session-dom";
import { fmtElapsed } from "@session/components/agent/utils";
import type {
  TurnRetryNotice,
  TurnTiming,
} from "@session/components/codex/stores/types";
import { NativeCadencedShimmer } from "../presentation/NativeCadencedShimmer";
import {
  TurnOutputNotice,
  useTurnWaitingForOutput,
} from "../thread/TurnOutputNotice";

export type StandaloneTurnStatus = "thinking" | "answer";

function StandaloneStatus({ kind }: { kind: StandaloneTurnStatus }) {
  const { t } = useTranslation("thread");
  const visible = useAgentInteractionVisible();
  const [ready, setReady] = useState(false);
  useEffect(() => {
    if (kind !== "thinking" || !visible || ready) return;
    const timer = setTimeout(() => setReady(true), 1000);
    return () => clearTimeout(timer);
  }, [kind, ready, visible]);
  if (kind === "thinking" && !ready) return null;
  return (
    <div
      className="codex-turn-progress"
      data-codex-turn-status={kind}
      role="status"
    >
      {kind === "answer" ? (
        <>
          <MessageCircle aria-hidden="true" className="codex-activity-icon" />
          {t("activityGroup.waitingForAnswer")}
        </>
      ) : (
        <NativeCadencedShimmer>
          {t("activityGroup.thinking")}
        </NativeCadencedShimmer>
      )}
    </div>
  );
}

export function WorkingIndicator({
  threadId,
  turnTiming,
  retryNotice,
  hasLiveMessage = false,
  liveTurnId = turnTiming?.status === "inProgress"
    ? turnTiming.turnId
    : undefined,
  status = hasLiveMessage ? null : "thinking",
  showWorkNotice = true,
}: {
  threadId: string;
  turnTiming: TurnTiming | undefined;
  retryNotice?: TurnRetryNotice;
  hasLiveMessage?: boolean;
  liveTurnId?: string | null;
  status?: StandaloneTurnStatus | null;
  showWorkNotice?: boolean;
}) {
  const { t } = useTranslation("thread");
  const waiting = useTurnWaitingForOutput(
    showWorkNotice && !!liveTurnId && !hasLiveMessage && status === "thinking",
    turnTiming?.turnId === liveTurnId ? turnTiming?.startedAtMs : undefined,
  );
  if (liveTurnId) {
    return (
      <>
        {status && (
          <StandaloneStatus
            key={JSON.stringify([threadId, liveTurnId, status])}
            kind={status}
          />
        )}
        {showWorkNotice && (
          <TurnOutputNotice
            threadId={threadId}
            turnId={liveTurnId}
            waiting={waiting}
            retryNotice={retryNotice}
          />
        )}
      </>
    );
  }
  if (
    !showWorkNotice ||
    !turnTiming ||
    typeof turnTiming.durationMs !== "number" ||
    !Number.isFinite(turnTiming.durationMs) ||
    turnTiming.durationMs < 0
  )
    return null;

  return (
    <div className="text-xs text-muted-foreground/60">
      {t("worked")} {fmtElapsed(turnTiming.durationMs)}
    </div>
  );
}
