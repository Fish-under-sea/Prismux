import {
  createChiefClient,
  type DaemonChiefAgentsMdResponse,
  type DaemonChiefAvatarDeleteResponse,
  type DaemonChiefAvatarUploadResponse,
  type DaemonChiefProfileUpdateResponse,
  type DaemonChiefStatusResponse,
} from "./daemon/chiefClient";
import {
  createMemoryClient,
  type DaemonMemoryDeleteResponse,
  type DaemonMemorySearchResponse,
  type DaemonMemoryStatsResponse,
  type DaemonMemoryUpsertRequest,
  type DaemonMemoryUpsertResponse,
  type DaemonSyncNowResponse,
  type DaemonSyncStatusResponse,
  type DaemonSyncTestRequest,
  type DaemonSyncTestResponse,
  type DaemonSyncTriggerRequest,
} from "./daemon/memoryClient";
import {
  createOvernightClient,
  type DaemonEmailInboxResponse,
  type DaemonOvernightCircuitBreakerSnapshotDto,
  type DaemonOvernightConfigPatch,
  type DaemonOvernightConfigSnapshot,
  type DaemonOvernightGmailOAuthStartResponse,
  type DaemonOvernightMailTestResponse,
  type DaemonOvernightPollNowResponse,
  type DaemonOvernightRunMutationResponse,
  type DaemonOvernightRunNowRequest,
  type DaemonOvernightRunsResponse,
  type DaemonOvernightTaskMutationResponse,
  type DaemonOvernightTasksResponse,
  type DaemonOvernightTestReportResponse,
} from "./daemon/overnightClient";
import {
  createSystemClient,
  type DaemonAgentAuxInspectResponse,
  type DaemonDiagnosticsQueryOptions,
  type DaemonDiagnosticsServicesResponse,
  type DaemonInstalledPluginsResponse,
  type DaemonKillStalePtyResponse,
  type DaemonKillSystemPortResponse,
  type DaemonPluginCatalogResponse,
  type DaemonProviderProbesQueryOptions,
  type DaemonProviderProbesResponse,
  type DaemonStorageAutoCleanupConfigDto,
  type DaemonStorageAutoCleanupRunResponse,
  type DaemonStorageCleanRequest,
  type DaemonStorageCleanResponse,
  type DaemonStorageInventoryResponse,
  type DaemonSystemPortsResponse,
  type DaemonSystemResourcesResponse,
  type InspectAgentAuxParams,
  type SubscribeAgentAuxEventsOptions,
} from "./daemon/systemClient";
import { DaemonTransport, type DaemonTransportLike } from "./daemon/transport";
import {
  createUpdaterClient,
  type DaemonCliUpdateInstallResponse,
  type DaemonCliUpdatesCheckResponse,
  type DaemonOfficialQuotaSummaryResponse,
  type DaemonUpdateDownloadResultDto,
  type DaemonUpdaterDownloadRequest,
  type DaemonUpdaterEvent,
  type DaemonUpdaterEventsOptions,
  type DaemonUpdaterStatusResponse,
} from "./daemon/updaterClient";
import {
  createWallpaperClient,
  type DaemonSystemFontsResponse,
  type DaemonThinkingGifDeleteResponse,
  type DaemonThinkingGifUploadPayload,
  type DaemonThinkingGifUploadResponse,
  type DaemonWallpaperImportResponse,
  type DaemonWallpaperInventoryResponse,
  type WallpaperImportPayload,
} from "./daemon/wallpaperClient";

export * from "./daemon/chiefClient";
export * from "./daemon/memoryClient";
export * from "./daemon/overnightClient";
export * from "./daemon/systemClient";
export * from "./daemon/transport";
export * from "./daemon/updaterClient";
export * from "./daemon/wallpaperClient";

