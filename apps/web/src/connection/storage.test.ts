import {
  BearerConnectionCredential,
  ConnectionTransientError,
  CredentialStore,
  PrimaryConnectionTarget,
} from "@prismux/client-runtime/connection";
import {
  EnvironmentId,
  ProjectId,
  ProviderInstanceId,
  ThreadId,
  TurnItemId,
  type OrchestrationV2ThreadDetailSnapshot,
  type OrchestrationV2ThreadProjection,
  type VcsListRefsResult,
} from "@prismux/core-contracts";
import {
  ConnectionCatalogDocument,
  makeStoredThreadSnapshotEncoder,
  Persistence,
} from "@prismux/client-runtime/platform";
import { EnvironmentQueryStore } from "@prismux/client-runtime/state/query-persistence";
import { describe, expect, it } from "@effect/vitest";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Deferred from "effect/Deferred";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { TestClock } from "effect/testing";
import { afterEach, vi } from "vite-plus/test";

import * as ManagedRelayLayer from "../cloud/managedRelayLayer";
import * as ConnectionStorage from "./storage";

const emptyCatalog = {
  schemaVersion: 1,
  targets: [],
  profiles: [],
  credentials: [],
  remoteDpopTokens: [],
  disabledEnvironmentIds: [],
} as const;
const decodeCatalog = Schema.decodeUnknownSync(Schema.fromJsonString(ConnectionCatalogDocument));
const encodeCatalog = Schema.encodeSync(Schema.fromJsonString(ConnectionCatalogDocument));

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("ConnectionStorage.makeCatalogStore", () => {
  it.effect("quarantines malformed catalogs and starts from an empty document", () =>
    Effect.gen(function* () {
      const writes: string[] = [];
      const quarantined: string[] = [];
      const store = yield* ConnectionStorage.makeCatalogStore({
        read: Effect.succeed("{not-json"),
        write: (raw) => Effect.sync(() => writes.push(raw)),
        quarantine: (raw) => Effect.sync(() => quarantined.push(raw)),
      });

      expect(yield* store.read).toEqual(emptyCatalog);
      expect(quarantined).toEqual(["{not-json"]);
      expect(writes).toHaveLength(1);
      expect(decodeCatalog(writes[0]!)).toEqual(emptyCatalog);
    }),
  );

  it.effect("does not hide catalog read failures", () =>
    Effect.gen(function* () {
      const failure = new ConnectionTransientError({
        reason: "remote-unavailable",
        detail: "permission denied",
      });
      const store = yield* ConnectionStorage.makeCatalogStore({
        read: Effect.fail(failure),
        write: () => Effect.void,
      });

      expect(yield* Effect.flip(store.read)).toBe(failure);
    }),
  );
});

const fixedHandle = (database: IDBDatabase) => ({
  get: Effect.succeed(database),
  invalidate: () => Effect.void,
});

describe("ConnectionStorage.makeCatalogBackend", () => {
  it.effect("fails IndexedDB writes whose commit aborts", () =>
    Effect.gen(function* () {
      vi.stubGlobal("window", {});
      const transaction = Object.assign(new EventTarget(), {
        error: null as DOMException | null,
        objectStore: () => ({
          put: () => {
            // A failed commit aborts the transaction without an "error" event.
            queueMicrotask(() => {
              transaction.error = new DOMException("Quota exceeded", "QuotaExceededError");
              transaction.dispatchEvent(new Event("abort"));
            });
          },
        }),
      });
      const backend = ConnectionStorage.makeCatalogBackend(
        fixedHandle({ transaction: () => transaction } as unknown as IDBDatabase),
      );

      const error = yield* backend.write("{}").pipe(Effect.flip);

      expect(error.message).toContain("QuotaExceededError");
    }),
  );
});

