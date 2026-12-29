import type {
  OrchestrationV2ThreadDetailSnapshot,
  OrchestrationV2ThreadProjection,
  OrchestrationV2ThreadStreamItem,
} from "@prismux/core-contracts";

import { omitLocalVisibleTurnItems } from "@prismux/core-shared/orchestrationV2BoundedSnapshot";
import { dedupeSnapshotBodies } from "@prismux/core-shared/orchestrationV2DedupedBodies";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Stream from "effect/Stream";
import { rpcInitialItems } from "../rpcInitialItems.js";

import {
  buildBoundedThreadProjection,
  type BoundedProjectionResult,
} from "./threadHistoryPaging.ts";
import {
  capProjectionCheckpointFilesForWire,
  projectThreadProjectionForWire,
} from "./WireProjection.ts";

export const THREAD_RESUME_MAX_REPLAY_EVENTS = 128;

export const THREAD_RESUME_MAX_REPLAY_ENCODED_BYTES = 1_048_576;

/** Decoded objects and temporary strings exceed stored JSON size, even before wire slimming. */
export const THREAD_RESUME_MAX_RAW_PAYLOAD_BYTES = 1_048_576;

export function isThreadReplayRawPayloadSafe(rawPayloadBytes: number): boolean {
  return rawPayloadBytes <= THREAD_RESUME_MAX_RAW_PAYLOAD_BYTES;
}

export function threadReplayEncodedBytes(
  items: ReadonlyArray<unknown>,
  limit: number = THREAD_RESUME_MAX_REPLAY_ENCODED_BYTES,
): number {
  let total = 0;
  for (const item of items) {
    const encoded = JSON.stringify(item);
    total += Buffer.byteLength(encoded ?? "", "utf8");
    if (total > limit) break;
  }
  return total;
}

type ThreadSnapshotStreamItem = Extract<
  OrchestrationV2ThreadStreamItem,
  { readonly kind: "snapshot" }
>;

/** 同一个只读事务先公布有界窗口，再完成摘要。取消订阅时一并中断剩余读取。 */
export function streamDeferredThreadSnapshot<E>(options: {
  readonly load: (
    onPending: (snapshot: OrchestrationV2ThreadDetailSnapshot) => Effect.Effect<void>,
  ) => Effect.Effect<OrchestrationV2ThreadDetailSnapshot, E>;
  readonly project: (snapshot: OrchestrationV2ThreadDetailSnapshot) => ThreadSnapshotStreamItem;
  readonly completionMarker: Stream.Stream<OrchestrationV2ThreadStreamItem>;
  readonly liveFrom: (sequence: number) => Stream.Stream<OrchestrationV2ThreadStreamItem, E>;
}) {
  return Stream.unwrap(
    Effect.gen(function* () {
      const first = yield* Deferred.make<ThreadSnapshotStreamItem, E>();
      const summary = yield* options
        .load((snapshot) =>
          Deferred.succeed(first, {
            ...options.project(snapshot),
            contextSummaryPending: true,
          }).pipe(Effect.asVoid),
        )
        .pipe(
          // 命中缓存时没有提前通知，首屏直接包含完整统计；未命中时不重复投影。
          Effect.tap((snapshot) =>
            Deferred.isDone(first).pipe(
              Effect.flatMap((done) =>
                done ? Effect.void : Deferred.succeed(first, options.project(snapshot)),
              ),
            ),
          ),
          Effect.tapCause((cause) => Deferred.failCause(first, cause)),
          Effect.map((snapshot) => ({
            kind: "context-summary" as const,
            snapshotSequence: snapshot.snapshotSequence,
            summary: snapshot.projection.contextBreakdownSummary ?? null,
          })),
          Effect.forkScoped,
        );
      const snapshot = yield* Deferred.await(first);
      const live = options.liveFrom(snapshot.snapshotSequence);
      return rpcInitialItems([snapshot]).pipe(
        Stream.concat(options.completionMarker),
        Stream.concat(
          snapshot.contextSummaryPending
            ? Stream.merge(live, Stream.fromEffect(Fiber.join(summary)))
            : live,
        ),
      );
    }),
  );
}

export function boundedSnapshotResponseFields(input: {
  readonly bounded: BoundedProjectionResult;
  readonly compactTurnItems: boolean;
  readonly dedupeBodies: boolean;
  readonly compactIds: boolean;
}) {
  const { bounded } = input;
  const capped = capProjectionCheckpointFilesForWire(bounded.projection);
  // Dedupe keeps shared items one object, which the compaction's identity check needs.
  const projection = input.dedupeBodies ? dedupeSnapshotBodies(capped) : capped;
  const compactProjection = input.compactTurnItems ? omitLocalVisibleTurnItems(projection) : null;
  return {
    projection: compactProjection ?? projection,
    historyCursor: bounded.historyCursor,
    hasMoreHistory: bounded.hasMoreHistory,
    latestLocalTurnOrdinal: bounded.latestLocalTurnOrdinal,
    ...(compactProjection === null ? {} : { turnItemsOmitLocalVisible: true as const }),
    ...(input.compactIds ? { idTable: true as const } : {}),
  };
}

export function buildBoundedThreadStreamSnapshot(input: {
  readonly snapshotSequence: number;
  readonly projection: OrchestrationV2ThreadProjection;
  readonly compactTurnItems?: boolean;
  readonly dedupeBodies?: boolean;
  readonly compactIds?: boolean;
}): ThreadSnapshotStreamItem {
  const bounded = buildBoundedThreadProjection({
    snapshotSequence: input.snapshotSequence,
    projection: projectThreadProjectionForWire(input.projection),
  });
  return {
    kind: "snapshot",
    snapshotSequence: input.snapshotSequence,
    ...boundedSnapshotResponseFields({
      bounded,
      compactTurnItems: input.compactTurnItems === true,
      dedupeBodies: input.dedupeBodies === true,
      compactIds: input.compactIds === true,
    }),
  };
}

export type ThreadResumePlan =
  | {
      readonly mode: "replay";
      readonly afterSequence: number;
      readonly throughSequence: number;
    }
  | { readonly mode: "snapshot" };

/** Bound event count and encoded bytes; replace excessive replay with one current snapshot. */
export function decideThreadResume(input: {
  readonly afterSequence: number;
  readonly highWater: number;
  readonly replayEventCount: number;
  readonly replayEncodedBytes: number;
}): ThreadResumePlan {
  if (
    input.afterSequence > input.highWater ||
    input.replayEventCount > THREAD_RESUME_MAX_REPLAY_EVENTS ||
    input.replayEncodedBytes > THREAD_RESUME_MAX_REPLAY_ENCODED_BYTES
  ) {
    return { mode: "snapshot" };
  }
  return {
    mode: "replay",
    afterSequence: input.afterSequence,
    throughSequence: input.highWater,
  };
}
