import {
  ConnectionCatalogDocument,
  type ConnectionCatalogDocument as ConnectionCatalogDocumentType,
  EMPTY_CONNECTION_CATALOG_DOCUMENT,
  ORCHESTRATION_CACHE_SCHEMA_VERSION,
  StoredOrchestrationShellSnapshot,
  StoredOrchestrationThreadSnapshot,
  decodeOrDiscardOrchestrationCache,
  decodeStoredThreadSnapshot,
  putRemoteDpopTokenInCatalog,
  registerConnectionInCatalog,
  removeCatalogValue,
  removeConnectionFromCatalog,
  setConnectionEnabledInCatalog,
  setRoutesInCatalog,
  replaceCatalogValue,
  Persistence,
  makeStoredShellSnapshotEncoder,
  makeStoredThreadSnapshotEncoder,
  makeThreadCacheWriteOrder,
} from "@prismux/client-runtime/platform";
import { TokenStore } from "@prismux/client-runtime/authorization";
import { msg } from "gt-react";
import {
  ConnectionCredential,
  ConnectionTransientError,
  ConnectionBlockedError,
  CredentialStore,
  ProfileStore,
  PullRequestRoutingPermissions,
  StoredPullRequestRoutingPermission,
  pullRequestRoutingConnectionKey,
  pullRequestRoutingPermissionFor,
} from "@prismux/client-runtime/connection";
import { EnvironmentQueryStore } from "@prismux/client-runtime/state/query-persistence";
import { EnvironmentId, ServerConfig, ThreadId, VcsListRefsResult } from "@prismux/core-contracts";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import { m } from "../i18n/messages";
import { projectFaviconCache } from "../assets/projectFaviconCache";

const DATABASE_NAME = "prismux:connection-runtime";
const DATABASE_VERSION = 6;
const CATALOG_STORE_NAME = "catalog";
const SHELL_STORE_NAME = "shell";
const THREAD_STORE_NAME = "thread";
const THREAD_BOUNDS_INDEX_NAME = "access-updated-bytes";
const SERVER_CONFIG_STORE_NAME = "server-config";
const VCS_REFS_STORE_NAME = "vcs-refs";
const QUERY_STORE_NAME = "query";
const QUERY_UPDATED_INDEX_NAME = "environment-updated";
const QUERY_MAX_ROWS = 256;
const QUERY_MAX_BYTES = 32 * 1024 * 1024;
const QUERY_MAX_PAYLOAD_BYTES = 4 * 1024 * 1024;
const QUERY_MAX_AGE_MS = 30 * 24 * 60 * 60_000;
export const THREAD_CACHE_MAX_ROWS = 80;
export const THREAD_CACHE_MAX_BYTES = 64 * 1024 * 1024;
export const THREAD_CACHE_MAX_AGE_MS = 30 * 24 * 60 * 60_000;
export const VCS_REFS_CACHE_MAX_ROWS = 200;
export const VCS_REFS_CACHE_MAX_AGE_MS = 7 * 24 * 60 * 60_000;
export const CORRUPT_CATALOG_BACKUP_MAX_AGE_MS = 7 * 24 * 60 * 60_000;
export const CORRUPT_CATALOG_BACKUP_MAX_COUNT = 3;
const BROWSER_SESSION_CREDENTIALS_KEY = "prismux:browser-session-credentials:v1";
// A stats answer saves one row per listed PR, so the bounds index is walked once per batch of
// saves. Each walk trims a batch below the caps, so the caps hold between walks. The batch count
// lives in the database, so tabs sharing it share one count.
const QUERY_PRUNE_BATCH_ROWS = 32;
const QUERY_PRUNE_BATCH_BYTES = 1024 * 1024;
const CATALOG_KEY = "document";
const StoredShellSnapshot = StoredOrchestrationShellSnapshot;
const StoredShellSnapshotJson = Schema.fromJsonString(StoredShellSnapshot);
const StoredServerConfig = Schema.Struct({
  schemaVersion: Schema.Literal(1),
  environmentId: EnvironmentId,
  config: ServerConfig,
});
const StoredServerConfigJson = Schema.fromJsonString(StoredServerConfig);
const StoredVcsRefs = Schema.Struct({
  schemaVersion: Schema.Literal(1),
  environmentId: EnvironmentId,
  cwd: Schema.String,
  refs: VcsListRefsResult,
});
const StoredVcsRefsJson = Schema.fromJsonString(StoredVcsRefs);
const StoredThreadCacheEnvelope = Schema.Struct({
  environmentId: Schema.String,
  threadId: Schema.String,
  payload: Schema.String,
  updatedAt: Schema.Number,
  lastAccessedAt: Schema.Number,
  bytes: Schema.Number,
});
type StoredThreadCacheEnvelope = typeof StoredThreadCacheEnvelope.Type;
const isStoredThreadCacheEnvelope = Schema.is(StoredThreadCacheEnvelope);
const decodeLegacyThreadIdentity = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    StoredOrchestrationThreadSnapshot.mapFields(({ environmentId, threadId }) => ({
      environmentId,
      threadId,
    })),
  ),
);

const StoredVcsRefsCacheEnvelope = Schema.Struct({
  environmentId: Schema.String,
  cwd: Schema.String,
  payload: Schema.String,
  updatedAt: Schema.Number,
});
type StoredVcsRefsCacheEnvelope = typeof StoredVcsRefsCacheEnvelope.Type;
const isStoredVcsRefsCacheEnvelope = Schema.is(StoredVcsRefsCacheEnvelope);

const isStoredQuery = Schema.is(
  Schema.Struct({ environmentId: Schema.String, payload: Schema.String, updatedAt: Schema.Number }),
);
const isQueryBatch = Schema.is(Schema.Struct({ rows: Schema.Number, bytes: Schema.Number }));
const ConnectionCatalogDocumentJson = Schema.fromJsonString(ConnectionCatalogDocument);
const decodeConnectionCatalogDocument = Schema.decodeUnknownEffect(ConnectionCatalogDocumentJson);
const encodeConnectionCatalogDocument = Schema.encodeEffect(ConnectionCatalogDocumentJson);
const decodeStoredShellSnapshot = Schema.decodeUnknownEffect(StoredShellSnapshotJson);
const decodeStoredServerConfig = Schema.decodeUnknownEffect(StoredServerConfigJson);
const encodeStoredServerConfig = Schema.encodeEffect(StoredServerConfigJson);
const decodeStoredVcsRefs = Schema.decodeUnknownEffect(StoredVcsRefsJson);
const encodeStoredVcsRefs = Schema.encodeEffect(StoredVcsRefsJson);
const StoredBrowserSessionCredentialsJson = Schema.fromJsonString(
  Schema.Record(Schema.String, ConnectionCredential),
);
const decodeBrowserSessionCredentials = Schema.decodeUnknownOption(
  StoredBrowserSessionCredentialsJson,
);
const encodeBrowserSessionCredentials = Schema.encodeOption(StoredBrowserSessionCredentialsJson);
const utf8Encoder = new TextEncoder();

const CATALOG_FAILURE = {
  open: msg("Could not open the local connection catalog: {cause}"),
  read: msg("Could not read the local connection catalog: {cause}"),
  write: msg("Could not write the local connection catalog: {cause}"),
  remove: msg("Could not remove the local connection catalog: {cause}"),
  decode: msg("Could not decode the local connection catalog: {cause}"),
  encode: msg("Could not encode the local connection catalog: {cause}"),
  load: msg("Could not load the local connection catalog: {cause}"),
  save: msg("Could not save the local connection catalog: {cause}"),
  "save pull request routing permissions in": msg(
    "Could not save pull request routing permissions in the local connection catalog: {cause}",
  ),
};

function catalogError(operation: keyof typeof CATALOG_FAILURE, cause: unknown) {
  return new ConnectionTransientError({
    reason: "remote-unavailable",
    detail: m(CATALOG_FAILURE[operation], { cause: String(cause) }),
  });
}

