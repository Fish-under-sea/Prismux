import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import * as NodeProcess from "node:process";
import { compareSemver, parseSemver } from "@prismux/cordis-kernel";
import {
  DEFAULT_APP_VERSION,
  DEFAULT_UPDATE_POLICY,
  NETWORK_ROUTE_PREFERENCES,
  PLUGIN_REGISTRY_IDS,
  UPDATE_ENDPOINTS,
  UPDATE_POLICY_SCHEMA_VERSION,
  type NetworkRoutePreference,
  type SourceProbeReport,
  type UpdateAssetInfo,
  type UpdateCheckResult,
  type UpdateDownloadProgress,
  type UpdateDownloadResult,
  type UpdateInstallState,
  type UpdatePolicyConfig,
  type UpdatePolicyPatch,
  type UpdaterSseEventType,
  type UpdateSourceId,
} from "@prismux/protocol";
import { readJsonProtected } from "../storage/VersionedJsonStore.js";
import { writeFileAtomic, writeJsonAtomicSync } from "../utils/atomicWrite.js";
import { resolve7zaBinary, resolve7zaBinaryAsync } from "./updaterArchive.js";
import { executeAssetDownload, type UpdaterDownloadContext } from "./updaterDownloader.js";
import { getFileSizeIfExistsAsync, isLoopbackHostname } from "./updaterHttp.js";
import {
  checkSingleSourceWithContext,
  probeSourcesWithContext,
  selectDownloadAsset,
  type UpdaterSourceCheckContext,
} from "./updaterSourceCheck.js";
import {
  DEFAULT_AUTO_CHECK_INITIAL_DELAY_MS,
  DEFAULT_AUTO_CHECK_INTERVAL_MS,
  DEFAULT_MAX_REDIRECTS,
  DEFAULT_MAX_RETAINED_NEWER_INSTALLERS,
  DEFAULT_MAX_RETRIES,
  DEFAULT_RETRY_DELAYS_MS,
  DEFAULT_UPDATE_CACHE_MAX_BYTES,
  DEFAULT_UPDATE_TEMP_MAX_AGE_MS,
  DOWNLOAD_PROGRESS_MAX_PERCENT,
  INSTALLER_ARTIFACT_EXT_RE,
  MAX_UPDATER_PROGRESS_LOGS,
  POLICY_FILENAME,
  PROGRESS_SSE_MIN_PERCENT_DELTA,
  PROGRESS_SSE_THROTTLE_MS,
  UpdateIntegrityError,
  VERIFY_MAX_PERCENT,
  applyGhProxyPrefix,
  computePathSizeSafe,
  decodeProcessOutputSafely,
  extractInstallerVersionFromFilename,
  isRecord,
  normalizeBaseUrl,
  requireValidSha256,
  roundPercent1,
  sanitizeAssetFileName,
  unrefTimerHandle,
  type AppUpdaterEndpoints,
  type AppUpdaterOptions,
  type AppUpdaterSseEventPayload,
  type AppUpdaterStatusSnapshot,
  type AppUpdaterTimerApi,
  type CheckForUpdatesOptions,
  type DownloadUpdateOptions,
  type UpdateCacheCleanupOptions,
  type UpdateCacheCleanupResult,
  type UpdaterHttpSecurityOptions,
  type UpdaterProgressLogEntry,
  type UpdaterProgressLogLevel,
} from "./updaterTypes.js";

export {
  DEFAULT_AUTO_CHECK_INITIAL_DELAY_MS,
  DEFAULT_AUTO_CHECK_INTERVAL_MS,
  DEFAULT_MAX_RETAINED_NEWER_INSTALLERS,
  DEFAULT_UPDATE_CACHE_MAX_BYTES,
  DEFAULT_UPDATE_TEMP_MAX_AGE_MS,
  MAX_RELEASE_NOTES_CHARS,
  MAX_UPDATER_PROGRESS_LOGS,
  UpdateHttpError,
  UpdateIntegrityError,
  applyGhProxyPrefix,
  computeWeightedSourceScore,
  decodeProcessOutputSafely,
  extractInstallerVersionFromFilename,
  type AppUpdaterEndpoints,
  type AppUpdaterOptions,
  type AppUpdaterSseEventPayload,
  type AppUpdaterStatusSnapshot,
  type AppUpdaterTimerApi,
  type CheckForUpdatesOptions,
  type DownloadUpdateOptions,
  type UpdateCacheCleanupOptions,
  type UpdateCacheCleanupResult,
  type UpdateDownloadProgress,
  type UpdaterHttpSecurityOptions,
  type UpdaterProgressLogEntry,
  type UpdaterProgressLogLevel,
} from "./updaterTypes.js";

export {
  UPDATER_ALLOWED_EXACT_HOSTS,
  isAllowedUpdaterHost,
  openHttpWithRedirects,
  validateUpdaterHttpUrl,
} from "./updaterHttp.js";

export {
  classifyPackageAssetKind,
  extractGiteeReleaseBodyFromHtml,
  normalizeReleaseNotesBody,
  parseGiteeWebReleasesHtml,
  parseGitHubExpandedAssetsHtml,
  parseGitHubReleasesAtomXml,
  parseGitHubWebReleasesFallback,
  parseGitHubWebReleasesHtml,
  parseHumanReadableByteSize,
  selectSoftwareChecksumAsset,
  type GiteeWebParsedRelease,
  type GitHubWebParsedAsset,
  type GitHubWebParsedRelease,
  type GitHubWebReleasesFallbackInput,
} from "./updaterReleaseParsers.js";

export {
  parseAndValidate7zSltListing,
  resolve7zaBinary,
  resolve7zaBinaryAsync,
} from "./updaterArchive.js";

export class AppUpdater {
  private readonly currentVersion: string;
  private readonly dataDir: string;
  private readonly portableMode: boolean;
  private readonly downloadsDir: string;
  private readonly endpoints: AppUpdaterEndpoints;
  private readonly maxRedirects: number;
  private readonly maxRetries: number;
  private readonly retryDelaysMs: number[];
  private readonly sevenZipPathOverride: string | undefined;
  private readonly autoCheckInitialDelayMs: number;
  private readonly autoCheckIntervalMs: number;
  private readonly timers: AppUpdaterTimerApi;
  private readonly allowInsecureLoopbackForTesting: boolean;
  private readonly targetPlatform: NodeJS.Platform;
  private readonly targetArch: string;

