import type { MemoryKind, MemoryRetrievalMode, SyncOperationChannel } from "@prismux/protocol";

import type { DaemonTransportLike } from "./transport";

export interface DaemonMemoryStatsResponse {
  ok: boolean;
  callerScope: string;
  totalEntries: number;
  vectorSearchEnabled: boolean;
  retrievalMode?: MemoryRetrievalMode;
  sqliteVecLoaded?: boolean;
  byNamespace: Record<string, number>;
  byKind: Record<string, number>;
  latestUpdatedAt: number | null;
  dbSizeBytes?: number | null;
  dbPath?: string;
}

export type DaemonMemoryKind = MemoryKind;

export interface DaemonMemorySearchItemDto {
  id: string;
  namespace: string;
  kind: DaemonMemoryKind | string;
  title?: string;
  content: string;
  tags?: string[];
  sourceRef?: string | null;
  importance?: number;
  score?: number;
  createdAt?: number;
  updatedAt?: number;
  [key: string]: unknown;
}

export interface DaemonMemorySearchResponse {
  ok: boolean;
  callerScope?: string;
  query?: string;
  hits?: DaemonMemorySearchItemDto[];
  results: DaemonMemorySearchItemDto[];
  items?: DaemonMemorySearchItemDto[];
  total?: number;
  totalCandidates?: number;
  degradedToFtsOnly?: boolean;
}

export interface DaemonMemoryUpsertRequest {
  id?: string;
  namespace: string;
  kind: DaemonMemoryKind;
  title: string;
  content: string;
  tags?: string[];
  sourceRef?: string | null;
  dedupeBySourceRef?: boolean;
  importance?: number;
  machineId?: string;
  callerScope?: string;
}

export interface DaemonMemoryUpsertResponse {
  ok: boolean;
  entry?: DaemonMemorySearchItemDto;
  id?: string;
  [key: string]: unknown;
}

export interface DaemonMemoryDeleteResponse {
  ok: boolean;
  deleted?: boolean;
  id?: string;
  deletedAt?: number;
  [key: string]: unknown;
}

export interface DaemonSyncStatusResponse {
  ok: boolean;
  status: Record<string, unknown>;
  syncMatrix: Record<string, { upload: boolean; download: boolean }>;
  vaultPaths?: Record<string, unknown>;
  channels: {
    webdav: (Record<string, unknown> & { enabled?: boolean; hasSecret?: boolean }) | null;
    s3: (Record<string, unknown> & { enabled?: boolean; hasSecret?: boolean }) | null;
    github: (Record<string, unknown> & { enabled?: boolean; hasSecret?: boolean }) | null;
  };
  hasPassphrase?: boolean;
  configPath?: string;
}

export interface DaemonSyncTriggerRequest {
  channels?: SyncOperationChannel[];
  direction?: "both" | "upload" | "download";
  force?: boolean;
  [key: string]: unknown;
}

export interface DaemonSyncChannelResultDto {
  channel: string;
  ok: boolean;
  latencyMs?: number | null;
  message?: string;
  error?: string;
  uploaded?: number;
  downloaded?: number;
  [key: string]: unknown;
}

export interface DaemonSyncNowResponse {
  ok: boolean;
  syncedAt?: number;
  timestamp?: number;
  uploaded?: number;
  downloaded?: number;
  channels?: DaemonSyncChannelResultDto[] | Record<string, unknown>;
  results?: DaemonSyncChannelResultDto[] | Record<string, unknown>;
  error?: string;
  message?: string;
  [key: string]: unknown;
}

export interface DaemonSyncTestRequest {
  channels?: SyncOperationChannel[];
  [key: string]: unknown;
}

export interface DaemonSyncTestResponse {
  ok: boolean;
  testedAt?: number;
  timestamp?: number;
  channels?: DaemonSyncChannelResultDto[] | Record<string, unknown>;
  results?: DaemonSyncChannelResultDto[] | Record<string, unknown>;
  error?: string;
  message?: string;
  [key: string]: unknown;
}

export function createMemoryClient(transport: DaemonTransportLike) {
  return {
    getMemoryStats(): Promise<DaemonMemoryStatsResponse> {
      return transport.requestJson<DaemonMemoryStatsResponse>("/v1/memory/stats");
    },

    async searchMemory(payload: {
      query: string;
      limit?: number;
      namespace?: string;
      namespaces?: string[];
      kinds?: string[];
      callerScope?: string;
    }): Promise<DaemonMemorySearchResponse> {
      const normalizedNamespaces =
        Array.isArray(payload.namespaces) && payload.namespaces.length > 0
          ? payload.namespaces.map((ns) => ns.trim()).filter((ns) => ns.length > 0)
          : typeof payload.namespace === "string" && payload.namespace.trim().length > 0
            ? [payload.namespace.trim()]
            : undefined;
      const body: Record<string, unknown> = {
        query: payload.query,
        ...(payload.limit !== undefined ? { limit: payload.limit } : {}),
        ...(normalizedNamespaces && normalizedNamespaces.length > 0
          ? { namespaces: normalizedNamespaces }
          : {}),
        ...(Array.isArray(payload.kinds) && payload.kinds.length > 0
          ? { kinds: payload.kinds }
          : {}),
        ...(payload.callerScope ? { callerScope: payload.callerScope } : {}),
      };
      const raw = await transport.requestJson<DaemonMemorySearchResponse>("/v1/memory/search", {
        method: "POST",
        body: JSON.stringify(body),
      });
      const list = Array.isArray(raw?.hits)
        ? raw.hits
        : Array.isArray(raw?.results)
          ? raw.results
          : Array.isArray(raw?.items)
            ? raw.items
            : [];
      return {
        ...raw,
        hits: list,
        results: list,
        items: list,
        total: typeof raw?.total === "number" ? raw.total : list.length,
      };
    },

    upsertMemory(payload: DaemonMemoryUpsertRequest): Promise<DaemonMemoryUpsertResponse> {
      return transport.requestJson<DaemonMemoryUpsertResponse>("/v1/memory/upsert", {
        method: "POST",
        body: JSON.stringify(payload),
      });
    },

    deleteMemory(id: string): Promise<DaemonMemoryDeleteResponse> {
      return transport.requestJson<DaemonMemoryDeleteResponse>(
        `/v1/memory/entries/${encodeURIComponent(id.trim())}`,
        {
          method: "DELETE",
        },
      );
    },

    getSyncStatus(): Promise<DaemonSyncStatusResponse> {
      return transport.requestJson<DaemonSyncStatusResponse>("/v1/sync/status");
    },

    updateSyncConfig(payload: Record<string, unknown>): Promise<DaemonSyncStatusResponse> {
      return transport.requestJson<DaemonSyncStatusResponse>("/v1/sync/config", {
        method: "PUT",
        body: JSON.stringify(payload),
      });
    },

    triggerSyncNow(payload?: DaemonSyncTriggerRequest): Promise<DaemonSyncNowResponse> {
      return transport.requestJson<DaemonSyncNowResponse>("/v1/sync/now", {
        method: "POST",
        body: JSON.stringify(payload ?? {}),
      });
    },

    testSyncConnection(payload?: DaemonSyncTestRequest): Promise<DaemonSyncTestResponse> {
      return transport.requestJson<DaemonSyncTestResponse>("/v1/sync/test", {
        method: "POST",
        body: JSON.stringify(payload ?? {}),
      });
    },
  };
}
