import {
  lazy,
  Suspense,
  useEffect,
  useRef,
  useState,
} from "react";
import { useIsMobile } from "@session/hooks/use-mobile";
import { useLayoutStore, useWorkspaceStore } from "@session/stores";
import { detectWebFramework } from "../../features/web-preview/webFrameworkDetection";
import { RightPanelHeader } from "./RightPanelHeader";
import { OptionalSessionPanel } from "./OptionalSessionPanel";
import { useSavedTurnReviewStore } from "@session/stores/useSavedTurnReviewStore";
const SavedTurnDiffPanel = lazy(() =>
  import("@session/features/git/SavedTurnDiffPanel").then((m) => ({
    default: m.SavedTurnDiffPanel,
  })),
);

const VsCodePanel = lazy(() =>
  import("@session/features/vscode/VsCodePanel").then((m) => ({
    default: m.VsCodePanel,
  })),
);
const TodoView = lazy(() => import("@session/features/todos/TodoView"));
const FilesPanel = lazy(() => import("@session/features/files/FilesPanel"));
const GitDiffPanel = lazy(() => import("@session/features/git/GitDiffPanel"));
const WebPreview = lazy(() =>
  import("../../features/web-preview/WebPreview").then((m) => ({
    default: m.WebPreview,
  })),
);
const TasksPanel = lazy(() => import("@session/components/agent/TasksPanel"));
const TerminalPanel = lazy(() =>
  import("@session/features/terminal/TerminalPanel").then((m) => ({
    default: m.TerminalPanel,
  })),
);

function ToolLoading({ label }: { label: string }) {
  return (
    <div
      role="status"
      className="flex h-full min-h-24 items-center justify-center gap-2 p-6 text-sm text-muted-foreground"
    >
      <span className="size-2 rounded-full bg-primary/60" aria-hidden="true" />
      正在加载{label}…
    </div>
  );
}

export function RightPanel({ visible = true }: { visible?: boolean }) {
  const { activeRightPanelTab, openRightPanelTabs } = useLayoutStore();
  const { cwd } = useWorkspaceStore();
  const savedReview = useSavedTurnReviewStore((s) => s.target);
  const isMobile = useIsMobile();
  const hasOpenedFiles = useRef(false);
  const hasOpenedDiff = useRef(false);
  if (visible && activeRightPanelTab === "diff") hasOpenedDiff.current = true;
  const hasOpenedVsCode = useRef(false);
  if (openRightPanelTabs.includes("vscode")) hasOpenedVsCode.current = true;
  const hasOpenedTerminal = useRef(false);
  if (openRightPanelTabs.includes("terminal")) hasOpenedTerminal.current = true;
  if (activeRightPanelTab === "files") hasOpenedFiles.current = true;
  const [webPreviewUrl, setWebPreviewUrl] = useState("");

  useEffect(() => {
    let cancelled = false;

    const loadWebPreviewUrl = async () => {
      if (!cwd) {
        if (!cancelled) setWebPreviewUrl("");
        return;
      }

      const framework = await detectWebFramework(cwd);
      if (!cancelled) {
        setWebPreviewUrl(framework?.devUrl ?? "");
      }
    };

    void loadWebPreviewUrl();

    return () => {
      cancelled = true;
    };
  }, [cwd]);

  return (
    <div
      className={`h-full w-full min-h-0 border-l border-border flex flex-col overflow-hidden ${isMobile ? "bg-sidebar" : "bg-sidebar/30"}`}
    >
      <RightPanelHeader />
      <div
        hidden={openRightPanelTabs.length === 0}
        className={
          openRightPanelTabs.length === 0
            ? "hidden"
            : "flex-1 min-h-0 flex overflow-hidden"
        }
      >
        <div className="flex-1 min-w-0 min-h-0 overflow-hidden">
          <OptionalSessionPanel
            label="工具面板"
            visible={visible}
            onClose={() => useLayoutStore.getState().setRightPanelOpen(false)}
          >
            {hasOpenedDiff.current && (
              <Suspense
                fallback={
                  activeRightPanelTab === "diff" ? (
                    <ToolLoading label="变更" />
                  ) : null
                }
              >
                <div
                  className={
                    activeRightPanelTab === "diff"
                      ? "h-full min-h-0 overflow-hidden"
                      : "hidden"
                  }
                >
                  {savedReview ? (
                    <SavedTurnDiffPanel />
                  ) : (
                    <GitDiffPanel
                      cwd={cwd}
                      isActive={visible && activeRightPanelTab === "diff"}
                    />
                  )}
                </div>
              </Suspense>
            )}

            {activeRightPanelTab === "tasks" && (
              <div className="h-full min-h-0 overflow-hidden">
                <Suspense fallback={<ToolLoading label="看板" />}>
                  <TasksPanel />
                </Suspense>
              </div>
            )}

            {activeRightPanelTab === "todo" && (
              <div className="h-full min-h-0 overflow-hidden">
                <Suspense fallback={<ToolLoading label="待办" />}>
                  <TodoView />
                </Suspense>
              </div>
            )}

            {hasOpenedFiles.current && (
              <div
                className="h-full min-h-0 overflow-hidden"
                hidden={activeRightPanelTab !== "files"}
                inert={activeRightPanelTab !== "files" || !visible}
              >
                <Suspense fallback={<ToolLoading label="文件" />}>
                  <FilesPanel visible={visible && activeRightPanelTab === "files"} />
                </Suspense>
              </div>
            )}

            {hasOpenedTerminal.current && (
              <div
                className={
                  activeRightPanelTab === "terminal"
                    ? "h-full min-h-0 overflow-hidden"
                    : "hidden"
                }
              >
                <Suspense fallback={<ToolLoading label="终端" />}>
                  <TerminalPanel
                    isActive={visible && activeRightPanelTab === "terminal"}
                  />
                </Suspense>
              </div>
            )}

            {hasOpenedVsCode.current && (
              <div
                className="h-full min-h-0 overflow-hidden"
                hidden={activeRightPanelTab !== "vscode"}
                inert={!visible || activeRightPanelTab !== "vscode"}
              >
                <Suspense fallback={<ToolLoading label="VS Code" />}>
                  <VsCodePanel
                    active={visible && activeRightPanelTab === "vscode"}
                  />
                </Suspense>
              </div>
            )}

            {activeRightPanelTab === "webpreview" && (
              <div className="h-full min-h-0 overflow-hidden">
                <Suspense fallback={<ToolLoading label="浏览器" />}>
                  <WebPreview
                    url={webPreviewUrl}
                    onUrlChange={setWebPreviewUrl}
                  />
                </Suspense>
              </div>
            )}
          </OptionalSessionPanel>
        </div>
      </div>
    </div>
  );
}
