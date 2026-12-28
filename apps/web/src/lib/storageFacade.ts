import type {
  PersistStorage,
  StateStorage as ZustandStateStorage,
  StorageValue,
} from "zustand/middleware";

export interface StateStorage<R = unknown> {
  getItem: (name: string) => string | null | Promise<string | null>;
  setItem: (name: string, value: string) => R;
  removeItem: (name: string) => R;
}

export interface QuotaExceededContext {
  readonly name: string;
  readonly value: string;
  readonly error: unknown;
}

export interface SafeStorageAdapterOptions {
  /**
   * Optional recovery callback invoked when `setItem` throws a quota error.
   * Return a smaller serialized string to retry once, or `null`/`undefined` to drop the write.
   */
  readonly onQuotaExceeded?: (context: QuotaExceededContext) => string | null | undefined;
  readonly onError?: (operation: "get" | "set" | "remove", name: string, error: unknown) => void;
}

export interface DebouncedStateStorage extends StateStorage<void> {
  flush: () => void;
  cancel: () => void;
  dispose: () => void;
}

export interface DebouncedJsonStorage<TState> extends PersistStorage<TState> {
  flush: () => void;
  cancel: () => void;
  dispose: () => void;
}

export interface DebouncedStorageOptions extends SafeStorageAdapterOptions {
  readonly baseStorage?: Partial<StateStorage> | null | undefined;
  readonly debounceMs?: number | undefined;
  /** Keep writes synchronous under Vitest unless explicitly disabled for debounce tests. */
  readonly syncInTests?: boolean | undefined;
  readonly lifecycleTarget?:
    | Pick<EventTarget, "addEventListener" | "removeEventListener">
    | null
    | undefined;
}

export interface StorageKeyChangeEvent {
  readonly key: string | null;
  readonly newValue: string | null;
  readonly oldValue: string | null;
}

export function isQuotaExceededError(error: unknown): boolean {
  if (!error || typeof error !== "object") {
    return false;
  }
  const candidate = error as { name?: unknown; code?: unknown };
  if (candidate.name === "QuotaExceededError" || candidate.name === "NS_ERROR_DOM_QUOTA_REACHED") {
    return true;
  }
  return candidate.code === 22 || candidate.code === 1014;
}

export interface SyncStateStorage extends StateStorage<void> {
  getItem: (name: string) => string | null;
}

export function createMemoryStateStorage(): SyncStateStorage {
  const store = new Map<string, string>();
  return {
    getItem: (name) => store.get(name) ?? null,
    setItem: (name, value) => {
      store.set(name, value);
    },
    removeItem: (name) => {
      store.delete(name);
    },
  };
}

function isStateStorage(
  storage: Partial<StateStorage> | null | undefined,
): storage is StateStorage {
  return (
    storage !== null &&
    storage !== undefined &&
    typeof storage.getItem === "function" &&
    typeof storage.setItem === "function" &&
    typeof storage.removeItem === "function"
  );
}

export function getBrowserLocalStorage(): Storage | null {
  try {
    if (typeof window !== "undefined" && window.localStorage) {
      return window.localStorage;
    }
    if (typeof localStorage !== "undefined") {
      return localStorage;
    }
    return null;
  } catch {
    return null;
  }
}

export function createSafeStorageAdapter(
  baseStorage: Partial<StateStorage> | null | undefined,
  options?: SafeStorageAdapterOptions,
): StateStorage<void> {
  const resolved = isStateStorage(baseStorage) ? baseStorage : createMemoryStateStorage();
  return {
    getItem: (name) => {
      try {
        return resolved.getItem(name);
      } catch (error) {
        options?.onError?.("get", name, error);
        return null;
      }
    },
    setItem: (name, value) => {
      try {
        resolved.setItem(name, value);
      } catch (error) {
        if (isQuotaExceededError(error) && options?.onQuotaExceeded) {
          let fallback: string | null | undefined;
          try {
            fallback = options.onQuotaExceeded({ name, value, error });
          } catch {
            fallback = null;
          }
          if (typeof fallback === "string") {
            try {
              resolved.setItem(name, fallback);
              return;
            } catch (retryError) {
              options.onError?.("set", name, retryError);
              return;
            }
          }
        }
        options?.onError?.("set", name, error);
      }
    },
    removeItem: (name) => {
      try {
        resolved.removeItem(name);
      } catch (error) {
        options?.onError?.("remove", name, error);
      }
    },
  };
}

function isVitestRuntime(): boolean {
  return Boolean((import.meta as { env?: { VITEST?: unknown } }).env?.VITEST);
}

function defaultLifecycleTarget(): Pick<
  EventTarget,
  "addEventListener" | "removeEventListener"
> | null {
  if (typeof window === "undefined" || typeof window.addEventListener !== "function") {
    return null;
  }
  return window;
}

