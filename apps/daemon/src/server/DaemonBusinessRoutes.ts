import type {
  CallerScope,
  ChiefAgentsMdResponse,
  MemoryQueryResponse,
  OfficialPluginCatalog,
  SyncNowResponse,
  SyncTestResponse,
} from "@prismux/protocol";
import {
  normalizeHostMetricsReport,
  type HostMetricsIngestResult,
} from "../system/ResourceMonitorService.js";
import {
  getChiefAgentsMd,
  getChiefStatus,
  saveChiefAgentsMd,
  switchChief,
  updateChiefProfile,
} from "./business/chiefBusiness.js";
import { BusinessRouteError, assertOwnerChief } from "./business/errors.js";
import { deleteMemoryEntry, getMemoryStats, searchMemory } from "./business/memoryBusiness.js";
import { PluginBusinessController } from "./business/pluginBusiness.js";
import { SyncBusinessController } from "./business/syncBusiness.js";
import type { DaemonBusinessContext, PluginRuntimeLogRecord } from "./business/types.js";

export { BusinessRouteError } from "./business/errors.js";
export {
  getOfficialPluginArchiveCandidateFilenames,
  resolveDefaultOfficialCatalogPathAsync,
  resolveDefaultOfficialCatalogPathAsync as resolveDefaultOfficialCatalogPath,
} from "./business/pluginLoader.js";
export type {
  DaemonBusinessContext,
  PersistedSanitizedSyncConfig,
  PluginRuntimeLogRecord,
} from "./business/types.js";

/**
 * Coordinates HTTP business operations for Chief Supervisor, Memory Engine,
 * Sync Vault, and Cordis Plugin marketplace/runtime inside `apps/daemon`.
 */
export class DaemonBusinessService {
  readonly syncConfigPath: string;
  private readonly ctx: DaemonBusinessContext;
  private readonly plugins: PluginBusinessController;
  private readonly sync: SyncBusinessController;

  constructor(ctx: DaemonBusinessContext) {
    this.ctx = ctx;
    this.plugins = new PluginBusinessController(ctx);
    this.sync = new SyncBusinessController(ctx, () => this.plugins.getMergedInstalledPlugins());
    this.syncConfigPath = this.sync.syncConfigPath;
  }

  recordPluginLog(
    pluginId: string,
    level: PluginRuntimeLogRecord["level"],
    source: string,
    message: string,
  ): PluginRuntimeLogRecord {
    return this.plugins.recordPluginLog(pluginId, level, source, message);
  }

  restorePersistedSyncConfig(): void {
    this.sync.restorePersistedSyncConfig();
  }

  ensureSyncConfigRestored(): Promise<void> {
    return this.sync.ensureSyncConfigRestored();
  }

  getChiefStatus(trustedCallerScope: CallerScope): Record<string, unknown> {
    return getChiefStatus(this.ctx, trustedCallerScope);
  }

  switchChief(rawBody: unknown, trustedCallerScope: CallerScope): Promise<Record<string, unknown>> {
    return switchChief(this.ctx, rawBody, trustedCallerScope);
  }

  updateChiefProfile(
    rawBody: unknown,
    trustedCallerScope: CallerScope,
  ): Promise<Record<string, unknown>> {
    return updateChiefProfile(this.ctx, rawBody, trustedCallerScope);
  }

  getChiefAgentsMd(trustedCallerScope: CallerScope): ChiefAgentsMdResponse {
    return getChiefAgentsMd(this.ctx, trustedCallerScope);
  }

  saveChiefAgentsMd(rawBody: unknown, trustedCallerScope: CallerScope): ChiefAgentsMdResponse {
    return saveChiefAgentsMd(this.ctx, rawBody, trustedCallerScope);
  }

  getMemoryStats(trustedCallerScope: CallerScope): Promise<Record<string, unknown>> {
    return getMemoryStats(this.ctx, trustedCallerScope);
  }

  searchMemory(rawBody: unknown, trustedCallerScope: CallerScope): Promise<MemoryQueryResponse> {
    return searchMemory(this.ctx, rawBody, trustedCallerScope);
  }

  deleteMemoryEntry(
    rawId: unknown,
    trustedCallerScope: CallerScope,
  ): Promise<{ ok: true; id: string; deleted: true; deletedAt: number }> {
    return deleteMemoryEntry(this.ctx, rawId, trustedCallerScope);
  }

  getSyncStatus(trustedCallerScope: CallerScope): Promise<Record<string, unknown>> {
    return this.sync.getSyncStatus(trustedCallerScope);
  }

