import type {
  ModelSelection,
  OrchestrationV2ProviderSession,
  OrchestrationV2ProviderThread,
  MessageId,
} from "@prismux/core-contracts";
import type * as ProviderAdapter from "@prismux/provider-core/server/ProviderAdapter";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Queue from "effect/Queue";
import * as NodeUtil from "node:util";
import {
  piRecordField as recordField,
  piRecordString as recordString,
  type PiRpcRecord,
} from "../rpc.ts";
import {
  MAX_EXTENSION_STATUSES,
  MAX_EXTENSION_STATUS_KEY_LENGTH,
  MAX_EXTENSION_STATUS_TEXT_LENGTH,
} from "./limits.ts";
import { PI_PROVIDER, PI_INHERIT_MODEL_SLUG } from "./services.ts";
import type { PiSession } from "./session.ts";
import type { ActivePiTurn, PiThreadState } from "./turnState.ts";

export function makePiUpdates(session: PiSession) {
  const emit = (event: ProviderAdapter.ProviderAdapterV2Event) =>
    Queue.offer(session.events, event).pipe(Effect.asVoid);

  const emitSteerStatus = (
    turn: ActivePiTurn,
    messageId: MessageId,
    status: "pending" | "completed" | "cancelled",
  ) =>
    emit({
      type: "steer.updated",
      driver: PI_PROVIDER,
      threadId: turn.turnInput.threadId,
      runId: turn.turnInput.runId,
      messageId,
      status,
    });

  const updateProviderSession =
    /* Provider events include streaming deltas; avoid a span for each update. */
    Effect.fnUntraced(function* (
      status: OrchestrationV2ProviderSession["status"],
      lastError: string | null = session.sessionEntity.lastError,
    ) {
      const updatedAt = yield* DateTime.now;
      session.sessionEntity = {
        ...session.sessionEntity,
        status,
        lastError,
        updatedAt,
        ...(status === "stopped" || session.runtimeRetired || session.unsolicitedActivityDetected
          ? { extensionStatuses: [] }
          : {}),
      };
      yield* emit({
        type: "provider_session.updated",
        driver: PI_PROVIDER,
        providerSession: session.sessionEntity,
      });
    });

  // Frequent notifications share the event pump's tracing boundary and outlive individual turns.
  const updateExtensionStatus = Effect.fnUntraced(function* (event: PiRpcRecord) {
    if (
      session.closed ||
      session.stopRequested ||
      session.runtimeRetired ||
      session.unsolicitedActivityDetected ||
      session.sessionEntity.status === "stopped"
    )
      return;
    const key = recordString(event, "statusKey");
    const rawText = recordField(event, "statusText");
    if (
      key === undefined ||
      key.trim().length === 0 ||
      key.length > MAX_EXTENSION_STATUS_KEY_LENGTH ||
      (rawText !== undefined && typeof rawText !== "string")
    )
      return;
    const text =
      typeof rawText === "string"
        ? NodeUtil.stripVTControlCharacters(rawText.slice(0, MAX_EXTENSION_STATUS_TEXT_LENGTH * 4))
            .replaceAll(/\p{Cc}/gu, " ")
            .trim()
            .slice(0, MAX_EXTENSION_STATUS_TEXT_LENGTH)
        : "";
    const statuses = session.sessionEntity.extensionStatuses ?? [];
    if (session.extensionStatusReset?.previous.some((status) => status.key === key)) {
      session.extensionStatusReset.touched.add(key);
    }
    const index = statuses.findIndex((status) => status.key === key);
    if (
      index < 0
        ? text.length === 0 || statuses.length >= MAX_EXTENSION_STATUSES
        : statuses[index]?.text === text
    )
      return;
    session.sessionEntity = {
      ...session.sessionEntity,
      extensionStatuses:
        text.length === 0
          ? statuses.filter((status) => status.key !== key)
          : index < 0
            ? [...statuses, { key, text }]
            : statuses.map((status) => (status.key === key ? { key, text } : status)),
    };
    yield* updateProviderSession(session.sessionEntity.status);
  });

  const clearExtensionStatuses = Effect.fn("PiAdapter.clearExtensionStatuses")(function* () {
    if (session.sessionEntity.extensionStatuses?.length === 0) return;
    session.sessionEntity = { ...session.sessionEntity, extensionStatuses: [] };
    yield* updateProviderSession(session.sessionEntity.status);
  });

  const updateProviderThread =
    /* Provider events include streaming deltas; avoid a span for each update. */
    Effect.fnUntraced(function* (
      state: PiThreadState,
      patch: Partial<OrchestrationV2ProviderThread>,
      retainedNativeTurnIds?: ReadonlyArray<string>,
    ) {
      const updatedAt = yield* DateTime.now;
      state.providerThread = { ...state.providerThread, ...patch, updatedAt };
      yield* emit({
        type: "provider_thread.updated",
        driver: PI_PROVIDER,
        providerThread: state.providerThread,
        ...(retainedNativeTurnIds === undefined ? {} : { retainedNativeTurnIds }),
      });
    });

  const itemOrdinal = (turn: ActivePiTurn, nativeItemId: string): number => {
    const existing = turn.itemOrdinals.get(nativeItemId);
    if (existing !== undefined) return existing;
    const ordinal = turn.nextItemOrdinal++;
    turn.itemOrdinals.set(nativeItemId, ordinal);
    return ordinal;
  };
  const getModelContextWindow = (selection: ModelSelection) => {
    if (selection.instanceId !== session.instanceId) return undefined;
    const slug =
      selection.model === PI_INHERIT_MODEL_SLUG
        ? session.baselineModel === null
          ? undefined
          : `${session.baselineModel.provider}/${session.baselineModel.modelId}`
        : selection.model;
    return slug === undefined ? undefined : session.modelContextWindows.get(slug);
  };

  return {
    getModelContextWindow,
    emit,
    emitSteerStatus,
    updateProviderSession,
    updateExtensionStatus,
    clearExtensionStatuses,
    updateProviderThread,
    itemOrdinal,
  };
}
export type PiUpdates = ReturnType<typeof makePiUpdates>;