describe("IndexedDB connection recovery", () => {
  it.effect("reopens after a forced close and finalizes the current connection", () =>
    Effect.gen(function* () {
      vi.stubGlobal("window", {});
      const makeDatabase = () =>
        Object.assign(new EventTarget(), {
          close: vi.fn(),
          transaction: () => ({
            objectStore: () => ({
              get: () => {
                const request = Object.assign(new EventTarget(), {
                  result: undefined,
                  error: null,
                });
                queueMicrotask(() => request.dispatchEvent(new Event("success")));
                return request;
              },
            }),
          }),
        }) as unknown as IDBDatabase;
      const first = makeDatabase();
      const second = makeDatabase();
      const databases = [first, second];
      let openCount = 0;
      const open = vi.fn(() => {
        const request = Object.assign(new EventTarget(), {
          result: databases[openCount++],
          error: null,
        });
        queueMicrotask(() => request.dispatchEvent(new Event("success")));
        return request;
      });
      vi.stubGlobal("indexedDB", { open });

      yield* Effect.gen(function* () {
        const cache = yield* Persistence.EnvironmentCacheStore;
        const environmentId = EnvironmentId.make("env");
        const threadId = ThreadId.make("thread");
        expect(Option.isNone(yield* cache.loadThread(environmentId, threadId))).toBe(true);
        expect(open).toHaveBeenCalledTimes(1);

        first.dispatchEvent(new Event("close"));
        const recovered = yield* Effect.all(
          [cache.loadThread(environmentId, threadId), cache.loadThread(environmentId, threadId)],
          { concurrency: 2 },
        );
        expect(recovered.every(Option.isNone)).toBe(true);
        expect(open).toHaveBeenCalledTimes(2);
      }).pipe(Effect.provide(ConnectionStorage.layer));

      expect(first.close).not.toHaveBeenCalled();
      expect(second.close).toHaveBeenCalledOnce();
    }),
  );
});

describe("IndexedDB connection closed without a close event", () => {
  it.effect("reopens and retries the failing operation once", () =>
    Effect.gen(function* () {
      vi.stubGlobal("window", {});
      const closing = Object.assign(new EventTarget(), {
        close: vi.fn(),
        transaction: () => {
          // Chromium force-closed this connection; this tab never saw "close".
          throw new DOMException("The database connection is closing.", "InvalidStateError");
        },
      }) as unknown as IDBDatabase;
      const fresh = Object.assign(new EventTarget(), {
        close: vi.fn(),
        transaction: () => ({
          objectStore: () => ({
            get: () => {
              const request = Object.assign(new EventTarget(), { result: undefined, error: null });
              queueMicrotask(() => request.dispatchEvent(new Event("success")));
              return request;
            },
          }),
        }),
      }) as unknown as IDBDatabase;
      const databases = [closing, fresh];
      let openCount = 0;
      const open = vi.fn(() => {
        const request = Object.assign(new EventTarget(), {
          result: databases[openCount++],
          error: null,
        });
        queueMicrotask(() => request.dispatchEvent(new Event("success")));
        return request;
      });
      vi.stubGlobal("indexedDB", { open });

      yield* Effect.gen(function* () {
        const cache = yield* Persistence.EnvironmentCacheStore;
        const loaded = yield* cache.loadThread(EnvironmentId.make("env"), ThreadId.make("thread"));
        expect(Option.isNone(loaded)).toBe(true);
        expect(open).toHaveBeenCalledTimes(2);
      }).pipe(Effect.provide(ConnectionStorage.layer));
    }),
  );
});