  private policy: UpdatePolicyConfig;
  private policyPersistChain: Promise<void> = Promise.resolve();
  private checking = false;
  private downloading = false;
  private activeDownloadPromise: Promise<UpdateDownloadResult> | null = null;
  private readonly activeDownloadProgressListeners = new Set<
    (progress: UpdateDownloadProgress) => void
  >();
  private installState: UpdateInstallState = "idle";
  private progress: UpdateDownloadProgress | null = null;
  private lastCheck: UpdateCheckResult | null = null;
  private lastDownload: UpdateDownloadResult | null = null;
  private lastProbe: SourceProbeReport | null = null;
  private lastError: string | null = null;
  private readonly progressLogs: UpdaterProgressLogEntry[] = [];
  private nextProgressLogSeq = 1;

  private readonly eventListeners = new Set<(event: AppUpdaterSseEventPayload) => void>();
  private autoCheckLifecycleEnabled = false;
  private autoCheckStarted = false;
  private autoCheckInitialTimer: ReturnType<typeof setTimeout> | undefined;
  private autoCheckIntervalTimer: ReturnType<typeof setInterval> | undefined;
  private nextAutoCheckAt: number | null = null;

  constructor(options: AppUpdaterOptions) {
    const currentVersion = (options.currentVersion ?? DEFAULT_APP_VERSION).trim();
    if (parseSemver(currentVersion) === null) {
      throw new Error(`Invalid AppUpdater currentVersion SemVer: "${currentVersion}".`);
    }

    this.currentVersion = currentVersion;
    this.dataDir = NodePath.resolve(options.dataDir);
    this.portableMode = Boolean(options.portableMode);
    this.downloadsDir = NodePath.resolve(
      options.downloadsDir ?? NodePath.join(this.dataDir, "updates"),
    );
    this.maxRedirects = options.maxRedirects ?? DEFAULT_MAX_REDIRECTS;
    this.maxRetries = options.maxRetries ?? DEFAULT_MAX_RETRIES;
    this.retryDelaysMs = options.retryDelaysMs ?? DEFAULT_RETRY_DELAYS_MS;
    this.sevenZipPathOverride = options.sevenZipPath;
    this.autoCheckInitialDelayMs = Math.max(
      0,
      options.autoCheckInitialDelayMs ?? DEFAULT_AUTO_CHECK_INITIAL_DELAY_MS,
    );
    this.autoCheckIntervalMs = Math.max(
      1_000,
      options.autoCheckIntervalMs ?? DEFAULT_AUTO_CHECK_INTERVAL_MS,
    );
    this.timers = options.timers ?? {
      setTimeout,
      clearTimeout,
      setInterval,
      clearInterval,
    };
    this.allowInsecureLoopbackForTesting = options.allowInsecureLoopbackForTesting === true;
    this.targetPlatform = options.platform ?? NodeProcess.platform;
    this.targetArch = options.arch ?? NodeProcess.arch;

    this.endpoints = {
      githubOwner: options.endpoints?.githubOwner ?? UPDATE_ENDPOINTS.githubOwner,
      githubRepo: options.endpoints?.githubRepo ?? UPDATE_ENDPOINTS.githubRepo,
      githubApiBase: normalizeBaseUrl(
        options.githubApiBase ?? options.endpoints?.githubApiBase ?? UPDATE_ENDPOINTS.githubApiBase,
      ),
      githubWebBase: normalizeBaseUrl(
        options.githubWebBase ?? options.endpoints?.githubWebBase ?? UPDATE_ENDPOINTS.githubWebBase,
      ),
      giteeOwner: options.endpoints?.giteeOwner ?? UPDATE_ENDPOINTS.giteeOwner,
      giteeRepo: options.endpoints?.giteeRepo ?? UPDATE_ENDPOINTS.giteeRepo,
      giteeApiBase: normalizeBaseUrl(
        options.giteeApiBase ?? options.endpoints?.giteeApiBase ?? UPDATE_ENDPOINTS.giteeApiBase,
      ),
      giteeWebBase: normalizeBaseUrl(
        options.giteeWebBase ?? options.endpoints?.giteeWebBase ?? UPDATE_ENDPOINTS.giteeWebBase,
      ),
    };

    const persisted = this.loadPersistedPolicy();
    const shouldMigrateLegacyPrereleaseDefault =
      persisted !== null &&
      (typeof persisted.policySchemaVersion !== "number" ||
        persisted.policySchemaVersion < UPDATE_POLICY_SCHEMA_VERSION);
    const migratedPersisted: UpdatePolicyPatch =
      persisted === null
        ? {}
        : shouldMigrateLegacyPrereleaseDefault
          ? {
              ...persisted,
              includePrerelease: false,
              policySchemaVersion: UPDATE_POLICY_SCHEMA_VERSION,
            }
          : persisted;
    this.policy = this.validatePolicy({
      ...DEFAULT_UPDATE_POLICY,
      ...migratedPersisted,
      ...options.initialPolicy,
      policySchemaVersion: UPDATE_POLICY_SCHEMA_VERSION,
    });
    if (
      shouldMigrateLegacyPrereleaseDefault &&
      options.initialPolicy?.includePrerelease === undefined
    ) {
      this.savePersistedPolicySync(this.policy);
    }
  }

  getDownloadsDir(): string {
    return this.downloadsDir;
  }

