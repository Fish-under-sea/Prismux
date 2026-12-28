import type {
  DiagnosticCheckStatus,
  ListeningPortScope,
  PortAttributionConfidence,
  PortDeviceRole,
  PortServiceProtocol,
  ProviderAuthMode,
} from "@prismux/protocol";

import {
  normalizeProviderQueryList,
  parseSseEventBlock,
  PrismuxDaemonError,
  type DaemonTransportLike,
} from "./transport";

export interface DaemonPluginCatalogEntryDto {
  id: string;
  name?: string;
  title?: string;
  packageName?: string;
  description?: string;
  version: string;
  engines?: Record<string, string>;
  realms?: string[];
  permissions?: string[];
  modelVisible?: boolean;
  sha256?: string;
  bytes?: number;
  status?: string;
  installed?: boolean;
  enabled?: boolean;
  mounted?: boolean;
  installedVersion?: string;
  distribution?: string;
  [key: string]: unknown;
}

export interface DaemonRetiredPluginEntryDto {
  id: string;
  packageName: string;
  titleZh?: string;
  titleEn?: string;
  status: "deprecated";
  replacedByBuiltin: true;
  noticeZh: string;
  noticeEn: string;
  detailZh?: string;
  detailEn?: string;
}

export interface DaemonPluginCatalogResponse {
  ok: boolean;
  schemaVersion?: number;
  generatedAt?: string;
  officialCatalogPath?: string;
  plugins: DaemonPluginCatalogEntryDto[];
  retiredPlugins?: DaemonRetiredPluginEntryDto[];
  installedCount?: number;
}

export interface DaemonInstalledPluginDto {
  manifest: {
    id: string;
    name?: string;
    version: string;
    description?: string;
    realms?: string[];
    permissions?: string[];
    modelVisible?: boolean;
    [key: string]: unknown;
  };
  enabled: boolean;
  mounted?: boolean;
  distribution?: string;
  installedAt?: string | number;
  source?: string;
  [key: string]: unknown;
}

export interface DaemonInstalledPluginsResponse {
  ok: boolean;
  plugins: DaemonInstalledPluginDto[];
  totalCount: number;
}

export type DaemonDiagnosticsStatus = DiagnosticCheckStatus;

export interface DaemonDiagnosticsItemDto {
  id: string;
  category: string;
  name: string;
  status: DaemonDiagnosticsStatus;
  summary: string;
  detail?: string;
  fixAction?: string;
  fixCommand?: string;
  settingsRoute?: string;
  version?: string | null;
  latencyMs?: number | null;
  [key: string]: unknown;
}

export interface DaemonDiagnosticsGroupDto {
  id: string;
  label?: string;
  title?: string;
  status?: DaemonDiagnosticsStatus;
  items: DaemonDiagnosticsItemDto[];
  [key: string]: unknown;
}

export interface DaemonDiagnosticsServicesResponse {
  ok?: boolean;
  checkedAt: number;
  durationMs?: number;
  cached?: boolean;
  groups?: DaemonDiagnosticsGroupDto[];
  items: DaemonDiagnosticsItemDto[];
  summary?: {
    total?: number;
    ok?: number;
    degraded?: number;
    error?: number;
    [key: string]: unknown;
  };
  [key: string]: unknown;
}

export interface DaemonSystemPortEntryDto {
  id?: string;
  port: number;
  pid: number;
  processName: string;
  host?: string;
  bindHost?: string;
  connectHost?: string;
  address?: string;
  protocol?: string;
  serviceProtocol?: PortServiceProtocol;
  url?: string;
  cwd?: string | null;
  scope: ListeningPortScope;
  workspace?: string | null;
  attributionConfidence?: PortAttributionConfidence;
  isContainer?: boolean;
  isDeviceToolchain?: boolean;
  deviceRole?: PortDeviceRole;
  protected: boolean;
  protectedReason?: string;
  [key: string]: unknown;
}

export interface DaemonSystemPortsResponse {
  ok?: boolean;
  scannedAt?: number;
  workspace?: string | null;
  unavailableReason?: string | null;
  ports: DaemonSystemPortEntryDto[];
  [key: string]: unknown;
}

export interface DaemonKillSystemPortResponse {
  ok: boolean;
  pid: number;
  killed?: boolean;
  message?: string;
  error?: string;
  [key: string]: unknown;
}

