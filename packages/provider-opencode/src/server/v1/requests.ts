import type { PermissionRequest, QuestionRequest } from "@opencode-ai/sdk/v2";
import type {
  OrchestrationV2RuntimeRequest,
  OrchestrationV2TurnItem,
} from "@prismux/core-contracts";
import { shouldAutoApproveInFullAccess } from "@prismux/core-shared/permissionPolicy";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as OpenCodeRuntime from "../OpenCodeRuntime.js";
import { OPENCODE_PROVIDER, openCodePermissionRequestKind } from "../protocol.js";
import { protocolError, providerRef } from "./sdk.js";
import type { OpenCodeV1Services } from "./services.js";
import {
  type OpenCodeRequestOwner,
  topLevelRequestOwner,
  type PendingOpenCodeRequest,
} from "./state.js";
import type { OpenCodeV1Transport } from "./transport.js";

export function makeOpenCodeV1Requests(
  services: OpenCodeV1Services,
  transport: OpenCodeV1Transport,
) {
  const requestQuestions = (request: QuestionRequest) =>
    request.questions.map((question, index) => ({
      id: OpenCodeRuntime.openCodeQuestionId(index, question),
      header: question.header.trim() || `Question ${index + 1}`,
      question: question.question.trim() || question.header.trim() || `Question ${index + 1}`,
      ...(question.multiple === undefined ? {} : { multiSelect: question.multiple }),
      ...(question.custom === undefined ? {} : { allowCustomAnswer: question.custom }),
      options: question.options.map((option) => ({
        label: option.label.trim() || "Option",
        description: option.description.trim() || option.label.trim() || "Option",
      })),
    }));

  const runtimeRequestTurnItem = (
    pending: PendingOpenCodeRequest,
    status: OrchestrationV2TurnItem["status"],
    completedAt: DateTime.Utc | null,
    updatedAt: DateTime.Utc,
  ): OrchestrationV2TurnItem => {
    const base = {
      id: pending.turnItemId,
      threadId: pending.turn.threadId,
      runId: pending.turn.runId,
      nodeId: pending.nodeId,
      providerThreadId: pending.state.providerThread.id,
      providerTurnId: pending.turn.providerTurnId,
      nativeItemRef: providerRef(pending.nativeRequestId),
      parentItemId: null,
      ordinal: transport.itemOrdinal(pending.turn, pending.nativeRequestId),
      status,
      startedAt: pending.createdAt,
      completedAt,
      updatedAt,
    };
    if (pending.question !== undefined) {
      return {
        ...base,
        title: "User input",
        type: "user_input_request",
        requestId: pending.requestId,
        questions: requestQuestions(pending.question),
      };
    }
    const permission = pending.permission;
    if (permission === undefined) {
      throw protocolError(`OpenCode request ${pending.requestId} has no native payload`);
    }
    return {
      ...base,
      title: permission.permission,
      type: "approval_request",
      requestId: pending.requestId,
      requestKind: pending.requestKind === "user_input" ? "command" : pending.requestKind,
      prompt:
        permission.patterns.length === 0 ? permission.permission : permission.patterns.join("\n"),
    };
  };

  const emitRuntimeRequest = Effect.fnUntraced(function* (
    owner: OpenCodeRequestOwner,
    nativeRequestId: string,
    request:
      | { readonly type: "permission"; readonly value: PermissionRequest }
      | { readonly type: "question"; readonly value: QuestionRequest },
  ) {
    if (transport.pendingRequestsByNativeId.has(nativeRequestId)) return;
    const { state, turn, subagent } = owner;
    const now = yield* DateTime.now;
    const requestId = yield* services.idAllocator.allocate.runtimeRequest({
      driver: OPENCODE_PROVIDER,
      providerTurnId: turn.providerTurnId,
      nativeRequestId,
    });
    const nodeId = services.idAllocator.derive.approvalNode({ requestId });
    const turnItemId = services.idAllocator.derive.approvalTurnItem({ requestId });
    const permissionToolName =
      request.type === "permission" && request.value.tool !== undefined
        ? transport.threads
            .get(request.value.sessionID)
            ?.activeTurn?.toolNamesByCallId.get(request.value.tool.callID)
        : undefined;
    const permissionRequestKind =
      request.type === "permission"
        ? openCodePermissionRequestKind(request.value.permission, permissionToolName)
        : undefined;
    if (
      request.type === "permission" &&
      (shouldAutoApproveInFullAccess({
        runtimeMode: turn.runtimePolicy.runtimeMode,
        interactionMode: turn.runtimePolicy.interactionMode,
        approvalPolicy: turn.runtimePolicy.approvalPolicy,
        sandboxPolicy: turn.runtimePolicy.sandboxPolicy,
        cwd: turn.runtimePolicy.cwd,
        operation: {
          title: request.value.patterns.join(" ") || request.value.permission,
          kind: permissionRequestKind,
          rawInput: request.value,
        },
      }) ||
        (permissionRequestKind === "command" &&
          request.value.patterns.length === 1 &&
          transport.sessionCommandPrefixes.matches(
            request.value.sessionID,
            request.value.patterns[0],
            turn.runtimePolicy.runtimeMode,
          )))
    ) {
      yield* transport
        .sdkCall("permission.reply", { requestID: nativeRequestId, reply: "once" }, (signal) =>
          transport.client.permission.reply(
            {
              requestID: nativeRequestId,
              reply: "once",
            },
            { signal },
          ),
        )
        .pipe(Effect.timeout("10 seconds"), Effect.ignore({ log: true }));
      return;
    }
    const requestKind: OrchestrationV2RuntimeRequest["kind"] =
      permissionRequestKind ?? "user_input";
    const pending: PendingOpenCodeRequest = {
      requestId,
      nativeRequestId,
      nativeSessionId: request.value.sessionID,
      turn,
      state,
      nodeId,
      parentNodeId: subagent?.nodeId ?? turn.rootNodeId,
      turnItemId,
      requestKind,
      createdAt: now,
      ...(request.type === "permission"
        ? { permission: request.value }
        : { question: request.value }),
    };
    transport.pendingRequests.set(String(requestId), pending);
    transport.pendingRequestsByNativeId.set(nativeRequestId, pending);
    const runtimeRequest: OrchestrationV2RuntimeRequest = {
      id: requestId,
      nodeId,
      providerTurnId: turn.providerTurnId,
      nativeRequestRef: providerRef(nativeRequestId),
      kind: requestKind,
      status: "pending",
      responseCapability: {
        type: "live",
        providerSessionId: transport.inputProviderSessionId,
      },
      createdAt: now,
      resolvedAt: null,
    };
    state.runtimeRequests.set(String(requestId), runtimeRequest);
    yield* transport.emitProviderEvent({
      type: "node.updated",
      driver: OPENCODE_PROVIDER,
      node: {
        id: nodeId,
        threadId: turn.threadId,
        runId: turn.runId,
        parentNodeId: pending.parentNodeId,
        rootNodeId: turn.rootNodeId,
        kind: request.type === "question" ? "user_input_request" : "approval_request",
        status: "waiting",
        countsForRun: false,
        providerThreadId: state.providerThread.id,
        providerTurnId: turn.providerTurnId,
        nativeItemRef: providerRef(nativeRequestId),
        runtimeRequestId: requestId,
        checkpointScopeId: null,
        startedAt: now,
        completedAt: null,
      },
    });
    yield* transport.emitProviderEvent({
      type: "turn_item.updated",
      driver: OPENCODE_PROVIDER,
      turnItem: runtimeRequestTurnItem(pending, "waiting", null, now),
    });
    // A response can commit as soon as the actionable request is published.
    yield* transport.emitProviderEvent({
      type: "runtime_request.updated",
      driver: OPENCODE_PROVIDER,
      threadId: turn.threadId,
      runtimeRequest,
    });
    yield* transport.updateProviderSession("waiting", null);
  });

  const resolveRuntimeRequest = Effect.fnUntraced(function* (
    nativeRequestId: string,
    status: "resolved" | "cancelled",
  ) {
    const pending = transport.pendingRequestsByNativeId.get(nativeRequestId);
    if (pending === undefined) return;
    const now = yield* DateTime.now;
    const current = pending.state.runtimeRequests.get(String(pending.requestId));
    if (current !== undefined) {
      const resolved: OrchestrationV2RuntimeRequest = {
        ...current,
        status,
        resolvedAt: now,
      };
      pending.state.runtimeRequests.set(String(pending.requestId), resolved);
      yield* transport.emitProviderEvent({
        type: "runtime_request.updated",
        driver: OPENCODE_PROVIDER,
        threadId: pending.turn.threadId,
        runtimeRequest: resolved,
      });
    }
    yield* transport.emitProviderEvent({
      type: "node.updated",
      driver: OPENCODE_PROVIDER,
      node: {
        id: pending.nodeId,
        threadId: pending.turn.threadId,
        runId: pending.turn.runId,
        parentNodeId: pending.parentNodeId,
        rootNodeId: pending.turn.rootNodeId,
        kind: pending.question === undefined ? "approval_request" : "user_input_request",
        status: status === "resolved" ? "completed" : "cancelled",
        countsForRun: false,
        providerThreadId: pending.state.providerThread.id,
        providerTurnId: pending.turn.providerTurnId,
        nativeItemRef: providerRef(nativeRequestId),
        runtimeRequestId: pending.requestId,
        checkpointScopeId: null,
        startedAt: pending.createdAt,
        completedAt: now,
      },
    });
    yield* transport.emitProviderEvent({
      type: "turn_item.updated",
      driver: OPENCODE_PROVIDER,
      turnItem: runtimeRequestTurnItem(
        pending,
        status === "resolved" ? "completed" : "cancelled",
        now,
        now,
      ),
    });
    transport.pendingRequests.delete(String(pending.requestId));
    transport.pendingRequestsByNativeId.delete(nativeRequestId);
    const hasOtherPending = Array.from(transport.pendingRequests.values()).some(
      (candidate) => candidate.turn.isRoot,
    );
    if (!hasOtherPending) yield* transport.updateProviderSession("running", null);
  });

  const resolveSessionOwner = Effect.fnUntraced(function* (sessionId: string) {
    const known = transport.threads.get(sessionId) ?? transport.relatedSessionOwners.get(sessionId);
    if (known !== undefined) return known;
    let cursor = sessionId;
    const hops: string[] = [];
    for (let depth = 0; depth < 5; depth += 1) {
      const response = yield* transport
        .sdkCall("session.get", { sessionID: cursor }, () =>
          transport.client.session.get({ sessionID: cursor }),
        )
        .pipe(Effect.option);
      const info = Option.getOrUndefined(response)?.data;
      const parentId = info?.parentID;
      if (parentId === undefined) return undefined;
      hops.push(cursor);
      const owner = transport.threads.get(parentId) ?? transport.relatedSessionOwners.get(parentId);
      if (owner !== undefined) {
        for (const hop of hops) transport.relatedSessionOwners.set(hop, owner);
        return owner;
      }
      cursor = parentId;
    }
    return undefined;
  });

  const routeRuntimeRequest = Effect.fnUntraced(function* (
    nativeRequestId: string,
    sessionId: string,
    request:
      | { readonly type: "permission"; readonly value: PermissionRequest }
      | { readonly type: "question"; readonly value: QuestionRequest },
  ) {
    if (transport.pendingChildRequestRoutes.has(nativeRequestId)) return;
    const attempt = Effect.gen(function* () {
      if (
        transport.settledNativeRequestIds.has(nativeRequestId) ||
        transport.pendingRequestsByNativeId.has(nativeRequestId)
      ) {
        return true;
      }
      const state = yield* resolveSessionOwner(sessionId);
      const owner = state === undefined ? undefined : topLevelRequestOwner(state);
      if (owner === undefined) return false;
      yield* emitRuntimeRequest(owner, nativeRequestId, request);
      return true;
    });
    if (yield* attempt) return;
    transport.pendingChildRequestRoutes.add(nativeRequestId);
    yield* Effect.gen(function* () {
      for (let retry = 0; retry < 5; retry += 1) {
        yield* Effect.sleep(Duration.millis(Math.min(200 * 2 ** retry, 2_000)));
        if (yield* attempt) return;
      }
    }).pipe(
      Effect.ensuring(
        Effect.sync(() => transport.pendingChildRequestRoutes.delete(nativeRequestId)),
      ),
      Effect.forkIn(transport.scope),
    );
  });
  return { resolveRuntimeRequest, routeRuntimeRequest };
}
export type OpenCodeV1Requests = ReturnType<typeof makeOpenCodeV1Requests>;