describe("browser GitHub routing permissions", () => {
  it.effect("revokes across runtimes before storage events and resists stale catalog writes", () =>
    Effect.gen(function* () {
      const values = new Map<string, string>();
      const localStorage: Storage = {
        get length() {
          return values.size;
        },
        key: (index) => [...values.keys()][index] ?? null,
        getItem: (key) => values.get(key) ?? null,
        setItem: (key, value) => {
          values.set(key, value);
        },
        removeItem: (key) => {
          values.delete(key);
        },
        clear: () => {
          values.clear();
        },
      };
      const firstBrowser = Object.assign(new EventTarget(), { localStorage });
      const secondBrowser = Object.assign(new EventTarget(), { localStorage });
      const first = ConnectionStorage.makeBrowserPullRequestRoutingPermissions(firstBrowser);
      const second = ConnectionStorage.makeBrowserPullRequestRoutingPermissions(secondBrowser);
      const entry = {
        target: new PrimaryConnectionTarget({
          environmentId: EnvironmentId.make("first"),
          label: "First",
          httpBaseUrl: "http://localhost:3000",
          wsBaseUrl: "ws://localhost:3000",
        }),
        profile: Option.none(),
        enabled: true,
      };
      const other = {
        ...entry,
        target: new PrimaryConnectionTarget({
          ...entry.target,
          environmentId: EnvironmentId.make("second"),
        }),
      };
      expect(yield* first.get(entry)).toBe("off");
      yield* first.set(entry, "read-write");
      expect(yield* second.get(entry)).toBe("read-write");
      const oldPermissions = Option.getOrThrow(yield* Stream.runHead(first.changes));
      const staleCatalog = yield* ConnectionStorage.makeCatalogStore({
        read: Effect.succeed(
          encodeCatalog({ ...emptyCatalog, githubRoutingPermissions: oldPermissions }),
        ),
        write: () => Effect.void,
      });
      yield* staleCatalog.read;
      const listening = yield* Deferred.make<void>();
      const revoked = yield* Deferred.make<void>();
      yield* second.changes.pipe(
        Stream.runForEach((permissions) =>
          Deferred.succeed(permissions.length > 0 ? listening : revoked, undefined),
        ),
        Effect.forkChild,
      );
      yield* Deferred.await(listening);

      yield* first.set(entry, "off");
      expect(yield* second.get(entry)).toBe("off");
      secondBrowser.dispatchEvent(Object.assign(new Event("storage"), { key: null }));
      yield* Deferred.await(revoked);
      yield* second.set(other, "read");
      yield* staleCatalog.update((document) => ({ ...document, accountId: "updated" }));
      expect(yield* second.get(entry)).toBe("off");
      expect(yield* first.get(other)).toBe("read");
      expect(
        yield* ConnectionStorage.makeBrowserPullRequestRoutingPermissions(firstBrowser).get(entry),
      ).toBe("off");

      yield* first.set(entry, "read-write");
      yield* second.forget(entry.target.environmentId);
      expect(yield* first.get(entry)).toBe("off");
      expect(yield* first.get(other)).toBe("read");
      vi.spyOn(localStorage, "setItem").mockImplementation(() => {
        throw new Error("Storage unavailable");
      });
      expect(yield* first.set(entry, "read-write").pipe(Effect.flip)).toBeInstanceOf(
        ConnectionTransientError,
      );
      expect(yield* second.get(entry)).toBe("off");
    }),
  );
});

