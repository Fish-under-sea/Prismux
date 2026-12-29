import * as NodeStream from "node:stream";
import { readStreamWithStallWatchdog, requestWithStallWatchdog } from "../stallWatchdog.js";
import type { ConditionalWriteResult, S3SyncConfig } from "../types.js";
import { DEFAULT_METADATA_TIMEOUT_MS, DEFAULT_STALL_TIMEOUT_MS } from "../types.js";
import {
  decodeSafe,
  executeConditionalPutWithHeadFallback,
  formatIfMatchHeader,
  normalizeEtag,
  resolveConfiguredSecret,
  sha256Hex,
  SyncHttpError,
  type ChannelRuntimeOptions,
  type RemoteDownloadResult,
  type RemoteHeadResult,
} from "./channelShared.js";
import { signS3Request } from "./s3SigV4.js";

/**
 * S3 兼容对象存储同步通道（AWS S3、Cloudflare R2、Backblaze B2、MinIO / NAS）。
 * 支持零依赖 SigV4 签名、Path-Style URL、自签名局域网 TLS、If-Match 乐观锁与 HEAD 降级。
 */
export class S3SyncChannel {
  readonly kind = "s3" as const;
  private readonly config: S3SyncConfig;
  private readonly options: ChannelRuntimeOptions;

  constructor(config: S3SyncConfig, options: ChannelRuntimeOptions = {}) {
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

  buildObjectUrl(objectKey?: string): URL {
    const endpoint = new URL(this.config.endpointUrl);
    const prefix = (this.config.keyPrefix ?? "").replace(/^\/+|\/+$/g, "");
    const rawKey = (objectKey ?? this.config.remoteKey ?? "prismux-sync.prismux-backup").replace(
      /^\/+/,
      "",
    );
    const fullKey = prefix ? `${prefix}/${rawKey}` : rawKey;
    const basePath = endpoint.pathname.replace(/\/+$/, "");

    if (this.config.forcePathStyle) {
      const target = new URL(endpoint.toString());
      target.pathname = `${basePath}/${encodeURIComponent(this.config.bucket)}/${fullKey
        .split("/")
        .map((s) => encodeURIComponent(decodeSafe(s)))
        .join("/")}`.replace(/\/+/g, "/");
      return target;
    }

    const target = new URL(endpoint.toString());
    target.hostname = `${this.config.bucket}.${endpoint.hostname}`;
    target.pathname = `${basePath}/${fullKey
      .split("/")
      .map((s) => encodeURIComponent(decodeSafe(s)))
      .join("/")}`.replace(/\/+/g, "/");
    return target;
  }

  private async getSecretAccessKey(): Promise<string> {
    return resolveConfiguredSecret(
      this.config.secretAccessKey,
      this.config.secretKeyRef,
      this.options.resolveSecret,
    );
  }

  async head(objectKey?: string): Promise<RemoteHeadResult> {
    const url = this.buildObjectUrl(objectKey);
    const secretAccessKey = await this.getSecretAccessKey();
    const signed = signS3Request({
      method: "HEAD",
      url,
      region: this.config.region || "auto",
      accessKeyId: this.config.accessKeyId,
      secretAccessKey,
      payloadHashHex: sha256Hex(""),
    });

    const res = await requestWithStallWatchdog({
      url,
      method: "HEAD",
      isMetadataRequest: true,
      metadataTimeoutMs: this.getMetadataTimeoutMs(),
      rejectUnauthorized: !this.config.allowSelfSignedTls,
      headers: signed.headers,
    });

    if (res.statusCode === 404) {
      return { exists: false, etag: null };
    }
    if (res.statusCode < 200 || res.statusCode >= 300) {
      throw new SyncHttpError(res.statusCode, `S3 HEAD failed with HTTP ${res.statusCode}`);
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

  async download(objectKey?: string): Promise<RemoteDownloadResult> {
    const url = this.buildObjectUrl(objectKey);
    const secretAccessKey = await this.getSecretAccessKey();
    const signed = signS3Request({
      method: "GET",
      url,
      region: this.config.region || "auto",
      accessKeyId: this.config.accessKeyId,
      secretAccessKey,
      payloadHashHex: sha256Hex(""),
    });

    const res = await requestWithStallWatchdog({
      url,
      method: "GET",
      stallTimeoutMs: this.getStallTimeoutMs(),
      rejectUnauthorized: !this.config.allowSelfSignedTls,
      headers: signed.headers,
    });

    if (res.statusCode < 200 || res.statusCode >= 300) {
      throw new SyncHttpError(
        res.statusCode,
        `S3 GET failed with HTTP ${res.statusCode}`,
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
    objectKey?: string,
  ): Promise<ConditionalWriteResult> {
    const url = this.buildObjectUrl(objectKey);
    const secretAccessKey = await this.getSecretAccessKey();

    const bodyBuffer: Buffer =
      data instanceof NodeStream.Readable
        ? await readStreamWithStallWatchdog(data, this.getStallTimeoutMs())
        : Buffer.isBuffer(data)
          ? data
          : Buffer.from(data.buffer, data.byteOffset, data.byteLength);

    const payloadHashHex = sha256Hex(bodyBuffer);
    const conditionalExtra: Record<string, string> = {
      "content-type": "application/octet-stream",
    };
    if (expectedEtag !== null) {
      conditionalExtra["if-match"] = formatIfMatchHeader(expectedEtag);
    } else {
      conditionalExtra["if-none-match"] = "*";
    }

    return executeConditionalPutWithHeadFallback({
      channelLabel: "S3",
      expectedEtag,
      headCheck: () => this.head(objectKey),
      sendConditionalPut: () => {
        const signed = signS3Request({
          method: "PUT",
          url,
          region: this.config.region || "auto",
          accessKeyId: this.config.accessKeyId,
          secretAccessKey,
          payloadHashHex,
          extraHeaders: conditionalExtra,
        });
        return requestWithStallWatchdog({
          url,
          method: "PUT",
          stallTimeoutMs: this.getStallTimeoutMs(),
          rejectUnauthorized: !this.config.allowSelfSignedTls,
          headers: signed.headers,
          body: bodyBuffer,
        });
      },
      sendUnconditionalPut: () => {
        const fallbackSigned = signS3Request({
          method: "PUT",
          url,
          region: this.config.region || "auto",
          accessKeyId: this.config.accessKeyId,
          secretAccessKey,
          payloadHashHex,
          extraHeaders: {
            "content-type": "application/octet-stream",
          },
        });
        return requestWithStallWatchdog({
          url,
          method: "PUT",
          stallTimeoutMs: this.getStallTimeoutMs(),
          rejectUnauthorized: !this.config.allowSelfSignedTls,
          headers: fallbackSigned.headers,
          body: bodyBuffer,
        });
      },
    });
  }
}