const PERSISTENCE_FAILURE = {
  "list-targets": msg("Could not list targets: {cause}"),
  "list-disabled-targets": msg("Could not list disabled targets: {cause}"),
  "register-connection": msg("Could not register connection: {cause}"),
  "set-connection-routes": msg("Could not set connection routes: {cause}"),
  "remove-connection": msg("Could not remove connection: {cause}"),
  "set-connection-enabled": msg("Could not set connection enabled: {cause}"),
  "load-shell": msg("Could not load shell: {cause}"),
  "save-shell": msg("Could not save shell: {cause}"),
  "load-thread": msg("Could not load thread: {cause}"),
  "save-thread": msg("Could not save thread: {cause}"),
  "remove-thread": msg("Could not remove thread: {cause}"),
  "load-server-config": msg("Could not load server config: {cause}"),
  "save-server-config": msg("Could not save server config: {cause}"),
  "load-vcs-refs": msg("Could not load vcs refs: {cause}"),
  "save-vcs-refs": msg("Could not save vcs refs: {cause}"),
  "remove-vcs-refs": msg("Could not remove vcs refs: {cause}"),
  "clear-vcs-refs": msg("Could not clear vcs refs: {cause}"),
  "clear-environment": msg("Could not clear environment: {cause}"),
};

function persistenceError(operation: keyof typeof PERSISTENCE_FAILURE, cause: unknown) {
  return new Persistence.ConnectionPersistenceError({
    operation,
    message: m(PERSISTENCE_FAILURE[operation], { cause: String(cause) }),
  });
}

// 索引自动覆盖已有的快照信封。只读尚未带元数据的旧字符串，避免升级时把整库正文拉到主线程。
function indexThreadCache(store: IDBObjectStore, nowMs: number) {
  const index = store.createIndex(THREAD_BOUNDS_INDEX_NAME, [
    "lastAccessedAt",
    "updatedAt",
    "bytes",
  ]);
  const keys = store.getAllKeys();
  const indexed = index.getAllKeys();
  indexed.addEventListener("success", () => {
    const known = new Set(indexed.result);
    for (const key of keys.result) {
      if (known.has(key)) continue;
      const request = store.get(key);
      request.addEventListener("success", () => {
        const payload: unknown = request.result;
        if (typeof payload !== "string") return;
        const identity = decodeLegacyThreadIdentity(payload);
        if (Option.isNone(identity)) {
          // 缺失归属信息的旧字符串无法安全恢复，也无法纳入索引配额。
          store.delete(key);
          return;
        }
        const { environmentId, threadId } = identity.value;
        if (key !== threadCacheKey(environmentId, threadId)) return;
        store.put(
          {
            environmentId,
            threadId,
            payload,
            updatedAt: nowMs,
            lastAccessedAt: 0,
            bytes: utf8Encoder.encode(payload).byteLength,
          } satisfies StoredThreadCacheEnvelope,
          key,
        );
      });
    }
  });
}

const openDatabase = Effect.fn("web.connectionStorage.openDatabase")(function* () {
  const nowMs = yield* Clock.currentTimeMillis;
  return yield* Effect.callback<IDBDatabase, ConnectionTransientError>((resume) => {
    if (typeof indexedDB === "undefined") {
      resume(
        Effect.fail(
          catalogError("open", m(msg("IndexedDB is unavailable in this browser context."))),
        ),
      );
      return;
    }
    try {
      const request = indexedDB.open(DATABASE_NAME, DATABASE_VERSION);
      request.addEventListener("upgradeneeded", () => {
        if (!request.result.objectStoreNames.contains(CATALOG_STORE_NAME)) {
          request.result.createObjectStore(CATALOG_STORE_NAME);
        }
        if (!request.result.objectStoreNames.contains(SHELL_STORE_NAME)) {
          request.result.createObjectStore(SHELL_STORE_NAME);
        }
        const threads = request.result.objectStoreNames.contains(THREAD_STORE_NAME)
          ? request.transaction!.objectStore(THREAD_STORE_NAME)
          : request.result.createObjectStore(THREAD_STORE_NAME);
        if (!threads.indexNames.contains(THREAD_BOUNDS_INDEX_NAME))
          indexThreadCache(threads, nowMs);
        if (!request.result.objectStoreNames.contains(SERVER_CONFIG_STORE_NAME)) {
          request.result.createObjectStore(SERVER_CONFIG_STORE_NAME);
        }
        if (!request.result.objectStoreNames.contains(VCS_REFS_STORE_NAME)) {
          request.result.createObjectStore(VCS_REFS_STORE_NAME);
        }
        if (!request.result.objectStoreNames.contains(QUERY_STORE_NAME)) {
          request.result
            .createObjectStore(QUERY_STORE_NAME)
            .createIndex(QUERY_UPDATED_INDEX_NAME, ["environmentId", "updatedAt", "bytes"]);
        }
      });
      request.addEventListener("error", () => {
        resume(
          Effect.fail(catalogError("open", request.error ?? m(msg("Unknown IndexedDB error")))),
        );
      });
      request.addEventListener("success", () => {
        resume(Effect.succeed(request.result));
      });
    } catch (cause) {
      resume(Effect.fail(catalogError("open", cause)));
    }
  });
});

interface DatabaseHandle {
  readonly get: Effect.Effect<IDBDatabase, ConnectionTransientError>;
  readonly invalidate: (database: IDBDatabase) => Effect.Effect<void>;
}

const makeDatabaseHandle = Effect.fn("web.connectionStorage.makeDatabaseHandle")(function* () {
  const lock = yield* Semaphore.make(1);
  let current: IDBDatabase | null = null;
  const forget = (database: IDBDatabase) => {
    if (current === database) current = null;
  };
  const get = Effect.suspend(() =>
    current !== null
      ? Effect.succeed(current)
      : lock.withPermits(1)(
          Effect.gen(function* () {
            if (current !== null) return current;
            const opened = yield* openDatabase();
            current = opened;
            opened.addEventListener("close", () => forget(opened));
            // Another tab upgrading the schema waits on this connection.
            opened.addEventListener("versionchange", () => {
              forget(opened);
              opened.close();
            });
            return opened;
          }),
        ),
  );
  const close = lock.withPermits(1)(
    Effect.sync(() => {
      current?.close();
      current = null;
    }),
  );
  const handle: DatabaseHandle = {
    get,
    invalidate: (database) => Effect.sync(() => forget(database)),
  };
  return { handle, close };
});

// Browsers can omit close events; retry InvalidStateError with a fresh connection.
function withDatabase<A>(
  database: DatabaseHandle,
  use: (opened: IDBDatabase) => Effect.Effect<A, ConnectionTransientError>,
) {
  const closedConnection = Symbol("closedConnection");
  const attempt = Effect.flatMap(database.get, (opened) =>
    use(opened).pipe(
      Effect.catchIf(
        (error) => error.detail.includes("InvalidStateError"),
        (error) =>
          database
            .invalidate(opened)
            .pipe(Effect.andThen(Effect.fail({ [closedConnection]: error } as const))),
      ),
    ),
  );
  return attempt.pipe(
    Effect.catchIf(
      (error): error is { readonly [closedConnection]: ConnectionTransientError } =>
        closedConnection in error,
      () => Effect.flatMap(database.get, use),
    ),
  );
}

function readDatabaseValueOnConnection(
  database: IDBDatabase,
  storeName: string,
  key: IDBValidKey,
  update?: (store: IDBObjectStore, raw: unknown) => unknown,
) {
  return Effect.callback<unknown, ConnectionTransientError>((resume) => {
    try {
      const store = database
        .transaction(storeName, update ? "readwrite" : "readonly")
        .objectStore(storeName);
      const request = store.get(key);
      request.addEventListener("error", () => {
        resume(
          Effect.fail(
            catalogError("read", request.error ?? m(msg("Unknown IndexedDB read error"))),
          ),
        );
      });
      request.addEventListener("success", () => {
        try {
          resume(Effect.succeed(update ? update(store, request.result) : request.result));
        } catch (cause) {
          resume(Effect.fail(catalogError("read", cause)));
        }
      });
    } catch (cause) {
      resume(Effect.fail(catalogError("read", cause)));
    }
  }).pipe(Effect.withSpan("web.connectionStorage.readDatabaseValue"));
}

function writeDatabaseValueOnConnection(
  database: IDBDatabase,
  storeName: string,
  key: IDBValidKey,
  value: unknown,
) {
  return Effect.callback<void, ConnectionTransientError>((resume) => {
    try {
      const transaction = database.transaction(storeName, "readwrite");
      // Commit failures can fire abort without error; every failed write fires abort.
      transaction.addEventListener("abort", () => {
        resume(
          Effect.fail(
            catalogError("write", transaction.error ?? m(msg("Unknown IndexedDB write error"))),
          ),
        );
      });
      transaction.addEventListener("complete", () => {
        resume(Effect.void);
      });
      transaction.objectStore(storeName).put(value, key);
    } catch (cause) {
      resume(Effect.fail(catalogError("write", cause)));
    }
  }).pipe(Effect.withSpan("web.connectionStorage.writeDatabaseValue"));
}

