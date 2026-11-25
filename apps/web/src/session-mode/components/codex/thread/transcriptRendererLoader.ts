import { createStore } from "zustand/vanilla";
import { recordWorkbenchCrash } from "@session/services/workbenchCrashDiagnostic";

type TranscriptModule = typeof import("./CodexTranscript");

export const transcriptRendererStore = createStore<{
  Renderer: TranscriptModule["default"] | null;
  failure: string | null;
}>(() => ({ Renderer: null, failure: null }));

const RETRY_DELAY_MS = 4_000;
const PREPARATION_TIMEOUT_MS = 12_000;
const moduleFetchError =
  /Failed to fetch dynamically imported module|Importing a module script failed|error loading dynamically imported module|Loading chunk .* failed/i;

let visibleConsumers = 0;
let startedAt: number | undefined;
let initialPending = false;
let initialFetchFailed = false;
let retried = false;
let retryPending = false;
let disposed = false;
let retryTimer: ReturnType<typeof setTimeout>;
let deadline: ReturnType<typeof setTimeout>;

function clearTimers() {
  clearTimeout(retryTimer);
  clearTimeout(deadline);
}

function awaitingRenderer() {
  return !disposed && transcriptRendererStore.getState().Renderer === null;
}

function readRenderer(module: TranscriptModule) {
  if (!module?.default) throw new Error("完整消息模块缺少渲染器。");
  return module.default;
}

function accept(Renderer: TranscriptModule["default"]) {
  if (!awaitingRenderer()) return;
  clearTimers();
  window.removeEventListener("online", retryRenderer);
  transcriptRendererStore.setState({ Renderer, failure: null });
}

function fail(error: unknown) {
  if (!awaitingRenderer()) return;
  clearTimers();
  const failure =
    error instanceof Error ? `${error.name}: ${error.message}` : String(error);
  recordWorkbenchCrash("会话正文", failure, {});
  transcriptRendererStore.setState({ failure: failure.slice(0, 500) });
}

function retryRenderer() {
  if (
    !import.meta.env.DEV ||
    !awaitingRenderer() ||
    startedAt === undefined ||
    retried ||
    !visibleConsumers ||
    document.visibilityState === "hidden" ||
    document.documentElement.dataset.workbenchUpdatePending === "true" ||
    !navigator.onLine ||
    (!initialFetchFailed &&
      (!initialPending || Date.now() - startedAt < RETRY_DELAY_MS))
  )
    return;

  // A fresh lazy component still uses the browser's previous module request.
  // A distinct URL retries the development entry once in this document.
  const url = new URL(import.meta.url);
  url.pathname = url.pathname.replace(
    /\/transcriptRendererLoader\.ts$/,
    "/CodexTranscript.tsx",
  );
  if (
    url.origin !== window.location.origin ||
    !url.pathname.endsWith("/CodexTranscript.tsx")
  )
    return;
  url.search = new URLSearchParams({
    transcriptRetry: String(Date.now()),
  }).toString();
  retried = true;
  retryPending = true;
  void (import(/* @vite-ignore */ url.href) as Promise<TranscriptModule>)
    .then(readRenderer)
    .then(accept, (error: unknown) => {
      retryPending = false;
      if (!initialPending) fail(error);
    });
}

function startRenderer() {
  startedAt = Date.now();
  initialPending = true;
  if (import.meta.env.DEV)
    retryTimer = setTimeout(retryRenderer, RETRY_DELAY_MS);
  deadline = setTimeout(
    () => fail("完整消息渲染模块在 12 秒内没有完成加载。"),
    PREPARATION_TIMEOUT_MS,
  );
  void import("./CodexTranscript")
    .then(readRenderer)
    .then(accept, (error: unknown) => {
      initialPending = false;
      initialFetchFailed =
        error instanceof Error && moduleFetchError.test(error.message);
      if (initialFetchFailed) retryRenderer();
      if (!retryPending) fail(error);
    });
}

/** A shared module load across tabs and split panes in the same document. */
export function observeTranscriptRenderer() {
  if (!awaitingRenderer()) return;
  if (++visibleConsumers === 1)
    window.addEventListener("online", retryRenderer);
  if (startedAt === undefined) startRenderer();
  else retryRenderer();
  return () => {
    if (--visibleConsumers === 0)
      window.removeEventListener("online", retryRenderer);
  };
}

import.meta.hot?.dispose(() => {
  disposed = true;
  clearTimers();
  window.removeEventListener("online", retryRenderer);
});
