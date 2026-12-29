import type { ThreadId, RunId, NodeId } from "@prismux/core-contracts";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Scope from "effect/Scope";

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

  const nextReleaseGeneration = () => ++warmDelegateReleaseSeq;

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

  return {
    cancelWarmDelegateRelease,
    isRecoveringDelegates,
    nextReleaseGeneration,
    warmDelegateReleases,
    warmDelegateReleaseScope,
    inDelegateRecovery,
  };
});

export type DelegateTimers = Effect.Success<ReturnType<typeof makeDelegateTimers>>;