  updateSyncConfig(
    rawBody: unknown,
    trustedCallerScope: CallerScope,
  ): Promise<Record<string, unknown>> {
    return this.sync.updateSyncConfig(rawBody, trustedCallerScope);
  }

  testSyncConnection(rawBody: unknown, trustedCallerScope: CallerScope): Promise<SyncTestResponse> {
    return this.sync.testSyncConnection(rawBody, trustedCallerScope);
  }

  triggerSyncNow(rawBody: unknown, trustedCallerScope: CallerScope): Promise<SyncNowResponse> {
    return this.sync.triggerSyncNow(rawBody, trustedCallerScope);
  }

  getPluginsCatalog(
    trustedCallerScope: CallerScope,
    options?: { readonly refresh?: boolean },
  ): Promise<Record<string, unknown>> {
    return this.plugins.getPluginsCatalog(trustedCallerScope, options);
  }

  getPluginsInstalled(trustedCallerScope: CallerScope): Promise<Record<string, unknown>> {
    return this.plugins.getPluginsInstalled(trustedCallerScope);
  }

  hydrateInstalledPlugins(): Promise<number> {
    return this.plugins.hydrateInstalledPlugins();
  }

  installPlugin(
    rawBody: unknown,
    trustedCallerScope: CallerScope,
  ): Promise<Record<string, unknown>> {
    return this.plugins.installPlugin(rawBody, trustedCallerScope);
  }

  rollbackPlugin(
    rawBody: unknown,
    trustedCallerScope: CallerScope,
  ): Promise<Record<string, unknown>> {
    return this.plugins.rollbackPlugin(rawBody, trustedCallerScope);
  }

  togglePlugin(
    rawBody: unknown,
    trustedCallerScope: CallerScope,
  ): Promise<Record<string, unknown>> {
    return this.plugins.togglePlugin(rawBody, trustedCallerScope);
  }

  uninstallPlugin(
    rawBody: unknown,
    trustedCallerScope: CallerScope,
  ): Promise<Record<string, unknown>> {
    return this.plugins.uninstallPlugin(rawBody, trustedCallerScope);
  }

  getPluginLogs(
    rawPluginId: string | null,
    rawLimit: number | null,
    trustedCallerScope: CallerScope,
  ): Promise<{
    ok: true;
    pluginId: string | null;
    logs: PluginRuntimeLogRecord[];
  }> {
    return this.plugins.getPluginLogs(rawPluginId, rawLimit, trustedCallerScope);
  }

  ingestHostResourceMetrics(
    rawBody: unknown,
    trustedCallerScope: CallerScope,
  ): HostMetricsIngestResult {
    assertOwnerChief(trustedCallerScope, "/v1/resources/host-metrics");
    if (!this.ctx.resourceMonitorService) {
      throw new BusinessRouteError(
        503,
        "RESOURCE_MONITOR_UNAVAILABLE",
        "ResourceMonitorService is not configured.",
      );
    }
    const normalized = normalizeHostMetricsReport(rawBody);
    if (!normalized) {
      throw new BusinessRouteError(
        400,
        "INVALID_HOST_METRICS",
        "Request body must contain valid mainPid, electronProcesses, or coreServer metrics.",
      );
    }
    return this.ctx.resourceMonitorService.ingestHostMetrics(normalized);
  }

  getPluginAutoUpgradeStatus(trustedCallerScope: CallerScope): Promise<Record<string, unknown>> {
    return this.plugins.getPluginAutoUpgradeStatus(trustedCallerScope);
  }

  loadOfficialCatalogForAutoUpgrade(): Promise<OfficialPluginCatalog | null> {
    return this.plugins.loadOfficialCatalogForAutoUpgrade();
  }

  silentUpgradeOfficialPlugin(
    pluginId: string,
    options: { readonly preserveDisabled: boolean },
  ): Promise<{ readonly version: string }> {
    return this.plugins.silentUpgradeOfficialPlugin(pluginId, options);
  }

  recordAutoUpgradeLog(
    pluginId: string,
    level: "info" | "warn" | "error",
    source: string,
    message: string,
  ): void {
    this.plugins.recordAutoUpgradeLog(pluginId, level, source, message);
  }

  getInstalledPluginIcon(
    rawPluginId: string,
    trustedCallerScope: CallerScope,
  ): Promise<{ readonly bytes: Buffer; readonly contentType: string; readonly version: string }> {
    return this.plugins.getInstalledPluginIcon(rawPluginId, trustedCallerScope);
  }
}
