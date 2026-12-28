import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import {
  createDebouncedJsonStorage,
  createDebouncedStateStorage,
  createMemoryStateStorage,
  createSafeStorageAdapter,
  isQuotaExceededError,
  pruneRecordByLru,
  subscribeStorageKey,
} from "./storageFacade";

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("storageFacade", () => {
  it("identifies DOMException quota errors across browsers", () => {
    expect(isQuotaExceededError(new DOMException("Quota exceeded", "QuotaExceededError"))).toBe(
      true,
    );
    expect(
      isQuotaExceededError(new DOMException("Quota reached", "NS_ERROR_DOM_QUOTA_REACHED")),
    ).toBe(true);
    expect(isQuotaExceededError({ code: 22 })).toBe(true);
    expect(isQuotaExceededError(new Error("network failed"))).toBe(false);
    expect(isQuotaExceededError(null)).toBe(false);
  });

  it("catches QuotaExceededError and retries once with evicted fallback payload", () => {
    const backing = new Map<string, string>();
    const rawStorage = {
      getItem: (key: string) => backing.get(key) ?? null,
      setItem: (key: string, value: string) => {
        if (value.length > 50) {
          throw new DOMException("Storage quota exceeded", "QuotaExceededError");
        }
        backing.set(key, value);
      },
      removeItem: (key: string) => {
        backing.delete(key);
      },
    };
    const onQuotaExceeded = vi.fn(({ value }: { value: string }) => value.slice(0, 20));
    const safe = createSafeStorageAdapter(rawStorage, { onQuotaExceeded });

    expect(() => safe.setItem("k1", "x".repeat(120))).not.toThrow();
    expect(onQuotaExceeded).toHaveBeenCalledOnce();
    expect(backing.get("k1")).toBe("x".repeat(20));

    // When even fallback fails or returns null, write degrades silently without crashing.
    const alwaysFail = createSafeStorageAdapter(
      {
        getItem: () => null,
        setItem: () => {
          throw new DOMException("Full", "QuotaExceededError");
        },
        removeItem: () => undefined,
      },
      { onQuotaExceeded: () => null },
    );
    expect(() => alwaysFail.setItem("k2", "payload")).not.toThrow();
  });

  it("debounces writes and auto-flushes on pagehide and beforeunload", () => {
    vi.useFakeTimers();
    const backing = createMemoryStateStorage();
    const setSpy = vi.spyOn(backing, "setItem");
    const target = new EventTarget();
    const storage = createDebouncedStateStorage({
      baseStorage: backing,
      debounceMs: 200,
      syncInTests: false,
      lifecycleTarget: target,
    });

    storage.setItem("prefs", '{"a":1}');
    storage.setItem("prefs", '{"a":2}');
    expect(setSpy).not.toHaveBeenCalled();
    expect(storage.getItem("prefs")).toBe('{"a":2}');

    vi.advanceTimersByTime(200);
    expect(setSpy).toHaveBeenCalledTimes(1);
    expect(backing.getItem("prefs")).toBe('{"a":2}');

    storage.setItem("prefs", '{"a":3}');
    target.dispatchEvent(new Event("pagehide"));
    expect(setSpy).toHaveBeenCalledTimes(2);
    expect(backing.getItem("prefs")).toBe('{"a":3}');

    storage.setItem("prefs", '{"a":4}');
    target.dispatchEvent(new Event("beforeunload"));
    expect(setSpy).toHaveBeenCalledTimes(3);
    expect(backing.getItem("prefs")).toBe('{"a":4}');

    storage.dispose();
  });

  it("supports debounced JSON storage with quota fallback and cross-tab storage subscription", () => {
    vi.useFakeTimers();
    const backing = createMemoryStateStorage();
    const target = new EventTarget();
    const jsonStorage = createDebouncedJsonStorage<{ items: string[] }>({
      baseStorage: backing,
      debounceMs: 100,
      syncInTests: false,
      lifecycleTarget: target,
    });

    jsonStorage.setItem("list", { state: { items: ["a", "b"] }, version: 1 });
    expect(jsonStorage.getItem("list")).toEqual({ state: { items: ["a", "b"] }, version: 1 });
    vi.advanceTimersByTime(100);
    expect(JSON.parse(backing.getItem("list") ?? "{}")).toEqual({
      state: { items: ["a", "b"] },
      version: 1,
    });

    const received: Array<string | null> = [];
    const unsubscribe = subscribeStorageKey(
      "list",
      (event) => {
        received.push(event.newValue);
      },
      target,
    );
    target.dispatchEvent(Object.assign(new Event("storage"), { key: "other", newValue: "x" }));
    target.dispatchEvent(Object.assign(new Event("storage"), { key: "list", newValue: "y" }));
    target.dispatchEvent(Object.assign(new Event("storage"), { key: null, newValue: null }));
    unsubscribe();
    target.dispatchEvent(Object.assign(new Event("storage"), { key: "list", newValue: "z" }));

    expect(received).toEqual(["y", null]);
    jsonStorage.dispose();
  });

  it("prunes records by LRU capacity while preserving protected keys and timestamp ordering", () => {
    const input = { a: 1, b: 2, c: 3, d: 4 };
    expect(pruneRecordByLru(input, 10)).toBe(input);

    const byInsertion = pruneRecordByLru(input, 2);
    expect(Object.keys(byInsertion)).toEqual(["c", "d"]);

    const withProtected = pruneRecordByLru(input, 2, { keepKeys: new Set(["a"]) });
    expect(Object.keys(withProtected).sort()).toEqual(["a", "d"]);

    const timestamped = {
      t1: { visitedAt: 100 },
      t2: { visitedAt: 500 },
      t3: { visitedAt: 200 },
      t4: { visitedAt: 400 },
    };
    const byTimestamp = pruneRecordByLru(timestamped, 2, {
      getTimestamp: (entry) => entry.visitedAt,
    });
    expect(Object.keys(byTimestamp).sort()).toEqual(["t2", "t4"]);
  });
});
