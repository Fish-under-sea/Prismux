import type {
  ChiefDreamMode,
  ChiefDreamPolicy,
  ChiefDreamRunAction,
  ChiefDreamRunReport,
  ChiefMemoryNoiseCategory,
  ChiefSessionArchiveReason,
  ChiefSessionDetail,
  ChiefSessionPolicy,
  ChiefSessionRoutingMode,
  ChiefSessionSource,
  ChiefSessionStatus,
  ChiefSessionStorageSummary,
  ChiefSessionSummary,
  ChiefSessionSweepResult,
  ChiefSessionTurn,
} from "@prismux/protocol";

import { normalizeBaseUrl, type DaemonTransportLike } from "./transport";

export interface DaemonChiefSlotDto {
  threadId: string;
  provider: string;
  activeProvider?: string;
  secretaryName?: string;
  avatarRevision?: string | null;
  serverEnvironmentId?: string;
  serverProjectId?: string;
  serverThreadId?: string;
  agentsMdPath?: string;
  workspacePath?: string;
  model?: string;
  reasoningEffort?: string;
  defaultEffort?: string;
  qqGroupFallbackProvider?: string;
  qqGroupFallbackModel?: string;
  status?: string;
  updatedAt?: number;
  [key: string]: unknown;
}

export interface DaemonChiefStatusResponse {
  ok: boolean;
  slot: DaemonChiefSlotDto;
  secretaryName?: string;
  avatarRevision?: string | null;
  agentsMdPath?: string;
  dialMode: "agent" | "oracle" | "review";
  availableProviders?: string[];
  availableDialModes?: Array<"agent" | "oracle" | "review">;
  coreConnected?: boolean;
  t3Connected?: boolean;
}

export interface DaemonChiefProfileUpdateResponse {
  ok: boolean;
  slot: DaemonChiefSlotDto;
  secretaryName: string;
  avatarRevision?: string | null;
  agentsMdPath: string;
}

export interface DaemonChiefAvatarUploadResponse {
  ok: boolean;
  avatarRevision: string;
  meta?: {
    revision: string;
    sha256: string;
    bytes: number;
    contentType: string;
    width?: number;
    height?: number;
    updatedAt: number;
  };
  slot?: DaemonChiefSlotDto;
}

export interface DaemonChiefAvatarDeleteResponse {
  ok: boolean;
  removed?: boolean;
  avatarRevision: null;
  slot?: DaemonChiefSlotDto;
}

export interface DaemonChiefAgentsMdResponse {
  ok: boolean;
  path: string;
  content: string;
  secretaryName: string;
  updatedAt: number;
  exists: boolean;
  isDefaultTemplate?: boolean;
}

export type DaemonChiefSessionSource = ChiefSessionSource;
export type DaemonChiefSessionRoutingMode = ChiefSessionRoutingMode;
export type DaemonChiefSessionStatus = ChiefSessionStatus;
export type DaemonChiefSessionArchiveReason = ChiefSessionArchiveReason;
export type DaemonChiefDreamMode = ChiefDreamMode;
export type DaemonChiefMemoryNoiseCategory = ChiefMemoryNoiseCategory;
export type DaemonChiefDreamPolicyDto = ChiefDreamPolicy;
export type DaemonChiefDreamRunActionDto = ChiefDreamRunAction;
export type DaemonChiefDreamRunReportDto = ChiefDreamRunReport;
export type DaemonChiefSessionTurnDto = ChiefSessionTurn;
export type DaemonChiefSessionSummaryDto = ChiefSessionSummary;
export type DaemonChiefSessionDetailDto = ChiefSessionDetail;
export type DaemonChiefSessionPolicyDto = ChiefSessionPolicy;
export type DaemonChiefSessionSweepResultDto = ChiefSessionSweepResult;
export type DaemonChiefSessionStorageSummaryDto = ChiefSessionStorageSummary;

export interface DaemonChiefDreamStatusResponse {
  ok: boolean;
  policy: DaemonChiefDreamPolicyDto;
  running: boolean;
  lastRunAt: number | null;
  lastReport: DaemonChiefDreamRunReportDto | null;
  history: DaemonChiefDreamRunReportDto[];
  lastSecretaryActivityAt: number | null;
  nextScheduledHint: string;
}

