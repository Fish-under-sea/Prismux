import type { UpdateChannel, UpdatePackageKind } from "@prismux/protocol";

import { parseSseEventBlock, PrismuxDaemonError, type DaemonTransportLike } from "./transport";

export type DaemonUpdateChannel = UpdateChannel;
export type DaemonUpdatePackageKind = UpdatePackageKind;

export interface DaemonUpdateSplitPartDto {
  name: string;
  url: string;
  size?: number;
}

export interface DaemonUpdateAssetDto {
  name: string;
  kind: DaemonUpdatePackageKind | string;
  downloadUrl?: string;
  effectiveUrl: string;
  sizeBytes?: number | null;
  totalBytes?: number | null;
  sha256?: string | null;
  expectedSha256?: string | null;
  sha256Url?: string;
  sha256SourceUrl?: string;
  expectedExeName?: string;
  parts?: DaemonUpdateSplitPartDto[];
  source: "github" | "gitee" | string;
  [key: string]: unknown;
}

export interface DaemonUpdateDownloadProgressDto {
  stage?: "idle" | "downloading" | "extracting" | "verifying" | "ready" | "error" | string;
  phase?: string;
  percent?: number | null;
  bytesDownloaded?: number;
  totalBytes?: number | null;
  currentPart?: number;
  totalParts?: number;
  partName?: string;
  message?: string;
  updatedAt?: number;
  [key: string]: unknown;
}

export interface DaemonUpdateDownloadResultDto {
  downloadedAt?: number;
  version?: string;
  assetName?: string;
  filePath: string;
  bytesDownloaded?: number;
  totalBytes?: number | null;
  resumedFromBytes?: number;
  sha256: string;
  verified?: boolean;
  sourceUsed?: "github" | "gitee" | string;
  usedFallbackSource?: boolean;
  downloadUrl?: string;
  [key: string]: unknown;
}

export interface DaemonUpdaterStatusResponse {
  ok?: boolean;
  currentVersion?: string;
  portableMode?: boolean;
  policy?: Record<string, unknown>;
  route?: Record<string, unknown>;
  checking?: boolean;
  downloading?: boolean;
  installState?: string;
  progress?: DaemonUpdateDownloadProgressDto | null;
  downloadedFilePath?: string | null;
  downloadedSha256?: string | null;
  lastCheck?: Record<string, unknown> | null;
  lastDownload?: DaemonUpdateDownloadResultDto | null;
  lastProbe?: Record<string, unknown> | null;
  lastError?: string | null;
  autoCheckEnabled?: boolean;
  nextAutoCheckAt?: number | null;
  [key: string]: unknown;
}

export interface DaemonUpdaterDownloadRequest {
  kind?: DaemonUpdatePackageKind;
  destDir?: string;
  sourceOverride?: "github" | "gitee";
  assetName?: string;
  [key: string]: unknown;
}

export interface DaemonUpdaterEvent {
  event: string;
  id?: string;
  data: unknown;
  rawData: string;
  receivedAt: number;
}

export interface DaemonUpdaterEventsOptions {
  onError?: (error: unknown) => void;
  onOpen?: () => void;
  reconnectDelayMs?: number;
  maxReconnectDelayMs?: number;
  maxReconnectAttempts?: number;
  signal?: AbortSignal;
}

export type DaemonCliInstallMethod = "npm-global" | "native-self-update" | "unsupported";

export interface DaemonCliUpdateItemDto {
  provider: string;
  canonicalProvider: string | null;
  command: string | null;
  packageName: string | null;
  installed: boolean;
  installedPath: string | null;
  currentVersion: string | null;
  rawVersion: string | null;
  latestVersion: string | null;
  hasUpdate: boolean;
  updateSupported: boolean;
  installMethod: DaemonCliInstallMethod;
  registryUsed: string | null;
  checkedAt: number;
  cached: boolean;
  error?: string;
}

export interface DaemonCliUpdatesCheckResponse {
  ok: true;
  checkedAt: number;
  cached: boolean;
  items: DaemonCliUpdateItemDto[];
  item?: DaemonCliUpdateItemDto;
}

