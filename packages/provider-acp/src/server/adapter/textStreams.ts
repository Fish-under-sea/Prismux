import type { OrchestrationV2ConversationMessage } from "@prismux/core-contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Semaphore from "effect/Semaphore";
import type { AcpSessionContext } from "./identities.ts";
import type { AcpPlanning } from "./planning.ts";
import { ACP_TEXT_FLUSH_INTERVAL } from "./promptPolicy.ts";
import type { AcpServices } from "./services.ts";
import type { AcpSessionState } from "./sessionState.ts";
import type { ActiveTextSegment, ActiveTextStream, ActiveAcpTurn } from "./turnState.ts";

export const makeAcpStreams = Effect.fnUntraced(function* (
  services: AcpServices,
  sessionContext: AcpSessionContext,
  sessionState: AcpSessionState,
  planning: AcpPlanning,
) {
  const textStreamFor = (
    context: ActiveAcpTurn,
    kind: "user" | "assistant" | "reasoning",
  ): ActiveTextStream =>
    kind === "user" ? context.user : kind === "assistant" ? context.assistant : context.reasoning;

  const textEmissionPermit = yield* Semaphore.make(1);
  /**
   * Emits the stream's current segment. A `flushOf` call is a delayed
   * flush: it emits only while that segment is still current and has
   * unsent text. The permit keeps a flush from landing after the
   * segment's completed snapshot.
   */
  const emitTextSegment = Effect.fnUntraced(function* (
    context: ActiveAcpTurn,
    kind: "user" | "assistant" | "reasoning",
    completed: boolean,
    flushOf?: ActiveTextSegment,
  ) {
    const stream = textStreamFor(context, kind);
    const segment = stream.current;
    if (segment === null) return;
    if (flushOf !== undefined && (segment !== flushOf || !segment.dirty)) return;
    // The node carries no text, so it changes only when the segment
    // opens and when it completes.
    const emitsNode = completed || !segment.emitted;
    segment.emitted = true;
    segment.dirty = false;
    // Read the text in the same step that clears `dirty`. Chunks keep
    // appending while this emission yields; each one marks the segment
    // dirty again and reaches the next flush or the close.
    const text = segment.text;
    const now = yield* DateTime.now;
    const ordinal = yield* planning.resolveItemOrdinal(context, segment.nativeItemId);
    const nodeId = sessionContext.providerNodeId(segment.nativeItemId);
    const turnItemId = sessionContext.providerTurnItemId(segment.nativeItemId);
    const nativeItemRef = {
      driver: services.driver,
      nativeId: segment.nativeItemId,
      strength: "weak" as const,
    };
    if (kind !== "user" && emitsNode) {
      yield* sessionState.emitProviderEvent({
        type: "node.updated",
        driver: services.driver,
        node: {
          id: nodeId,
          threadId: context.input.threadId,
          runId: context.input.runId,
          parentNodeId: context.input.rootNodeId,
          rootNodeId: context.input.rootNodeId,
          kind: kind === "assistant" ? "assistant_message" : "reasoning",
          status: completed ? "completed" : "running",
          countsForRun: false,
          providerThreadId: context.input.providerThread.id,
          providerTurnId: context.providerTurnId,
          nativeItemRef,
          runtimeRequestId: null,
          checkpointScopeId: null,
          startedAt: segment.startedAt,
          completedAt: completed ? now : null,
        },
      });
    }
    if (kind !== "reasoning") {
      const messageId = sessionContext.providerMessageId(segment.nativeItemId);
      const messageNodeId = kind === "user" ? context.input.rootNodeId : nodeId;
      const message: OrchestrationV2ConversationMessage = {
        createdBy: kind === "user" ? "user" : "agent",
        creationSource: "provider",
        id: messageId,
        threadId: context.input.threadId,
        runId: context.input.runId,
        nodeId: messageNodeId,
        role: kind,
        text,
        attachments: [],
        streaming: !completed,
        createdAt: segment.startedAt,
        updatedAt: now,
      };
      yield* sessionState.emitProviderEvent({
        type: "message.updated",
        driver: services.driver,
        message,
      });
      yield* sessionState.emitProviderEvent(
        kind === "user"
          ? {
              type: "turn_item.updated",
              driver: services.driver,
              turnItem: {
                createdBy: "user",
                creationSource: "provider",
                id: turnItemId,
                threadId: context.input.threadId,
                runId: context.input.runId,
                nodeId: messageNodeId,
                providerThreadId: context.input.providerThread.id,
                providerTurnId: context.providerTurnId,
                nativeItemRef,
                parentItemId: null,
                ordinal,
                status: completed ? "completed" : "running",
                title: null,
                startedAt: segment.startedAt,
                completedAt: completed ? now : null,
                updatedAt: now,
                type: "user_message",
                messageId,
                inputIntent: "turn_start",
                text,
                attachments: [],
              },
            }
          : {
              type: "turn_item.updated",
              driver: services.driver,
              turnItem: {
                id: turnItemId,
                threadId: context.input.threadId,
                runId: context.input.runId,
                nodeId,
                providerThreadId: context.input.providerThread.id,
                providerTurnId: context.providerTurnId,
                nativeItemRef,
                parentItemId: null,
                ordinal,
                status: completed ? "completed" : "running",
                title: null,
                startedAt: segment.startedAt,
                completedAt: completed ? now : null,
                updatedAt: now,
                type: "assistant_message",
                messageId,
                text,
                streaming: !completed,
              },
            },
      );
      if (completed) yield* planning.rememberSnapshotMessage(message);
      return;
    }
    yield* sessionState.emitProviderEvent({
      type: "turn_item.updated",
      driver: services.driver,
      turnItem: {
        id: turnItemId,
        threadId: context.input.threadId,
        runId: context.input.runId,
        nodeId,
        providerThreadId: context.input.providerThread.id,
        providerTurnId: context.providerTurnId,
        nativeItemRef,
        parentItemId: null,
        ordinal,
        status: completed ? "completed" : "running",
        title: null,
        startedAt: segment.startedAt,
        completedAt: completed ? now : null,
        updatedAt: now,
        type: "reasoning",
        text,
        streaming: !completed,
      },
    });
  }, textEmissionPermit.withPermit);

  /**
   * Publishes a text change. A segment's first text emits at once so
   * live output starts immediately; later changes coalesce into one
   * snapshot per ACP_TEXT_FLUSH_INTERVAL. Closing the segment emits its
   * final text and makes a pending flush a no-op.
   */
  const publishTextSegment = Effect.fnUntraced(function* (
    context: ActiveAcpTurn,
    kind: "user" | "assistant" | "reasoning",
  ) {
    const segment = textStreamFor(context, kind).current;
    if (segment === null) return;
    if (!segment.emitted) return yield* emitTextSegment(context, kind, false);
    if (segment.dirty) return;
    segment.dirty = true;
    yield* emitTextSegment(context, kind, false, segment).pipe(
      Effect.delay(ACP_TEXT_FLUSH_INTERVAL),
      Effect.forkIn(sessionContext.sessionScope),
    );
  });

  const closeTextStream = Effect.fnUntraced(function* (
    context: ActiveAcpTurn,
    kind: "user" | "assistant" | "reasoning",
  ) {
    const stream = textStreamFor(context, kind);
    const segment = stream.current;
    if (segment === null) return;
    yield* emitTextSegment(context, kind, true);
    if (kind === "assistant" && segment.text.trim().length > 0) {
      context.completedAssistantTexts.push(segment.text);
    }
    if (segment.sourceMessageId !== null) {
      stream.closedNamedSegments.set(segment.sourceMessageId, segment);
    }
    stream.current = null;
  });

  const closeTextStreams = Effect.fnUntraced(function* (context: ActiveAcpTurn) {
    yield* closeTextStream(context, "user");
    yield* closeTextStream(context, "reasoning");
    yield* closeTextStream(context, "assistant");
  });

  const openTextSegment = Effect.fnUntraced(function* (
    context: ActiveAcpTurn,
    kind: "user" | "assistant" | "reasoning",
    sourceMessageId: string | null,
  ) {
    const stream = textStreamFor(context, kind);
    const closed =
      sourceMessageId === null ? undefined : stream.closedNamedSegments.get(sourceMessageId);
    // A new object, so a flush scheduled before the close stays a no-op.
    const segment: ActiveTextSegment =
      closed === undefined
        ? {
            nativeItemId:
              sourceMessageId === null
                ? `${context.nativeTurnId}:${kind}:${stream.nextSegment}`
                : `${context.nativeTurnId}:${kind}:message:${sourceMessageId}`,
            startedAt: yield* DateTime.now,
            sourceMessageId,
            text: "",
            emitted: false,
            dirty: false,
          }
        : { ...closed, emitted: false, dirty: false };
    if (closed === undefined) stream.nextSegment += 1;
    stream.current = segment;
    return segment;
  });

  const appendText = Effect.fnUntraced(function* (
    context: ActiveAcpTurn,
    kind: "user" | "assistant" | "reasoning",
    text: string,
    messageId?: string | null,
  ) {
    if (text.length === 0) return;
    for (const other of ["user", "reasoning", "assistant"] as const) {
      if (other !== kind) yield* closeTextStream(context, other);
    }
    const stream = textStreamFor(context, kind);
    const sourceMessageId = messageId || null;
    if (
      stream.current !== null &&
      sourceMessageId !== null &&
      stream.current.sourceMessageId !== null &&
      stream.current.sourceMessageId !== sourceMessageId
    ) {
      yield* closeTextStream(context, kind);
    }
    let segment = stream.current;
    if (segment === null) {
      segment = yield* openTextSegment(context, kind, sourceMessageId);
    } else if (segment.sourceMessageId === null && sourceMessageId !== null) {
      // Agents may omit the first messageId; retain projected identity until the first later id.
      segment.sourceMessageId = sourceMessageId;
    }
    segment.text += text;
    yield* publishTextSegment(context, kind);
  });

  const replaceText = Effect.fnUntraced(function* (
    context: ActiveAcpTurn,
    kind: "user" | "assistant" | "reasoning",
    text: string,
    messageId: string,
  ) {
    for (const other of ["user", "reasoning", "assistant"] as const) {
      if (other !== kind) yield* closeTextStream(context, other);
    }
    let segment = textStreamFor(context, kind).current;
    if (segment?.sourceMessageId !== messageId) {
      yield* closeTextStream(context, kind);
      segment = yield* openTextSegment(context, kind, messageId);
    }
    segment.text = text;
    yield* publishTextSegment(context, kind);
  });
  return { textEmissionPermit, closeTextStream, closeTextStreams, appendText, replaceText };
});
export type AcpStreams = Effect.Success<ReturnType<typeof makeAcpStreams>>;
