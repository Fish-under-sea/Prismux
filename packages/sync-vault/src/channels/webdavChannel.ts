import * as NodeStream from "node:stream";
import { readStreamWithStallWatchdog, requestWithStallWatchdog } from "../stallWatchdog.js";
import type { ConditionalWriteResult, WebDavSyncConfig } from "../types.js";
import { DEFAULT_METADATA_TIMEOUT_MS, DEFAULT_STALL_TIMEOUT_MS } from "../types.js";
import {
  executeConditionalPutWithHeadFallback,
  formatIfMatchHeader,
  joinUrlPath,
  normalizeEtag,
  resolveConfiguredSecret,
  SyncHttpError,
  type ChannelRuntimeOptions,
  type RemoteDownloadResult,
  type RemoteHeadResult,
  type WebDavEntry,
} from "./channelShared.js";

function extractXmlTag(xml: string, localTag: string): string | undefined {
  const regex = new RegExp(
    `<(?:[a-zA-Z0-9_-]+:)?${localTag}\\b[^>]*>([\\s\\S]*?)<\\/(?:[a-zA-Z0-9_-]+:)?${localTag}>`,
    "i",
  );
  const match = regex.exec(xml);
  return match?.[1]?.trim();
}

function parseWebDavPropfindXml(xml: string): WebDavEntry[] {
  const entries: WebDavEntry[] = [];
  const responseRegex =
    /<(?:[a-zA-Z0-9_-]+:)?response\b[^>]*>([\s\S]*?)<\/(?:[a-zA-Z0-9_-]+:)?response>/gi;
  let match: RegExpExecArray | null;
  while ((match = responseRegex.exec(xml)) !== null) {
    const block = match[1] ?? "";
    const href = extractXmlTag(block, "href");
    if (!href) continue;
    const rawEtag = extractXmlTag(block, "getetag");
    const rawLen = extractXmlTag(block, "getcontentlength");
    const lastModified = extractXmlTag(block, "getlastmodified");
    const contentLength = rawLen !== undefined && /^\d+$/.test(rawLen) ? Number(rawLen) : undefined;
    entries.push({
      href,
      etag: normalizeEtag(rawEtag),
      contentLength,
      lastModified,
    });
  }
  return entries;
}

/**
 * WebDAV 同步通道（坚果云 / Nextcloud / OpenMediaVault NAS）。
 * 支持 Basic Auth、30s 元数据超时（PROPFIND/HEAD）、60s 停滞看门狗（GET/PUT）、
 * If-Match 乐观锁以及老旧 NAS 返回 501/400 时的 HEAD ETag 降级校验。
 */
export class WebDavSyncChannel {
  readonly kind = "webdav" as const;
  private readonly config: WebDavSyncConfig;
  private readonly options: ChannelRuntimeOptions;

  constructor(config: WebDavSyncConfig, options: ChannelRuntimeOptions = {}) {
    this.config = config;
    this.options = options;
  }

  private getStallTimeoutMs(): number {
    return this.config.stallTimeoutMs ?? this.options.stallTimeoutMs ?? DEFAULT_STALL_TIMEOUT_MS;
  }

  private getMetadataTimeoutMs(): number {
    return (
      this.config.metadataTimeoutMs ?? this.options.metadataTimeoutMs ?? DEFAULT_METADATA_TIMEOUT_MS
    );
  }

  private async getAuthHeader(): Promise<string> {
    const password = await resolveConfiguredSecret(
      this.config.password,
      this.config.passwordRef,
      this.options.resolveSecret,
    );
    const token = Buffer.from(`${this.config.username}:${password}`, "utf8").toString("base64");
    return `Basic ${token}`;
  }

  private targetUrl(remotePath?: string): URL {
    return joinUrlPath(
      this.config.endpointUrl,
      remotePath ?? this.config.remotePath ?? "prismux-sync.prismux-backup",
    );
  }