function createInMemoryIndexedDb() {
  const storesByDb = new Map<string, Map<string, Map<IDBValidKey, unknown>>>();
  const runtimeStores = new Map<string, Map<IDBValidKey, unknown>>([
    ["catalog", new Map()],
    ["shell", new Map()],
    ["thread", new Map()],
    ["server-config", new Map()],
    ["vcs-refs", new Map()],
    ["query", new Map()],
  ]);
  storesByDb.set("prismux:connection-runtime", runtimeStores);

  const inRange = (key: IDBValidKey, range?: IDBKeyRange | null): boolean => {
    if (!range) return true;
    const strKey = String(key);
    const lower = range.lower !== undefined ? String(range.lower) : null;
    const upper = range.upper !== undefined ? String(range.upper) : null;
    if (lower !== null && (range.lowerOpen ? strKey <= lower : strKey < lower)) return false;
    if (upper !== null && (range.upperOpen ? strKey >= upper : strKey > upper)) return false;
    return true;
  };

  const makeDb = (stores: Map<string, Map<IDBValidKey, unknown>>) =>
    Object.assign(new EventTarget(), {
      objectStoreNames: {
        contains: (name: string) => stores.has(name),
        [Symbol.iterator]: () => stores.keys(),
      },
      createObjectStore: (name: string) => {
        if (!stores.has(name)) stores.set(name, new Map());
        return { createIndex: () => ({}) };
      },
      deleteObjectStore: (name: string) => {
        stores.delete(name);
      },
      close: vi.fn(),
      transaction: (storeName: string) => {
        if (!stores.has(storeName)) stores.set(storeName, new Map());
        const map = stores.get(storeName)!;
        let pendingOps = 0;
        let settled = false;
        const tx = Object.assign(new EventTarget(), {
          error: null as DOMException | null,
          objectStore: () => {
            const track = <T>(result: T): IDBRequest<T> => {
              pendingOps += 1;
              const request = Object.assign(new EventTarget(), {
                result: undefined as unknown as T,
                error: null as DOMException | null,
              });
              queueMicrotask(() => {
                request.result = result;
                request.dispatchEvent(new Event("success"));
                pendingOps -= 1;
                scheduleCheckDone();
              });
              return request as unknown as IDBRequest<T>;
            };
            const openCursor = (range?: IDBKeyRange | null, boundsOnly = false) => {
              const entries = [...map.entries()].filter(([k]) => inRange(k, range));
              let index = 0;
              pendingOps += 1;
              const request = Object.assign(new EventTarget(), {
                result: null as unknown,
                error: null as DOMException | null,
              });
              const advance = () => {
                queueMicrotask(() => {
                  if (index >= entries.length) {
                    request.result = null;
                    request.dispatchEvent(new Event("success"));
                    pendingOps -= 1;
                    scheduleCheckDone();
                    return;
                  }
                  const [key, value] = entries[index]!;
                  index += 1;
                  const envelope = value as {
                    lastAccessedAt: number;
                    updatedAt: number;
                    bytes: number;
                  };
                  request.result = {
                    key: boundsOnly
                      ? [envelope.lastAccessedAt, envelope.updatedAt, envelope.bytes]
                      : key,
                    primaryKey: key,
                    value: boundsOnly ? undefined : value,
                    delete: () => {
                      map.delete(key);
                    },
                    continue: advance,
                  };
                  request.dispatchEvent(new Event("success"));
                });
              };
              advance();
              return request;
            };
            return {
              get: (key: IDBValidKey) => track(map.get(key)),
              put: (value: unknown, key: IDBValidKey) => {
                map.set(key, value);
                return track(key);
              },
              delete: (key: IDBValidKey) => {
                map.delete(key);
                return track(undefined);
              },
              getAll: () => track([...map.values()]),
              index: () => ({
                openKeyCursor: () => {
                  if (storeName === "thread") return openCursor(null, true);
                  pendingOps += 1;
                  const request = Object.assign(new EventTarget(), { result: null, error: null });
                  queueMicrotask(() => {
                    request.dispatchEvent(new Event("success"));
                    pendingOps -= 1;
                    scheduleCheckDone();
                  });
                  return request;
                },
              }),
              openCursor,
            };
          },
        });
        const scheduleCheckDone = () => {
          queueMicrotask(() => {
            if (settled || pendingOps > 0) return;
            settled = true;
            tx.dispatchEvent(new Event("complete"));
          });
        };
        scheduleCheckDone();
        return tx;
      },
    });

  const open = vi.fn((dbName: string) => {
    let stores = storesByDb.get(dbName);
    const needsUpgrade = !stores;
    if (!stores) {
      stores = new Map();
      storesByDb.set(dbName, stores);
    }
    const db = makeDb(stores);
    const request = Object.assign(new EventTarget(), { result: db, error: null });
    queueMicrotask(() => {
      if (needsUpgrade) {
        request.dispatchEvent(new Event("upgradeneeded"));
      }
      request.dispatchEvent(new Event("success"));
    });
    return request;
  });

  return { stores: runtimeStores, open };
}

