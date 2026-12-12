import {
  defaultInstanceIdForDriver,
  type ProviderInstanceConfig,
  ProviderInstanceId,
  resolveProviderInstanceEnabled,
  USAGE_CONTRACT_VERSION,
  type ServerSettings as ServerSettingsValue,
  type UsageProviderKind,
  type UsageSource,
  type UsagePricing,
  type UsageSummary,
  type UsageSummaryInput,
  UsageReadError,
} from "@prismux/core-contracts";
import * as HostProcess from "@prismux/core-shared/HostProcess";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import { HttpClient, HttpClientResponse } from "effect/http";

import { writeFileStringAtomically } from "@prismux/core-shared/atomicWrite";
import { formatMalformedUsageWarning } from "@prismux/core-shared/usageFormat";
import * as ServerConfig from "../config.ts";
import * as ServerSettings from "../serverSettings.ts";
import { BUILT_IN_USAGE_DRIVERS, type BuiltInUsageReadersEnv } from "../provider/builtInDrivers.ts";
import { AntigravityUsage } from "../provider/Drivers/AntigravityUsage.ts";
import {
  readPersistedDshUsageCacheFilesAsync,
  resolveDefaultDshUsageCachePath,
} from "@prismux/provider-acp-registry/server/dshSessionUsage";
import type { ProviderDriver } from "@prismux/provider-core/server/driver";
import { mergeProviderInstanceEnvironment } from "@prismux/provider-core/server/instanceEnvironment";
import type {
  ProviderUsageInstance,
  TranscriptUsageFormat,
  UsageRecord,
} from "@prismux/provider-core/server/usage";
import { BUNDLED_LITELLM_RATES_DOCUMENT } from "./bundledLitellmRates.ts";
import {
  CURRENT_USAGE_LEDGER_RECORD_VERSION,
  ledgerRowToUsageRecord,
  mapDriverToUsageProvider,
  UsageLedgerStore,
  type UsageLedgerOrigin,
  type UsageLedgerSourceRow,
  type UsageLedgerWriteRecord,
} from "./UsageLedgerStore.ts";
import { canonicalModelFilter, resolveModelAliases, UsageAggregator } from "./usageAggregation.ts";
import {
  buildCatalogDisplayNameLookup,
  loadCatalogDisplayNamesFromDir,
  type CatalogDisplayNameLookup,
} from "./usageCatalogDisplayNames.ts";
import {
  createOverrideRateTable,
  mergeRateTables,
  parseRateTable,
  type RateTable,
} from "./usagePricing.ts";
import {
  DESKTOP_HOST_SCOPE_ENV,
  listTranscriptFiles,
  readDirectoryVolumeId,
  readPhysicalSourceId,
  readTranscriptRecords,
} from "./usageTranscriptReader.ts";
import {
  boundScanCacheEntries,
  decodeScanCache,
  dedupeWithinFile,
  LEGACY_SCAN_CACHE_FILE_NAMES,
  makeScanCacheWriter,
  pruneScanCache,
  SCAN_CACHE_FILE_NAME,
  USAGE_SCAN_CACHE_VERSION,
  type CachedFile,
  type ScanCache,
} from "./usageScanCache.ts";
import { serializeScanCacheWithWorker } from "./usageScanWorker.ts";

// Parse bundled LiteLLM rates lazily on first usage access instead of module load (cold-start win).
let cachedBundledLitellmRates: RateTable | null = null;
function getBundledLitellmRates(): RateTable {
  if (cachedBundledLitellmRates === null) {
    cachedBundledLitellmRates = parseRateTable(BUNDLED_LITELLM_RATES_DOCUMENT);
  }
  return cachedBundledLitellmRates;
}

const LITELLM_RATES_URL =
  "https://raw.githubusercontent.com/BerriAI/litellm/main/model_prices_and_context_window.json";
const LITELLM_RATES_API_URL =
  "https://api.github.com/repos/BerriAI/litellm/contents/model_prices_and_context_window.json?ref=main";

const RATES_TTL_MS = 24 * 60 * 60 * 1000;

const RATES_REFRESH_FLOOR_MS = 60 * 1000;

// mtime slack includes writes just before local midnight on the window's first day.
const MTIME_SLACK_MS = 36 * 60 * 60 * 1000;
const MAX_HOURLY_WINDOW_MS = 24 * 60 * 60 * 1000;

const STALE_TEMP_DIRECTORY_MS = 60 * 60 * 1000;

const TRANSCRIPT_READ_CONCURRENCY = 4;
const MAX_FILE_CACHE_ENTRIES = 4_000;
const WORKER_SERIALIZE_MIN_ENTRIES = 64;
const AGGREGATION_YIELD_INTERVAL = 1_024;

/** Opt-in override for callers/tests that explicitly want unconfigured built-in drivers scanned. */
export const IncludeUnconfiguredUsageDrivers = Context.Reference<boolean>(
  "@prismux/server/usage/IncludeUnconfiguredUsageDrivers",
  { defaultValue: () => false },
);

function hasCustomUsageInstanceConfig(instance: ProviderInstanceConfig): boolean {
  if (Array.isArray(instance.environment) && instance.environment.length > 0) {
    return true;
  }
  const config = instance.config;
  if (typeof config === "object" && config !== null && !Array.isArray(config)) {
    for (const [key, value] of Object.entries(config as Record<string, unknown>)) {
      if (key === "enabled" || value === undefined || value === null || value === "") continue;
      return true;
    }
  }
  return false;
}

function isProviderInstanceEnabledForUsage(
  instanceId: string,
  instance: ProviderInstanceConfig,
): boolean {
  const config = instance.config;
  const configEnabled =
    typeof config === "object" &&
    config !== null &&
    "enabled" in config &&
    typeof (config as { readonly enabled?: unknown }).enabled === "boolean"
      ? (config as { readonly enabled: boolean }).enabled
      : undefined;
  if (instance.enabled === false || configEnabled === false) {
    return false;
  }
  if (instance.enabled === true || configEnabled === true) {
    return true;
  }
  // A bare default slot (e.g. `opencode: { driver: "opencode" }`) follows the driver's default
  // enabled flag so unconfigured default-disabled drivers never leak into usage scans.
  if (
    instanceId === defaultInstanceIdForDriver(instance.driver) &&
    !hasCustomUsageInstanceConfig(instance)
  ) {
    return resolveProviderInstanceEnabled(instance);
  }
  return true;
}

function usageProviderKindForSettingsInstance(
  instanceId: string,
  instance: ProviderInstanceConfig,
): UsageProviderKind | null {
  switch (instance.driver) {
    case "codex":
      return "codex";
    case "claudeAgent":
      return "claude";
    case "antigravity":
      return "antigravity";
    case "opencode":
      return "opencode";
    case "pi":
      return "pi";
    case "acpRegistry": {
      const config = instance.config;
      const agentId =
        typeof config === "object" && config !== null && "agentId" in config
          ? String((config as { readonly agentId?: unknown }).agentId ?? "")
          : undefined;
      return mapDriverToUsageProvider(instance.driver, instanceId, agentId);
    }
    default:
      return null;
  }
}

function normalizeCoverageModelKey(model: string): string {
  let trimmed = model.trim();
  if (!trimmed) return "";
  // Unwrap DSH JSON 2-tuple slugs like `["magpie","group/glm"]` before stripping namespace prefix.
  if (trimmed.startsWith("[") && trimmed.endsWith("]")) {
    try {
      const parsed: unknown = JSON.parse(trimmed);
      if (Array.isArray(parsed) && parsed.length >= 2 && typeof parsed[1] === "string") {
        const inner = parsed[1].trim();
        if (inner.length > 0) trimmed = inner;
      }
    } catch {
      // Keep literal form when not valid JSON.
    }
  }
  const lower = trimmed.toLowerCase();
  const slashIdx = lower.lastIndexOf("/");
  return slashIdx >= 0 ? lower.slice(slashIdx + 1) : lower;
}

const transcriptReaders = BUILT_IN_USAGE_DRIVERS.flatMap((driver) =>
  driver.usage?.kind === "transcripts" ? [{ driver, reader: driver.usage }] : [],
);

const scanReaders = BUILT_IN_USAGE_DRIVERS.flatMap((driver) =>
  driver.usage?.kind === "scan" ? [{ driver, reader: driver.usage }] : [],
);

const providerRateModels = new Map(
  BUILT_IN_USAGE_DRIVERS.flatMap(({ usage }) =>
    usage?.rateModel === undefined ? [] : [[usage.provider, usage.rateModel] as const],
  ),
);

const transcriptFormats = new Map(
  transcriptReaders.map(({ reader }) => [reader.provider, reader.format] as const),
);

interface TranscriptSource {
  readonly provider: UsageProviderKind;
  readonly format: TranscriptUsageFormat<unknown>;
  readonly dir: string;
  readonly volumeId: string;
  readonly physicalSourceId?: string;
  readonly fileName?: string;
}

const RatesCacheFile = Schema.Struct({
  fetchedAtMs: Schema.Number,
  document: Schema.Unknown,
});
const decodeRatesCache = Schema.decodeUnknownEffect(Schema.fromJsonString(RatesCacheFile));
const encodeRatesCache = Schema.encodeEffect(Schema.fromJsonString(RatesCacheFile));

const ScanCacheJson = Schema.fromJsonString(Schema.Unknown);
const decodeScanCacheFile = Schema.decodeUnknownEffect(ScanCacheJson);
const CachedSource = Schema.Struct({ dir: Schema.String, volumeId: Schema.String });

