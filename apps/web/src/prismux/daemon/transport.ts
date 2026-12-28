export interface DaemonConnectionInfo {
  baseUrl: string;
  token: string;
  ready: boolean;
}

// @effect-diagnostics-next-line extendsNativeError:off -- Standard HTTP client error outside Effect runtime.
export class PrismuxDaemonError extends Error {
  readonly status: number;
  readonly code: string;
  readonly details?: unknown;

  constructor(message: string, options: { status: number; code: string; details?: unknown }) {
    super(message);
    this.name = "PrismuxDaemonError";
    this.status = options.status;
    this.code = options.code;
    this.details = options.details;
  }
}

export interface DaemonTransportLike {
  getCachedConnectionInfo(): DaemonConnectionInfo;
  seedConnectionInfo(info: DaemonConnectionInfo): DaemonConnectionInfo;
  getConnectionInfo(forceRefresh?: boolean): Promise<DaemonConnectionInfo>;
  requestJson<T = unknown>(path: string, init?: RequestInit): Promise<T>;
}

const EMPTY_CONNECTION_INFO: DaemonConnectionInfo = {
  baseUrl: "",
  token: "",
  ready: false,
};

export function normalizeBaseUrl(raw: string): string {
  return raw.trim().replace(/\/+$/, "");
}

export function encodeSubPath(subPath: string): string {
  return subPath
    .replace(/^\/+/, "")
    .split("/")
    .filter((segment) => segment.length > 0)
    .map((segment) => encodeURIComponent(segment))
    .join("/");
}

export function normalizeProviderQueryList(providers?: readonly string[]): string | null {
  if (!providers || providers.length === 0) return null;
  const deduped: string[] = [];
  const seen = new Set<string>();
  for (const item of providers) {
    const trimmed = item.trim();
    if (!trimmed) continue;
    const key = trimmed.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    deduped.push(trimmed);
  }
  return deduped.length > 0 ? deduped.join(",") : null;
}

export interface ParsedSseBlock {
  readonly event: string;
  readonly id?: string;
  readonly rawData: string;
}

export function parseSseEventBlock(block: string): ParsedSseBlock | null {
  const lines = block.split(/\r?\n/);
  let eventName = "message";
  let eventId: string | undefined;
  const dataLines: string[] = [];

  for (const line of lines) {
    if (!line || line.startsWith(":")) {
      continue;
    }
    const colonIdx = line.indexOf(":");
    const field = colonIdx === -1 ? line : line.slice(0, colonIdx);
    let value = colonIdx === -1 ? "" : line.slice(colonIdx + 1);
    if (value.startsWith(" ")) {
      value = value.slice(1);
    }
    if (field === "event" && value.length > 0) {
      eventName = value;
    } else if (field === "id") {
      eventId = value;
    } else if (field === "data") {
      dataLines.push(value);
    }
  }

  if (dataLines.length === 0) {
    return null;
  }
  return {
    event: eventName,
    ...(eventId !== undefined ? { id: eventId } : {}),
    rawData: dataLines.join("\n"),
  };
}

export class DaemonTransport implements DaemonTransportLike {
  private cachedInfo: DaemonConnectionInfo = { ...EMPTY_CONNECTION_INFO };
  private inflightInfo: Promise<DaemonConnectionInfo> | null = null;

  getCachedConnectionInfo(): DaemonConnectionInfo {
    return { ...this.cachedInfo };
  }

  seedConnectionInfo(info: DaemonConnectionInfo): DaemonConnectionInfo {
    const normalized: DaemonConnectionInfo = {
      baseUrl: typeof info.baseUrl === "string" ? normalizeBaseUrl(info.baseUrl) : "",
      token: typeof info.token === "string" ? info.token : "",
      ready: Boolean(info.ready && info.baseUrl),
    };
    this.cachedInfo = normalized;
    return { ...normalized };
  }

