import { encodeSubPath, normalizeBaseUrl, type DaemonTransportLike } from "./transport";

export interface WallpaperImportPayload {
  sourcePath?: string;
  fileName?: string;
  base64?: string;
  title?: string;
}

export interface DaemonWallpaperItemDto {
  id: string;
  title: string;
  type: "scene" | "web" | "video" | "image";
  source: "steam" | "custom" | "builtin";
  previewUrl: string | null;
  mediaUrl: string | null;
  webEntryUrl?: string | null;
  filePath: string | null;
  dirPath?: string | null;
  width: number | null;
  height: number | null;
  orientation: "landscape" | "portrait" | "square" | "unknown";
  contentRating: "everyone" | "pg13" | "mature" | "unrated";
  userProperties?: Array<{
    name: string;
    ptype: string;
    text: string;
    order: number;
    value: string | number | boolean | null;
    defaultValue: string | number | boolean | null;
    overridden: boolean;
    condition?: string;
    min?: number;
    max?: number;
    step?: number;
    options?: Array<{
      label: string;
      value: string | number | boolean;
      condition?: string;
    }>;
    fileType?: string;
  }>;
  tags?: string[];
  schemeColor?: string | null;
  builtinSceneId?: "aurora-prism" | "midnight-abyss" | "liquid-silk" | "cyber-twilight";
  sceneLiveSupported?: boolean;
  webLiveSupported?: boolean;
  fileSize?: number;
  mtimeMs?: number;
}

export interface DaemonWallpaperInventoryResponse {
  ok?: boolean;
  schemaVersion: number;
  scannedAt: number;
  customWallpaperDir: string;
  customDirs: string[];
  steamRootOverride: string;
  steamRoots: string[];
  workshopDirs: string[];
  items: DaemonWallpaperItemDto[];
  totalCount: number;
}

export interface DaemonWallpaperImportResponse {
  ok: boolean;
  item: DaemonWallpaperItemDto;
  inventory?: DaemonWallpaperInventoryResponse;
}

export interface DaemonSystemFontsResponse {
  ok?: boolean;
  fonts: string[];
  approximate?: boolean;
  source?: string;
  cached?: boolean;
}

export interface DaemonThinkingGifUploadPayload {
  gifBase64: string;
  staticPngBase64?: string;
  width?: number;
  height?: number;
  originalWidth?: number;
  originalHeight?: number;
  originalBytes?: number;
  optimizedBytes?: number;
  frameCount?: number;
  pixelCrisp?: boolean;
  displaySizePx?: number;
}

export interface DaemonThinkingGifUploadResponse {
  ok: boolean;
  revision?: string;
  animatedUrl?: string;
  gifUrl?: string;
  staticUrl?: string;
  meta?: {
    revision?: string;
    width?: number;
    height?: number;
    gifBytes?: number;
    staticPngBytes?: number;
  };
  thinkingIndicator?: Record<string, unknown>;
  [key: string]: unknown;
}

export interface DaemonThinkingGifDeleteResponse {
  ok: boolean;
  deleted?: boolean;
  removed?: boolean;
  thinkingIndicator?: Record<string, unknown>;
  [key: string]: unknown;
}