function makeThreadSnapshot(
  threadId: ThreadId,
  messagePayload = "hello",
): OrchestrationV2ThreadDetailSnapshot {
  const now = DateTime.makeUnsafe("2026-06-01T00:00:00.000Z");
  const item = {
    id: TurnItemId.make(`item-${threadId}`),
    threadId,
    runId: null,
    nodeId: null,
    providerThreadId: null,
    providerTurnId: null,
    nativeItemRef: null,
    parentItemId: null,
    ordinal: 0,
    status: "completed" as const,
    title: null,
    startedAt: now,
    completedAt: now,
    updatedAt: now,
    type: "system_notice" as const,
    message: messagePayload,
  };
  const providerInstanceId = ProviderInstanceId.make("codex");
  const projection: OrchestrationV2ThreadProjection = {
    thread: {
      id: threadId,
      projectId: ProjectId.make("project-1"),
      title: `Thread ${threadId}`,
      providerInstanceId,
      modelSelection: {
        instanceId: providerInstanceId,
        model: "gpt-5.4",
      },
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
      activeProviderThreadId: null,
      lineage: { rootThreadId: threadId, parentThreadId: null, relationshipToParent: null },
      forkedFrom: null,
      createdBy: "user",
      creationSource: "web",
      createdAt: now,
      updatedAt: now,
      archivedAt: null,
      settledOverride: null,
      settledAt: null,
      lastVisitedAt: null,
      deletedAt: null,
    },
    runs: [],
    attempts: [],
    nodes: [],
    subagents: [],
    providerSessions: [],
    providerThreads: [],
    providerTurns: [],
    runtimeRequests: [],
    messages: [],
    plans: [],
    turnItems: [item],
    checkpointScopes: [],
    checkpoints: [],
    contextHandoffs: [],
    contextTransfers: [],
    visibleTurnItems: [
      {
        position: 0,
        visibility: "local",
        sourceThreadId: threadId,
        sourceItemId: item.id,
        item,
      },
    ],
    updatedAt: now,
  };
  return {
    snapshotSequence: 1,
    projection,
    historyCursor: null,
    hasMoreHistory: false,
  };
}

