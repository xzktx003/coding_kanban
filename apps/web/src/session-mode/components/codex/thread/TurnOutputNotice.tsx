import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { useAgentInteractionVisible } from "@session/session-dom";
import { NativeRetryNotice } from "@session/features/native-requests/NativeErrorNotice";
import { authHeaders, buildUrl } from "@session/hooks/runtime";
import { requestTimeout } from "@session/lib/requestTimeout";
import { codexService } from "@session/services/codexService";
import { onCodexOperationScopeInvalidated } from "@session/services/codexOperationScope";
import {
  captureNativeExecutionScope,
  isNativeExecutionScopeCurrent,
} from "@session/services/nativeTurnExecutionProof";
import type { TurnRetryNotice } from "../stores/types";
import { useCodexStore } from "../stores/useCodexStore";
import "./turnWork.css";

type CheckResult =
  | "checking"
  | "active"
  | "awaitingApproval"
  | "awaitingAnswer"
  | "syncing"
  | "historyUnavailable"
  | "unavailable";

export function useTurnWaitingForOutput(
  enabled: boolean,
  startedAtMs: number | null | undefined,
) {
  const [checkedAt, setCheckedAt] = useState(() => Date.now());
  const visible = useAgentInteractionVisible();
  const deadline =
    enabled && typeof startedAtMs === "number" && Number.isFinite(startedAtMs) && startedAtMs >= 0
      ? startedAtMs + 30_000
      : null;
  useEffect(() => {
    if (!visible || deadline === null) return;
    const remaining = deadline - Date.now();
    if (remaining <= 0) {
      setCheckedAt(Date.now());
      return;
    }
    const timer = setTimeout(() => setCheckedAt(Date.now()), remaining);
    return () => clearTimeout(timer);
  }, [visible, deadline]);
  return deadline !== null && checkedAt >= deadline;
}

function TurnStatusCheck({
  threadId,
  turnId,
  showWaiting,
}: {
  threadId: string;
  turnId: string;
  showWaiting: boolean;
}) {
  const { t } = useTranslation("thread");
  const [result, setResult] = useState<CheckResult>();
  const request = useRef<AbortController | null>(null);
  useEffect(() => {
    const cancel = () => {
      request.current?.abort();
      request.current = null;
    };
    const unsubscribe = onCodexOperationScopeInvalidated(() => {
      cancel();
      setResult(undefined);
    });
    return () => {
      unsubscribe();
      cancel();
    };
  }, []);

  const check = async () => {
    if (request.current) return;
    const isRunning = () => {
      const latest = useCodexStore.getState().turnTimingMap[threadId];
      return latest?.turnId === turnId && latest.status === "inProgress";
    };
    if (!isRunning()) return;
    const scope = captureNativeExecutionScope();
    const controller = new AbortController();
    request.current = controller;
    const isCurrent = () =>
      !controller.signal.aborted &&
      isNativeExecutionScopeCurrent(scope) &&
      isRunning();
    const deadline = requestTimeout(controller.signal, 16_000);
    setResult("checking");
    let terminalConfirmed = false;
    try {
      const response = await fetch(buildUrl("/codex/activity"), {
        method: "POST",
        cache: "no-store",
        headers: { "Content-Type": "application/json", ...authHeaders() },
        body: JSON.stringify({ threadId }),
        signal: deadline.signal,
      });
      if (!response.ok) throw new Error("Activity unavailable");
      const activity = await response.json();
      if (deadline.signal.aborted) throw deadline.signal.reason;
      deadline.dispose();
      if (!isCurrent()) return;
      if (activity?.threadId !== threadId || activity.turn?.id !== turnId) {
        setResult("unavailable");
        return;
      }
      if (
        activity.status?.type === "active" &&
        activity.turn.status === "inProgress"
      ) {
        const flags = activity.status.activeFlags;
        const waiting = Array.isArray(flags) ? flags : [];
        setResult(
          waiting.includes("waitingOnApproval")
            ? "awaitingApproval"
            : waiting.includes("waitingOnUserInput")
              ? "awaitingAnswer"
              : "active",
        );
        return;
      }
      if (
        !["completed", "failed", "interrupted"].includes(activity.turn.status)
      ) {
        setResult("unavailable");
        return;
      }
      terminalConfirmed = true;
      setResult("syncing");
      await codexService.loadThreadHistory(threadId, undefined, {
        background: true,
        recent: true,
        priority: "interactive",
        reportScopeChanges: true,
        signal: controller.signal,
      });
      if (isCurrent()) setResult("historyUnavailable");
    } catch {
      if (isCurrent())
        setResult(terminalConfirmed ? "historyUnavailable" : "unavailable");
    } finally {
      deadline.dispose();
      if (request.current === controller) {
        request.current = null;
        setResult((current) =>
          current === "checking" || current === "syncing" ? undefined : current,
        );
      }
    }
  };

  return (
    <>
      {showWaiting && !result && <p>{t("waitingForOutput")}</p>}
      <div className="codex-turn-status-check">
        <button
          type="button"
          onClick={() => void check()}
          disabled={result === "checking" || result === "syncing"}
        >
          {t("turnStatusCheck.action")}
        </button>
        {result && <span role="status">{t(`turnStatusCheck.${result}`)}</span>}
      </div>
    </>
  );
}

export function TurnOutputNotice({
  threadId,
  turnId,
  waiting,
  retryNotice,
}: {
  threadId: string;
  turnId: string;
  waiting: boolean;
  retryNotice?: TurnRetryNotice;
}) {
  const { t } = useTranslation("thread");
  const visible = useAgentInteractionVisible();
  const retry = retryNotice?.turnId === turnId ? retryNotice : undefined;
  if (!retry && !waiting) return null;
  return (
    <div className="codex-turn-waiting-notice">
      {retry && (
        <NativeRetryNotice
          key={turnId}
          message={retry.message}
          errorInfo={retry.reason}
          additionalDetails={retry.additionalDetails}
        />
      )}
      {visible ? (
        <TurnStatusCheck
          key={JSON.stringify([threadId, turnId])}
          threadId={threadId}
          turnId={turnId}
          showWaiting={!retry}
        />
      ) : (
        !retry && <p>{t("waitingForOutput")}</p>
      )}
    </div>
  );
}