export function createWallpaperClient(transport: DaemonTransportLike) {
  return {
    buildMediaUrl(
      kind: "media" | "preview" | "web" | "scene",
      id: string,
      subPath?: string,
    ): string {
      const cached = transport.getCachedConnectionInfo();
      const encodedId = encodeURIComponent(id);
      const tail = subPath && subPath.trim().length > 0 ? `/${encodeSubPath(subPath)}` : "";
      const base = cached.baseUrl ? normalizeBaseUrl(cached.baseUrl) : "";
      const token = cached.token;
      if ((kind === "web" || kind === "scene") && token) {
        // Embed token in URL path so cross-site iframes authenticate relative subresources without cookies.
        const entryTail = tail || "/index.html";
        return `${base}/v1/wallpapers/${kind}-t/${encodeURIComponent(token)}/${encodedId}${entryTail}`;
      }
      const route = `/v1/wallpapers/${kind}/${encodedId}${tail}`;
      const tokenQuery = token ? `?token=${encodeURIComponent(token)}` : "";
      return `${base}${route}${tokenQuery}`;
    },

    resolveMediaUrl(rawUrl: string | null | undefined): string | null {
      if (!rawUrl || typeof rawUrl !== "string") {
        return null;
      }
      const trimmed = rawUrl.trim();
      if (!trimmed) {
        return null;
      }
      if (trimmed.startsWith("data:") || trimmed.startsWith("blob:")) {
        return trimmed;
      }
      const cached = transport.getCachedConnectionInfo();
      const base = cached.baseUrl ? normalizeBaseUrl(cached.baseUrl) : "";
      const token = cached.token;

      const rewriteKindToTokenPath = (kind: "web" | "scene", relPathWithQuery: string): string => {
        const qIdx = relPathWithQuery.indexOf("?");
        const pathPart = qIdx >= 0 ? relPathWithQuery.slice(0, qIdx) : relPathWithQuery;
        const queryPart = qIdx >= 0 ? relPathWithQuery.slice(qIdx + 1) : "";
        const params = new URLSearchParams(queryPart);
        params.delete("token");
        const remainingQuery = params.toString();
        const suffix = remainingQuery ? `?${remainingQuery}` : "";
        const rest = pathPart.slice(`/v1/wallpapers/${kind}/`.length);
        if (!token) {
          return `${base}${pathPart}${suffix}`;
        }
        return `${base}/v1/wallpapers/${kind}-t/${encodeURIComponent(token)}/${rest}${suffix}`;
      };

      for (const kind of ["web", "scene"] as const) {
        if (trimmed.startsWith(`/v1/wallpapers/${kind}-t/`)) {
          return base ? `${base}${trimmed}` : trimmed;
        }
        if (base && trimmed.startsWith(`${base}/v1/wallpapers/${kind}-t/`)) {
          return trimmed;
        }
        if (trimmed.startsWith(`/v1/wallpapers/${kind}/`)) {
          return rewriteKindToTokenPath(kind, trimmed);
        }
        if (base && trimmed.startsWith(`${base}/v1/wallpapers/${kind}/`)) {
          return rewriteKindToTokenPath(kind, trimmed.slice(base.length));
        }
      }

      if (trimmed.startsWith("/v1/wallpapers/")) {
        const prefix = base ? `${base}${trimmed}` : trimmed;
        if (!token || /[?&]token=/.test(prefix)) {
          return prefix;
        }
        const sep = prefix.includes("?") ? "&" : "?";
        return `${prefix}${sep}token=${encodeURIComponent(token)}`;
      }

      if (base && trimmed.startsWith(`${base}/v1/wallpapers/`)) {
        if (!token || /[?&]token=/.test(trimmed)) {
          return trimmed;
        }
        const sep = trimmed.includes("?") ? "&" : "?";
        return `${trimmed}${sep}token=${encodeURIComponent(token)}`;
      }

      return trimmed;
    },

    getWallpaperInventory(): Promise<DaemonWallpaperInventoryResponse> {
      return transport.requestJson<DaemonWallpaperInventoryResponse>("/v1/wallpapers/inventory");
    },

    rescanWallpapers(
      customDirs?: string[],
      steamRootOverride?: string,
    ): Promise<DaemonWallpaperInventoryResponse> {
      const body: Record<string, unknown> = {};
      if (customDirs !== undefined) {
        body.customDirs = customDirs;
      }
      if (steamRootOverride !== undefined) {
        body.steamRootOverride = steamRootOverride;
      }
      return transport.requestJson<DaemonWallpaperInventoryResponse>("/v1/wallpapers/rescan", {
        method: "POST",
        body: JSON.stringify(body),
      });
    },

    importWallpaperFile(
      sourcePathOrPayload: string | WallpaperImportPayload,
    ): Promise<DaemonWallpaperImportResponse> {
      const body: WallpaperImportPayload =
        typeof sourcePathOrPayload === "string"
          ? { sourcePath: sourcePathOrPayload }
          : sourcePathOrPayload;
      return transport.requestJson<DaemonWallpaperImportResponse>("/v1/wallpapers/import", {
        method: "POST",
        body: JSON.stringify(body),
      });
    },

    getSystemFonts(refresh = false): Promise<DaemonSystemFontsResponse> {
      const suffix = refresh ? "?refresh=true" : "";
      return transport.requestJson<DaemonSystemFontsResponse>(`/v1/system/fonts${suffix}`);
    },

    getAppearance<T = Record<string, unknown>>(): Promise<T> {
      return transport.requestJson<T>("/v1/appearance");
    },

    saveAppearance<T = Record<string, unknown>>(payload: unknown): Promise<T> {
      return transport.requestJson<T>("/v1/appearance", {
        method: "PUT",
        body: JSON.stringify(payload),
      });
    },

    buildThinkingGifUrls(revision?: string): { animatedUrl: string; staticUrl: string } {
      const cached = transport.getCachedConnectionInfo();
      const base = cached.baseUrl ? normalizeBaseUrl(cached.baseUrl) : "";
      const token = cached.token;
      const params = new URLSearchParams();
      if (revision && revision.trim().length > 0) {
        params.set("v", revision.trim());
      }
      if (token) {
        params.set("token", token);
      }
      const query = params.toString();
      const suffix = query ? `?${query}` : "";
      return {
        animatedUrl: `${base}/v1/appearance/thinking-gif${suffix}`,
        staticUrl: `${base}/v1/appearance/thinking-gif/static${suffix}`,
      };
    },

    uploadThinkingGif(
      payload: DaemonThinkingGifUploadPayload,
    ): Promise<DaemonThinkingGifUploadResponse> {
      return transport.requestJson<DaemonThinkingGifUploadResponse>("/v1/appearance/thinking-gif", {
        method: "PUT",
        body: JSON.stringify(payload),
      });
    },

    deleteThinkingGif(): Promise<DaemonThinkingGifDeleteResponse> {
      return transport.requestJson<DaemonThinkingGifDeleteResponse>("/v1/appearance/thinking-gif", {
        method: "DELETE",
      });
    },
  };
}