describe("IndexedDB cache governance, self-healing, multi-env isolation and browser security", () => {
  it.effect.each(["正常", "损坏", "清理"] as const)(
    "旧快照解码中途其他标签写入或清理后，保留最新记录（%s）",
    (scenario) =>
      Effect.gen(function* () {
        const idb = createInMemoryIndexedDb();
        vi.stubGlobal("window", {});
        vi.stubGlobal("indexedDB", { open: idb.open });
        const environmentId = EnvironmentId.make("env-race");
        const threadId = ThreadId.make("thread-race");
        const key = `${environmentId}:${threadId}`;
        const store = idb.stores.get("thread")!;
        const old = makeThreadSnapshot(threadId, "old");
        const turnItems = Array.from({ length: 300 }, (_, ordinal) => ({
          ...old.projection.turnItems[0]!,
          ordinal,
          id: TurnItemId.make(`row-${ordinal}`),
        }));
        const encoded = Option.getOrThrow(
          yield* makeStoredThreadSnapshotEncoder({ format: "full", yieldToHost: Effect.void })({
            environmentId,
            threadId,
            snapshot: { ...old, projection: { ...old.projection, turnItems } },
          }),
        );
        const payload =
          scenario === "损坏" ? encoded.replace('"message":"old"', '"message":false') : encoded;
        yield* Effect.gen(function* () {
          const cache = yield* Persistence.EnvironmentCacheStore;
          const replacement = { ...makeThreadSnapshot(threadId, "new"), snapshotSequence: 2 };
          yield* cache.saveThread(environmentId, replacement);
          const latest = store.get(key);
          store.set(key, {
            environmentId,
            threadId,
            payload,
            bytes: payload.length,
            updatedAt: 0,
            lastAccessedAt: 0,
          });
          yield* TestClock.adjust("1 second");
          // 第一次解码让出主线程时，模拟另一标签的事务刚好提交。
          let committed = false;
          vi.stubGlobal(
            "MessageChannel",
            class extends MessageChannel {
              constructor() {
                super();
                if (committed) return;
                committed = true;
                if (scenario === "清理") store.delete(key);
                else store.set(key, latest);
              }
            },
          );
          const loaded = yield* cache.loadThread(environmentId, threadId);
          expect(committed).toBe(true);
          expect(Option.isNone(loaded)).toBe(scenario === "损坏");
          const next = yield* cache.loadThread(environmentId, threadId);
          expect(Option.getOrNull(next)?.snapshotSequence).toBe(
            scenario === "清理" ? undefined : 2,
          );
        }).pipe(Effect.provide(ConnectionStorage.makeLayer()));
      }),
  );

  it.effect(
    "evicts thread cache by LRU count, byte cap, and 30-day TTL while decoding v6 compact snapshots",
    () =>
      Effect.gen(function* () {
        const idb = createInMemoryIndexedDb();
        vi.stubGlobal("window", {});
        vi.stubGlobal("indexedDB", { open: idb.open });
        vi.stubGlobal("IDBKeyRange", {
          bound: (lower: unknown, upper: unknown) => ({
            lower,
            upper,
            lowerOpen: false,
            upperOpen: false,
          }),
        });

        const envId = EnvironmentId.make("env-bounded");
        const t1 = ThreadId.make("t1");
        const t2 = ThreadId.make("t2");
        const t3 = ThreadId.make("t3");
        const tCompact = ThreadId.make("t-compact");

        const compactPayload = Option.getOrThrow(
          yield* makeStoredThreadSnapshotEncoder({ format: "compact" })({
            environmentId: envId,
            threadId: tCompact,
            snapshot: makeThreadSnapshot(tCompact, "compact-v6-body"),
          }),
        );

        yield* Effect.gen(function* () {
          const cache = yield* Persistence.EnvironmentCacheStore;
          yield* cache.saveThread(envId, makeThreadSnapshot(t1, "first"));
          yield* TestClock.adjust("1 seconds");
          yield* cache.saveThread(envId, makeThreadSnapshot(t2, "second"));
          yield* TestClock.adjust("1 seconds");
          // Touch t1 so t2 becomes least-recently used.
          expect(Option.isSome(yield* cache.loadThread(envId, t1))).toBe(true);
          yield* TestClock.adjust("1 seconds");
          yield* cache.saveThread(envId, makeThreadSnapshot(t3, "third"));

          expect(Option.isSome(yield* cache.loadThread(envId, t1))).toBe(true);
          expect(Option.isNone(yield* cache.loadThread(envId, t2))).toBe(true);
          expect(Option.isSome(yield* cache.loadThread(envId, t3))).toBe(true);

          // Verify v6 compact record decodes cleanly via decodeStoredThreadSnapshot.
          idb.stores.get("thread")!.set(`${envId}:${tCompact}`, compactPayload);
          const loadedCompact = yield* cache.loadThread(envId, tCompact);
          expect(Option.isSome(loadedCompact)).toBe(true);
          expect(Option.getOrThrow(loadedCompact).projection.thread.id).toBe(tCompact);

          // Advance past 30-day TTL and confirm stale entries expire and self-delete.
          yield* TestClock.adjust("31 days");
          expect(Option.isNone(yield* cache.loadThread(envId, t1))).toBe(true);
          expect(idb.stores.get("thread")!.has(`${envId}:${t1}`)).toBe(false);
        }).pipe(
          Effect.provide(
            ConnectionStorage.makeLayer({
              threadLimits: {
                maxRows: 2,
                maxBytes: 64 * 1024 * 1024,
                maxAgeMs: ConnectionStorage.THREAD_CACHE_MAX_AGE_MS,
              },
            }),
          ),
        );
      }),
  );

  it.effect(
    "bounds vcs-refs cache by row count & 7-day TTL and self-heals corrupt server-config & vcs-refs entries",
    () =>
      Effect.gen(function* () {
        const idb = createInMemoryIndexedDb();
        vi.stubGlobal("window", {});
        vi.stubGlobal("indexedDB", { open: idb.open });
        vi.stubGlobal("IDBKeyRange", {
          bound: (lower: unknown, upper: unknown) => ({
            lower,
            upper,
            lowerOpen: false,
            upperOpen: false,
          }),
        });

        const envId = EnvironmentId.make("env-vcs");
        const refs: VcsListRefsResult = {
          refs: [{ name: "main", current: true, isDefault: true, worktreePath: null }],
          isRepo: true,
          hasPrimaryRemote: true,
          nextCursor: null,
          totalCount: 1,
        };

        yield* Effect.gen(function* () {
          const cache = yield* Persistence.EnvironmentCacheStore;

          // Corrupt server-config and vcs-refs entries are automatically discarded instead of failing.
          idb.stores.get("server-config")!.set(envId, "{corrupt-server-config");
          idb.stores.get("vcs-refs")!.set(`${envId}:/broken`, "{corrupt-vcs-refs");
          expect(Option.isNone(yield* cache.loadServerConfig(envId))).toBe(true);
          expect(idb.stores.get("server-config")!.has(envId)).toBe(false);
          expect(Option.isNone(yield* cache.loadVcsRefs(envId, "/broken"))).toBe(true);
          expect(idb.stores.get("vcs-refs")!.has(`${envId}:/broken`)).toBe(false);

          yield* cache.saveVcsRefs(envId, "/repo-1", refs);
          yield* TestClock.adjust("1 seconds");
          yield* cache.saveVcsRefs(envId, "/repo-2", refs);
          yield* TestClock.adjust("1 seconds");
          yield* cache.saveVcsRefs(envId, "/repo-3", refs);

          expect(Option.isNone(yield* cache.loadVcsRefs(envId, "/repo-1"))).toBe(true);
          expect(Option.isSome(yield* cache.loadVcsRefs(envId, "/repo-2"))).toBe(true);
          expect(Option.isSome(yield* cache.loadVcsRefs(envId, "/repo-3"))).toBe(true);

          yield* TestClock.adjust("8 days");
          expect(Option.isNone(yield* cache.loadVcsRefs(envId, "/repo-3"))).toBe(true);
          expect(idb.stores.get("vcs-refs")!.has(`${envId}:/repo-3`)).toBe(false);
        }).pipe(
          Effect.provide(
            ConnectionStorage.makeLayer({
              vcsRefsLimits: {
                maxRows: 2,
                maxAgeMs: ConnectionStorage.VCS_REFS_CACHE_MAX_AGE_MS,
              },
            }),
          ),
        );
      }),
  );

  it.effect(
    "prevents colon-prefix cross-environment deletion between env:a and env:a:b and cleans expired corrupt catalog backups",
    () =>
      Effect.gen(function* () {
        const idb = createInMemoryIndexedDb();
        vi.stubGlobal("window", {});
        vi.stubGlobal("indexedDB", { open: idb.open });
        vi.stubGlobal("IDBKeyRange", {
          bound: (lower: unknown, upper: unknown) => ({
            lower,
            upper,
            lowerOpen: false,
            upperOpen: false,
          }),
        });

        const envA = EnvironmentId.make("env:a");
        const envAB = EnvironmentId.make("env:a:b");
        const threadId = ThreadId.make("shared-thread");
        const refs: VcsListRefsResult = {
          refs: [{ name: "main", current: true, isDefault: true, worktreePath: null }],
          isRepo: true,
          hasPrimaryRemote: false,
          nextCursor: null,
          totalCount: 1,
        };

        yield* Effect.gen(function* () {
          const cache = yield* Persistence.EnvironmentCacheStore;
          const query = (yield* EnvironmentQueryStore)!;
          const targets = yield* Persistence.ConnectionTargetStore;

          // Seed expired corrupt catalog backups before reading catalog.
          yield* TestClock.setTime(20 * 24 * 60 * 60_000);
          const catalogStore = idb.stores.get("catalog")!;
          catalogStore.set("catalog:corrupt:1000", "stale-corrupt");
          catalogStore.set("document:corrupt:2000", "stale-doc-corrupt");
          yield* targets.list;
          expect(catalogStore.has("catalog:corrupt:1000")).toBe(false);
          expect(catalogStore.has("document:corrupt:2000")).toBe(false);

          yield* cache.saveThread(envA, makeThreadSnapshot(threadId, "from-env-a"));
          yield* cache.saveThread(envAB, makeThreadSnapshot(threadId, "from-env-ab"));
          yield* cache.saveVcsRefs(envA, "/repo", refs);
          yield* cache.saveVcsRefs(envAB, "/repo", refs);
          yield* query.save(envA, "pr-list", "payload-a");
          yield* query.save(envAB, "pr-list", "payload-ab");

          yield* cache.clear(envA);

          expect(Option.isNone(yield* cache.loadThread(envA, threadId))).toBe(true);
          expect(Option.isNone(yield* cache.loadVcsRefs(envA, "/repo"))).toBe(true);
          expect(Option.isNone(yield* query.load(envA, "pr-list"))).toBe(true);

          // env:a:b MUST survive env:a clear untouched!
          expect(Option.isSome(yield* cache.loadThread(envAB, threadId))).toBe(true);
          expect(Option.isSome(yield* cache.loadVcsRefs(envAB, "/repo"))).toBe(true);
          expect(yield* query.load(envAB, "pr-list")).toEqual(Option.some("payload-ab"));
        }).pipe(Effect.provide(ConnectionStorage.makeLayer()));
      }),
  );

  it.effect(
    "keeps bearer credentials out of IndexedDB in browser mode and never opens prismux:cloud-auth",
    () =>
      Effect.gen(function* () {
        const idb = createInMemoryIndexedDb();
        const sessionValues = new Map<string, string>();
        const sessionStorage = {
          getItem: (key: string) => sessionValues.get(key) ?? null,
          setItem: (key: string, value: string) => {
            sessionValues.set(key, value);
          },
          removeItem: (key: string) => {
            sessionValues.delete(key);
          },
        };
        vi.stubGlobal("window", { sessionStorage });
        vi.stubGlobal("indexedDB", { open: idb.open });

        yield* Effect.gen(function* () {
          const credentials = yield* CredentialStore.ConnectionCredentialStore;
          yield* credentials.put(
            "conn-browser-1",
            new BearerConnectionCredential({ token: "secret-browser-bearer-token" }),
          );
          const loaded = yield* credentials.get("conn-browser-1");
          expect(Option.isSome(loaded)).toBe(true);
          const credential = Option.getOrThrow(loaded);
          expect(credential._tag === "BearerConnectionCredential" ? credential.token : null).toBe(
            "secret-browser-bearer-token",
          );

          // IndexedDB catalog must never contain the plaintext bearer token.
          const catalogRaw = idb.stores.get("catalog")?.get("document");
          expect(String(catalogRaw ?? "")).not.toContain("secret-browser-bearer-token");
        }).pipe(Effect.provide(ConnectionStorage.makeLayer()));

        // Disabled cloud relay layer never opens `prismux:cloud-auth`.
        const openedDbNames = idb.open.mock.calls.map((args) => args[0]);
        expect(openedDbNames).not.toContain("prismux:cloud-auth");
        yield* Effect.void.pipe(Effect.provide(ManagedRelayLayer.layerDisabled));
        expect(idb.open.mock.calls.map((args) => args[0])).not.toContain("prismux:cloud-auth");
      }),
  );
});
