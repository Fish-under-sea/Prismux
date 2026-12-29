import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodeHttp from "node:http";
import * as NodeHttps from "node:https";
import * as NodeProcess from "node:process";
import * as NodeTimersPromises from "node:timers/promises";
import { DEFAULT_APP_VERSION } from "@prismux/protocol";
import { stripSensitiveRedirectHeaders } from "../utils/httpHeaders.js";
import {
  GITEE_SUBDOMAIN_RE,
  RetryableTransferError,
  UpdateHttpError,
  UpdateIntegrityError,
  type HttpOpenedResponse,
  type UpdaterHttpSecurityOptions,
} from "./updaterTypes.js";

const RETRYABLE_WIN32_RENAME_CODES = new Set(["EBUSY", "EPERM", "EACCES"]);

export const UPDATER_ALLOWED_EXACT_HOSTS: ReadonlySet<string> = new Set([
  "api.github.com",
  "github.com",
  "objects.githubusercontent.com",
  "release-assets.githubusercontent.com",
  "github-releases.githubusercontent.com",
  "gitee.com",
]);

export function isLoopbackHostname(hostname: string): boolean {
  const lower = hostname.trim().toLowerCase();
  return lower === "127.0.0.1" || lower === "localhost" || lower === "[::1]" || lower === "::1";
}

export function isAllowedUpdaterHost(
  hostname: string,
  security: UpdaterHttpSecurityOptions = {},
): boolean {
  const host = hostname.trim().toLowerCase();
  if (
    UPDATER_ALLOWED_EXACT_HOSTS.has(host) ||
    GITEE_SUBDOMAIN_RE.test(host) ||
    security.extraAllowedHosts?.has(host) === true
  ) {
    return true;
  }
  return security.allowInsecureLoopbackForTesting === true && isLoopbackHostname(host);
}

export function validateUpdaterHttpUrl(
  rawUrl: string,
  security: UpdaterHttpSecurityOptions = {},
  previousProtocol?: string,
): URL {
  let parsedUrl: URL;
  try {
    parsedUrl = new URL(rawUrl);
  } catch {
    throw new Error(`Invalid updater URL: "${rawUrl}".`);
  }

  if (previousProtocol === "https:" && parsedUrl.protocol !== "https:") {
    throw new Error(`HTTPS-to-${parsedUrl.protocol} redirect downgrade is forbidden (${rawUrl}).`);
  }

  const allowLoopback = security.allowInsecureLoopbackForTesting === true;
  const host = parsedUrl.hostname.toLowerCase();
  const isLoopback = isLoopbackHostname(host);

  if (parsedUrl.protocol !== "https:") {
    if (!(parsedUrl.protocol === "http:" && allowLoopback && isLoopback)) {
      throw new Error(
        `Insecure or unsupported updater URL protocol "${parsedUrl.protocol}" (HTTPS required): "${rawUrl}".`,
      );
    }
  }

  if (!isAllowedUpdaterHost(host, security)) {
    throw new Error(`Blocked disallowed updater host "${host}" for URL "${rawUrl}".`);
  }

  return parsedUrl;
}

