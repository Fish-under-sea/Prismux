import * as Cause from "effect/Cause";
import * as Predicate from "effect/Predicate";
import * as Schema from "effect/Schema";
import * as ProviderAdapter from "@prismux/provider-core/server/ProviderAdapter";
import {
  ClaudeAgentSdkQueryRunnerError,
  ClaudeMcpRegistrationTimeoutError,
} from "./queryProtocol.ts";

const isClaudeAgentSdkQueryRunnerError = Schema.is(ClaudeAgentSdkQueryRunnerError);

export const isClaudeConversationNotFound = (
  cause: Cause.Cause<ClaudeAgentSdkQueryRunnerError>,
) => {
  const error = Cause.squash(cause);
  return (
    isClaudeAgentSdkQueryRunnerError(error) &&
    Predicate.isTagged(error.cause, "ClaudeConversationNotFoundError")
  );
};
export const isClaudeMcpRegistrationTimeoutError = Schema.is(ClaudeMcpRegistrationTimeoutError);
export const isProviderAdapterRuntimeRequestResponseError = Schema.is(
  ProviderAdapter.ProviderAdapterRuntimeRequestResponseError,
);
export const isProviderAdapterRollbackThreadError = Schema.is(
  ProviderAdapter.ProviderAdapterRollbackThreadError,
);

export function queryRunnerError(cause: unknown, method: string): ClaudeAgentSdkQueryRunnerError {
  return isClaudeAgentSdkQueryRunnerError(cause)
    ? cause
    : new ClaudeAgentSdkQueryRunnerError({ cause, method });
}

const CLAUDE_PROCESS_EXIT_ERROR_CLASSES: ReadonlySet<unknown> = new Set([
  "process_killed_by_signal",
  "process_exited_nonzero",
]);

// The SDK's exit Error appends Claude's stderr tail to `message`; `telemetryMessage` omits it.
export function claudeProcessExit(
  sdkError: unknown,
): { readonly status: string; readonly code: string } | undefined {
  if (typeof sdkError !== "object" || sdkError === null) return undefined;
  const { errorClass, telemetryMessage } = sdkError as Record<string, unknown>;
  return typeof errorClass === "string" &&
    CLAUDE_PROCESS_EXIT_ERROR_CLASSES.has(errorClass) &&
    typeof telemetryMessage === "string"
    ? { status: telemetryMessage, code: errorClass }
    : undefined;
}

export function claudeProcessExitFailure(
  cause: Cause.Cause<ClaudeAgentSdkQueryRunnerError>,
): { readonly message: string; readonly code: string } | undefined {
  const error = Cause.squash(cause);
  const exit = claudeProcessExit(isClaudeAgentSdkQueryRunnerError(error) ? error.cause : error);
  return exit === undefined ? undefined : { message: `${exit.status}.`, code: exit.code };
}
