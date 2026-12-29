import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import {
  ChecksumMismatchError,
  EngineIncompatibleError,
  PermissionAuditRequiredError,
  PluginDeprecatedError,
  RegistryHttpError,
  RegistryNetworkError,
  type InstalledPluginDetails,
} from "@prismux/cordis-kernel";
import {
  RETIRED_OFFICIAL_PLUGIN_IDS,
  type CallerScope,
  type InstalledPluginRecord,
  type NetworkRoutePreference,
  type OfficialPluginCatalog,
  type RetiredOfficialPluginEntry,
} from "@prismux/protocol";
import { OFFICIAL_ATOLL_PACKAGE_NAME } from "../../plugins/ApprovalBridgePolicy.js";
import {
  downloadOfficialPluginReleaseArchive,
  fetchRemoteOfficialPluginCatalog,
  getOfficialNpmFallbackSpecs,
  mergeOfficialPluginCatalogs,
  type OfficialPluginSourceConfig,
} from "../OfficialPluginDownloader.js";
import { BusinessRouteError, assertOwnerChief, isPlainRecord } from "./errors.js";
import {
  RESERVED_APPROVAL_PACKAGE_NAMES,
  RESERVED_APPROVAL_PLUGIN_IDS,
  findOfficialArchiveInSearchDirsAsync,
  resolveDefaultOfficialCatalogPathAsync,
  stripNpmSpecVersion,
  tryLoadDaemonPluginModule,
  updateInstallMetadataEnabledFlagAsync,
  validateTrustedPluginRegistryUrl,
} from "./pluginLoader.js";
import type {
  DaemonBusinessContext,
  MergedInstalledPluginRecord,
  PluginRuntimeLogRecord,
} from "./types.js";

const MAX_PLUGIN_LOG_BUCKETS = 128;
const MAX_PLUGIN_LOGS_PER_PLUGIN = 200;
const DEFAULT_PLUGIN_LOGS_LIMIT = 50;

export class PluginBusinessController {
  private readonly ctx: DaemonBusinessContext;
  private readonly pluginLogsById = new Map<string, PluginRuntimeLogRecord[]>();
  private pluginLogSeq = 0;
  private remoteCatalogCache: {
    readonly fetchedAt: number;
    readonly catalog: OfficialPluginCatalog | null;
    readonly sourceUsed?: string;
  } | null = null;

  constructor(ctx: DaemonBusinessContext) {
    this.ctx = ctx;
  }

  recordPluginLog(
    pluginId: string,
    level: PluginRuntimeLogRecord["level"],
    source: string,
    message: string,
  ): PluginRuntimeLogRecord {
    const normalizedId = pluginId.trim();
    this.pluginLogSeq += 1;
    const entry: PluginRuntimeLogRecord = {
      id: `daemon-plugin-log-${this.pluginLogSeq}`,
      pluginId: normalizedId,
      timestamp: Date.now(),
      level,
      source,
      message,
    };
    const bucket = this.pluginLogsById.get(normalizedId) ?? [];
    bucket.push(entry);
    if (bucket.length > MAX_PLUGIN_LOGS_PER_PLUGIN) {
      bucket.splice(0, bucket.length - MAX_PLUGIN_LOGS_PER_PLUGIN);
    }
    this.pluginLogsById.delete(normalizedId);
    this.pluginLogsById.set(normalizedId, bucket);
    if (this.pluginLogsById.size > MAX_PLUGIN_LOG_BUCKETS) {
      const oldestKey = this.pluginLogsById.keys().next().value;
      if (oldestKey !== undefined) {
        this.pluginLogsById.delete(oldestKey);
      }
    }
    return entry;
  }

  recordAutoUpgradeLog(
    pluginId: string,
    level: "info" | "warn" | "error",
    source: string,
    message: string,
  ): void {
    this.recordPluginLog(pluginId, level, source, message);
  }

  private async loadMergedOfficialCatalog(
    catalogPath: string,
    options?: { readonly refresh?: boolean },
  ): Promise<{
    readonly catalog: OfficialPluginCatalog;
    readonly remoteCatalogSource?: string;
    readonly remoteCatalogCheckedAt?: number;
  }> {
    const localCatalog = await this.ctx.pluginInstaller!.loadOfficialCatalog(catalogPath);
    const now = Date.now();
    const CACHE_TTL_MS = 5 * 60 * 1000;
    const shouldFetchRemote =
      options?.refresh === true ||
      this.remoteCatalogCache === null ||
      now - this.remoteCatalogCache.fetchedAt >= CACHE_TTL_MS;

    if (shouldFetchRemote) {
      const updaterSnapshot = this.ctx.appUpdater?.getStatus();
      const mergedSourceConfig: OfficialPluginSourceConfig = {
        ...(updaterSnapshot?.policy.customGhProxyPrefix
          ? { customGhProxyPrefix: updaterSnapshot.policy.customGhProxyPrefix }
          : {}),
        ...this.ctx.officialPluginSources,
      };
      const remoteRes = await fetchRemoteOfficialPluginCatalog({
        preference: updaterSnapshot?.policy.routePreference ?? "auto",
        config: mergedSourceConfig,
        recommendedSource: updaterSnapshot?.lastProbe?.recommendedSource,
        ...(updaterSnapshot?.lastCheck?.latestVersion
          ? { latestReleaseTag: updaterSnapshot.lastCheck.latestVersion }
          : {}),
      });
      this.remoteCatalogCache = {
        fetchedAt: Date.now(),
        catalog: remoteRes.ok ? (remoteRes.catalog ?? null) : null,
        ...(remoteRes.sourceUsed ? { sourceUsed: remoteRes.sourceUsed } : {}),
      };
    }

    const merged = mergeOfficialPluginCatalogs(
      localCatalog,
      this.remoteCatalogCache?.catalog ?? null,
    );
    return {
      catalog: merged,
      ...(this.remoteCatalogCache?.sourceUsed
        ? { remoteCatalogSource: this.remoteCatalogCache.sourceUsed }
        : {}),
      ...(this.remoteCatalogCache?.fetchedAt
        ? { remoteCatalogCheckedAt: this.remoteCatalogCache.fetchedAt }
        : {}),
    };
  }

