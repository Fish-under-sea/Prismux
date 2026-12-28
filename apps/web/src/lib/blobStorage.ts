export const BLOB_STORAGE_DATABASE_NAME = "prismux:blob-cache:v1";
const BLOB_STORAGE_DATABASE_VERSION = 1;
const BLOB_STORAGE_STORE_NAME = "blobs";

export const DEFAULT_BLOB_STORAGE_MAX_BYTES = 48 * 1024 * 1024;
export const DEFAULT_BLOB_STORAGE_MAX_ENTRIES = 512;

export type BlobStorageValue = string | Uint8Array;

export interface BlobStorageEntry {
  readonly key: string;
  readonly namespace: string;
  readonly value: BlobStorageValue;
  readonly mimeType?: string | undefined;
  readonly bytes: number;
  readonly createdAt: number;
  readonly updatedAt: number;
  readonly lastAccessedAt: number;
}

export interface BlobStoragePutOptions {
  readonly namespace?: string | undefined;
  readonly mimeType?: string | undefined;
}

export interface BlobStorageStats {
  readonly count: number;
  readonly totalBytes: number;
}

export interface BlobStorage {
  readonly isPersistent: () => boolean;
  readonly put: (
    key: string,
    value: BlobStorageValue,
    options?: BlobStoragePutOptions,
  ) => Promise<boolean>;
  readonly get: (key: string) => Promise<BlobStorageEntry | null>;
  readonly getString: (key: string) => Promise<string | null>;
  readonly delete: (key: string) => Promise<void>;
  readonly deleteByPrefix: (prefix: string) => Promise<void>;
  readonly deleteByNamespace: (namespace: string) => Promise<void>;
  readonly clear: () => Promise<void>;
  readonly stats: () => Promise<BlobStorageStats>;
}

export interface CreateBlobStorageOptions {
  readonly databaseName?: string | undefined;
  readonly maxTotalBytes?: number | undefined;
  readonly maxEntries?: number | undefined;
  readonly indexedDbFactory?: IDBFactory | null | undefined;
  readonly now?: (() => number) | undefined;
}

const utf8Encoder = new TextEncoder();

function measureValueBytes(value: BlobStorageValue): number {
  return typeof value === "string" ? utf8Encoder.encode(value).byteLength : value.byteLength;
}

function isBlobStorageEntry(value: unknown): value is BlobStorageEntry {
  if (!value || typeof value !== "object") {
    return false;
  }
  const candidate = value as Record<string, unknown>;
  return (
    typeof candidate.key === "string" &&
    typeof candidate.namespace === "string" &&
    typeof candidate.bytes === "number" &&
    typeof candidate.lastAccessedAt === "number" &&
    (typeof candidate.value === "string" || candidate.value instanceof Uint8Array)
  );
}

function selectKeysToEvict(
  entries: ReadonlyArray<BlobStorageEntry>,
  maxEntries: number,
  maxTotalBytes: number,
  protectedKey: string,
): string[] {
  let totalBytes = 0;
  for (const entry of entries) {
    totalBytes += entry.bytes;
  }
  if (entries.length <= maxEntries && totalBytes <= maxTotalBytes) {
    return [];
  }

  const ordered = entries
    .filter((entry) => entry.key !== protectedKey)
    .toSorted((left, right) => left.lastAccessedAt - right.lastAccessedAt);

  const evicted: string[] = [];
  let remainingCount = entries.length;
  for (const entry of ordered) {
    if (remainingCount <= maxEntries && totalBytes <= maxTotalBytes) {
      break;
    }
    evicted.push(entry.key);
    remainingCount -= 1;
    totalBytes -= entry.bytes;
  }
  return evicted;
}

function resolveIndexedDbFactory(explicit: IDBFactory | null | undefined): IDBFactory | null {
  if (explicit !== undefined) {
    return explicit;
  }
  return typeof indexedDB !== "undefined" ? indexedDB : null;
}