  /**
   * 清理 `~/.prismux/updates/` 缓存目录：
   * - 删除版本号 `<= currentVersion` 的历史安装包
   * - 清理超过 24h 的 `.split-work-*` 目录与 `*.part` 残留
   * - 最多保留 1 份较新安装包且总容量不超过 512 MiB
   */
  async cleanupUpdateCache(
    options: UpdateCacheCleanupOptions = {},
  ): Promise<UpdateCacheCleanupResult> {
    const nowMs = options.nowMs ?? Date.now();
    const maxStaleTempAgeMs = Math.max(
      0,
      options.maxStaleTempAgeMs ?? DEFAULT_UPDATE_TEMP_MAX_AGE_MS,
    );
    const maxTotalBytes = Math.max(0, options.maxTotalBytes ?? DEFAULT_UPDATE_CACHE_MAX_BYTES);
    const maxNewerInstallers = Math.max(
      0,
      Math.floor(options.maxNewerInstallers ?? DEFAULT_MAX_RETAINED_NEWER_INSTALLERS),
    );

    const removedFiles: string[] = [];
    const keptFiles: string[] = [];
    const errors: string[] = [];
    let freedBytes = 0;

    if (this.downloading) {
      return {
        scannedDir: this.downloadsDir,
        removedFiles,
        freedBytes,
        keptFiles,
        errors,
      };
    }

    let entries: string[];
    try {
      entries = await NodeFSP.readdir(this.downloadsDir);
    } catch {
      return {
        scannedDir: this.downloadsDir,
        removedFiles,
        freedBytes,
        keptFiles,
        errors,
      };
    }

    interface CandidateArtifact {
      name: string;
      fullPath: string;
      version: string | null;
      size: number;
      mtimeMs: number;
    }
    const newerCandidates: CandidateArtifact[] = [];

    for (const name of entries) {
      const fullPath = NodePath.join(this.downloadsDir, name);
      let st;
      try {
        st = await NodeFSP.lstat(fullPath);
      } catch {
        continue;
      }
      if (st.isSymbolicLink()) {
        continue;
      }

      const isTempArtifact =
        name.startsWith(".split-work-") || name.toLowerCase().endsWith(".part");
      if (isTempArtifact) {
        if (nowMs - st.mtimeMs >= maxStaleTempAgeMs) {
          const bytes = st.isDirectory() ? await computePathSizeSafe(fullPath) : st.size;
          try {
            await NodeFSP.rm(fullPath, { recursive: true, force: true });
            removedFiles.push(name);
            freedBytes += bytes;
          } catch (err) {
            errors.push(`${name}: ${err instanceof Error ? err.message : String(err)}`);
          }
        } else {
          keptFiles.push(name);
        }
        continue;
      }

      if (!st.isFile() || !INSTALLER_ARTIFACT_EXT_RE.test(name)) {
        keptFiles.push(name);
        continue;
      }

      const parsedVer = extractInstallerVersionFromFilename(name);
      if (parsedVer !== null && compareSemver(parsedVer, this.currentVersion) <= 0) {
        try {
          await NodeFSP.rm(fullPath, { force: true });
          removedFiles.push(name);
          freedBytes += st.size;
          if (
            this.lastDownload &&
            NodePath.resolve(this.lastDownload.filePath) === NodePath.resolve(fullPath)
          ) {
            this.lastDownload = null;
          }
        } catch (err) {
          errors.push(`${name}: ${err instanceof Error ? err.message : String(err)}`);
        }
        continue;
      }

      newerCandidates.push({
        name,
        fullPath,
        version: parsedVer,
        size: st.size,
        mtimeMs: st.mtimeMs,
      });
    }

    newerCandidates.sort((a, b) => {
      if (a.version !== null && b.version !== null) {
        const cmp = compareSemver(b.version, a.version);
        if (cmp !== 0) return cmp;
      } else if (a.version !== null) {
        return -1;
      } else if (b.version !== null) {
        return 1;
      }
      return b.mtimeMs - a.mtimeMs;
    });

    let retainedCount = 0;
    let retainedBytes = 0;
    for (const candidate of newerCandidates) {
      const fitsCount = retainedCount < maxNewerInstallers;
      const fitsSize = retainedBytes + candidate.size <= maxTotalBytes;
      if (fitsCount && fitsSize) {
        retainedCount += 1;
        retainedBytes += candidate.size;
        keptFiles.push(candidate.name);
      } else {
        try {
          await NodeFSP.rm(candidate.fullPath, { force: true });
          removedFiles.push(candidate.name);
          freedBytes += candidate.size;
          if (
            this.lastDownload &&
            NodePath.resolve(this.lastDownload.filePath) === NodePath.resolve(candidate.fullPath)
          ) {
            this.lastDownload = null;
          }
        } catch (err) {
          errors.push(`${candidate.name}: ${err instanceof Error ? err.message : String(err)}`);
        }
      }
    }

    return {
      scannedDir: this.downloadsDir,
      removedFiles,
      freedBytes,
      keptFiles,
      errors,
    };
  }

  resolve7zaPath(): string | null {
    return resolve7zaBinary(this.sevenZipPathOverride);
  }

  async resolve7zaPathAsync(): Promise<string | null> {
    return resolve7zaBinaryAsync(this.sevenZipPathOverride);
  }

  getProgressLogs(): UpdaterProgressLogEntry[] {
    return this.progressLogs.map((entry) => ({ ...entry }));
  }

  private appendProgressLog(
    level: UpdaterProgressLogLevel,
    stage: string,
    rawMessage: string,
    options: { emit?: boolean } = {},
  ): UpdaterProgressLogEntry | null {
    const cleaned = decodeProcessOutputSafely(rawMessage).replace(/\s+/g, " ").trim();
    if (cleaned.length === 0) {
      return null;
    }
    const now = Date.now();
    const prev = this.progressLogs[this.progressLogs.length - 1];
    if (
      prev !== undefined &&
      prev.stage === stage &&
      prev.message === cleaned &&
      now - prev.ts < 250
    ) {
      return prev;
    }
    const entry: UpdaterProgressLogEntry = {
      seq: this.nextProgressLogSeq++,
      ts: now,
      level,
      stage,
      message: cleaned,
    };
    this.progressLogs.push(entry);
    while (this.progressLogs.length > MAX_UPDATER_PROGRESS_LOGS) {
      this.progressLogs.shift();
    }
    if (options.emit === true) {
      this.emitEvent("status", undefined, entry);
    }
    return entry;
  }

  getStatus(): AppUpdaterStatusSnapshot {
    return {
      ok: true,
      currentVersion: this.currentVersion,
      portableMode: this.portableMode,
      policy: { ...this.policy },
      checking: this.checking,
      downloading: this.downloading,
      installState: this.installState,
      progress: this.progress ? { ...this.progress } : null,
      downloadedFilePath: this.lastDownload?.filePath ?? null,
      downloadedSha256: this.lastDownload?.sha256 ?? null,
      lastCheck: this.lastCheck,
      lastDownload: this.lastDownload,
      lastProbe: this.lastProbe,
      lastError: this.lastError,
      autoCheckEnabled: this.policy.autoCheckEnabled === true,
      nextAutoCheckAt: this.nextAutoCheckAt,
      logs: this.getProgressLogs(),
    };
  }

