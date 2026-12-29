import type {
  Event as OpenCodeEvent,
  Part as OpenCodePart,
  PermissionRequest,
  PermissionRuleset,
  QuestionRequest,
  ToolPart,
} from "@opencode-ai/sdk/v2";
import type {
  ModelSelection,
  OrchestrationV2AppThread,
  OrchestrationV2ExecutionNode,
  OrchestrationV2ProviderFailure,
  OrchestrationV2ProviderThread,
  OrchestrationV2ProviderTurn,
  OrchestrationV2RuntimeRequest,
  OrchestrationV2Subagent,
  OrchestrationV2TurnItem,
  PlanId,
  RuntimeRequestId,
  ThreadId,
} from "@prismux/core-contracts";
import type * as ProviderAdapter from "@prismux/provider-core/server/ProviderAdapter";
import {
  toLiveTurnTimingFields,
  type TurnStepTimingSummary,
  type TurnStepTimingTracker,
} from "@prismux/provider-core/server/turnStepTiming";
import * as DateTime from "effect/DateTime";
import type * as Deferred from "effect/Deferred";
import type * as Semaphore from "effect/Semaphore";
import type { OpenCodePermissionRequestKind } from "../protocol.js";

export type TerminalTurnStatus = Extract<
  OrchestrationV2ProviderTurn["status"],
  "completed" | "interrupted" | "failed" | "cancelled"
>;

export type OpenCodeStepUsage = Pick<
  Extract<OpenCodePart, { readonly type: "step-finish" }>,
  "id" | "tokens"
>;

interface OpenCodeTurnTokenUsageAccumulator {
  readonly partIds: Set<string>;
  readonly promptMessageIds: Set<string>;
  readonly assistantOwnershipByMessageId: Map<string, "owned" | "other" | "unknown">;
  readonly unresolvedStepsByMessageId: Map<string, Map<string, OpenCodeStepUsage>>;
  inputTokens: number;
  cachedInputTokens: number;
  cacheCreationTokens: number;
  outputTokens: number;
  reasoningTokens: number;
  hasSubagents: boolean;
  complete: boolean;
  lastStep: OpenCodeStepUsage | null;
}

export function makeOpenCodeTurnTokenUsageAccumulator(): OpenCodeTurnTokenUsageAccumulator {
  return {
    partIds: new Set(),
    promptMessageIds: new Set(),
    assistantOwnershipByMessageId: new Map(),
    unresolvedStepsByMessageId: new Map(),
    inputTokens: 0,
    cachedInputTokens: 0,
    cacheCreationTokens: 0,
    outputTokens: 0,
    reasoningTokens: 0,
    hasSubagents: false,
    complete: true,
    lastStep: null,
  };
}

export function accumulateOpenCodeStepUsage(
  accumulator: OpenCodeTurnTokenUsageAccumulator,
  part: OpenCodeStepUsage,
): void {
  if (accumulator.partIds.has(part.id)) return;
  accumulator.partIds.add(part.id);
  accumulator.inputTokens += part.tokens.input + part.tokens.cache.read + part.tokens.cache.write;
  accumulator.cachedInputTokens += part.tokens.cache.read;
  accumulator.cacheCreationTokens += part.tokens.cache.write;
  accumulator.outputTokens += part.tokens.output + part.tokens.reasoning;
  accumulator.reasoningTokens += part.tokens.reasoning;
  accumulator.lastStep = part;
}

// The last step's prompt plus output is the context the next request starts from.
export function openCodeContextUsage(
  lastStep: OpenCodeStepUsage | null,
  contextWindow: number | undefined,
  updatedAt: DateTime.Utc,
  cumulative?: Pick<
    OpenCodeTurnTokenUsageAccumulator,
    "inputTokens" | "cachedInputTokens" | "cacheCreationTokens" | "outputTokens" | "reasoningTokens"
  >,
  timing?: TurnStepTimingSummary,
): Pick<OrchestrationV2ProviderTurn, "tokenUsage"> {
  if (lastStep === null) return {};
  const { tokens } = lastStep;
  const stepInputTokens = tokens.input + tokens.cache.read + tokens.cache.write;
  const inputTokens = cumulative !== undefined ? cumulative.inputTokens : stepInputTokens;
  const cachedInputTokens =
    cumulative !== undefined ? cumulative.cachedInputTokens : tokens.cache.read;
  const cacheCreationTokens =
    cumulative !== undefined ? cumulative.cacheCreationTokens : tokens.cache.write;
  const outputTokens =
    cumulative !== undefined ? cumulative.outputTokens : tokens.output + tokens.reasoning;
  const reasoningOutputTokens =
    cumulative !== undefined ? cumulative.reasoningTokens : tokens.reasoning;
  return {
    tokenUsage: {
      usedTokens: stepInputTokens + tokens.output,
      maxTokens: contextWindow ?? null,
      inputTokens,
      cachedInputTokens,
      ...(cacheCreationTokens > 0 ? { cacheCreationTokens } : {}),
      outputTokens,
      reasoningOutputTokens,
      ...(timing === undefined ? {} : toLiveTurnTimingFields(timing)),
      updatedAt: DateTime.formatIso(updatedAt),
    },
  };
}

