import { describe, expect, it } from "vite-plus/test";

import { createBlobStorage } from "./blobStorage";

function createFakeIndexedDbFactory(): IDBFactory {
  const storesByDb = new Map<string, Map<string, Map<IDBValidKey, unknown>>>();

  const makeRequest = <T>(executor: () => T): IDBRequest<T> => {
    const request = Object.assign(new EventTarget(), {
      result: undefined as unknown as T,
      error: null as DOMException | null,
      readyState: "pending" as IDBRequestReadyState,
    });
    queueMicrotask(() => {
      try {
        request.result = executor();
        request.readyState = "done";
        request.dispatchEvent(new Event("success"));
      } catch (err) {
        request.error = err instanceof DOMException ? err : new DOMException(String(err));
        request.readyState = "done";
        request.dispatchEvent(new Event("error"));
      }
    });
    return request as unknown as IDBRequest<T>;
  };

  return {
    open(name: string) {
      let dbStores = storesByDb.get(name);
      const needsUpgrade = !dbStores;
      if (!dbStores) {
        dbStores = new Map();
        storesByDb.set(name, dbStores);
      }

      const db = Object.assign(new EventTarget(), {
        name,
        version: 1,
        objectStoreNames: {
          contains: (storeName: string) => dbStores!.has(storeName),
        },
        createObjectStore: (storeName: string) => {
          if (!dbStores!.has(storeName)) {
            dbStores!.set(storeName, new Map());
          }
          return {
            createIndex: () => ({}),
          };
        },
        close: () => undefined,
        transaction: (storeName: string) => {
          const map = dbStores!.get(storeName);
          if (!map) {
            throw new DOMException(`Missing store ${storeName}`, "NotFoundError");
          }
          const tx = Object.assign(new EventTarget(), {
            error: null as DOMException | null,
            objectStore: () => ({
              get: (key: IDBValidKey) => makeRequest(() => map.get(key)),
              put: (value: unknown, key?: IDBValidKey) => {
                const resolvedKey =
                  key ?? ((value as { key?: IDBValidKey } | null | undefined)?.key as IDBValidKey);
                return makeRequest(() => {
                  map.set(resolvedKey, value);
                  return resolvedKey;
                });
              },
              delete: (key: IDBValidKey) =>
                makeRequest(() => {
                  map.delete(key);
                  return undefined;
                }),
              clear: () =>
                makeRequest(() => {
                  map.clear();
                  return undefined;
                }),
              getAll: () => makeRequest(() => [...map.values()]),
              openCursor: () => {
                const entries = [...map.entries()];
                let idx = 0;
                const request = Object.assign(new EventTarget(), {
                  result: null as unknown,
                  error: null as DOMException | null,
                });
                const step = () => {
                  queueMicrotask(() => {
                    if (idx >= entries.length) {
                      request.result = null;
                      request.dispatchEvent(new Event("success"));
                      return;
                    }
                    const [entryKey, entryVal] = entries[idx]!;
                    idx += 1;
                    request.result = {
                      key: entryKey,
                      primaryKey: entryKey,
                      value: entryVal,
                      delete: () => {
                        map.delete(entryKey);
                      },
                      continue: step,
                    };
                    request.dispatchEvent(new Event("success"));
                  });
                };
                step();
                return request;
              },
            }),
          });
          queueMicrotask(() => {
            queueMicrotask(() => {
              tx.dispatchEvent(new Event("complete"));
            });
          });
          return tx;
        },
      });

      const openRequest = Object.assign(new EventTarget(), {
        result: db,
        error: null as DOMException | null,
      });
      queueMicrotask(() => {
        if (needsUpgrade) {
          openRequest.dispatchEvent(new Event("upgradeneeded"));
        }
        openRequest.dispatchEvent(new Event("success"));
      });
      return openRequest as unknown as IDBOpenDBRequest;
    },
  } as unknown as IDBFactory;
}

describe("blobStorage", () => {
  it("gracefully degrades to bounded LRU memory storage when IndexedDB is unavailable", async () => {
    let now = 1_000;
    const store = createBlobStorage({
      indexedDbFactory: null,
      maxTotalBytes: 25,
      maxEntries: 3,
      now: () => now,
    });

    expect(await store.put("img:1", "0123456789", { namespace: "draft" })).toBe(true);
    now += 10;
    expect(await store.put("img:2", "abcdefghij", { namespace: "draft" })).toBe(true);
    now += 10;
    // Touch img:1 so img:2 becomes least-recently used.
    expect(await store.getString("img:1")).toBe("0123456789");
    now += 10;
    expect(await store.put("img:3", "klmnopqrst", { namespace: "draft" })).toBe(true);

    expect(await store.getString("img:1")).toBe("0123456789");
    expect(await store.getString("img:2")).toBeNull();
    expect(await store.getString("img:3")).toBe("klmnopqrst");

    // Oversized single entry is rejected without corrupting existing entries.
    expect(await store.put("img:huge", "x".repeat(100))).toBe(false);
    expect(await store.stats()).toEqual({ count: 2, totalBytes: 20 });

    await store.deleteByPrefix("img:");
    expect(await store.stats()).toEqual({ count: 0, totalBytes: 0 });
  });

  it("persists to IndexedDB, evicts LRU entries over byte cap, and supports namespace cleanup", async () => {
    let now = 10_000;
    const fakeIdb = createFakeIndexedDbFactory();
    const store = createBlobStorage({
      databaseName: "prismux:blob-cache:test",
      indexedDbFactory: fakeIdb,
      maxTotalBytes: 24,
      maxEntries: 10,
      now: () => now,
    });

    expect(await store.put("a", "1111111111", { namespace: "ns-1" })).toBe(true);
    now += 50;
    expect(await store.put("b", "2222222222", { namespace: "ns-2" })).toBe(true);
    now += 50;
    expect(await store.getString("a")).toBe("1111111111");
    now += 50;
    expect(await store.put("c", "3333333333", { namespace: "ns-1" })).toBe(true);

    expect(await store.getString("b")).toBeNull();
    expect(await store.getString("a")).toBe("1111111111");
    expect(await store.getString("c")).toBe("3333333333");

    await store.deleteByNamespace("ns-1");
    expect(await store.getString("a")).toBeNull();
    expect(await store.getString("c")).toBeNull();
    expect(await store.stats()).toEqual({ count: 0, totalBytes: 0 });
  });
});