export interface DaemonCliUpdateInstallResponse {
  ok: true;
  provider: string;
  packageName: string | null;
  method: Exclude<DaemonCliInstallMethod, "unsupported">;
  previousVersion: string | null;
  newVersion: string | null;
  latestVersion: string | null;
  registryUsed: string | null;
  durationMs: number;
  item: DaemonCliUpdateItemDto;
  message: string;
}

export type DaemonOfficialQuotaWindowKind = "weekly" | "5h" | "other";

export interface DaemonOfficialQuotaWindowDto {
  id: string;
  group: string;
  groupId: string;
  window: DaemonOfficialQuotaWindowKind;
  shortLabel: string;
  detailLabel: string;
  remainingPercent: number;
  usedPercent: number;
  resetAtIso: string | null;
  resetAtMs: number | null;
  rawGroup?: string;
  rawWindow?: string;
}

export type DaemonOfficialQuotaProviderStatus =
  | "ok"
  | "not_installed"
  | "unauthenticated"
  | "timeout"
  | "error";

export interface DaemonOfficialQuotaProviderDto {
  id: "antigravity" | string;
  providerId: string;
  displayName: string;
  source: "official-cli" | string;
  command: string;
  status: DaemonOfficialQuotaProviderStatus;
  available: boolean;
  executablePath: string | null;
  windows: DaemonOfficialQuotaWindowDto[];
  remainingCredits: number | null;
  fetchedAt: number;
  fetchedAtIso: string;
  error: string | null;
}

export interface DaemonOfficialQuotaSummaryResponse {
  ok: true;
  cached: boolean;
  cacheTtlMs: number;
  fetchedAt: number;
  fetchedAtIso: string;
  providers: DaemonOfficialQuotaProviderDto[];
  antigravity: DaemonOfficialQuotaProviderDto;
}