export interface DaemonPtyResourceDto {
  sessionId: string;
  pid?: number | null;
  workspace?: string | null;
  cwd?: string | null;
  command?: string | null;
  title?: string | null;
  cpuPercent?: number | null;
  memoryBytes?: number | null;
  stale?: boolean;
  alive?: boolean;
  idleMs?: number | null;
  [key: string]: unknown;
}

export interface DaemonWorkspaceResourceDto {
  workspace: string;
  label?: string;
  cpuPercent?: number | null;
  memoryBytes?: number | null;
  ptyCount?: number;
  ptys?: DaemonPtyResourceDto[];
  [key: string]: unknown;
}

export interface DaemonProcessResourceDto {
  pid: number;
  parentPid?: number | null;
  name: string;
  processName?: string;
  commandLine?: string | null;
  role:
    | "electron-main"
    | "electron-renderer"
    | "electron-gpu"
    | "electron-utility"
    | "core-server"
    | "daemon"
    | "agent"
    | "terminal"
    | "pty"
    | "child"
    | string;
  category: "desktop" | "core" | "terminal" | "agent" | string;
  cpuPercent?: number | null;
  memoryBytes?: number | null;
  privateMemoryBytes?: number | null;
  alive?: boolean;
  source?: string;
  sessionId?: string | null;
  workspace?: string | null;
  stale?: boolean;
  [key: string]: unknown;
}

export interface DaemonDesktopResourceSummaryDto {
  pid?: number | null;
  cpuPercent?: number | null;
  memoryBytes?: number | null;
  privateMemoryBytes?: number | null;
  processCount?: number;
  source?: string;
  [key: string]: unknown;
}

export interface DaemonSystemResourcesResponse {
  ok?: boolean;
  collectedAt?: number;
  sampledAt?: number;
  totalCpuPercent?: number | null;
  totalMemoryBytes?: number | null;
  totalPrivateMemoryBytes?: number | null;
  hostMemoryTotalBytes?: number | null;
  processMemoryMetric?: "working-set" | "footprint" | "rss" | string;
  orphanCount?: number;
  hasLocalSamples?: boolean;
  history?: number[];
  host?: {
    cpuCores?: number;
    cpuPercent?: number | null;
    memoryBytes?: number | null;
    totalMemoryBytes?: number | null;
    [key: string]: unknown;
  };
  daemon?: {
    pid?: number;
    cpuPercent?: number | null;
    memoryBytes?: number | null;
    privateMemoryBytes?: number | null;
    [key: string]: unknown;
  };
  coreServer?: {
    pid?: number | null;
    cpuPercent?: number | null;
    memoryBytes?: number | null;
    privateMemoryBytes?: number | null;
    state?: string;
    hostedBy?: "electron" | "electron-in-process" | "daemon-supervisor" | "external" | string;
    label?: string;
    childCount?: number;
    [key: string]: unknown;
  } | null;
  desktop?: DaemonDesktopResourceSummaryDto | null;
  processes?: DaemonProcessResourceDto[];
  processCount?: number;
  activeAgentCount?: number;
  activeTerminalCount?: number;
  hostMetricsSource?: string;
  hostMetricsUpdatedAt?: number | null;
  workspaces?: DaemonWorkspaceResourceDto[];
  ptys?: DaemonPtyResourceDto[];
  [key: string]: unknown;
}

export interface DaemonKillStalePtyResponse {
  ok: boolean;
  sessionId: string;
  killed?: boolean;
  message?: string;
  error?: string;
  [key: string]: unknown;
}

export type DaemonStorageSafetyTier = "disposable" | "managed" | "protected";

export type DaemonStorageCleanAction =
  | "clean-cache"
  | "clean-logs"
  | "clean-updates"
  | "clean-legacy"
  | "clean-artifacts"
  | "clean-session-media"
  | "clean-worktrees"
  | "clean-wallpapers"
  | "clean-tools"
  | "clean-plugin-data"
  | "clean-attachments"
  | "clean-models"
  | "clean-agent-cache"
  | "clean-agent-managed"
  | "clean-project-assets"
  | "compact-db";

export type DaemonStorageScope = "prismux" | "agent" | "project";
export type DaemonStorageSurgeLevel = "none" | "rising" | "surging";