function removeDatabaseValueOnConnection(
  database: IDBDatabase,
  storeName: string,
  key: IDBValidKey,
  matches?: (current: unknown) => boolean,
) {
  return Effect.callback<void, ConnectionTransientError>((resume) => {
    try {
      const transaction = database.transaction(storeName, "readwrite");
      transaction.addEventListener("abort", () => {
        resume(
          Effect.fail(
            catalogError("remove", transaction.error ?? m(msg("Unknown IndexedDB remove error"))),
          ),
        );
      });
      transaction.addEventListener("complete", () => {
        resume(Effect.void);
      });
      const store = transaction.objectStore(storeName);
      if (matches === undefined) {
        store.delete(key);
      } else {
        const request = store.get(key);
        request.addEventListener("success", () => {
          if (matches(request.result)) store.delete(key);
        });
      }
    } catch (cause) {
      resume(Effect.fail(catalogError("remove", cause)));
    }
  }).pipe(Effect.withSpan("web.connectionStorage.removeDatabaseValue"));
}

function extractEntryEnvironmentId(
  storeName: string,
  key: IDBValidKey,
  value: unknown,
  expectedEnvironmentId: EnvironmentId,
): string | null {
  if (storeName === QUERY_STORE_NAME && key === queryBatchKey(expectedEnvironmentId)) {
    return expectedEnvironmentId;
  }
  if (value && typeof value === "object" && "environmentId" in value) {
    const candidate = (value as { environmentId?: unknown }).environmentId;
    if (typeof candidate === "string") {
      return candidate;
    }
  }
  if (typeof value === "string") {
    try {
      const parsed = JSON.parse(value) as { environmentId?: unknown } | null;
      if (parsed && typeof parsed === "object" && typeof parsed.environmentId === "string") {
        return parsed.environmentId;
      }
    } catch {
      // Unparseable legacy value falls through to strict key check below.
    }
  }
  return null;
}

function entryBelongsToEnvironment(
  storeName: string,
  key: IDBValidKey,
  value: unknown,
  environmentId: EnvironmentId,
): boolean {
  const embedded = extractEntryEnvironmentId(storeName, key, value, environmentId);
  if (embedded !== null) {
    return embedded === environmentId;
  }
  if (typeof key !== "string") {
    return false;
  }
  const prefix = `${environmentId}:`;
  if (!key.startsWith(prefix)) {
    return false;
  }
  if (storeName === QUERY_STORE_NAME) {
    return key === queryBatchKey(environmentId) || key.startsWith(`${environmentId}:v1:`);
  }
  // Corrupt unparseable entry without embedded environmentId: only delete if suffix has no nested prefix ambiguity.
  const rest = key.slice(prefix.length);
  return rest.length > 0 && !rest.includes(":");
}

function removeEnvironmentValuesOnConnection(
  database: IDBDatabase,
  storeName: string,
  environmentId: EnvironmentId,
) {
  return Effect.callback<void, ConnectionTransientError>((resume) => {
    try {
      const range = IDBKeyRange.bound(`${environmentId}:`, `${environmentId}:\uffff`);
      const transaction = database.transaction(storeName, "readwrite");
      transaction.addEventListener("abort", () => {
        resume(
          Effect.fail(
            catalogError("remove", transaction.error ?? m(msg("Unknown IndexedDB cursor error"))),
          ),
        );
      });
      transaction.addEventListener("complete", () => {
        resume(Effect.void);
      });
      const request = transaction.objectStore(storeName).openCursor(range);
      request.addEventListener("error", () => {
        resume(
          Effect.fail(
            catalogError("remove", request.error ?? m(msg("Unknown IndexedDB cursor error"))),
          ),
        );
      });
      request.addEventListener("success", () => {
        const cursor = request.result;
        if (cursor === null) {
          return;
        }
        try {
          if (entryBelongsToEnvironment(storeName, cursor.key, cursor.value, environmentId)) {
            cursor.delete();
          }
          cursor.continue();
        } catch (cause) {
          resume(Effect.fail(catalogError("remove", cause)));
        }
      });
    } catch (cause) {
      resume(Effect.fail(catalogError("remove", cause)));
    }
  }).pipe(Effect.withSpan("web.connectionStorage.removeEnvironmentValues"));
}

interface ThreadCacheLimits {
  readonly maxRows: number;
  readonly maxBytes: number;
  readonly maxAgeMs: number;
}

interface VcsRefsCacheLimits {
  readonly maxRows: number;
  readonly maxAgeMs: number;
}

const DEFAULT_THREAD_CACHE_LIMITS: ThreadCacheLimits = {
  maxRows: THREAD_CACHE_MAX_ROWS,
  maxBytes: THREAD_CACHE_MAX_BYTES,
  maxAgeMs: THREAD_CACHE_MAX_AGE_MS,
};

const DEFAULT_VCS_REFS_CACHE_LIMITS: VcsRefsCacheLimits = {
  maxRows: VCS_REFS_CACHE_MAX_ROWS,
  maxAgeMs: VCS_REFS_CACHE_MAX_AGE_MS,
};

function saveAndPruneThreadOnConnection(
  database: IDBDatabase,
  key: string,
  envelope: StoredThreadCacheEnvelope,
  nowMs: number,
  limits: ThreadCacheLimits,
) {
  return Effect.callback<void, ConnectionTransientError>((resume) => {
    try {
      const transaction = database.transaction(THREAD_STORE_NAME, "readwrite");
      transaction.addEventListener("abort", () => {
        resume(
          Effect.fail(
            catalogError("write", transaction.error ?? m(msg("Unknown IndexedDB write error"))),
          ),
        );
      });
      transaction.addEventListener("complete", () => {
        resume(Effect.void);
      });
      const store = transaction.objectStore(THREAD_STORE_NAME);
      store.put(envelope, key);

      const entries: Array<{
        readonly key: IDBValidKey;
        readonly lastAccessedAt: number;
        readonly updatedAt: number;
        readonly bytes: number;
      }> = [];
      const cursorRequest = store.index(THREAD_BOUNDS_INDEX_NAME).openKeyCursor();
      cursorRequest.addEventListener("error", () => {
        // Entry was written; best-effort pruning skips on cursor error.
      });
      cursorRequest.addEventListener("success", () => {
        const cursor = cursorRequest.result;
        if (cursor !== null) {
          const [lastAccessedAt, updatedAt, bytes] = cursor.key as [number, number, number];
          if (
            Number.isFinite(lastAccessedAt) &&
            Number.isFinite(updatedAt) &&
            Number.isFinite(bytes)
          ) {
            entries.push({ key: cursor.primaryKey, lastAccessedAt, updatedAt, bytes });
          }
          cursor.continue();
          return;
        }

        const cutoff = nowMs - limits.maxAgeMs;
        const surviving: typeof entries = [];
        for (const item of entries) {
          if (item.key !== key && item.updatedAt > 0 && item.updatedAt < cutoff) {
            store.delete(item.key);
          } else {
            surviving.push(item);
          }
        }

        const ordered = surviving.toSorted((left, right) => {
          if (left.key === key) return -1;
          if (right.key === key) return 1;
          return right.lastAccessedAt - left.lastAccessedAt;
        });

        let keptRows = 0;
        let keptBytes = 0;
        for (const item of ordered) {
          const isProtected = item.key === key;
          keptRows += 1;
          keptBytes += item.bytes;
          if (!isProtected && (keptRows > limits.maxRows || keptBytes > limits.maxBytes)) {
            store.delete(item.key);
          }
        }
      });
    } catch (cause) {
      resume(Effect.fail(catalogError("write", cause)));
    }
  }).pipe(Effect.withSpan("web.connectionStorage.saveAndPruneThread"));
}

