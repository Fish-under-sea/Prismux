import type { ProviderUserInputAnswers } from "@prismux/core-contracts";
import type * as EffectAcpSchema from "@prismux/effect-acp/compat";
import * as EffectAcpErrors from "@prismux/effect-acp/errors";
import type * as EffectAcpProtocol from "@prismux/effect-acp/protocol";
import type * as ProviderAdapter from "@prismux/provider-core/server/ProviderAdapter";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import type * as AcpSessionRuntime from "../AcpSessionRuntime.ts";
import {
  acpClientExecuteDisposition,
  acpMcpToolApprovalElicitationDisposition,
  acpPermissionDisposition,
  unknownRecord,
} from "../clientPolicy.ts";
import { parseElicitationForm } from "../elicitationForm.ts";
import type { AcpMcpOverAcpBridge } from "../mcpOverAcpBridge.ts";
import { parsePermissionRequest, withTrackedPermissionToolCall } from "../runtimeModel.ts";
import type { AcpBackground } from "./background.ts";
import type { AcpBackgroundSettlement } from "./backgroundSettlement.ts";
import type { AcpDeferredChildren } from "./carryover.ts";
import type { AcpAdapterV2UserInputRequest } from "./flavor.ts";
import type { AcpSessionContext } from "./identities.ts";
import type { AcpPlanning } from "./planning.ts";
import type { AcpPostSettleEvents } from "./postSettleEvents.ts";
import type { AcpRequestAdmission } from "./requestAdmission.ts";
import type { AcpApprovals } from "./requests.ts";
import type { AcpRuntimeState } from "./runtimeState.ts";
import type { AcpServices } from "./services.ts";
import type { AcpSessionEvents } from "./sessionEvents.ts";
import type { AcpSessionState } from "./sessionState.ts";
import type { AcpTerminal } from "./terminalEnvironment.ts";
import {
  providerRequestKind,
  selectPermissionOptionId,
  selectAutoApprovedPermissionOption,
} from "./toolModel.ts";
import type { AcpTransport } from "./transport.ts";
import type { AcpTurnCompletion } from "./turnCompletion.ts";
import type { AcpNativeBuildConfiguration } from "./turnState.ts";

