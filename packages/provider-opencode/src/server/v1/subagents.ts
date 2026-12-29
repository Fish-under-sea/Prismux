import type { ToolPart } from "@opencode-ai/sdk/v2";
import type {
  ModelSelection,
  OrchestrationV2ProviderThread,
  OrchestrationV2Subagent,
} from "@prismux/core-contracts";
import {
  makeSubagentChildThread,
  subagentThreadTitle,
} from "@prismux/provider-core/server/subagentProjection";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Semaphore from "effect/Semaphore";
import { OPENCODE_PROVIDER } from "../protocol.js";
import { openCodePermissionRules, openCodeChildPermissionRules } from "./permissions.js";
import {
  recordString,
  toolStatus,
  toolInput,
  toolOutput,
  toolStartedAt,
  toolCompletedAt,
  toolTitle,
  toolModel,
  taskSessionId,
  providerRef,
  unwrapData,
} from "./sdk.js";
import type { OpenCodeV1Services } from "./services.js";
import type { TerminalTurnStatus, ActiveOpenCodeTurn, OpenCodeThreadState } from "./state.js";
import type { OpenCodeV1Transport } from "./transport.js";

export function makeOpenCodeV1Subagents(
  services: OpenCodeV1Services,
  transport: OpenCodeV1Transport,
) {
  const emitSubagent = Effect.fnUntraced(function* (
    state: OpenCodeThreadState,
    turn: ActiveOpenCodeTurn,
    part: ToolPart,
    childOutcome?: TerminalTurnStatus,
  ) {
    const now = yield* DateTime.now;
    const nativeItemRef = providerRef(part.id);
    const nodeId = services.idAllocator.derive.nodeFromProviderItem({
      driver: OPENCODE_PROVIDER,
      nativeItemId: part.id,
    });
    const turnItemId = services.idAllocator.derive.turnItemFromProviderItem({
      driver: OPENCODE_PROVIDER,
      nativeItemId: part.id,
    });
    turn.usage.hasSubagents = true;
    const input = toolInput(part);
    const prompt = recordString(input, "prompt") ?? "";
    const title = toolTitle(part) ?? recordString(input, "description") ?? null;
    let context = transport.subagentsByNativeItemId.get(part.id);
    if (context === undefined) {
      context = {
        nativeItemId: part.id,
        nodeId,
        parentState: state,
        parentTurn: turn,
        prompt,
        title,
        startedAt: toolStartedAt(part, now),
        childSessionId: null,
        childThreadId: null,
        childProviderThreadId: null,
        model: null,
        result: null,
        launch: null,
      };
      transport.subagentsByNativeItemId.set(part.id, context);
    }
    context.model = toolModel(part) ?? context.model;
    const childSessionId = taskSessionId(part);
    if (childSessionId !== null && context.childSessionId === null) {
      context.childSessionId = childSessionId;
      context.childThreadId = services.idAllocator.derive.subagentThread({
        driver: OPENCODE_PROVIDER,
        nativeThreadId: childSessionId,
      });
      context.childProviderThreadId = services.idAllocator.derive.providerThread({
        driver: OPENCODE_PROVIDER,
        nativeThreadId: childSessionId,
      });
      transport.subagentsByChildSessionId.set(childSessionId, context);
      transport.relatedSessionOwners.set(childSessionId, state);
      const childModelSelection: ModelSelection = {
        instanceId: services.options.instanceId,
        model: context.model ?? turn.modelSelection.model,
      };
      const childThread = makeSubagentChildThread({
        parentThread: turn.appThread,
        childThreadId: context.childThreadId,
        parentNodeId: nodeId,
        activeProviderThreadId: context.childProviderThreadId,
        providerInstanceId: services.options.instanceId,
        modelSelection: childModelSelection,
        title: subagentThreadTitle({
          parentTitle: turn.appThread.title,
          title,
          prompt,
          ordinal: transport.itemOrdinal(turn, part.id),
        }),
        now,
        createdBy: "agent",
        creationSource: "provider",
      });
      const childProviderThread: OrchestrationV2ProviderThread = {
        id: context.childProviderThreadId,
        driver: OPENCODE_PROVIDER,
        providerInstanceId: services.options.instanceId,
        providerSessionId: transport.inputProviderSessionId,
        appThreadId: context.childThreadId,
        ownerNodeId: nodeId,
        nativeThreadRef: providerRef(childSessionId),
        nativeConversationHeadRef: null,
        status: "active",
        firstRunOrdinal: null,
        lastRunOrdinal: null,
        handoffIds: [],
        forkedFrom: null,
        createdAt: now,
        updatedAt: now,
      };
      const childSessionResponse = yield* transport.sdkCall(
        "session.get",
        { sessionID: childSessionId },
        () => transport.client.session.get({ sessionID: childSessionId }),
      );
      const nativeChildSession = unwrapData("session.get", childSessionResponse);
      const childPermission = openCodeChildPermissionRules(
        turn.runtimePolicy,
        nativeChildSession.permission ?? [],
      );
      yield* transport.sdkCall(
        "session.update",
        { sessionID: childSessionId, permission: childPermission },
        () =>
          transport.client.session.update({
            sessionID: childSessionId,
            permission: childPermission,
          }),
      );
      // A Task call with task_id resumes the child, whose earlier turns already hold ordinals.
      const knownChild = transport.threads.get(childSessionId);
      const resumedChild = knownChild?.parentSubagent == null ? undefined : knownChild;
      const nextChildTurnOrdinal =
        resumedChild === undefined
          ? recordString(input, "task_id") === childSessionId
            ? null
            : 1
          : resumedChild.nextChildTurnOrdinal;
      transport.threads.set(childSessionId, {
        nativeSessionId: childSessionId,
        providerThread: childProviderThread,
        appThread: childThread,
        activeTurn: null,
        providerTurns: new Map(),
        runtimeRequests: new Map(),
        messageRoles: resumedChild?.messageRoles ?? new Map(),
        userMessageIds: resumedChild?.userMessageIds ?? [],
        parentSubagent: context,
        nextChildTurnOrdinal,
        nextAdmissionGeneration: 1,
        wake: null,
        lifecyclePermit: Semaphore.makeUnsafe(1),
        permission: childPermission,
        inheritedPermission: openCodePermissionRules(turn.runtimePolicy),
      });
      yield* transport.emitProviderEvent({
        type: "app_thread.created",
        driver: OPENCODE_PROVIDER,
        appThread: childThread,
      });
      yield* transport.emitProviderEvent({
        type: "provider_thread.updated",
        driver: OPENCODE_PROVIDER,
        providerThread: childProviderThread,
      });
    }
    const output = toolOutput(part);
    if (part.state.status === "completed" && output !== undefined) context.result = output;
    const launchStatus = toolStatus(part);
    context.launch =
      childOutcome === undefined &&
      launchStatus.item === "completed" &&
      context.childSessionId !== null &&
      (transport.busySessionIds.has(context.childSessionId) ||
        transport.unstartedSessionIds.has(context.childSessionId))
        ? part
        : null;
    const status =
      context.launch !== null
        ? ({ node: "running", item: "running" } as const)
        : childOutcome === undefined
          ? launchStatus
          : { node: childOutcome, item: childOutcome };
    const completedAt =
      context.launch !== null
        ? null
        : childOutcome === undefined
          ? toolCompletedAt(part, now)
          : now;
    const subagentStatus: OrchestrationV2Subagent["status"] = status.item;
    const subagent: OrchestrationV2Subagent = {
      id: nodeId,
      threadId: turn.threadId,
      runId: turn.runId,
      parentNodeId: turn.rootNodeId,
      origin: "provider_native",
      createdBy: "agent",
      driver: OPENCODE_PROVIDER,
      providerInstanceId: services.options.instanceId,
      providerThreadId: context.childProviderThreadId,
      childThreadId: context.childThreadId,
      nativeTaskRef: nativeItemRef,
      prompt,
      title,
      model: context.model,
      status: subagentStatus,
      result: context.result,
      startedAt: context.startedAt,
      completedAt,
      updatedAt: now,
    };
    yield* transport.emitProviderEvent({
      type: "node.updated",
      driver: OPENCODE_PROVIDER,
      node: {
        id: nodeId,
        threadId: turn.threadId,
        runId: turn.runId,
        parentNodeId: turn.rootNodeId,
        rootNodeId: turn.rootNodeId,
        kind: "subagent",
        status: status.node,
        countsForRun: false,
        providerThreadId: context.childProviderThreadId ?? state.providerThread.id,
        providerTurnId: turn.providerTurnId,
        nativeItemRef,
        runtimeRequestId: null,
        checkpointScopeId: null,
        startedAt: context.startedAt,
        completedAt,
      },
    });
    yield* transport.emitProviderEvent({
      type: "subagent.updated",
      driver: OPENCODE_PROVIDER,
      subagent,
    });
    yield* transport.emitProviderEvent({
      type: "turn_item.updated",
      driver: OPENCODE_PROVIDER,
      turnItem: {
        id: turnItemId,
        threadId: turn.threadId,
        runId: turn.runId,
        nodeId,
        providerThreadId: state.providerThread.id,
        providerTurnId: turn.providerTurnId,
        nativeItemRef,
        parentItemId: null,
        ordinal: transport.itemOrdinal(turn, part.id),
        status: status.item,
        title,
        startedAt: context.startedAt,
        completedAt,
        updatedAt: now,
        type: "subagent",
        subagentId: nodeId,
        origin: "provider_native",
        driver: OPENCODE_PROVIDER,
        providerInstanceId: services.options.instanceId,
        childThreadId: context.childThreadId,
        prompt,
        result: context.result,
      },
    });
  });

  const settleLaunchedSubagents = Effect.fnUntraced(function* (
    childSessionId: string,
    outcome?: TerminalTurnStatus,
  ) {
    const lastTurn = Array.from(
      transport.threads.get(childSessionId)?.providerTurns.values() ?? [],
    ).at(-1)?.status;
    const errorOutcome = transport.sessionErrorOutcomes.get(childSessionId);
    transport.sessionErrorOutcomes.delete(childSessionId);
    const childOutcome =
      outcome ??
      errorOutcome ??
      (lastTurn === "interrupted" || lastTurn === "failed" || lastTurn === "cancelled"
        ? lastTurn
        : "completed");
    for (const context of transport.subagentsByNativeItemId.values()) {
      if (context.childSessionId === childSessionId && context.launch !== null) {
        yield* emitSubagent(context.parentState, context.parentTurn, context.launch, childOutcome);
      }
    }
  });

  // No idle event settles a launched child that Stop aborts before it reports busy.
  const interruptLaunchedSubagents = Effect.fnUntraced(function* (rootSessionId: string) {
    for (const context of transport.subagentsByNativeItemId.values()) {
      let owner = context.parentState;
      while (owner.parentSubagent !== null) owner = owner.parentSubagent.parentState;
      if (owner.nativeSessionId === rootSessionId && context.launch !== null) {
        yield* emitSubagent(context.parentState, context.parentTurn, context.launch, "interrupted");
      }
    }
  });
  return { emitSubagent, settleLaunchedSubagents, interruptLaunchedSubagents };
}
export type OpenCodeV1Subagents = ReturnType<typeof makeOpenCodeV1Subagents>;