export class PrismuxDaemonClient extends DaemonTransport {
  private readonly wallpaper: ReturnType<typeof createWallpaperClient>;
  private readonly chief: ReturnType<typeof createChiefClient>;
  private readonly memory: ReturnType<typeof createMemoryClient>;
  private readonly updater: ReturnType<typeof createUpdaterClient>;
  private readonly overnight: ReturnType<typeof createOvernightClient>;
  private readonly system: ReturnType<typeof createSystemClient>;

  constructor() {
    super();
    const delegate: DaemonTransportLike = {
      getCachedConnectionInfo: () => this.getCachedConnectionInfo(),
      seedConnectionInfo: (info) => this.seedConnectionInfo(info),
      getConnectionInfo: (forceRefresh) => this.getConnectionInfo(forceRefresh),
      requestJson: (path, init) => this.requestJson(path, init),
    };
    this.wallpaper = createWallpaperClient(delegate);
    this.chief = createChiefClient(delegate);
    this.memory = createMemoryClient(delegate);
    this.updater = createUpdaterClient(delegate);
    this.overnight = createOvernightClient(delegate);
    this.system = createSystemClient(delegate);
  }

  buildMediaUrl(kind: "media" | "preview" | "web" | "scene", id: string, subPath?: string): string {
    return this.wallpaper.buildMediaUrl(kind, id, subPath);
  }

  resolveMediaUrl(rawUrl: string | null | undefined): string | null {
    return this.wallpaper.resolveMediaUrl(rawUrl);
  }

  getWallpaperInventory(): Promise<DaemonWallpaperInventoryResponse> {
    return this.wallpaper.getWallpaperInventory();
  }

  rescanWallpapers(
    customDirs?: string[],
    steamRootOverride?: string,
  ): Promise<DaemonWallpaperInventoryResponse> {
    return this.wallpaper.rescanWallpapers(customDirs, steamRootOverride);
  }

  importWallpaperFile(
    sourcePathOrPayload: string | WallpaperImportPayload,
  ): Promise<DaemonWallpaperImportResponse> {
    return this.wallpaper.importWallpaperFile(sourcePathOrPayload);
  }

  getSystemFonts(refresh = false): Promise<DaemonSystemFontsResponse> {
    return this.wallpaper.getSystemFonts(refresh);
  }

  getAppearance<T = Record<string, unknown>>(): Promise<T> {
    return this.wallpaper.getAppearance<T>();
  }

  saveAppearance<T = Record<string, unknown>>(payload: unknown): Promise<T> {
    return this.wallpaper.saveAppearance<T>(payload);
  }

  buildThinkingGifUrls(revision?: string): { animatedUrl: string; staticUrl: string } {
    return this.wallpaper.buildThinkingGifUrls(revision);
  }

  uploadThinkingGif(
    payload: DaemonThinkingGifUploadPayload,
  ): Promise<DaemonThinkingGifUploadResponse> {
    return this.wallpaper.uploadThinkingGif(payload);
  }

  deleteThinkingGif(): Promise<DaemonThinkingGifDeleteResponse> {
    return this.wallpaper.deleteThinkingGif();
  }

  getChief(): Promise<DaemonChiefStatusResponse> {
    return this.chief.getChief();
  }

  switchChief(payload: {
    provider?: string;
    model?: string;
    dialMode?: string;
    reasoningEffort?: string;
    defaultEffort?: string;
    secretaryName?: string;
    qqGroupFallbackProvider?: string;
    qqGroupFallbackModel?: string;
  }): Promise<DaemonChiefStatusResponse> {
    return this.chief.switchChief(payload);
  }

  updateChiefProfile(payload: {
    secretaryName: string;
  }): Promise<DaemonChiefProfileUpdateResponse> {
    return this.chief.updateChiefProfile(payload);
  }

  buildChiefAvatarUrl(revision?: string | null): string | null {
    return this.chief.buildChiefAvatarUrl(revision);
  }

  buildQqAvatarUrl(type: "group" | "user", id?: string | null): string | null {
    return this.chief.buildQqAvatarUrl(type, id);
  }