export function makeAcpRuntimeHandlers({
  services,
  sessionContext,
  terminal,
  sessionState,
  transport,
  background,
  runtimeState,
  planning,
  backgroundSettlement,
  postSettleEvents,
  deferredChildren,
  turnCompletion,
  requestAdmission,
  approvals,
  sessionEvents,
}: {
  readonly services: AcpServices;
  readonly sessionContext: AcpSessionContext;
  readonly terminal: AcpTerminal;
  readonly sessionState: AcpSessionState;
  readonly transport: AcpTransport;
  readonly background: AcpBackground;
  readonly runtimeState: AcpRuntimeState;
  readonly planning: AcpPlanning;
  readonly backgroundSettlement: AcpBackgroundSettlement;
  readonly postSettleEvents: AcpPostSettleEvents;
  readonly deferredChildren: AcpDeferredChildren;
  readonly turnCompletion: AcpTurnCompletion;
  readonly requestAdmission: AcpRequestAdmission;
  readonly approvals: AcpApprovals;
  readonly sessionEvents: AcpSessionEvents;
}) {
  // Post-settle background work retains the latest turn policy.
  const clientPolicyContext = Effect.map(Ref.get(sessionState.activeTurn), (context) => ({
    policy: context?.input.runtimePolicy ?? sessionState.latestRuntimePolicy,
    turnKey: context === null ? null : String(context.providerTurnId),
  }));

  const denyClientRequest = (operation: string, disposition: "ask" | "deny") =>
    Effect.logWarning("ACP client policy denied a client-mediated operation", {
      operation,
      disposition,
    }).pipe(
      Effect.andThen(
        Effect.fail(
          EffectAcpErrors.AcpRequestError.internalError(
            disposition === "ask"
              ? `The active Prismux runtime policy requires approval for ${operation}. Request permission with session/request_permission before retrying.`
              : `The active Prismux runtime policy does not allow ${operation}.`,
          ),
        ),
      ),
    );

  const guardClientTerminalCreate = clientPolicyContext.pipe(
    Effect.flatMap(({ policy, turnKey }) => {
      const disposition = acpClientExecuteDisposition(policy);
      if (
        disposition === "allow" ||
        (disposition === "ask" && sessionState.clientPolicyGrants.allowsExecute(turnKey))
      ) {
        return Effect.void;
      }
      return denyClientRequest("terminal/create", disposition);
    }),
  );

  const wireAcpRuntimeTerminalHandlers = Effect.fnUntraced(function* (
    targetRuntime: AcpSessionRuntime.AcpSessionRuntime["Service"],
  ) {
    const { clientTerminals } = terminal;
    if (clientTerminals === undefined) return;
    yield* targetRuntime.handleCreateTerminal((request) =>
      guardClientTerminalCreate.pipe(Effect.andThen(clientTerminals.create(request))),
    );
    yield* targetRuntime.handleTerminalOutput(clientTerminals.output);
    yield* targetRuntime.handleTerminalWaitForExit(clientTerminals.waitForExit);
    yield* targetRuntime.handleTerminalKill(clientTerminals.kill);
    yield* targetRuntime.handleTerminalRelease(clientTerminals.release);
  });

  const wireAcpRuntimeMcpHandlers = Effect.fnUntraced(function* (
    targetRuntime: AcpSessionRuntime.AcpSessionRuntime["Service"],
    mcpBridge: AcpMcpOverAcpBridge | undefined,
  ) {
    if (mcpBridge === undefined) return;
    const mapMcpBridgeError = Effect.mapError(
      (error: Error) =>
        new EffectAcpErrors.AcpRequestError({
          code: -32603,
          errorMessage: error.message,
          cause: error,
        }),
    );
    yield* targetRuntime.handleMcpConnect((request) =>
      mcpBridge.connect(request).pipe(mapMcpBridgeError),
    );
    yield* targetRuntime.handleMcpMessage((request) =>
      mcpBridge.message(request).pipe(mapMcpBridgeError),
    );
    yield* targetRuntime.handleMcpNotification((request) =>
      mcpBridge.notification(request).pipe(mapMcpBridgeError),
    );
    yield* targetRuntime.handleMcpDisconnect((request) =>
      mcpBridge.disconnect(request).pipe(mapMcpBridgeError),
    );
  });

  // The adopted response never passes through the raw session-update
  // handler, so this is its one catalog publication.
  const adoptLateSessionSetup = Effect.fnUntraced(function* (
    targetRuntime: AcpSessionRuntime.AcpSessionRuntime["Service"],
    result: AcpSessionRuntime.AcpSessionRuntimeStartResult,
    provisionalBuildSnapshot: AcpNativeBuildConfiguration | undefined,
  ) {
    const current = yield* Ref.get(sessionState.activeSessionSetup);
    if (current === null || current.sessionId !== result.sessionId) {
      return;
    }
    yield* Ref.set(sessionState.activeSessionSetup, result);
    // The selection was configured against the provisional setup's
    // options, so the next turn re-applies it against the real ones.
    yield* Ref.set(sessionState.activeSelection, null);
    yield* Ref.set(sessionState.activeInteractionMode, null);
    // A build snapshot saved before the adoption was seen holds the
    // provisional state; one saved by a deferred openSession
    // configuration already read the adopted options and stays.
    if (
      provisionalBuildSnapshot !== undefined &&
      sessionState.nativeBuildConfigurationBySessionId.get(result.sessionId) ===
        provisionalBuildSnapshot
    ) {
      sessionState.nativeBuildConfigurationBySessionId.delete(result.sessionId);
    }
    yield* runtimeState.refreshModelSwitchCapability;
    yield* (
      services.flavor.onSessionConfigurationUpdate?.(
        yield* targetRuntime.getConfigOptions,
        yield* targetRuntime.getModeState,
        result.sessionSetupResult.models,
      ) ?? Effect.void
    );
  });

  const wireAcpRuntimeHandlers = Effect.fnUntraced(function* (
    targetRuntime: AcpSessionRuntime.AcpSessionRuntime["Service"],
    handlerGeneration: number,
    handlerOptions: {
      readonly sessionUpdates?: boolean;
      readonly terminals?: boolean;
      readonly mcp?: boolean;
      readonly scope?: Scope.Scope;
    } = {},
  ) {
    yield* targetRuntime.getEvents().pipe(
      Stream.runForEach((event) => {
        if (event._tag === "EventStreamBarrier") {
          return Deferred.succeed(event.acknowledge, undefined).pipe(Effect.asVoid);
        }
        return transport
          .runRuntimeCallbackAtGeneration(
            handlerGeneration,
            Effect.andThen(
              event._tag === "ConfigOptionsUpdated"
                ? runtimeState.refreshModelSwitchCapability
                : event._tag === "SessionSetupAdopted"
                  ? Effect.suspend(() => {
                      const adopt = adoptLateSessionSetup(
                        targetRuntime,
                        event.result,
                        sessionState.nativeBuildConfigurationBySessionId.get(
                          event.result.sessionId,
                        ),
                      );
                      if (runtimeState.lateSessionSetup.openSessionConfigured) return adopt;
                      runtimeState.lateSessionSetup.pending = adopt;
                      return Effect.void;
                    })
                  : Effect.void,
              services.flavor.onSessionEvent?.(
                event,
                sessionContext.input.runtimePolicy.cwd ?? process.cwd(),
              ) ?? Effect.void,
            ),
          )
          .pipe(Effect.asVoid);
      }),
      Effect.forkIn(
        handlerOptions.scope ?? runtimeState.runtimeScope ?? sessionContext.sessionScope,
      ),
    );
    const requestUserInput = (
      request: AcpAdapterV2UserInputRequest,
      requestContext: EffectAcpProtocol.AcpRequestContext,
    ) =>
      approvals.requestUserInputWithAdmission(
        handlerGeneration,
        Effect.succeed(request),
        requestContext.requestId,
      );
    const clientFileSystem = services.flavor.clientFileSystem;
    if (clientFileSystem !== undefined) {
      yield* targetRuntime.handleReadTextFile((request) =>
        clientPolicyContext.pipe(
          Effect.flatMap(({ policy }) => clientFileSystem.readTextFile(request, policy.cwd)),
        ),
      );
      const writeTextFile = clientFileSystem.writeTextFile;
      if (writeTextFile !== undefined) {
        yield* targetRuntime.handleWriteTextFile((request) =>
          clientPolicyContext.pipe(
            Effect.flatMap(({ policy }) => writeTextFile(request, policy.cwd)),
          ),
        );
      }
    }
    if (handlerOptions.mcp !== false) {
      yield* wireAcpRuntimeMcpHandlers(targetRuntime, runtimeState.runtimeMcpBridge);
    }
    if (handlerOptions.terminals !== false) {
      yield* wireAcpRuntimeTerminalHandlers(targetRuntime);
    }
    if (handlerOptions.sessionUpdates !== false) {
      yield* targetRuntime.handleSessionUpdate((rawNotification) =>
        sessionEvents.projectAcpRuntimeSessionUpdate(handlerGeneration, rawNotification),
      );
    }
    yield* targetRuntime.handleRequestPermission((nativeParams, requestContext) =>
      Effect.gen(function* () {
        if (
          sessionState.postSettleContinuationEnabled &&
          services.flavor.wakeOnDetachedRequest &&
          nativeParams.sessionId !== (yield* Ref.get(sessionState.activeSessionId))
        ) {
          return { outcome: { outcome: "cancelled" } } as const;
        }
        const trackedTurn = yield* Ref.get(sessionState.activeTurn);
        const params =
          trackedTurn !== null &&
          nativeParams.sessionId === (yield* Ref.get(sessionState.activeSessionId))
            ? withTrackedPermissionToolCall(
                nativeParams,
                trackedTurn.tools.get(nativeParams.toolCall.toolCallId),
              )
            : nativeParams;
        const transportRequestId = requestContext.requestId;
        const permissionQuestion = services.flavor.extractPermissionQuestion?.(params);
        if (permissionQuestion !== undefined) {
          const userInput = yield* approvals.requestUserInputWithAdmission(
            handlerGeneration,
            Effect.succeed({
              nativeItemId: `${params.sessionId}:question:${params.toolCall.toolCallId}`,
              nativeMethod: "session/request_permission",
              nativeRequestId: params.toolCall.toolCallId,
              nativeSessionId: params.sessionId,
              questions: [permissionQuestion.question],
            }),
            transportRequestId,
          );
          const response =
            userInput.answers === null ? undefined : permissionQuestion.respond(userInput.answers);
          yield* userInput.acknowledgeNativeResponse;
          return response ?? ({ outcome: { outcome: "cancelled" } } as const);
        }
        const answerableParams =
          services.flavor.answerablePermissionOptions === undefined
            ? params
            : { ...params, options: services.flavor.answerablePermissionOptions(params) };
        const dispositionFor = (
          policy: ProviderAdapter.ProviderAdapterV2RuntimePolicy,
          request: EffectAcpSchema.RequestPermissionRequest = params,
        ) => (services.flavor.permissionDisposition ?? acpPermissionDisposition)(policy, request);
        if (
          (sessionState.followsAgentWorkState &&
            dispositionFor(sessionState.latestRuntimePolicy) === "ask") ||
          (sessionState.postSettleContinuationEnabled && services.flavor.wakeOnDetachedRequest)
        ) {
          if (!(yield* requestAdmission.awaitRequestTurn(handlerGeneration)))
            return { outcome: { outcome: "cancelled" } } as const;
        }
        const admitted = yield* transport.runRuntimeCallbackAtGeneration(
          handlerGeneration,
          Effect.gen(function* () {
            const context = sessionState.followsAgentWorkState
              ? yield* Ref.get(sessionState.activeTurn)
              : yield* approvals.activeContext;
            // Kiro sends the tool's kind on its `tool_call` and leaves it
            // off the permission request for that call; take it from the
            // tool already seen under the same id so policy can tell a
            // read from a write.
            const knownKind = context?.tools.get(params.toolCall.toolCallId)?.kind;
            const effectiveParams =
              params.toolCall.kind == null && knownKind !== undefined
                ? { ...params, toolCall: { ...params.toolCall, kind: knownKind } }
                : params;
            const effectiveRuntimePolicy =
              context?.input.runtimePolicy ?? sessionState.latestRuntimePolicy;
            const disposition = dispositionFor(effectiveRuntimePolicy, effectiveParams);
            const parsedEffective = parsePermissionRequest(effectiveParams);
            const effectiveRequestKind = providerRequestKind(parsedEffective.kind, {
              title: effectiveParams.toolCall.title,
              rawInput: effectiveParams.toolCall.rawInput,
              detail: parsedEffective.detail,
            });
            if (
              disposition === "allow" ||
              (disposition === "ask" &&
                effectiveRuntimePolicy.interactionMode !== "plan" &&
                (sessionState.hasSessionApprovedRequestKind(
                  params.sessionId,
                  effectiveRequestKind,
                ) ||
                  (effectiveRequestKind === "command" &&
                    sessionState.sessionCommandPrefixes.matches(
                      params.sessionId,
                      parsedEffective.detail,
                      effectiveRuntimePolicy.runtimeMode,
                    ))))
            ) {
              const optionId = selectAutoApprovedPermissionOption(answerableParams);
              return {
                _tag: "Immediate" as const,
                response:
                  optionId === undefined
                    ? ({ outcome: { outcome: "cancelled" } } as const)
                    : ({ outcome: { outcome: "selected", optionId } } as const),
              };
            }
            if (disposition === "deny") {
              const optionId = selectPermissionOptionId(answerableParams, "decline");
              return {
                _tag: "Immediate" as const,
                response:
                  optionId === undefined
                    ? ({ outcome: { outcome: "cancelled" } } as const)
                    : ({ outcome: { outcome: "selected", optionId } } as const),
              };
            }
            return {
              _tag: "Pending" as const,
              pending: yield* approvals.beginApprovalRequest(
                yield* approvals.activeContext,
                params,
                handlerGeneration,
                transportRequestId,
              ),
            };
          }),
        );
        if (Option.isNone(admitted)) {
          return yield* Effect.never;
        }
        if (admitted.value._tag === "Immediate") {
          const response = admitted.value.response;
          const checked = yield* transport.runRuntimeCallbackAtGeneration(
            handlerGeneration,
            Effect.gen(function* () {
              const nativeResponseAcknowledgement = yield* Deferred.make<
                void,
                EffectAcpErrors.AcpError
              >();
              yield* transport.registerNativeResponseAcknowledgement(
                handlerGeneration,
                transportRequestId,
                nativeResponseAcknowledgement,
              );
              return response;
            }),
          );
          return Option.isSome(checked) ? checked.value : yield* Effect.never;
        }
        const {
          context,
          decision: pendingDecision,
          requestId,
          transportRequestId: pendingTransportRequestId,
        } = admitted.value.pending;
        const parsedPermission = parsePermissionRequest(params);
        const answered = yield* Deferred.await(pendingDecision).pipe(
          Effect.ensuring(
            transport
              .runRuntimeCallbackAtGeneration(
                handlerGeneration,
                Ref.update(transport.pendingRuntimeRequests, (current) => {
                  const updated = new Map(current);
                  updated.delete(String(requestId));
                  return updated;
                }),
              )
              .pipe(Effect.asVoid),
          ),
        );
        // A card that never offered "this session" (Kiro's, whose
        // allow_always saves a workspace rule) cannot be answered with
        // it by a stale client or a hand-made respond call.
        const offeredOptions = services.flavor.approvalOptions?.(params);
        const effectiveRuntimePolicy =
          context.input.runtimePolicy ?? sessionState.latestRuntimePolicy;
        const resolvedKnownKind =
          params.toolCall.kind ?? context.tools.get(params.toolCall.toolCallId)?.kind;
        const effectivePermission =
          params.toolCall.kind == null && resolvedKnownKind !== undefined
            ? parsePermissionRequest({
                ...params,
                toolCall: { ...params.toolCall, kind: resolvedKnownKind },
              })
            : parsedPermission;
        const effectiveRequestKind = providerRequestKind(effectivePermission.kind, {
          title: params.toolCall.title,
          rawInput: params.toolCall.rawInput,
          detail: effectivePermission.detail,
        });
        const sessionOptionAllowed =
          offeredOptions === undefined ||
          offeredOptions.some((option) => option.decision === "acceptForSession");
        const approvedPrefix = answered.approvedCommandPrefix;
        const hasPrefixInput = approvedPrefix !== undefined;
        const isScopedPrefixGrant =
          hasPrefixInput &&
          answered.decision === "acceptForSession" &&
          effectiveRuntimePolicy.interactionMode !== "plan" &&
          effectiveRequestKind === "command" &&
          sessionOptionAllowed;
        // Fail-closed: any response carrying `approvedCommandPrefix` must NEVER fall back to
        // a broad session-wide grant even if validation fails.
        const decision =
          hasPrefixInput && answered.decision === "acceptForSession"
            ? "accept"
            : answered.decision === "acceptForSession" && !sessionOptionAllowed
              ? "accept"
              : answered.decision;
        if (isScopedPrefixGrant) {
          sessionState.sessionCommandPrefixes.allow(
            params.sessionId,
            approvedPrefix,
            effectiveRuntimePolicy.runtimeMode,
          );
        }
        if (
          decision === "accept" ||
          decision === "acceptForSession" ||
          decision === "acceptAlways"
        ) {
          const isSessionStandingGrant =
            !hasPrefixInput && (decision === "acceptForSession" || decision === "acceptAlways");
          sessionState.clientPolicyGrants.recordApproval({
            toolKind: effectivePermission.kind,
            scope: isSessionStandingGrant ? "session" : "turn",
            turnKey: String(context.providerTurnId),
          });
          if (isSessionStandingGrant) {
            sessionState.recordSessionApprovedRequestKind(params.sessionId, effectiveRequestKind);
          }
        }
        const response = (() => {
          if (decision === "cancel") {
            return { outcome: { outcome: "cancelled" } } as const;
          }
          const optionId = isScopedPrefixGrant
            ? selectAutoApprovedPermissionOption(answerableParams)
            : selectPermissionOptionId(answerableParams, decision);
          return optionId === undefined
            ? ({ outcome: { outcome: "cancelled" } } as const)
            : ({ outcome: { outcome: "selected", optionId } } as const);
        })();
        const checked = yield* transport.runRuntimeCallbackAtGeneration(
          handlerGeneration,
          Effect.succeed(response),
        );
        if (Option.isNone(checked)) return yield* Effect.never;
        yield* transport.acknowledgeNativeResponse(handlerGeneration, pendingTransportRequestId);
        return checked.value;
      }).pipe(
        Effect.mapError(
          (cause) =>
            new EffectAcpErrors.AcpTransportError({
              detail: "Failed to handle an ACP permission request",
              cause,
            }),
        ),
        requestAdmission.holdingAgentRequest(handlerGeneration),
      ),
    );
    yield* targetRuntime.handleElicitation((params, requestContext) =>
      Effect.gen(function* () {
        const transportRequestId = requestContext.requestId;
        if (
          params.mode === "form" &&
          (unknownRecord(params._meta)?.codex_approval_kind === "mcp_tool_call" ||
            transportRequestId.startsWith("mcp_tool_call_approval_"))
        ) {
          const mcpApprovalDisposition = yield* transport.runRuntimeCallbackAtGeneration(
            handlerGeneration,
            Effect.gen(function* () {
              const context = yield* approvals.activeContext;
              const disposition = acpMcpToolApprovalElicitationDisposition(
                context.input.runtimePolicy,
                params,
                transportRequestId,
              );
              if (disposition === undefined || disposition === "ask") {
                return disposition;
              }
              const nativeResponseAcknowledgement = yield* Deferred.make<
                void,
                EffectAcpErrors.AcpError
              >();
              yield* transport.registerNativeResponseAcknowledgement(
                handlerGeneration,
                transportRequestId,
                nativeResponseAcknowledgement,
              );
              return disposition;
            }),
          );
          if (Option.isNone(mcpApprovalDisposition)) return yield* Effect.never;
          if (mcpApprovalDisposition.value === "allow") {
            return { action: "accept", content: {} } as const;
          }
        }
        if (
          params.mode === "url" &&
          "url" in params &&
          typeof params.url === "string" &&
          "elicitationId" in params &&
          typeof params.elicitationId === "string"
        ) {
          const { elicitationId, url } = params;
          const admitted = yield* transport.runRuntimeCallbackAtGeneration(
            handlerGeneration,
            Effect.gen(function* () {
              const nativeResponseAcknowledgement = yield* Deferred.make<
                void,
                EffectAcpErrors.AcpError
              >();
              yield* transport.registerNativeResponseAcknowledgement(
                handlerGeneration,
                transportRequestId,
                nativeResponseAcknowledgement,
              );
              const accepted = yield* (
                services.flavor.onUrlElicitation?.({
                  elicitationId,
                  url,
                  message: params.message,
                }) ?? Effect.succeed(false)
              );
              return accepted ? ({ action: "accept" } as const) : ({ action: "decline" } as const);
            }),
          );
          if (Option.isNone(admitted)) return yield* Effect.never;
          return admitted.value;
        }
        if (params.mode !== "form" || !("requestedSchema" in params)) {
          return { action: "decline" } as const;
        }
        const nativeForm = services.flavor.extractElicitationForm?.(params);
        const parsedForm =
          nativeForm === undefined
            ? parseElicitationForm(params.requestedSchema, params.message, {
                allowOther: unknownRecord(params._meta)?.["cognition.ai/allowOther"] === true,
              })
            : undefined;
        const form =
          nativeForm ??
          (parsedForm === undefined
            ? undefined
            : {
                questions: parsedForm.questions,
                respond: (
                  answers: ProviderUserInputAnswers,
                ): EffectAcpSchema.CreateElicitationResponse => {
                  const content = parsedForm.content(answers);
                  return content === undefined
                    ? { action: "cancel" }
                    : { action: "accept", content };
                },
              });
        if (form === undefined) return { action: "decline" } as const;
        const elicitationScopeId =
          "sessionId" in params ? params.sessionId : `request:${params.requestId}`;

        const userInput = yield* approvals.requestUserInputWithAdmission(
          handlerGeneration,
          Effect.gen(function* () {
            const ordinal = yield* Ref.getAndUpdate(
              transport.nextElicitationOrdinal,
              (current) => current + 1,
            );
            const nativeRequestId = `${elicitationScopeId}:elicitation:${ordinal}`;
            return {
              nativeItemId: nativeRequestId,
              nativeRequestId,
              questions: form.questions,
            };
          }),
          transportRequestId,
        );
        const response =
          userInput.answers === null
            ? ({ action: "cancel" } as const)
            : form.respond(userInput.answers);
        yield* userInput.acknowledgeNativeResponse;
        return response;
      }).pipe(requestAdmission.holdingAgentRequest(handlerGeneration)),
    );
    if (services.flavor.registerExtensions !== undefined) {
      yield* services.flavor.registerExtensions({
        runtime: targetRuntime,
        reportProviderRetry: (notice) =>
          transport
            .runRuntimeCallbackAtGeneration(handlerGeneration, planning.reportProviderRetry(notice))
            .pipe(Effect.asVoid),
        requestUserInput,
        captureProposedPlan: planning.captureProposedPlan,
        lastProposedPlanMarkdown: planning.lastProposedPlanMarkdown,
        finishSubagent: (notice) =>
          transport
            .runRuntimeCallbackAtGeneration(
              handlerGeneration,
              Effect.gen(function* () {
                if (yield* Ref.get(background.stoppedRunQuarantine)) return;
                if ((yield* Ref.get(sessionState.activeSessionId)) !== notice.sessionId) return;
                yield* deferredChildren.finishSubagentFromNotice(notice);
              }),
            )
            .pipe(Effect.asVoid),
        markSessionCompacted: (sessionId) =>
          transport
            .runRuntimeCallbackAtGeneration(
              handlerGeneration,
              sessionState.markSessionCompacted(sessionId),
            )
            .pipe(Effect.asVoid),
        reportForegroundWork: (notice) =>
          transport
            .runRuntimeCallbackAtGeneration(
              handlerGeneration,
              Effect.gen(function* () {
                if (yield* Ref.get(background.stoppedRunQuarantine)) return;
                if ((yield* Ref.get(sessionState.activeSessionId)) === notice.sessionId) {
                  sessionState.rootForegroundWork = notice.state;
                }
                const context = yield* Ref.get(sessionState.activeTurn);
                if (
                  context === null ||
                  context.finalized ||
                  context.interrupted ||
                  context.nativeThreadId !== notice.sessionId
                )
                  return;
                if (notice.state === "running") {
                  context.workAccepted = true;
                } else if (context.workAccepted) {
                  yield* Deferred.succeed(context.foregroundIdle, undefined);
                  yield* turnCompletion.finalizeTurn(context, "completed");
                }
              }),
            )
            .pipe(Effect.asVoid),
        applyBackgroundTaskMutation: (incoming) =>
          transport
            .runRuntimeCallbackAtGeneration(
              handlerGeneration,
              Effect.gen(function* () {
                if (yield* Ref.get(background.stoppedRunQuarantine)) return;
                if ((yield* Ref.get(sessionState.activeSessionId)) !== incoming.sessionId) return;
                const context = yield* background.backgroundCommandTurn(incoming.taskId);
                let mutation = incoming;
                if (
                  incoming.status !== "running" &&
                  context !== undefined &&
                  (incoming.report?.kind === "command" ||
                    context.backgroundCommands.has(incoming.taskId))
                ) {
                  const previous = context.backgroundCommands.get(incoming.taskId);
                  const toolCallId = context.toolCallIdsByBackgroundTaskId.get(incoming.taskId);
                  const tool = toolCallId === undefined ? undefined : context.tools.get(toolCallId);
                  const output =
                    incoming.output ??
                    previous?.output ??
                    (tool === undefined ? undefined : backgroundSettlement.toolOutputText(tool));
                  // Missing exit codes decode as success; they cannot undo a known failure.
                  const completion = {
                    status: previous?.status === "failed" ? "failed" : incoming.status,
                    ...(output === undefined ? {} : { output }),
                  };
                  context.backgroundCommands.set(incoming.taskId, completion);
                  mutation = { ...incoming, ...completion };
                }
                if (
                  mutation.status !== "running" &&
                  mutation.report !== undefined &&
                  !(yield* Ref.get(background.handledBackgroundTaskIdsInActiveTurn)).has(
                    mutation.taskId,
                  )
                ) {
                  yield* background.recordWakeReport(mutation.taskId, {
                    ...mutation.report,
                    outcome: mutation.status,
                  });
                }
                yield* postSettleEvents.applyLateBackgroundMutation(mutation.sessionId, mutation);
                if (mutation.status !== "running") {
                  yield* postSettleEvents.finishRegisteredBackgroundTool({
                    taskId: mutation.taskId,
                    status: mutation.status,
                    ...(mutation.output === undefined ? {} : { output: mutation.output }),
                  });
                }
              }),
            )
            .pipe(Effect.asVoid),
      });
    }
  });
  return { wireAcpRuntimeTerminalHandlers, wireAcpRuntimeMcpHandlers, wireAcpRuntimeHandlers };
}
export type AcpRuntimeHandlers = ReturnType<typeof makeAcpRuntimeHandlers>;