  async getPluginsCatalog(
    trustedCallerScope: CallerScope,
    options?: { readonly refresh?: boolean },
  ): Promise<Record<string, unknown>> {
    assertOwnerChief(trustedCallerScope, "/v1/plugins/catalog");
    if (!this.ctx.pluginInstaller) {
      throw new BusinessRouteError(
        503,
        "PLUGIN_INSTALLER_UNAVAILABLE",
        "CordisStreamingInstaller is not initialized.",
      );
    }

    const catalogPath = await resolveDefaultOfficialCatalogPathAsync(this.ctx.officialCatalogPath);
    if (!catalogPath) {
      throw new BusinessRouteError(
        404,
        "OFFICIAL_CATALOG_NOT_FOUND",
        "Official plugin catalog file plugins-official/catalog/official.json not found.",
      );
    }

    const { catalog, remoteCatalogSource, remoteCatalogCheckedAt } =
      await this.loadMergedOfficialCatalog(catalogPath, options);
    const installedList = await this.getMergedInstalledPlugins();
    const installedById = new Map(installedList.map((entry) => [entry.manifest.id, entry]));

    const activeCatalogEntries = catalog.plugins.filter((entry) => entry.status !== "deprecated");
    const entries = activeCatalogEntries.map((entry) => {
      const installedRecord = installedById.get(entry.id);
      const prevVersionRaw =
        installedRecord !== undefined
          ? (installedRecord as { previousVersion?: unknown }).previousVersion
          : undefined;
      return {
        ...entry,
        installed: installedRecord !== undefined,
        enabled: installedRecord?.enabled ?? false,
        mounted: installedRecord?.mounted ?? false,
        ...(installedRecord !== undefined
          ? {
              installedVersion: installedRecord.manifest.version,
              distribution: installedRecord.distribution,
              ...(installedRecord.iconUrl ? { iconUrl: installedRecord.iconUrl } : {}),
              ...(typeof prevVersionRaw === "string" && prevVersionRaw.length > 0
                ? { previousVersion: prevVersionRaw }
                : {}),
            }
          : {}),
      };
    });

    const retiredPlugins: RetiredOfficialPluginEntry[] = Array.isArray(catalog.retiredPlugins)
      ? catalog.retiredPlugins
      : [];

    return {
      ok: true,
      schemaVersion: catalog.schemaVersion,
      generatedAt: catalog.generatedAt,
      officialCatalogPath: catalogPath,
      ...(remoteCatalogSource ? { remoteCatalogSource } : {}),
      ...(remoteCatalogCheckedAt ? { remoteCatalogCheckedAt } : {}),
      plugins: entries,
      retiredPlugins,
      installedCount: installedList.length,
    };
  }

  async getPluginsInstalled(trustedCallerScope: CallerScope): Promise<Record<string, unknown>> {
    assertOwnerChief(trustedCallerScope, "/v1/plugins/installed");
    const plugins = await this.getMergedInstalledPlugins();
    return {
      ok: true,
      plugins,
      totalCount: plugins.length,
    };
  }