  subscribeEvents(listener: (event: AppUpdaterSseEventPayload) => void): () => void {
    this.eventListeners.add(listener);
    return () => {
      this.eventListeners.delete(listener);
    };
  }

  private emitEvent(
    type: UpdaterSseEventType,
    error?: string | null,
    log?: UpdaterProgressLogEntry,
  ): void {
    if (this.eventListeners.size === 0) {
      return;
    }
    const status = this.getStatus();
    const payload: AppUpdaterSseEventPayload = {
      type,
      timestamp: Date.now(),
      installState: status.installState,
      progress: status.progress,
      downloadedFilePath: status.downloadedFilePath,
      downloadedSha256: status.downloadedSha256,
      portableMode: status.portableMode,
      ...(error !== undefined ? { error } : {}),
      ...(log !== undefined ? { log } : {}),
      status,
    };
    for (const listener of Array.from(this.eventListeners)) {
      try {
        listener(payload);
      } catch {
        // 隔离单个 SSE 订阅者异常，避免拖垮更新广播
      }
    }
  }

  /** 启动静默后台巡检：启动 15s 后首次检测，随后每 4 小时周期巡检。 */
  startAutoCheck(): void {
    this.autoCheckLifecycleEnabled = true;
    this.stopAutoCheck();
    if (this.policy.autoCheckEnabled !== true) {
      return;
    }

    this.autoCheckStarted = true;
    const runSilentCheck = () => {
      if (this.checking || this.downloading) {
        return;
      }
      void this.checkForUpdates().catch(() => {
        // 后台巡检失败仅记录在 lastError，不产生未处理拒绝
      });
    };

    const schedulePeriodic = () => {
      this.nextAutoCheckAt = Date.now() + this.autoCheckIntervalMs;
      this.autoCheckIntervalTimer = this.timers.setInterval(() => {
        this.nextAutoCheckAt = Date.now() + this.autoCheckIntervalMs;
        runSilentCheck();
      }, this.autoCheckIntervalMs);
      unrefTimerHandle(this.autoCheckIntervalTimer);
    };

    this.nextAutoCheckAt = Date.now() + this.autoCheckInitialDelayMs;
    this.autoCheckInitialTimer = this.timers.setTimeout(() => {
      this.autoCheckInitialTimer = undefined;
      if (!this.autoCheckStarted) {
        return;
      }
      runSilentCheck();
      schedulePeriodic();
    }, this.autoCheckInitialDelayMs);
    unrefTimerHandle(this.autoCheckInitialTimer);
  }

  stopAutoCheck(): void {
    this.autoCheckStarted = false;
    this.nextAutoCheckAt = null;
    if (this.autoCheckInitialTimer !== undefined) {
      this.timers.clearTimeout(this.autoCheckInitialTimer);
      this.autoCheckInitialTimer = undefined;
    }
    if (this.autoCheckIntervalTimer !== undefined) {
      this.timers.clearInterval(this.autoCheckIntervalTimer);
      this.autoCheckIntervalTimer = undefined;
    }
  }

  dispose(): void {
    this.autoCheckLifecycleEnabled = false;
    this.stopAutoCheck();
    this.eventListeners.clear();
  }

  getPolicy(): UpdatePolicyConfig {
    return { ...this.policy };
  }

  setPolicy(patch: UpdatePolicyPatch): UpdatePolicyConfig {
    const validated = this.applyPolicyPatch(patch);
    this.savePersistedPolicySync(validated);
    this.emitEvent("status");
    return { ...this.policy };
  }

  async setPolicyAsync(patch: UpdatePolicyPatch): Promise<UpdatePolicyConfig> {
    const validated = this.applyPolicyPatch(patch);
    await this.savePersistedPolicyAsync(validated);
    this.emitEvent("status");
    return { ...validated };
  }

  async probeSources(): Promise<SourceProbeReport> {
    const report = await probeSourcesWithContext(this.createSourceCheckContext());
    this.lastProbe = report;
    return report;
  }

  async checkForUpdates(options?: CheckForUpdatesOptions): Promise<UpdateCheckResult> {
    this.checking = true;
    const prevInstallState = this.installState;
    if (!this.downloading) {
      this.installState = "checking";
    }
    this.emitEvent("checking");

    try {
      const includePrerelease =
        options?.channel === "stable"
          ? false
          : options?.channel === "prerelease"
            ? true
            : this.policy.includePrerelease;

      let probeReport: SourceProbeReport | undefined;
      let candidateOrder: UpdateSourceId[];
      if (options?.sourceOverride !== undefined) {
        candidateOrder = [options.sourceOverride];
      } else if (this.policy.routePreference === "domestic") {
        candidateOrder = ["gitee", "github"];
      } else if (this.policy.routePreference === "global") {
        candidateOrder = ["github", "gitee"];
      } else {
        probeReport = await this.probeSources();
        candidateOrder =
          probeReport.recommendedSource === "gitee" ? ["gitee", "github"] : ["github", "gitee"];
      }

      const finalizeCheckResult = async (result: UpdateCheckResult): Promise<UpdateCheckResult> => {
        this.lastCheck = result;
        this.lastError = null;
        if (!this.downloading) {
          const downloadedReady =
            prevInstallState === "ready" &&
            this.lastDownload !== null &&
            result.latestVersion === this.lastDownload.version &&
            (await getFileSizeIfExistsAsync(this.lastDownload.filePath)) !== null;
          this.installState = downloadedReady
            ? "ready"
            : result.hasUpdate
              ? "available"
              : "up-to-date";
        }
        this.emitEvent(result.hasUpdate ? "available" : "up-to-date");
        void this.cleanupUpdateCache().catch(() => {
          // 检测后的后台缓存裁剪失败不影响主流程
        });
        return result;
      };

      const sourceCtx = this.createSourceCheckContext();
      const errors: Array<{ source: UpdateSourceId; message: string }> = [];
      let fallbackResultWithoutAsset: UpdateCheckResult | null = null;
      for (let i = 0; i < candidateOrder.length; i += 1) {
        const source = candidateOrder[i]!;
        try {
          const result = await checkSingleSourceWithContext(
            sourceCtx,
            source,
            includePrerelease,
            i > 0,
            probeReport,
            errors,
          );
          if (
            result.hasUpdate &&
            selectDownloadAsset(result, this.targetPlatform, this.portableMode) === null &&
            i < candidateOrder.length - 1
          ) {
            fallbackResultWithoutAsset ??= result;
            errors.push({
              source,
              message: `No matching Windows installer or portable asset available on ${source} for ${result.latestVersion}`,
            });
            continue;
          }
          return await finalizeCheckResult(result);
        } catch (error) {
          errors.push({
            source,
            message: error instanceof Error ? error.message : String(error),
          });
        }
      }

      if (fallbackResultWithoutAsset !== null) {
        return await finalizeCheckResult(fallbackResultWithoutAsset);
      }

      const summary = errors.map((item) => `${item.source}: ${item.message}`).join("; ");
      const errMessage = `Failed to check for updates from all sources (${summary}).`;
      this.lastError = errMessage;
      if (!this.downloading) {
        this.installState = "error";
      }
      this.emitEvent("error", errMessage);
      throw new Error(errMessage);
    } finally {
      this.checking = false;
    }
  }

