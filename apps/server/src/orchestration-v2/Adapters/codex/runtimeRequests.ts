import type {
  OrchestrationV2ExecutionNode,
  OrchestrationV2RuntimeRequest,
  OrchestrationV2TurnItem,
  ProviderApprovalOption,
  ProviderRequestKind,
} from "@prismux/core-contracts";
import type * as CodexSchema from "@prismux/effect-codex-app-server/schema";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import type { CodexAdapterEnvironment } from "./adapterEnvironment.ts";
import type { CodexSessionState } from "./sessionState.ts";
import { CODEX_PROVIDER } from "./capabilities.ts";
import { nonEmptyText } from "./toolItems.ts";
import { toProtocolError, codexNativeItemRef } from "./protocol.ts";
import { type ActiveCodexTurnContext, approvalOwnerCodexTurn } from "./turnContext.ts";

export function makeCodexRuntimeRequests(
  { idAllocator }: CodexAdapterEnvironment,
  { resolveItemOrdinal }: CodexSessionState,
) {
  const buildApprovalRequestArtifacts = Effect.fn("CodexAdapterV2.buildApprovalRequestArtifacts")(
    function* (input: {
      readonly context: ActiveCodexTurnContext;
      readonly nativeItemId: string;
      readonly nativeRequestId: string;
      readonly requestKind: ProviderRequestKind;
      readonly prompt?: string | null;
      readonly reason?: string | null;
      readonly appName?: string;
      readonly options?: ReadonlyArray<ProviderApprovalOption>;
    }) {
      const createdAt = yield* DateTime.now;
      const { owner, subagent } = approvalOwnerCodexTurn(input.context);
      const parentNodeId =
        subagent?.subagentNodeId ??
        idAllocator.derive.nodeFromProviderItem({
          driver: CODEX_PROVIDER,
          nativeItemId: input.nativeItemId,
        });
      const ordinal = yield* resolveItemOrdinal(
        owner,
        `${input.nativeItemId}:approval:${input.nativeRequestId}`,
      );
      const requestId = yield* idAllocator.allocate.runtimeRequest({
        driver: CODEX_PROVIDER,
        providerTurnId: owner.providerTurnId,
        nativeRequestId: input.nativeRequestId,
      });
      const nodeId = idAllocator.derive.approvalNode({ requestId });
      const providerSessionId = owner.input.providerThread.providerSessionId;
      if (providerSessionId === null) {
        return yield* toProtocolError(
          `Provider thread ${owner.providerThread.id} is missing a provider session id.`,
        );
      }
      const node: OrchestrationV2ExecutionNode = {
        id: nodeId,
        threadId: owner.projectionThreadId,
        runId: owner.projectionRunId,
        parentNodeId,
        rootNodeId: owner.rootNodeId,
        kind: "approval_request",
        status: "waiting",
        countsForRun: false,
        providerThreadId: owner.providerThread.id,
        providerTurnId: owner.providerTurnId,
        nativeItemRef: codexNativeItemRef(input.nativeItemId),
        runtimeRequestId: requestId,
        checkpointScopeId: null,
        startedAt: createdAt,
        completedAt: null,
      };
      const request: OrchestrationV2RuntimeRequest = {
        id: requestId,
        nodeId,
        providerTurnId: owner.providerTurnId,
        nativeRequestRef: {
          driver: CODEX_PROVIDER,
          nativeId: input.nativeRequestId,
          strength: "strong",
        },
        kind: input.requestKind,
        status: "pending",
        responseCapability: {
          type: "live",
          providerSessionId,
        },
        createdAt,
        resolvedAt: null,
      };
      const turnItem: OrchestrationV2TurnItem = {
        id: idAllocator.derive.approvalTurnItem({ requestId }),
        threadId: owner.projectionThreadId,
        runId: owner.projectionRunId,
        nodeId,
        providerThreadId: owner.providerThread.id,
        providerTurnId: owner.providerTurnId,
        nativeItemRef: codexNativeItemRef(input.nativeItemId),
        parentItemId: null,
        ordinal,
        status: "waiting",
        title: null,
        startedAt: createdAt,
        completedAt: null,
        updatedAt: createdAt,
        type: "approval_request",
        requestId,
        requestKind: input.requestKind,
        ...(input.prompt === null || input.prompt === undefined ? {} : { prompt: input.prompt }),
        ...(input.reason == null ? {} : { reason: input.reason }),
        ...(input.appName === undefined ? {} : { appName: input.appName }),
        ...(input.options === undefined ? {} : { options: input.options }),
      };
      return { node, request, turnItem };
    },
  );

  const buildUserInputRequestArtifacts = Effect.fn("CodexAdapterV2.buildUserInputRequestArtifacts")(
    function* (input: {
      readonly context: ActiveCodexTurnContext;
      readonly nativeItemId: string;
      readonly nativeRequestId: string;
      readonly questions: ReadonlyArray<CodexSchema.ToolRequestUserInputParams__ToolRequestUserInputQuestion>;
      readonly responseMode?: "message";
    }) {
      const createdAt = yield* DateTime.now;
      const requestId = yield* idAllocator.allocate.runtimeRequest({
        driver: CODEX_PROVIDER,
        providerTurnId: input.context.providerTurnId,
        nativeRequestId: input.nativeRequestId,
      });
      const providerSessionId = input.context.input.providerThread.providerSessionId;
      if (providerSessionId === null) {
        return yield* toProtocolError(
          `Provider thread ${input.context.providerThread.id} is missing a provider session id.`,
        );
      }
      const nativeQuestionIds = new Map(
        input.questions.map((question, index) => [
          nonEmptyText(question.id, `question-${index + 1}`),
          question.id,
        ]),
      );
      const questions = input.questions.map((question, index) => ({
        id: nonEmptyText(question.id, `question-${index + 1}`),
        header: nonEmptyText(question.header, "Question"),
        question: nonEmptyText(question.question, "Choose an answer."),
        options:
          question.options?.map((option, optionIndex) => ({
            label: nonEmptyText(option.label, `Option ${optionIndex + 1}`),
            description: nonEmptyText(option.description, option.label),
          })) ?? [],
      }));
      const nodeId = idAllocator.derive.nodeFromProviderItem({
        driver: CODEX_PROVIDER,
        nativeItemId: input.nativeItemId,
      });
      const turnItemId = idAllocator.derive.turnItemFromProviderItem({
        driver: CODEX_PROVIDER,
        nativeItemId: input.nativeItemId,
      });
      const ordinal = yield* resolveItemOrdinal(input.context, input.nativeItemId);
      const node: OrchestrationV2ExecutionNode = {
        id: nodeId,
        threadId: input.context.projectionThreadId,
        runId: input.context.projectionRunId,
        parentNodeId: input.context.itemParentNodeId,
        rootNodeId: input.context.rootNodeId,
        kind: "user_input_request",
        status: "waiting",
        countsForRun: false,
        providerThreadId: input.context.providerThread.id,
        providerTurnId: input.context.providerTurnId,
        nativeItemRef: codexNativeItemRef(input.nativeItemId),
        runtimeRequestId: requestId,
        checkpointScopeId: null,
        startedAt: createdAt,
        completedAt: null,
      };
      const request: OrchestrationV2RuntimeRequest = {
        id: requestId,
        nodeId,
        providerTurnId: input.context.providerTurnId,
        nativeRequestRef: {
          driver: CODEX_PROVIDER,
          nativeId: input.nativeRequestId,
          strength: "strong",
        },
        kind: "user_input",
        status: "pending",
        responseCapability:
          input.responseMode === "message"
            ? { type: "message" }
            : { type: "live", providerSessionId },
        createdAt,
        resolvedAt: null,
      };
      const turnItem: OrchestrationV2TurnItem = {
        id: turnItemId,
        threadId: input.context.projectionThreadId,
        runId: input.context.projectionRunId,
        nodeId,
        providerThreadId: input.context.providerThread.id,
        providerTurnId: input.context.providerTurnId,
        nativeItemRef: codexNativeItemRef(input.nativeItemId),
        parentItemId: null,
        ordinal,
        status: "waiting",
        title: null,
        startedAt: createdAt,
        completedAt: null,
        updatedAt: createdAt,
        type: "user_input_request",
        requestId,
        questions,
        ...(input.responseMode === undefined ? {} : { responseMode: input.responseMode }),
      };
      return { node, request, turnItem, nativeQuestionIds };
    },
  );
  return { buildUserInputRequestArtifacts, buildApprovalRequestArtifacts } as const;
}

export type CodexRuntimeRequests = ReturnType<typeof makeCodexRuntimeRequests>;
