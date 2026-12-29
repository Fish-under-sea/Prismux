import {
  isOrchestrationV2WorkActive,
  type OrchestrationV2ProviderThread,
  type OrchestrationV2ProviderTurn,
  type ModelSelection,
} from "@prismux/core-contracts";
import { modelSelectionsEqual } from "@prismux/core-shared/model";
import {
  makeSubagentChildThread,
  makeSubagentConversationArtifacts,
  subagentThreadTitle,
} from "@prismux/provider-core/server/subagentProjection";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import { ref } from "./eventModel.ts";
import type { OpenCode2Access } from "./modelAccess.ts";
import { REQUEST_REPLY_TIMEOUT } from "./permissionRules.ts";
import type { OpenCode2Projection } from "./projection.ts";
import type { OpenCode2Roster } from "./roster.ts";
import type { OpenCode2Services } from "./services.ts";
import type { SubagentCall, ThreadState, ModelRef } from "./sessionModel.ts";
import type { OpenCode2Transport } from "./transport.ts";

export function makeOpenCode2Subagents({
  services,
  transport,
  roster,
  projection,
  access,
}: {
  readonly services: OpenCode2Services;
  readonly transport: OpenCode2Transport;
  readonly roster: OpenCode2Roster;
  readonly projection: OpenCode2Projection;
  readonly access: OpenCode2Access;
}) {
  const emitSubagent = Effect.fnUntraced(function* (call: SubagentCall) {
    const updatedAt = yield* DateTime.now;
    const { turn, state } = call;
    const nodeId = services.idAllocator.derive.nodeFromProviderItem({
      driver: services.driver,
      nativeItemId: call.nativeId,
    });
    const completedAt = isOrchestrationV2WorkActive(call.status)
      ? null
      : (call.completedAt ?? updatedAt);
    const childProviderThreadId = call.child?.providerThread.id ?? null;
    const childThreadId = call.child?.subagent?.appThread.id ?? null;
    yield* transport.emit({
      type: "node.updated",
      driver: services.driver,
      node: {
        id: nodeId,
        threadId: turn.input.threadId,
        runId: turn.input.runId,
        parentNodeId: turn.input.rootNodeId,
        rootNodeId: turn.input.rootNodeId,
        kind: "subagent",
        status: call.status,
        countsForRun: false,
        providerThreadId: childProviderThreadId ?? state.providerThread.id,
        providerTurnId: turn.providerTurn.id,
        nativeItemRef: ref(call.nativeId),
        runtimeRequestId: null,
        checkpointScopeId: null,
        startedAt: call.startedAt,
        completedAt,
      },
    });
    yield* transport.emit({
      type: "subagent.updated",
      driver: services.driver,
      subagent: {
        id: nodeId,
        threadId: turn.input.threadId,
        runId: turn.input.runId,
        parentNodeId: turn.input.rootNodeId,
        origin: "provider_native",
        createdBy: "agent",
        driver: services.driver,
        providerInstanceId: services.instanceId,
        providerThreadId: childProviderThreadId,
        childThreadId,
        nativeTaskRef: ref(call.nativeId),
        prompt: call.prompt,
        title: call.title,
        model: call.model,
        status: call.status,
        result: call.result,
        startedAt: call.startedAt,
        completedAt,
        updatedAt,
      },
    });
    yield* transport.emit({
      type: "turn_item.updated",
      driver: services.driver,
      turnItem: {
        id: services.idAllocator.derive.turnItemFromProviderItem({
          driver: services.driver,
          nativeItemId: call.nativeId,
        }),
        threadId: turn.input.threadId,
        runId: turn.input.runId,
        nodeId,
        providerThreadId: state.providerThread.id,
        providerTurnId: turn.providerTurn.id,
        nativeItemRef: ref(call.nativeId),
        parentItemId: null,
        ordinal: call.ordinal,
        status: call.status,
        title: call.title,
        startedAt: call.startedAt,
        completedAt,
        updatedAt,
        type: "subagent",
        subagentId: nodeId,
        origin: "provider_native",
        driver: services.driver,
        providerInstanceId: services.instanceId,
        childThreadId,
        prompt: call.prompt,
        result: call.result,
      },
    });
    yield* roster.syncRosterAncestors(call.state);
  });

  const withReportedModel = (
    providerThread: OrchestrationV2ProviderThread,
    model: ModelRef | undefined,
  ): OrchestrationV2ProviderThread => {
    if (model === undefined) return providerThread;
    const modelSelection: ModelSelection = {
      instanceId: services.instanceId,
      model: `${model.providerID}/${model.id}`,
      options: model.variant === undefined ? [] : [{ id: "variant", value: model.variant }],
    };
    if (
      providerThread.nativeMetadata?.modelSelection !== undefined &&
      modelSelectionsEqual(providerThread.nativeMetadata.modelSelection, modelSelection)
    )
      return providerThread;
    return {
      ...providerThread,
      nativeMetadata: { ...providerThread.nativeMetadata, modelSelection },
    };
  };

  const attachChild = Effect.fnUntraced(function* (call: SubagentCall, childId: string) {
    if (call.child !== undefined) return;
    const info = transport.announced.get(childId);
    transport.announced.delete(childId);
    const now = yield* DateTime.now;
    const nodeId = services.idAllocator.derive.nodeFromProviderItem({
      driver: services.driver,
      nativeItemId: call.nativeId,
    });
    const childThreadId = services.idAllocator.derive.subagentThread({
      driver: services.driver,
      nativeThreadId: childId,
      providerInstanceId: services.instanceId,
    });
    const providerThreadId = services.idAllocator.derive.providerThread({
      driver: services.driver,
      nativeThreadId: childId,
      providerInstanceId: services.instanceId,
    });
    if (info?.model !== undefined) call.model = `${info.model.providerID}/${info.model.id}`;
    call.title = call.title ?? info?.title ?? null;
    const parentThread = call.turn.input.appThread;
    const appThread = makeSubagentChildThread({
      parentThread,
      childThreadId,
      parentNodeId: nodeId,
      activeProviderThreadId: providerThreadId,
      providerInstanceId: services.instanceId,
      modelSelection: {
        instanceId: services.instanceId,
        model: call.model ?? call.turn.input.modelSelection.model,
      },
      title: subagentThreadTitle({
        parentTitle: parentThread.title,
        title: call.title,
        prompt: call.prompt,
        ordinal: call.ordinal,
      }),
      now,
      createdBy: "agent",
      creationSource: "provider",
    });
    const providerThread: OrchestrationV2ProviderThread = {
      id: providerThreadId,
      driver: services.driver,
      providerInstanceId: services.instanceId,
      providerSessionId: transport.input.providerSessionId,
      appThreadId: childThreadId,
      ownerNodeId: nodeId,
      nativeThreadRef: ref(childId),
      nativeConversationHeadRef: null,
      status: "active",
      firstRunOrdinal: null,
      lastRunOrdinal: null,
      handoffIds: [],
      forkedFrom: null,
      createdAt: now,
      updatedAt: now,
    };
    const previous = transport.threads.get(childId);
    // A call to a running child steers that run; OpenCode reports it once for all its calls.
    if (previous?.active !== undefined) call.run = previous.subagent?.turns;
    const subagent = {
      call,
      appThread,
      turns: previous?.subagent?.turns ?? 0,
      prompt: call.prompt,
      queued: undefined,
    };
    const child =
      previous ?? transport.newThreadState(childId, providerThread, call.state.directory, subagent);
    child.subagent = subagent;
    child.sessionScopedBackground = false;
    child.model = info?.model ?? child.model;
    child.providerThread = withReportedModel(providerThread, child.model);
    child.directory = call.state.directory;
    child.agent = info?.agent ?? call.agent ?? child.agent;
    child.rules = info?.permissions ?? child.rules;
    transport.threads.set(childId, child);
    transport.childOwners.set(childId, transport.rootOf(call.state));
    call.child = child;
    yield* transport.emit({ type: "app_thread.created", driver: services.driver, appThread });
    yield* transport.emitProviderThread(child);
    yield* emitSubagent(call);
    // Reused child sessions may retain old mode rules; refresh policy as soon as the call identifies them.
    if (info === undefined) {
      yield* access
        .writeRules(child, transport.rootOf(call.state).policy)
        .pipe(Effect.timeout(REQUEST_REPLY_TIMEOUT), Effect.ignore({ log: true }));
    }
  });

  const startChildTurn = Effect.fnUntraced(function* (child: ThreadState) {
    const subagent = child.subagent;
    if (subagent === undefined || child.active !== undefined) return;
    subagent.turns += 1;
    for (const call of transport.callsAttachedTo(child)) call.run ??= subagent.turns;
    const startedAt = yield* DateTime.now;
    const nativeTurnId = `${child.sessionId}:turn:${subagent.turns}`;
    const rootNodeId = services.idAllocator.derive.nodeFromProviderItem({
      driver: services.driver,
      nativeItemId: `${nativeTurnId}:root`,
    });
    const providerTurn: OrchestrationV2ProviderTurn = {
      id: services.idAllocator.derive.providerTurn({ driver: services.driver, nativeTurnId }),
      providerThreadId: child.providerThread.id,
      nodeId: rootNodeId,
      runAttemptId: null,
      nativeTurnRef: ref(nativeTurnId, "weak"),
      ordinal: subagent.turns,
      status: "running",
      startedAt,
      completedAt: null,
    };
    const turn = projection.makeTurn(
      {
        appThread: subagent.appThread,
        threadId: subagent.appThread.id,
        runId: null,
        runOrdinal: subagent.call.turn.input.runOrdinal,
        rootNodeId,
        modelSelection: subagent.appThread.modelSelection,
        runtimePolicy: subagent.call.turn.input.runtimePolicy,
      },
      providerTurn,
      { scope: `${child.sessionId}:`, awaitingStart: false },
    );
    turn.before = subagent.queued;
    subagent.queued = undefined;
    child.active = turn;
    child.sessionScopedBackground = false;
    yield* transport.emit({
      type: "node.updated",
      driver: services.driver,
      node: {
        id: rootNodeId,
        threadId: turn.input.threadId,
        runId: null,
        parentNodeId: null,
        rootNodeId,
        kind: "root_turn",
        status: "running",
        countsForRun: false,
        providerThreadId: child.providerThread.id,
        providerTurnId: providerTurn.id,
        nativeItemRef: ref(nativeTurnId, "weak"),
        runtimeRequestId: null,
        checkpointScopeId: null,
        startedAt,
        completedAt: null,
      },
    });
    yield* projection.emitProviderTurn(child, turn, providerTurn);
    const prompt = subagent.prompt;
    subagent.prompt = undefined;
    if (prompt !== undefined && prompt.length > 0) {
      const nativeId = `${nativeTurnId}:prompt`;
      const artifacts = makeSubagentConversationArtifacts({
        messageId: services.idAllocator.derive.messageFromProviderItem({
          driver: services.driver,
          nativeItemId: nativeId,
        }),
        senderThreadId: subagent.call.turn.input.threadId,
        turnItemId: services.idAllocator.derive.turnItemFromProviderItem({
          driver: services.driver,
          nativeItemId: nativeId,
        }),
        threadId: turn.input.threadId,
        rootNodeId,
        providerThreadId: child.providerThread.id,
        providerTurnId: providerTurn.id,
        nativeItemRef: ref(nativeId, "weak"),
        role: "user",
        text: prompt,
        ordinal: projection.ordinalOf(turn, nativeId),
        now: startedAt,
      });
      yield* transport.emit({
        type: "message.updated",
        driver: services.driver,
        message: artifacts.message,
      });
      yield* transport.emit({
        type: "turn_item.updated",
        driver: services.driver,
        turnItem: artifacts.turnItem,
      });
    }
  });
  return { emitSubagent, withReportedModel, attachChild, startChildTurn };
}
export type OpenCode2Subagents = ReturnType<typeof makeOpenCode2Subagents>;
