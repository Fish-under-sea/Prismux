import { Form, Permission, Session } from "@opencode/client/effect";
import type {
  OrchestrationV2ExecutionNode,
  OrchestrationV2RuntimeRequest,
  OrchestrationV2TurnItem,
  OrchestrationV2UserInputQuestion,
} from "@prismux/core-contracts";
import { shouldAutoApproveInFullAccess } from "@prismux/core-shared/permissionPolicy";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import { openCodePermissionRequestKind } from "../protocol.js";
import { ref } from "./eventModel.js";
import {
  sessionGrantLabel,
  permissionGone,
  formGone,
  REQUEST_REPLY_TIMEOUT,
  deliver,
} from "./permissionRules.js";
import type { OpenCode2Projection } from "./projection.js";
import type { OpenCode2Services } from "./services.js";
import type { ThreadState, PendingRequest } from "./sessionModel.js";
import type { OpenCode2Transport } from "./transport.js";
import { ACTIVE_CHECK_TIMEOUT } from "./turnPolicy.js";

export function makeOpenCode2Requests(
  services: OpenCode2Services,
  transport: OpenCode2Transport,
  projection: OpenCode2Projection,
) {
  const forgetRequest = Effect.fnUntraced(function* (entry: PendingRequest) {
    if (!transport.pending.delete(entry.request.id)) return false;
    if (transport.pending.size === 0 && transport.session.status === "waiting") {
      yield* transport.setSessionStatus("running", null);
    }
    return true;
  });

  // The orchestrator already recorded T3-owned answers; only forget them here.
  const settleRequest = Effect.fnUntraced(function* (
    entry: PendingRequest,
    status: "resolved" | "cancelled",
  ) {
    if (!(yield* forgetRequest(entry)) || entry.answering) return;
    const now = yield* DateTime.now;
    const itemStatus = status === "resolved" ? "completed" : "cancelled";
    yield* transport.emit({
      type: "runtime_request.updated",
      driver: services.driver,
      threadId: entry.turn.input.threadId,
      runtimeRequest: { ...entry.request, status, resolvedAt: now },
    });
    yield* transport.emit({
      type: "node.updated",
      driver: services.driver,
      node: { ...entry.node, status: itemStatus, completedAt: now },
    });
    yield* transport.emit({
      type: "turn_item.updated",
      driver: services.driver,
      turnItem: { ...entry.item, status: itemStatus, completedAt: now, updatedAt: now },
    });
  });

  const stopStaleRequest = (
    sessionId: string,
    native: { readonly type: "permission" | "form"; readonly id: string },
  ): Effect.Effect<void> =>
    native.type === "permission"
      ? transport.client.permission
          .reply({
            sessionID: Session.ID.make(sessionId),
            requestID: Permission.ID.make(native.id),
            decision: "reject",
          })
          .pipe(
            Effect.catchTags(permissionGone),
            Effect.timeout(REQUEST_REPLY_TIMEOUT),
            Effect.ignore({ log: true }),
          )
      : transport.client.session.form
          .cancel({ sessionID: sessionId, formID: Form.ID.make(native.id) })
          .pipe(
            Effect.catchTags(formGone),
            Effect.timeout(REQUEST_REPLY_TIMEOUT),
            Effect.ignore({ log: true }),
          );

  // T3 expired pre-load requests and no longer shows them; stop them so OpenCode cannot wait forever.
  const stopLeftoverRequests = Effect.fnUntraced(function* (state: ThreadState) {
    const sessionID = Session.ID.make(state.sessionId);
    const listed = yield* Effect.all([
      transport.client.permission.list({ sessionID }),
      transport.client.session.form.list({ sessionID }),
    ]).pipe(Effect.timeout(ACTIVE_CHECK_TIMEOUT), Effect.option);
    if (listed._tag === "None") {
      return yield* Effect.logWarning("Could not list an OpenCode session's open requests.");
    }
    const [permissions, forms] = listed.value;
    if (permissions.length === 0 && forms.length === 0) return;
    transport.markUnsettled(state);
    for (const request of permissions) {
      yield* stopStaleRequest(state.sessionId, { type: "permission", id: request.id });
    }
    for (const form of forms) {
      yield* stopStaleRequest(state.sessionId, { type: "form", id: form.id });
    }
  });

  const showRequest = Effect.fnUntraced(function* (
    sessionId: string,
    native: PendingRequest["native"],
    body:
      | {
          readonly type: "approval_request";
          readonly requestKind: Extract<
            OrchestrationV2TurnItem,
            { type: "approval_request" }
          >["requestKind"];
          readonly prompt: string;
          readonly options: Extract<
            OrchestrationV2TurnItem,
            { type: "approval_request" }
          >["options"];
        }
      | {
          readonly type: "user_input_request";
          readonly questions: ReadonlyArray<OrchestrationV2UserInputQuestion>;
        },
  ) {
    const target = transport.requestTurn(sessionId);
    if (target === undefined) return;
    const { state, turn } = target;
    if ([...transport.pending.values()].some((entry) => entry.native.id === native.id)) return;
    const now = yield* DateTime.now;
    const requestId = yield* services.idAllocator.allocate.runtimeRequest({
      driver: services.driver,
      providerTurnId: turn.providerTurn.id,
      nativeRequestId: native.id,
    });
    const nodeId = services.idAllocator.derive.approvalNode({ requestId });
    const request: OrchestrationV2RuntimeRequest = {
      id: requestId,
      nodeId,
      providerTurnId: turn.providerTurn.id,
      nativeRequestRef: ref(native.id),
      kind: body.type === "approval_request" ? body.requestKind : "user_input",
      status: "pending",
      responseCapability: { type: "live", providerSessionId: transport.input.providerSessionId },
      createdAt: now,
      resolvedAt: null,
    };
    const node: OrchestrationV2ExecutionNode = {
      id: nodeId,
      threadId: turn.input.threadId,
      runId: turn.input.runId,
      parentNodeId: turn.input.rootNodeId,
      rootNodeId: turn.input.rootNodeId,
      kind: body.type,
      status: "waiting",
      countsForRun: false,
      providerThreadId: state.providerThread.id,
      providerTurnId: turn.providerTurn.id,
      nativeItemRef: ref(native.id),
      runtimeRequestId: requestId,
      checkpointScopeId: null,
      startedAt: now,
      completedAt: null,
    };
    const base = {
      id: services.idAllocator.derive.approvalTurnItem({ requestId }),
      threadId: turn.input.threadId,
      runId: turn.input.runId,
      nodeId,
      providerThreadId: state.providerThread.id,
      providerTurnId: turn.providerTurn.id,
      nativeItemRef: ref(native.id),
      parentItemId: null,
      ordinal: projection.ordinalOf(turn, native.id),
      status: "waiting" as const,
      startedAt: now,
      completedAt: null,
      updatedAt: now,
    };
    const item: OrchestrationV2TurnItem =
      body.type === "approval_request"
        ? {
            ...base,
            title: native.type === "permission" ? native.action : null,
            type: "approval_request",
            requestId,
            requestKind: body.requestKind,
            prompt: body.prompt,
            ...(body.options === undefined ? {} : { options: body.options }),
          }
        : {
            ...base,
            title: "User input",
            type: "user_input_request",
            requestId,
            questions: body.questions,
          };
    transport.pending.set(requestId, {
      request,
      item,
      node,
      state,
      turn,
      sessionId,
      answering: false,
      native,
    });
    yield* transport.emit({ type: "node.updated", driver: services.driver, node });
    yield* transport.emit({ type: "turn_item.updated", driver: services.driver, turnItem: item });
    // A response can commit as soon as the actionable request is published.
    yield* transport.emit({
      type: "runtime_request.updated",
      driver: services.driver,
      threadId: turn.input.threadId,
      runtimeRequest: request,
    });
    yield* transport.setSessionStatus("waiting", null);
  });

  const onPermissionAsked = Effect.fnUntraced(function* (data: Permission.Request) {
    const threadState = transport.threads.get(data.sessionID);
    const turn = threadState?.active;
    const rootPolicy = threadState ? transport.rootOf(threadState).policy : undefined;
    const runtimeMode = rootPolicy?.runtimeMode;
    const toolName = data.source === undefined ? undefined : turn?.tools.get(data.source.id)?.name;
    const requestKind = openCodePermissionRequestKind(data.action, toolName);
    if (
      shouldAutoApproveInFullAccess({
        runtimeMode,
        interactionMode: rootPolicy?.interactionMode,
        cwd: threadState?.directory ?? null,
        operation: {
          title: data.resources.join(" ") || data.action,
          kind: requestKind,
          rawInput: data,
        },
      }) ||
      (requestKind === "command" &&
        data.resources.length === 1 &&
        transport.sessionCommandPrefixes.matches(data.sessionID, data.resources[0], runtimeMode))
    ) {
      yield* deliver(
        transport.client.permission
          .reply({
            sessionID: Session.ID.make(data.sessionID),
            requestID: Permission.ID.make(data.id),
            decision: "once",
          })
          .pipe(Effect.catchTags(permissionGone)),
      );
      return;
    }
    const save = data.save ?? [];
    yield* showRequest(
      data.sessionID,
      { type: "permission", id: data.id, action: data.action, resources: data.resources, save },
      {
        type: "approval_request",
        requestKind,
        prompt: data.resources.length === 0 ? data.action : data.resources.join("\n"),
        options: [
          { decision: "cancel", label: "Cancel" },
          { decision: "decline", label: "Decline" },
          ...(save.length > 0
            ? [
                {
                  decision: "acceptForSession" as const,
                  label: sessionGrantLabel(data.action, save),
                },
              ]
            : []),
          { decision: "accept", label: "Approve" },
        ],
      },
    );
  });
  return {
    forgetRequest,
    settleRequest,
    stopStaleRequest,
    stopLeftoverRequests,
    showRequest,
    onPermissionAsked,
  };
}
export type OpenCode2Requests = ReturnType<typeof makeOpenCode2Requests>;
