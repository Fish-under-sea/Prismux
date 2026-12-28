import { expect, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Scope from "effect/Scope";

import { shareQueuedRefresh } from "./shareQueuedRefresh.ts";

it.effect("后续批次失败只影响该批次，刷新期间新到的请求仍能获取更新", () =>
  Effect.gen(function* () {
    const first = yield* Deferred.make<number>();
    const second = yield* Deferred.make<number, string>();
    const started = yield* Deferred.make<void>();
    let calls = 0;
    const refresh = shareQueuedRefresh(yield* Effect.scope, () => {
      calls++;
      if (calls === 1) return Deferred.await(first);
      if (calls === 2) {
        return Deferred.succeed(started, undefined).pipe(Effect.andThen(Deferred.await(second)));
      }
      return Effect.succeed(calls);
    });
    const request = refresh("repo");
    const running = yield* request.pipe(Effect.forkScoped({ startImmediately: true }));
    const batch = yield* Effect.forEach(Array.from({ length: 64 }), () =>
      request.pipe(Effect.flip, Effect.forkScoped({ startImmediately: true })),
    );
    yield* Deferred.succeed(first, 1);
    expect(yield* Fiber.join(running)).toBe(1);
    yield* Deferred.await(started);
    const next = yield* request.pipe(Effect.forkScoped({ startImmediately: true }));
    yield* Deferred.fail(second, "读失败");
    for (const waiter of batch) expect(yield* Fiber.join(waiter)).toBe("读失败");
    expect(yield* Fiber.join(next)).toBe(3);
    expect(yield* request).toBe(4);
  }),
);

it.effect("服务关闭时释放正在执行和排队的等待者，关闭后请求也能退出", () =>
  Effect.gen(function* () {
    const scope = yield* Scope.make();
    const started = yield* Deferred.make<void>();
    const refresh = shareQueuedRefresh(scope, () =>
      Deferred.succeed(started, undefined).pipe(Effect.andThen(Effect.never)),
    );
    const running = yield* refresh("repo").pipe(Effect.forkScoped);
    yield* Deferred.await(started);
    const queued = yield* refresh("repo").pipe(Effect.forkScoped({ startImmediately: true }));
    yield* Scope.close(scope, Exit.void);
    expect(Exit.hasInterrupts(yield* Fiber.await(running))).toBe(true);
    expect(Exit.hasInterrupts(yield* Fiber.await(queued))).toBe(true);
    expect(Exit.hasInterrupts(yield* Effect.exit(refresh("repo")))).toBe(true);
  }),
);
