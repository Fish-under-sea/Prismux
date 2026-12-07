import * as NodeUtil from "node:util";
import * as NodeZlib from "node:zlib";

import { type AntigravitySettings, UsageReadError } from "@prismux/core-contracts";
import { expandHomePath } from "@prismux/provider-core/server/pathExpansion";
import * as ProviderHost from "@prismux/provider-core/server/ProviderHost";
import type {
  ProviderUsageInstance,
  ProviderUsageReader,
  ProviderUsageScan,
} from "@prismux/provider-core/server/usage";
import * as HostProcess from "@prismux/core-shared/HostProcess";
import * as Context from "effect/Context";
import * as Digest from "effect/crypto/Digest";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Semaphore from "effect/Semaphore";

import { resolveAntigravityInstanceDirectories } from "../antigravityAuthSupport.ts";
import {
  ANTIGRAVITY_DISK_CACHE_VERSION,
  antigravityRateModel,
  getAntigravityUsageCacheRevision,
  hydrateAntigravityUsageCache,
  makeAntigravityUsageCache,
  readAntigravityUsage,
  serializeAntigravityUsageCache,
} from "./antigravityUsageReader.ts";

const ANTIGRAVITY_CACHE_FILE_NAME = `antigravity-usage-cache-v${ANTIGRAVITY_DISK_CACHE_VERSION}.json.zst`;
const zstdCompressAsync = NodeUtil.promisify(NodeZlib.zstdCompress);
const zstdDecompressAsync = NodeUtil.promisify(NodeZlib.zstdDecompress);

export class AntigravityUsage extends Context.Service<
  AntigravityUsage,
  {
    readonly scan: (input: {
      readonly instances: ReadonlyArray<ProviderUsageInstance<AntigravitySettings>>;
      readonly windowStartMs: number;
    }) => Effect.Effect<ReadonlyArray<ProviderUsageScan>, UsageReadError>;
    readonly awaitPersisted: Effect.Effect<void>;
  }
>()("@prismux/server/provider/Drivers/AntigravityUsage") {}

