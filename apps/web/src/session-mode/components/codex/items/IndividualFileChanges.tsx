import { ChevronRight } from "lucide-react";
import { useContext } from "react";
import { useTranslation } from "react-i18next";
import { useTranscriptState } from "../thread/rowState";
import type { FileUpdateChange } from "@session/bindings/v2";
import { useCodexContentOwner } from "../presentation/ownerContext";
import { resolveLiteralFilePath } from "../presentation/fileReference";
import { NativeCommandCopy } from "../presentation/NativeCommandIcons";
import { openWorkspaceFileReference } from "@session/services/openWorkspaceFileReference";
import { Button } from "@session/components/ui/button";
import { DiffViewer, nativeDiffTooLarge } from "@session/features/DiffViewer";
import { nativeDiffOpenLine } from "@session/features/nativeDiffLines";
import { getFilename } from "@session/utils/getFilename";
import type { DiffViewerInput } from "./fileChangeLogic";
import { isTranscriptMetadataOnly } from "../presentation/transcriptMetadata";
import { TranscriptDetailsNotice } from "./TranscriptDetailsNotice";
import { useNativeCopyFeedback } from "../presentation/useNativeCopyFeedback";
import { TranscriptDetailVisibility } from "../hooks/transcriptDetailVisibility";
import type { FileChangeDetailTarget } from "./commandDetail";
import { useFileChangeDetail } from "./useCommandDetail";
import "@session/features/git/review-native.css";

type IndividualFileChangesProps = {
  changes: FileUpdateChange[];
  fileChangeMap: Record<FileUpdateChange["kind"]["type"], string>;
  detailTarget?: FileChangeDetailTarget;
  getChangeCounts: (
    kind: FileUpdateChange["kind"],
    diff: string,
  ) => {
    addedCount: number;
    removedCount: number;
  };
  getDiffViewerProps: (change: {
    path: string;
    kind: FileUpdateChange["kind"];
    diff: string;
  }) => DiffViewerInput;
};

function ChatFileDiffCard({
  path,
  counts,
  diff,
  viewer,
  onOpenFile,
  onOpenLine,
}: {
  path: string;
  counts: ReturnType<IndividualFileChangesProps["getChangeCounts"]> | null;
  diff: string;
  viewer?: DiffViewerInput;
  onOpenFile?: () => void;
  onOpenLine?: (location: { side: "old" | "new"; line: number }) => void;
}) {
  const { t, i18n } = useTranslation("thread");
  const { copied, copyPending, copy } = useNativeCopyFeedback([path, diff], {
    feedbackMs: 1500,
    language: i18n?.language ?? "zh",
  });
  const fileName = getFilename(path);
  return (
    <div className="codex-chat-file-diff">
      <header className="codex-chat-file-diff-header">
        <span className="codex-chat-file-diff-title">
          <button
            type="button"
            className="codex-chat-file-diff-path"
            title={path}
            disabled={!onOpenFile}
            onClick={onOpenFile}
          >
            {fileName}
          </button>
          {counts && (
            <span className="codex-chat-file-diff-stats">
              <span data-kind="add">+{counts.addedCount}</span>
              <span data-kind="remove">-{counts.removedCount}</span>
            </span>
          )}
        </span>
        <button
          type="button"
          className="codex-chat-file-diff-copy"
          aria-label="Copy"
          title={copied ? "Copied!" : "Copy"}
          disabled={copied}
          aria-busy={copyPending || undefined}
          aria-disabled={copyPending || undefined}
          onClick={() => copy(diff)}
        >
          <NativeCommandCopy width="16" height="16" />
        </button>
      </header>
      <div className="codex-chat-file-diff-body">
        {viewer ? (
          <DiffViewer
            native
            presentation="inline"
            {...viewer}
            displayPath={path}
            isCollapsed={false}
            onOpenLine={onOpenLine}
          />
        ) : (
          <p className="codex-diff-too-large" role="status">
            {t("fileChanges.diffTooLarge")}
          </p>
        )}
      </div>
    </div>
  );
}