export interface DaemonStorageRootDto {
  readonly id: string;
  readonly label: string;
  readonly path: string;
  readonly bytes: number;
  readonly exists: boolean;
}

export interface DaemonStorageNodeDto {
  readonly id: string;
  readonly name: string;
  readonly path: string;
  readonly bytes: number;
  readonly fileCount: number;
  readonly tier: DaemonStorageSafetyTier;
  readonly categoryId: string;
  readonly cleanable: boolean;
  readonly cleanAction?: DaemonStorageCleanAction | undefined;
  readonly scope?: DaemonStorageScope | undefined;
  readonly delta24hBytes?: number | undefined;
  readonly delta7dBytes?: number | undefined;
  readonly surgeLevel?: DaemonStorageSurgeLevel | undefined;
  readonly safetyNote?: string | undefined;
  readonly children?: readonly DaemonStorageNodeDto[] | undefined;
}

export interface DaemonStorageSurgeEntryDto {
  readonly id: string;
  readonly scope: DaemonStorageScope;
  readonly name: string;
  readonly path: string;
  readonly bytes: number;
  readonly delta7dBytes: number;
  readonly delta24hBytes: number;
  readonly surgeLevel: DaemonStorageSurgeLevel;
  readonly tier: DaemonStorageSafetyTier;
  readonly cleanable: boolean;
}

export interface DaemonStorageAutoCleanupConfigDto {
  readonly stateDbWalMaintenance: boolean;
  readonly orphanAttachmentRetentionDays: number;
  readonly archivedArtifactRetentionDays: number;
  readonly sessionMediaRetentionDays?: number | undefined;
  readonly autoCleanDisposableOverQuota: boolean;
  readonly lastRunAt?: string | null | undefined;
  readonly lastRunFreedBytes?: number | undefined;
  readonly lastRunRemovedCount?: number | undefined;
}

export interface DaemonStorageAutoCleanupRunResponse {
  readonly ok: boolean;
  readonly ranAt: string;
  readonly freedBytes: number;
  readonly removedCount: number;
  readonly actionsExecuted: readonly string[];
  readonly errors: readonly string[];
  readonly config: DaemonStorageAutoCleanupConfigDto;
  readonly inventory: DaemonStorageInventoryResponse;
}

export interface DaemonStoragePolicyDto {
  readonly id: string;
  readonly label: string;
  readonly limitLabel: string;
  readonly active: boolean;
}

export interface DaemonStorageInventoryResponse {
  readonly ok?: boolean;
  readonly scannedAt: string;
  readonly durationMs: number;
  readonly totalBytes: number;
  readonly reclaimableDisposableBytes: number;
  readonly reclaimableManagedBytes: number;
  readonly protectedBytes: number;
  readonly warningThresholdBytes: number;
  readonly roots: readonly DaemonStorageRootDto[];
  readonly categories: readonly DaemonStorageNodeDto[];
  readonly agentCategories?: readonly DaemonStorageNodeDto[] | undefined;
  readonly agentTotalBytes?: number | undefined;
  readonly projectCategories?: readonly DaemonStorageNodeDto[] | undefined;
  readonly projectTotalBytes?: number | undefined;
  readonly surgingHighlights?: readonly DaemonStorageSurgeEntryDto[] | undefined;
  readonly autoCleanup?: DaemonStorageAutoCleanupConfigDto | undefined;
  readonly policies: readonly DaemonStoragePolicyDto[];
}

export interface DaemonStorageCleanRequest {
  readonly targetIds?: readonly string[];
  readonly actions?: readonly (DaemonStorageCleanAction | string)[];
}

export interface DaemonStorageCleanResponse {
  readonly ok: boolean;
  readonly freedBytes: number;
  readonly removedCount: number;
  readonly errors: readonly string[];
  readonly inventory: DaemonStorageInventoryResponse;
}

export interface DaemonDiagnosticsQueryOptions {
  readonly force?: boolean | undefined;
  readonly providers?: readonly string[] | undefined;
  readonly includeAll?: boolean | undefined;
}

export interface DaemonProviderProbesQueryOptions {
  readonly refresh?: boolean | undefined;
  readonly providers?: readonly string[] | undefined;
  readonly includeAll?: boolean | undefined;
}