const make = Effect.gen(function* () {
  const digest = yield* Digest.Digest;
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const host = yield* ProviderHost.ProviderHost;
  const cache = makeAntigravityUsageCache();
  const cachePath = path.join(host.paths.stateDir, ANTIGRAVITY_CACHE_FILE_NAME);

  const cacheLoadLock = yield* Semaphore.make(1);
  let cacheLoaded = false;
  const ensureDiskCacheLoaded = cacheLoadLock.withPermit(
    Effect.gen(function* () {
      if (cacheLoaded) return;
      cacheLoaded = true;
      const bytes = yield* fileSystem
        .readFile(cachePath)
        .pipe(Effect.catchCause(() => Effect.succeed(null)));
      if (bytes === null || bytes.byteLength === 0) return;
      const raw = yield* Effect.promise(() =>
        zstdDecompressAsync(bytes)
          .then((decoded) => decoded.toString("utf8"))
          .catch(() => null),
      );
      if (raw !== null && raw.length > 0) {
        hydrateAntigravityUsageCache(raw, cache);
      }
    }),
  );

  const persistLock = yield* Semaphore.make(1);
  let persistedRevision = getAntigravityUsageCacheRevision(cache);
  const writeBytesAtomically = (filePath: string, bytes: Uint8Array) =>
    Effect.scoped(
      Effect.gen(function* () {
        const targetDirectory = path.dirname(filePath);
        yield* fileSystem.makeDirectory(targetDirectory, { recursive: true });
        const tempDirectory = yield* Effect.acquireRelease(
          fileSystem.makeTempDirectory({
            directory: targetDirectory,
            prefix: "prismux-agy-cache-",
          }),
          (directory) => fileSystem.remove(directory, { recursive: true }).pipe(Effect.ignore),
        );
        const tempPath = path.join(tempDirectory, "cache.tmp");
        yield* fileSystem.writeFile(tempPath, bytes);
        yield* fileSystem.rename(tempPath, filePath);
      }),
    );

  const persistDiskCache = Effect.gen(function* () {
    const currentRevision = getAntigravityUsageCacheRevision(cache);
    if (currentRevision === persistedRevision) return;
    persistedRevision = currentRevision;
    const payload = serializeAntigravityUsageCache(cache);
    const compressed = yield* Effect.tryPromise({
      try: () =>
        zstdCompressAsync(Buffer.from(payload, "utf8"), {
          params: { [NodeZlib.constants.ZSTD_c_compressionLevel]: 1 },
        }),
      catch: (cause) =>
        new UsageReadError({
          reason: "scanFailed",
          detail: "Failed to compress Antigravity usage cache.",
          cause,
        }),
    });
    yield* writeBytesAtomically(cachePath, compressed);
    // Clean up superseded v1 poisoned disk cache once v2 is safely persisted.
    if (ANTIGRAVITY_DISK_CACHE_VERSION > 1) {
      for (let legacy = 1; legacy < ANTIGRAVITY_DISK_CACHE_VERSION; legacy += 1) {
        const legacyPath = path.join(
          host.paths.stateDir,
          `antigravity-usage-cache-v${legacy}.json.zst`,
        );
        yield* fileSystem.remove(legacyPath).pipe(Effect.ignore);
      }
    }
  }).pipe(
    Effect.catchCause(() =>
      Effect.sync(() => {
        persistedRevision = -1;
      }),
    ),
    persistLock.withPermit,
    Effect.withSpan("AntigravityUsage.persistDiskCache"),
  );

  const pendingPersists = new Set<Fiber.Fiber<void>>();
  const scheduleDiskCachePersist = Effect.forkDetach(persistDiskCache).pipe(
    Effect.map((fiber) => {
      pendingPersists.add(fiber);
      fiber.addObserver(() => pendingPersists.delete(fiber));
    }),
  );
  const awaitPersisted = Effect.suspend(() => Fiber.awaitAll([...pendingPersists])).pipe(
    Effect.asVoid,
  );
  yield* Effect.addFinalizer(() => awaitPersisted);

  const dataRoots = Effect.fn("AntigravityUsage.dataRoots")(function* (
    environment: NodeJS.ProcessEnv,
  ) {
    const home = yield* HostProcess.HomeDirectory;
    const configured = environment["ANTIGRAVITY_DATA_DIR"]
      ?.split(",")
      .map((value) => value.trim())
      .filter(Boolean);
    const defaults = [
      ...["antigravity", "antigravity-cli", "antigravity-ide", "antigravity-backup"].map((name) =>
        path.join(home, ".gemini", name),
      ),
      path.join(home, ".config", "antigravity"),
    ];
    const canonical = new Set<string>();
    for (const root of configured?.length ? configured : defaults) {
      const resolved = path.resolve(expandHomePath(root, home));
      canonical.add(
        yield* fileSystem.realPath(resolved).pipe(Effect.orElseSucceed(() => resolved)),
      );
    }
    return [...canonical];
  });

  const scan: AntigravityUsage["Service"]["scan"] = Effect.fn("AntigravityUsage.scan")(function* ({
    instances,
    windowStartMs,
  }) {
    if (instances.length === 0) {
      return [];
    }
    yield* ensureDiskCacheLoaded;
    const roots: Array<string> = [];
    for (const instance of instances) roots.push(...(yield* dataRoots(instance.environment)));
    for (const { instanceId } of instances.filter((instance) => instance.configured)) {
      const directories = yield* resolveAntigravityInstanceDirectories(
        host.paths.stateDir,
        instanceId,
      ).pipe(
        Effect.provideService(Digest.Digest, digest),
        Effect.provideService(Path.Path, path),
        Effect.mapError(
          (cause) =>
            new UsageReadError({
              reason: "scanFailed",
              detail: "Antigravity profile directory could not be resolved.",
              cause,
            }),
        ),
      );
      roots.push(path.join(directories.profile, "antigravity-cli"));
      roots.push(path.join(directories.profile, "antigravity-acp"));
    }
    const conversationDirs = new Set<string>();
    for (const root of roots) {
      const resolvedRoot = yield* fileSystem.realPath(root).pipe(Effect.orElseSucceed(() => root));
      // Strictly scope Antigravity usage scans to `conversations/` subdirectories so we never
      // walk sibling profile directories (`brain/`, `daemon/`, `sidecar_data/`) or config DBs.
      const dir =
        path.basename(resolvedRoot).toLowerCase() === "conversations"
          ? resolvedRoot
          : path.join(resolvedRoot, "conversations");
      conversationDirs.add(yield* fileSystem.realPath(dir).pipe(Effect.orElseSucceed(() => dir)));
    }
    const revisionBefore = getAntigravityUsageCacheRevision(cache);
    const result = yield* readAntigravityUsage([...conversationDirs], windowStartMs, cache).pipe(
      Effect.provideService(FileSystem.FileSystem, fileSystem),
      Effect.provideService(Path.Path, path),
    );
    if (getAntigravityUsageCacheRevision(cache) !== revisionBefore) {
      yield* scheduleDiskCachePersist;
    }
    const scanned: ProviderUsageScan[] = [];
    for (const dir of conversationDirs) {
      const exists = yield* fileSystem
        .exists(dir)
        .pipe(Effect.catchCause(() => Effect.succeed(false)));
      const failed = result.errors.some(
        (error) => error === dir || error.startsWith(`${dir}${path.sep}`),
      );
      scanned.push({
        dir,
        files: !exists && !failed ? null : result.files.filter((file) => file.root === dir),
        status: failed ? "partial" : "ok",
        ...(failed ? { message: "Some Antigravity history could not be read." } : {}),
      });
    }
    return scanned;
  });

  return AntigravityUsage.of({ scan, awaitPersisted });
});

export const layer = Layer.effect(AntigravityUsage, make);

export const antigravityUsageReader: ProviderUsageReader<AntigravitySettings, AntigravityUsage> = {
  kind: "scan",
  provider: "antigravity",
  rateModel: antigravityRateModel,
  scan: ({ instances, windowStartMs }) =>
    AntigravityUsage.pipe(Effect.flatMap((usage) => usage.scan({ instances, windowStartMs }))),
};
