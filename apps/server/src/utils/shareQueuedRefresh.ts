import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import type * as Scope from "effect/Scope";

/** 同一键下，刷新期间到达的请求共享下一轮，避免漏掉本轮开始后的改动。 */
export function shareQueuedRefresh<A, E>(
  scope: Scope.Scope,
  refresh: (key: string) => Effect.Effect<A, E>,
) {
  type Batch = Deferred.Deferred<A, E>;
  type Queue = { current: Batch; next?: Batch };
  const queues = new Map<string, Queue>();

  const drain = Effect.fnUntraced(function* (key: string, queue: Queue) {
    while (true) {
      yield* Deferred.into(
        Effect.suspend(() => refresh(key)),
        queue.current,
      );
      if (!queue.next) {
        queues.delete(key);
        return;
      }
      queue.current = queue.next;
      delete queue.next;
    }
  });

  return (key: string) =>
    Effect.uninterruptibleMask((restore) =>
      Effect.gen(function* () {
        const existing = queues.get(key);
        if (existing) {
          existing.next ??= Deferred.makeUnsafe<A, E>();
          return yield* restore(Deferred.await(existing.next));
        }
        // 注册和启动必须一起完成。工作由服务持有，取消某个等待者不会中止其他请求。
        const first = Deferred.makeUnsafe<A, E>();
        const queue: Queue = { current: first };
        queues.set(key, queue);
        const worker = yield* Effect.forkIn(drain(key, queue), scope);
        worker.addObserver((exit) => {
          // 作用域可能在工作开始前或两轮之间关闭，两个批次都要解除等待。
          if (Exit.isFailure(exit)) {
            if (queues.get(key) === queue) queues.delete(key);
            const failed = Effect.failCause(exit.cause);
            Deferred.doneUnsafe(queue.current, failed);
            if (queue.next) Deferred.doneUnsafe(queue.next, failed);
          }
        });
        return yield* restore(Deferred.await(first));
      }),
    );
}