export interface DaemonProviderProbeItemDto {
  readonly providerId: string;
  readonly displayName?: string | undefined;
  readonly installed?: boolean | undefined;
  readonly version?: string | null | undefined;
  readonly binaryPath?: string | null | undefined;
  readonly status?: string | undefined;
  readonly authMode: ProviderAuthMode | "unknown" | string;
  readonly authSource: string;
  readonly endpoint?: string | null | undefined;
  readonly authLabel?: string | undefined;
  readonly checkedAt?: string | undefined;
}

export interface DaemonProviderProbesResponse {
  readonly ok?: boolean;
  readonly providers?: readonly DaemonProviderProbeItemDto[];
  readonly [key: string]: unknown;
}

export type DaemonAgentAuxKind =
  | "agy-swarm"
  | "agy-subagents"
  | "claude-team"
  | "codex-collab"
  | "provider-subagents";

export interface DaemonAgentAuxSwarmFailureDto {
  readonly kind: "quota" | "error";
  readonly text: string;
}

export interface DaemonAgentAuxSwarmMemberDto {
  readonly name: string;
  readonly conversationId: string;
  readonly model: string;
  readonly role: string;
  readonly wakeMode: string;
  readonly status: "working" | "waiting" | "killed";
  readonly waitSince: number;
  readonly lastReadSeq: number;
  readonly unread: number;
  readonly killed: boolean;
  readonly steps: number;
  readonly activity: string;
  readonly activityKind: "tool" | "thinking" | "";
  readonly replied: boolean;
  readonly replyAsk: string;
  readonly narrator: boolean;
  readonly roleWorker: boolean;
  readonly failure: DaemonAgentAuxSwarmFailureDto | null;
  readonly transcriptMtime: number;
  readonly posts: number;
  readonly lastPostSeq: number;
  readonly lastPostTime: string;
  readonly lastPostTs: number | null;
  readonly workspace?: string;
  readonly workspaceMode?: string;
  readonly forkedFrom?: string;
  readonly spawnedAt?: number;
  readonly killedAt?: number;
  readonly channels?: readonly string[];
}

export interface DaemonAgentAuxSwarmMessageDto {
  readonly seq: number;
  readonly agent: string;
  readonly text: string;
  readonly time: string;
  readonly ts: number | null;
  readonly mentions: readonly string[];
  readonly all: boolean;
  readonly kind?: string;
  readonly channel?: string;
  readonly viaChannel?: readonly string[];
  readonly channelMentions?: readonly string[];
  readonly control?: Record<string, unknown>;
}

export interface DaemonAgentAuxEdgeDto {
  readonly from: string;
  readonly to: string;
  readonly count: number;
  readonly direct: number;
  readonly viaAll: number;
}

export interface DaemonAgentAuxSystemAttentionDto {
  readonly id: string;
  readonly kind: "quota" | "error" | "stuck";
  readonly member: string;
  readonly conversationId: string;
  readonly text: string;
  readonly detail: string;
  readonly since?: number;
}

export interface DaemonAgentAuxSwarmPlanDto {
  readonly goal?: { readonly title?: string; readonly line?: string } | null;
  readonly tasks?: Readonly<Record<string, string>>;
  readonly threads?: ReadonlyArray<{
    readonly id?: string;
    readonly title: string;
    readonly goal?: string;
    readonly tasks: readonly string[];
  }>;
}

export interface DaemonAgentAuxSwarmViewDto {
  readonly as_of_seq?: number;
  readonly updated_at?: string;
  readonly headline?: string;
  readonly running_summary?: string;
  readonly phase?: { readonly label?: string; readonly index?: number; readonly total?: number };
  readonly goal?: { readonly title?: string; readonly line?: string };
  readonly now?: Readonly<Record<string, string>>;
  readonly attention?: ReadonlyArray<{
    readonly id?: string;
    readonly kind?: string;
    readonly severity?: string;
    readonly title?: string;
    readonly why?: string;
    readonly refs?: ReadonlyArray<{ readonly seq?: number; readonly member?: string }>;
    readonly actions?: ReadonlyArray<{
      readonly type?: string;
      readonly target?: string | number;
      readonly label?: string;
    }>;
  }>;
  readonly workstreams?: ReadonlyArray<{
    readonly id?: string;
    readonly title?: string;
    readonly owners?: readonly string[];
    readonly state?: string;
    readonly note?: string;
    readonly progress?:
      | { readonly done?: number; readonly total?: number; readonly label?: string }
      | number;
    readonly blocked_on?: string;
    readonly refs?: ReadonlyArray<{ readonly seq?: number; readonly member?: string }>;
  }>;
  readonly threads?: ReadonlyArray<{
    readonly id?: string;
    readonly title?: string;
    readonly goal?: string;
    readonly now?: string;
    readonly state?: string;
    readonly workstreams?: readonly string[];
    readonly attention?: readonly string[];
  }>;
  readonly milestones?: ReadonlyArray<{ readonly id?: string; readonly text?: string }>;
  readonly risks?: ReadonlyArray<{ readonly id?: string; readonly text?: string }>;
}