function saveAndPruneVcsRefsOnConnection(
  database: IDBDatabase,
  key: string,
  envelope: StoredVcsRefsCacheEnvelope,
  nowMs: number,
  limits: VcsRefsCacheLimits,
) {
  return Effect.callback<void, ConnectionTransientError>((resume) => {
    try {
      const transaction = database.transaction(VCS_REFS_STORE_NAME, "readwrite");
      transaction.addEventListener("abort", () => {
        resume(
          Effect.fail(
            catalogError("write", transaction.error ?? m(msg("Unknown IndexedDB write error"))),
          ),
        );
      });
      transaction.addEventListener("complete", () => {
        resume(Effect.void);
      });
      const store = transaction.objectStore(VCS_REFS_STORE_NAME);
      store.put(envelope, key);

      const entries: Array<{ readonly key: IDBValidKey; readonly updatedAt: number }> = [];
      const cursorRequest = store.openCursor();
      cursorRequest.addEventListener("success", () => {
        const cursor = cursorRequest.result;
        if (cursor !== null) {
          const val: unknown = cursor.value;
          entries.push({
            key: cursor.primaryKey,
            updatedAt: isStoredVcsRefsCacheEnvelope(val) ? val.updatedAt : 0,
          });
          cursor.continue();
          return;
        }

        const cutoff = nowMs - limits.maxAgeMs;
        const surviving: typeof entries = [];
        for (const item of entries) {
          if (item.key !== key && item.updatedAt > 0 && item.updatedAt < cutoff) {
            store.delete(item.key);
          } else {
            surviving.push(item);
          }
        }

        const ordered = surviving.toSorted((left, right) => {
          if (left.key === key) return -1;
          if (right.key === key) return 1;
          return right.updatedAt - left.updatedAt;
        });

        for (let index = limits.maxRows; index < ordered.length; index += 1) {
          const candidate = ordered[index];
          if (candidate && candidate.key !== key) {
            store.delete(candidate.key);
          }
        }
      });
    } catch (cause) {
      resume(Effect.fail(catalogError("write", cause)));
    }
  }).pipe(Effect.withSpan("web.connectionStorage.saveAndPruneVcsRefs"));
}

function parseCorruptCatalogBackupTimestamp(key: IDBValidKey): number | null {
  if (typeof key !== "string") {
    return null;
  }
  const match = /^(?:document|catalog):corrupt:(\d+)$/.exec(key);
  if (!match) {
    return key.startsWith("catalog:corrupt:") || key.startsWith(`${CATALOG_KEY}:corrupt:`)
      ? 0
      : null;
  }
  const parsed = Number(match[1]);
  return Number.isFinite(parsed) ? parsed : 0;
}

function pruneExpiredCorruptCatalogBackupsOnConnection(database: IDBDatabase, nowMs: number) {
  return Effect.callback<void, ConnectionTransientError>((resume) => {
    try {
      const transaction = database.transaction(CATALOG_STORE_NAME, "readwrite");
      transaction.addEventListener("abort", () => {
        resume(Effect.void);
      });
      transaction.addEventListener("complete", () => {
        resume(Effect.void);
      });
      const store = transaction.objectStore(CATALOG_STORE_NAME);
      if (typeof store.openCursor !== "function") {
        return;
      }
      const backups: Array<{ readonly key: IDBValidKey; readonly timestamp: number }> = [];
      const request = store.openCursor();
      request.addEventListener("success", () => {
        const cursor = request.result;
        if (cursor !== null) {
          const timestamp = parseCorruptCatalogBackupTimestamp(cursor.primaryKey);
          if (timestamp !== null) {
            backups.push({ key: cursor.primaryKey, timestamp });
          }
          cursor.continue();
          return;
        }
        const cutoff = nowMs - CORRUPT_CATALOG_BACKUP_MAX_AGE_MS;
        const ordered = backups.toSorted((left, right) => right.timestamp - left.timestamp);
        for (let index = 0; index < ordered.length; index += 1) {
          const item = ordered[index]!;
          if (index >= CORRUPT_CATALOG_BACKUP_MAX_COUNT || item.timestamp < cutoff) {
            store.delete(item.key);
          }
        }
      });
    } catch {
      resume(Effect.void);
    }
  }).pipe(Effect.withSpan("web.connectionStorage.pruneExpiredCorruptCatalogBackups"));
}

// Mirrors mobile's pull-request cache bounds, per environment.
function saveQueryOnConnection(
  database: IDBDatabase,
  environmentId: EnvironmentId,
  key: string,
  payload: string,
  updatedAt: number,
) {
  return Effect.callback<void, ConnectionTransientError>((resume) => {
    try {
      const bytes = new TextEncoder().encode(payload).length;
      const transaction = database.transaction(QUERY_STORE_NAME, "readwrite");
      transaction.addEventListener("abort", () => {
        resume(
          Effect.fail(
            catalogError("write", transaction.error ?? m(msg("Unknown IndexedDB write error"))),
          ),
        );
      });
      transaction.addEventListener("complete", () => {
        resume(Effect.void);
      });
      const store = transaction.objectStore(QUERY_STORE_NAME);
      // An answer too large to keep must not leave its older copy to paint on the next start.
      if (bytes > QUERY_MAX_PAYLOAD_BYTES) {
        store.delete(queryCacheKey(environmentId, key));
        return;
      }
      store.put({ environmentId, payload, updatedAt, bytes }, queryCacheKey(environmentId, key));
      const batchKey = queryBatchKey(environmentId);
      const batchRequest = store.get(batchKey);
      batchRequest.addEventListener("success", () => {
        const batch: unknown = batchRequest.result;
        const rows = (isQueryBatch(batch) ? batch.rows : 0) + 1;
        const written = (isQueryBatch(batch) ? batch.bytes : 0) + bytes;
        if (
          isQueryBatch(batch) &&
          rows < QUERY_PRUNE_BATCH_ROWS &&
          written < QUERY_PRUNE_BATCH_BYTES
        ) {
          store.put({ rows, bytes: written }, batchKey);
          return;
        }
        store.put({ rows: 0, bytes: 0 }, batchKey);
        const request = store
          .index(QUERY_UPDATED_INDEX_NAME)
          .openKeyCursor(IDBKeyRange.bound([environmentId], [environmentId, []]), "prev");
        let kept = 0;
        let totalBytes = 0;
        request.addEventListener("success", () => {
          const cursor = request.result;
          if (cursor === null) return;
          const [, rowUpdatedAt, rowBytes] = cursor.key as [string, number, number];
          kept += 1;
          totalBytes += rowBytes;
          if (
            kept > QUERY_MAX_ROWS - QUERY_PRUNE_BATCH_ROWS ||
            totalBytes > QUERY_MAX_BYTES - QUERY_PRUNE_BATCH_BYTES ||
            rowUpdatedAt < updatedAt - QUERY_MAX_AGE_MS
          ) {
            store.delete(cursor.primaryKey);
          }
          cursor.continue();
        });
      });
    } catch (cause) {
      resume(Effect.fail(catalogError("write", cause)));
    }
  }).pipe(Effect.withSpan("web.connectionStorage.saveQuery"));
}

function readDatabaseValue(database: DatabaseHandle, storeName: string, key: IDBValidKey) {
  return withDatabase(database, (opened) => readDatabaseValueOnConnection(opened, storeName, key));
}

function writeDatabaseValue(
  database: DatabaseHandle,
  storeName: string,
  key: IDBValidKey,
  value: unknown,
) {
  return withDatabase(database, (opened) =>
    writeDatabaseValueOnConnection(opened, storeName, key, value),
  );
}

function removeDatabaseValue(database: DatabaseHandle, storeName: string, key: IDBValidKey) {
  return withDatabase(database, (opened) =>
    removeDatabaseValueOnConnection(opened, storeName, key),
  );
}

function removeEnvironmentValues(
  database: DatabaseHandle,
  storeName: string,
  environmentId: EnvironmentId,
) {
  return withDatabase(database, (opened) =>
    removeEnvironmentValuesOnConnection(opened, storeName, environmentId),
  );
}

function threadCacheKey(environmentId: EnvironmentId, threadId: ThreadId) {
  return `${environmentId}:${threadId}`;
}

function queryCacheKey(environmentId: EnvironmentId, key: string) {
  return `${environmentId}:v1:${key}`;
}

function queryBatchKey(environmentId: EnvironmentId) {
  return `${environmentId}:batch`;
}

function vcsRefsCacheKey(environmentId: EnvironmentId, cwd: string) {
  return `${environmentId}:${cwd}`;
}

const decodeCatalog = Effect.fn("web.connectionStorage.decodeCatalog")(function* (raw: string) {
  return yield* decodeConnectionCatalogDocument(raw).pipe(
    Effect.mapError((cause) => catalogError("decode", cause)),
  );
});