  async downloadUpdate(options?: DownloadUpdateOptions): Promise<UpdateDownloadResult> {
    const progressListener = options?.onProgress;
    if (progressListener !== undefined) {
      this.activeDownloadProgressListeners.add(progressListener);
    }

    if (this.activeDownloadPromise !== null) {
      try {
        return await this.activeDownloadPromise;
      } finally {
        if (progressListener !== undefined) {
          this.activeDownloadProgressListeners.delete(progressListener);
        }
      }
    }

    const run = this.performDownloadUpdate(options).finally(() => {
      if (this.activeDownloadPromise === run) {
        this.activeDownloadPromise = null;
      }
      this.activeDownloadProgressListeners.clear();
    });
    this.activeDownloadPromise = run;
    try {
      return await run;
    } finally {
      if (progressListener !== undefined) {
        this.activeDownloadProgressListeners.delete(progressListener);
      }
    }
  }

  private notifyActiveDownloadProgress(progress: UpdateDownloadProgress): void {
    for (const listener of Array.from(this.activeDownloadProgressListeners)) {
      try {
        listener(progress);
      } catch {
        // 隔离单个进度监听器异常
      }
    }
  }

  private async performDownloadUpdate(
    options?: DownloadUpdateOptions,
  ): Promise<UpdateDownloadResult> {
    this.downloading = true;
    this.installState = "downloading";
    this.lastError = null;
    try {
      let checkResult =
        options?.checkResult ??
        (options?.sourceOverride !== undefined &&
        this.lastCheck?.sourceUsed !== options.sourceOverride
          ? await this.checkForUpdates({ sourceOverride: options.sourceOverride })
          : (this.lastCheck ??
            (await this.checkForUpdates(
              options?.sourceOverride !== undefined
                ? { sourceOverride: options.sourceOverride }
                : undefined,
            ))));
      let primaryAsset = selectDownloadAsset(
        checkResult,
        this.targetPlatform,
        this.portableMode,
        options,
      );
      let recoveredFromMissingPrimaryAsset = false;
      if (primaryAsset === null && options?.sourceOverride === undefined) {
        const altSource: UpdateSourceId = checkResult.sourceUsed === "gitee" ? "github" : "gitee";
        try {
          const altCheck = await this.checkForUpdates({
            sourceOverride: altSource,
          });
          const altAsset = selectDownloadAsset(
            altCheck,
            this.targetPlatform,
            this.portableMode,
            options,
          );
          if (altCheck.hasUpdate && altAsset !== null) {
            checkResult = altCheck;
            primaryAsset = altAsset;
            recoveredFromMissingPrimaryAsset = true;
          }
        } catch {
          // 备用源不可达时沿用主源缺包错误
        }
      }
      if (primaryAsset === null) {
        throw new Error(
          `No matching Windows installer or portable asset available for update check (current ${this.currentVersion}).`,
        );
      }

      const expectedSha = requireValidSha256(
        primaryAsset.expectedSha256 ?? primaryAsset.sha256,
        primaryAsset.expectedExeName ?? primaryAsset.name,
      );
      const targetAssetName =
        primaryAsset.kind === "split-7z-exe"
          ? (primaryAsset.expectedExeName ?? primaryAsset.name)
          : primaryAsset.name;
      const safeName = sanitizeAssetFileName(targetAssetName);
      const destDir = NodePath.resolve(options?.destDir ?? this.downloadsDir);
      await NodeFSP.mkdir(destDir, { recursive: true });
      const targetPath = NodePath.join(destDir, safeName);
      const partPath = `${targetPath}.part`;

      const maxRetries = options?.maxRetries ?? this.maxRetries;
      const retryDelaysMs = options?.retryDelaysMs ?? this.retryDelaysMs;

      let activeSource: UpdateSourceId = primaryAsset.source;
      let usedFallbackSource = recoveredFromMissingPrimaryAsset;
      let activeAsset = primaryAsset;
      let activeSha = expectedSha;

      let lastSseEmitAt = 0;
      let lastSseStage: UpdateDownloadProgress["stage"] | null = null;
      let lastSsePart: number | undefined = undefined;
      let lastSsePercent: number | null = null;
      let lastSseBytes = -1;

      const resetProgressThrottle = () => {
        lastSseEmitAt = 0;
        lastSseStage = null;
        lastSsePart = undefined;
        lastSsePercent = null;
        lastSseBytes = -1;
      };

      const emitProgress = (prog: UpdateDownloadProgress) => {
        this.progress = prog;
        let sseType: UpdaterSseEventType;
        let sseError: string | null | undefined;
        if (prog.stage === "extracting") {
          this.installState = "extracting";
          sseType = "extracting";
        } else if (prog.stage === "verifying") {
          this.installState = "verifying";
          sseType = "verifying";
        } else if (prog.stage === "ready") {
          this.installState = "ready";
          sseType = "ready";
        } else if (prog.stage === "error") {
          this.installState = "error";
          sseType = "error";
          sseError = prog.message ?? null;
        } else {
          this.installState = "downloading";
          sseType = "progress";
        }

        const now = prog.updatedAt > 0 ? prog.updatedAt : Date.now();
        const isTerminalOrDiscrete =
          prog.stage === "ready" ||
          prog.stage === "error" ||
          (prog.stage === "extracting" &&
            (lastSseStage !== "extracting" || lastSsePercent !== prog.percent));
        const stageChanged = prog.stage !== lastSseStage;
        const partChanged = prog.currentPart !== lastSsePart;

        if (stageChanged || partChanged || prog.stage === "error") {
          const level: UpdaterProgressLogLevel =
            prog.stage === "error" ? "error" : prog.stage === "ready" ? "success" : "info";
          const detail =
            prog.message ??
            (prog.stage === "downloading"
              ? `正在从 ${prog.source === "gitee" ? "Gitee" : "GitHub"} 下载…`
              : prog.stage);
          this.appendProgressLog(level, prog.stage, detail);
        }
        const hitPercentMilestone =
          prog.percent !== null &&
          prog.percent !== lastSsePercent &&
          (prog.percent >= 100 ||
            (prog.stage === "downloading" && prog.percent >= DOWNLOAD_PROGRESS_MAX_PERCENT) ||
            (prog.stage === "downloading" &&
              typeof prog.currentPart === "number" &&
              typeof prog.totalParts === "number" &&
              prog.totalParts > 1 &&
              prog.percent >=
                roundPercent1(
                  (prog.currentPart / prog.totalParts) * DOWNLOAD_PROGRESS_MAX_PERCENT,
                  0,
                  DOWNLOAD_PROGRESS_MAX_PERCENT,
                )) ||
            (prog.stage === "verifying" && prog.percent >= VERIFY_MAX_PERCENT));
        const hitEndOfBytes =
          prog.totalBytes !== null &&
          prog.totalBytes > 0 &&
          prog.bytesDownloaded >= prog.totalBytes &&
          prog.bytesDownloaded !== lastSseBytes;
        const hitPercentDelta =
          prog.percent !== null &&
          (lastSsePercent === null ||
            Math.abs(prog.percent - lastSsePercent) >= PROGRESS_SSE_MIN_PERCENT_DELTA);
        const hitTimeInterval =
          now - lastSseEmitAt >= PROGRESS_SSE_THROTTLE_MS &&
          (prog.bytesDownloaded !== lastSseBytes || prog.percent !== lastSsePercent);

        const shouldEmitSse =
          isTerminalOrDiscrete ||
          stageChanged ||
          partChanged ||
          hitPercentMilestone ||
          hitEndOfBytes ||
          hitPercentDelta ||
          hitTimeInterval;

        if (shouldEmitSse) {
          lastSseEmitAt = now;
          lastSseStage = prog.stage;
          lastSsePart = prog.currentPart;
          lastSsePercent = prog.percent;
          lastSseBytes = prog.bytesDownloaded;
          this.emitEvent(sseType, sseError);
        }

        this.notifyActiveDownloadProgress(prog);
      };

      const emitInitialHandshakeProgress = (asset: UpdateAssetInfo) => {
        const splitParts = asset.kind === "split-7z-exe" ? (asset.parts ?? []) : [];
        const initialTotalBytes = asset.totalBytes ?? asset.sizeBytes ?? null;
        emitProgress({
          stage: "downloading",
          phase: "downloading",
          bytesDownloaded: 0,
          totalBytes: initialTotalBytes,
          percent: 0,
          source: asset.source,
          ...(splitParts.length > 0
            ? {
                currentPart: 1,
                totalParts: splitParts.length,
                partName: splitParts[0]?.name,
              }
            : { partName: asset.name }),
          message: `正在连接 ${asset.source === "gitee" ? "Gitee" : "GitHub"} 下载源...`,
          updatedAt: Date.now(),
        });
      };

      emitInitialHandshakeProgress(activeAsset);
      const downloadCtx = this.createDownloadContext();

      try {
        const result = await executeAssetDownload(downloadCtx, {
          asset: activeAsset,
          expectedSha256: activeSha,
          version: checkResult.latestVersion ?? this.currentVersion,
          destDir,
          targetPath,
          partPath,
          usedFallbackSource,
          maxRetries,
          retryDelaysMs,
          onProgress: emitProgress,
        });
        this.downloading = false;
        this.lastDownload = result;
        this.lastError = null;
        this.installState = "ready";
        this.appendProgressLog(
          "success",
          "ready",
          `SHA-256 完整性强校验通过（${result.sha256.slice(0, 16)}…），已就绪：${result.filePath}`,
        );
        const readyProgress: UpdateDownloadProgress = {
          stage: "ready",
          phase: "ready",
          bytesDownloaded: result.bytesDownloaded,
          totalBytes: result.totalBytes ?? result.bytesDownloaded,
          percent: 100,
          source: result.sourceUsed,
          message: `校验完成，已就绪：${result.assetName}`,
          updatedAt: Date.now(),
        };
        this.progress = readyProgress;
        this.emitEvent("ready");
        this.notifyActiveDownloadProgress(readyProgress);
        return result;
      } catch (primaryError) {
        if (primaryError instanceof UpdateIntegrityError) {
          this.progress = {
            stage: "error",
            phase: "error",
            bytesDownloaded: this.progress?.bytesDownloaded ?? 0,
            totalBytes: this.progress?.totalBytes ?? null,
            percent: this.progress?.percent ?? null,
            source: activeSource,
            message: primaryError.message,
            updatedAt: Date.now(),
          };
          throw primaryError;
        }

        await NodeFSP.rm(partPath, { force: true });

        const fallbackSource: UpdateSourceId = activeSource === "github" ? "gitee" : "github";
        const fallbackIncludePrerelease =
          checkResult.channel === "stable"
            ? false
            : checkResult.channel === "prerelease"
              ? true
              : this.policy.includePrerelease;
        let fallbackCheck: UpdateCheckResult;
        try {
          fallbackCheck = await checkSingleSourceWithContext(
            this.createSourceCheckContext(),
            fallbackSource,
            fallbackIncludePrerelease,
            true,
            undefined,
            [
              {
                source: activeSource,
                message:
                  primaryError instanceof Error ? primaryError.message : String(primaryError),
              },
            ],
          );
        } catch (fallbackCheckError) {
          const combined = `Primary source ${activeSource} failed (${primaryError instanceof Error ? primaryError.message : String(primaryError)}); fallback source ${fallbackSource} check failed (${fallbackCheckError instanceof Error ? fallbackCheckError.message : String(fallbackCheckError)}).`;
          throw new Error(combined, { cause: fallbackCheckError });
        }

        const fallbackAsset =
          fallbackCheck.assets.find((item) => item.name === targetAssetName) ??
          fallbackCheck.assets.find((item) => item.expectedExeName === targetAssetName) ??
          fallbackCheck.assets.find((item) => item.kind === primaryAsset.kind) ??
          fallbackCheck.assets.find(
            (item) =>
              (primaryAsset.kind === "setup-exe" && item.kind === "split-7z-exe") ||
              (primaryAsset.kind === "split-7z-exe" && item.kind === "setup-exe"),
          ) ??
          fallbackCheck.recommendedAsset;

        if (fallbackAsset === null || fallbackAsset === undefined) {
          const msg = `Primary source ${activeSource} failed (${primaryError instanceof Error ? primaryError.message : String(primaryError)}); fallback source ${fallbackSource} had no matching asset for "${targetAssetName}".`;
          throw new Error(msg, { cause: primaryError });
        }

        const fallbackSha = requireValidSha256(
          fallbackAsset.expectedSha256 ?? fallbackAsset.sha256,
          fallbackAsset.expectedExeName ?? fallbackAsset.name,
        );
        const fallbackTargetName =
          fallbackAsset.kind === "split-7z-exe"
            ? (fallbackAsset.expectedExeName ?? fallbackAsset.name)
            : fallbackAsset.name;
        if (
          fallbackCheck.latestVersion === checkResult.latestVersion &&
          fallbackTargetName === targetAssetName &&
          fallbackSha !== expectedSha
        ) {
          const msg = `Fallback source ${fallbackSource} SHA-256 for "${fallbackTargetName}" disagrees with primary ${activeSource}.`;
          throw new Error(msg, { cause: primaryError });
        }

        activeSource = fallbackSource;
        usedFallbackSource = true;
        activeAsset = fallbackAsset;
        activeSha = fallbackSha;

        const fallbackSafeName = sanitizeAssetFileName(fallbackTargetName);
        const fallbackTargetPath = NodePath.join(destDir, fallbackSafeName);
        const fallbackPartPath = `${fallbackTargetPath}.part`;

        resetProgressThrottle();
        emitProgress({
          stage: "downloading",
          phase: "downloading",
          bytesDownloaded: 0,
          totalBytes: activeAsset.totalBytes ?? activeAsset.sizeBytes ?? null,
          percent: 0,
          source: activeAsset.source,
          partName: activeAsset.name,
          message: `主源 ${fallbackSource === "gitee" ? "GitHub" : "Gitee"} 连接多次中断，正在切换至备用源 ${fallbackSource === "gitee" ? "Gitee" : "GitHub"}...`,
          updatedAt: Date.now(),
        });

        const fallbackResult = await executeAssetDownload(downloadCtx, {
          asset: activeAsset,
          expectedSha256: activeSha,
          version: fallbackCheck.latestVersion ?? checkResult.latestVersion ?? this.currentVersion,
          destDir,
          targetPath: fallbackTargetPath,
          partPath: fallbackPartPath,
          usedFallbackSource,
          maxRetries,
          retryDelaysMs,
          onProgress: emitProgress,
        });
        this.downloading = false;
        this.lastDownload = fallbackResult;
        this.lastError = null;
        this.installState = "ready";
        this.appendProgressLog(
          "success",
          "ready",
          `备用源下载与 SHA-256 校验通过（${fallbackResult.sha256.slice(0, 16)}…），已就绪：${fallbackResult.filePath}`,
        );
        const readyProgress: UpdateDownloadProgress = {
          stage: "ready",
          phase: "ready",
          bytesDownloaded: fallbackResult.bytesDownloaded,
          totalBytes: fallbackResult.totalBytes ?? fallbackResult.bytesDownloaded,
          percent: 100,
          source: fallbackResult.sourceUsed,
          message: `校验完成，已就绪：${fallbackResult.assetName}`,
          updatedAt: Date.now(),
        };
        this.progress = readyProgress;
        this.emitEvent("ready");
        this.notifyActiveDownloadProgress(readyProgress);
        return fallbackResult;
      }
    } catch (err) {
      this.downloading = false;
      this.installState = "error";
      this.lastError = err instanceof Error ? err.message : String(err);
      this.appendProgressLog("error", "error", this.lastError);
      this.emitEvent("error", this.lastError);
      throw err;
    } finally {
      this.downloading = false;
    }
  }

