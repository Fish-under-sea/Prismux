import { makeStoredThreadSnapshotEncoder, Persistence } from "@prismux/client-runtime/platform";
import { EnvironmentQueryStore } from "@prismux/client-runtime/state/query-persistence";
import { EnvironmentId } from "@prismux/core-contracts";
import { describe, expect, it } from "@effect/vitest";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Random from "effect/Random";
import { TestClock } from "effect/testing";
import { vi } from "vite-plus/test";

import { assistantItem, projectionOf, threadWithHistory } from "../../test/fakeEnvironment.js";
import * as ConnectionStorage from "./storage";

// 同源下其他测试也会写入会话。用单独数据库避免真实时间戳的记录占用测试时钟下的配额。
const testDatabaseName = Random.nextIntBetween(0, 0x7fffffff).pipe(
  Effect.map((suffix) => `thread-cache-${suffix}`),
);
function redirectThreadDatabase(dbName: string) {
  const open = indexedDB.open.bind(indexedDB);
  return vi
    .spyOn(indexedDB, "open")
    .mockImplementation((name, version) =>
      open(name === "prismux:connection-runtime" ? dbName : name, version),
    );
}

it.effect("从版本 5 升级时只读取旧字符串，保留原快照，按覆盖后的更新时间判断过期", () =>
  Effect.gen(function* () {
    const environmentId = EnvironmentId.make("legacy:env");
    const legacy = projectionOf(threadWithHistory("old:thread", 1));
    const recent = projectionOf(threadWithHistory("recent", 1));
    const encode = makeStoredThreadSnapshotEncoder({ format: "full", yieldToHost: Effect.void });
    const serialized = (projection: typeof legacy) =>
      encode({
        environmentId,
        threadId: projection.thread.id,
        snapshot: { projection, snapshotSequence: 1 },
      }).pipe(Effect.map(Option.getOrThrow));
    const before = yield* serialized(legacy);
    const current = yield* serialized(recent);
    const dbName = yield* testDatabaseName;
    const recentKey = `${environmentId}:${recent.thread.id}`;
    yield* Effect.promise(
      () =>
        new Promise<void>((resolve, reject) => {
          const request = indexedDB.open(dbName, 5);
          request.onupgradeneeded = () => {
            const store = request.result.createObjectStore("thread");
            store.put(before, `${environmentId}:${legacy.thread.id}`);
            store.put(
              {
                environmentId,
                threadId: recent.thread.id,
                payload: current,
                lastAccessedAt: 1,
                updatedAt: 1,
                bytes: current.length,
              },
              recentKey,
            );
          };
          request.onerror = () => reject(request.error);
          request.onsuccess = () => {
            request.result.close();
            resolve();
          };
        }),
    );
    using redirect = redirectThreadDatabase(dbName);
    using reads = vi.spyOn(IDBObjectStore.prototype, "get");
    yield* TestClock.setTime(1_000);
    yield* Effect.gen(function* () {
      const cache = yield* Persistence.EnvironmentCacheStore;
      expect(
        Option.getOrThrow(yield* cache.loadThread(environmentId, legacy.thread.id))
          .snapshotSequence,
      ).toBe(1);
      expect(redirect).toHaveBeenCalledWith("prismux:connection-runtime", 6);
      expect(reads).not.toHaveBeenCalledWith(recentKey);
      yield* TestClock.adjust("1 second");
      yield* cache.saveThread(environmentId, { projection: recent, snapshotSequence: 2 });
      expect(
        Option.getOrThrow(yield* cache.loadThread(environmentId, recent.thread.id))
          .snapshotSequence,
      ).toBe(2);
      yield* TestClock.adjust("4 seconds");
      expect(Option.isNone(yield* cache.loadThread(environmentId, legacy.thread.id))).toBe(true);
      expect(Option.isSome(yield* cache.loadThread(environmentId, recent.thread.id))).toBe(true);
    }).pipe(
      Effect.provide(
        ConnectionStorage.makeLayer({ threadLimits: { maxRows: 2, maxAgeMs: 4_500 } }),
      ),
    );
  }),
);