const encodeCatalog = Effect.fn("web.connectionStorage.encodeCatalog")(function* (
  catalog: ConnectionCatalogDocumentType,
) {
  return yield* encodeConnectionCatalogDocument(catalog).pipe(
    Effect.mapError((cause) => catalogError("encode", cause)),
  );
});

export interface CatalogBackend {
  readonly read: Effect.Effect<string | null, ConnectionTransientError>;
  readonly write: (raw: string) => Effect.Effect<void, ConnectionTransientError>;
  readonly quarantine?: (raw: string) => Effect.Effect<void, ConnectionTransientError>;
}

export function makeCatalogBackend(database: DatabaseHandle): CatalogBackend {
  const bridge = window.desktopBridge;
  if (bridge !== undefined) {
    return {
      read: Effect.tryPromise({
        try: () => bridge.getConnectionCatalog(),
        catch: (cause) => catalogError("load", cause),
      }),
      write: (raw) =>
        Effect.tryPromise({
          try: () => bridge.setConnectionCatalog(raw),
          catch: (cause) => catalogError("save", cause),
        }).pipe(
          Effect.flatMap((stored) =>
            stored
              ? Effect.void
              : Effect.fail(
                  catalogError(
                    "save",
                    m(msg("Desktop secure storage is unavailable in this system context.")),
                  ),
                ),
          ),
        ),
    };
  }

  return {
    read: readDatabaseValue(database, CATALOG_STORE_NAME, CATALOG_KEY).pipe(
      Effect.tap(() =>
        Clock.currentTimeMillis.pipe(
          Effect.flatMap((nowMs) =>
            withDatabase(database, (opened) =>
              pruneExpiredCorruptCatalogBackupsOnConnection(opened, nowMs),
            ),
          ),
          Effect.ignore,
        ),
      ),
      Effect.map((value) => (typeof value === "string" ? value : null)),
    ),
    write: (raw) => writeDatabaseValue(database, CATALOG_STORE_NAME, CATALOG_KEY, raw),
    quarantine: (raw) =>
      Clock.currentTimeMillis.pipe(
        Effect.flatMap((nowMs) =>
          writeDatabaseValue(
            database,
            CATALOG_STORE_NAME,
            `${CATALOG_KEY}:corrupt:${nowMs}`,
            raw,
          ).pipe(
            Effect.tap(() =>
              withDatabase(database, (opened) =>
                pruneExpiredCorruptCatalogBackupsOnConnection(opened, nowMs),
              ).pipe(Effect.ignore),
            ),
          ),
        ),
      ),
  };
}

interface EphemeralBrowserCredentialVault {
  readonly get: (connectionId: string) => Option.Option<ConnectionCredential>;
  readonly put: (connectionId: string, credential: ConnectionCredential) => void;
  readonly remove: (connectionId: string) => void;
  readonly retainOnly: (connectionIds: ReadonlySet<string>) => void;
}

function createEphemeralBrowserCredentialVault(): EphemeralBrowserCredentialVault {
  const memory = new Map<string, ConnectionCredential>();

  const readSessionStorage = (): Record<string, ConnectionCredential> | null => {
    if (typeof window === "undefined") return null;
    try {
      const storage = window.sessionStorage;
      if (!storage) return null;
      const raw = storage.getItem(BROWSER_SESSION_CREDENTIALS_KEY);
      if (!raw) return {};
      return Option.getOrElse(decodeBrowserSessionCredentials(raw), () => ({}));
    } catch {
      return null;
    }
  };

  const writeSessionStorage = (record: Record<string, ConnectionCredential>): void => {
    if (typeof window === "undefined") return;
    try {
      const storage = window.sessionStorage;
      if (!storage) return;
      if (Object.keys(record).length === 0) {
        storage.removeItem(BROWSER_SESSION_CREDENTIALS_KEY);
        return;
      }
      const encoded = encodeBrowserSessionCredentials(record);
      if (Option.isSome(encoded)) {
        storage.setItem(BROWSER_SESSION_CREDENTIALS_KEY, encoded.value);
      }
    } catch {
      // Fall back to in-memory map when sessionStorage is unavailable.
    }
  };

  const loadAll = (): Map<string, ConnectionCredential> => {
    const persisted = readSessionStorage();
    if (persisted !== null) {
      return new Map(Object.entries(persisted));
    }
    return new Map(memory);
  };

  const persistAll = (entries: Map<string, ConnectionCredential>): void => {
    memory.clear();
    for (const [key, value] of entries) {
      memory.set(key, value);
    }
    writeSessionStorage(Object.fromEntries(entries));
  };

  return {
    get: (connectionId) => Option.fromUndefinedOr(loadAll().get(connectionId)),
    put: (connectionId, credential) => {
      const next = loadAll();
      next.set(connectionId, credential);
      persistAll(next);
    },
    remove: (connectionId) => {
      const next = loadAll();
      if (!next.delete(connectionId)) return;
      persistAll(next);
    },
    retainOnly: (connectionIds) => {
      const next = loadAll();
      let changed = false;
      for (const key of next.keys()) {
        if (!connectionIds.has(key)) {
          next.delete(key);
          changed = true;
        }
      }
      if (changed) {
        persistAll(next);
      }
    },
  };
}

function scrubBrowserCatalogSecrets(
  document: ConnectionCatalogDocumentType,
): ConnectionCatalogDocumentType {
  if (document.credentials.length === 0 && document.remoteDpopTokens.length === 0) {
    return document;
  }
  return {
    ...document,
    credentials: [],
    remoteDpopTokens: [],
  };
}

interface CatalogStore {
  readonly read: Effect.Effect<ConnectionCatalogDocumentType, ConnectionTransientError>;
  readonly update: (
    transform: (catalog: ConnectionCatalogDocumentType) => ConnectionCatalogDocumentType,
  ) => Effect.Effect<void, ConnectionTransientError>;
}

export const makeCatalogStore = Effect.fn("web.connectionStorage.makeCatalogStore")(function* (
  backend: CatalogBackend,
) {
  const state = yield* Ref.make<Option.Option<ConnectionCatalogDocumentType>>(Option.none());
  const lock = yield* Semaphore.make(1);

  const loadUnlocked = Effect.fn("web.connectionStorage.loadCatalog")(function* () {
    const cached = yield* Ref.get(state);
    if (Option.isSome(cached)) {
      return cached.value;
    }
    const raw = yield* backend.read;
    let catalog = EMPTY_CONNECTION_CATALOG_DOCUMENT;
    if (raw !== null && raw.trim() !== "") {
      catalog = yield* decodeCatalog(raw).pipe(
        Effect.catch((error) =>
          Effect.gen(function* () {
            yield* Effect.logWarning("Discarding a corrupt web connection catalog.", {
              error: error.message,
            });
            if (backend.quarantine !== undefined) {
              yield* backend.quarantine(raw).pipe(
                Effect.catch((cause) =>
                  Effect.logWarning("Could not quarantine the corrupt web connection catalog.", {
                    error: cause.message,
                  }),
                ),
              );
            }
            const encoded = yield* encodeCatalog(EMPTY_CONNECTION_CATALOG_DOCUMENT);
            yield* backend.write(encoded).pipe(
              Effect.catch((cause) =>
                Effect.logWarning("Could not persist the recovered web connection catalog.", {
                  error: cause.message,
                }),
              ),
            );
            return EMPTY_CONNECTION_CATALOG_DOCUMENT;
          }),
        ),
      );
    }
    yield* Ref.set(state, Option.some(catalog));
    return catalog;
  });

  const read = lock.withPermits(1)(loadUnlocked());
  const update: CatalogStore["update"] = Effect.fn("web.connectionStorage.updateCatalog")(
    function* (transform) {
      yield* lock.withPermits(1)(
        Effect.gen(function* () {
          const next = transform(yield* loadUnlocked());
          yield* backend.write(yield* encodeCatalog(next));
          yield* Ref.set(state, Option.some(next));
        }),
      );
    },
  );

  return { read, update } satisfies CatalogStore;
});

// The stored names predate the rename and stay, so a tab still on an older version and an
// updated one read and revoke the same grants.
const PULL_REQUEST_ROUTING_KEY_PREFIX = "prismux:github-routing:";
const PULL_REQUEST_ROUTING_CHANGED = "prismux:github-routing-changed";
const isStoredPullRequestRoutingPermission = Schema.is(StoredPullRequestRoutingPermission);
const encodeStoredPullRequestRoutingPermission = Schema.encodeSync(
  Schema.fromJsonString(StoredPullRequestRoutingPermission),
);