  async propfind(remotePath?: string, depth: "0" | "1" = "1"): Promise<WebDavEntry[]> {
    const url = remotePath ? this.targetUrl(remotePath) : new URL(this.config.endpointUrl);
    const auth = await this.getAuthHeader();
    const res = await requestWithStallWatchdog({
      url,
      method: "PROPFIND",
      isMetadataRequest: true,
      metadataTimeoutMs: this.getMetadataTimeoutMs(),
      rejectUnauthorized: !this.config.allowSelfSignedTls,
      headers: {
        Authorization: auth,
        Depth: depth,
        "Content-Type": "application/xml; charset=utf-8",
      },
      body: `<?xml version="1.0" encoding="utf-8"?><d:propfind xmlns:d="DAV:"><d:prop><d:getetag/><d:getcontentlength/><d:getlastmodified/></d:prop></d:propfind>`,
    });

    if (res.statusCode < 200 || res.statusCode >= 300) {
      throw new SyncHttpError(
        res.statusCode,
        `WebDAV PROPFIND failed with HTTP ${res.statusCode}`,
        res.body.toString("utf8"),
      );
    }

    return parseWebDavPropfindXml(res.body.toString("utf8"));
  }

  async head(remotePath?: string): Promise<RemoteHeadResult> {
    const url = this.targetUrl(remotePath);
    const auth = await this.getAuthHeader();
    const res = await requestWithStallWatchdog({
      url,
      method: "HEAD",
      isMetadataRequest: true,
      metadataTimeoutMs: this.getMetadataTimeoutMs(),
      rejectUnauthorized: !this.config.allowSelfSignedTls,
      headers: {
        Authorization: auth,
      },
    });

    if (res.statusCode === 404) {
      return { exists: false, etag: null };
    }
    if (res.statusCode < 200 || res.statusCode >= 300) {
      throw new SyncHttpError(res.statusCode, `WebDAV HEAD failed with HTTP ${res.statusCode}`);
    }

    const lenHeader = res.headers["content-length"];
    const contentLength =
      typeof lenHeader === "string" && /^\d+$/.test(lenHeader) ? Number(lenHeader) : undefined;

    return {
      exists: true,
      etag: normalizeEtag(res.headers.etag),
      contentLength,
    };
  }

  async download(remotePath?: string): Promise<RemoteDownloadResult> {
    const url = this.targetUrl(remotePath);
    const auth = await this.getAuthHeader();
    const res = await requestWithStallWatchdog({
      url,
      method: "GET",
      stallTimeoutMs: this.getStallTimeoutMs(),
      rejectUnauthorized: !this.config.allowSelfSignedTls,
      headers: {
        Authorization: auth,
      },
    });

    if (res.statusCode < 200 || res.statusCode >= 300) {
      throw new SyncHttpError(
        res.statusCode,
        `WebDAV GET failed with HTTP ${res.statusCode}`,
        res.body.toString("utf8"),
      );
    }

    return {
      data: res.body,
      etag: normalizeEtag(res.headers.etag),
    };
  }

  async uploadConditional(
    data: Buffer | Uint8Array | NodeStream.Readable,
    expectedEtag: string | null,
    remotePath?: string,
  ): Promise<ConditionalWriteResult> {
    const url = this.targetUrl(remotePath);
    const auth = await this.getAuthHeader();

    const payload: Buffer | Uint8Array =
      data instanceof NodeStream.Readable
        ? await readStreamWithStallWatchdog(data, this.getStallTimeoutMs())
        : data;

    const conditionalHeaders: Record<string, string> = {
      Authorization: auth,
      "Content-Type": "application/octet-stream",
    };
    if (expectedEtag !== null) {
      conditionalHeaders["If-Match"] = formatIfMatchHeader(expectedEtag);
    } else {
      conditionalHeaders["If-None-Match"] = "*";
    }

    return executeConditionalPutWithHeadFallback({
      channelLabel: "WebDAV",
      expectedEtag,
      headCheck: () => this.head(remotePath),
      sendConditionalPut: () =>
        requestWithStallWatchdog({
          url,
          method: "PUT",
          stallTimeoutMs: this.getStallTimeoutMs(),
          rejectUnauthorized: !this.config.allowSelfSignedTls,
          headers: conditionalHeaders,
          body: payload,
        }),
      sendUnconditionalPut: () =>
        requestWithStallWatchdog({
          url,
          method: "PUT",
          stallTimeoutMs: this.getStallTimeoutMs(),
          rejectUnauthorized: !this.config.allowSelfSignedTls,
          headers: {
            Authorization: auth,
            "Content-Type": "application/octet-stream",
          },
          body: payload,
        }),
    });
  }
}