export function createDebouncedStateStorage(
  options: DebouncedStorageOptions = {},
): DebouncedStateStorage {
  const debounceMs = Math.max(0, options.debounceMs ?? 200);
  const safe = createSafeStorageAdapter(
    options.baseStorage !== undefined ? options.baseStorage : getBrowserLocalStorage(),
    options,
  );
  const synchronous = debounceMs === 0 || (options.syncInTests !== false && isVitestRuntime());
  if (synchronous) {
    return {
      getItem: (name) => safe.getItem(name),
      setItem: (name, value) => safe.setItem(name, value),
      removeItem: (name) => safe.removeItem(name),
      flush: () => undefined,
      cancel: () => undefined,
      dispose: () => undefined,
    };
  }

  const pendingWrites = new Map<string, string>();
  let timer: ReturnType<typeof setTimeout> | null = null;
  let disposed = false;

  const clearTimer = () => {
    if (timer !== null) {
      clearTimeout(timer);
      timer = null;
    }
  };

  const flush = () => {
    clearTimer();
    if (pendingWrites.size === 0) return;
    const batch = [...pendingWrites.entries()];
    pendingWrites.clear();
    for (const [key, value] of batch) {
      safe.setItem(key, value);
    }
  };

  const cancel = () => {
    clearTimer();
    pendingWrites.clear();
  };

  const lifecycleTarget =
    options.lifecycleTarget !== undefined ? options.lifecycleTarget : defaultLifecycleTarget();
  const handleLifecycleFlush = () => flush();
  lifecycleTarget?.addEventListener("pagehide", handleLifecycleFlush);
  lifecycleTarget?.addEventListener("beforeunload", handleLifecycleFlush);

  const dispose = () => {
    if (disposed) return;
    disposed = true;
    flush();
    lifecycleTarget?.removeEventListener("pagehide", handleLifecycleFlush);
    lifecycleTarget?.removeEventListener("beforeunload", handleLifecycleFlush);
  };

  return {
    getItem: (name) => {
      if (pendingWrites.has(name)) {
        return pendingWrites.get(name) ?? null;
      }
      return safe.getItem(name);
    },
    setItem: (name, value) => {
      if (disposed) {
        safe.setItem(name, value);
        return;
      }
      pendingWrites.set(name, value);
      clearTimer();
      timer = setTimeout(flush, debounceMs);
    },
    removeItem: (name) => {
      pendingWrites.delete(name);
      if (pendingWrites.size === 0) {
        clearTimer();
      }
      safe.removeItem(name);
    },
    flush,
    cancel,
    dispose,
  };
}

export function createDebouncedJsonStorage<TState>(
  options: DebouncedStorageOptions & {
    readonly serialize?: (value: StorageValue<TState>) => string;
    readonly deserialize?: (raw: string) => StorageValue<TState> | null;
  } = {},
): DebouncedJsonStorage<TState> {
  const serialize = options.serialize ?? ((value: StorageValue<TState>) => JSON.stringify(value));
  const deserialize =
    options.deserialize ??
    ((raw: string): StorageValue<TState> | null => {
      try {
        return JSON.parse(raw) as StorageValue<TState>;
      } catch {
        return null;
      }
    });
  const stateStorage = createDebouncedStateStorage(options);

  return {
    getItem: (name) => {
      const raw = stateStorage.getItem(name);
      if (raw === null) return null;
      if (typeof raw === "string") {
        return deserialize(raw);
      }
      return raw.then((resolved) => (typeof resolved === "string" ? deserialize(resolved) : null));
    },
    setItem: (name, value) => {
      try {
        stateStorage.setItem(name, serialize(value));
      } catch (error) {
        options.onError?.("set", name, error);
      }
    },
    removeItem: (name) => {
      stateStorage.removeItem(name);
    },
    flush: stateStorage.flush,
    cancel: stateStorage.cancel,
    dispose: stateStorage.dispose,
  };
}

export function toZustandStateStorage(storage: StateStorage): ZustandStateStorage {
  return {
    getItem: (name) => storage.getItem(name),
    setItem: (name, value) => {
      storage.setItem(name, value);
    },
    removeItem: (name) => {
      storage.removeItem(name);
    },
  };
}

export function subscribeStorageKey(
  key: string,
  onChange: (event: StorageKeyChangeEvent) => void,
  target: Pick<
    EventTarget,
    "addEventListener" | "removeEventListener"
  > | null = defaultLifecycleTarget(),
): () => void {
  if (!target) {
    return () => undefined;
  }
  const listener = (rawEvent: Event) => {
    const event = rawEvent as StorageEvent;
    const eventKey = event.key ?? null;
    if (eventKey !== null && eventKey !== key) {
      return;
    }
    onChange({
      key: eventKey,
      newValue: event.newValue ?? null,
      oldValue: event.oldValue ?? null,
    });
  };
  target.addEventListener("storage", listener);
  return () => {
    target.removeEventListener("storage", listener);
  };
}

export interface PruneRecordByLruOptions<T> {
  readonly keepKeys?: ReadonlySet<string> | undefined;
  readonly getTimestamp?: ((value: T, key: string) => number) | undefined;
}

export function pruneRecordByLru<T>(
  record: Readonly<Record<string, T>>,
  maxEntries: number,
  options?: PruneRecordByLruOptions<T>,
): Record<string, T> {
  const keys = Object.keys(record);
  if (maxEntries <= 0) {
    return {};
  }
  if (keys.length <= maxEntries) {
    return record as Record<string, T>;
  }

  const keepKeys = options?.keepKeys;
  const protectedKeys: string[] = [];
  const evictableKeys: string[] = [];
  for (const key of keys) {
    if (keepKeys?.has(key)) {
      protectedKeys.push(key);
    } else {
      evictableKeys.push(key);
    }
  }

  const remainingSlots = Math.max(0, maxEntries - protectedKeys.length);
  let keptEvictable: string[];
  if (remainingSlots === 0) {
    keptEvictable = [];
  } else if (options?.getTimestamp) {
    const getTimestamp = options.getTimestamp;
    keptEvictable = evictableKeys
      .toSorted((left, right) => {
        const rightTs = getTimestamp(record[right]!, right);
        const leftTs = getTimestamp(record[left]!, left);
        return rightTs - leftTs;
      })
      .slice(0, remainingSlots);
  } else {
    keptEvictable = evictableKeys.slice(evictableKeys.length - remainingSlots);
  }

  const keptSet = new Set<string>([...protectedKeys, ...keptEvictable]);
  const pruned: Record<string, T> = {};
  for (const key of keys) {
    if (keptSet.has(key)) {
      pruned[key] = record[key]!;
    }
  }
  return pruned;
}