/** Each grant has its own key so stale tabs and unrelated catalog saves cannot restore trust. */
export function makeBrowserPullRequestRoutingPermissions(
  browser: Pick<Window, "localStorage"> & EventTarget = window,
) {
  const read = (key: string): StoredPullRequestRoutingPermission | null => {
    try {
      const raw = browser.localStorage.getItem(key);
      const value: unknown = raw === null ? null : JSON.parse(raw);
      return isStoredPullRequestRoutingPermission(value) &&
        key === `${PULL_REQUEST_ROUTING_KEY_PREFIX}${value.environmentId}`
        ? value
        : null;
    } catch {
      return null;
    }
  };
  const readAll = (): ReadonlyArray<StoredPullRequestRoutingPermission> => {
    try {
      const values: StoredPullRequestRoutingPermission[] = [];
      const storage = browser.localStorage;
      for (let index = 0; index < storage.length; index++) {
        const key = storage.key(index);
        if (key?.startsWith(PULL_REQUEST_ROUTING_KEY_PREFIX)) {
          const value = read(key);
          if (value !== null) values.push(value);
        }
      }
      return values;
    } catch {
      return [];
    }
  };
  const write = (environmentId: EnvironmentId, value: StoredPullRequestRoutingPermission | null) =>
    Effect.try({
      try: () => {
        const key = `${PULL_REQUEST_ROUTING_KEY_PREFIX}${environmentId}`;
        if (value === null) browser.localStorage.removeItem(key);
        else browser.localStorage.setItem(key, encodeStoredPullRequestRoutingPermission(value));
        browser.dispatchEvent(new Event(PULL_REQUEST_ROUTING_CHANGED));
      },
      catch: (cause) => catalogError("save pull request routing permissions in", cause),
    });
  return PullRequestRoutingPermissions.of({
    get: Effect.fn("PullRequestRoutingPermissions.get")(function (entry) {
      return Effect.sync(() => {
        const value = read(`${PULL_REQUEST_ROUTING_KEY_PREFIX}${entry.target.environmentId}`);
        return pullRequestRoutingPermissionFor(entry, value === null ? [] : [value]);
      });
    }),
    changes: Stream.callback<ReadonlyArray<StoredPullRequestRoutingPermission>>((queue) =>
      Effect.acquireRelease(
        Effect.sync(() => {
          const listener = (event: Event) => {
            if (event.type === "storage") {
              const key = (event as StorageEvent).key;
              if (key !== null && !key?.startsWith(PULL_REQUEST_ROUTING_KEY_PREFIX)) return;
            }
            Queue.offerUnsafe(queue, readAll());
          };
          browser.addEventListener("storage", listener);
          browser.addEventListener(PULL_REQUEST_ROUTING_CHANGED, listener);
          Queue.offerUnsafe(queue, readAll());
          return listener;
        }),
        (listener) =>
          Effect.sync(() => {
            browser.removeEventListener("storage", listener);
            browser.removeEventListener(PULL_REQUEST_ROUTING_CHANGED, listener);
          }),
      ).pipe(Effect.asVoid),
    ),
    set: Effect.fn("PullRequestRoutingPermissions.set")(function* (entry, permission) {
      const connectionKey = pullRequestRoutingConnectionKey(entry);
      if (connectionKey === null)
        return yield* new ConnectionBlockedError({
          reason: "configuration",
          detail: m(msg("This environment does not have a saved connection endpoint.")),
        });
      return yield* write(
        entry.target.environmentId,
        permission === "off"
          ? null
          : {
              environmentId: entry.target.environmentId,
              connectionKey,
              permission,
            },
      );
    }),
    forget: Effect.fn("PullRequestRoutingPermissions.forget")(function (environmentId) {
      return write(environmentId, null);
    }),
  });
}

// MessageChannel yields without nested-timer clamping or background throttling.
const yieldToBrowserTask = Effect.callback<void>((resume) => {
  const { port1, port2 } = new MessageChannel();
  port1.addEventListener(
    "message",
    () => {
      port1.close();
      resume(Effect.void);
    },
    { once: true },
  );
  port1.start();
  port2.postMessage(null);
  // A closed port delivers nothing, so interruption needs no listener bookkeeping.
  return Effect.sync(() => port1.close());
});

export interface ConnectionStorageLayerOptions {
  readonly threadLimits?: Partial<ThreadCacheLimits> | undefined;
  readonly vcsRefsLimits?: Partial<VcsRefsCacheLimits> | undefined;
}

