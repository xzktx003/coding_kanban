import { useEffect, useState } from "react";
import { Button } from "@session/components/ui/button";
import { buildEventUrl } from "@session/hooks/runtime";
import { readWithDeadline } from "@session/services/sessionReadQueue";

const imageTimeoutMs = 15_000;
const diagnosticTimeoutMs = 5_000;

function imageError(response: Response) {
  if (response.status === 404) return "图片已移动或不存在。";
  if (response.status === 401 || response.status === 403)
    return "当前没有权限读取这张图片。";
  if (response.status === 415) return "此文件的格式无法预览。";
  if (!response.ok) return "图片服务暂时无法读取此文件。";
  return "浏览器无法完整读取或解码这张图片。";
}

type Status = "loading" | "ready" | "checking" | { error: string };

function ImageAttempt({
  src,
  name,
  onRetry,
}: {
  src: string;
  name: string;
  onRetry: () => void;
}) {
  const [status, setStatus] = useState<Status>("loading");

  useEffect(() => {
    if (status !== "loading") return;
    const timeout = window.setTimeout(
      () =>
        setStatus((current) =>
          current === "loading" ? { error: "读取图片超时。" } : current,
        ),
      imageTimeoutMs,
    );
    return () => window.clearTimeout(timeout);
  }, [status]);

  useEffect(() => {
    if (status !== "checking") return;
    const controller = new AbortController();
    // The browser owns the image stream. A bodyless request diagnoses failures.
    void readWithDeadline(
      (signal) => fetch(src, { method: "HEAD", cache: "no-store", signal }),
      diagnosticTimeoutMs,
      controller.signal,
    ).then(
      (response) => {
        if (!controller.signal.aborted)
          setStatus({ error: imageError(response) });
      },
      () => {
        if (!controller.signal.aborted)
          setStatus({ error: "暂时无法连接图片服务。" });
      },
    );
    return () => controller.abort();
  }, [src, status]);

  if (typeof status === "object")
    return (
      <div className="flex h-full min-h-0 flex-col items-center justify-center gap-3 p-4 text-center text-sm">
        <p role="alert">{status.error}</p>
        <Button type="button" variant="outline" size="sm" onClick={onRetry}>
          重试图片预览
        </Button>
      </div>
    );

  return (
    <div
      className="h-full min-h-0 overflow-auto p-3"
      aria-busy={status !== "ready"}
    >
      {status !== "ready" && (
        <p role="status" className="text-sm text-muted-foreground">
          {status === "checking" ? "正在检查图片状态…" : "正在加载图片…"}
        </p>
      )}
      {status !== "checking" && (
        <img
          alt={name}
          className="mx-auto block max-w-full object-contain"
          style={status === "ready" ? undefined : { visibility: "hidden" }}
          src={src}
          onLoad={() =>
            setStatus((current) => (current === "loading" ? "ready" : current))
          }
          onError={() =>
            setStatus((current) =>
              current === "loading" ? "checking" : current,
            )
          }
        />
      )}
    </div>
  );
}

export function WorkspaceImagePreview({
  root,
  path,
}: {
  root: string;
  path: string;
}) {
  const [attempt, setAttempt] = useState(0);
  const query = new URLSearchParams({ root, path });
  if (attempt > 0) query.set("retry", String(attempt));
  const src = buildEventUrl(
    (root === "/" ? "/local-files/asset?" : "/workspace-files/asset?") + query,
  );
  return (
    <ImageAttempt
      key={src}
      src={src}
      name={path.split("/").at(-1) ?? path}
      onRetry={() => setAttempt((current) => current + 1)}
    />
  );
}
