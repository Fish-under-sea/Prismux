import type { ThreadId, RunId, NodeId } from "@prismux/core-contracts";
import * as Cause from "effect/Cause";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Scope from "effect/Scope";

export interface WarmDelegateReleaseEntry {
  readonly resultRunId: RunId;
  readonly taskId: NodeId;
}

/** 计时器与恢复计数器随编排器实例创建。新一轮投递可以撤销旧计时器，恢复期间始终立即释放。 */
export const makeDelegateTimers = Effect.fnUntraced(function* () {
  const warmDelegateReleaseScope = yield* Scope.make("parallel");

  yield* Effect.addFinalizer(() => Scope.close(warmDelegateReleaseScope, Exit.void));

  const warmDelegateReleases = new Map<
    ThreadId,
    {
      readonly generation: number;
      readonly fiber: Fiber.Fiber<void, never>;
      readonly resultRunId: RunId;
      readonly taskId: NodeId;
    }
  >();

  let warmDelegateReleaseSeq = 0;

  let recoveringDelegatedTasks = 0;

  const isRecoveringDelegates = () => recoveringDelegatedTasks > 0;

  const inDelegateRecovery = <A, E, R>(recover: Effect.Effect<A, E, R>) =>
    Effect.acquireUseRelease(
      Effect.sync(() => {
        recoveringDelegatedTasks += 1;
      }),
      () => recover,
      () =>
        Effect.sync(() => {
          recoveringDelegatedTasks = Math.max(0, recoveringDelegatedTasks - 1);
        }),
    );

  const cancelWarmDelegateRelease = Effect.fn("Orchestrator.cancelWarmDelegateRelease")(function* (
    childThreadId: ThreadId,
  ) {
    const existing = warmDelegateReleases.get(childThreadId);
    if (existing === undefined) return;
    warmDelegateReleases.delete(childThreadId);
    yield* Fiber.interrupt(existing.fiber).pipe(Effect.ignore);
  });

  const scheduleWarmDelegateRelease = Effect.fn("Orchestrator.scheduleWarmDelegateRelease")(
    function* (
      childThreadId: ThreadId,
      ttlMs: number,
      metadata: WarmDelegateReleaseEntry,
      onExpire: Effect.Effect<void, never>,
    ) {
      const generation = ++warmDelegateReleaseSeq;
      const registered = yield* Deferred.make<void>();
      yield* Effect.uninterruptible(
        Effect.gen(function* () {
          const fiber = yield* Deferred.await(registered).pipe(
            Effect.andThen(Effect.sleep(Duration.millis(ttlMs))),
            Effect.andThen(
              Effect.suspend(() => {
                if (warmDelegateReleases.get(childThreadId)?.generation !== generation) {
                  return Effect.void;
                }
                warmDelegateReleases.delete(childThreadId);
                return onExpire;
              }),
            ),
            Effect.catchCause((cause) =>
              Cause.hasInterruptsOnly(cause)
                ? Effect.void
                : Effect.logWarning("Failed to release expired warm delegate session", {
                    childThreadId,
                    cause,
                  }),
            ),
            Effect.forkIn(warmDelegateReleaseScope),
          );
          warmDelegateReleases.set(childThreadId, {
            generation,
            fiber,
            resultRunId: metadata.resultRunId,
            taskId: metadata.taskId,
          });
          yield* Deferred.succeed(registered, undefined);
        }),
      );
    },
  );

  const flushWarmDelegateReleases = Effect.fn("Orchestrator.flushWarmDelegateReleases")(function* (
    onFlush: (
      childThreadId: ThreadId,
      entry: WarmDelegateReleaseEntry,
    ) => Effect.Effect<void, never>,
  ) {
    const entries = [...warmDelegateReleases.entries()];
    for (const [childThreadId, entry] of entries) {
      if (warmDelegateReleases.get(childThreadId)?.generation === entry.generation) {
        warmDelegateReleases.delete(childThreadId);
      }
      yield* Fiber.interrupt(entry.fiber).pipe(Effect.ignore);
      yield* onFlush(childThreadId, {
        resultRunId: entry.resultRunId,
        taskId: entry.taskId,
      });
    }
  });

  return {
    cancelWarmDelegateRelease,
    isRecoveringDelegates,
    scheduleWarmDelegateRelease,
    flushWarmDelegateReleases,
    inDelegateRecovery,
  };
});

export type DelegateTimers = Effect.Success<ReturnType<typeof makeDelegateTimers>>;