export function makeLayer(options?: ConnectionStorageLayerOptions) {
  const threadLimits: ThreadCacheLimits = {
    ...DEFAULT_THREAD_CACHE_LIMITS,
    ...options?.threadLimits,
  };
  const vcsRefsLimits: VcsRefsCacheLimits = {
    ...DEFAULT_VCS_REFS_CACHE_LIMITS,
    ...options?.vcsRefsLimits,
  };

  return Layer.effectContext(
    Effect.gen(function* () {
      const { handle: database } = yield* Effect.acquireRelease(
        makeDatabaseHandle(),
        (owned) => owned.close,
      );
      const hasDesktopSecureStorage =
        typeof window !== "undefined" && window.desktopBridge !== undefined;
      const browserCredentialVault = createEphemeralBrowserCredentialVault();
      const ephemeralRemoteTokens = new Map<
        EnvironmentId,
        ConnectionCatalogDocumentType["remoteDpopTokens"][number]
      >();
      const catalog = yield* makeCatalogStore(makeCatalogBackend(database));
      const pullRequestRoutingPermissions = makeBrowserPullRequestRoutingPermissions();
      // Remembers each thread row's encoding, so a save only encodes rows that changed.
      const encodeStoredShellSnapshot = makeStoredShellSnapshotEncoder({
        yieldToHost: yieldToBrowserTask,
      });
      const encodeStoredThreadSnapshot = makeStoredThreadSnapshotEncoder({
        format: "full",
        yieldToHost: yieldToBrowserTask,
      });
      const threadWriteOrder = makeThreadCacheWriteOrder();

      const targetStore = Persistence.ConnectionTargetStore.of({
        list: catalog.read.pipe(
          Effect.map((document) => document.targets),
          Effect.mapError((cause) => persistenceError("list-targets", cause)),
        ),
        listDisabled: catalog.read.pipe(
          Effect.map((document) => document.disabledEnvironmentIds),
          Effect.mapError((cause) => persistenceError("list-disabled-targets", cause)),
        ),
      });
      const registrationStore = Persistence.ConnectionRegistrationStore.of({
        register: Effect.fn("Persistence.ConnectionRegistrationStore.register")(
          function (registration, routes) {
            return Effect.gen(function* () {
              if (!hasDesktopSecureStorage) {
                if (
                  registration._tag === "BearerConnectionRegistration" ||
                  registration._tag === "SshConnectionRegistration"
                ) {
                  browserCredentialVault.put(
                    registration.target.connectionId,
                    registration.credential,
                  );
                }
              }
              yield* catalog
                .update((document) => {
                  const updated = registerConnectionInCatalog(document, registration, routes);
                  return hasDesktopSecureStorage ? updated : scrubBrowserCatalogSecrets(updated);
                })
                .pipe(Effect.mapError((cause) => persistenceError("register-connection", cause)));
            });
          },
        ),
        setRoutes: Effect.fn("Persistence.ConnectionRegistrationStore.setRoutes")(
          function (environmentId, routes) {
            return catalog
              .update((document) => {
                const updated = setRoutesInCatalog(document, environmentId, routes);
                if (!hasDesktopSecureStorage) {
                  const activeProfileIds = new Set(updated.profiles.map((p) => p.connectionId));
                  browserCredentialVault.retainOnly(activeProfileIds);
                  return scrubBrowserCatalogSecrets(updated);
                }
                return updated;
              })
              .pipe(Effect.mapError((cause) => persistenceError("set-connection-routes", cause)));
          },
        ),
        remove: Effect.fn("Persistence.ConnectionRegistrationStore.remove")(
          function (environmentId) {
            return catalog
              .update((document) => {
                const updated = removeConnectionFromCatalog(document, environmentId);
                if (!hasDesktopSecureStorage) {
                  const activeProfileIds = new Set(updated.profiles.map((p) => p.connectionId));
                  browserCredentialVault.retainOnly(activeProfileIds);
                  ephemeralRemoteTokens.delete(environmentId);
                  return scrubBrowserCatalogSecrets(updated);
                }
                return updated;
              })
              .pipe(Effect.mapError((cause) => persistenceError("remove-connection", cause)));
          },
        ),
        setEnabled: Effect.fn("Persistence.ConnectionRegistrationStore.setEnabled")(
          function (environmentId, enabled) {
            return catalog
              .update((document) => {
                const updated = setConnectionEnabledInCatalog(document, environmentId, enabled);
                return hasDesktopSecureStorage ? updated : scrubBrowserCatalogSecrets(updated);
              })
              .pipe(Effect.mapError((cause) => persistenceError("set-connection-enabled", cause)));
          },
        ),
      });
      const profileStore = ProfileStore.make({
        get: (connectionId) =>
          catalog.read.pipe(
            Effect.map((document) =>
              Option.fromUndefinedOr(
                document.profiles.find((profile) => profile.connectionId === connectionId),
              ),
            ),
          ),
        put: (profile) =>
          catalog.update((document) => {
            const updated = {
              ...document,
              profiles: replaceCatalogValue(
                document.profiles,
                (value) => value.connectionId,
                profile,
              ),
            };
            return hasDesktopSecureStorage ? updated : scrubBrowserCatalogSecrets(updated);
          }),
        remove: (connectionId) =>
          catalog.update((document) => {
            const updated = {
              ...document,
              profiles: removeCatalogValue(
                document.profiles,
                (value) => value.connectionId,
                connectionId,
              ),
            };
            return hasDesktopSecureStorage ? updated : scrubBrowserCatalogSecrets(updated);
          }),
      });
      // Non-Electron browsers keep bearer credentials in ephemeral sessionStorage/memory rather than permanent plaintext IndexedDB.
      const credentialStore = hasDesktopSecureStorage
        ? CredentialStore.make({
            get: (connectionId) =>
              catalog.read.pipe(
                Effect.map((document) =>
                  Option.fromUndefinedOr(
                    document.credentials.find((entry) => entry.connectionId === connectionId)
                      ?.credential,
                  ),
                ),
              ),
            put: (connectionId, credential) =>
              catalog.update((document) => ({
                ...document,
                credentials: replaceCatalogValue(
                  document.credentials,
                  (value) => value.connectionId,
                  {
                    connectionId,
                    credential,
                  },
                ),
              })),
            remove: (connectionId) =>
              catalog.update((document) => ({
                ...document,
                credentials: removeCatalogValue(
                  document.credentials,
                  (value) => value.connectionId,
                  connectionId,
                ),
              })),
          })
        : CredentialStore.make({
            get: (connectionId) => Effect.sync(() => browserCredentialVault.get(connectionId)),
            put: (connectionId, credential) =>
              Effect.sync(() => browserCredentialVault.put(connectionId, credential)),
            remove: (connectionId) =>
              Effect.sync(() => browserCredentialVault.remove(connectionId)),
          });
      const remoteTokenStore = hasDesktopSecureStorage
        ? TokenStore.make({
            get: (environmentId) =>
              catalog.read.pipe(
                Effect.map((document) =>
                  Option.fromUndefinedOr(
                    document.remoteDpopTokens.find(
                      (token) => token.environmentId === environmentId,
                    ),
                  ),
                ),
              ),
            put: (token) =>
              catalog.update((document) => putRemoteDpopTokenInCatalog(document, token)),
            remove: (environmentId) =>
              catalog.update((document) => ({
                ...document,
                remoteDpopTokens: removeCatalogValue(
                  document.remoteDpopTokens,
                  (value) => value.environmentId,
                  environmentId,
                ),
              })),
          })
        : TokenStore.make({
            get: (environmentId) =>
              Effect.sync(() => Option.fromUndefinedOr(ephemeralRemoteTokens.get(environmentId))),
            put: (token) =>
              Effect.sync(() => {
                ephemeralRemoteTokens.set(token.environmentId, token);
              }),
            remove: (environmentId) =>
              Effect.sync(() => {
                ephemeralRemoteTokens.delete(environmentId);
              }),
          });
      const cacheStore = Persistence.EnvironmentCacheStore.of({
        loadShell: Effect.fn("Persistence.EnvironmentCacheStore.loadShell")(
          function (environmentId) {
            return readDatabaseValue(database, SHELL_STORE_NAME, environmentId).pipe(
              Effect.flatMap((raw) => {
                if (typeof raw !== "string") {
                  return Effect.succeedNone;
                }
                return decodeOrDiscardOrchestrationCache(
                  decodeStoredShellSnapshot(raw).pipe(
                    Effect.mapError((cause) => persistenceError("load-shell", cause)),
                    Effect.map((stored) =>
                      stored.environmentId === environmentId
                        ? Option.some(
                            stored.origin === undefined
                              ? stored.snapshot
                              : { ...stored.snapshot, origin: stored.origin },
                          )
                        : Option.none(),
                    ),
                  ),
                  removeDatabaseValue(database, SHELL_STORE_NAME, environmentId),
                );
              }),
              Effect.mapError((cause) => persistenceError("load-shell", cause)),
            );
          },
        ),
        saveShell: Effect.fn("storage.saveShell")(
          function* (environmentId, snapshot, origin) {
            const encoded = yield* encodeStoredShellSnapshot({
              schemaVersion: ORCHESTRATION_CACHE_SCHEMA_VERSION,
              environmentId,
              snapshot,
              ...(origin === undefined ? {} : { origin }),
            }).pipe(Effect.mapError((cause) => persistenceError("save-shell", cause)));
            yield* writeDatabaseValue(database, SHELL_STORE_NAME, environmentId, encoded);
          },
          Effect.mapError((cause) =>
            cause._tag === "ConnectionPersistenceError"
              ? cause
              : persistenceError("save-shell", cause),
          ),
        ),
        loadServerConfig: Effect.fn("Persistence.EnvironmentCacheStore.loadServerConfig")(
          function* (environmentId) {
            const raw = yield* readDatabaseValue(database, SERVER_CONFIG_STORE_NAME, environmentId);
            if (typeof raw !== "string") {
              return Option.none();
            }
            return yield* decodeOrDiscardOrchestrationCache(
              decodeStoredServerConfig(raw).pipe(
                Effect.mapError((cause) => persistenceError("load-server-config", cause)),
                Effect.map((stored) =>
                  stored.environmentId === environmentId
                    ? Option.some(stored.config)
                    : Option.none(),
                ),
              ),
              removeDatabaseValue(database, SERVER_CONFIG_STORE_NAME, environmentId),
            );
          },
          Effect.mapError((cause) => persistenceError("load-server-config", cause)),
        ),
        saveServerConfig: Effect.fn("storage.saveServerConfig")(
          function* (environmentId, config) {
            const encoded = yield* encodeStoredServerConfig({
              schemaVersion: 1,
              environmentId,
              config,
            }).pipe(Effect.mapError((cause) => persistenceError("save-server-config", cause)));
            yield* writeDatabaseValue(database, SERVER_CONFIG_STORE_NAME, environmentId, encoded);
          },
          Effect.mapError((cause) =>
            cause._tag === "ConnectionPersistenceError"
              ? cause
              : persistenceError("save-server-config", cause),
          ),
        ),
        loadThread: Effect.fn("Persistence.EnvironmentCacheStore.loadThread")(
          function* (environmentId, threadId) {
            const key = threadCacheKey(environmentId, threadId);
            const nowMs = yield* Clock.currentTimeMillis;
            // 读取、过期删除和访问时间更新必须在同一事务，解码让出主线程后旧记录可能已被替换。
            const payload = yield* withDatabase(database, (opened) =>
              readDatabaseValueOnConnection(opened, THREAD_STORE_NAME, key, (store, raw) => {
                if (!isStoredThreadCacheEnvelope(raw)) return raw;
                if (raw.environmentId !== environmentId || raw.threadId !== threadId) return null;
                if (raw.updatedAt < nowMs - threadLimits.maxAgeMs) {
                  store.delete(key);
                  return null;
                }
                if (raw.lastAccessedAt < nowMs) store.put({ ...raw, lastAccessedAt: nowMs }, key);
                return raw.payload;
              }),
            ).pipe(Effect.mapError((cause) => persistenceError("load-thread", cause)));
            if (typeof payload !== "string") return Option.none();
            return yield* decodeOrDiscardOrchestrationCache(
              decodeStoredThreadSnapshot(payload, yieldToBrowserTask).pipe(
                Effect.mapError((cause) => persistenceError("load-thread", cause)),
                Effect.map((stored) =>
                  stored.environmentId === environmentId && stored.threadId === threadId
                    ? Option.some(stored.snapshot)
                    : Option.none(),
                ),
              ),
              // 只有解码失败时才重读正文，避免误删另一标签页刚写入的新快照。
              withDatabase(database, (opened) =>
                removeDatabaseValueOnConnection(opened, THREAD_STORE_NAME, key, (current) =>
                  isStoredThreadCacheEnvelope(current)
                    ? current.payload === payload
                    : current === payload,
                ),
              ),
            ).pipe(Effect.mapError((cause) => persistenceError("load-thread", cause)));
          },
        ),
        saveThread: Effect.fn("storage.saveThread")(
          function* (environmentId, snapshot) {
            const threadId = snapshot.projection.thread.id;
            const key = threadCacheKey(environmentId, threadId);
            const isLatest = threadWriteOrder.beginSave(environmentId, threadId);
            const encoded = yield* encodeStoredThreadSnapshot({
              environmentId,
              threadId,
              snapshot,
            }).pipe(Effect.mapError((cause) => persistenceError("save-thread", cause)));
            if (!isLatest()) return;
            const nowMs = yield* Clock.currentTimeMillis;
            // An older copy of a thread now too large to keep would paint stale on reopen.
            yield* Option.match(encoded, {
              onNone: () => removeDatabaseValue(database, THREAD_STORE_NAME, key),
              onSome: (payload) =>
                withDatabase(database, (opened) =>
                  saveAndPruneThreadOnConnection(
                    opened,
                    key,
                    {
                      environmentId,
                      threadId,
                      payload,
                      updatedAt: nowMs,
                      lastAccessedAt: nowMs,
                      bytes: utf8Encoder.encode(payload).byteLength,
                    },
                    nowMs,
                    threadLimits,
                  ),
                ),
            });
          },
          Effect.mapError((cause) =>
            cause._tag === "ConnectionPersistenceError"
              ? cause
              : persistenceError("save-thread", cause),
          ),
        ),
        loadVcsRefs: Effect.fn("Persistence.EnvironmentCacheStore.loadVcsRefs")(
          function* (environmentId, cwd) {
            const key = vcsRefsCacheKey(environmentId, cwd);
            const raw = yield* readDatabaseValue(database, VCS_REFS_STORE_NAME, key).pipe(
              Effect.mapError((cause) => persistenceError("load-vcs-refs", cause)),
            );
            const nowMs = yield* Clock.currentTimeMillis;
            let payload: string | null = null;
            if (isStoredVcsRefsCacheEnvelope(raw)) {
              if (raw.updatedAt < nowMs - vcsRefsLimits.maxAgeMs) {
                yield* removeDatabaseValue(database, VCS_REFS_STORE_NAME, key).pipe(Effect.ignore);
                return Option.none();
              }
              payload = raw.payload;
            } else if (typeof raw === "string") {
              payload = raw;
            }
            if (payload === null) {
              return Option.none();
            }
            return yield* decodeOrDiscardOrchestrationCache(
              decodeStoredVcsRefs(payload).pipe(
                Effect.mapError((cause) => persistenceError("load-vcs-refs", cause)),
                Effect.map((stored) =>
                  stored.environmentId === environmentId && stored.cwd === cwd
                    ? Option.some(stored.refs)
                    : Option.none(),
                ),
              ),
              removeDatabaseValue(database, VCS_REFS_STORE_NAME, key),
            ).pipe(Effect.mapError((cause) => persistenceError("load-vcs-refs", cause)));
          },
        ),
        saveVcsRefs: Effect.fn("storage.saveVcsRefs")(
          function* (environmentId, cwd, refs) {
            const encoded = yield* encodeStoredVcsRefs({
              schemaVersion: 1,
              environmentId,
              cwd,
              refs,
            }).pipe(Effect.mapError((cause) => persistenceError("save-vcs-refs", cause)));
            const nowMs = yield* Clock.currentTimeMillis;
            const key = vcsRefsCacheKey(environmentId, cwd);
            yield* withDatabase(database, (opened) =>
              saveAndPruneVcsRefsOnConnection(
                opened,
                key,
                {
                  environmentId,
                  cwd,
                  payload: encoded,
                  updatedAt: nowMs,
                },
                nowMs,
                vcsRefsLimits,
              ),
            );
          },
          Effect.mapError((cause) =>
            cause._tag === "ConnectionPersistenceError"
              ? cause
              : persistenceError("save-vcs-refs", cause),
          ),
        ),
        removeVcsRefs: Effect.fn("Persistence.EnvironmentCacheStore.removeVcsRefs")(
          function (environmentId, cwd) {
            return removeDatabaseValue(
              database,
              VCS_REFS_STORE_NAME,
              vcsRefsCacheKey(environmentId, cwd),
            ).pipe(Effect.mapError((cause) => persistenceError("remove-vcs-refs", cause)));
          },
        ),
        clearVcsRefs: Effect.fn("Persistence.EnvironmentCacheStore.clearVcsRefs")(
          function (environmentId) {
            return removeEnvironmentValues(database, VCS_REFS_STORE_NAME, environmentId).pipe(
              Effect.mapError((cause) => persistenceError("clear-vcs-refs", cause)),
            );
          },
        ),
        removeThread: Effect.fn("Persistence.EnvironmentCacheStore.removeThread")(
          function (environmentId, threadId) {
            threadWriteOrder.removeThread(environmentId, threadId);
            return removeDatabaseValue(
              database,
              THREAD_STORE_NAME,
              threadCacheKey(environmentId, threadId),
            ).pipe(Effect.mapError((cause) => persistenceError("remove-thread", cause)));
          },
        ),
        clear: Effect.fn("Persistence.EnvironmentCacheStore.clear")(function (environmentId) {
          threadWriteOrder.clearEnvironment(environmentId);
          return Effect.all(
            [
              Effect.promise(() => projectFaviconCache.clearEnvironment(environmentId)),
              removeDatabaseValue(database, SHELL_STORE_NAME, environmentId),
              removeEnvironmentValues(database, THREAD_STORE_NAME, environmentId),
              removeDatabaseValue(database, SERVER_CONFIG_STORE_NAME, environmentId),
              removeEnvironmentValues(database, VCS_REFS_STORE_NAME, environmentId),
              removeEnvironmentValues(database, QUERY_STORE_NAME, environmentId),
            ],
            { concurrency: "unbounded", discard: true },
          ).pipe(Effect.mapError((cause) => persistenceError("clear-environment", cause)));
        }),
      });

      const queryStore: NonNullable<typeof EnvironmentQueryStore.Service> = {
        load: Effect.fn("EnvironmentQueryStore.load")(
          function* (environmentId, key) {
            const stored = yield* readDatabaseValue(
              database,
              QUERY_STORE_NAME,
              queryCacheKey(environmentId, key),
            );
            const now = yield* Clock.currentTimeMillis;
            return isStoredQuery(stored) &&
              stored.environmentId === environmentId &&
              stored.updatedAt >= now - QUERY_MAX_AGE_MS
              ? Option.some(stored.payload)
              : Option.none();
          },
          Effect.catch(() => Effect.succeedNone),
        ),
        save: (environmentId, key, payload) =>
          Clock.currentTimeMillis.pipe(
            Effect.flatMap((now) =>
              withDatabase(database, (opened) =>
                saveQueryOnConnection(opened, environmentId, key, payload, now),
              ),
            ),
            Effect.catch(() => Effect.logWarning("Offline query database save failed")),
          ),
      };

      return Context.make(Persistence.ConnectionTargetStore, targetStore).pipe(
        Context.add(PullRequestRoutingPermissions, pullRequestRoutingPermissions),
        Context.add(Persistence.ConnectionRegistrationStore, registrationStore),
        Context.add(ProfileStore.ConnectionProfileStore, profileStore),
        Context.add(CredentialStore.ConnectionCredentialStore, credentialStore),
        Context.add(TokenStore.RemoteDpopAccessTokenStore, remoteTokenStore),
        Context.add(Persistence.EnvironmentCacheStore, cacheStore),
        Context.add(EnvironmentQueryStore, queryStore),
      );
    }),
  );
}

export const layer = makeLayer();