export interface DaemonAgentAuxSwarmSnapshotDto {
  readonly id: string;
  readonly title: string;
  readonly selfMember: string | null;
  readonly head: number;
  readonly channels?: readonly string[];
  readonly createdAt?: number;
  readonly members: readonly DaemonAgentAuxSwarmMemberDto[];
  readonly messages: readonly DaemonAgentAuxSwarmMessageDto[];
  readonly edges: readonly DaemonAgentAuxEdgeDto[];
  readonly plan: DaemonAgentAuxSwarmPlanDto | null;
  readonly view: DaemonAgentAuxSwarmViewDto | null;
  readonly systemAttention: readonly DaemonAgentAuxSystemAttentionDto[];
}

export interface DaemonAgentAuxNativeStepDto {
  readonly index: number;
  readonly type: string;
  readonly status: string | null;
  readonly text: string | null;
  readonly toolCalls: ReadonlyArray<{ readonly name: string; readonly summary: string }>;
}

export interface DaemonAgentAuxNativeSubagentDto {
  readonly conversationId: string;
  readonly role: string;
  readonly state: string;
  readonly status: "working" | "waiting" | "done" | "killed";
  readonly stepsCount: number;
  readonly activity: string;
  readonly activityKind: "tool" | "thinking" | "";
  readonly steps: readonly DaemonAgentAuxNativeStepDto[];
  readonly transcriptMtime: number;
}

export interface DaemonAgentAuxClaudeTeamMemberDto {
  readonly agentId: string;
  readonly name: string;
  readonly agentType: string;
  readonly model: string;
  readonly color: string;
  readonly cwd: string;
  readonly backendType: string;
  readonly status: "working" | "waiting" | "done";
  readonly isLead: boolean;
  readonly joinedAt?: number;
}

export interface DaemonAgentAuxClaudeTeamMessageDto {
  readonly seq: number;
  readonly agent: string;
  readonly recipient: string;
  readonly text: string;
  readonly summary: string;
  readonly time: string;
  readonly ts: number | null;
  readonly mentions: readonly string[];
  readonly all: boolean;
  readonly read: boolean;
  readonly color?: string;
}

export interface DaemonAgentAuxClaudeTeamSnapshotDto {
  readonly teamName: string;
  readonly description: string;
  readonly leadSessionId: string;
  readonly members: readonly DaemonAgentAuxClaudeTeamMemberDto[];
  readonly messages: readonly DaemonAgentAuxClaudeTeamMessageDto[];
  readonly edges: readonly DaemonAgentAuxEdgeDto[];
}

export interface DaemonAgentAuxCodexGoalDto {
  readonly threadId: string;
  readonly goalId: string;
  readonly objective: string;
  readonly status:
    | "active"
    | "paused"
    | "blocked"
    | "usage_limited"
    | "budget_limited"
    | "complete";
  readonly tokenBudget: number | null;
  readonly tokensUsed: number;
  readonly timeUsedSeconds: number;
  readonly createdAtMs: number;
  readonly updatedAtMs: number;
}

export interface DaemonAgentAuxCodexSpawnedThreadDto {
  readonly threadId: string;
  readonly parentThreadId: string;
  readonly status: string;
  readonly title: string;
  readonly nickname: string;
  readonly role: string;
  readonly model: string;
  readonly reasoningEffort: string;
  readonly cwd: string;
  readonly updatedAtMs: number;
}