export function openHttpWithRedirects(
  rawUrl: string,
  headers: Record<string, string>,
  timeoutMs: number,
  maxRedirects: number,
  method: "GET" | "HEAD" = "GET",
  followRedirects = true,
  security: UpdaterHttpSecurityOptions = {},
  customAgent?: NodeHttp.Agent | NodeHttps.Agent | false,
): Promise<HttpOpenedResponse> {
  const attemptOpen = (
    targetUrl: string,
    currentHeaders: Record<string, string>,
    redirectsLeft: number,
    previousProtocol?: string,
  ): Promise<HttpOpenedResponse> =>
    new Promise((resolvePromise, rejectPromise) => {
      let parsedUrl: URL;
      try {
        parsedUrl = validateUpdaterHttpUrl(targetUrl, security, previousProtocol);
      } catch (err) {
        rejectPromise(err instanceof Error ? err : new Error(String(err)));
        return;
      }

      const transport = parsedUrl.protocol === "https:" ? NodeHttps : NodeHttp;
      const effectiveAgent =
        customAgent !== undefined && customAgent !== false
          ? parsedUrl.protocol === "https:"
            ? customAgent instanceof NodeHttps.Agent
              ? customAgent
              : false
            : customAgent instanceof NodeHttp.Agent && !(customAgent instanceof NodeHttps.Agent)
              ? customAgent
              : false
          : false;
      const req = transport.request(
        parsedUrl,
        {
          method,
          agent: effectiveAgent,
          headers: {
            "user-agent": `Mozilla/5.0 (compatible; Prismux-Updater/${DEFAULT_APP_VERSION})`,
            "accept-language": "zh-CN,zh;q=0.9,en;q=0.8",
            ...(effectiveAgent === false ? { connection: "close" } : {}),
            ...currentHeaders,
          },
        },
        (res) => {
          const statusCode = res.statusCode ?? 0;
          const location = res.headers.location;
          if (
            followRedirects &&
            (statusCode === 301 ||
              statusCode === 302 ||
              statusCode === 303 ||
              statusCode === 307 ||
              statusCode === 308)
          ) {
            if (typeof location !== "string" || location.trim().length === 0) {
              res.resume();
              rejectPromise(
                new UpdateHttpError(
                  statusCode,
                  parsedUrl.toString(),
                  "Redirect response missing Location header.",
                ),
              );
              return;
            }
            if (redirectsLeft <= 0) {
              res.resume();
              rejectPromise(
                new Error(
                  `Too many redirects (exceeded ${maxRedirects} hops) while requesting ${rawUrl}.`,
                ),
              );
              return;
            }
            res.resume();
            let nextParsed: URL;
            try {
              nextParsed = new URL(location, parsedUrl);
            } catch {
              rejectPromise(
                new Error(`Invalid redirect Location "${location}" from ${parsedUrl.toString()}.`),
              );
              return;
            }
            const nextHeaders =
              nextParsed.origin === parsedUrl.origin
                ? currentHeaders
                : stripSensitiveRedirectHeaders(currentHeaders);
            attemptOpen(
              nextParsed.toString(),
              nextHeaders,
              redirectsLeft - 1,
              parsedUrl.protocol,
            ).then(resolvePromise, rejectPromise);
            return;
          }

          // 握手响应到达后清除连接超时，后续由流式空闲看门狗接管。
          req.setTimeout(0);
          resolvePromise({
            statusCode,
            headers: res.headers,
            stream: res,
            finalUrl: parsedUrl.toString(),
          });
        },
      );

      req.setTimeout(timeoutMs, () => {
        req.destroy(
          new RetryableTransferError(
            `Updater request timed out after ${timeoutMs}ms (${targetUrl}).`,
          ),
        );
      });

      req.on("error", (err) => {
        rejectPromise(err);
      });

      req.end();
    });

  return attemptOpen(rawUrl, headers, maxRedirects);
}

export async function fetchText(
  url: string,
  headers: Record<string, string>,
  timeoutMs: number,
  maxRedirects: number,
  maxBytes = 8 * 1024 * 1024,
  security: UpdaterHttpSecurityOptions = {},
): Promise<string> {
  const response = await openHttpWithRedirects(
    url,
    headers,
    timeoutMs,
    maxRedirects,
    "GET",
    true,
    security,
  );
  if (response.statusCode < 200 || response.statusCode >= 300) {
    response.stream.resume();
    throw new UpdateHttpError(response.statusCode, url);
  }

  const chunks: Buffer[] = [];
  let bytes = 0;
  for await (const chunk of response.stream) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as Uint8Array);
    bytes += buf.length;
    if (bytes > maxBytes) {
      response.stream.destroy();
      throw new Error(`Updater payload exceeded ${maxBytes} bytes (${url}).`);
    }
    chunks.push(buf);
  }
  return Buffer.concat(chunks).toString("utf8");
}

/** 异步查询文件字节数；文件不存在或不可访问时返回 `null`。 */
export async function getFileSizeIfExistsAsync(filePath: string): Promise<number | null> {
  try {
    const st = await NodeFSP.stat(filePath);
    return st.isFile() ? st.size : null;
  } catch {
    return null;
  }
}

/** 异步发布临时文件至目标路径，并在 Windows 上针对杀软/句柄暂占执行 `EBUSY`/`EPERM`/`EACCES` 退避重试。 */
export async function publishFileAsync(source: string, target: string): Promise<void> {
  for (let attempt = 0; ; attempt += 1) {
    try {
      await NodeFSP.rename(source, target);
      return;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code ?? "";
      if (
        NodeProcess.platform === "win32" &&
        attempt < 20 &&
        RETRYABLE_WIN32_RENAME_CODES.has(code)
      ) {
        await NodeTimersPromises.setTimeout(50);
        continue;
      }
      throw error;
    }
  }
}

