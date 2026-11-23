import type { CodexErrorInfo } from "@session/bindings/v2/CodexErrorInfo";

export type NativeRetryReason = "serverOverloaded" | "unauthorized";

export function nativeRetryReason(
  errorInfo?: CodexErrorInfo | null,
  details?: string | null,
): NativeRetryReason | undefined {
  if (errorInfo === "serverOverloaded" || errorInfo === "unauthorized")
    return errorInfo;
  const status =
    errorInfo &&
    typeof errorInfo === "object" &&
    "responseStreamDisconnected" in errorInfo
      ? errorInfo.responseStreamDisconnected?.httpStatusCode
      : undefined;
  // Some providers report an upstream error inside an already-open response
  // stream. Codex then puts the status in the detail, with no HTTP status field.
  if (status === 429 || /\(429:\s|\bupstream status 429\b/i.test(details ?? ""))
    return "serverOverloaded";
  if (
    status === 401 ||
    /\b(?:token_revoked|upstream status 401)\b/i.test(details ?? "")
  )
    return "unauthorized";
}
