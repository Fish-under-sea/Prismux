import type {
  OrchestrationV2ExecutionNode,
  OrchestrationV2RuntimeRequest,
  OrchestrationV2TurnItem,
} from "@prismux/core-contracts";
import { shouldAutoApproveInFullAccess } from "@prismux/core-shared/permissionPolicy";
import { makeProviderFailure } from "@prismux/provider-core/server/failure";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Queue from "effect/Queue";
import {
  piRecordField as recordField,
  piRecordNumber as recordNumber,
  piRecordString as recordString,
  type PiRpcRecord,
} from "../rpc.js";
import {
  piApprovalRequestKind,
  piIsShellCommandApprovalTitle,
  piIsToolApprovalConfirmTitle,
  piExtensionDisplayName,
  piQuestion,
  piAskUserSingleSelectQuestion,
} from "./questions.js";
import type { PiRequests } from "./requests.js";
import { PI_PROVIDER, type PiServices } from "./services.js";
import type { PiSession } from "./session.js";
import type { PiUpdates } from "./sessionUpdates.js";
import type { PiStream } from "./streaming.js";
import type { PiSubagents } from "./subagents.js";
import { providerRef, type ActivePiTurn, type PendingPiPrompt } from "./turnState.js";

export function makePiExtensions({
  services,
  session,
  updates,
  requests,
  stream,
  subagents,
}: {
  readonly services: PiServices;
  readonly session: PiSession;
  readonly updates: PiUpdates;
  readonly requests: PiRequests;
  readonly stream: PiStream;
  readonly subagents: PiSubagents;
}) {
  // Abort leaves queued steers and follow-ups for Pi's next prompt, and Pi before 0.86 starts them
  // as soon as abort lands, so Stop clears them first. Pi before 0.84.4 rejects clear_queue.
  const clearNativeQueue = Effect.fnUntraced(function* (turn: ActivePiTurn) {
    const cleared = yield* requests.request({ type: "clear_queue" }, 2_000).pipe(
      Effect.map((data) =>
        ["steering", "followUp"].flatMap((key) => {
          const texts = recordField(data, key);
          return Array.isArray(texts)
            ? texts.filter((text): text is string => typeof text === "string")
            : [];
        }),
      ),
      Effect.orElseSucceed((): ReadonlyArray<string> => []),
    );
    if (cleared.length === 0) return;
    yield* session.sessionEventPermit.withPermits(1)(
      session.threadState?.activeTurn === turn
        ? stream.emitSystemNotice(
            turn,
            `queue-cleared:${turn.providerTurn.id}`,
            [
              `Stop cleared ${cleared.length} queued ${cleared.length === 1 ? "message" : "messages"} Pi had not read:`,
              // Image-only messages come back as empty text.
              ...cleared.filter((text) => text.length > 0),
            ]
              .join("\n\n")
              .slice(0, 2_000),
          )
        : Effect.void,
    );
  });

  const handleExtensionUiRequest = Effect.fnUntraced(function* (event: PiRpcRecord) {
    const method = recordString(event, "method");
    const nativeRequestId = recordString(event, "id");
    if (method === undefined) return;
    if (method === "notify") {
      const state = session.threadState;
      const turn = state?.activeTurn ?? null;
      const message = recordString(event, "message") ?? "";
      if (turn === null || message.length === 0) return;
      const notifyType = recordString(event, "notifyType");
      yield* stream.emitSystemNotice(
        turn,
        `notify:${turn.providerTurn.id}:${turn.nextItemOrdinal}`,
        message,
        notifyType === "warning" || notifyType === "error" ? notifyType : "info",
      );
      return;
    }
    if (method === "setWidget" && recordString(event, "widgetKey") === "subagent-async") {
      yield* subagents.updateAsyncSubagents(event);
      return;
    }
    if (method !== "select" && method !== "confirm" && method !== "input" && method !== "editor") {
      yield* Effect.logDebug("Ignoring pi extension UI update.", { method });
      return;
    }
    if (nativeRequestId === undefined) return;
    // The extension's follow-up input has an empty placeholder; its multi-select input does not.
    const inputTitle =
      method === "input" && event["placeholder"] === "" ? (recordString(event, "title") ?? "") : "";
    const followUpPrefix = Array.from(session.customAnswerFollowUps.keys())
      .filter((prefix) => inputTitle.startsWith(prefix))
      .reduce<string | undefined>(
        (longest, prefix) => (prefix.length > (longest?.length ?? -1) ? prefix : longest),
        undefined,
      );
    if (followUpPrefix !== undefined) {
      const queued = session.customAnswerFollowUps.get(followUpPrefix) ?? [];
      const value = queued.shift() ?? "";
      if (queued.length === 0) session.customAnswerFollowUps.delete(followUpPrefix);
      yield* session.connection.send({ type: "extension_ui_response", id: nativeRequestId, value });
      return;
    }
    const approvalTitle = recordString(event, "title") ?? "";
    const approvalMessage = recordString(event, "message") ?? "";
    const approvalKey = `${approvalTitle.length}:${approvalTitle}${approvalMessage}`;
    const activeTurnPolicy = session.threadState?.activeTurn?.turnInput.runtimePolicy;
    const activeRuntimeMode = activeTurnPolicy?.runtimeMode ?? session.currentRuntimeMode;
    if (
      method === "confirm" &&
      (session.sessionApprovals.has(approvalKey) ||
        (piIsShellCommandApprovalTitle(approvalTitle) &&
          session.sessionCommandPrefixes.matches("pi", approvalMessage, activeRuntimeMode)) ||
        (activeTurnPolicy !== undefined &&
          piIsToolApprovalConfirmTitle(approvalTitle) &&
          shouldAutoApproveInFullAccess({
            runtimeMode: activeTurnPolicy.runtimeMode,
            interactionMode: activeTurnPolicy.interactionMode,
            approvalPolicy: activeTurnPolicy.approvalPolicy,
            sandboxPolicy: activeTurnPolicy.sandboxPolicy,
            cwd: activeTurnPolicy.cwd,
            operation: {
              title: approvalMessage || approvalTitle,
              kind: piIsShellCommandApprovalTitle(approvalTitle) ? "command" : "permission",
              rawInput: approvalMessage,
            },
          })))
    ) {
      yield* session.connection.send({
        type: "extension_ui_response",
        id: nativeRequestId,
        confirmed: true,
      });
      return;
    }
    const state = session.threadState;
    const turn = state?.activeTurn ?? null;
    const createdAt = yield* DateTime.now;
    const timeout = recordNumber(event, "timeout");
    // Pi treats zero as no timeout and negative durations as immediate expiry.
    const expiresAt =
      timeout === undefined || timeout === 0
        ? null
        : DateTime.toEpochMillis(createdAt) + Math.max(0, timeout);
    const requestId = yield* services.idAllocator.allocate.runtimeRequest({
      driver: PI_PROVIDER,
      ...(turn === null ? {} : { providerTurnId: turn.providerTurn.id }),
      nativeRequestId,
    });
    const nodeId = services.idAllocator.derive.approvalNode({ requestId });
    const title = recordString(event, "title") ?? method;
    const threadId =
      turn?.turnInput.threadId ?? state?.providerThread.appThreadId ?? session.input.threadId;
    const providerThreadId = state?.providerThread.id ?? null;
    const providerTurnId = turn?.providerTurn.id ?? null;
    const runtimeRequest: OrchestrationV2RuntimeRequest = {
      id: requestId,
      nodeId,
      providerTurnId,
      nativeRequestRef: providerRef(nativeRequestId),
      kind: method === "confirm" ? "command" : "user_input",
      status: "pending",
      responseCapability: { type: "live", providerSessionId: session.input.providerSessionId },
      createdAt,
      resolvedAt: null,
    };
    const node: OrchestrationV2ExecutionNode = {
      id: nodeId,
      threadId,
      runId: turn?.turnInput.runId ?? null,
      parentNodeId: turn?.turnInput.rootNodeId ?? null,
      rootNodeId: turn?.turnInput.rootNodeId ?? nodeId,
      kind: method === "confirm" ? "approval_request" : "user_input_request",
      status: "waiting",
      countsForRun: false,
      providerThreadId,
      providerTurnId,
      nativeItemRef: providerRef(nativeRequestId),
      runtimeRequestId: requestId,
      checkpointScopeId: null,
      startedAt: createdAt,
      completedAt: null,
    };
    const itemBase = {
      id: services.idAllocator.derive.approvalTurnItem({ requestId }),
      threadId,
      runId: turn?.turnInput.runId ?? null,
      nodeId,
      providerThreadId,
      providerTurnId,
      nativeItemRef: providerRef(nativeRequestId),
      parentItemId: null,
      ordinal: turn === null ? 0 : updates.itemOrdinal(turn, nativeRequestId),
      status: "waiting" as const,
      title,
      startedAt: createdAt,
      completedAt: null,
      updatedAt: createdAt,
    };
    const askUser =
      method === "select" && turn !== null
        ? piAskUserSingleSelectQuestion(nativeRequestId, title, event, turn.toolArgs)
        : undefined;
    const turnItem: OrchestrationV2TurnItem =
      method === "confirm"
        ? {
            ...itemBase,
            type: "approval_request",
            requestId,
            requestKind: piApprovalRequestKind(title),
            prompt: recordString(event, "message") ?? title,
          }
        : {
            ...itemBase,
            type: "user_input_request",
            requestId,
            questions: [askUser?.question ?? piQuestion(nativeRequestId, method, title, event)],
          };
    const pending: PendingPiPrompt = {
      nativeRequestId,
      method,
      questionId: nativeRequestId,
      approvalKey,
      expiresAt,
      expirationFiber: null,
      runtimeRequest,
      node,
      turnItem,
      customAnswerRoute: askUser?.customAnswerRoute,
    };
    session.pendingPrompts.set(String(requestId), pending);
    yield* updates.emit({
      type: "runtime_request.updated",
      driver: PI_PROVIDER,
      threadId,
      runtimeRequest,
    });
    yield* updates.emit({ type: "node.updated", driver: PI_PROVIDER, node });
    yield* updates.emit({ type: "turn_item.updated", driver: PI_PROVIDER, turnItem });
    if (expiresAt !== null) {
      const now = yield* DateTime.now;
      pending.expirationFiber = yield* Effect.sleep(
        Duration.millis(Math.max(0, expiresAt - DateTime.toEpochMillis(now))),
      ).pipe(
        Effect.andThen(
          Queue.offer(session.connection.events, {
            type: "prismux.ui_request_expired",
            requestId: String(requestId),
            pending,
          }),
        ),
        Effect.asVoid,
        Effect.forkIn(session.scope),
      );
    }
  });

  const emitExtensionError = Effect.fnUntraced(function* (event: PiRpcRecord) {
    const state = session.threadState;
    const turn = state?.activeTurn ?? null;
    if (turn === null) {
      session.outOfTurnExtensionErrors.push(event);
      return;
    }
    const emittedAt = yield* DateTime.now;
    const nativeItemId = `extension-error:${turn.providerTurn.id}:${turn.nextItemOrdinal}`;
    const extensionName = piExtensionDisplayName(recordString(event, "extensionPath"));
    const extensionEvent = recordString(event, "event");
    const detail = recordString(event, "error")?.trim();
    const message = [
      `${extensionName} failed${extensionEvent === undefined ? "" : ` during ${extensionEvent}`}.`,
      detail === undefined || detail.length === 0 ? undefined : detail.slice(0, 2_000),
    ]
      .filter((part): part is string => part !== undefined)
      .join("\n\n");
    const failure = makeProviderFailure({
      message,
      class: "provider_error",
      retryable: false,
    });
    yield* stream.emitItemNode(turn, nativeItemId, "system", "failed", emittedAt, emittedAt);
    yield* updates.emit({
      type: "turn_item.updated",
      driver: PI_PROVIDER,
      turnItem: {
        ...stream.baseItemFields(turn, nativeItemId, emittedAt, emittedAt),
        status: "failed",
        title: extensionName,
        completedAt: emittedAt,
        type: "error",
        failure,
      },
    });
  });
  return { clearNativeQueue, handleExtensionUiRequest, emitExtensionError };
}
export type PiExtensions = ReturnType<typeof makePiExtensions>;