export interface DaemonAgentAuxCodexSnapshotDto {
  readonly goals: readonly DaemonAgentAuxCodexGoalDto[];
  readonly spawnedThreads: readonly DaemonAgentAuxCodexSpawnedThreadDto[];
}

export interface DaemonAgentAuxTaskItemDto {
  readonly id: string;
  readonly subject: string;
  readonly description: string;
  readonly activeForm?: string;
  readonly status: "pending" | "in_progress" | "completed" | "blocked";
  readonly owner: string;
  readonly blockedBy: readonly string[];
  readonly blocks: readonly string[];
  readonly source: "claude-tasks" | "codex-goals";
  readonly progressLabel?: string;
}

export interface DaemonAgentAuxInspectResponse {
  readonly ok: boolean;
  readonly active: boolean;
  readonly hasLiveWork: boolean;
  readonly kind: DaemonAgentAuxKind | null;
  readonly title: string;
  readonly activationKey: string | null;
  readonly etag?: string;
  readonly unchanged?: boolean;
  readonly swarm?: DaemonAgentAuxSwarmSnapshotDto;
  readonly agySubagents?: readonly DaemonAgentAuxNativeSubagentDto[];
  readonly claudeTeam?: DaemonAgentAuxClaudeTeamSnapshotDto;
  readonly codex?: DaemonAgentAuxCodexSnapshotDto;
  readonly tasks?: readonly DaemonAgentAuxTaskItemDto[];
  readonly updatedAt: number;
}

export interface InspectAgentAuxParams {
  readonly provider?: string | null;
  readonly sessionId?: string | null;
  readonly cwd?: string | null;
  readonly etag?: string | null;
  readonly signal?: AbortSignal;
}

export interface SubscribeAgentAuxEventsOptions {
  readonly signal?: AbortSignal;
  readonly onOpen?: () => void;
  readonly onError?: (error: unknown) => void;
}