export function createUpdaterClient(transport: DaemonTransportLike) {
  const fetchUpdaterStatus = (): Promise<DaemonUpdaterStatusResponse> =>
    transport.requestJson<DaemonUpdaterStatusResponse>("/v1/updater/status");

  return {
    fetchUpdaterStatus,

    getUpdaterStatus(): Promise<DaemonUpdaterStatusResponse> {
      return fetchUpdaterStatus();
    },

    probeUpdaterSources<T = Record<string, unknown>>(): Promise<T> {
      return transport.requestJson<T>("/v1/updater/probe", {
        method: "POST",
      });
    },

    checkForUpdates<T = Record<string, unknown>>(payload?: Record<string, unknown>): Promise<T> {
      return transport.requestJson<T>("/v1/updater/check", {
        method: "POST",
        body: JSON.stringify(payload ?? {}),
      });
    },

    downloadUpdate(payload?: DaemonUpdaterDownloadRequest): Promise<DaemonUpdateDownloadResultDto> {
      return transport.requestJson<DaemonUpdateDownloadResultDto>("/v1/updater/download", {
        method: "POST",
        body: JSON.stringify(payload ?? {}),
      });
    },

    updateUpdaterPolicy<T = Record<string, unknown>>(payload: Record<string, unknown>): Promise<T> {
      return transport.requestJson<T>("/v1/updater/policy", {
        method: "POST",
        body: JSON.stringify(payload),
      });
    },

    checkCliUpdates(
      options: { force?: boolean; provider?: string } = {},
    ): Promise<DaemonCliUpdatesCheckResponse> {
      const params = new URLSearchParams();
      if (options.force) {
        params.set("force", "1");
      }
      const provider = options.provider?.trim();
      if (provider) {
        params.set("provider", provider);
      }
      const query = params.toString();
      return transport.requestJson<DaemonCliUpdatesCheckResponse>(
        query.length > 0 ? `/v1/cli-updates/check?${query}` : "/v1/cli-updates/check",
      );
    },

    installCliUpdate(provider: string): Promise<DaemonCliUpdateInstallResponse> {
      return transport.requestJson<DaemonCliUpdateInstallResponse>("/v1/cli-updates/install", {
        method: "POST",
        body: JSON.stringify({ provider }),
      });
    },

    fetchQuotaSummary(force = false): Promise<DaemonOfficialQuotaSummaryResponse> {
      const suffix = force ? "?force=1" : "";
      return transport.requestJson<DaemonOfficialQuotaSummaryResponse>(
        `/v1/quota/summary${suffix}`,
      );
    },

    subscribeUpdaterEvents(
      onEvent: (event: DaemonUpdaterEvent) => void,
      options: DaemonUpdaterEventsOptions = {},
    ): () => void {
      const initialDelay = Math.max(250, options.reconnectDelayMs ?? 1500);
      const maxDelay = Math.max(initialDelay, options.maxReconnectDelayMs ?? 15_000);
      const maxAttempts = options.maxReconnectAttempts ?? Number.POSITIVE_INFINITY;

      let disposed = false;
      let attempt = 0;
      let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
      let activeAbort: AbortController | null = null;

      const cleanup = () => {
        if (disposed) return;
        disposed = true;
        options.signal?.removeEventListener("abort", cleanup);
        if (reconnectTimer !== null) {
          clearTimeout(reconnectTimer);
          reconnectTimer = null;
        }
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

      const emitSseBlock = (block: string) => {
        const parsedBlock = parseSseEventBlock(block);
        if (!parsedBlock) {
          return;
        }
        let parsed: unknown = parsedBlock.rawData;
        try {
          parsed = JSON.parse(parsedBlock.rawData);
        } catch {
          // Plain-text SSE payload is delivered as raw string.
        }
        onEvent({
          event: parsedBlock.event,
          ...(parsedBlock.id !== undefined ? { id: parsedBlock.id } : {}),
          data: parsed,
          rawData: parsedBlock.rawData,
          receivedAt: Date.now(),
        });
      };

      const scheduleReconnect = () => {
        if (disposed || attempt >= maxAttempts) {
          return;
        }
        const delay = Math.min(maxDelay, Math.round(initialDelay * 2 ** Math.min(attempt, 5)));
        attempt += 1;
        reconnectTimer = setTimeout(() => {
          reconnectTimer = null;
          void connect();
        }, delay);
      };

      const connect = async () => {
        if (disposed) return;

        let info = await transport.getConnectionInfo(false);
        if (!info.ready || !info.baseUrl) {
          info = await transport.getConnectionInfo(true);
        }
        if (disposed) return;

        if (!info.ready || !info.baseUrl) {
          options.onError?.(
            new PrismuxDaemonError("Prismux Daemon is unavailable for updater SSE stream.", {
              status: 503,
              code: "DAEMON_UNAVAILABLE",
            }),
          );
          scheduleReconnect();
          return;
        }

        const controller = new AbortController();
        activeAbort = controller;

        const tokenQuery = info.token ? `?token=${encodeURIComponent(info.token)}` : "";
        const url = `${info.baseUrl}/v1/updater/events${tokenQuery}`;
        // Keep only CORS-safelisted Accept header + `cache: "no-store"` so Electron's custom origin avoids preflight.
        const headers = new Headers({
          Accept: "text/event-stream",
        });

        try {
          const response = await fetch(url, {
            method: "GET",
            headers,
            cache: "no-store",
            signal: controller.signal,
          });
          if (!response.ok || !response.body) {
            throw new PrismuxDaemonError(
              `Updater SSE stream failed (${response.status} ${response.statusText})`,
              {
                status: response.status,
                code: `HTTP_${response.status}`,
              },
            );
          }

          attempt = 0;
          options.onOpen?.();

          const reader = response.body.getReader();
          const decoder = new TextDecoder();
          let buffer = "";

          for (;;) {
            if (disposed) {
              break;
            }
            const { done, value } = await reader.read();
            if (done) {
              break;
            }
            buffer += decoder.decode(value, { stream: true });
            const blocks = buffer.split(/\r?\n\r?\n/);
            buffer = blocks.pop() ?? "";
            for (const block of blocks) {
              if (block.trim().length > 0) {
                emitSseBlock(block);
              }
            }
          }

          buffer += decoder.decode();
          if (buffer.trim().length > 0) {
            emitSseBlock(buffer);
          }
        } catch (error) {
          if (!disposed) {
            options.onError?.(error);
          }
        } finally {
          if (activeAbort === controller) {
            activeAbort = null;
          }
          if (!disposed) {
            scheduleReconnect();
          }
        }
      };

      void connect();

      return cleanup;
    },
  };
}