  uploadChiefAvatar(payload: { imageBase64: string }): Promise<DaemonChiefAvatarUploadResponse> {
    return this.chief.uploadChiefAvatar(payload);
  }

  deleteChiefAvatar(): Promise<DaemonChiefAvatarDeleteResponse> {
    return this.chief.deleteChiefAvatar();
  }

  getChiefAgentsMd(): Promise<DaemonChiefAgentsMdResponse> {
    return this.chief.getChiefAgentsMd();
  }

  saveChiefAgentsMd(payload: {
    content?: string;
    reset?: boolean;
  }): Promise<DaemonChiefAgentsMdResponse> {
    return this.chief.saveChiefAgentsMd(payload);
  }

  getMemoryStats(): Promise<DaemonMemoryStatsResponse> {
    return this.memory.getMemoryStats();
  }

  searchMemory(payload: {
    query: string;
    limit?: number;
    namespace?: string;
    namespaces?: string[];
    kinds?: string[];
    callerScope?: string;
  }): Promise<DaemonMemorySearchResponse> {
    return this.memory.searchMemory(payload);
  }

  upsertMemory(payload: DaemonMemoryUpsertRequest): Promise<DaemonMemoryUpsertResponse> {
    return this.memory.upsertMemory(payload);
  }

  deleteMemory(id: string): Promise<DaemonMemoryDeleteResponse> {
    return this.memory.deleteMemory(id);
  }

  getSyncStatus(): Promise<DaemonSyncStatusResponse> {
    return this.memory.getSyncStatus();
  }

  updateSyncConfig(payload: Record<string, unknown>): Promise<DaemonSyncStatusResponse> {
    return this.memory.updateSyncConfig(payload);
  }

  triggerSyncNow(payload?: DaemonSyncTriggerRequest): Promise<DaemonSyncNowResponse> {
    return this.memory.triggerSyncNow(payload);
  }

  testSyncConnection(payload?: DaemonSyncTestRequest): Promise<DaemonSyncTestResponse> {
    return this.memory.testSyncConnection(payload);
  }

  fetchDiagnosticsServices(
    forceOrOptions: boolean | DaemonDiagnosticsQueryOptions = false,
  ): Promise<DaemonDiagnosticsServicesResponse> {
    return this.system.fetchDiagnosticsServices(forceOrOptions);
  }

  refreshDiagnosticsServices(
    options: Omit<DaemonDiagnosticsQueryOptions, "force"> = {},
  ): Promise<DaemonDiagnosticsServicesResponse> {
    return this.system.refreshDiagnosticsServices(options);
  }

  runDiagnostics(
    options: DaemonDiagnosticsQueryOptions = {},
  ): Promise<DaemonDiagnosticsServicesResponse> {
    return this.system.runDiagnostics(options);
  }

  getProviderProbes(
    options: DaemonProviderProbesQueryOptions = {},
  ): Promise<DaemonProviderProbesResponse> {
    return this.system.getProviderProbes(options);
  }

  fetchSystemPorts(workspace?: string): Promise<DaemonSystemPortsResponse> {
    return this.system.fetchSystemPorts(workspace);
  }

  killSystemPort(pid: number): Promise<DaemonKillSystemPortResponse> {
    return this.system.killSystemPort(pid);
  }

  fetchSystemResources(forceRefresh = false): Promise<DaemonSystemResourcesResponse> {
    return this.system.fetchSystemResources(forceRefresh);
  }

  getStorageInventory(
    refresh = false,
    signal?: AbortSignal,
  ): Promise<DaemonStorageInventoryResponse> {
    return this.system.getStorageInventory(refresh, signal);
  }

  cleanStorage(payload: DaemonStorageCleanRequest): Promise<DaemonStorageCleanResponse> {
    return this.system.cleanStorage(payload);
  }

  getStorageAutoCleanupConfig(): Promise<{
    readonly ok: boolean;
    readonly config: DaemonStorageAutoCleanupConfigDto;
  }> {
    return this.system.getStorageAutoCleanupConfig();
  }

