import { classifyCodexManagedError } from "../../../provider/CodexManagedErrors.ts";
import {
  codexMessageResetAt,
  codexUsageLimitResetAt,
  type CodexRateLimitSnapshot,
} from "../../../provider/codexUsageLimits.ts";
import type {
  OrchestrationV2ProviderFailure,
  OrchestrationV2ProviderRetry,
} from "@prismux/core-contracts";
import type * as CodexSchema from "@prismux/effect-codex-app-server/schema";
import type * as DateTime from "effect/DateTime";

export function parseCodexRetryProgress(
  message: string,
): Pick<OrchestrationV2ProviderRetry, "attempt" | "maxAttempts"> | null {
  const match = /\b(\d+)\s*\/\s*(\d+)\b/u.exec(message);
  if (match?.[1] === undefined || match[2] === undefined) {
    return null;
  }
  const attempt = Number.parseInt(match[1], 10);
  const maxAttempts = Number.parseInt(match[2], 10);
  if (attempt < 1 || maxAttempts < 1) {
    return null;
  }
  return { attempt, maxAttempts };
}

export function codexErrorInfoCode(value: unknown): string | null {
  if (typeof value === "string") {
    return value;
  }
  if (typeof value !== "object" || value === null) {
    return null;
  }
  return Object.keys(value)[0] ?? null;
}

export type CodexErrorInfo = CodexSchema.ServerNotification__CodexErrorInfo;

/**
 * Retry exhaustion only says why it failed through the last attempt's HTTP
 * status. Exhaustion on 429 is a usage or rate limit, so it keeps the Limited
 * state and resume controls; other statuses stay provider or transport errors.
 */
function codexExhaustionHttpStatus(errorInfo: CodexErrorInfo | null | undefined): number | null {
  return typeof errorInfo === "object" &&
    errorInfo !== null &&
    "responseTooManyFailedAttempts" in errorInfo
    ? (errorInfo.responseTooManyFailedAttempts.httpStatusCode ?? null)
    : null;
}

export function codexErrorHttpStatus(errorInfo: CodexErrorInfo | null | undefined): number | null {
  const detail =
    typeof errorInfo === "object" && errorInfo !== null ? Object.values(errorInfo)[0] : undefined;
  return typeof detail === "object" &&
    detail !== null &&
    "httpStatusCode" in detail &&
    typeof detail.httpStatusCode === "number"
    ? detail.httpStatusCode
    : null;
}

export function codexUsageLimitError(
  code: string | null,
  errorInfo: CodexErrorInfo | null | undefined,
): boolean {
  return (
    code === "usageLimitExceeded" ||
    code === "rateLimitExceeded" ||
    codexExhaustionHttpStatus(errorInfo) === 429
  );
}

export function codexTerminalFailureClass(
  errorInfo: CodexErrorInfo | null | undefined,
  code: string | null,
) {
  if (codexUsageLimitError(code, errorInfo)) return "usage_limit";
  if (typeof errorInfo === "object" && errorInfo !== null) {
    const transport =
      "responseStreamDisconnected" in errorInfo
        ? errorInfo.responseStreamDisconnected
        : "responseStreamConnectionFailed" in errorInfo
          ? errorInfo.responseStreamConnectionFailed
          : "httpConnectionFailed" in errorInfo
            ? errorInfo.httpConnectionFailed
            : undefined;
    if (transport !== undefined && transport.httpStatusCode == null) return "transport_error";
  }
  return "provider_error";
}

export function codexTerminalErrorNeedsEvidence(
  errorInfo: CodexErrorInfo | null | undefined,
  code: string | null,
) {
  return (
    code === "other" ||
    (code === "responseTooManyFailedAttempts" && codexExhaustionHttpStatus(errorInfo) === null)
  );
}

/**
 * Codex wraps structured service failures in generic turn errors. Preserve the
 * inner code and safe message; sharing allowance limits also change the class.
 */
export function withCodexManagedFailure(
  failure: OrchestrationV2ProviderFailure,
  nativeError: unknown,
): OrchestrationV2ProviderFailure {
  const managed = classifyCodexManagedError(nativeError);
  return managed === undefined
    ? failure
    : {
        ...failure,
        message: managed.message,
        code: managed.code,
        ...(managed.usageLimit ? { class: "usage_limit" } : {}),
      };
}

export function failureResetAt(
  failure: OrchestrationV2ProviderFailure,
  snapshot: CodexRateLimitSnapshot | undefined,
  /** Read the failure text against when Codex reported it; omit to use the snapshot only. */
  text?: { readonly failedAt: DateTime.Utc; readonly zone: DateTime.TimeZone },
) {
  // Sharing caps have no reset timestamp in the ordinary Codex allowance snapshot.
  if (classifyCodexManagedError(failure.code)?.usageLimit) return null;
  return (
    codexUsageLimitResetAt(snapshot) ??
    (text === undefined ? null : codexMessageResetAt(failure.message, text.failedAt, text.zone))
  );
}
