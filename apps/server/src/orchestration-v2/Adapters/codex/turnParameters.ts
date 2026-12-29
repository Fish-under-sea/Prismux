import type { ServerProviderModel, ModelSelection, RuntimeMode } from "@prismux/core-contracts";
import { getModelSelectionStringOptionValue } from "@prismux/core-shared/model";
import * as CodexClient from "@prismux/effect-codex-app-server/client";
import * as CodexSchema from "@prismux/effect-codex-app-server/schema";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { getCodexServiceTierOptionValue } from "../../../codexModelOptions.ts";
import { buildCodexAdditionalContext } from "../../../provider/CodexDeveloperInstructions.ts";
import type * as ProviderAdapter from "@prismux/provider-core/server/ProviderAdapter";
import { buildWorkspaceInstructions } from "@prismux/provider-core/server/runtimeInstructions";

const decodeTurnApprovalPolicy = Schema.decodeUnknownEffect(
  Schema.Union([CodexSchema.V2TurnStartParams__AskForApproval, Schema.Null]),
);
const decodeTurnSandboxPolicy = Schema.decodeUnknownEffect(
  Schema.Union([CodexSchema.V2TurnStartParams__SandboxPolicy, Schema.Null]),
);
const decodeTurnReasoningEffort = Schema.decodeUnknownEffect(
  Schema.Union([CodexSchema.V2TurnStartParams__ReasoningEffort, Schema.Null]),
);

export type CodexTurnStartParams = typeof CodexClient.V2TurnStartParams.Type;
const decodeCodexTurnStartParams = Schema.decodeUnknownEffect(CodexClient.V2TurnStartParams);

function codexRuntimeModeTurnDefaults(runtimeMode: RuntimeMode): {
  readonly approvalPolicy: CodexSchema.V2TurnStartParams__AskForApproval;
  readonly approvalsReviewer: CodexSchema.V2TurnStartParams__ApprovalsReviewer;
  readonly sandboxPolicy: CodexSchema.V2TurnStartParams__SandboxPolicy;
} {
  switch (runtimeMode) {
    case "approval-required":
      return {
        approvalPolicy: "untrusted",
        approvalsReviewer: "user",
        sandboxPolicy: {
          type: "readOnly",
        },
      };
    case "auto-accept-edits":
      return {
        approvalPolicy: "on-request",
        approvalsReviewer: "user",
        sandboxPolicy: {
          type: "workspaceWrite",
        },
      };
    case "auto":
      return {
        approvalPolicy: "on-request",
        approvalsReviewer: "auto_review",
        sandboxPolicy: {
          type: "workspaceWrite",
        },
      };
    case "full-access":
      return {
        // `never` also rejects browser and app access prompts before the client sees them.
        approvalPolicy: {
          granular: {
            mcp_elicitations: true,
            request_permissions: false,
            rules: false,
            sandbox_approval: false,
            skill_approval: false,
          },
        },
        approvalsReviewer: "user",
        sandboxPolicy: {
          type: "dangerFullAccess",
        },
      };
  }
}

const isCodexCyberAccessProgram = Schema.is(CodexSchema.V2TurnStartParams__CyberAccessProgram);

export function codexCyberAccess(
  models: ReadonlyArray<ServerProviderModel>,
  model: string,
): { readonly defaultProgram: string | undefined } | undefined {
  const descriptor = models
    .find((candidate) => candidate.slug === model)
    ?.capabilities?.optionDescriptors?.find((candidate) => candidate.id === "cyberAccessProgram");
  return descriptor?.type === "select" ? { defaultProgram: descriptor.currentValue } : undefined;
}

/**
 * Resolves `turn/start` reasoning `summary`: defaults to `"detailed"` (since Codex 0.172+ maps
 * `"auto"` to `"none"` on flagship GPT models), keeps `"auto"` on Bedrock, and honors explicit config.
 */
export function resolveCodexReasoningSummary(input: {
  readonly configuredReasoningSummary?: CodexSchema.V2TurnStartParams__ReasoningSummary | undefined;
  readonly modelProvider?: string | null | undefined;
}): CodexSchema.V2TurnStartParams__ReasoningSummary {
  if (
    input.configuredReasoningSummary !== undefined &&
    input.configuredReasoningSummary !== "auto"
  ) {
    return input.configuredReasoningSummary;
  }
  const provider = input.modelProvider?.trim();
  if (provider && /bedrock/i.test(provider)) {
    return "auto";
  }
  return "detailed";
}

