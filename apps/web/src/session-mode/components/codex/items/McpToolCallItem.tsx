import type { RenderTermination } from "../presentation/renderTermination";
import { hasMcpAppResource } from "../presentation/mcpAppResource";
import { lazy, Suspense, useContext, useState, type ReactNode } from "react";
import type { ThreadItem } from "@session/bindings/v2";
import { useTranslation } from "react-i18next";
import {
  Dialog,
  DialogContent,
  DialogTitle,
} from "@session/components/ui/dialog";
import { ToolContent } from "../presentation/ToolContent";
import { NativeToolIcon } from "../presentation/NativeToolIcons";
import {
  nativeMcpToolLabel,
  nativeToolJson,
  nativeMcpResultPresentation,
} from "../presentation/nativeToolSemantics";
import { NativeToolDisclosure } from "./NativeToolDisclosure";
import { isTranscriptMetadataOnly } from "../presentation/transcriptMetadata";
import { TranscriptDetailsNotice } from "./TranscriptDetailsNotice";
import { OptionalSessionPanel } from "@session/components/layout/OptionalSessionPanel";
import { TranscriptDetailVisibility } from "../hooks/transcriptDetailVisibility";
import { useMcpDetail } from "./useCommandDetail";
const McpAppView = lazy(() =>
  import("@session/features/mcp-apps/McpAppView").then((module) => ({
    default: module.McpAppView,
  })),
);
type McpCall = Extract<ThreadItem, { type: "mcpToolCall" }>;
type Props = {
  item: ThreadItem;
  termination?: RenderTermination;
  threadId?: string;
  turnId?: string;
};

export function McpToolCallItem({ item, ...scope }: Props) {
  if (item.type !== "mcpToolCall") return null;
  return <McpToolCall {...scope} item={item} />;
}

function McpToolCall({
  item,
  termination,
  threadId,
  turnId,
}: Omit<Props, "item"> & { item: McpCall }) {
  const { i18n } = useTranslation("thread");
  const [appEntryDismissed, setAppEntryDismissed] = useState(false);
  const visible = useContext(TranscriptDetailVisibility);
  const metadataOnly = isTranscriptMetadataOnly(item);
  const running = item.status === "inProgress" && !termination;
  const canExpand = !running || !!(item.result || item.error);
  const canRead = metadataOnly && !!threadId && !!turnId && canExpand;
  const detail = useMcpDetail(
    {
      threadId: threadId ?? "",
      turnId: turnId ?? "",
      itemId: item.id,
      expectedType: "mcpToolCall",
    },
    visible && canRead,
    item.server,
    item.tool,
  );
  const label =
    termination === "unverified"
      ? `正在核对轮次状态 · ${item.server}.${item.tool}`
      : nativeMcpToolLabel(item, i18n?.language ?? "zh", !running);
  const progress = (item as McpCall & { progressMessage?: string })
    .progressMessage;
  return (
    <div className="codex-tool-call">
      <NativeToolDisclosure
        className="codex-native-mcp"
        icon={<NativeToolIcon name="mcp" />}
        summary={label}
        running={running}
        onExpandedChange={
          canRead
            ? (expanded) => (expanded ? detail.load() : detail.clear())
            : undefined
        }
      >
        {canExpand ? (
          canRead ? (
            <McpToolDetail
              summaryItem={item}
              detail={detail}
              termination={termination}
            />
          ) : (
            <McpToolCallBody
              item={item}
              termination={termination}
              metadataOnly={metadataOnly}
            />
          )
        ) : null}
      </NativeToolDisclosure>
      {!appEntryDismissed && hasMcpAppResource(item) && threadId && turnId && (
        <OptionalSessionPanel
          label="工具应用"
          onClose={() => setAppEntryDismissed(true)}
        >
          <Suspense fallback={<p role="status">正在加载应用入口…</p>}>
            <McpAppView threadId={threadId} turnId={turnId} itemId={item.id} />
          </Suspense>
        </OptionalSessionPanel>
      )}
      {progress && (
        <p role="status" className="codex-tool-progress">
          {progress}
        </p>
      )}
    </div>
  );
}