  updateStorageAutoCleanupConfig(
    patch: Partial<DaemonStorageAutoCleanupConfigDto>,
  ): Promise<{ readonly ok: boolean; readonly config: DaemonStorageAutoCleanupConfigDto }> {
    return this.system.updateStorageAutoCleanupConfig(patch);
  }

  runStorageAutoCleanupNow(): Promise<DaemonStorageAutoCleanupRunResponse> {
    return this.system.runStorageAutoCleanupNow();
  }

  killStalePty(sessionId: string): Promise<DaemonKillStalePtyResponse> {
    return this.system.killStalePty(sessionId);
  }

  fetchOvernightConfig(forceRefresh = false): Promise<DaemonOvernightConfigSnapshot> {
    return this.overnight.fetchOvernightConfig(forceRefresh);
  }

  fetchOvernightStatus(forceRefresh = false): Promise<DaemonOvernightConfigSnapshot> {
    return this.overnight.fetchOvernightStatus(forceRefresh);
  }

  updateOvernightConfig(
    payload: DaemonOvernightConfigPatch,
  ): Promise<DaemonOvernightConfigSnapshot> {
    return this.overnight.updateOvernightConfig(payload);
  }

  resetOvernightCircuitBreaker(): Promise<{
    ok: boolean;
    circuitBreaker?: DaemonOvernightCircuitBreakerSnapshotDto;
    message?: string;
  }> {
    return this.overnight.resetOvernightCircuitBreaker();
  }

  testOvernightMail(
    payload?: DaemonOvernightConfigPatch,
  ): Promise<DaemonOvernightMailTestResponse> {
    return this.overnight.testOvernightMail(payload);
  }

  sendOvernightTestReport(
    payload?: DaemonOvernightConfigPatch & { recipient?: string },
  ): Promise<DaemonOvernightTestReportResponse> {
    return this.overnight.sendOvernightTestReport(payload);
  }

  pollOvernightNow(payload?: DaemonOvernightConfigPatch): Promise<DaemonOvernightPollNowResponse> {
    return this.overnight.pollOvernightNow(payload);
  }

  pollEmailChannelNow(
    payload?: DaemonOvernightConfigPatch,
  ): Promise<DaemonOvernightPollNowResponse> {
    return this.overnight.pollEmailChannelNow(payload);
  }

  fetchEmailInbox(limit = 30): Promise<DaemonEmailInboxResponse> {
    return this.overnight.fetchEmailInbox(limit);
  }

  deleteEmailInboxRecord(recordId: string): Promise<{ ok: true; deletedId: string }> {
    return this.overnight.deleteEmailInboxRecord(recordId);
  }

  fetchOvernightTasks(): Promise<DaemonOvernightTasksResponse> {
    return this.overnight.fetchOvernightTasks();
  }

  createOvernightTask(
    payload: Omit<DaemonOvernightRunNowRequest, "taskId" | "wait"> & {
      triggerMode?: "manual" | "scheduled" | "email";
      scheduleKind?: "once" | "recurring";
      source?: "manual" | "chief_email" | "chief_chat";
      sourceMessageId?: string | null;
      enabled?: boolean;
    },
  ): Promise<DaemonOvernightTaskMutationResponse> {
    return this.overnight.createOvernightTask(payload);
  }

  deleteOvernightTask(taskId: string): Promise<{ ok: true; deletedId: string }> {
    return this.overnight.deleteOvernightTask(taskId);
  }

  runOvernightTask(
    taskId: string,
    options?: { wait?: boolean },
  ): Promise<DaemonOvernightRunMutationResponse> {
    return this.overnight.runOvernightTask(taskId, options);
  }

  runOvernightNow(
    payload: DaemonOvernightRunNowRequest,
  ): Promise<DaemonOvernightRunMutationResponse> {
    return this.overnight.runOvernightNow(payload);
  }

  fetchOvernightRuns(limit = 30): Promise<DaemonOvernightRunsResponse> {
    return this.overnight.fetchOvernightRuns(limit);
  }