  async getConnectionInfo(forceRefresh = false): Promise<DaemonConnectionInfo> {
    if (!forceRefresh && this.cachedInfo.ready && this.cachedInfo.baseUrl.length > 0) {
      return { ...this.cachedInfo };
    }
    if (!forceRefresh && this.inflightInfo) {
      return this.inflightInfo;
    }

    const probe = async (): Promise<DaemonConnectionInfo> => {
      try {
        const bridge = typeof window !== "undefined" ? window.desktopBridge?.prismux : undefined;
        if (bridge && typeof bridge.getDaemonInfo === "function") {
          const info = await bridge.getDaemonInfo();
          const normalized: DaemonConnectionInfo = {
            baseUrl: typeof info?.baseUrl === "string" ? normalizeBaseUrl(info.baseUrl) : "",
            token: typeof info?.token === "string" ? info.token : "",
            ready: Boolean(info?.ready && info?.baseUrl),
          };
          this.cachedInfo = normalized;
          return { ...normalized };
        }
      } catch {
        // Non-Electron or transient bridge unavailability degrades smoothly.
      }

      const fallbackGlobal = globalThis as {
        __PRISMUX_DAEMON_URL__?: unknown;
        __PRISMUX_DAEMON_TOKEN__?: unknown;
      };
      if (
        typeof fallbackGlobal.__PRISMUX_DAEMON_URL__ === "string" &&
        fallbackGlobal.__PRISMUX_DAEMON_URL__.trim().length > 0
      ) {
        const normalized: DaemonConnectionInfo = {
          baseUrl: normalizeBaseUrl(fallbackGlobal.__PRISMUX_DAEMON_URL__),
          token:
            typeof fallbackGlobal.__PRISMUX_DAEMON_TOKEN__ === "string"
              ? fallbackGlobal.__PRISMUX_DAEMON_TOKEN__
              : "",
          ready: true,
        };
        this.cachedInfo = normalized;
        return { ...normalized };
      }

      this.cachedInfo = { ...EMPTY_CONNECTION_INFO };
      return { ...EMPTY_CONNECTION_INFO };
    };

    const promise = probe().finally(() => {
      if (this.inflightInfo === promise) {
        this.inflightInfo = null;
      }
    });
    this.inflightInfo = promise;
    return promise;
  }

  async requestJson<T = unknown>(path: string, init: RequestInit = {}): Promise<T> {
    let info = await this.getConnectionInfo(false);
    if (!info.ready || !info.baseUrl) {
      info = await this.getConnectionInfo(true);
    }
    if (!info.ready || !info.baseUrl) {
      throw new PrismuxDaemonError("Prismux Daemon is unavailable in the current environment.", {
        status: 503,
        code: "DAEMON_UNAVAILABLE",
      });
    }

    const normalizedPath = path.startsWith("/") ? path : `/${path}`;
    const url = `${info.baseUrl}${normalizedPath}`;
    const headers = new Headers(init.headers);
    if (!headers.has("Accept")) {
      headers.set("Accept", "application/json");
    }
    if (
      init.body !== undefined &&
      !(init.body instanceof FormData) &&
      !headers.has("Content-Type")
    ) {
      headers.set("Content-Type", "application/json");
    }
    if (info.token) {
      headers.set("Authorization", `Bearer ${info.token}`);
      headers.set("X-Prismux-Token", info.token);
    }

    let response: Response;
    try {
      response = await fetch(url, {
        ...init,
        headers,
      });
    } catch (error) {
      throw new PrismuxDaemonError(
        error instanceof Error ? error.message : "Failed to reach Prismux Daemon.",
        {
          status: 0,
          code: "DAEMON_NETWORK_ERROR",
          details: error,
        },
      );
    }

    const rawText = await response.text();
    let parsed: unknown = null;
    if (rawText.length > 0) {
      try {
        parsed = JSON.parse(rawText);
      } catch {
        parsed = { raw: rawText };
      }
    }

    if (!response.ok) {
      const record =
        parsed && typeof parsed === "object" ? (parsed as Record<string, unknown>) : null;
      const errObj =
        record && record.error && typeof record.error === "object"
          ? (record.error as Record<string, unknown>)
          : record;
      const message =
        typeof errObj?.message === "string"
          ? errObj.message
          : typeof record?.message === "string"
            ? record.message
            : `Daemon request failed (${response.status} ${response.statusText})`;
      const code =
        typeof errObj?.code === "string"
          ? errObj.code
          : typeof record?.code === "string"
            ? record.code
            : `HTTP_${response.status}`;
      if (
        code === "ERR_SUBSCRIPTION_ORCHESTRATION_BLOCKED" &&
        typeof window !== "undefined" &&
        typeof window.dispatchEvent === "function"
      ) {
        const detail = {
          code: "ERR_SUBSCRIPTION_ORCHESTRATION_BLOCKED" as const,
          ...(typeof record?.reasonCode === "string" ? { reasonCode: record.reasonCode } : {}),
          providerId:
            typeof record?.providerId === "string" && record.providerId.trim().length > 0
              ? record.providerId.trim()
              : "agent",
          authMode: "subscription_oauth" as const,
          authLabel:
            typeof record?.authLabel === "string" && record.authLabel.trim().length > 0
              ? record.authLabel.trim()
              : // oxlint-disable-next-line prismux/no-untranslated-copy -- Prismux v3 spec fallback Chinese auth label for personal subscription OAuth
                "官方个人订阅 OAuth",
          settingsRoute:
            typeof record?.settingsRoute === "string" && record.settingsRoute.trim().length > 0
              ? record.settingsRoute.trim()
              : "/settings/providers#subscription-risk-waiver",
          message,
        };
        if (typeof CustomEvent === "function") {
          window.dispatchEvent(
            new CustomEvent("prismux:subscription-orchestration-blocked", { detail }),
          );
        }
      }
      throw new PrismuxDaemonError(message, {
        status: response.status,
        code,
        details: parsed,
      });
    }

    return parsed as T;
  }
}
