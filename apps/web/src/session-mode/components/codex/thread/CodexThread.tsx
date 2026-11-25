import {
  Component,
  memo,
  useEffect,
  useState,
  type ErrorInfo,
  type ReactNode,
} from "react";
import { useStore } from "zustand";
import { useCodexStore } from "../stores/useCodexStore";
import { useTranscriptVisibility } from "../hooks/useTranscriptVisibility";
import { TranscriptDetailVisibility } from "../hooks/transcriptDetailVisibility";
import { TranscriptInspectionContext } from "./inspection";
import { CodexContentOwner } from "../presentation/ownerContext";
import { recordWorkbenchCrash } from "@session/services/workbenchCrashDiagnostic";
import { CodexTranscriptPreparing } from "./CodexTranscriptPreparing";
import {
  observeTranscriptRenderer,
  transcriptRendererStore,
} from "./transcriptRendererLoader";

function refreshPage() {
  window.location.reload();
}

class TranscriptRendererBoundary extends Component<
  {
    threadId: string;
    onRetry: () => void;
    children: ReactNode;
  },
  { failure: string | null }
> {
  state = { failure: null as string | null };
  static getDerivedStateFromError(error: unknown) {
    const failure =
      error instanceof Error
        ? `${error.name}: ${error.message}`
        : typeof error === "string"
          ? error
          : "未知渲染错误";
    return { failure: failure.slice(0, 500) || "未知渲染错误" };
  }
  componentDidCatch(error: Error, info: ErrorInfo) {
    recordWorkbenchCrash("会话正文", error, info);
    console.error("[CodexThread] Transcript renderer failed.", {
      threadId: this.props.threadId,
      error,
      componentStack: info.componentStack,
    });
  }
  render() {
    return this.state.failure ? (
      <CodexTranscriptPreparing
        threadId={this.props.threadId}
        failed
        failure={this.state.failure}
        onRetry={this.props.onRetry}
        onRefresh={refreshPage}
      />
    ) : (
      this.props.children
    );
  }
}

interface CodexThreadProps {
  threadId?: string;
  inspection?: boolean;
  /** Fixed-height cards resolve their height through flex rather than h-full. */
  fillHeight?: boolean;
}

function TranscriptBody({
  activeThreadId,
  fillHeight,
  inspection,
  visible,
}: {
  activeThreadId: string;
  fillHeight: boolean;
  inspection: boolean;
  visible: boolean;
}) {
  const { Renderer, failure } = useStore(transcriptRendererStore);
  const [renderAttempt, setRenderAttempt] = useState(0);
  useEffect(() => {
    if (visible && activeThreadId) return observeTranscriptRenderer();
  }, [visible, activeThreadId]);

  if (!Renderer)
    return (
      <CodexTranscriptPreparing
        threadId={activeThreadId}
        failed={!!failure}
        failure={failure}
        retryLabel="刷新并重试完整消息"
        onRetry={failure ? refreshPage : undefined}
      />
    );

  return (
    <TranscriptRendererBoundary
      key={`${activeThreadId}:${renderAttempt}`}
      threadId={activeThreadId}
      onRetry={() => setRenderAttempt((attempt) => attempt + 1)}
    >
      <Renderer
        activeThreadId={activeThreadId}
        fillHeight={fillHeight}
        inspection={inspection}
      />
    </TranscriptRendererBoundary>
  );
}

export const CodexThread = memo(function CodexThread({
  threadId,
  fillHeight = true,
  inspection = false,
}: CodexThreadProps = {}) {
  const activeThreadId = useCodexStore((s) => threadId ?? s.currentThreadId);
  const { ref, renderTranscript, visible } = useTranscriptVisibility(
    activeThreadId ?? "",
  );
  return (
    <TranscriptInspectionContext.Provider value={inspection}>
      <div
        ref={ref}
        data-codex-transcript-shell={activeThreadId ?? ""}
        className={`flex flex-col flex-1 min-h-0 ${fillHeight ? "h-full" : ""}`}
      >
        <TranscriptDetailVisibility.Provider value={visible}>
          <CodexContentOwner.Provider value={activeThreadId ?? null}>
            {renderTranscript ? (
              <TranscriptBody
                activeThreadId={activeThreadId ?? ""}
                visible={visible}
                fillHeight={fillHeight}
                inspection={inspection}
              />
            ) : (
              <div className="flex-1 min-h-0" data-transcript-sleeping />
            )}
          </CodexContentOwner.Provider>
        </TranscriptDetailVisibility.Provider>
      </div>
    </TranscriptInspectionContext.Provider>
  );
});