  cancelOvernightRun(runId: string): Promise<DaemonOvernightRunMutationResponse> {
    return this.overnight.cancelOvernightRun(runId);
  }

  retryOvernightRun(
    runId: string,
    options?: { wait?: boolean },
  ): Promise<DaemonOvernightRunMutationResponse> {
    return this.overnight.retryOvernightRun(runId, options);
  }

  deleteOvernightRun(runId: string): Promise<{ ok: true; deletedId: string }> {
    return this.overnight.deleteOvernightRun(runId);
  }

  startOvernightGmailOAuth(payload?: {
    clientId?: string;
    clientSecret?: string;
    redirectUri?: string;
  }): Promise<DaemonOvernightGmailOAuthStartResponse> {
    return this.overnight.startOvernightGmailOAuth(payload);
  }

  disconnectOvernightGmail(): Promise<DaemonOvernightConfigSnapshot> {
    return this.overnight.disconnectOvernightGmail();
  }

  getPluginCatalog(): Promise<DaemonPluginCatalogResponse> {
    return this.system.getPluginCatalog();
  }

  getInstalledPlugins(): Promise<DaemonInstalledPluginsResponse> {
    return this.system.getInstalledPlugins();
  }

  installPlugin<T = Record<string, unknown>>(payload: Record<string, unknown>): Promise<T> {
    return this.system.installPlugin<T>(payload);
  }

  togglePlugin<T = Record<string, unknown>>(payload: {
    pluginId: string;
    enabled: boolean;
  }): Promise<T> {
    return this.system.togglePlugin<T>(payload);
  }

  uninstallPlugin<T = Record<string, unknown>>(payload: { pluginId: string }): Promise<T> {
    return this.system.uninstallPlugin<T>(payload);
  }

  fetchUpdaterStatus(): Promise<DaemonUpdaterStatusResponse> {
    return this.updater.fetchUpdaterStatus();
  }

  getUpdaterStatus(): Promise<DaemonUpdaterStatusResponse> {
    return this.updater.getUpdaterStatus();
  }

  probeUpdaterSources<T = Record<string, unknown>>(): Promise<T> {
    return this.updater.probeUpdaterSources<T>();
  }

  checkForUpdates<T = Record<string, unknown>>(payload?: Record<string, unknown>): Promise<T> {
    return this.updater.checkForUpdates<T>(payload);
  }

  downloadUpdate(payload?: DaemonUpdaterDownloadRequest): Promise<DaemonUpdateDownloadResultDto> {
    return this.updater.downloadUpdate(payload);
  }

  updateUpdaterPolicy<T = Record<string, unknown>>(payload: Record<string, unknown>): Promise<T> {
    return this.updater.updateUpdaterPolicy<T>(payload);
  }

  checkCliUpdates(
    options: { force?: boolean; provider?: string } = {},
  ): Promise<DaemonCliUpdatesCheckResponse> {
    return this.updater.checkCliUpdates(options);
  }

  installCliUpdate(provider: string): Promise<DaemonCliUpdateInstallResponse> {
    return this.updater.installCliUpdate(provider);
  }

  fetchQuotaSummary(force = false): Promise<DaemonOfficialQuotaSummaryResponse> {
    return this.updater.fetchQuotaSummary(force);
  }

  subscribeUpdaterEvents(
    onEvent: (event: DaemonUpdaterEvent) => void,
    options: DaemonUpdaterEventsOptions = {},
  ): () => void {
    return this.updater.subscribeUpdaterEvents(onEvent, options);
  }

  inspectAgentAux(params: InspectAgentAuxParams): Promise<DaemonAgentAuxInspectResponse> {
    return this.system.inspectAgentAux(params);
  }

  subscribeAgentAuxEvents(
    params: Omit<InspectAgentAuxParams, "etag" | "signal">,
    onSnapshot: (snapshot: DaemonAgentAuxInspectResponse) => void,
    options: SubscribeAgentAuxEventsOptions = {},
  ): () => void {
    return this.system.subscribeAgentAuxEvents(params, onSnapshot, options);
  }
}