  private createSourceCheckContext(): UpdaterSourceCheckContext {
    return {
      currentVersion: this.currentVersion,
      portableMode: this.portableMode,
      targetPlatform: this.targetPlatform,
      targetArch: this.targetArch,
      endpoints: this.endpoints,
      maxRedirects: this.maxRedirects,
      timers: this.timers,
      getPolicy: () => this.policy,
      getHttpSecurityOptions: () => this.getHttpSecurityOptions(),
      resolveSourceUrl: (rawUrl, source) => this.resolveSourceUrl(rawUrl, source),
      appendProgressLog: (level, stage, rawMessage, opts) =>
        this.appendProgressLog(level, stage, rawMessage, opts),
    };
  }

  private createDownloadContext(): UpdaterDownloadContext {
    return {
      maxRedirects: this.maxRedirects,
      timers: this.timers,
      getPolicy: () => this.policy,
      getHttpSecurityOptions: () => this.getHttpSecurityOptions(),
      resolveSourceUrl: (rawUrl, source) => this.resolveSourceUrl(rawUrl, source),
      resolve7zaPathAsync: () => this.resolve7zaPathAsync(),
      appendProgressLog: (level, stage, rawMessage, opts) =>
        this.appendProgressLog(level, stage, rawMessage, opts),
    };
  }

