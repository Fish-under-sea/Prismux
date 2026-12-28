import type { EnvironmentId } from "@prismux/core-contracts";

export type EnvironmentDataCleaner = (environmentId: EnvironmentId) => void | Promise<void>;

const registeredCleaners = new Map<string, EnvironmentDataCleaner>();

export function registerEnvironmentDataCleaner(
  name: string,
  cleaner: EnvironmentDataCleaner,
): () => void {
  const normalized = name.trim();
  if (normalized.length === 0) {
    return () => undefined;
  }
  registeredCleaners.set(normalized, cleaner);
  return () => {
    if (registeredCleaners.get(normalized) === cleaner) {
      registeredCleaners.delete(normalized);
    }
  };
}

export function unregisterEnvironmentDataCleaner(name: string): void {
  registeredCleaners.delete(name.trim());
}

export function listRegisteredEnvironmentDataCleaners(): ReadonlyArray<string> {
  return [...registeredCleaners.keys()];
}

export function scopedKeyBelongsToEnvironment(key: string, environmentId: EnvironmentId): boolean {
  const env = String(environmentId);
  if (env.length === 0 || !key.startsWith(`${env}:`)) {
    return false;
  }
  const rest = key.slice(env.length + 1);
  if (rest.length === 0) {
    return false;
  }
  if (!env.includes(":")) {
    return true;
  }
  // When environmentId itself contains colons (e.g. `env:a` vs `env:a:b`), require no nested colon in localId.
  return !rest.includes(":");
}

export function clearEnvironmentOwnedData(environmentId: EnvironmentId): Promise<void> {
  const tasks: Array<Promise<void>> = [];
  for (const cleaner of registeredCleaners.values()) {
    try {
      const result = cleaner(environmentId);
      if (result && typeof (result as PromiseLike<void>).then === "function") {
        tasks.push(
          Promise.resolve(result).catch(() => {
            // Isolate per-store cleanup failures so remaining stores still clear.
          }),
        );
      }
    } catch {
      // Isolate per-store cleanup failures so remaining stores still clear.
    }
  }
  if (tasks.length === 0) {
    return Promise.resolve();
  }
  return Promise.all(tasks).then(() => undefined);
}