function IndividualFileChange({
  change,
  label,
  owner,
  expanded,
  toggle,
  detailTarget,
  getChangeCounts,
  getDiffViewerProps,
}: Pick<
  IndividualFileChangesProps,
  "detailTarget" | "getChangeCounts" | "getDiffViewerProps"
> & {
  change: FileUpdateChange;
  label: string;
  owner: ReturnType<typeof useCodexContentOwner>;
  expanded: boolean;
  toggle: () => void;
}) {
  const { t } = useTranslation("thread");
  const visible = useContext(TranscriptDetailVisibility);
  const metadataOnly = isTranscriptMetadataOnly(change);
  const canLoad =
    metadataOnly &&
    !!detailTarget?.threadId &&
    !!detailTarget.turnId &&
    !!detailTarget.itemId;
  const detail = useFileChangeDetail(detailTarget, visible && canLoad, change);
  const phase = detail.state.phase;
  const diff = metadataOnly
    ? phase === "ready"
      ? detail.itemRef.current?.diff
      : undefined
    : change.diff;
  const counts =
    diff !== undefined && !nativeDiffTooLarge(diff)
      ? getChangeCounts(change.kind, diff)
      : null;
  const disabled = metadataOnly && !canLoad;
  const filePath =
    owner.threadId && owner.cwd && change.kind.type !== "delete"
      ? resolveLiteralFilePath(
          change.kind.type === "update"
            ? (change.kind.move_path ?? change.path)
            : change.path,
          owner.cwd,
        )
      : null;
  const openFile = (line?: number) => {
    if (!filePath || !owner.cwd) return;
    void openWorkspaceFileReference(
      { path: filePath, line: line ?? nativeDiffOpenLine(diff) },
      owner.cwd,
    );
  };
  const toggleDiff = () => {
    if (expanded) detail.clear();
    else if (canLoad) detail.load();
    toggle();
  };

  return (
    <div>
      <div className="group codex-individual-file-change-row">
        <Button
          type="button"
          variant="ghost"
          className="codex-individual-file-change-label"
          aria-expanded={expanded}
          onClick={toggleDiff}
          disabled={disabled}
        >
          {label}
        </Button>
        <span className="min-w-0">
          <button
            type="button"
            className="codex-file-link block max-w-full truncate"
            disabled={!filePath}
            title={change.path}
            onClick={() => openFile()}
          >
            {getFilename(change.path)}
          </button>
        </span>
        {counts ? (
          <span className="codex-individual-file-change-stats">
            <span data-kind="add">+{counts.addedCount}</span>
            <span data-kind="remove">-{counts.removedCount}</span>
          </span>
        ) : diff === undefined && !expanded ? (
          <TranscriptDetailsNotice />
        ) : null}
        <Button
          type="button"
          className="codex-individual-file-disclosure"
          size="icon"
          aria-label={`展开或收起 ${getFilename(change.path)} Diff`}
          aria-expanded={expanded}
          disabled={disabled}
          variant="ghost"
          onClick={toggleDiff}
        >
          <ChevronRight
            className={`w-4 h-4 transition-transform ${expanded ? "rotate-90" : ""}`}
          />
        </Button>
      </div>
      {expanded &&
        (diff !== undefined ? (
          <ChatFileDiffCard
            key={JSON.stringify([owner.threadId, owner.cwd, change.path])}
            path={change.path}
            counts={counts}
            diff={diff}
            viewer={
              counts ? getDiffViewerProps({ ...change, diff }) : undefined
            }
            onOpenFile={filePath ? () => openFile() : undefined}
            onOpenLine={filePath ? ({ line }) => openFile(line) : undefined}
          />
        ) : (
          canLoad &&
          visible && (
            <div className="flex flex-wrap items-center gap-2 px-2 text-xs text-muted-foreground">
              <p role="status">
                {t(
                  phase === "identity"
                    ? "fileChanges.detailIdentity"
                    : `command.detail.${phase}`,
                )}
              </p>
              {phase !== "loading" && (
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  className="min-h-11 md:min-h-8"
                  onClick={detail.load}
                >
                  {t(
                    phase === "unloaded"
                      ? "command.detail.load"
                      : "command.detail.retry",
                  )}
                </Button>
              )}
            </div>
          )
        ))}
    </div>
  );
}

export const IndividualFileChanges = ({
  changes,
  fileChangeMap,
  ...detailProps
}: IndividualFileChangesProps) => {
  const owner = useCodexContentOwner();
  const [expandedKeys, setExpandedKeys] = useTranscriptState(
    "files",
    new Set<string>(),
  );

  const toggleExpanded = (key: string) => {
    setExpandedKeys((prev) => {
      const next = new Set(prev);
      if (next.has(key)) {
        next.delete(key);
      } else {
        next.add(key);
      }
      return next;
    });
  };

  return (
    <div>
      {changes.map((change, index) => {
        const key = `${change.path}-${index}`;
        return (
          <IndividualFileChange
            {...detailProps}
            key={key}
            change={change}
            owner={owner}
            label={fileChangeMap[change.kind.type]}
            expanded={expandedKeys.has(key)}
            toggle={() => toggleExpanded(key)}
          />
        );
      })}
    </div>
  );
};
