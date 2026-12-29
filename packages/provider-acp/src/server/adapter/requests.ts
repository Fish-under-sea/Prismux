import type {
  OrchestrationV2ExecutionNode,
  OrchestrationV2RuntimeRequest,
  OrchestrationV2TurnItem,
  ProviderUserInputAnswers,
} from "@prismux/core-contracts";
import type * as EffectAcpSchema from "@prismux/effect-acp/compat";
import * as EffectAcpErrors from "@prismux/effect-acp/errors";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import { parsePermissionRequest } from "../runtimeModel.js";
import type { AcpAdapterV2UserInputRequest } from "./flavor.js";
import type { AcpSessionContext } from "./identities.js";
import type { AcpPlanning } from "./planning.js";
import type { AcpRequestAdmission } from "./requestAdmission.js";
import type { AcpRuntimeState } from "./runtimeState.js";
import type { AcpServices } from "./services.js";
import type { AcpSessionState } from "./sessionState.js";
import type { AcpStreams } from "./textStreams.js";
import { providerRequestKind } from "./toolModel.js";
import type { AcpTransport } from "./transport.js";
import type { ActiveAcpTurn, AcpApprovalResolution, PendingRuntimeRequest } from "./turnState.js";

export function makeAcpApprovals({
  services,
  sessionContext,
  sessionState,
  transport,
  runtimeState,
  planning,
  streams,
  requestAdmission,
}: {
  readonly services: AcpServices;
  readonly sessionContext: AcpSessionContext;
  readonly sessionState: AcpSessionState;
  readonly transport: AcpTransport;
  readonly runtimeState: AcpRuntimeState;
  readonly planning: AcpPlanning;
  readonly streams: AcpStreams;
  readonly requestAdmission: AcpRequestAdmission;
}) {
  const activeContext = Effect.gen(function* () {
    const context = yield* Ref.get(sessionState.activeTurn);
    if (context === null) {
      return yield* new EffectAcpErrors.AcpTransportError({
        detail: "ACP agent requested input without an active turn",
        cause: "No active ACP turn",
      });
    }
    return context;
  });

  const beginApprovalRequest = Effect.fnUntraced(function* (
    context: ActiveAcpTurn,
    params: EffectAcpSchema.RequestPermissionRequest,
    generation: number,
    transportRequestId: string,
  ) {
    if (context.turnUsageWatcher === undefined) {
      context.hadToolCalls = true;
      context.stepTiming.finishActiveStep(yield* Clock.currentTimeMillis);
    }
    yield* streams.closeTextStreams(context);
    const parsed = parsePermissionRequest(params);
    const approvalOptions = services.flavor.approvalOptions?.(params);
    const nativeRequestId = params.toolCall.toolCallId;
    const requestId = yield* services.idAllocator.allocate.runtimeRequest({
      driver: services.driver,
      providerTurnId: context.providerTurnId,
      nativeRequestId,
    });
    const decision = yield* Deferred.make<AcpApprovalResolution>();
    const nativeResponseAcknowledgement = yield* Deferred.make<void, EffectAcpErrors.AcpError>();
    yield* transport.registerNativeResponseAcknowledgement(
      generation,
      transportRequestId,
      nativeResponseAcknowledgement,
    );
    const now = yield* DateTime.now;
    const nodeId = services.idAllocator.derive.approvalNode({ requestId });
    const requestKind = providerRequestKind(parsed.kind, {
      title: params.toolCall.title,
      rawInput: params.toolCall.rawInput,
      detail: parsed.detail,
    });
    const nativeItemRef = {
      driver: services.driver,
      nativeId: nativeRequestId,
      strength: "weak" as const,
    };
    const ordinal = yield* planning.resolveItemOrdinal(
      context,
      `${context.nativeTurnId}:approval:${nativeRequestId}`,
    );
    const runtimeRequest: OrchestrationV2RuntimeRequest = {
      id: requestId,
      nodeId,
      providerTurnId: context.providerTurnId,
      nativeRequestRef: nativeItemRef,
      kind: requestKind,
      status: "pending",
      responseCapability: {
        type: "live",
        providerSessionId: sessionContext.input.providerSessionId,
      },
      createdAt: now,
      resolvedAt: null,
    };
    const node: OrchestrationV2ExecutionNode = {
      id: nodeId,
      threadId: context.input.threadId,
      runId: context.input.runId,
      parentNodeId: context.input.rootNodeId,
      rootNodeId: context.input.rootNodeId,
      kind: "approval_request",
      status: "waiting",
      countsForRun: false,
      providerThreadId: context.input.providerThread.id,
      providerTurnId: context.providerTurnId,
      nativeItemRef,
      runtimeRequestId: requestId,
      checkpointScopeId: null,
      startedAt: now,
      completedAt: null,
    };
    const turnItem: OrchestrationV2TurnItem = {
      id: services.idAllocator.derive.approvalTurnItem({ requestId }),
      threadId: context.input.threadId,
      runId: context.input.runId,
      nodeId,
      providerThreadId: context.input.providerThread.id,
      providerTurnId: context.providerTurnId,
      nativeItemRef,
      parentItemId: null,
      ordinal,
      status: "waiting",
      title: null,
      startedAt: now,
      completedAt: null,
      updatedAt: now,
      type: "approval_request",
      requestId,
      requestKind,
      ...(parsed.detail === undefined ? {} : { prompt: parsed.detail }),
      ...(approvalOptions === undefined ? {} : { options: approvalOptions }),
    };
    yield* Ref.update(transport.pendingRuntimeRequests, (current) => {
      const updated = new Map(current);
      updated.set(String(requestId), {
        type: "approval",
        generation,
        nativeResponseAcknowledgement,
        requestId,
        transportRequestId,
        decision,
        runtimeRequest,
        node,
        turnItem,
      });
      return updated;
    });
    yield* sessionState.emitProviderEvent({
      type: "node.updated",
      driver: services.driver,
      node,
    });
    yield* sessionState.emitProviderEvent({
      type: "runtime_request.updated",
      driver: services.driver,
      threadId: context.input.threadId,
      runtimeRequest,
    });
    yield* sessionState.emitProviderEvent({
      type: "turn_item.updated",
      driver: services.driver,
      turnItem,
    });
    return {
      context,
      decision,
      nativeResponseAcknowledgement,
      requestId,
      transportRequestId,
    } as const;
  });

  const beginUserInputRequest = Effect.fnUntraced(function* (
    request: AcpAdapterV2UserInputRequest,
    generation: number,
    transportRequestId: string,
  ) {
    const context = yield* activeContext;
    yield* streams.closeTextStreams(context);
    const requestId = yield* services.idAllocator.allocate.runtimeRequest({
      driver: services.driver,
      providerTurnId: context.providerTurnId,
      nativeRequestId: request.nativeRequestId,
    });
    const answers = yield* Deferred.make<ProviderUserInputAnswers | null>();
    const nativeResponseAcknowledgement = yield* Deferred.make<void, EffectAcpErrors.AcpError>();
    yield* transport.registerNativeResponseAcknowledgement(
      generation,
      transportRequestId,
      nativeResponseAcknowledgement,
    );
    const now = yield* DateTime.now;
    const nodeId = sessionContext.providerNodeId(request.nativeItemId);
    const turnItemId = sessionContext.providerTurnItemId(request.nativeItemId);
    const nativeItemRef = {
      driver: services.driver,
      nativeId: request.nativeItemId,
      strength: "weak" as const,
    };
    const ordinal = yield* planning.resolveItemOrdinal(context, request.nativeItemId);
    const runtimeRequest: OrchestrationV2RuntimeRequest = {
      id: requestId,
      nodeId,
      providerTurnId: context.providerTurnId,
      nativeRequestRef: {
        driver: services.driver,
        nativeId: request.nativeRequestId,
        strength: "weak",
      },
      kind: "user_input",
      status: "pending",
      responseCapability: {
        type: "live",
        providerSessionId: sessionContext.input.providerSessionId,
      },
      createdAt: now,
      resolvedAt: null,
    };
    const node: OrchestrationV2ExecutionNode = {
      id: nodeId,
      threadId: context.input.threadId,
      runId: context.input.runId,
      parentNodeId: context.input.rootNodeId,
      rootNodeId: context.input.rootNodeId,
      kind: "user_input_request",
      status: "waiting",
      countsForRun: false,
      providerThreadId: context.input.providerThread.id,
      providerTurnId: context.providerTurnId,
      nativeItemRef,
      runtimeRequestId: requestId,
      checkpointScopeId: null,
      startedAt: now,
      completedAt: null,
    };
    const turnItem: OrchestrationV2TurnItem = {
      id: turnItemId,
      threadId: context.input.threadId,
      runId: context.input.runId,
      nodeId,
      providerThreadId: context.input.providerThread.id,
      providerTurnId: context.providerTurnId,
      nativeItemRef,
      parentItemId: null,
      ordinal,
      status: "waiting",
      title: null,
      startedAt: now,
      completedAt: null,
      updatedAt: now,
      type: "user_input_request",
      requestId,
      questions: [...request.questions],
    };
    yield* Ref.update(transport.pendingRuntimeRequests, (current) => {
      const updated = new Map(current);
      updated.set(String(requestId), {
        type: "user_input",
        generation,
        nativeResponseAcknowledgement,
        requestId,
        transportRequestId,
        answers,
        runtimeRequest,
        node,
        turnItem,
      });
      return updated;
    });
    yield* sessionState.emitProviderEvent({
      type: "node.updated",
      driver: services.driver,
      node,
    });
    yield* sessionState.emitProviderEvent({
      type: "runtime_request.updated",
      driver: services.driver,
      threadId: context.input.threadId,
      runtimeRequest,
    });
    yield* sessionState.emitProviderEvent({
      type: "turn_item.updated",
      driver: services.driver,
      turnItem,
    });
    return {
      answers,
      context,
      nativeResponseAcknowledgement,
      requestId,
      transportRequestId,
    } as const;
  });

  const requestUserInputWithAdmission = Effect.fn("AcpAdapterV2.requestUserInputWithAdmission")(
    function* (
      generation: number,
      request: Effect.Effect<AcpAdapterV2UserInputRequest>,
      transportRequestId: string,
    ) {
      if (!(yield* requestAdmission.awaitRequestTurn(generation))) {
        return { answers: null, acknowledgeNativeResponse: Effect.void };
      }
      return yield* transport
        .runRuntimeCallbackAtGeneration(
          generation,
          request.pipe(
            Effect.flatMap((value) => beginUserInputRequest(value, generation, transportRequestId)),
          ),
        )
        .pipe(
          Effect.flatMap((pending) => {
            if (Option.isNone(pending)) return Effect.never;
            const { answers, requestId, transportRequestId } = pending.value;
            return Deferred.await(answers).pipe(
              Effect.flatMap((result) =>
                transport.runRuntimeCallbackAtGeneration(generation, Effect.succeed(result)).pipe(
                  Effect.flatMap((checked) =>
                    Option.isSome(checked)
                      ? Effect.succeed({
                          acknowledgeNativeResponse: transport.acknowledgeNativeResponse(
                            generation,
                            transportRequestId,
                          ),
                          answers: checked.value,
                        })
                      : Effect.never,
                  ),
                ),
              ),
              Effect.ensuring(
                transport
                  .runRuntimeCallbackAtGeneration(
                    generation,
                    Ref.update(transport.pendingRuntimeRequests, (current) => {
                      const updated = new Map(current);
                      updated.delete(String(requestId));
                      return updated;
                    }),
                  )
                  .pipe(Effect.asVoid),
              ),
            );
          }),
        );
    },
    Effect.mapError(
      (cause) =>
        new EffectAcpErrors.AcpTransportError({
          detail: "Failed to handle ACP user input request",
          cause,
        }),
    ),
  );

  const cancelPendingRuntimeRequests = Effect.fnUntraced(function* (
    options: { readonly stopMcpCalls: boolean } = { stopMcpCalls: true },
  ) {
    const waiting = sessionState.turnAttached;
    sessionState.turnAttached = yield* Deferred.make<boolean>();
    yield* Deferred.succeed(waiting, false);
    // session/cancel does not end the agent's MCP calls; T3 runs them, so it stops them.
    if (options.stopMcpCalls && runtimeState.runtimeMcpBridge !== undefined) {
      yield* runtimeState.runtimeMcpBridge.stopCalls;
    }
    const requests = yield* Ref.modify(transport.pendingRuntimeRequests, (current) => [
      [...current.values()],
      new Map<string, PendingRuntimeRequest>(),
    ]);
    if (requests.length === 0) return;

    const now = yield* DateTime.now;
    yield* Effect.forEach(
      requests,
      (request) =>
        Effect.gen(function* () {
          const cancelled = yield* request.type === "approval"
            ? Deferred.succeed(request.decision, { decision: "cancel" })
            : Deferred.succeed(request.answers, null);
          if (!cancelled) return;

          yield* sessionState.emitProviderEvent({
            type: "runtime_request.updated",
            driver: services.driver,
            threadId: request.node.threadId,
            runtimeRequest: {
              ...request.runtimeRequest,
              status: "cancelled",
              resolvedAt: now,
            },
          });
          yield* sessionState.emitProviderEvent({
            type: "node.updated",
            driver: services.driver,
            node: {
              ...request.node,
              status: "cancelled",
              completedAt: now,
            },
          });
          yield* sessionState.emitProviderEvent({
            type: "turn_item.updated",
            driver: services.driver,
            turnItem: {
              ...request.turnItem,
              status: "cancelled",
              completedAt: now,
              updatedAt: now,
            },
          });
        }),
      { concurrency: 1, discard: true },
    );
  });
  return {
    activeContext,
    beginApprovalRequest,
    requestUserInputWithAdmission,
    cancelPendingRuntimeRequests,
  };
}
export type AcpApprovals = ReturnType<typeof makeAcpApprovals>;