/**
 * Deterministic zero-Schema-overhead key for shared-session dedupe (~7.5x faster than Schema.encodeSync).
 */
export function formatUsageRecordKey(record: UsageRecord): string {
  const t = record.totals;
  return `${record.provider}\0${record.sessionId}\0${record.timestampMs}\0${record.model}\0${t.uncachedInputTokens}:${t.cachedInputTokens}:${t.cacheCreationTokens}:${t.outputTokens}:${t.reasoningTokens}`;
}

function formatUsageRecordIdentity(record: UsageRecord): string {
  return `${formatUsageRecordKey(record)}\0${record.rateModel ?? ""}\0${record.reportedCostUsd ?? ""}\0${record.dedupeKey ?? ""}`;
}

function isLaterRead(a: CachedFile, b: CachedFile): boolean {
  return a.mtimeMs > b.mtimeMs || (a.mtimeMs === b.mtimeMs && a.size > b.size);
}

const sharedSessionProviders: ReadonlySet<UsageProviderKind> = new Set(
  transcriptReaders.flatMap(({ reader }) =>
    reader.format.sharedSessionsAcrossFiles ? [reader.provider] : [],
  ),
);

// Only shared sessions need cross-file dedupe; per-file occurrence counts make other keys unique.
function sharedSessions(
  files: readonly { readonly records: readonly UsageRecord[] }[],
): ReadonlySet<string> {
  const firstFile = new Map<string, number>();
  const shared = new Set<string>();
  for (const [index, file] of files.entries()) {
    let previous = "";
    for (const { provider, sessionId } of file.records) {
      if (!sharedSessionProviders.has(provider) || sessionId === previous || sessionId.length === 0)
        continue;
      previous = sessionId;
      const first = firstFile.get(sessionId);
      if (first === undefined) firstFile.set(sessionId, index);
      else if (first !== index) shared.add(sessionId);
    }
  }
  return shared;
}
const decodeCachedSources = Schema.decodeUnknownOption(
  Schema.Struct({
    sources: Schema.Record(Schema.String, CachedSource),
    coveredSince: Schema.optional(Schema.Record(Schema.String, Schema.Number)),
  }),
);

const driverConfigDecoders = new WeakMap<Schema.Top, (u: unknown) => Option.Option<unknown>>();
function getDriverConfigDecoder<Config>(
  schema: Schema.Codec<Config, unknown, never, never>,
): (u: unknown) => Option.Option<Config> {
  let decoder = driverConfigDecoders.get(schema);
  if (decoder === undefined) {
    decoder = Schema.decodeUnknownOption(schema);
    driverConfigDecoders.set(schema, decoder);
  }
  return decoder as (u: unknown) => Option.Option<Config>;
}

interface SyncedLedgerFileSnapshot {
  readonly recordsRef: readonly UsageRecord[];
  readonly tailRef: readonly UsageRecord[] | undefined;
  readonly mtimeMs: number | undefined;
  readonly size: number | undefined;
  readonly length: number;
}

export class UsageService extends Context.Service<
  UsageService,
  {
    readonly readSummary: (input: UsageSummaryInput) => Effect.Effect<UsageSummary, UsageReadError>;
    readonly refreshRates: Effect.Effect<UsagePricing>;
  }
>()("@prismux/server/usage/UsageService") {}