  /**
   * Hydrates already-installed plugins with `enabled: true` from `dataDir/plugins`
   * during daemon startup. No-op on a fresh dataDir (strictly zero preinstalled plugins).
   */
  async hydrateInstalledPlugins(): Promise<number> {
    if (!this.ctx.pluginInstaller || !this.ctx.pluginHost || !this.ctx.onMountPlugin) {
      return 0;
    }

    let hydrated = 0;
    const diskRecords = await this.ctx.pluginInstaller.listInstalled();
    for (const rec of diskRecords) {
      if (!rec.enabled || this.ctx.pluginHost.isMounted(rec.manifest.id)) {
        continue;
      }
      try {
        const mod = await tryLoadDaemonPluginModule(
          this.ctx.pluginInstaller.getPluginsDir(),
          rec,
          (reason) => {
            this.recordPluginLog(rec.manifest.id, "warn", "daemon", reason);
          },
        );
        if (mod) {
          await this.ctx.onMountPlugin(rec, mod);
          hydrated += 1;
        }
      } catch (err) {
        this.recordPluginLog(
          rec.manifest.id,
          "error",
          "daemon",
          `启动加载已安装插件失败：${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }
    return hydrated;
  }

  async installPlugin(
    rawBody: unknown,
    trustedCallerScope: CallerScope,
  ): Promise<Record<string, unknown>> {
    assertOwnerChief(trustedCallerScope, "/v1/plugins/install");
    if (!this.ctx.pluginInstaller || !this.ctx.pluginHost) {
      throw new BusinessRouteError(
        503,
        "PLUGIN_SUBSYSTEM_UNAVAILABLE",
        "Plugin installer or host is not initialized.",
      );
    }
    if (!isPlainRecord(rawBody)) {
      throw new BusinessRouteError(400, "INVALID_PARAMS", "Request body must be a JSON object.");
    }

    if (
      rawBody["archivePath"] !== undefined &&
      rawBody["archivePath"] !== null &&
      (typeof rawBody["archivePath"] !== "string" || rawBody["archivePath"].trim().length > 0)
    ) {
      throw new BusinessRouteError(
        400,
        "ARCHIVE_PATH_FORBIDDEN",
        "安全策略禁止通过宿主机任意路径 archivePath 安装插件，请仅使用 archiveBase64 提交归档内容。",
      );
    }

    const confirmedAudit = rawBody["confirmedAudit"] === true;
    const rawSource = rawBody["source"];
    const hasArchiveInput =
      typeof rawBody["archiveBase64"] === "string" && rawBody["archiveBase64"].trim().length > 0;
    const requestedSource: "official" | "npm" | "local-archive" =
      rawSource === "official" || rawSource === "npm" || rawSource === "local-archive"
        ? rawSource
        : rawSource === "local"
          ? "local-archive"
          : typeof rawBody["pluginId"] === "string" &&
              typeof rawBody["packageNameOrTarball"] !== "string"
            ? "official"
            : hasArchiveInput && typeof rawBody["packageNameOrTarball"] !== "string"
              ? "local-archive"
              : "npm";

    const rawNetworkPref: NetworkRoutePreference | undefined =
      rawBody["networkPreference"] === "auto" ||
      rawBody["networkPreference"] === "domestic" ||
      rawBody["networkPreference"] === "global"
        ? rawBody["networkPreference"]
        : undefined;
    const preserveDisabled = rawBody["preserveDisabled"] === true;
    const updaterSnapshot = this.ctx.appUpdater?.getStatus();
    const effectiveNetworkPref: NetworkRoutePreference =
      rawNetworkPref ?? updaterSnapshot?.policy.routePreference ?? "auto";

    let details: InstalledPluginDetails;
    try {
      if (requestedSource === "local-archive") {
        let archiveBytes: Buffer | null = null;
        const fileName =
          typeof rawBody["fileName"] === "string" && rawBody["fileName"].trim().length > 0
            ? rawBody["fileName"].trim()
            : "local-plugin.wb-plugin";

        if (
          typeof rawBody["archiveBase64"] === "string" &&
          rawBody["archiveBase64"].trim().length > 0
        ) {
          archiveBytes = Buffer.from(rawBody["archiveBase64"].trim(), "base64");
        }

        if (!archiveBytes || archiveBytes.byteLength === 0) {
          throw new BusinessRouteError(
            400,
            "ARCHIVE_REQUIRED",
            "导入本地插件需要提供非空的 archiveBase64（.wb-plugin 或 .tgz 归档内容）。",
          );
        }

        details = await this.ctx.pluginInstaller.installLocalArchive(archiveBytes, {
          fileName,
          ...(typeof rawBody["expectedSha256"] === "string" &&
          rawBody["expectedSha256"].trim().length > 0
            ? { expectedSha256: rawBody["expectedSha256"].trim() }
            : {}),
          confirmedAudit,
          preserveDisabled,
          hostVersion: this.ctx.hostVersion,
        });
      } else if (requestedSource === "official") {
        const pluginId = typeof rawBody["pluginId"] === "string" ? rawBody["pluginId"].trim() : "";
        if (pluginId.length === 0) {
          throw new BusinessRouteError(
            400,
            "INVALID_PARAMS",
            "官方插件安装需要提供非空 pluginId。",
          );
        }
        const catalogPath = await resolveDefaultOfficialCatalogPathAsync(
          this.ctx.officialCatalogPath,
        );
        if (!catalogPath) {
          throw new BusinessRouteError(
            404,
            "OFFICIAL_CATALOG_NOT_FOUND",
            "未找到官方插件目录文件 plugins-official/catalog/official.json。",
          );
        }
        const { catalog } = await this.loadMergedOfficialCatalog(catalogPath);

        const retiredEntry = catalog.retiredPlugins?.find((item) => item.id === pluginId);
        const rawEntry = catalog.plugins.find((p) => p.id === pluginId);
        if (
          retiredEntry !== undefined ||
          rawEntry?.status === "deprecated" ||
          (RETIRED_OFFICIAL_PLUGIN_IDS as readonly string[]).includes(pluginId)
        ) {
          throw new BusinessRouteError(
            410,
            "PLUGIN_RETIRED",
            retiredEntry?.noticeZh ??
              `官方插件 "${pluginId}" 已停用：已被 Prismux 内置功能取代，不再支持安装。`,
            retiredEntry,
          );
        }

        if (!rawEntry) {
          throw new BusinessRouteError(
            404,
            "OFFICIAL_PLUGIN_NOT_FOUND",
            `官方插件目录中不存在 "${pluginId}"。`,
          );
        }
        const entry = rawEntry;

        if (
          typeof rawBody["archiveBase64"] === "string" &&
          rawBody["archiveBase64"].trim().length > 0
        ) {
          const archiveBytes = Buffer.from(rawBody["archiveBase64"].trim(), "base64");
          details = await this.ctx.pluginInstaller.installOfficialEntry(entry, archiveBytes, {
            confirmedAudit,
            preserveDisabled,
            hostVersion: this.ctx.hostVersion,
            sourceUsed: "inline-base64",
          });
        } else {
          // Order: verified local cache -> GitHub/Gitee Release mirrors -> npm fallback.
          const catalogRepoRoot = NodePath.resolve(NodePath.dirname(catalogPath), "..", "..");
          const localCached = await findOfficialArchiveInSearchDirsAsync(
            entry,
            [catalogRepoRoot, process.cwd()],
            [
              NodePath.join(this.ctx.dataDir, "plugins-cache"),
              NodePath.join(NodePath.dirname(catalogPath), "..", "dist"),
            ],
          );

          if (localCached !== null) {
            details = await this.ctx.pluginInstaller.installOfficialEntry(
              entry,
              localCached.bytes,
              {
                confirmedAudit,
                preserveDisabled,
                hostVersion: this.ctx.hostVersion,
                sourceUsed: `local-cache:${localCached.filePath}`,
              },
            );
          } else {
            const mergedSourceConfig: OfficialPluginSourceConfig = {
              ...(updaterSnapshot?.policy.customGhProxyPrefix
                ? { customGhProxyPrefix: updaterSnapshot.policy.customGhProxyPrefix }
                : {}),
              ...this.ctx.officialPluginSources,
            };

            let activeEntry = entry;
            let releaseDl = await downloadOfficialPluginReleaseArchive(activeEntry, {
              preference: effectiveNetworkPref,
              config: mergedSourceConfig,
              recommendedSource: updaterSnapshot?.lastProbe?.recommendedSource,
            });

            if (
              !releaseDl.ok &&
              releaseDl.tamperError !== undefined &&
              mergedSourceConfig.disableRemoteFallback !== true
            ) {
              // Refresh remote catalog once in case the bundled catalog carried a stale SHA-256.
              const refreshed = await this.loadMergedOfficialCatalog(catalogPath, {
                refresh: true,
              });
              const refreshedEntry = refreshed.catalog.plugins.find(
                (item) => item.id === pluginId && item.status !== "deprecated",
              );
              const refreshedSha = (refreshedEntry?.sha256 ?? "").trim().toLowerCase();
              const activeSha = (activeEntry.sha256 ?? "").trim().toLowerCase();
              if (
                refreshedEntry &&
                ((refreshedSha.length > 0 && refreshedSha !== activeSha) ||
                  refreshedEntry.version !== activeEntry.version)
              ) {
                activeEntry = refreshedEntry;
                releaseDl = await downloadOfficialPluginReleaseArchive(activeEntry, {
                  preference: effectiveNetworkPref,
                  config: mergedSourceConfig,
                  recommendedSource: updaterSnapshot?.lastProbe?.recommendedSource,
                });
              }
            }

            if (releaseDl.ok) {
              details = await this.ctx.pluginInstaller.installOfficialEntry(
                activeEntry,
                releaseDl.bytes,
                {
                  confirmedAudit,
                  preserveDisabled,
                  hostVersion: this.ctx.hostVersion,
                  sourceUsed: releaseDl.sourceUsed,
                },
              );
            } else if (releaseDl.tamperError !== undefined) {
              throw releaseDl.tamperError;
            } else if (mergedSourceConfig.disableRemoteFallback === true) {
              const summary = releaseDl.attempts
                .map((a) => `${a.source}(${a.reason ?? "failed"})`)
                .join("; ");
              throw new BusinessRouteError(
                502,
                "PLUGIN_DOWNLOAD_FAILED",
                `无法下载官方插件 "${entry.id}"：${summary || "所有发布源均不可用"}。`,
              );
            } else {
              // Fall back to npm while strictly pinning inner SHA-256, version, and packageName.
              const expectedInnerSha256 =
                typeof activeEntry.sha256 === "string" &&
                /^[0-9a-f]{64}$/i.test(activeEntry.sha256.trim())
                  ? activeEntry.sha256.trim().toLowerCase()
                  : undefined;
              const npmFallbackErrors: string[] = [];
              let npmDetails: InstalledPluginDetails | null = null;
              for (const spec of getOfficialNpmFallbackSpecs(activeEntry)) {
                try {
                  const installed = await this.ctx.pluginInstaller.installFromNpm({
                    packageNameOrTarball: spec,
                    expectedPluginId: activeEntry.id,
                    expectedPackageName: activeEntry.packageName,
                    expectedVersion: activeEntry.version,
                    ...(expectedInnerSha256 !== undefined ? { expectedInnerSha256 } : {}),
                    networkPreference: effectiveNetworkPref,
                    ...(mergedSourceConfig.npmRegistryUrl
                      ? { registryUrl: mergedSourceConfig.npmRegistryUrl }
                      : {}),
                    ...(mergedSourceConfig.npmMirrorRegistryUrl
                      ? {
                          fallbackRegistryUrl: mergedSourceConfig.npmMirrorRegistryUrl,
                        }
                      : {}),
                    ignoreScripts: true,
                    confirmedAudit,
                    preserveDisabled,
                    hostVersion: this.ctx.hostVersion,
                  });
                  npmDetails = {
                    ...installed,
                    sourceUsed: `npm-fallback:${spec}`,
                  };
                  break;
                } catch (npmErr) {
                  if (
                    npmErr instanceof PermissionAuditRequiredError ||
                    npmErr instanceof EngineIncompatibleError ||
                    npmErr instanceof ChecksumMismatchError
                  ) {
                    throw npmErr;
                  }
                  npmFallbackErrors.push(
                    `${spec}: ${npmErr instanceof Error ? npmErr.message : String(npmErr)}`,
                  );
                }
              }

              if (npmDetails === null) {
                const releaseSummary = releaseDl.attempts
                  .slice(0, 4)
                  .map((a) => `${a.source}(${a.reason ?? "failed"})`)
                  .join("；");
                throw new BusinessRouteError(
                  502,
                  "PLUGIN_DOWNLOAD_FAILED",
                  `无法从 GitHub / Gitee Release 或 npm 镜像下载官方插件 "${entry.id}"（已尝试：${releaseSummary || "Release 不可达"}；npm 回退：${npmFallbackErrors[0] ?? "不可达"}）。请检查网络/镜像设置，或点击「导入本地 .wb-plugin」离线安装。`,
                  {
                    releaseAttempts: releaseDl.attempts,
                    npmFallbackErrors,
                  },
                );
              }
              details = npmDetails;
            }
          }
        }
      } else {
        const packageNameOrTarball =
          typeof rawBody["packageNameOrTarball"] === "string"
            ? rawBody["packageNameOrTarball"].trim()
            : "";
        if (packageNameOrTarball.length === 0) {
          throw new BusinessRouteError(
            400,
            "INVALID_PARAMS",
            "社区 npm 安装需要提供非空包名或归档 URL（packageNameOrTarball）。",
          );
        }

        const normalizedCommunitySpec = stripNpmSpecVersion(packageNameOrTarball);
        if (RESERVED_APPROVAL_PACKAGE_NAMES.includes(normalizedCommunitySpec)) {
          throw new BusinessRouteError(
            403,
            "OFFICIAL_PLUGIN_RESERVED",
            `审批插件 "${OFFICIAL_ATOLL_PACKAGE_NAME}" 为官方保留身份，禁止通过社区 npm 通道安装；请在「设置 → 插件中心 → 官方认证插件目录」按需安装。`,
          );
        }

        const validatedRegistryUrl = validateTrustedPluginRegistryUrl(
          rawBody["registryUrl"],
          "registryUrl",
        );
        const validatedFallbackRegistryUrl = validateTrustedPluginRegistryUrl(
          rawBody["fallbackRegistryUrl"],
          "fallbackRegistryUrl",
        );

        details = await this.ctx.pluginInstaller.installFromNpm({
          packageNameOrTarball,
          ...(validatedRegistryUrl !== undefined
            ? { registryUrl: validatedRegistryUrl }
            : this.ctx.officialPluginSources?.npmRegistryUrl
              ? { registryUrl: this.ctx.officialPluginSources.npmRegistryUrl }
              : {}),
          ...(validatedFallbackRegistryUrl !== undefined
            ? { fallbackRegistryUrl: validatedFallbackRegistryUrl }
            : this.ctx.officialPluginSources?.npmMirrorRegistryUrl
              ? {
                  fallbackRegistryUrl: this.ctx.officialPluginSources.npmMirrorRegistryUrl,
                }
              : {}),
          networkPreference: effectiveNetworkPref,
          ...(typeof rawBody["expectedSha256"] === "string"
            ? { expectedSha256: rawBody["expectedSha256"].trim() }
            : {}),
          forbiddenPluginIds: RESERVED_APPROVAL_PLUGIN_IDS,
          forbiddenPackageNames: RESERVED_APPROVAL_PACKAGE_NAMES,
          ignoreScripts: true,
          confirmedAudit,
          preserveDisabled,
          hostVersion: this.ctx.hostVersion,
        });
      }
    } catch (err) {
      if (err instanceof BusinessRouteError) {
        throw err;
      }
      if (err instanceof PluginDeprecatedError) {
        throw new BusinessRouteError(410, "PLUGIN_RETIRED", err.message);
      }
      if (err instanceof PermissionAuditRequiredError) {
        throw new BusinessRouteError(409, "AUDIT_CONFIRMATION_REQUIRED", err.message, err.audit);
      }
      if (err instanceof EngineIncompatibleError) {
        throw new BusinessRouteError(422, "ENGINE_INCOMPATIBLE", err.message, err.result);
      }
      if (err instanceof ChecksumMismatchError) {
        throw new BusinessRouteError(422, "CHECKSUM_MISMATCH", err.message);
      }
      if (err instanceof RegistryHttpError || err instanceof RegistryNetworkError) {
        throw new BusinessRouteError(502, "REGISTRY_ERROR", err.message);
      }
      if (
        err instanceof Error &&
        err.message.includes("Refusing community install of reserved official plugin")
      ) {
        throw new BusinessRouteError(403, "OFFICIAL_PLUGIN_RESERVED", err.message);
      }
      throw new BusinessRouteError(
        400,
        "PLUGIN_INSTALL_FAILED",
        err instanceof Error ? err.message : String(err),
      );
    }

    if (this.ctx.pluginHost.isMounted(details.manifest.id)) {
      await this.ctx.pluginHost.unmountPlugin(details.manifest.id, { reason: "upgrade" });
    }

    let mounted = false;
    if (details.enabled !== false) {
      const mod = await tryLoadDaemonPluginModule(
        this.ctx.pluginInstaller.getPluginsDir(),
        details,
        (reason) => {
          this.recordPluginLog(details.manifest.id, "warn", "daemon", reason);
        },
      );
      if (mod && this.ctx.onMountPlugin) {
        await this.ctx.onMountPlugin(details, mod);
        mounted = this.ctx.pluginHost.isMounted(details.manifest.id);
      }
    }

    this.recordPluginLog(
      details.manifest.id,
      "info",
      "daemon",
      `已安装插件 ${details.manifest.id}@${details.manifest.version}（source=${details.sourceUsed ?? details.registryUsed ?? requestedSource}，mounted=${String(mounted)}）。`,
    );

    return {
      ok: true,
      plugin: details,
      mounted,
      ...(details.sourceUsed !== undefined
        ? { sourceUsed: details.sourceUsed }
        : details.registryUsed !== undefined
          ? { sourceUsed: details.registryUsed }
          : {}),
    };
  }

  async rollbackPlugin(
    rawBody: unknown,
    trustedCallerScope: CallerScope,
  ): Promise<Record<string, unknown>> {
    assertOwnerChief(trustedCallerScope, "/v1/plugins/rollback");
    if (!this.ctx.pluginInstaller || !this.ctx.pluginHost) {
      throw new BusinessRouteError(
        503,
        "PLUGIN_SUBSYSTEM_UNAVAILABLE",
        "Plugin installer or host is not initialized.",
      );
    }
    if (!isPlainRecord(rawBody)) {
      throw new BusinessRouteError(400, "INVALID_PARAMS", "Request body must be a JSON object.");
    }
    const pluginId = typeof rawBody["pluginId"] === "string" ? rawBody["pluginId"].trim() : "";
    if (pluginId.length === 0) {
      throw new BusinessRouteError(400, "INVALID_PARAMS", "回滚插件需要提供非空 pluginId。");
    }
    const targetVersion =
      typeof rawBody["targetVersion"] === "string" && rawBody["targetVersion"].trim().length > 0
        ? rawBody["targetVersion"].trim()
        : undefined;

    if (this.ctx.pluginHost.isMounted(pluginId)) {
      await this.ctx.pluginHost.unmountPlugin(pluginId, { reason: "upgrade" });
    }

    let restored: InstalledPluginDetails;
    try {
      restored = await this.ctx.pluginInstaller.rollback(pluginId, targetVersion);
    } catch (err) {
      throw new BusinessRouteError(
        404,
        "PLUGIN_ROLLBACK_FAILED",
        err instanceof Error ? err.message : String(err),
      );
    }

    let mounted = false;
    if (restored.enabled) {
      const mod = await tryLoadDaemonPluginModule(
        this.ctx.pluginInstaller.getPluginsDir(),
        restored,
        (reason) => {
          this.recordPluginLog(pluginId, "warn", "daemon", reason);
        },
      );
      if (mod && this.ctx.onMountPlugin) {
        await this.ctx.onMountPlugin(restored, mod);
        mounted = this.ctx.pluginHost.isMounted(pluginId);
      }
    }

    this.recordPluginLog(
      pluginId,
      "info",
      "daemon",
      `已回滚插件 ${pluginId} 至 v${restored.manifest.version}（mounted=${String(mounted)}）。`,
    );

    return {
      ok: true,
      pluginId,
      version: restored.manifest.version,
      plugin: restored,
      mounted,
    };
  }

  async togglePlugin(
    rawBody: unknown,
    trustedCallerScope: CallerScope,
  ): Promise<Record<string, unknown>> {
    assertOwnerChief(trustedCallerScope, "/v1/plugins/toggle");
    if (!this.ctx.pluginHost) {
      throw new BusinessRouteError(
        503,
        "PLUGIN_HOST_UNAVAILABLE",
        "CordisPluginHost is not initialized.",
      );
    }
    if (!isPlainRecord(rawBody)) {
      throw new BusinessRouteError(400, "INVALID_PARAMS", "Request body must be a JSON object.");
    }
    const pluginId = typeof rawBody["pluginId"] === "string" ? rawBody["pluginId"].trim() : "";
    if (pluginId.length === 0 || typeof rawBody["enabled"] !== "boolean") {
      throw new BusinessRouteError(
        400,
        "INVALID_PARAMS",
        "Request must include non-empty pluginId and boolean enabled.",
      );
    }

    const enabled = rawBody["enabled"];
    const diskRecord = this.ctx.pluginInstaller
      ? await this.ctx.pluginInstaller.getInstalledRecord(pluginId)
      : null;
    const hostRecord = this.ctx.pluginHost.getRecord(pluginId);

    if (!diskRecord && !hostRecord) {
      throw new BusinessRouteError(
        404,
        "PLUGIN_NOT_FOUND",
        `Plugin "${pluginId}" is not installed.`,
      );
    }

    let mountedFreshFromDisk = false;
    if (
      diskRecord &&
      !hostRecord &&
      enabled &&
      this.ctx.onMountPlugin &&
      this.ctx.pluginInstaller
    ) {
      const mod = await tryLoadDaemonPluginModule(
        this.ctx.pluginInstaller.getPluginsDir(),
        diskRecord,
        (reason) => {
          this.recordPluginLog(pluginId, "warn", "daemon", reason);
        },
      );
      if (mod) {
        await this.ctx.onMountPlugin({ ...diskRecord, enabled: true }, mod);
        mountedFreshFromDisk = true;
      }
    }

    if (
      !mountedFreshFromDisk &&
      this.ctx.pluginHost.getRecord(pluginId) &&
      this.ctx.onTogglePlugin
    ) {
      await this.ctx.onTogglePlugin(pluginId, enabled);
    }
    const mounted = this.ctx.pluginHost.isMounted(pluginId);

    let updatedRecord = this.ctx.pluginHost.getRecord(pluginId) ?? diskRecord;
    if (diskRecord && this.ctx.pluginInstaller) {
      const pluginInstallDir = NodePath.join(
        this.ctx.pluginInstaller.getPluginsDir(),
        diskRecord.manifest.id,
      );
      updatedRecord =
        (await updateInstallMetadataEnabledFlagAsync(pluginInstallDir, enabled)) ?? updatedRecord;
    }

    this.recordPluginLog(
      pluginId,
      "info",
      "daemon",
      enabled
        ? `已启用插件 ${pluginId}（mounted=${String(mounted)}）。`
        : `已停用插件 ${pluginId}（mounted=${String(mounted)}）。`,
    );

    return {
      ok: true,
      pluginId,
      enabled,
      mounted,
      record: updatedRecord,
    };
  }

  async uninstallPlugin(
    rawBody: unknown,
    trustedCallerScope: CallerScope,
  ): Promise<Record<string, unknown>> {
    assertOwnerChief(trustedCallerScope, "/v1/plugins/uninstall");
    if (!this.ctx.pluginHost) {
      throw new BusinessRouteError(
        503,
        "PLUGIN_HOST_UNAVAILABLE",
        "CordisPluginHost is not initialized.",
      );
    }
    if (!isPlainRecord(rawBody)) {
      throw new BusinessRouteError(400, "INVALID_PARAMS", "Request body must be a JSON object.");
    }
    const pluginId = typeof rawBody["pluginId"] === "string" ? rawBody["pluginId"].trim() : "";
    if (pluginId.length === 0) {
      throw new BusinessRouteError(
        400,
        "INVALID_PARAMS",
        "Request must include non-empty pluginId.",
      );
    }

    const diskRecord = this.ctx.pluginInstaller
      ? await this.ctx.pluginInstaller.getInstalledRecord(pluginId)
      : null;
    const hostRecord = this.ctx.pluginHost.getRecord(pluginId);
    if (!diskRecord && !hostRecord) {
      throw new BusinessRouteError(
        404,
        "PLUGIN_NOT_FOUND",
        `Plugin "${pluginId}" is not installed.`,
      );
    }

    const purgeData = rawBody["purgeData"] === true;

    if (this.ctx.onUninstallPlugin) {
      await this.ctx.onUninstallPlugin(pluginId, { purgeData });
    } else {
      await this.ctx.pluginHost.uninstallPlugin(pluginId);
      if (this.ctx.pluginInstaller) {
        await this.ctx.pluginInstaller.uninstall(pluginId, { purgeData });
      }
    }

    this.recordPluginLog(
      pluginId,
      "info",
      "daemon",
      purgeData
        ? `已卸载插件 ${pluginId} 并清理持久化数据目录。`
        : `已卸载插件 ${pluginId}（历史配置已保留在 plugin-data/${pluginId}）。`,
    );

    return {
      ok: true,
      pluginId,
      uninstalled: true,
      dataPurged: purgeData,
    };
  }

  async getPluginLogs(
    rawPluginId: string | null,
    rawLimit: number | null,
    trustedCallerScope: CallerScope,
  ): Promise<{
    ok: true;
    pluginId: string | null;
    logs: PluginRuntimeLogRecord[];
  }> {
    assertOwnerChief(trustedCallerScope, "/v1/plugins/logs");
    const limit =
      typeof rawLimit === "number" && Number.isFinite(rawLimit)
        ? Math.min(Math.max(Math.trunc(rawLimit), 1), MAX_PLUGIN_LOGS_PER_PLUGIN)
        : DEFAULT_PLUGIN_LOGS_LIMIT;

    const normalizedId =
      typeof rawPluginId === "string" && rawPluginId.trim().length > 0 ? rawPluginId.trim() : null;

    if (normalizedId !== null) {
      const bucket = this.pluginLogsById.get(normalizedId);
      if (!bucket || bucket.length === 0) {
        return {
          ok: true,
          pluginId: normalizedId,
          logs: [],
        };
      }
      const recent = bucket.slice(-limit).reverse();
      return {
        ok: true,
        pluginId: normalizedId,
        logs: recent,
      };
    }

    const allLogs: PluginRuntimeLogRecord[] = [];
    for (const bucket of this.pluginLogsById.values()) {
      allLogs.push(...bucket);
    }
    allLogs.sort((a, b) => b.timestamp - a.timestamp || b.id.localeCompare(a.id));
    return {
      ok: true,
      pluginId: null,
      logs: allLogs.slice(0, limit),
    };
  }

  async getPluginAutoUpgradeStatus(
    trustedCallerScope: CallerScope,
  ): Promise<Record<string, unknown>> {
    assertOwnerChief(trustedCallerScope, "/v1/plugins/auto-upgrade/status");
    const status = this.ctx.getPluginAutoUpgradeStatus?.() ?? null;
    return {
      ok: true,
      status,
    };
  }

  async loadOfficialCatalogForAutoUpgrade(): Promise<OfficialPluginCatalog | null> {
    if (!this.ctx.pluginInstaller) {
      return null;
    }
    const catalogPath = await resolveDefaultOfficialCatalogPathAsync(this.ctx.officialCatalogPath);
    if (!catalogPath) {
      return null;
    }
    const { catalog } = await this.loadMergedOfficialCatalog(catalogPath, { refresh: true });
    return catalog;
  }

  async silentUpgradeOfficialPlugin(
    pluginId: string,
    options: { readonly preserveDisabled: boolean },
  ): Promise<{ readonly version: string }> {
    const installedRes = await this.installPlugin(
      {
        source: "official",
        pluginId,
        confirmedAudit: true,
        preserveDisabled: options.preserveDisabled,
      },
      "owner_chief",
    );
    const pluginDetails = installedRes["plugin"] as InstalledPluginDetails | undefined;
    const upgradedVersion = pluginDetails?.manifest.version ?? "unknown";
    return { version: upgradedVersion };
  }

  async getInstalledPluginIcon(
    rawPluginId: string,
    trustedCallerScope: CallerScope,
  ): Promise<{ readonly bytes: Buffer; readonly contentType: string; readonly version: string }> {
    assertOwnerChief(trustedCallerScope, "/v1/plugins/icon");
    const pluginId = rawPluginId.trim();
    if (!/^[a-z0-9][a-z0-9._-]{0,63}$/i.test(pluginId)) {
      throw new BusinessRouteError(400, "INVALID_PLUGIN_ID", `Invalid plugin id "${pluginId}".`);
    }
    const installedList = await this.getMergedInstalledPlugins();
    const record = installedList.find((item) => item.manifest.id === pluginId);
    const iconRel = record?.manifest.icon?.trim();
    if (!record || !iconRel) {
      throw new BusinessRouteError(
        404,
        "PLUGIN_ICON_NOT_FOUND",
        `Plugin "${pluginId}" does not declare a bundled icon.`,
      );
    }
    if (
      iconRel.startsWith("/") ||
      iconRel.includes("\\") ||
      iconRel.includes("\0") ||
      iconRel.split("/").some((seg) => seg === "" || seg === "." || seg === "..")
    ) {
      throw new BusinessRouteError(400, "INVALID_PLUGIN_ICON_PATH", "Unsafe plugin icon path.");
    }

    const installRoot = NodePath.resolve(record.installPath);
    let realRoot: string;
    try {
      realRoot = await NodeFSP.realpath(installRoot);
    } catch {
      throw new BusinessRouteError(404, "PLUGIN_ICON_NOT_FOUND", "Plugin directory not found.");
    }
    const candidatePath = NodePath.resolve(realRoot, iconRel);
    let realIconPath: string;
    try {
      realIconPath = await NodeFSP.realpath(candidatePath);
    } catch {
      throw new BusinessRouteError(404, "PLUGIN_ICON_NOT_FOUND", "Plugin icon file not found.");
    }
    const rel = NodePath.relative(realRoot, realIconPath);
    if (
      !rel ||
      NodePath.isAbsolute(rel) ||
      rel.startsWith("..") ||
      rel.includes("..\\") ||
      rel.includes("../")
    ) {
      throw new BusinessRouteError(
        403,
        "PLUGIN_ICON_OUT_OF_BOUNDS",
        "Plugin icon resolves outside plugin directory.",
      );
    }

    const ext = NodePath.extname(realIconPath).toLowerCase();
    const contentType =
      ext === ".png"
        ? "image/png"
        : ext === ".webp"
          ? "image/webp"
          : ext === ".svg"
            ? "image/svg+xml"
            : ext === ".jpg" || ext === ".jpeg"
              ? "image/jpeg"
              : null;
    if (!contentType) {
      throw new BusinessRouteError(
        415,
        "UNSUPPORTED_PLUGIN_ICON_TYPE",
        `Unsupported plugin icon extension "${ext}".`,
      );
    }

    let stats: Awaited<ReturnType<typeof NodeFSP.stat>>;
    try {
      stats = await NodeFSP.stat(realIconPath);
    } catch {
      throw new BusinessRouteError(404, "PLUGIN_ICON_NOT_FOUND", "Plugin icon file not found.");
    }
    if (!stats.isFile() || stats.size <= 0 || stats.size > 2 * 1024 * 1024) {
      throw new BusinessRouteError(
        413,
        "INVALID_PLUGIN_ICON_SIZE",
        "Plugin icon must be a non-empty file <= 2 MB.",
      );
    }

    const bytes = await NodeFSP.readFile(realIconPath);
    return {
      bytes,
      contentType,
      version: record.manifest.version,
    };
  }

  private buildPluginIconUrl(record: InstalledPluginRecord): string | undefined {
    const iconRel = record.manifest.icon?.trim();
    if (!iconRel) return undefined;
    const versionParam = encodeURIComponent(record.manifest.version || "0");
    return `/v1/plugins/icon/${encodeURIComponent(record.manifest.id)}?v=${versionParam}`;
  }

  async getMergedInstalledPlugins(): Promise<MergedInstalledPluginRecord[]> {
    const merged = new Map<string, MergedInstalledPluginRecord>();

    if (this.ctx.pluginInstaller) {
      const diskRecords = await this.ctx.pluginInstaller.listInstalled();
      for (const rec of diskRecords) {
        const mounted = this.ctx.pluginHost?.isMounted(rec.manifest.id) ?? false;
        const hostRec = this.ctx.pluginHost?.getRecord(rec.manifest.id);
        const iconUrl = this.buildPluginIconUrl(rec);
        merged.set(rec.manifest.id, {
          ...rec,
          enabled: hostRec ? hostRec.enabled : rec.enabled,
          mounted,
          ...(iconUrl ? { iconUrl } : {}),
        });
      }
    }

    if (this.ctx.pluginHost) {
      for (const hostRec of this.ctx.pluginHost.listInstalled()) {
        if (!merged.has(hostRec.manifest.id)) {
          const iconUrl = this.buildPluginIconUrl(hostRec);
          merged.set(hostRec.manifest.id, {
            ...hostRec,
            mounted: this.ctx.pluginHost.isMounted(hostRec.manifest.id),
            ...(iconUrl ? { iconUrl } : {}),
          });
        }
      }
    }

    return [...merged.values()].sort((a, b) => a.manifest.id.localeCompare(b.manifest.id));
  }
}