  private resolveSourceUrl(rawUrl: string, source: UpdateSourceId): string {
    if (source === "github") {
      return applyGhProxyPrefix(rawUrl, this.policy.customGhProxyPrefix);
    }
    return rawUrl;
  }

  private applyPolicyPatch(patch: UpdatePolicyPatch): UpdatePolicyConfig {
    const merged: UpdatePolicyConfig = {
      ...this.policy,
      ...(patch.routePreference !== undefined ? { routePreference: patch.routePreference } : {}),
      ...(patch.includePrerelease !== undefined
        ? { includePrerelease: patch.includePrerelease }
        : {}),
      ...(patch.customGhProxyPrefix !== undefined
        ? { customGhProxyPrefix: patch.customGhProxyPrefix }
        : {}),
      ...(patch.pluginRegistryOverride !== undefined
        ? { pluginRegistryOverride: patch.pluginRegistryOverride }
        : {}),
      ...(patch.timeoutMs !== undefined ? { timeoutMs: patch.timeoutMs } : {}),
      ...(patch.autoCheckEnabled !== undefined ? { autoCheckEnabled: patch.autoCheckEnabled } : {}),
      ...(patch.pluginAutoUpgradeEnabled !== undefined
        ? { pluginAutoUpgradeEnabled: patch.pluginAutoUpgradeEnabled }
        : {}),
    };
    const validated = this.validatePolicy(merged);
    const shouldResumeAutoCheck = this.autoCheckLifecycleEnabled || this.autoCheckStarted;
    this.policy = validated;

    if (validated.autoCheckEnabled !== true) {
      this.stopAutoCheck();
    } else if (
      shouldResumeAutoCheck &&
      this.autoCheckInitialTimer === undefined &&
      this.autoCheckIntervalTimer === undefined
    ) {
      this.startAutoCheck();
    }
    return validated;
  }