export async function computeFileSha256(
  filePath: string,
  onProgress?: (hashedBytes: number, totalBytes: number) => void,
): Promise<{ sha256: string; bytes: number }> {
  const totalBytes = (await getFileSizeIfExistsAsync(filePath)) ?? 0;
  onProgress?.(0, totalBytes);
  const hash = NodeCrypto.createHash("sha256");
  let bytes = 0;
  const stream = NodeFS.createReadStream(filePath);
  for await (const chunk of stream) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as Uint8Array);
    bytes += buf.length;
    hash.update(buf);
    onProgress?.(bytes, totalBytes > 0 ? totalBytes : bytes);
  }
  if (bytes === 0) {
    onProgress?.(0, totalBytes);
  }
  return {
    sha256: hash.digest("hex"),
    bytes,
  };
}

export function sleepMs(ms: number): Promise<void> {
  if (ms <= 0) {
    return Promise.resolve();
  }
  return new Promise((resolvePromise) => setTimeout(resolvePromise, ms));
}

export function closeWriteStream(stream: NodeFS.WriteStream): Promise<void> {
  return new Promise((resolvePromise) => {
    if (stream.closed) {
      resolvePromise();
      return;
    }
    stream.once("close", () => resolvePromise());
    stream.close();
  });
}

export function endWriteStream(stream: NodeFS.WriteStream): Promise<void> {
  return new Promise((resolvePromise, rejectPromise) => {
    if (stream.closed) {
      resolvePromise();
      return;
    }
    const onError = (err: Error) => {
      stream.off("close", onClose);
      rejectPromise(err);
    };
    const onClose = () => {
      stream.off("error", onError);
      resolvePromise();
    };
    stream.once("error", onError);
    stream.once("close", onClose);
    stream.end();
  });
}

export function writeChunkToStream(stream: NodeFS.WriteStream, chunk: Buffer): Promise<void> {
  return new Promise((resolvePromise, rejectPromise) => {
    let settled = false;
    const cleanup = () => {
      stream.off("error", onError);
      stream.off("drain", onDrain);
    };
    const finishOk = () => {
      if (!settled) {
        settled = true;
        cleanup();
        resolvePromise();
      }
    };
    const finishErr = (err: Error) => {
      if (!settled) {
        settled = true;
        cleanup();
        rejectPromise(err);
      }
    };
    const onError = (err: Error) => finishErr(err);
    const onDrain = () => finishOk();

    stream.once("error", onError);
    const ok = stream.write(chunk, (err) => {
      if (err) {
        finishErr(err);
      } else if (ok) {
        finishOk();
      }
    });

    if (!ok) {
      stream.once("drain", onDrain);
    }
  });
}

export function isRetryableDownloadError(error: unknown): boolean {
  if (error instanceof UpdateIntegrityError) {
    return false;
  }
  if (error instanceof RetryableTransferError) {
    return true;
  }
  if (error instanceof UpdateHttpError) {
    return error.statusCode >= 500 || error.statusCode === 408 || error.statusCode === 429;
  }
  if (error instanceof Error) {
    const code = (error as NodeJS.ErrnoException).code ?? "";
    if (
      code === "ECONNRESET" ||
      code === "ECONNREFUSED" ||
      code === "ECONNABORTED" ||
      code === "ENETRESET" ||
      code === "ETIMEDOUT" ||
      code === "EPIPE" ||
      code === "EAI_AGAIN" ||
      code === "ENOTFOUND" ||
      code === "ERR_STREAM_PREMATURE_CLOSE" ||
      code.startsWith("ERR_SSL_") ||
      /aborted|premature|socket hang up|timed out|unexpected eof|socket disconnected|tls/i.test(
        error.message,
      )
    ) {
      return true;
    }
  }
  return false;
}

export function parseContentRangeHeader(
  rawHeader: string | string[] | undefined,
): { start: number; end: number | null; total: number | null } | null {
  const value = Array.isArray(rawHeader) ? rawHeader[0] : rawHeader;
  if (typeof value !== "string") {
    return null;
  }
  const match = /^bytes\s+(\d+)-(\d+|\*)\/(\d+|\*)$/i.exec(value.trim());
  if (match === null) {
    return null;
  }
  const start = Number.parseInt(match[1]!, 10);
  const end = match[2] === "*" ? null : Number.parseInt(match[2]!, 10);
  const total = match[3] === "*" ? null : Number.parseInt(match[3]!, 10);
  if (!Number.isSafeInteger(start) || start < 0) {
    return null;
  }
  return { start, end, total };
}