export interface ActiveOpenCodeTurn {
  readonly usage: OpenCodeTurnTokenUsageAccumulator;
  readonly stepTiming: TurnStepTimingTracker;
  readonly isRoot: boolean;
  readonly threadId: ThreadId;
  readonly runId: ProviderAdapter.ProviderAdapterV2TurnInput["runId"] | null;
  readonly rootNodeId: ProviderAdapter.ProviderAdapterV2TurnInput["rootNodeId"];
  readonly appThread: OrchestrationV2AppThread;
  readonly modelSelection: ModelSelection;
  readonly runtimePolicy: ProviderAdapter.ProviderAdapterV2RuntimePolicy;
  readonly providerTurnId: OrchestrationV2ProviderTurn["id"];
  readonly providerThreadId: OrchestrationV2ProviderTurn["providerThreadId"];
  readonly runOrdinal: number;
  readonly startedAt: DateTime.Utc;
  readonly itemOrdinals: Map<string, number>;
  readonly parts: Map<string, Exclude<OpenCodePart, ToolPart>>;
  readonly partIdsByMessage: Map<string, Set<string>>;
  readonly toolNamesByCallId: Map<string, string>;
  mcpServerNames?: ReadonlyArray<string>;
  readonly providerTurn: OrchestrationV2ProviderTurn;
  nextItemOrdinal: number;
  nativeUserMessageId: string | null;
  admissionMessageId: string | null;
  readonly priorWakePromptIds: Set<string>;
  priorWakeSettled: Deferred.Deferred<void> | null;
  interrupted: boolean;
  finalized: boolean;
  contextOverflow: OrchestrationV2ProviderFailure | null;
  planId: PlanId | null;
  admissionGeneration: number;
  admissionReconciliationGeneration: number | null;
  admissionPending: boolean;
  admissionAccepted: boolean;
  admissionMessageObserved: boolean;
  idleDuringAdmission: boolean;
  admissionUncertain: boolean;
  admissionStatusSequence: number;
  admissionSettled: Deferred.Deferred<void>;
  admissionAbortController: AbortController | null;
}

export interface OpenCodeSubagentContext {
  readonly nativeItemId: string;
  readonly nodeId: OrchestrationV2Subagent["id"];
  readonly parentState: OpenCodeThreadState;
  readonly parentTurn: ActiveOpenCodeTurn;
  readonly prompt: string;
  readonly title: string | null;
  readonly startedAt: DateTime.Utc;
  childSessionId: string | null;
  childThreadId: ThreadId | null;
  childProviderThreadId: OrchestrationV2ProviderThread["id"] | null;
  model: string | null;
  result: string | null;
  // A background task call returns at launch; held here until its child session stops.
  launch: ToolPart | null;
}

/** Root work OpenCode began with no T3 turn, such as a background task's result; held until a run admits it. */
export interface OpenCodeWake {
  readonly events: Array<OpenCodeEvent>;
  // A user message alone can be a late update; only a busy root is work worth a run.
  offered: boolean;
  cancelling: boolean;
  readonly admission: Deferred.Deferred<boolean>;
  settled: Deferred.Deferred<void>;
}

export interface OpenCodeThreadState {
  readonly nativeSessionId: string;
  providerThread: OrchestrationV2ProviderThread;
  appThread: OrchestrationV2AppThread | null;
  activeTurn: ActiveOpenCodeTurn | null;
  readonly providerTurns: Map<string, OrchestrationV2ProviderTurn>;
  readonly runtimeRequests: Map<string, OrchestrationV2RuntimeRequest>;
  readonly messageRoles: Map<string, "user" | "assistant">;
  readonly userMessageIds: Array<string>;
  parentSubagent: OpenCodeSubagentContext | null;
  // null: a child resumed after a restart, whose next ordinal is recovered from OpenCode.
  nextChildTurnOrdinal: number | null;
  nextAdmissionGeneration: number;
  wake: OpenCodeWake | null;
  readonly lifecyclePermit: Semaphore.Semaphore;
  permission: PermissionRuleset;
  /** Parent rules last written into this child's `permission`; empty for root sessions. */
  inheritedPermission: PermissionRuleset;
}

export interface OpenCodeRequestOwner {
  readonly state: OpenCodeThreadState;
  readonly turn: ActiveOpenCodeTurn;
  readonly subagent: OpenCodeSubagentContext | null;
}

export function topLevelRequestOwner(state: OpenCodeThreadState): OpenCodeRequestOwner | undefined {
  let owner = state;
  let subagent: OpenCodeSubagentContext | null = null;
  while (owner.parentSubagent !== null) {
    subagent = owner.parentSubagent;
    owner = subagent.parentState;
  }
  return owner.activeTurn === null ? undefined : { state: owner, turn: owner.activeTurn, subagent };
}

export interface PendingOpenCodeRequest {
  readonly requestId: RuntimeRequestId;
  readonly nativeRequestId: string;
  readonly nativeSessionId: string;
  readonly turn: ActiveOpenCodeTurn;
  readonly state: OpenCodeThreadState;
  readonly nodeId: OrchestrationV2ExecutionNode["id"];
  readonly parentNodeId: OrchestrationV2ExecutionNode["id"];
  readonly turnItemId: OrchestrationV2TurnItem["id"];
  readonly requestKind: OpenCodePermissionRequestKind | "user_input";
  readonly createdAt: DateTime.Utc;
  readonly permission?: PermissionRequest;
  readonly question?: QuestionRequest;
}