  private validatePolicy(raw: UpdatePolicyConfig): UpdatePolicyConfig {
    if (!(NETWORK_ROUTE_PREFERENCES as readonly string[]).includes(raw.routePreference)) {
      throw new Error(
        `Invalid routePreference "${String(raw.routePreference)}": expected one of ${NETWORK_ROUTE_PREFERENCES.join(", ")}.`,
      );
    }
    if (typeof raw.includePrerelease !== "boolean") {
      throw new Error("includePrerelease must be a boolean.");
    }
    if (typeof raw.customGhProxyPrefix !== "string") {
      throw new Error("customGhProxyPrefix must be a string.");
    }
    const cleanPrefix = raw.customGhProxyPrefix.trim();
    if (cleanPrefix.length > 0) {
      let parsedProxy: URL;
      try {
        parsedProxy = new URL(cleanPrefix);
      } catch {
        throw new Error(`customGhProxyPrefix must be a valid https:// URL, got "${cleanPrefix}".`);
      }
      const isLoopback = isLoopbackHostname(parsedProxy.hostname);
      if (
        parsedProxy.protocol !== "https:" &&
        !(this.allowInsecureLoopbackForTesting && parsedProxy.protocol === "http:" && isLoopback)
      ) {
        throw new Error(`customGhProxyPrefix must start with https://, got "${cleanPrefix}".`);
      }
    }
    if (
      raw.pluginRegistryOverride !== "auto" &&
      !(PLUGIN_REGISTRY_IDS as readonly string[]).includes(raw.pluginRegistryOverride)
    ) {
      throw new Error(`Invalid pluginRegistryOverride "${String(raw.pluginRegistryOverride)}".`);
    }
    if (
      typeof raw.timeoutMs !== "number" ||
      !Number.isFinite(raw.timeoutMs) ||
      raw.timeoutMs < 100 ||
      raw.timeoutMs > 300_000
    ) {
      throw new Error("timeoutMs must be a finite number between 100 and 300000.");
    }
    const autoCheckEnabled =
      raw.autoCheckEnabled === undefined
        ? Boolean(DEFAULT_UPDATE_POLICY.autoCheckEnabled)
        : Boolean(raw.autoCheckEnabled);
    const pluginAutoUpgradeEnabled =
      raw.pluginAutoUpgradeEnabled === undefined
        ? DEFAULT_UPDATE_POLICY.pluginAutoUpgradeEnabled !== false
        : Boolean(raw.pluginAutoUpgradeEnabled);

    return {
      routePreference: raw.routePreference as NetworkRoutePreference,
      includePrerelease: raw.includePrerelease,
      customGhProxyPrefix: cleanPrefix,
      pluginRegistryOverride: raw.pluginRegistryOverride,
      timeoutMs: Math.round(raw.timeoutMs),
      autoCheckEnabled,
      pluginAutoUpgradeEnabled,
      policySchemaVersion: UPDATE_POLICY_SCHEMA_VERSION,
    };
  }

  private getHttpSecurityOptions(): UpdaterHttpSecurityOptions {
    const extraAllowedHosts = new Set<string>();
    const registerHost = (rawUrl: string | undefined): void => {
      if (typeof rawUrl !== "string" || rawUrl.trim().length === 0) {
        return;
      }
      try {
        const parsed = new URL(rawUrl.trim());
        const host = parsed.hostname.toLowerCase();
        if (
          parsed.protocol === "https:" ||
          (this.allowInsecureLoopbackForTesting &&
            parsed.protocol === "http:" &&
            isLoopbackHostname(host))
        ) {
          extraAllowedHosts.add(host);
        }
      } catch {
        // 非法 URL 会在真正请求校验时被拦截
      }
    };

    registerHost(this.policy.customGhProxyPrefix);
    registerHost(this.endpoints.githubApiBase);
    registerHost(this.endpoints.githubWebBase);
    registerHost(this.endpoints.giteeApiBase);
    registerHost(this.endpoints.giteeWebBase);

    return {
      extraAllowedHosts,
      allowInsecureLoopbackForTesting: this.allowInsecureLoopbackForTesting,
    };
  }

  private loadPersistedPolicy(): UpdatePolicyPatch | null {
    const filePath = NodePath.join(this.dataDir, POLICY_FILENAME);
    if (!NodeFS.existsSync(filePath)) {
      return null;
    }
    try {
      const parsed = readJsonProtected(filePath) as unknown;
      return isRecord(parsed) ? (parsed as UpdatePolicyPatch) : null;
    } catch {
      return null;
    }
  }

  private savePersistedPolicySync(policy: UpdatePolicyConfig): void {
    try {
      writeJsonAtomicSync(NodePath.join(this.dataDir, POLICY_FILENAME), policy);
    } catch {
      // 尽力持久化策略文件，不阻断主流程
    }
  }

  private savePersistedPolicyAsync(policy: UpdatePolicyConfig): Promise<void> {
    const targetPath = NodePath.join(this.dataDir, POLICY_FILENAME);
    const serialized = `${JSON.stringify(policy, null, 2)}\n`;
    const next = this.policyPersistChain
      .catch(() => {
        // 前序写入失败不阻断后续串行持久化
      })
      .then(async () => {
        try {
          await writeFileAtomic(targetPath, serialized);
        } catch {
          // 尽力持久化策略文件，不阻断主流程
        }
      });
    this.policyPersistChain = next;
    return next;
  }
}