export function createBlobStorage(options: CreateBlobStorageOptions = {}): BlobStorage {
  const databaseName = options.databaseName ?? BLOB_STORAGE_DATABASE_NAME;
  const maxTotalBytes = Math.max(1, options.maxTotalBytes ?? DEFAULT_BLOB_STORAGE_MAX_BYTES);
  const maxEntries = Math.max(1, options.maxEntries ?? DEFAULT_BLOB_STORAGE_MAX_ENTRIES);
  const now = options.now ?? (() => Date.now());
  const factory = resolveIndexedDbFactory(options.indexedDbFactory);

  const memoryFallback = new Map<string, BlobStorageEntry>();
  let dbPromise: Promise<IDBDatabase> | null = null;
  let idbUnavailable = factory === null;

  const invalidateDb = (opening: Promise<IDBDatabase>) => {
    if (dbPromise === opening) {
      dbPromise = null;
    }
  };

  const openDb = (): Promise<IDBDatabase> => {
    if (!factory || idbUnavailable) {
      return Promise.reject(new Error("IndexedDB unavailable"));
    }
    if (dbPromise) {
      return dbPromise;
    }
    const opening = new Promise<IDBDatabase>((resolve, reject) => {
      try {
        const request = factory.open(databaseName, BLOB_STORAGE_DATABASE_VERSION);
        request.addEventListener("upgradeneeded", () => {
          const db = request.result;
          if (!db.objectStoreNames.contains(BLOB_STORAGE_STORE_NAME)) {
            const store = db.createObjectStore(BLOB_STORAGE_STORE_NAME, { keyPath: "key" });
            store.createIndex("namespace", "namespace", { unique: false });
            store.createIndex("lastAccessedAt", "lastAccessedAt", { unique: false });
          }
        });
        request.addEventListener("error", () => {
          reject(request.error ?? new Error("Failed to open blob storage database."));
        });
        request.addEventListener("success", () => {
          const db = request.result;
          db.addEventListener("close", () => invalidateDb(opening));
          db.addEventListener("versionchange", () => {
            invalidateDb(opening);
            db.close();
          });
          resolve(db);
        });
      } catch (error) {
        reject(error);
      }
    });
    dbPromise = opening;
    void opening.catch(() => {
      invalidateDb(opening);
      idbUnavailable = true;
    });
    return opening;
  };

  const runRequest = <T>(request: IDBRequest<T>): Promise<T> =>
    new Promise<T>((resolve, reject) => {
      request.addEventListener("success", () => resolve(request.result));
      request.addEventListener("error", () =>
        reject(request.error ?? new Error("Blob storage request failed.")),
      );
    });

  const waitTransaction = (tx: IDBTransaction): Promise<void> =>
    new Promise<void>((resolve, reject) => {
      tx.addEventListener("complete", () => resolve());
      tx.addEventListener("abort", () =>
        reject(tx.error ?? new Error("Blob storage transaction aborted.")),
      );
      tx.addEventListener("error", () =>
        reject(tx.error ?? new Error("Blob storage transaction failed.")),
      );
    });

  const putMemory = (entry: BlobStorageEntry): boolean => {
    memoryFallback.set(entry.key, entry);
    const evicted = selectKeysToEvict(
      [...memoryFallback.values()],
      maxEntries,
      maxTotalBytes,
      entry.key,
    );
    for (const key of evicted) {
      memoryFallback.delete(key);
    }
    return true;
  };

  const put = async (
    key: string,
    value: BlobStorageValue,
    putOptions?: BlobStoragePutOptions,
  ): Promise<boolean> => {
    const trimmedKey = key.trim();
    if (trimmedKey.length === 0) {
      return false;
    }
    const bytes = measureValueBytes(value);
    if (bytes > maxTotalBytes) {
      return false;
    }
    const timestamp = now();
    const entry: BlobStorageEntry = {
      key: trimmedKey,
      namespace: putOptions?.namespace ?? "default",
      value,
      ...(putOptions?.mimeType ? { mimeType: putOptions.mimeType } : {}),
      bytes,
      createdAt: timestamp,
      updatedAt: timestamp,
      lastAccessedAt: timestamp,
    };

    if (idbUnavailable) {
      return putMemory(entry);
    }

    try {
      const db = await openDb();
      const tx = db.transaction(BLOB_STORAGE_STORE_NAME, "readwrite");
      const store = tx.objectStore(BLOB_STORAGE_STORE_NAME);
      const txDone = waitTransaction(tx);
      const allRaw = await runRequest(store.getAll());
      const entries = (Array.isArray(allRaw) ? allRaw : []).filter(isBlobStorageEntry);
      const merged = [...entries.filter((existing) => existing.key !== entry.key), entry];
      const evicted = selectKeysToEvict(merged, maxEntries, maxTotalBytes, entry.key);
      store.put(entry);
      for (const evictedKey of evicted) {
        store.delete(evictedKey);
      }
      await txDone;
      return true;
    } catch {
      return putMemory(entry);
    }
  };

  const get = async (key: string): Promise<BlobStorageEntry | null> => {
    const trimmedKey = key.trim();
    if (trimmedKey.length === 0) {
      return null;
    }
    if (idbUnavailable) {
      const existing = memoryFallback.get(trimmedKey) ?? null;
      if (!existing) return null;
      const touched: BlobStorageEntry = { ...existing, lastAccessedAt: now() };
      memoryFallback.set(trimmedKey, touched);
      return touched;
    }
    try {
      const db = await openDb();
      const readTx = db.transaction(BLOB_STORAGE_STORE_NAME, "readonly");
      const raw = await runRequest(readTx.objectStore(BLOB_STORAGE_STORE_NAME).get(trimmedKey));
      if (!isBlobStorageEntry(raw)) {
        return memoryFallback.get(trimmedKey) ?? null;
      }
      const touched: BlobStorageEntry = { ...raw, lastAccessedAt: now() };
      try {
        const touchTx = db.transaction(BLOB_STORAGE_STORE_NAME, "readwrite");
        const done = waitTransaction(touchTx);
        touchTx.objectStore(BLOB_STORAGE_STORE_NAME).put(touched);
        await done;
      } catch {
        // Touch updates are best-effort LRU hints; returning the value still succeeds.
      }
      return touched;
    } catch {
      const existing = memoryFallback.get(trimmedKey) ?? null;
      if (!existing) return null;
      const touched: BlobStorageEntry = { ...existing, lastAccessedAt: now() };
      memoryFallback.set(trimmedKey, touched);
      return touched;
    }
  };

  const getString = async (key: string): Promise<string | null> => {
    const entry = await get(key);
    if (!entry) return null;
    if (typeof entry.value === "string") return entry.value;
    return new TextDecoder().decode(entry.value);
  };

  const remove = async (key: string): Promise<void> => {
    memoryFallback.delete(key);
    if (idbUnavailable) return;
    try {
      const db = await openDb();
      const tx = db.transaction(BLOB_STORAGE_STORE_NAME, "readwrite");
      const done = waitTransaction(tx);
      tx.objectStore(BLOB_STORAGE_STORE_NAME).delete(key);
      await done;
    } catch {
      // Ignore deletion errors when IDB is unavailable.
    }
  };

  const deleteMatching = async (predicate: (entry: BlobStorageEntry) => boolean): Promise<void> => {
    for (const [key, entry] of memoryFallback.entries()) {
      if (predicate(entry)) {
        memoryFallback.delete(key);
      }
    }
    if (idbUnavailable) return;
    try {
      const db = await openDb();
      const tx = db.transaction(BLOB_STORAGE_STORE_NAME, "readwrite");
      const store = tx.objectStore(BLOB_STORAGE_STORE_NAME);
      const done = waitTransaction(tx);
      const allRaw = await runRequest(store.getAll());
      for (const candidate of Array.isArray(allRaw) ? allRaw : []) {
        if (isBlobStorageEntry(candidate) && predicate(candidate)) {
          store.delete(candidate.key);
        }
      }
      await done;
    } catch {
      // Ignore cleanup failures in degraded environments.
    }
  };

  const clear = async (): Promise<void> => {
    memoryFallback.clear();
    if (idbUnavailable) return;
    try {
      const db = await openDb();
      const tx = db.transaction(BLOB_STORAGE_STORE_NAME, "readwrite");
      const done = waitTransaction(tx);
      tx.objectStore(BLOB_STORAGE_STORE_NAME).clear();
      await done;
    } catch {
      // Ignore clear failures in degraded environments.
    }
  };

  const stats = async (): Promise<BlobStorageStats> => {
    if (idbUnavailable) {
      let totalBytes = 0;
      for (const entry of memoryFallback.values()) {
        totalBytes += entry.bytes;
      }
      return { count: memoryFallback.size, totalBytes };
    }
    try {
      const db = await openDb();
      const tx = db.transaction(BLOB_STORAGE_STORE_NAME, "readonly");
      const allRaw = await runRequest(tx.objectStore(BLOB_STORAGE_STORE_NAME).getAll());
      const entries = (Array.isArray(allRaw) ? allRaw : []).filter(isBlobStorageEntry);
      let totalBytes = 0;
      for (const entry of entries) {
        totalBytes += entry.bytes;
      }
      return { count: entries.length, totalBytes };
    } catch {
      let totalBytes = 0;
      for (const entry of memoryFallback.values()) {
        totalBytes += entry.bytes;
      }
      return { count: memoryFallback.size, totalBytes };
    }
  };

  return {
    isPersistent: () => !idbUnavailable,
    put,
    get,
    getString,
    delete: remove,
    deleteByPrefix: (prefix) => deleteMatching((entry) => entry.key.startsWith(prefix)),
    deleteByNamespace: (namespace) => deleteMatching((entry) => entry.namespace === namespace),
    clear,
    stats,
  };
}

export const appBlobStorage: BlobStorage = createBlobStorage();
