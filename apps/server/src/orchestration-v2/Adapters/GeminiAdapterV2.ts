import {
  GEMINI_AUTO_MODEL,
  ProviderDriverKind,
  type ModelSelection,
  type OrchestrationV2ProviderCapabilities,
  type ProviderInstanceId,
  type ProviderSetupError,
} from "@prismux/core-contracts";
import type { SelfInvocation } from "@prismux/core-shared/nodeRuntime";
import * as EffectAcpErrors from "@prismux/effect-acp/errors";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import type * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import type * as SecureRandom from "effect/crypto/SecureRandom";

import type * as AcpSessionRuntime from "@prismux/provider-acp/server/AcpSessionRuntime";
import {
  AcpProviderCapabilitiesV2,
  makeAcpAdapterV2,
  type AcpAdapterV2Flavor,
  type AcpAdapterV2RuntimeInput,
} from "@prismux/provider-acp/server/adapter";
import { makeProviderFailure } from "@prismux/provider-core/server/failure";

export const GEMINI_DRIVER_KIND = ProviderDriverKind.make("gemini");

const isAcpRequestError = Schema.is(EffectAcpErrors.AcpRequestError);
const GEMINI_RATE_LIMIT_RE =
  /(?:\b429\b|RESOURCE_EXHAUSTED|RATELIMIT_EXCEEDED|too many requests|quota exceeded|rate[_\s-]?limit)/i;
const GEMINI_AUTH_REQUIRED_RE =
  /(?:not authenticated|sign in|login required|unauthenticated|invalid api key|missing api key|oauth)/i;

export const GeminiProviderCapabilitiesV2 = {
  ...AcpProviderCapabilitiesV2,
  sessions: {
    ...AcpProviderCapabilitiesV2.sessions,
    supportsModelSwitchInSession: true,
    supportsRuntimeModeSwitchInSession: true,
  },
  tools: {
    ...AcpProviderCapabilitiesV2.tools,
    supportsMcpTools: true,
  },
} satisfies OrchestrationV2ProviderCapabilities;

export function resolveGeminiAcpModelId(selection: ModelSelection): string | undefined {
  const trimmed = selection.model.trim();
  if (trimmed.length === 0) return undefined;
  const lower = trimmed.toLowerCase();
  if (lower === GEMINI_AUTO_MODEL || lower === "default") {
    return undefined;
  }
  return trimmed;
}

export function isGeminiSignInRequiredError(cause: unknown): boolean {
  if (isAcpRequestError(cause)) {
    return cause.code === -32000 || GEMINI_AUTH_REQUIRED_RE.test(cause.errorMessage);
  }
  if (cause instanceof Error) {
    return GEMINI_AUTH_REQUIRED_RE.test(cause.message);
  }
  return typeof cause === "string" && GEMINI_AUTH_REQUIRED_RE.test(cause);
}

export function classifyGeminiPromptFailure(cause: unknown) {
  const rawMessage = isAcpRequestError(cause)
    ? cause.errorMessage
    : cause instanceof Error
      ? cause.message
      : typeof cause === "string"
        ? cause
        : "";
  if (GEMINI_RATE_LIMIT_RE.test(rawMessage)) {
    return makeProviderFailure({
      cause,
      message:
        "Google Gemini CLI 免费层当前触发速率或配额限流（429 RESOURCE_EXHAUSTED）。请稍后重试，或切换至 Auto 自动路由 / 其他可用模型，也可配置 GEMINI_API_KEY 提升配额。",
      code: isAcpRequestError(cause) ? String(cause.code) : "429",
      class: "usage_limit",
      retryable: true,
    });
  }
  if (isAcpRequestError(cause)) {
    return makeProviderFailure({
      cause,
      message: cause.errorMessage,
      code: String(cause.code),
      class: "provider_error",
    });
  }
  return makeProviderFailure({
    cause,
    class: "provider_error",
  });
}

export interface GeminiAdapterV2Options {
  readonly instanceId: ProviderInstanceId;
  readonly selfInvocation: SelfInvocation;
  readonly customModels?: ReadonlyArray<string>;
  readonly makeRuntime: (
    input: AcpAdapterV2RuntimeInput,
  ) => Effect.Effect<
    AcpSessionRuntime.AcpSessionRuntime["Service"],
    EffectAcpErrors.AcpError | ProviderSetupError,
    ChildProcessSpawner.ChildProcessSpawner | SecureRandom.SecureRandom | Scope.Scope
  >;
  readonly onSessionConfigurationUpdate?: AcpAdapterV2Flavor["onSessionConfigurationUpdate"];
  readonly onAvailableCommandsUpdate?: AcpAdapterV2Flavor["onAvailableCommandsUpdate"];
  readonly nativeLogging?: Parameters<typeof makeAcpAdapterV2>[0]["nativeLogging"];
  readonly continuationRequests?: Parameters<typeof makeAcpAdapterV2>[0]["continuationRequests"];
}

export function makeGeminiAcpAdapterFlavor(options: GeminiAdapterV2Options): AcpAdapterV2Flavor {
  return {
    driver: GEMINI_DRIVER_KIND,
    runtimeHarness: "Gemini CLI",
    capabilities: GeminiProviderCapabilitiesV2,
    // Keep MCP tool exposure immutable (`gateway`) so Gemini implicit Prompt Cache stays intact.
    deferMcpTools: "gateway",
    compactViaAdvertisedCommand: true,
    supportsImagePrompts: true,
    reportsPerTurnPromptUsage: true,
    geminiPromptUsage: true,
    resolveModelId: resolveGeminiAcpModelId,
    requiresSignIn: isGeminiSignInRequiredError,
    promptFailure: classifyGeminiPromptFailure,
    ...(options.customModels && options.customModels.length > 0
      ? { customModels: options.customModels }
      : {}),
    ...(options.onSessionConfigurationUpdate
      ? { onSessionConfigurationUpdate: options.onSessionConfigurationUpdate }
      : {}),
    ...(options.onAvailableCommandsUpdate
      ? { onAvailableCommandsUpdate: options.onAvailableCommandsUpdate }
      : {}),
    makeRuntime: (input) =>
      options.makeRuntime(input).pipe(
        Effect.mapError((cause): EffectAcpErrors.AcpError =>
          cause._tag === "ProviderSetupError"
            ? new EffectAcpErrors.AcpTransportError({ detail: cause.detail, cause })
            : cause,
        ),
      ),
  };
}

export const makeGeminiAdapterV2 = Effect.fn("makeGeminiAdapterV2")(function* (
  options: GeminiAdapterV2Options,
) {
  return yield* makeAcpAdapterV2({
    instanceId: options.instanceId,
    flavor: makeGeminiAcpAdapterFlavor(options),
    selfInvocation: options.selfInvocation,
    ...(options.nativeLogging === undefined ? {} : { nativeLogging: options.nativeLogging }),
    ...(options.continuationRequests === undefined
      ? {}
      : { continuationRequests: options.continuationRequests }),
  });
});