export interface DaemonChiefDreamMutateResponse {
  ok: boolean;
  policy?: DaemonChiefDreamPolicyDto;
  report?: DaemonChiefDreamRunReportDto;
  status?: DaemonChiefDreamStatusResponse;
}

export interface DaemonChiefSessionListResponse {
  ok: boolean;
  sessions: DaemonChiefSessionSummaryDto[];
  storage: DaemonChiefSessionStorageSummaryDto;
  policy: DaemonChiefSessionPolicyDto;
}

export interface DaemonChiefSessionDetailResponse {
  ok: boolean;
  session: DaemonChiefSessionDetailDto;
}

export interface DaemonChiefSessionMutateResponse {
  ok: boolean;
  session?: DaemonChiefSessionSummaryDto;
  policy?: DaemonChiefSessionPolicyDto;
  sweep?: DaemonChiefSessionSweepResultDto;
  deletedCount?: number;
  freedTokens?: number;
  freedBytes?: number;
  storage?: DaemonChiefSessionStorageSummaryDto;
}

export function createChiefClient(transport: DaemonTransportLike) {
  return {
    getChief(): Promise<DaemonChiefStatusResponse> {
      return transport.requestJson<DaemonChiefStatusResponse>("/v1/chief");
    },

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
      return transport.requestJson<DaemonChiefStatusResponse>("/v1/chief/switch", {
        method: "POST",
        body: JSON.stringify(payload),
      });
    },

    updateChiefProfile(payload: {
      secretaryName: string;
    }): Promise<DaemonChiefProfileUpdateResponse> {
      return transport.requestJson<DaemonChiefProfileUpdateResponse>("/v1/chief/profile", {
        method: "PUT",
        body: JSON.stringify(payload),
      });
    },

    buildChiefAvatarUrl(revision?: string | null): string | null {
      const cleanRev = typeof revision === "string" ? revision.trim() : "";
      if (!cleanRev) {
        return null;
      }
      const cached = transport.getCachedConnectionInfo();
      const base = cached.baseUrl ? normalizeBaseUrl(cached.baseUrl) : "";
      if (!base) {
        return null;
      }
      const params = new URLSearchParams();
      params.set("v", cleanRev);
      if (cached.token) {
        params.set("token", cached.token);
      }
      return `${base}/v1/chief/avatar?${params.toString()}`;
    },

    buildQqAvatarUrl(type: "group" | "user", id?: string | null): string | null {
      const cleanId = typeof id === "string" ? id.trim() : "";
      if (!/^\d{5,15}$/.test(cleanId)) {
        return null;
      }
      const cached = transport.getCachedConnectionInfo();
      const base = cached.baseUrl ? normalizeBaseUrl(cached.baseUrl) : "";
      if (!base) {
        return null;
      }
      const params = new URLSearchParams();
      params.set("type", type);
      params.set("id", cleanId);
      if (cached.token) {
        params.set("token", cached.token);
      }
      return `${base}/v1/plugins/runtime/qq/avatar?${params.toString()}`;
    },

    uploadChiefAvatar(payload: { imageBase64: string }): Promise<DaemonChiefAvatarUploadResponse> {
      return transport.requestJson<DaemonChiefAvatarUploadResponse>("/v1/chief/avatar", {
        method: "PUT",
        body: JSON.stringify(payload),
      });
    },

    deleteChiefAvatar(): Promise<DaemonChiefAvatarDeleteResponse> {
      return transport.requestJson<DaemonChiefAvatarDeleteResponse>("/v1/chief/avatar", {
        method: "DELETE",
      });
    },

    getChiefAgentsMd(): Promise<DaemonChiefAgentsMdResponse> {
      return transport.requestJson<DaemonChiefAgentsMdResponse>("/v1/chief/agents-md");
    },

    saveChiefAgentsMd(payload: {
      content?: string;
      reset?: boolean;
    }): Promise<DaemonChiefAgentsMdResponse> {
      return transport.requestJson<DaemonChiefAgentsMdResponse>("/v1/chief/agents-md", {
        method: "PUT",
        body: JSON.stringify(payload),
      });
    },
  };
}