export const buildCodexTurnStartParams = Effect.fn("CodexAdapterV2.buildCodexTurnStartParams")(
  function* (input: {
    readonly nativeThreadId: string;
    readonly codexInput: ReadonlyArray<CodexSchema.V2TurnStartParams__UserInput>;
    readonly runtimePolicy: ProviderAdapter.ProviderAdapterV2RuntimePolicy;
    readonly modelSelection: ModelSelection;
    readonly hasPrismuxMcp?: boolean;
    readonly browserToolsAvailable?: boolean;
    readonly deviceToolsAvailable?: boolean;
    readonly prompt?: string | undefined;
    readonly isSubagent?: boolean;
    readonly hasOpenPreview?: boolean;
    readonly hasOpenDeviceSession?: boolean;
    readonly hasLinkedEnvironments?: boolean;
    /** ChatGPT token sharing does not accept service tiers. */
    readonly omitServiceTier?: boolean;
    readonly appContext?: ProviderAdapter.ProviderAdapterV2TurnInput["appContext"];
    /** Set only for a model that offers Cyber Access; custom models never do. */
    readonly cyberAccess?: { readonly defaultProgram: string | undefined } | undefined;
    /** The user's `model_reasoning_summary` from the Codex config, when set. */
    readonly configuredReasoningSummary?: CodexSchema.V2TurnStartParams__ReasoningSummary;
    /** Active Codex `model_provider` id from `config/read` (used to avoid sending `detailed` to Bedrock). */
    readonly modelProvider?: string;
  }) {
    const runtimeModeDefaults = codexRuntimeModeTurnDefaults(input.runtimePolicy.runtimeMode);
    const approvalPolicy =
      input.runtimePolicy.approvalPolicy === undefined
        ? runtimeModeDefaults.approvalPolicy
        : yield* decodeTurnApprovalPolicy(input.runtimePolicy.approvalPolicy);
    const baseSandboxPolicy =
      input.runtimePolicy.sandboxPolicy === undefined
        ? runtimeModeDefaults.sandboxPolicy
        : yield* decodeTurnSandboxPolicy(input.runtimePolicy.sandboxPolicy);
    const extraRoots = input.runtimePolicy.workspace?.extraRoots ?? [];
    const sandboxPolicy =
      baseSandboxPolicy?.type === "workspaceWrite" && extraRoots.length > 0
        ? {
            ...baseSandboxPolicy,
            writableRoots: [
              ...new Set([...(baseSandboxPolicy.writableRoots ?? []), ...extraRoots]),
            ],
          }
        : baseSandboxPolicy;
    const selectedEffort = getModelSelectionStringOptionValue(
      input.modelSelection,
      "reasoningEffort",
    );
    const effort =
      selectedEffort === undefined ? undefined : yield* decodeTurnReasoningEffort(selectedEffort);
    const serviceTier =
      input.omitServiceTier === true
        ? undefined
        : getCodexServiceTierOptionValue(input.modelSelection);
    // A chosen program goes as is, even one the model lacks, so Codex rejects it visibly.
    const cyberAccessProgram =
      input.cyberAccess === undefined
        ? undefined
        : [
            getModelSelectionStringOptionValue(input.modelSelection, "cyberAccessProgram"),
            input.cyberAccess.defaultProgram,
          ].find(isCodexCyberAccessProgram);
    // MCP-written app context must be quoted user input, not developer instructions.
    const appContext = Object.fromEntries(
      (input.appContext ?? []).map((entry) => [
        entry.key,
        { kind: "untrusted" as const, value: entry.text },
      ]),
    );
    const prismuxContext =
      input.hasPrismuxMcp === true
        ? buildCodexAdditionalContext(
            // Keep reasoningEffort out of prismux_runtime text so changing effort on the
            // protocol request never invalidates the upstream prompt cache prefix.
            { model: input.modelSelection.model },
            {
              browser: input.browserToolsAvailable ?? true,
              device: input.deviceToolsAvailable ?? false,
              ...(input.prompt !== undefined ? { prompt: input.prompt } : {}),
              ...(input.isSubagent !== undefined ? { isSubagent: input.isSubagent } : {}),
              ...(input.hasOpenPreview !== undefined
                ? { hasOpenPreview: input.hasOpenPreview }
                : {}),
              ...(input.hasOpenDeviceSession !== undefined
                ? { hasOpenDeviceSession: input.hasOpenDeviceSession }
                : {}),
              ...(input.hasLinkedEnvironments !== undefined
                ? { hasLinkedEnvironments: input.hasLinkedEnvironments }
                : {}),
            },
          )
        : undefined;
    // Its own entry, so the folder list reaches the model without Prismux's MCP tools too.
    const workspaceInstructions = buildWorkspaceInstructions(input.runtimePolicy);
    const workspaceContext =
      workspaceInstructions === ""
        ? undefined
        : { prismux_workspace: { kind: "application" as const, value: workspaceInstructions } };
    const additionalContext =
      prismuxContext === undefined &&
      workspaceContext === undefined &&
      Object.keys(appContext).length === 0
        ? undefined
        : { ...prismuxContext, ...workspaceContext, ...appContext };
    return yield* decodeCodexTurnStartParams({
      threadId: input.nativeThreadId,
      input: input.codexInput,
      ...(additionalContext ? { additionalContext } : {}),
      cwd: input.runtimePolicy.cwd,
      model: input.modelSelection.model,
      // Flagship GPT-5.5/5.6/6.* catalogues default summaries to "none", so `auto` suppresses
      // reasoning chains unless we explicitly request `detailed` (except on Amazon Bedrock).
      summary: resolveCodexReasoningSummary({
        configuredReasoningSummary: input.configuredReasoningSummary,
        modelProvider: input.modelProvider,
      }),
      // Omitting the reviewer on resume preserves the previous Auto reviewer.
      approvalsReviewer: runtimeModeDefaults.approvalsReviewer,
      ...(approvalPolicy === undefined ? {} : { approvalPolicy }),
      ...(sandboxPolicy === undefined ? {} : { sandboxPolicy }),
      ...(effort === undefined ? {} : { effort }),
      ...(serviceTier === undefined ? {} : { serviceTier }),
      // Codex keeps no per-thread choice for this, so every turn must carry it.
      ...(cyberAccessProgram === undefined ? {} : { cyberAccessProgram }),
      // Codex supplies its own mode instructions; send both modes to clear Plan on exit.
      collaborationMode: {
        mode: input.runtimePolicy.interactionMode,
        settings: {
          model: input.modelSelection.model,
          ...(effort === undefined ? {} : { reasoning_effort: effort }),
        },
      },
    });
  },
);