it.effect("裁剪会话缓存不读取其他会话的正文，保留最近访问记录", () =>
  Effect.gen(function* () {
    using redirect = redirectThreadDatabase(yield* testDatabaseName);
    const environmentId = EnvironmentId.make("bounded-thread");
    const cache = yield* Persistence.EnvironmentCacheStore;
    const snapshots = Array.from({ length: 17 }, (_, index) => {
      const thread = threadWithHistory(`history-${index}`, 1);
      const items = [
        assistantItem(thread.id, thread.runs[0]!.id, "reply", 0, "x".repeat(1920 * 1024)),
      ];
      return {
        projection: projectionOf({ ...thread, items }),
        snapshotSequence: index + 1,
        historyCursor: null,
        hasMoreHistory: false,
      };
    });
    const id = (index: number) => snapshots[index]!.projection.thread.id;
    for (const snapshot of snapshots.slice(0, -1)) {
      yield* cache.saveThread(environmentId, snapshot);
      yield* TestClock.adjust("1 second");
    }
    expect(redirect).toHaveBeenCalledWith("prismux:connection-runtime", 6);
    expect(Option.isSome(yield* cache.loadThread(environmentId, id(0)))).toBe(true);
    yield* TestClock.adjust("1 second");
    using reads = vi.spyOn(IDBCursorWithValue.prototype, "value", "get");
    yield* cache.saveThread(environmentId, snapshots.at(-1)!);
    expect(Option.isSome(yield* cache.loadThread(environmentId, id(0)))).toBe(true);
    expect(Option.isNone(yield* cache.loadThread(environmentId, id(1)))).toBe(true);
    expect(reads).not.toHaveBeenCalled();
  }).pipe(Effect.provide(ConnectionStorage.makeLayer({ threadLimits: { maxRows: 16 } }))),
);

describe("IndexedDB query cache", () => {
  it.effect("round trips per environment and clears with the environment", () =>
    Effect.gen(function* () {
      const store = (yield* EnvironmentQueryStore)!;
      const first = EnvironmentId.make("query-first");
      yield* store.save(first, "pr", "cached");
      expect(yield* store.load(first, "pr")).toEqual(Option.some("cached"));
      expect(yield* store.load(EnvironmentId.make("query-second"), "pr")).toEqual(Option.none());
      yield* (yield* Persistence.EnvironmentCacheStore).clear(first);
      expect(yield* store.load(first, "pr")).toEqual(Option.none());
    }).pipe(Effect.provide(ConnectionStorage.layer)),
  );

  it.effect("two tabs' bursts of saves end within 256 rows and 32 MiB", () =>
    Effect.gen(function* () {
      const openTab = Layer.build(Layer.fresh(ConnectionStorage.layer)).pipe(
        Effect.map((context) => Context.get(context, EnvironmentQueryStore)!),
      );
      const tabs = [yield* openTab, yield* openTab];
      const environmentId = EnvironmentId.make("query-bounded");
      const saveAll = (keys: ReadonlyArray<string>, payload: (key: string) => string) =>
        Effect.forEach(keys, (key, index) =>
          tabs[index % 2]!.save(environmentId, key, payload(key)).pipe(
            Effect.andThen(TestClock.adjust("1 millis")),
          ),
        );
      const loadAll = (keys: ReadonlyArray<string>) =>
        Effect.forEach(keys, (key) => tabs[0]!.load(environmentId, key)).pipe(
          Effect.map((loaded) => loaded.filter(Option.isSome).map((stored) => stored.value)),
        );

      const rows = Array.from({ length: 300 }, (_, index) => `row-${index}`);
      yield* saveAll(rows, (key) => key);
      const keptRows = yield* loadAll(rows);
      expect(keptRows.length).toBeLessThanOrEqual(256);
      expect(keptRows).not.toContain("row-0");
      expect(keptRows).toContain("row-299");

      const answer = "x".repeat(4 * 1024 * 1024);
      const large = Array.from({ length: 9 }, (_, index) => `large-${index}`);
      yield* saveAll(large, () => answer);
      const keptBytes = (yield* loadAll([...rows, ...large])).reduce(
        (total, payload) => total + payload.length,
        0,
      );
      expect(keptBytes).toBeLessThanOrEqual(32 * 1024 * 1024);
      expect(yield* tabs[1]!.load(environmentId, "large-8")).toEqual(Option.some(answer));
    }),
  );

  it.effect("drops the older copy when an answer grows too large to keep", () =>
    Effect.gen(function* () {
      const store = (yield* EnvironmentQueryStore)!;
      const environmentId = EnvironmentId.make("query-oversize");
      yield* store.save(environmentId, "diff", "small");
      yield* store.save(environmentId, "diff", "x".repeat(4 * 1024 * 1024 + 1));
      expect(yield* store.load(environmentId, "diff")).toEqual(Option.none());
    }).pipe(Effect.provide(ConnectionStorage.layer)),
  );
});
