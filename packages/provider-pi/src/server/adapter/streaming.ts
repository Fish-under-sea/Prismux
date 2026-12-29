import type { OrchestrationV2ExecutionNode } from "@prismux/core-contracts";
import { makeProviderRetryTurnItem } from "@prismux/provider-core/server/failure";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import { piRecordField as recordField, piRecordNumber as recordNumber } from "../rpc.js";
import { STREAM_FLUSH_MS } from "./limits.js";
import { PI_PROVIDER, type PiServices } from "./services.js";
import type { PiSession } from "./session.js";
import type { PiUpdates } from "./sessionUpdates.js";
import { contentText } from "./toolOutput.js";
import {
  providerRef,
  type PiStreamItemState,
  type PiCompactionStatus,
  type PiCompactionState,
  type PiProviderRetryState,
  compactionTitle,
  type ActivePiTurn,
} from "./turnState.js";

export function makePiStream(services: PiServices, session: PiSession, updates: PiUpdates) {
  const baseItemFields = (
    turn: ActivePiTurn,
    nativeItemId: string,
    startedAt: DateTime.Utc,
    updatedAt: DateTime.Utc,
    parentNativeItemId?: string,
  ) => ({
    id: services.idAllocator.derive.turnItemFromProviderItem({
      driver: PI_PROVIDER,
      nativeItemId,
    }),
    threadId: turn.turnInput.threadId,
    runId: turn.turnInput.runId,
    nodeId: services.idAllocator.derive.nodeFromProviderItem({
      driver: PI_PROVIDER,
      nativeItemId,
    }),
    providerThreadId: turn.turnInput.providerThread.id,
    providerTurnId: turn.providerTurn.id,
    nativeItemRef: providerRef(nativeItemId),
    parentItemId:
      parentNativeItemId === undefined
        ? null
        : services.idAllocator.derive.turnItemFromProviderItem({
            driver: PI_PROVIDER,
            nativeItemId: parentNativeItemId,
          }),
    ordinal: updates.itemOrdinal(turn, nativeItemId),
    startedAt,
    updatedAt,
  });

  const emitItemNode = (
    turn: ActivePiTurn,
    nativeItemId: string,
    kind: OrchestrationV2ExecutionNode["kind"],
    status: OrchestrationV2ExecutionNode["status"],
    startedAt: DateTime.Utc,
    completedAt: DateTime.Utc | null,
    parentNativeItemId?: string,
  ) =>
    updates.emit({
      type: "node.updated",
      driver: PI_PROVIDER,
      node: {
        id: services.idAllocator.derive.nodeFromProviderItem({
          driver: PI_PROVIDER,
          nativeItemId,
        }),
        threadId: turn.turnInput.threadId,
        runId: turn.turnInput.runId,
        parentNodeId:
          parentNativeItemId === undefined
            ? turn.turnInput.rootNodeId
            : services.idAllocator.derive.nodeFromProviderItem({
                driver: PI_PROVIDER,
                nativeItemId: parentNativeItemId,
              }),
        rootNodeId: turn.turnInput.rootNodeId,
        kind,
        status,
        countsForRun: false,
        providerThreadId: turn.turnInput.providerThread.id,
        providerTurnId: turn.providerTurn.id,
        nativeItemRef: providerRef(nativeItemId),
        runtimeRequestId: null,
        checkpointScopeId: null,
        startedAt,
        completedAt,
      },
    });

  const emitProviderRetry = Effect.fnUntraced(function* (
    turn: ActivePiTurn,
    providerRetry: PiProviderRetryState,
    status: "running" | "completed" | "failed" | "interrupted" | "cancelled",
    updatedAt: DateTime.Utc,
  ) {
    yield* updates.emit({
      type: "turn_item.updated",
      driver: PI_PROVIDER,
      turnItem: makeProviderRetryTurnItem({
        driver: PI_PROVIDER,
        threadId: turn.turnInput.threadId,
        runId: turn.turnInput.runId,
        nodeId: turn.turnInput.rootNodeId,
        providerThreadId: turn.turnInput.providerThread.id,
        providerTurnId: turn.providerTurn.id,
        itemOrdinal: providerRetry.itemOrdinal,
        failure: providerRetry.failure,
        retry: providerRetry.retry,
        status,
        startedAt: providerRetry.startedAt,
        updatedAt,
      }),
    });
  });

  const compactionNativeItemId = (turn: ActivePiTurn): string =>
    `compaction:${turn.providerTurn.id}:${turn.nextItemOrdinal}`;

  const emitCompaction = Effect.fnUntraced(function* (
    turn: ActivePiTurn,
    compaction: PiCompactionState,
    status: PiCompactionStatus,
    details: {
      readonly summary?: string;
      readonly beforeTokenCount?: number;
      readonly afterTokenCount?: number;
    } = {},
  ) {
    const emittedAt = yield* DateTime.now;
    const completedAt = status === "running" ? null : emittedAt;
    yield* emitItemNode(
      turn,
      compaction.nativeItemId,
      "system",
      status,
      compaction.startedAt,
      completedAt,
    );
    yield* updates.emit({
      type: "turn_item.updated",
      driver: PI_PROVIDER,
      turnItem: {
        ...baseItemFields(turn, compaction.nativeItemId, compaction.startedAt, emittedAt),
        status,
        title: compactionTitle(status),
        completedAt,
        type: "compaction",
        driver: PI_PROVIDER,
        ...details,
      },
    });
  });

  const emitStreamItem =
    /* Provider events include streaming deltas; avoid a span for each update. */
    Effect.fnUntraced(function* (turn: ActivePiTurn, item: PiStreamItemState, streaming: boolean) {
      item.published = true;
      const emittedAt = yield* DateTime.now;
      const base = baseItemFields(turn, item.nativeItemId, item.startedAt, emittedAt);
      yield* emitItemNode(
        turn,
        item.nativeItemId,
        item.kind,
        streaming ? "running" : "completed",
        item.startedAt,
        streaming ? null : emittedAt,
      );
      if (item.kind === "assistant_message") {
        const messageId = services.idAllocator.derive.messageFromProviderItem({
          driver: PI_PROVIDER,
          nativeItemId: item.nativeItemId,
        });
        yield* updates.emit({
          type: "turn_item.updated",
          driver: PI_PROVIDER,
          turnItem: {
            ...base,
            status: streaming ? "running" : "completed",
            title: null,
            completedAt: streaming ? null : emittedAt,
            type: "assistant_message",
            messageId,
            text: item.text,
            streaming,
          },
        });
        yield* updates.emit({
          type: "message.updated",
          driver: PI_PROVIDER,
          message: {
            id: messageId,
            threadId: turn.turnInput.threadId,
            runId: turn.turnInput.runId,
            nodeId: services.idAllocator.derive.nodeFromProviderItem({
              driver: PI_PROVIDER,
              nativeItemId: item.nativeItemId,
            }),
            role: "assistant",
            text: item.text,
            attachments: [],
            streaming,
            createdBy: "agent",
            creationSource: "provider",
            createdAt: item.startedAt,
            updatedAt: emittedAt,
          },
        });
        return;
      }
      yield* updates.emit({
        type: "turn_item.updated",
        driver: PI_PROVIDER,
        turnItem: {
          ...base,
          status: streaming ? "running" : "completed",
          title: null,
          completedAt: streaming ? null : emittedAt,
          type: "reasoning",
          text: item.text,
          streaming,
        },
      });
    });

  const scheduleStreamFlush =
    /* Provider events include streaming deltas; avoid a span for each update. */
    Effect.fnUntraced(function* (turn: ActivePiTurn, item: PiStreamItemState) {
      if (item.completed) return;
      if (!item.published && item.text.length > 0) {
        // Publish the first streamed token immediately so users never wait STREAM_FLUSH_MS
        // before seeing the first character or reasoning token.
        yield* emitStreamItem(turn, item, true);
        return;
      }
      if (item.flushScheduled) return;
      item.flushScheduled = true;
      yield* Effect.sleep(Duration.millis(STREAM_FLUSH_MS)).pipe(
        Effect.andThen(
          Effect.suspend(() => {
            item.flushScheduled = false;
            return item.completed ? Effect.void : emitStreamItem(turn, item, true);
          }),
        ),
        Effect.forkIn(session.scope),
      );
    });

  const streamItemId = (turn: ActivePiTurn, contentIndex: number) =>
    `${turn.providerTurn.id}:m${turn.messageOrdinal}:c${contentIndex}`;

  const streamItemFor = Effect.fnUntraced(function* (
    turn: ActivePiTurn,
    kind: PiStreamItemState["kind"],
    contentIndex: number,
  ) {
    const nativeItemId = streamItemId(turn, contentIndex);
    const existing = turn.streamItems.get(nativeItemId);
    if (existing !== undefined) return existing;
    const startedAt = yield* DateTime.now;
    const item: PiStreamItemState = {
      nativeItemId,
      kind,
      text: "",
      completed: false,
      flushScheduled: false,
      published: false,
      startedAt,
    };
    turn.streamItems.set(nativeItemId, item);
    updates.itemOrdinal(turn, nativeItemId);
    return item;
  });

  const completeStreamItem = (turn: ActivePiTurn, item: PiStreamItemState, text?: string) =>
    Effect.suspend(() => {
      if (item.completed) return Effect.void;
      item.completed = true;
      if (text !== undefined && text.length > 0) item.text = text;
      // A block that was shown and then started again empty still replaces what it showed.
      return item.text.length === 0 && !item.published
        ? Effect.void
        : emitStreamItem(turn, item, false);
    });

  const completeOpenStreamItems = (turn: ActivePiTurn) =>
    Effect.forEach(
      Array.from(turn.streamItems.values()).filter((item) => !item.completed),
      (item) => completeStreamItem(turn, item),
      { discard: true },
    );

  // Pi resends the whole output tail on every update; stored snapshots grow quadratically.
  const emitCommandOutputDelta = (turn: ActivePiTurn, toolCallId: string, result: unknown) =>
    Effect.suspend(() => {
      const text = contentText(recordField(result, "content"));
      const tail = Buffer.from(text, "utf8");
      const totalBytes =
        recordNumber(recordField(recordField(result, "details"), "truncation"), "totalBytes") ??
        tail.length;
      const previousBytes = turn.commandOutputBytes.get(toolCallId) ?? 0;
      turn.commandOutputBytes.set(toolCallId, totalBytes);
      if (totalBytes <= previousBytes) return Effect.void;
      let start = Math.max(0, tail.length - (totalBytes - previousBytes));
      while (start < tail.length && (tail[start]! & 0xc0) === 0x80) start++;
      const chunk = tail.subarray(start).toString("utf8");
      if (chunk.length === 0) return Effect.void;
      return updates.emit({
        type: "command_output.delta",
        driver: PI_PROVIDER,
        threadId: turn.turnInput.threadId,
        itemId: services.idAllocator.derive.turnItemFromProviderItem({
          driver: PI_PROVIDER,
          nativeItemId: toolCallId,
        }),
        chunk,
      });
    });

  const emitSystemNotice = Effect.fnUntraced(function* (
    turn: ActivePiTurn,
    nativeItemId: string,
    message: string,
    level?: "info" | "warning" | "error",
  ) {
    const emittedAt = yield* DateTime.now;
    yield* emitItemNode(turn, nativeItemId, "system", "completed", emittedAt, emittedAt);
    yield* updates.emit({
      type: "turn_item.updated",
      driver: PI_PROVIDER,
      turnItem: {
        ...baseItemFields(turn, nativeItemId, emittedAt, emittedAt),
        status: "completed",
        completedAt: emittedAt,
        title: message,
        type: "system_notice",
        message,
        ...(level === undefined ? {} : { level }),
      },
    });
  });
  return {
    baseItemFields,
    emitItemNode,
    emitProviderRetry,
    compactionNativeItemId,
    emitCompaction,
    scheduleStreamFlush,
    streamItemId,
    streamItemFor,
    completeStreamItem,
    completeOpenStreamItems,
    emitCommandOutputDelta,
    emitSystemNotice,
  };
}
export type PiStream = ReturnType<typeof makePiStream>;