export function createSystemClient(transport: DaemonTransportLike) {
  const fetchDiagnosticsServices = (
    forceOrOptions: boolean | DaemonDiagnosticsQueryOptions = false,
  ): Promise<DaemonDiagnosticsServicesResponse> => {
    const opts: DaemonDiagnosticsQueryOptions =
      typeof forceOrOptions === "boolean" ? { force: forceOrOptions } : forceOrOptions;
    const params = new URLSearchParams();
    if (opts.force) {
      params.set("force", "1");
    }
    const providers = normalizeProviderQueryList(opts.providers);
    if (providers) {
      params.set("providers", providers);
    }
    if (opts.includeAll) {
      params.set("includeAll", "1");
    }
    const query = params.toString();
    return transport.requestJson<DaemonDiagnosticsServicesResponse>(
      query.length > 0 ? `/v1/diagnostics/services?${query}` : "/v1/diagnostics/services",
    );
  };

  const refreshDiagnosticsServices = async (
    options: Omit<DaemonDiagnosticsQueryOptions, "force"> = {},
  ): Promise<DaemonDiagnosticsServicesResponse> => {
    const params = new URLSearchParams();
    const providers = normalizeProviderQueryList(options.providers);
    if (providers) {
      params.set("providers", providers);
    }
    if (options.includeAll) {
      params.set("includeAll", "1");
    }
    const query = params.toString();
    const path = query.length > 0 ? `/v1/diagnostics/refresh?${query}` : "/v1/diagnostics/refresh";
    try {
      return await transport.requestJson<DaemonDiagnosticsServicesResponse>(path, {
        method: "POST",
      });
    } catch (error) {
      if (error instanceof PrismuxDaemonError && (error.status === 404 || error.status === 405)) {
        return fetchDiagnosticsServices({ ...options, force: true });
      }
      throw error;
    }
  };

  return {
    fetchDiagnosticsServices,
    refreshDiagnosticsServices,

    runDiagnostics(
      options: DaemonDiagnosticsQueryOptions = {},
    ): Promise<DaemonDiagnosticsServicesResponse> {
      if (options.force) {
        return refreshDiagnosticsServices({
          providers: options.providers,
          includeAll: options.includeAll,
        });
      }
      return fetchDiagnosticsServices(options);
    },

    getProviderProbes(
      options: DaemonProviderProbesQueryOptions = {},
    ): Promise<DaemonProviderProbesResponse> {
      const params = new URLSearchParams();
      if (options.refresh) {
        params.set("refresh", "1");
      }
      const providers = normalizeProviderQueryList(options.providers);
      if (providers) {
        params.set("providers", providers);
      }
      if (options.includeAll) {
        params.set("includeAll", "1");
      }
      const query = params.toString();
      return transport.requestJson<DaemonProviderProbesResponse>(
        query.length > 0 ? `/v1/providers/probe?${query}` : "/v1/providers/probe",
      );
    },

    fetchSystemPorts(workspace?: string): Promise<DaemonSystemPortsResponse> {
      const trimmed = workspace?.trim();
      const suffix = trimmed ? `?workspace=${encodeURIComponent(trimmed)}` : "";
      return transport.requestJson<DaemonSystemPortsResponse>(`/v1/system/ports${suffix}`);
    },

    killSystemPort(pid: number): Promise<DaemonKillSystemPortResponse> {
      return transport.requestJson<DaemonKillSystemPortResponse>("/v1/system/ports/kill", {
        method: "POST",
        body: JSON.stringify({ pid }),
      });
    },

    fetchSystemResources(forceRefresh = false): Promise<DaemonSystemResourcesResponse> {
      const suffix = forceRefresh ? "?refresh=1" : "";
      return transport.requestJson<DaemonSystemResourcesResponse>(`/v1/system/resources${suffix}`);
    },

    getStorageInventory(refresh = false): Promise<DaemonStorageInventoryResponse> {
      const suffix = refresh ? "?refresh=1" : "";
      return transport.requestJson<DaemonStorageInventoryResponse>(`/v1/system/storage${suffix}`);
    },

    cleanStorage(payload: DaemonStorageCleanRequest): Promise<DaemonStorageCleanResponse> {
      return transport.requestJson<DaemonStorageCleanResponse>("/v1/system/storage/clean", {
        method: "POST",
        body: JSON.stringify(payload),
      });
    },

    getStorageAutoCleanupConfig(): Promise<{
      readonly ok: boolean;
      readonly config: DaemonStorageAutoCleanupConfigDto;
    }> {
      return transport.requestJson("/v1/system/storage/auto-cleanup");
    },

    updateStorageAutoCleanupConfig(
      patch: Partial<DaemonStorageAutoCleanupConfigDto>,
    ): Promise<{ readonly ok: boolean; readonly config: DaemonStorageAutoCleanupConfigDto }> {
      return transport.requestJson("/v1/system/storage/auto-cleanup", {
        method: "PUT",
        body: JSON.stringify(patch),
      });
    },

    runStorageAutoCleanupNow(): Promise<DaemonStorageAutoCleanupRunResponse> {
      return transport.requestJson<DaemonStorageAutoCleanupRunResponse>(
        "/v1/system/storage/auto-cleanup/run",
        {
          method: "POST",
          body: JSON.stringify({}),
        },
      );
    },

    killStalePty(sessionId: string): Promise<DaemonKillStalePtyResponse> {
      return transport.requestJson<DaemonKillStalePtyResponse>("/v1/system/pty/kill", {
        method: "POST",
        body: JSON.stringify({ sessionId }),
      });
    },

    getPluginCatalog(): Promise<DaemonPluginCatalogResponse> {
      return transport.requestJson<DaemonPluginCatalogResponse>("/v1/plugins/catalog");
    },

    getInstalledPlugins(): Promise<DaemonInstalledPluginsResponse> {
      return transport.requestJson<DaemonInstalledPluginsResponse>("/v1/plugins/installed");
    },

    installPlugin<T = Record<string, unknown>>(payload: Record<string, unknown>): Promise<T> {
      return transport.requestJson<T>("/v1/plugins/install", {
        method: "POST",
        body: JSON.stringify(payload),
      });
    },

    togglePlugin<T = Record<string, unknown>>(payload: {
      pluginId: string;
      enabled: boolean;
    }): Promise<T> {
      return transport.requestJson<T>("/v1/plugins/toggle", {
        method: "POST",
        body: JSON.stringify(payload),
      });
    },

    uninstallPlugin<T = Record<string, unknown>>(payload: { pluginId: string }): Promise<T> {
      return transport.requestJson<T>("/v1/plugins/uninstall", {
        method: "POST",
        body: JSON.stringify(payload),
      });
    },

    inspectAgentAux(params: InspectAgentAuxParams): Promise<DaemonAgentAuxInspectResponse> {
      const query = new URLSearchParams();
      if (params.provider && params.provider.trim().length > 0) {
        query.set("provider", params.provider.trim());
      }
      if (params.sessionId && params.sessionId.trim().length > 0) {
        query.set("sessionId", params.sessionId.trim());
      }
      if (params.cwd && params.cwd.trim().length > 0) {
        query.set("cwd", params.cwd.trim());
      }
      if (params.etag && params.etag.trim().length > 0) {
        query.set("etag", params.etag.trim());
      }
      const qs = query.toString();
      return transport.requestJson<DaemonAgentAuxInspectResponse>(
        `/v1/agent-aux/inspect${qs ? `?${qs}` : ""}`,
        {
          method: "GET",
          ...(params.signal ? { signal: params.signal } : {}),
        },
      );
    },

    subscribeAgentAuxEvents(
      params: Omit<InspectAgentAuxParams, "etag" | "signal">,
      onSnapshot: (snapshot: DaemonAgentAuxInspectResponse) => void,
      options: SubscribeAgentAuxEventsOptions = {},
    ): () => void {
      let disposed = false;
      let activeAbort: AbortController | null = null;

      const cleanup = () => {
        if (disposed) return;
        disposed = true;
        options.signal?.removeEventListener("abort", cleanup);
        activeAbort?.abort();
        activeAbort = null;
      };

      if (options.signal) {
        if (options.signal.aborted) {
          disposed = true;
          return cleanup;
        }
        options.signal.addEventListener("abort", cleanup, { once: true });
      }

      const run = async () => {
        if (disposed) return;
        let info = await transport.getConnectionInfo(false);
        if (!info.ready || !info.baseUrl) {
          info = await transport.getConnectionInfo(true);
        }
        if (disposed) return;

        if (!info.ready || !info.baseUrl) {
          options.onError?.(
            new PrismuxDaemonError("Prismux Daemon is unavailable for agent-aux SSE stream.", {
              status: 503,
              code: "DAEMON_UNAVAILABLE",
            }),
          );
          return;
        }

        const query = new URLSearchParams();
        if (params.provider && params.provider.trim().length > 0) {
          query.set("provider", params.provider.trim());
        }
        if (params.sessionId && params.sessionId.trim().length > 0) {
          query.set("sessionId", params.sessionId.trim());
        }
        if (params.cwd && params.cwd.trim().length > 0) {
          query.set("cwd", params.cwd.trim());
        }
        if (info.token) {
          query.set("token", info.token);
        }

        const controller = new AbortController();
        activeAbort = controller;
        const url = `${info.baseUrl}/v1/agent-aux/events?${query.toString()}`;

        try {
          const response = await fetch(url, {
            method: "GET",
            headers: new Headers({ Accept: "text/event-stream" }),
            cache: "no-store",
            signal: controller.signal,
          });
          if (!response.ok || !response.body) {
            throw new PrismuxDaemonError(
              `AgentAux SSE stream failed (${response.status} ${response.statusText})`,
              { status: response.status, code: `HTTP_${response.status}` },
            );
          }

          options.onOpen?.();

          const reader = response.body.getReader();
          const decoder = new TextDecoder();
          let buffer = "";

          for (;;) {
            if (disposed) break;
            const { done, value } = await reader.read();
            if (done) break;
            buffer += decoder.decode(value, { stream: true });
            for (;;) {
              const match = /\r?\n\r?\n/.exec(buffer);
              if (!match || match.index === undefined) break;
              const block = buffer.slice(0, match.index);
              buffer = buffer.slice(match.index + match[0].length);
              const parsedBlock = parseSseEventBlock(block);
              if (!parsedBlock) continue;
              try {
                const parsed = JSON.parse(parsedBlock.rawData) as DaemonAgentAuxInspectResponse;
                if (parsed && typeof parsed === "object" && "ok" in parsed) {
                  onSnapshot(parsed);
                }
              } catch {
                // Skip malformed SSE payloads.
              }
            }
          }
          if (!disposed) {
            options.onError?.(new Error("AgentAux SSE stream closed"));
          }
        } catch (error) {
          if (!disposed) {
            options.onError?.(error);
          }
        }
      };

      void run();
      return cleanup;
    },
  };
}