/** Instantiated only inside the expanded row, without body-bearing state in the header. */
function McpToolDetail({
  summaryItem,
  detail,
  termination,
}: {
  summaryItem: McpCall;
  detail: ReturnType<typeof useMcpDetail>;
  termination?: RenderTermination;
}) {
  const { t } = useTranslation("thread");
  const phase = detail.state.phase;
  const item = phase === "ready" ? detail.itemRef.current : null;
  if (item)
    return (
      <McpToolCallBody
        key="saved"
        item={item}
        termination={termination}
        saved
      />
    );
  return (
    <McpToolCallBody
      key="projected"
      item={summaryItem}
      termination={termination}
      metadataOnly
    >
      <div
        className="codex-command-output-content"
        data-mcp-detail-state={phase}
      >
        <p role="status">{t(`command.detail.${phase}`)}</p>
        {phase !== "loading" && (
          <button type="button" data-command-detail-load onClick={detail.load}>
            {t(
              phase === "unloaded"
                ? "command.detail.load"
                : "command.detail.retry",
            )}
          </button>
        )}
      </div>
    </McpToolCallBody>
  );
}

function McpToolCallBody({
  item,
  termination,
  metadataOnly = false,
  saved = false,
  children,
}: {
  item: McpCall;
  termination?: RenderTermination;
  metadataOnly?: boolean;
  saved?: boolean;
  children?: ReactNode;
}) {
  const { t, i18n } = useTranslation("thread");
  const chinese = (i18n?.language ?? "zh").startsWith("zh");
  const [raw, setRaw] = useState(false);
  const [argsOpen, setArgsOpen] = useState(false);
  const [argsMore, setArgsMore] = useState(false);
  const rawLabel = chinese
    ? "显示原始工具调用输出"
    : "Show raw tool call output";
  const error = item.error?.message;
  const presentation = metadataOnly
    ? { content: [], structured: null }
    : nativeMcpResultPresentation(
        item.result?.content,
        item.result?.structuredContent,
      );
  const hasContent = !!presentation.content.length,
    structured = presentation.structured;
  return (
    <>
      {item.arguments != null && (
        <div className="codex-mcp-arguments">
          <button
            type="button"
            aria-label="展开 参数"
            aria-expanded={argsOpen}
            title="展开"
            onClick={() => setArgsOpen((value) => !value)}
          >
            展开
          </button>
          {argsOpen &&
            item.arguments &&
            typeof item.arguments === "object" &&
            !Array.isArray(item.arguments) && (
              <div>
                <pre className="codex-native-tool-json">
                  {nativeToolJson(
                    Object.fromEntries(
                      Object.entries(item.arguments).slice(
                        0,
                        argsMore ? undefined : 4,
                      ),
                    ),
                  )}
                </pre>
                {Object.keys(item.arguments).length > 4 && (
                  <button
                    type="button"
                    onClick={() => setArgsMore((value) => !value)}
                  >
                    {argsMore
                      ? "收起部分条目"
                      : `再显示 ${Object.keys(item.arguments).length - 4} 项`}
                  </button>
                )}
              </div>
            )}
        </div>
      )}
      {error && <p role="alert">{error}</p>}
      {hasContent && <ToolContent content={presentation.content} />}
      {structured != null && (
        <pre className="codex-native-tool-json">
          {nativeToolJson(structured)}
        </pre>
      )}
      {!metadataOnly &&
        !hasContent &&
        structured == null &&
        !error &&
        termination !== "unverified" && (
          <p>
            {saved && item.result == null
              ? t("command.detail.missingOutput")
              : chinese
                ? "工具未返回任何内容"
                : "Tool returned no content"}
          </p>
        )}
      {termination && (
        <p role="status">
          {termination === "unverified"
            ? "正在核对轮次状态"
            : t(
                termination === "interrupted"
                  ? "activity.interrupted"
                  : termination === "failed"
                    ? "activity.failed"
                    : "activity.ended",
              )}
        </p>
      )}
      {!metadataOnly && (
        <button
          type="button"
          className="codex-native-tool-raw-button"
          aria-label={rawLabel}
          onClick={() => setRaw(true)}
        >
          <NativeToolIcon name="raw" />
        </button>
      )}
      {metadataOnly && (children ?? <TranscriptDetailsNotice />)}
      {raw && !metadataOnly && (
        <Dialog open onOpenChange={setRaw}>
          <DialogContent className="codex-file-preview max-w-[90vw] max-h-[90dvh] overflow-auto">
            <DialogTitle>
              {chinese
                ? `原始 ${item.server}.${item.tool} 工具调用输出`
                : `Raw ${item.server}.${item.tool} tool call output`}
            </DialogTitle>
            <pre className="codex-native-tool-json">
              {nativeToolJson({
                callId: item.id,
                invocation: {
                  server: item.server,
                  tool: item.tool,
                  arguments: item.arguments,
                },
                durationMs: item.durationMs,
                result: item.result,
                error: item.error,
              })}
            </pre>
          </DialogContent>
        </Dialog>
      )}
    </>
  );
}