export const prismuxDaemonClient = new PrismuxDaemonClient();

export const fetchDiagnosticsServices = (
  forceOrOptions?: boolean | DaemonDiagnosticsQueryOptions,
): Promise<DaemonDiagnosticsServicesResponse> =>
  prismuxDaemonClient.fetchDiagnosticsServices(forceOrOptions);

export const runDiagnostics = (
  options?: DaemonDiagnosticsQueryOptions,
): Promise<DaemonDiagnosticsServicesResponse> => prismuxDaemonClient.runDiagnostics(options);

export const getProviderProbes = (
  options?: DaemonProviderProbesQueryOptions,
): Promise<DaemonProviderProbesResponse> => prismuxDaemonClient.getProviderProbes(options);

export const getStorageInventory = (refresh = false): Promise<DaemonStorageInventoryResponse> =>
  prismuxDaemonClient.getStorageInventory(refresh);

export const cleanStorage = (
  payload: DaemonStorageCleanRequest,
): Promise<DaemonStorageCleanResponse> => prismuxDaemonClient.cleanStorage(payload);

export const triggerSyncNow = (
  payload?: DaemonSyncTriggerRequest,
): Promise<DaemonSyncNowResponse> => prismuxDaemonClient.triggerSyncNow(payload);

export const testSyncConnection = (
  payload?: DaemonSyncTestRequest,
): Promise<DaemonSyncTestResponse> => prismuxDaemonClient.testSyncConnection(payload);

export const fetchUpdaterStatus = (): Promise<DaemonUpdaterStatusResponse> =>
  prismuxDaemonClient.fetchUpdaterStatus();

export const subscribeUpdaterEvents = (
  onEvent: (event: DaemonUpdaterEvent) => void,
  options?: DaemonUpdaterEventsOptions,
): (() => void) => prismuxDaemonClient.subscribeUpdaterEvents(onEvent, options);

export const downloadUpdate = (
  payload?: DaemonUpdaterDownloadRequest,
): Promise<DaemonUpdateDownloadResultDto> => prismuxDaemonClient.downloadUpdate(payload);

export const fetchSystemPorts = (workspace?: string): Promise<DaemonSystemPortsResponse> =>
  prismuxDaemonClient.fetchSystemPorts(workspace);

export const killSystemPort = (pid: number): Promise<DaemonKillSystemPortResponse> =>
  prismuxDaemonClient.killSystemPort(pid);

export const fetchSystemResources = (
  forceRefresh = false,
): Promise<DaemonSystemResourcesResponse> => prismuxDaemonClient.fetchSystemResources(forceRefresh);

export const killStalePty = (sessionId: string): Promise<DaemonKillStalePtyResponse> =>
  prismuxDaemonClient.killStalePty(sessionId);

export const checkCliUpdates = (options?: {
  force?: boolean;
  provider?: string;
}): Promise<DaemonCliUpdatesCheckResponse> => prismuxDaemonClient.checkCliUpdates(options);

export const installCliUpdate = (provider: string): Promise<DaemonCliUpdateInstallResponse> =>
  prismuxDaemonClient.installCliUpdate(provider);

export const fetchQuotaSummary = (force = false): Promise<DaemonOfficialQuotaSummaryResponse> =>
  prismuxDaemonClient.fetchQuotaSummary(force);

export const inspectAgentAux = (
  params: InspectAgentAuxParams,
): Promise<DaemonAgentAuxInspectResponse> => prismuxDaemonClient.inspectAgentAux(params);

export const subscribeAgentAuxEvents = (
  params: Omit<InspectAgentAuxParams, "etag" | "signal">,
  onSnapshot: (snapshot: DaemonAgentAuxInspectResponse) => void,
  options: SubscribeAgentAuxEventsOptions = {},
): (() => void) => prismuxDaemonClient.subscribeAgentAuxEvents(params, onSnapshot, options);