export const make = Effect.gen(function* () {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const config = yield* ServerConfig.ServerConfig;
  const settingsService = yield* ServerSettings.ServerSettingsService;
  const httpClient = yield* HttpClient.HttpClient;
  const hostEnvironment = yield* HostProcess.Environment;
  const hostPlatform = yield* HostProcess.Platform;
  const hostScope = hostEnvironment[DESKTOP_HOST_SCOPE_ENV]?.trim();
  // A mount or a directory's on-disk name does not change under a running server.
  // A miss is not cached: the directory may not exist yet.
  const physicalSourceIds = new Map<string, Promise<string | undefined>>();
  const physicalSourceId = (dir: string) =>
    Effect.promise(() => {
      const cached = physicalSourceIds.get(dir);
      if (cached !== undefined) return cached;
      const id = readPhysicalSourceId(dir, hostScope, hostPlatform);
      physicalSourceIds.set(dir, id);
      void id.then((resolved) => {
        if (resolved === undefined && physicalSourceIds.get(dir) === id) {
          physicalSourceIds.delete(dir);
        }
      });
      return id;
    });
  const hostname = yield* HostProcess.Hostname;
  const readerContext = yield* Effect.context<BuiltInUsageReadersEnv>();
  const usageLedgerOption = yield* Effect.serviceOption(UsageLedgerStore);

  const fileCache: ScanCache = new Map();
  // Tracks unchanged transcript/scan files already flushed to SQLite in this service instance.
  const syncedLedgerFiles = new Map<string, SyncedLedgerFileSnapshot>();
  // Reads from concurrent windows can still hold the original record after it is corrected.
  const resolvedRecords = new WeakMap<UsageRecord, UsageRecord>();
  const correctedRecord = (record: UsageRecord) => resolvedRecords.get(record) ?? record;
  const correctedBatch = (records: readonly UsageRecord[]) =>
    records.some((record) => resolvedRecords.has(record)) ? records.map(correctedRecord) : records;
  const sourceCache = new Map<string, typeof CachedSource.Type>();
  // Earliest window start a complete scan read each transcript directory from.
  const coveredSince = new Map<string, number>();
  const coverageKey = (source: TranscriptSource) => `${source.provider}\0${source.dir}`;
  let cacheDirty = false;
  const cover = (source: TranscriptSource, windowStartMs: number) => {
    if ((coveredSince.get(coverageKey(source)) ?? Infinity) <= windowStartMs) return;
    coveredSince.set(coverageKey(source), windowStartMs);
    cacheDirty = true;
  };
  const isWithinDirectory = (filePath: string, dir: string) => {
    const relative = path.relative(dir, filePath);
    return relative !== ".." && !relative.startsWith(".." + path.sep) && !path.isAbsolute(relative);
  };

  const ratesCachePath = path.join(config.stateDir, "usage-model-rates.json");
  const scanCachePath = path.join(config.stateDir, SCAN_CACHE_FILE_NAME);
  const writeCacheFile = (filePath: string, contents: string | Iterable<string>) =>
    writeFileStringAtomically({ filePath, contents }).pipe(
      Effect.provideService(FileSystem.FileSystem, fileSystem),
      Effect.provideService(Path.Path, path),
    );
  const hostIdPath = path.join(config.baseDir, "usage-host-id");
  const explicitHostId = hostEnvironment["PRISMUX_HOST_ID"]?.trim();
  const hostId =
    explicitHostId ||
    (yield* fileSystem.readFileString(hostIdPath).pipe(
      Effect.catchIf(
        (error) => error.reason._tag === "NotFound",
        () =>
          Effect.scoped(
            Effect.gen(function* () {
              yield* fileSystem.makeDirectory(config.baseDir, { recursive: true });
              const tempDirectory = yield* fileSystem.makeTempDirectoryScoped({
                directory: config.baseDir,
                prefix: "usage-host-id.",
              });
              const tempFile = path.join(tempDirectory, "identity");
              yield* fileSystem.writeFileString(tempFile, `${hostname}\n`);
              // Publish complete contents without replacing another initializer's identity.
              yield* fileSystem.link(tempFile, hostIdPath).pipe(
                Effect.catchIf(
                  (error) => error.reason._tag === "AlreadyExists",
                  () => Effect.void,
                ),
              );
              return yield* fileSystem.readFileString(hostIdPath);
            }),
          ),
      ),
      Effect.map((value) => value.trim() || hostname),
      Effect.orElseSucceed(() => hostname),
    ));
  let rates: RateTable = getBundledLitellmRates();
  let ratesFetchedAtMs: number | null = null;
  let ratesLastFailedAtMs: number | null = null;
  let ratesStatus: UsagePricing["status"] = rates.size > 0 ? "cached" : "unavailable";
  const ratesLock = yield* Semaphore.make(1);

  const CATALOG_CACHE_TTL_MS = 5_000;
  let cachedCatalogLookup: {
    readonly loadedAtMs: number;
    readonly lookup: CatalogDisplayNameLookup;
  } = { loadedAtMs: -Infinity, lookup: buildCatalogDisplayNameLookup([]) };
  const readCatalogDisplayNames = Effect.fn("UsageService.readCatalogDisplayNames")(function* () {
    const now = yield* Clock.currentTimeMillis;
    if (now - cachedCatalogLookup.loadedAtMs < CATALOG_CACHE_TTL_MS) {
      return cachedCatalogLookup.lookup;
    }
    const lookup = yield* Effect.promise(() =>
      loadCatalogDisplayNamesFromDir(config.providerStatusCacheDir),
    );
    cachedCatalogLookup = { loadedAtMs: now, lookup };
    return lookup;
  });

  const pricing = (): UsagePricing => ({
    status: ratesStatus,
    source: LITELLM_RATES_URL,
    fetchedAt:
      ratesFetchedAtMs === null ? null : DateTime.formatIso(DateTime.makeUnsafe(ratesFetchedAtMs)),
    knownModels: rates.size,
  });

  const fetchRates = (url: string, accept = "application/json") =>
    httpClient.get(url, { headers: { accept } }).pipe(
      Effect.flatMap(HttpClientResponse.filterStatusOk),
      Effect.flatMap((response) => response.json),
      Effect.map((document) => {
        const parsed = parseRateTable(document);
        return parsed.size > 0 ? { document, parsed } : null;
      }),
      Effect.timeout(4_000),
      Effect.catchCause(() => Effect.succeed(null)),
    );

  // Outside ratesLock, which a slow fetch holds: a provisional answer prices with these.
  const loadSavedRates = yield* Effect.cached(
    fileSystem.readFileString(ratesCachePath).pipe(
      Effect.flatMap((raw) => decodeRatesCache(raw)),
      Effect.map((saved) => {
        const parsed = parseRateTable(saved.document);
        if (parsed.size === 0) return;
        rates = mergeRateTables(getBundledLitellmRates(), parsed);
        ratesFetchedAtMs = saved.fetchedAtMs;
        ratesStatus = "cached";
      }),
      Effect.ignoreCause,
    ),
  );

  const loadRates = Effect.fn("UsageService.loadRates")(function* (force: boolean) {
    const now = yield* Clock.currentTimeMillis;
    const maxAgeMs = force ? RATES_REFRESH_FLOOR_MS : RATES_TTL_MS;
    yield* loadSavedRates;
    if (ratesFetchedAtMs !== null && now - ratesFetchedAtMs < maxAgeMs) return;
    if (ratesLastFailedAtMs !== null && now - ratesLastFailedAtMs < RATES_REFRESH_FLOOR_MS) return;

    let fetched = yield* fetchRates(LITELLM_RATES_URL);
    if (fetched === null) {
      fetched = yield* fetchRates(LITELLM_RATES_API_URL, "application/vnd.github.raw+json");
    }
    if (fetched === null) {
      ratesLastFailedAtMs = yield* Clock.currentTimeMillis;
      if (rates.size > 0) ratesStatus = "cached";
      return;
    }

    rates = mergeRateTables(getBundledLitellmRates(), fetched.parsed);
    ratesFetchedAtMs = now;
    ratesLastFailedAtMs = null;
    ratesStatus = "fresh";

    yield* encodeRatesCache({ fetchedAtMs: now, document: fetched.document }).pipe(
      Effect.flatMap((contents) => writeCacheFile(ratesCachePath, contents)),
      Effect.ignoreCause,
    );
  });

  const ensureRates = (force: boolean) => ratesLock.withPermit(loadRates(force));

  // Manual user-triggered pricing refresh only; routine usage scans stay 100% offline using
  // the bundled pricing snapshot + any previously saved local cache.
  const refreshRates = ensureRates(true).pipe(
    Effect.map(pricing),
    Effect.withSpan("UsageService.refreshRates"),
  );

  const readSettings = settingsService.getSettings.pipe(
    Effect.catchCause(
      (cause) =>
        new UsageReadError({
          reason: "scanFailed",
          detail: "Server settings could not be read.",
          cause: Cause.squash(cause),
        }),
    ),
  );

  const includeUnconfiguredDrivers = yield* IncludeUnconfiguredUsageDrivers;
  const usageInstances = Effect.fn("UsageService.usageInstances")(function* <Config>(
    driver: ProviderDriver<Config, unknown, unknown>,
    settings: ServerSettingsValue,
  ) {
    const matchingEntries = Object.entries(settings.providerInstances).filter(
      ([, instance]) => instance.driver === driver.driverKind,
    );
    const enabledEntries = matchingEntries.filter(([id, instance]) =>
      isProviderInstanceEnabledForUsage(id, instance),
    );
    const hasEnabledInstance = enabledEntries.length > 0;
    // acpRegistry is a multi-agent meta-driver (e.g. kimi + dsh); only pass enabled instances so
    // enabling one ACP agent never triggers scans for a separate disabled ACP agent.
    const selectedEntries = driver.driverKind === "acpRegistry" ? enabledEntries : matchingEntries;
    const entries: Array<
      readonly [ProviderInstanceId, Pick<ProviderInstanceConfig, "config" | "environment">, boolean]
    > = hasEnabledInstance
      ? selectedEntries.map(
          ([id, instance]) => [ProviderInstanceId.make(id), instance, true] as const,
        )
      : [];

    if (!hasEnabledInstance) {
      if (!includeUnconfiguredDrivers) {
        return [];
      }
      entries.push([ProviderInstanceId.make(driver.driverKind), {}, false]);
    } else if (driver.driverKind !== "acpRegistry") {
      // History in an active driver's default home stays counted after instances move elsewhere; readers dedupe shared directories.
      entries.push([ProviderInstanceId.make(driver.driverKind), {}, false]);
    }
    const decodeConfig = getDriverConfigDecoder(driver.configSchema);
    return yield* Effect.forEach(
      entries,
      Effect.fnUntraced(function* ([instanceId, instance, configured]) {
        const instanceConfig: ProviderUsageInstance<Config> = {
          instanceId,
          config: Option.getOrUndefined(decodeConfig(instance.config ?? {})),
          environment: yield* mergeProviderInstanceEnvironment(
            instance.environment,
            hostEnvironment,
          ),
          configured,
        };
        return instanceConfig;
      }),
    );
  });

  const resolveTranscriptDirs = Effect.fn("UsageService.resolveTranscriptDirs")(function* (
    settings: ServerSettingsValue,
    retentionCutoffMs: number,
    awaitRefresh: boolean,
  ) {
    const dirs: Array<TranscriptSource> = [];
    const pending: Array<ScannedDir> = [];
    const seen = new Set<string>();
    for (const { driver, reader } of transcriptReaders) {
      const { provider, format } = reader;
      const directories = yield* Effect.forEach(
        yield* usageInstances(driver, settings),
        (instance) => reader.directories(instance, { awaitRefresh }),
      );
      for (const { dir: directory, fileName, refreshing } of directories.flat()) {
        if (refreshing) {
          const key = `${provider}\0${directory}`;
          if (seen.has(key)) continue;
          seen.add(key);
          pending.push({ provider, dir: directory, volumeId: "", files: [], refreshing });
          continue;
        }
        const sourceKey = provider + "\0" + directory;
        const previous = sourceCache.get(sourceKey);
        const dir = yield* fileSystem
          .realPath(directory)
          .pipe(Effect.orElseSucceed(() => previous?.dir ?? directory));
        const currentVolumeId = yield* Effect.promise(() => readDirectoryVolumeId(dir));
        const hasRetainedHistory = fileCache
          .entries()
          .some(
            ([filePath, entry]) =>
              entry.provider === provider &&
              entry.mtimeMs >= retentionCutoffMs &&
              (entry.records.length + entry.tailRecords.length > 0 || entry.malformedRecords > 0) &&
              isWithinDirectory(filePath, dir),
          );
        const volumeId =
          previous?.dir === dir && (hasRetainedHistory || !currentVolumeId)
            ? previous.volumeId || currentVolumeId
            : currentVolumeId;
        if (previous?.dir !== dir || previous.volumeId !== volumeId) {
          sourceCache.set(sourceKey, { dir, volumeId });
          cacheDirty = true;
        }
        const key = `${provider}\0${dir}`;
        if (seen.has(key)) continue;
        seen.add(key);
        const sourceId = yield* physicalSourceId(dir);
        dirs.push({
          provider,
          format,
          dir,
          volumeId,
          ...(sourceId === undefined ? {} : { physicalSourceId: sourceId }),
          ...(fileName === undefined ? {} : { fileName }),
        });
      }
    }
    return { dirs, pending };
  });

  // Share first loads so concurrent readers cannot scan against a still-empty cache.
  const ensureScanCacheLoaded = yield* Effect.cached(
    Effect.gen(function* () {
      const readDocument = (filePath: string) =>
        fileSystem.readFileString(filePath).pipe(
          Effect.flatMap((raw) => decodeScanCacheFile(raw)),
          Effect.catchCause(() => Effect.succeed(null)),
        );
      let document = yield* readDocument(scanCachePath);
      const current = document !== null;
      for (const fileName of LEGACY_SCAN_CACHE_FILE_NAMES) {
        if (document !== null) break;
        document = yield* readDocument(path.join(config.stateDir, fileName));
        cacheDirty = document !== null;
      }
      if (document === null) return;
      const decoded = decodeScanCache(document, transcriptFormats);
      for (const [path, entry] of decoded) fileCache.set(path, entry);
      const saved = (document as { readonly files?: unknown }).files;
      const complete =
        typeof saved === "object" && saved !== null && Object.keys(saved).length === decoded.size;
      const sources = decodeCachedSources(document);
      if (Option.isSome(sources)) {
        for (const [key, source] of Object.entries(sources.value.sources))
          sourceCache.set(key, source);
        // Coverage describes the saved files, so it needs every one, in this version's format.
        if (current && complete && fileCache.size > 0) {
          for (const [key, since] of Object.entries(sources.value.coveredSince ?? {}))
            coveredSince.set(key, since);
        }
      }
    }),
  );

  const writeScanCache = makeScanCacheWriter();
  // Serialize writes so concurrently finished window scans cannot overwrite newer snapshots.
  const persistLock = yield* Semaphore.make(1);

  // The saved cache supersedes older versions. Temp folders an aborted write left behind are
  // removed once idle for an hour, so a write in progress from another server survives.
  let supersededFilesRemoved = false;
  const removeSupersededCacheFiles = Effect.gen(function* () {
    for (const fileName of LEGACY_SCAN_CACHE_FILE_NAMES) {
      yield* fileSystem.remove(path.join(config.stateDir, fileName)).pipe(Effect.ignore);
    }
    const tempPrefixes = [SCAN_CACHE_FILE_NAME, ...LEGACY_SCAN_CACHE_FILE_NAMES].map(
      (fileName) => `${fileName}.`,
    );
    const staleBeforeMs = (yield* Clock.currentTimeMillis) - STALE_TEMP_DIRECTORY_MS;
    for (const name of yield* fileSystem.readDirectory(config.stateDir)) {
      if (!tempPrefixes.some((prefix) => name.startsWith(prefix))) continue;
      const tempPath = path.join(config.stateDir, name);
      yield* fileSystem.stat(tempPath).pipe(
        Effect.flatMap((info) => {
          const mtimeMs = Option.getOrUndefined(info.mtime)?.getTime();
          return info.type === "Directory" && mtimeMs !== undefined && mtimeMs <= staleBeforeMs
            ? fileSystem.remove(tempPath, { recursive: true })
            : Effect.void;
        }),
        Effect.ignore,
      );
    }
  }).pipe(Effect.ignore);

  // Clear dirty before encoding to retain concurrent changes; restore it on failure for retry.
  const persistCaches = Effect.gen(function* () {
    if (cacheDirty) {
      cacheDirty = false;
      const extra = {
        sources: Object.fromEntries(sourceCache),
        coveredSince: Object.fromEntries(coveredSince),
      };
      const snapshot = [...fileCache];
      yield* Effect.gen(function* () {
        let contents: Iterable<string> | undefined;
        if (snapshot.length >= WORKER_SERIALIZE_MIN_ENTRIES) {
          const workerResult = yield* Effect.promise(() =>
            serializeScanCacheWithWorker({
              version: USAGE_SCAN_CACHE_VERSION,
              entries: snapshot,
              extra,
            }),
          );
          if (workerResult?.status === "ok" && workerResult.chunks !== undefined) {
            contents = workerResult.chunks;
          }
        }
        const payload = contents ?? writeScanCache(new Map(snapshot), extra);
        yield* writeCacheFile(scanCachePath, payload);
      }).pipe(
        Effect.andThen(
          Effect.suspend(() => {
            if (supersededFilesRemoved) return Effect.void;
            supersededFilesRemoved = true;
            return removeSupersededCacheFiles;
          }),
        ),
        Effect.catchCause(() =>
          Effect.sync(() => {
            cacheDirty = true;
          }),
        ),
      );
    }
  }).pipe(persistLock.withPermit, Effect.withSpan("UsageService.persistCaches"));

  const pendingPersists = new Set<Fiber.Fiber<void>>();
  const schedulePersist = Effect.forkDetach(persistCaches).pipe(
    Effect.map((fiber) => {
      pendingPersists.add(fiber);
      fiber.addObserver(() => pendingPersists.delete(fiber));
    }),
  );
  const antigravityUsage = Context.getOrUndefined(readerContext, AntigravityUsage);
  const awaitPersisted = Effect.suspend(() => Fiber.awaitAll([...pendingPersists])).pipe(
    Effect.andThen(antigravityUsage?.awaitPersisted ?? Effect.void),
    Effect.asVoid,
  );
  yield* Effect.addFinalizer(() => awaitPersisted);

  /**
   * Reads run concurrently, and the caller stores updates in walk order rather
   * than completion order: saved records of deleted transcripts aggregate in
   * cache order, where the first copy of a duplicate decides its bucket. Untraced: a scan
   * reads thousands of files, so scanTranscriptDir records the counts instead.
   */
  const readFileRecords = Effect.fnUntraced(function* (
    filePath: string,
    size: number,
    mtimeMs: number,
    provider: UsageProviderKind,
    format: TranscriptUsageFormat<unknown>,
  ): Effect.fn.Return<{
    readonly records: readonly UsageRecord[];
    readonly malformedRecords: number;
    readonly failed?: true;
    readonly update?: { readonly entry: CachedFile; readonly replaces: CachedFile | undefined };
  }> {
    const cached = fileCache.get(filePath);
    // Provider is part of the identity: if both providers were ever pointed
    // at one directory, a hit parsed by the other parser must not be reused.
    if (
      cached &&
      cached.size === size &&
      cached.mtimeMs === mtimeMs &&
      cached.provider === provider
    ) {
      return {
        records:
          cached.tailRecords.length === 0
            ? cached.records
            : [...cached.records, ...cached.tailRecords],
        malformedRecords: cached.malformedRecords,
      };
    }

    // Only a strictly grown file may resume. Same size with a new mtime, or
    // a shrunken file, means rewritten content; re-parse it whole.
    const resumeFrom =
      cached !== undefined && cached.provider === provider && size > cached.size
        ? cached.position
        : undefined;

    const parsed = yield* Effect.promise(() =>
      readTranscriptRecords(filePath, format, resumeFrom, { fileSizeBytes: size }),
    );
    // A read failure is not an empty transcript: caching it under this
    // (size, mtime) would silently drop the file's usage until it changes.
    if (parsed === null)
      return {
        records: cached?.provider === provider ? [...cached.records, ...cached.tailRecords] : [],
        malformedRecords: cached?.provider === provider ? cached.malformedRecords : 0,
        failed: true,
      };

    const identity = formatUsageRecordIdentity;
    if (!parsed.resumed && cached !== undefined && cached.provider === provider) {
      // A whole-file re-parse re-emits saved requests unresolved. Keep their saved tier
      // corrections, since the history that resolved them may no longer be available.
      // Equal requests keep their own corrections by matching occurrences in order.
      const saved = new Map<string, UsageRecord[]>();
      for (const previous of [...cached.records, ...cached.tailRecords]) {
        const corrected = correctedRecord(previous);
        const key = identity(corrected);
        const occurrences = saved.get(key);
        if (occurrences === undefined) saved.set(key, [corrected]);
        else occurrences.push(corrected);
      }
      for (const record of [...parsed.records, ...parsed.tailRecords]) {
        const corrected = saved.get(identity(record))?.shift();
        if (
          record.unresolvedServiceTierTurnId !== undefined &&
          corrected !== undefined &&
          corrected.unresolvedServiceTierTurnId === undefined
        ) {
          resolvedRecords.set(record, corrected);
        }
      }
    }
    if (parsed.resumed && cached !== undefined && cached.tailRecords.length > 0) {
      // Completing a tentative line reparses it. Reuse its saved correction only when the
      // same usage is emitted again, without putting inferred tiers in the parser state.
      const reparsed = [...parsed.records, ...parsed.tailRecords];
      for (const [index, previous] of cached.tailRecords.entries()) {
        const record = reparsed[index];
        const corrected = correctedRecord(previous);
        if (
          record?.unresolvedServiceTierTurnId !== undefined &&
          corrected.unresolvedServiceTierTurnId === undefined &&
          identity(record) === identity(corrected)
        ) {
          resolvedRecords.set(record, corrected);
        }
      }
    }
    const base = parsed.resumed && cached !== undefined ? cached.records : [];
    const records = dedupeWithinFile([...base, ...parsed.records]);
    const tailRecords = parsed.tailRecords;

    return {
      records: tailRecords.length === 0 ? records : [...records, ...tailRecords],
      malformedRecords: parsed.malformedRecords,
      update: {
        entry: {
          size,
          mtimeMs,
          provider,
          records,
          tailRecords,
          malformedRecords: parsed.malformedRecords,
          position: parsed.position,
        },
        replaces: cached,
      },
    };
  });

  interface ScannedDir {
    readonly provider: UsageProviderKind;
    readonly dir: string;
    readonly volumeId: string;
    readonly physicalSourceId?: string;
    readonly hostId?: string;
    readonly status?: UsageSource["status"];
    readonly message?: string;
    readonly files:
      | readonly {
          readonly path: string;
          readonly records: readonly UsageRecord[];
          readonly malformedRecords: number;
        }[]
      | null;
    /** Every transcript path the walk listed, in walk order, whatever its mtime. */
    readonly walked?: readonly string[];
    readonly refreshing?: true;
  }

  const scanTranscriptDir = Effect.fn("UsageService.scanTranscriptDir")(function* (
    source: TranscriptSource,
    windowStartMs: number,
    fromMemory: boolean,
  ) {
    const { provider, format, dir, volumeId, physicalSourceId, fileName } = source;
    const identity = {
      provider,
      dir,
      volumeId,
      ...(physicalSourceId === undefined ? {} : { physicalSourceId }),
    };
    const exists = yield* fileSystem
      .exists(dir)
      .pipe(Effect.catchCause(() => Effect.succeed(false)));
    if (!exists) {
      cover(source, windowStartMs);
      return { ...identity, files: null } satisfies ScannedDir;
    }
    // scanSummary aggregates the saved files, as it does for a deleted directory.
    if (fromMemory) return { ...identity, files: [] } satisfies ScannedDir;
    const { files, walked, failedPaths } = yield* Effect.promise(() =>
      listTranscriptFiles(dir, windowStartMs, fileName === undefined ? undefined : { fileName }),
    );
    const read = yield* Effect.forEach(
      files,
      (file) =>
        readFileRecords(file.path, file.size, file.mtimeMs, provider, format).pipe(
          Effect.map((result) => ({ path: file.path, ...result })),
        ),
      { concurrency: TRANSCRIPT_READ_CONCURRENCY },
    );
    const parsedFiles = read.map(({ path, records, malformedRecords, update }) => {
      if (update === undefined) return { path, records, malformedRecords };
      // A scan of another window may have cached its own read of this file
      // meanwhile. Then keep whichever read saw the later file, so a slower
      // scan never replaces newer usage with older.
      const current = fileCache.get(path);
      if (
        current === update.replaces ||
        current === undefined ||
        isLaterRead(update.entry, current)
      ) {
        fileCache.set(path, {
          ...update.entry,
          records: correctedBatch(update.entry.records),
          tailRecords: correctedBatch(update.entry.tailRecords),
        });
        cacheDirty = true;
      }
      return { path, records, malformedRecords };
    });
    const livePaths = new Set(files.map((file) => file.path));
    for (const file of read) {
      if (file.failed || !file.path.endsWith(".jsonl.zst")) continue;
      const originalPath = file.path.slice(0, -4);
      // A successfully read archive replaces the original's saved records and diagnostics.
      if (!livePaths.has(originalPath) && fileCache.delete(originalPath)) cacheDirty = true;
    }
    const unread = failedPaths + read.filter((file) => file.failed).length;
    if (unread === 0) cover(source, windowStartMs);
    yield* Effect.annotateCurrentSpan({
      "usage.files": files.length,
      "usage.files_parsed": read.filter((file) => file.update !== undefined).length,
    });
    return {
      ...identity,
      files: parsedFiles,
      walked,
      ...(unread > 0
        ? {
            status: "partial",
            message: `${unread} transcript path(s) could not be read; usage may be incomplete.`,
          }
        : {}),
    } satisfies ScannedDir;
  });

  const collectDirs = Effect.fn("UsageService.collectDirs")(function* (
    { dirs, pending }: Effect.Success<ReturnType<typeof resolveTranscriptDirs>>,
    windowStartMs: number,
    settings: ServerSettingsValue,
    retentionCutoffMs: number,
    awaitRefresh: boolean,
    fromMemory: boolean,
  ) {
    const scans = Effect.forEach(
      scanReaders,
      ({ driver, reader }) =>
        usageInstances(driver, settings).pipe(
          Effect.flatMap((instances) =>
            reader.scan({ instances, settings, windowStartMs, retentionCutoffMs, awaitRefresh }),
          ),
          Effect.flatMap((sources) =>
            Effect.forEach(sources, ({ volumeId, ...source }) =>
              Effect.map(
                // A reader's own volumeId names a remote account, not a local directory.
                volumeId === undefined
                  ? Effect.all([
                      Effect.promise(() => readDirectoryVolumeId(source.dir)),
                      physicalSourceId(source.dir),
                    ])
                  : Effect.succeed<[string, string | undefined]>([volumeId, undefined]),
                ([resolved, sourceId]): ScannedDir => ({
                  ...source,
                  files: source.files?.map((file) => ({ ...file, malformedRecords: 0 })) ?? null,
                  provider: reader.provider,
                  volumeId: resolved,
                  ...(sourceId === undefined ? {} : { physicalSourceId: sourceId }),
                }),
              ),
            ),
          ),
          Effect.provideContext(readerContext),
        ),
      { concurrency: "unbounded" },
    );

    // Scan independent sources and transcript directories with bounded concurrency;
    // Effect.forEach preserves input order so the first copy still decides a duplicate's bucket.
    const [transcripts, scanDirs] = yield* Effect.all(
      [
        Effect.forEach(dirs, (dir) => scanTranscriptDir(dir, windowStartMs, fromMemory), {
          concurrency: 4,
        }),
        scans,
      ],
      { concurrency: "unbounded" },
    );
    const scanned: readonly ScannedDir[] = [...transcripts, ...pending, ...scanDirs.flat()];
    return scanned;
  });

  const LEDGER_BACKFILL_META_KEY = "backfill_v1_done";

  const recordToLedgerWrite = (input: {
    readonly record: UsageRecord;
    readonly recordKey: string;
    readonly sourceOrigin: UsageLedgerOrigin;
    readonly sourceDir: string;
    readonly catalogLookup: CatalogDisplayNameLookup;
  }): UsageLedgerWriteRecord => {
    const { record, recordKey, sourceOrigin, sourceDir, catalogLookup } = input;
    return {
      provider: record.provider,
      recordKey,
      sourceOrigin,
      sessionId: record.sessionId,
      sourceDir,
      timestampMs: record.timestampMs,
      model: record.model,
      rateModel: record.rateModel ?? null,
      catalogDisplayName: catalogLookup.get(record.provider, record.model) ?? null,
      uncachedInputTokens: record.totals.uncachedInputTokens,
      cachedInputTokens: record.totals.cachedInputTokens,
      cacheCreationTokens: record.totals.cacheCreationTokens,
      cacheCreation1hTokens: record.cacheCreation1hTokens ?? 0,
      outputTokens: record.totals.outputTokens,
      reasoningTokens: record.totals.reasoningTokens,
      reportedCostUsd: record.reportedCostUsd,
      speed: record.speed,
      ttftMs: record.ttftMs ?? null,
      durationMs: record.durationMs ?? null,
      decodeMs: record.decodeMs ?? null,
      recordVersion: sourceOrigin === "cache_backfill" ? 1 : CURRENT_USAGE_LEDGER_RECORD_VERSION,
    };
  };

  // One-time idempotent historical backfill into `usage_ledger_records` rescuing deleted DSH
  // sessions from `dsh-usage-cache-v1.json`, `usage-scan-cache`, and `provider_turns`, plus
  // rewriting any legacy `antigravity-model-<id>` placeholder rows.
  const ensureLedgerBackfilled = yield* Effect.cached(
    Effect.gen(function* () {
      if (Option.isNone(usageLedgerOption)) return;
      const ledger = usageLedgerOption.value;
      yield* ledger.repairAntigravityPlaceholders();
      const alreadyDone = yield* ledger.getMeta(LEDGER_BACKFILL_META_KEY);
      if (alreadyDone === "1") return;

      const catalogLookup = yield* readCatalogDisplayNames();
      const backfillBatch: Array<UsageLedgerWriteRecord> = [];

      // 1. Rescue persisted DSH disk cache (`dsh-usage-cache-v1.json`), which may contain
      //    billions of tokens from sessions already deleted from `~/.dsh/sessions`.
      const dshCachePath = resolveDefaultDshUsageCachePath(hostEnvironment, hostPlatform);
      if (dshCachePath !== undefined) {
        const dshCachedFiles = yield* Effect.promise(() =>
          readPersistedDshUsageCacheFilesAsync(dshCachePath),
        ).pipe(Effect.catchCause(() => Effect.succeed([])));
        for (const cachedFile of dshCachedFiles) {
          const occ = new Map<string, number>();
          const sourceDir = path.dirname(cachedFile.path);
          for (const record of cachedFile.records) {
            const key = formatUsageRecordKey(record);
            const count = (occ.get(key) ?? 0) + 1;
            occ.set(key, count);
            const recordKey = record.dedupeKey ?? `${key}:${count}`;
            backfillBatch.push(
              recordToLedgerWrite({
                record,
                recordKey,
                sourceOrigin: "cache_backfill",
                sourceDir,
                catalogLookup,
              }),
            );
          }
        }
      }

      // 2. Rescue loaded `usage-scan-cache` transcript records (including already deleted transcripts).
      yield* ensureScanCacheLoaded;
      for (const [filePath, entry] of fileCache) {
        const occ = new Map<string, number>();
        const sourceDir = path.dirname(filePath);
        const allRecords =
          entry.tailRecords.length === 0 ? entry.records : [...entry.records, ...entry.tailRecords];
        for (const raw of allRecords) {
          const record = correctedRecord(raw);
          const key = formatUsageRecordKey(record);
          const count = (occ.get(key) ?? 0) + 1;
          occ.set(key, count);
          const recordKey = record.dedupeKey ?? `${key}:${count}`;
          backfillBatch.push(
            recordToLedgerWrite({
              record,
              recordKey,
              sourceOrigin: "cache_backfill",
              sourceDir,
              catalogLookup,
            }),
          );
        }
      }

      if (backfillBatch.length > 0) {
        yield* ledger.upsertRecords(backfillBatch);
      }

      // 3. Backfill terminal `provider_turns` rows from `statev2.sqlite` (`live_turn` fallback).
      yield* ledger.backfillFromProviderTurns(catalogLookup);
      yield* ledger.repairAntigravityPlaceholders();
      yield* ledger.setMeta(LEDGER_BACKFILL_META_KEY, "1");
    }).pipe(Effect.ignoreCause),
  );

  const scanSummary = Effect.fn("UsageService.scanSummary")(function* (
    input: UsageSummaryInput,
    settings: ServerSettingsValue,
    provisional: boolean,
  ) {
    if (input.sinceDay > input.untilDay) {
      return yield* new UsageReadError({
        reason: "invalidWindow",
        detail: `sinceDay '${input.sinceDay}' is after untilDay '${input.untilDay}'`,
      });
    }

    let hourlyWindow: { readonly sinceTimeMs: number; readonly untilTimeMs: number } | null = null;
    if (input.resolution === "hour") {
      const sinceTime =
        input.sinceTime === undefined ? Option.none() : DateTime.make(input.sinceTime);
      const untilTime =
        input.untilTime === undefined ? Option.none() : DateTime.make(input.untilTime);
      if (Option.isNone(sinceTime) || Option.isNone(untilTime)) {
        return yield* new UsageReadError({
          reason: "invalidWindow",
          detail: "Hourly usage requires valid sinceTime and untilTime instants",
        });
      }
      const sinceTimeMs = DateTime.toEpochMillis(sinceTime.value);
      const untilTimeMs = DateTime.toEpochMillis(untilTime.value);
      const durationMs = untilTimeMs - sinceTimeMs;
      if (durationMs <= 0 || durationMs > MAX_HOURLY_WINDOW_MS) {
        return yield* new UsageReadError({
          reason: "invalidWindow",
          detail: "Hourly usage window must be greater than zero and at most 24 hours",
        });
      }
      hourlyWindow = { sinceTimeMs, untilTimeMs };
    }

    const startedAtMs = yield* Clock.currentTimeMillis;
    yield* ensureScanCacheLoaded;
    yield* ensureLedgerBackfilled;

    const windowStart = DateTime.make(`${input.sinceDay}T00:00:00Z`);
    if (Option.isNone(windowStart)) {
      return yield* new UsageReadError({
        reason: "invalidWindow",
        detail: `sinceDay '${input.sinceDay}' is not a valid date`,
      });
    }
    const windowStartMs =
      (hourlyWindow?.sinceTimeMs ?? DateTime.toEpochMillis(windowStart.value)) - MTIME_SLACK_MS;

    const retentionCutoffMs =
      settings.usageHistoryRetentionDays === "unlimited"
        ? 0
        : Math.max(0, startedAtMs - settings.usageHistoryRetentionDays * 24 * 60 * 60 * 1000);

    const awaitRefresh = input.awaitRefresh === true;
    const collect = Effect.gen(function* () {
      const resolved = yield* resolveTranscriptDirs(settings, retentionCutoffMs, awaitRefresh).pipe(
        Effect.provideContext(readerContext),
      );
      // A window no complete scan has read would show partial totals, so every directory must cover it.
      // Saved files are keyed by path, so two providers reading one directory keep only one parse.
      const fromMemory =
        provisional &&
        resolved.dirs.length > 0 &&
        new Set(resolved.dirs.map((source) => source.dir)).size === resolved.dirs.length &&
        resolved.dirs.every(
          (source) => (coveredSince.get(coverageKey(source)) ?? Infinity) <= windowStartMs,
        );
      const [, scanned] = yield* Effect.all(
        [
          loadSavedRates,
          collectDirs(
            resolved,
            windowStartMs,
            settings,
            retentionCutoffMs,
            awaitRefresh,
            fromMemory,
          ),
        ],
        { concurrency: 2 },
      );
      return { scannedDirs: scanned, fromMemory };
    });
    const [{ scannedDirs, fromMemory }] = yield* Effect.all([collect, Effect.void], {
      concurrency: 2,
    });

    const priceOverrides = createOverrideRateTable(settings.usagePriceOverrides);
    const modelAliases = resolveModelAliases(settings.usageModelAliases);
    const sources: UsageSource[] = [];

    // Deleted transcripts' saved usage still aggregates and deduplicates normally.
    const retainedSinceMs = Math.max(windowStartMs, retentionCutoffMs);
    // Saved paths are files below a scanned root, so their folder decides; folders repeat thousands of times.
    const withinDir = (dir: string) => {
      const foldersWithin = new Map<string, boolean>();
      return (filePath: string) => {
        const folder = path.dirname(filePath);
        let within = foldersWithin.get(folder);
        if (within === undefined) {
          within = isWithinDirectory(folder, dir);
          foldersWithin.set(folder, within);
        }
        return within;
      };
    };
    const filesByDir: Array<
      Array<{
        readonly path: string;
        readonly records: readonly UsageRecord[];
        readonly malformedRecords: number;
      }>
    > = [];
    let cacheScanSteps = 0;
    for (const { provider, dir, files } of scannedDirs) {
      const retainedFiles = [...(files ?? [])];
      if (transcriptFormats.has(provider) && fileCache.size > 0) {
        const livePaths = new Set(retainedFiles.map((file) => file.path));
        const isRetained = withinDir(dir);
        for (const [filePath, entry] of fileCache) {
          cacheScanSteps += 1;
          if (cacheScanSteps % AGGREGATION_YIELD_INTERVAL === 0) {
            yield* Effect.yieldNow;
          }
          if (
            entry.provider !== provider ||
            entry.mtimeMs < retainedSinceMs ||
            livePaths.has(filePath) ||
            !isRetained(filePath)
          )
            continue;
          retainedFiles.push({
            path: filePath,
            records:
              entry.tailRecords.length === 0
                ? entry.records
                : [...entry.records, ...entry.tailRecords],
            malformedRecords: entry.malformedRecords,
          });
        }
      }
      filesByDir.push(retainedFiles);
    }
    // Usage two transcripts share counts in the first one, so saved files take the order an exact
    // scan reads them in: walked files in walk order, then the directory's deleted files.
    for (const { provider, dir, walked } of fromMemory ? [] : scannedDirs) {
      if (walked === undefined) continue;
      const within = withinDir(dir);
      const isMember = (filePath: string): boolean => {
        const entry = fileCache.get(filePath);
        return entry !== undefined && entry.provider === provider && within(filePath);
      };

      // O(N + W) zero-allocation fast path: verify existing relative order in `fileCache`
      // before allocating Sets/Arrays or rebuilding the cache Map.
      let walkIdx = 0;
      while (walkIdx < walked.length && !isMember(walked[walkIdx]!)) {
        walkIdx += 1;
      }
      let memberCount = 0;
      let alreadyOrdered = true;
      for (const [filePath, entry] of fileCache) {
        if (entry.provider !== provider || !within(filePath)) continue;
        memberCount += 1;
        if (walkIdx < walked.length) {
          if (filePath === walked[walkIdx]) {
            walkIdx += 1;
            while (walkIdx < walked.length && !isMember(walked[walkIdx]!)) {
              walkIdx += 1;
            }
          } else {
            alreadyOrdered = false;
            break;
          }
        }
      }
      if (alreadyOrdered && (memberCount < 2 || walkIdx >= walked.length)) continue;

      const saved = [...fileCache.keys()];
      const members = new Set(
        saved.filter(
          (filePath) => fileCache.get(filePath)!.provider === provider && within(filePath),
        ),
      );
      if (members.size < 2) continue;
      const listed = new Set(walked);
      const target = [
        ...walked.filter((filePath) => members.has(filePath)),
        ...saved.filter((filePath) => members.has(filePath) && !listed.has(filePath)),
      ];
      let next = 0;
      const ordered = saved.map((filePath) => (members.has(filePath) ? target[next++]! : filePath));
      if (ordered.every((filePath, index) => filePath === saved[index])) continue;
      const entries = new Map(fileCache);
      fileCache.clear();
      for (const filePath of ordered) fileCache.set(filePath, entries.get(filePath)!);
      cacheDirty = true;
    }

    // Zero silent outbound pricing fetches during summary reads: use bundled snapshot + saved local cache.
    // Users refresh remote pricing explicitly via `UsageService.refreshRates`.
    const summaryPricing = pricing();
    const catalogLookup = yield* readCatalogDisplayNames();

    const aggregator = new UsageAggregator({
      timeZone: input.timeZone,
      sinceDay: input.sinceDay,
      untilDay: input.untilDay,
      resolution: input.resolution ?? "day",
      ...hourlyWindow,
      rates,
      priceOverrides,
      modelAliases,
      rateModel: (provider, model) => providerRateModels.get(provider)?.(model),
      catalogDisplayName: (provider, model) => catalogLookup.get(provider, model),
      ...(input.modelFilter === undefined ? {} : { modelFilter: input.modelFilter }),
    });

    const windowEndMs =
      hourlyWindow?.untilTimeMs ??
      Date.parse(`${input.untilDay}T00:00:00Z`) + 86400000 + MTIME_SLACK_MS;
    let resolvedAny = false;
    for (const { reader } of transcriptReaders) {
      if (reader.resolveServiceTiers === undefined || fromMemory) continue;
      const pending = new Set<UsageRecord>();
      for (const [index, files] of filesByDir.entries()) {
        if (scannedDirs[index]?.provider !== reader.provider) continue;
        for (const file of files) {
          for (const raw of file.records) {
            const record = correctedRecord(raw);
            if (
              record.provider === reader.provider &&
              record.unresolvedServiceTierTurnId !== undefined &&
              record.timestampMs >= windowStartMs &&
              record.timestampMs < windowEndMs
            ) {
              pending.add(record);
            }
          }
        }
      }
      if (pending.size === 0) continue;
      const resolved = yield* reader
        .resolveServiceTiers([...pending])
        .pipe(Effect.provideContext(readerContext));
      for (const [record, speed] of resolved) {
        const { unresolvedServiceTierTurnId: _turnId, ...rest } = record;
        resolvedRecords.set(record, { ...rest, speed });
        resolvedAny = true;
      }
    }
    if (resolvedAny) {
      for (const [filePath, entry] of fileCache) {
        const records = correctedBatch(entry.records);
        const tailRecords = correctedBatch(entry.tailRecords);
        if (records === entry.records && tailRecords === entry.tailRecords) continue;
        // Update the current entry by identity; a slow resolver cannot restore an older file.
        fileCache.set(filePath, { ...entry, records, tailRecords });
        cacheDirty = true;
      }
    }
    const crossFileSessions = sharedSessions(filesByDir.flat());
    const aggregatedLedgerKeys = new Set<string>();
    const liveGranularSessions = new Set<string>();
    const granularStepsByProviderModel = new Map<
      string,
      Array<{ readonly timestampMs: number; readonly outputTokens: number }>
    >();
    const allowedLedgerProviders = new Set<UsageProviderKind>();
    for (const entry of scannedDirs) {
      allowedLedgerProviders.add(entry.provider);
    }
    for (const [id, instance] of Object.entries(settings.providerInstances)) {
      if (!isProviderInstanceEnabledForUsage(id, instance)) continue;
      const kind = usageProviderKindForSettingsInstance(id, instance);
      if (kind !== null) allowedLedgerProviders.add(kind);
    }
    const ledgerWriteBatch: Array<UsageLedgerWriteRecord> = [];
    const reparsedSingleFileScanSessions = new Map<UsageProviderKind, Set<string>>();
    const pendingSyncedLedgerFiles: Array<readonly [string, SyncedLedgerFileSnapshot]> = [];
    const ledgerSourceBatch: Array<UsageLedgerSourceRow> = [];
    const sourceSessionSets: Array<Set<string>> = [];
    const sourceIndexByKey = new Map<string, number>();
    const sourceIndexByProvider = new Map<UsageProviderKind, number>();
    const trackLedger = Option.isSome(usageLedgerOption);

    for (const [
      index,
      {
        provider,
        dir,
        volumeId,
        physicalSourceId,
        files,
        status,
        message,
        refreshing,
        hostId: sourceHostId,
      },
    ] of scannedDirs.entries()) {
      let scannedFiles = 0;
      let skippedFiles = 0;
      let malformedRecords = 0;
      // Distinct per directory. Buckets carry per-cell session counts, but a
      // session spans days and models, so clients total this figure instead.
      const sessionIds = new Set<string>();
      let counted = false;
      const sourceOrigin: UsageLedgerOrigin = transcriptFormats.has(provider)
        ? "transcript"
        : "scan";
      const isSharedSessionProvider = sharedSessionProviders.has(provider);

      let aggregatedInDir = 0;
      for (const file of filesByDir[index] ?? []) {
        malformedRecords += file.malformedRecords;
        if (file.records.length === 0) {
          skippedFiles += 1;
          continue;
        }
        scannedFiles += 1;

        const cacheEntry = fileCache.get(file.path);
        const fileSyncKey = `${provider}\0${dir}\0${file.path}`;
        const fileSnapshot: SyncedLedgerFileSnapshot = {
          recordsRef: cacheEntry !== undefined ? cacheEntry.records : file.records,
          tailRef: cacheEntry?.tailRecords,
          mtimeMs: cacheEntry?.mtimeMs,
          size: cacheEntry?.size,
          length: file.records.length,
        };
        const prevSync = syncedLedgerFiles.get(fileSyncKey);
        const hasCrossFileSession =
          isSharedSessionProvider &&
          crossFileSessions.size > 0 &&
          file.records.some((r) => crossFileSessions.has(r.sessionId));
        const shouldWriteFileToLedger =
          trackLedger &&
          !fromMemory &&
          (hasCrossFileSession ||
            prevSync === undefined ||
            prevSync.recordsRef !== fileSnapshot.recordsRef ||
            prevSync.tailRef !== fileSnapshot.tailRef ||
            prevSync.mtimeMs !== fileSnapshot.mtimeMs ||
            prevSync.size !== fileSnapshot.size ||
            prevSync.length !== fileSnapshot.length);

        const eventOccurrences = new Map<string, number>();
        for (const rawRecord of file.records) {
          aggregatedInDir += 1;
          if (aggregatedInDir % AGGREGATION_YIELD_INTERVAL === 0) {
            yield* Effect.yieldNow;
          }
          const record = correctedRecord(rawRecord);
          let usageRecord = record;
          let fallbackKey: string | undefined;
          let fallbackOccurrence = 0;
          const isCrossFileShared =
            isSharedSessionProvider && crossFileSessions.has(record.sessionId);
          if (isCrossFileShared || (trackLedger && record.dedupeKey === null)) {
            fallbackKey = formatUsageRecordKey(record);
            fallbackOccurrence = (eventOccurrences.get(fallbackKey) ?? 0) + 1;
            eventOccurrences.set(fallbackKey, fallbackOccurrence);
          }
          if (isCrossFileShared) {
            // Dedupe moved copies but retain repeated equal events within a file, including second-precision timestamps.
            usageRecord = { ...record, dedupeKey: fallbackKey! + ":" + fallbackOccurrence };
          }
          if (trackLedger) {
            const ledgerKey =
              usageRecord.dedupeKey ??
              `${fallbackKey ?? formatUsageRecordKey(record)}:${fallbackOccurrence || 1}`;
            aggregatedLedgerKeys.add(`${record.provider}\0${ledgerKey}`);
            if (record.sessionId.length > 0) {
              liveGranularSessions.add(`${record.provider}\0${record.sessionId}`);
            }
            if (record.totals.outputTokens > 0) {
              const stepSample = {
                timestampMs: record.timestampMs,
                outputTokens: record.totals.outputTokens,
              };
              const modelKeys = new Set<string>([
                normalizeCoverageModelKey(record.model),
                ...(record.rateModel ? [normalizeCoverageModelKey(record.rateModel)] : []),
              ]);
              for (const mk of modelKeys) {
                if (!mk) continue;
                const key = `${record.provider}\0${mk}`;
                const list = granularStepsByProviderModel.get(key);
                if (list === undefined) granularStepsByProviderModel.set(key, [stepSample]);
                else list.push(stepSample);
              }
            }
            if (shouldWriteFileToLedger) {
              ledgerWriteBatch.push(
                recordToLedgerWrite({
                  record: usageRecord,
                  recordKey: ledgerKey,
                  sourceOrigin,
                  sourceDir: dir,
                  catalogLookup,
                }),
              );
              if (
                sourceOrigin === "scan" &&
                (record.provider === "antigravity" || record.provider === "dsh") &&
                record.sessionId.length > 0
              ) {
                let sessions = reparsedSingleFileScanSessions.get(record.provider);
                if (sessions === undefined) {
                  sessions = new Set<string>();
                  reparsedSingleFileScanSessions.set(record.provider, sessions);
                }
                sessions.add(record.sessionId);
              }
            }
          }
          if (aggregator.add(usageRecord, dir)) {
            counted = true;
            if (record.sessionId.length > 0) sessionIds.add(record.sessionId);
          }
        }
        if (shouldWriteFileToLedger && !hasCrossFileSession) {
          pendingSyncedLedgerFiles.push([fileSyncKey, fileSnapshot]);
        }
      }

      const sourceMessage =
        message ?? (files === null ? "No transcript directory on this environment." : null);
      const sourceIndex = sources.length;
      sourceSessionSets.push(sessionIds);
      sourceIndexByKey.set(`${provider}\0${dir}`, sourceIndex);
      if (!sourceIndexByProvider.has(provider)) {
        sourceIndexByProvider.set(provider, sourceIndex);
      }
      if (trackLedger && !fromMemory && files !== null) {
        ledgerSourceBatch.push({
          provider,
          resolvedHomePath: dir,
          hostId: sourceHostId ?? hostId,
          volumeId,
          physicalSourceId: physicalSourceId ?? null,
          lastSeenAtMs: startedAtMs,
        });
      }
      sources.push({
        fingerprint: {
          hostId: sourceHostId ?? hostId,
          provider,
          resolvedHomePath: dir,
          volumeId,
          ...(physicalSourceId === undefined ? {} : { physicalSourceId }),
        },
        status:
          files === null && scannedFiles === 0
            ? "missing"
            : malformedRecords > 0
              ? status === undefined || status === "ok"
                ? "partial"
                : status
              : (status ?? "ok"),
        scannedFiles,
        skippedFiles,
        malformedRecords,
        distinctSessions: sessionIds.size,
        message:
          malformedRecords > 0
            ? [sourceMessage, formatMalformedUsageWarning(malformedRecords)]
                .filter(Boolean)
                .join(" ")
            : sourceMessage,
        // A saved answer misses what changed since its scan, so the client must ask again. An
        // empty source stays unmarked: it would only flash a loading row.
        ...(refreshing || (fromMemory && counted && transcriptFormats.has(provider))
          ? { refreshing: true }
          : {}),
      });
    }

    if (Option.isSome(usageLedgerOption)) {
      const ledger = usageLedgerOption.value;
      if (!fromMemory) {
        if (ledgerWriteBatch.length > 0) {
          const written = yield* ledger.upsertRecords(ledgerWriteBatch);
          if (written === ledgerWriteBatch.length) {
            for (const [key, snapshot] of pendingSyncedLedgerFiles) {
              syncedLedgerFiles.set(key, snapshot);
            }
            for (const [providerKind, sessionIds] of reparsedSingleFileScanSessions) {
              yield* ledger.pruneStaleSessionRecords({
                provider: providerKind,
                sessionIds: [...sessionIds],
                minRecordVersion: CURRENT_USAGE_LEDGER_RECORD_VERSION,
              });
            }
          }
        }
        if (ledgerSourceBatch.length > 0) {
          yield* ledger.upsertSources(ledgerSourceBatch);
        }
      }
      const ledgerRows = yield* ledger.queryWindow({
        sinceMs: windowStartMs,
        untilMs: windowEndMs,
      });
      if (ledgerRows.length > 0) {
        // Pass 1: seed granular session & per-model step indexes from persisted history
        // (including deleted sessions) so degraded `live_turn` rows can never double-count them,
        // and collect canonical Prismux `threadId` mappings for native `sessionId` values.
        for (const row of ledgerRows) {
          if (row.sessionId.length > 0 && row.threadId && row.threadId.trim().length > 0) {
            aggregator.registerSessionThreadId(row.provider, row.sessionId, row.threadId);
          }
          if (row.sourceOrigin === "live_turn") continue;
          const lk = `${row.provider}\0${row.recordKey}`;
          if (aggregatedLedgerKeys.has(lk)) continue;
          if (row.sessionId.length > 0) {
            liveGranularSessions.add(`${row.provider}\0${row.sessionId}`);
          }
          if (row.outputTokens > 0) {
            const stepSample = {
              timestampMs: row.timestampMs,
              outputTokens: row.outputTokens,
            };
            const modelKeys = new Set<string>([
              normalizeCoverageModelKey(row.model),
              ...(row.rateModel ? [normalizeCoverageModelKey(row.rateModel)] : []),
            ]);
            for (const mk of modelKeys) {
              if (!mk) continue;
              const key = `${row.provider}\0${mk}`;
              const list = granularStepsByProviderModel.get(key);
              if (list === undefined) granularStepsByProviderModel.set(key, [stepSample]);
              else list.push(stepSample);
            }
          }
        }

        let savedSourcesByKey: Map<string, UsageLedgerSourceRow> | undefined;
        const dirtySourceIndices = new Set<number>();
        let ledgerMerged = 0;
        for (const row of ledgerRows) {
          ledgerMerged += 1;
          if (ledgerMerged % AGGREGATION_YIELD_INTERVAL === 0) {
            yield* Effect.yieldNow;
          }
          const lk = `${row.provider}\0${row.recordKey}`;
          if (aggregatedLedgerKeys.has(lk)) continue;
          if (!includeUnconfiguredDrivers && !allowedLedgerProviders.has(row.provider)) {
            continue;
          }
          if (row.sourceOrigin === "live_turn") {
            if (
              row.sessionId.length > 0 &&
              liveGranularSessions.has(`${row.provider}\0${row.sessionId}`)
            ) {
              continue;
            }
            if (row.outputTokens > 0) {
              const coverageKey = `${row.provider}\0${normalizeCoverageModelKey(row.model)}`;
              const steps = granularStepsByProviderModel.get(coverageKey);
              if (steps !== undefined && steps.length > 0) {
                const winStart =
                  Math.min(
                    row.turnStartedAtMs ?? Infinity,
                    row.timestampMs - Math.max(row.durationMs ?? 0, 15_000),
                  ) - 5_000;
                const winEnd = row.timestampMs + 15_000;
                let coveredOutput = 0;
                let coveredCount = 0;
                for (const step of steps) {
                  if (step.timestampMs >= winStart && step.timestampMs <= winEnd) {
                    coveredOutput += step.outputTokens;
                    coveredCount += 1;
                  }
                }
                if (
                  coveredCount > 0 &&
                  coveredOutput >= Math.floor(row.outputTokens * 0.75) &&
                  (coveredCount >= 2 ||
                    Math.abs(coveredOutput - row.outputTokens) <=
                      Math.max(20, Math.round(row.outputTokens * 0.15)))
                ) {
                  continue;
                }
              }
            }
          }
          const ledgerRecord = ledgerRowToUsageRecord(row);
          if (!aggregator.add(ledgerRecord, row.sourceDir)) continue;
          aggregatedLedgerKeys.add(lk);

          const exactSourceKey = `${row.provider}\0${row.sourceDir}`;
          let targetIdx =
            sourceIndexByKey.get(exactSourceKey) ?? sourceIndexByProvider.get(row.provider);
          if (targetIdx === undefined) {
            if (savedSourcesByKey === undefined) {
              const savedSources = yield* ledger.listSources();
              savedSourcesByKey = new Map(
                savedSources.map((s) => [`${s.provider}\0${s.resolvedHomePath}`, s] as const),
              );
            }
            const savedMeta = savedSourcesByKey.get(exactSourceKey);
            targetIdx = sources.length;
            const newSessionSet = new Set<string>();
            sourceSessionSets.push(newSessionSet);
            sourceIndexByKey.set(exactSourceKey, targetIdx);
            sourceIndexByProvider.set(row.provider, targetIdx);
            sources.push({
              fingerprint: {
                hostId: savedMeta?.hostId ?? hostId,
                provider: row.provider,
                resolvedHomePath: row.sourceDir,
                volumeId: savedMeta?.volumeId ?? "",
                ...(savedMeta?.physicalSourceId
                  ? { physicalSourceId: savedMeta.physicalSourceId }
                  : {}),
              },
              status: "ok",
              scannedFiles: 0,
              skippedFiles: 0,
              malformedRecords: 0,
              distinctSessions: 0,
              message: null,
            });
          }

          const targetSessions = sourceSessionSets[targetIdx]!;
          if (row.sessionId.length > 0) {
            targetSessions.add(row.sessionId);
          }
          dirtySourceIndices.add(targetIdx);
        }
        for (const targetIdx of dirtySourceIndices) {
          const currentSource = sources[targetIdx]!;
          sources[targetIdx] = {
            ...currentSource,
            status: currentSource.status === "missing" ? "ok" : currentSource.status,
            message: currentSource.status === "missing" ? null : currentSource.message,
            distinctSessions: sourceSessionSets[targetIdx]!.size,
          };
        }
      }
    }

    yield* settingsService
      .withSettingsSnapshot((currentSettings) =>
        Effect.sync(() => {
          if (settings.usageHistoryRetentionDays === currentSettings.usageHistoryRetentionDays) {
            const pruned = pruneScanCache(fileCache, retentionCutoffMs);
            if (pruned > 0) {
              cacheDirty = true;
              // Pruned files are no longer saved, so nothing before the cutoff stays covered.
              for (const [key, since] of coveredSince) {
                if (since < retentionCutoffMs) coveredSince.set(key, retentionCutoffMs);
              }
            }
            const bounded = boundScanCacheEntries(fileCache, MAX_FILE_CACHE_ENTRIES);
            if (bounded.removed > 0) {
              cacheDirty = true;
              for (const [key, since] of coveredSince) {
                if (since < bounded.maxEvictedMtimeMs) {
                  coveredSince.set(key, bounded.maxEvictedMtimeMs);
                }
              }
            }
          }
        }),
      )
      .pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("failed to read settings before pruning the usage cache", { cause }),
        ),
      );

    const aggregated = aggregator.finish();
    const readAt = yield* DateTime.now;
    const finishedAtMs = yield* Clock.currentTimeMillis;

    const summary = {
      contractVersion: USAGE_CONTRACT_VERSION,
      readAt: DateTime.formatIso(readAt),
      timeZone: input.timeZone,
      sinceDay: input.sinceDay,
      untilDay: input.untilDay,
      buckets: aggregated.buckets,
      sources,
      pricing: summaryPricing,
      scanDurationMs: Math.max(0, finishedAtMs - startedAtMs),
      ...(input.modelFilter === undefined ? {} : { modelFilter: input.modelFilter }),
      callLogs: aggregated.callLogs,
    } satisfies UsageSummary;
    return { summary, fromMemory };
  });

  const readWindow = Effect.fn("UsageService.readWindow")(function* (
    input: UsageSummaryInput,
    settings: ServerSettingsValue,
    provisional: boolean,
  ) {
    const { summary, fromMemory } = yield* scanSummary(input, settings, provisional);
    // With nothing marked refreshing the client would keep a saved answer as final.
    return fromMemory && !summary.sources.some((source) => source.refreshing === true)
      ? (yield* scanSummary(input, settings, false)).summary
      : summary;
  });

  const inflightScans = new Map<string, Deferred.Deferred<UsageSummary, UsageReadError>>();

  const scanKey = (
    input: UsageSummaryInput,
    settings: ServerSettingsValue,
    provisional: boolean,
  ): string =>
    JSON.stringify([
      input.timeZone,
      input.sinceDay,
      input.untilDay,
      input.resolution ?? "day",
      input.sinceTime ?? null,
      input.untilTime ?? null,
      settings,
      input.awaitRefresh === true,
      provisional,
      input.modelFilter ?? null,
    ]);

  const readSummary = Effect.fn("UsageService.readSummary")(function* (
    requested: UsageSummaryInput,
  ) {
    const { modelFilter: requestedFilter, ...unfiltered } = requested;
    const modelFilter = canonicalModelFilter(requestedFilter);
    const input = modelFilter === undefined ? unfiltered : { ...unfiltered, modelFilter };
    const settings = yield* readSettings;
    const provisional = input.provisional === true && input.awaitRefresh !== true;
    const key = scanKey(input, settings, provisional);
    const deferred = yield* Effect.uninterruptible(
      Effect.gen(function* () {
        const existing = inflightScans.get(key);
        if (existing !== undefined) return existing;

        // Register and fork atomically so cancellation cannot leave a Deferred without a scan.
        const created = Deferred.makeUnsafe<UsageSummary, UsageReadError>();
        inflightScans.set(key, created);
        // Detach so caller departure cannot cancel shared scans; finished scans warm the cache.
        // Register writes before releasing waiters, but start writing after delivering their summary.
        yield* readWindow(input, settings, provisional).pipe(
          Effect.onExit((exit) =>
            Effect.sync(() => inflightScans.delete(key)).pipe(
              Effect.andThen(Exit.isSuccess(exit) ? schedulePersist : Effect.void),
              Effect.andThen(Deferred.done(created, exit)),
            ),
          ),
          Effect.forkDetach,
        );
        return created;
      }),
    );
    return yield* Deferred.await(deferred);
  });

  return { readSummary, refreshRates, awaitPersisted } as const;
});

export const layer = Layer.effect(UsageService, make);
