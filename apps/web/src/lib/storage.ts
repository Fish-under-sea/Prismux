import { Debouncer } from "@tanstack/react-pacer";

import {
  createMemoryStateStorage,
  createSafeStorageAdapter,
  type SafeStorageAdapterOptions,
  type StateStorage,
} from "./storageFacade";

export type { StateStorage };

export interface DeferredStorage<TValue> {
  getItem: (name: string) => string | null | Promise<string | null>;
  setItem: (name: string, value: TValue) => void;
  removeItem: (name: string) => void;
  flush: () => void;
}

export function createMemoryStorage(): StateStorage {
  return createMemoryStateStorage();
}

export function resolveStorage(
  storage: Partial<StateStorage> | null | undefined,
  options?: SafeStorageAdapterOptions,
): StateStorage {
  return createSafeStorageAdapter(storage, options);
}

export function createDeferredStorage<TValue>(
  baseStorage: Partial<StateStorage> | null | undefined,
  serialize: (value: TValue) => string,
  debounceMs: number = 300,
  options?: SafeStorageAdapterOptions,
): DeferredStorage<TValue> {
  const resolvedStorage = resolveStorage(baseStorage, options);
  const debouncedSetItem = new Debouncer(
    (name: string, value: TValue) => {
      try {
        resolvedStorage.setItem(name, serialize(value));
      } catch (error) {
        options?.onError?.("set", name, error);
      }
    },
    { wait: debounceMs },
  );

  return {
    getItem: (name) => resolvedStorage.getItem(name),
    setItem: (name, value) => {
      debouncedSetItem.maybeExecute(name, value);
    },
    removeItem: (name) => {
      debouncedSetItem.cancel();
      // cancel() leaves the captured value in Pacer's lastArgs.
      debouncedSetItem.reset();
      resolvedStorage.removeItem(name);
    },
    flush: () => {
      debouncedSetItem.flush();
    },
  };
}
