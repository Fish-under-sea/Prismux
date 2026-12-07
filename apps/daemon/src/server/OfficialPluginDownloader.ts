import { createHash } from "node:crypto";
import * as http from "node:http";
import * as https from "node:https";
import { ChecksumMismatchError } from "@prismux/cordis-kernel";
import {
  UPDATE_ENDPOINTS,
  getOfficialPluginArchiveNames,
  type NetworkRoutePreference,
  type OfficialPluginCatalog,
  type OfficialPluginCatalogEntry,
} from "@prismux/protocol";

const DEFAULT_DOWNLOAD_TIMEOUT_MS = 15_000;
const DEFAULT_MAX_ARCHIVE_BYTES = 64 * 1024 * 1024;
const MAX_REDIRECTS = 5;
const SHA256_HEX_RE = /^[0-9a-f]{64}$/;
const GITEE_SUBDOMAIN_RE = /^[a-z0-9-]+(?:\.[a-z0-9-]+)*\.gitee\.com$/i;
const SENSITIVE_REDIRECT_HEADERS = new Set<string>([
  "authorization",
  "cookie",
  "proxy-authorization",
]);

const OFFICIAL_PLUGIN_ALLOWED_EXACT_HOSTS = new Set<string>([
  "github.com",
  "raw.githubusercontent.com",
  "objects.githubusercontent.com",
  "release-assets.githubusercontent.com",
  "github-releases.githubusercontent.com",
  "gitee.com",
]);

function isLoopbackHostname(hostname: string): boolean {
  const lower = hostname.trim().toLowerCase();
  return lower === "127.0.0.1" || lower === "localhost" || lower === "[::1]" || lower === "::1";
}

function stripSensitiveRedirectHeaders(headers: Record<string, string>): Record<string, string> {
  const sanitized: Record<string, string> = {};
  for (const [key, value] of Object.entries(headers)) {
    if (!SENSITIVE_REDIRECT_HEADERS.has(key.toLowerCase())) {
      sanitized[key] = value;
    }
  }
  return sanitized;
}

export interface OfficialPluginSourceConfig {
  githubOwner?: string;
  githubRepo?: string;
  githubWebBase?: string;
  giteeOwner?: string;
  giteeRepo?: string;
  giteeWebBase?: string;
  npmRegistryUrl?: string;
  npmMirrorRegistryUrl?: string;
  customGhProxyPrefix?: string;
  timeoutMs?: number;
  maxArchiveBytes?: number;
  disableRemoteFallback?: boolean;
  /**
   * Test-only opt-in allowing `http://127.0.0.1` / `http://localhost` mirror URLs.
   * Must NEVER be enabled in production.
   */
  allowInsecureLoopbackForTesting?: boolean;
}

export interface OfficialDownloadAttempt {
  source: string;
  url: string;
  ok: boolean;
  statusCode?: number;
  reason?: string;
}

export type OfficialArchiveDownloadResult =
  | {
      ok: true;
      bytes: Buffer;
      sha256: string;
      sourceUsed: string;
      attempts: OfficialDownloadAttempt[];
    }
  | {
      ok: false;
      tamperError?: ChecksumMismatchError;
      attempts: OfficialDownloadAttempt[];
    };

function normalizeBaseUrl(raw: string): string {
  return raw.trim().replace(/\/+$/, "");
}

function applyGhProxy(
  url: string,
  proxyPrefix?: string,
  allowInsecureLoopbackForTesting = false,
): string | null {
  const trimmed = proxyPrefix?.trim() ?? "";
  if (trimmed.length === 0) {
    return null;
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error(`Invalid customGhProxyPrefix URL: "${trimmed}".`);
  }
  const isLoopback = isLoopbackHostname(parsed.hostname);
  if (
    parsed.protocol !== "https:" &&
    !(allowInsecureLoopbackForTesting && parsed.protocol === "http:" && isLoopback)
  ) {
    throw new Error(`customGhProxyPrefix must use https://, got "${trimmed}".`);
  }
  const normalized = trimmed.endsWith("/") ? trimmed : `${trimmed}/`;
  return `${normalized}${url}`;
}

export function getOfficialPluginCandidateAssetNames(pluginId: string, version: string): string[] {
  return getOfficialPluginArchiveNames(pluginId, version);
}

export function buildOfficialPluginReleaseUrls(
  entry: OfficialPluginCatalogEntry,
  preference: NetworkRoutePreference = "auto",
  config?: OfficialPluginSourceConfig,
  recommendedSource?: "github" | "gitee",
): Array<{ source: string; url: string }> {
  const candidates: Array<{ source: string; url: string }> = [];
  const seen = new Set<string>();
  const add = (source: string, rawUrl: string): void => {
    const trimmed = rawUrl.trim();
    if (trimmed.length === 0 || seen.has(trimmed)) {
      return;
    }
    seen.add(trimmed);
    candidates.push({ source, url: trimmed });
  };

  // 1. Explicit URLs declared on catalog entry take top priority.
  if (typeof entry.downloadUrl === "string" && entry.downloadUrl.trim().length > 0) {
    add("catalog-url", entry.downloadUrl);
  }
  if (Array.isArray(entry.downloadUrls)) {
    for (const url of entry.downloadUrls) {
      if (typeof url === "string" && url.trim().length > 0) {
        add("catalog-url", url);
      }
    }
  }

  const tag = entry.version.startsWith("v") ? entry.version : `v${entry.version}`;
  const assetNames = getOfficialPluginCandidateAssetNames(entry.id, entry.version);

  const githubWebBase = normalizeBaseUrl(config?.githubWebBase ?? UPDATE_ENDPOINTS.githubWebBase);
  const githubOwner = config?.githubOwner ?? UPDATE_ENDPOINTS.githubOwner;
  const githubRepo = config?.githubRepo ?? UPDATE_ENDPOINTS.githubRepo;

  const giteeWebBase = normalizeBaseUrl(config?.giteeWebBase ?? UPDATE_ENDPOINTS.giteeWebBase);
  const giteeOwner = config?.giteeOwner ?? UPDATE_ENDPOINTS.giteeOwner;
  const giteeRepo = config?.giteeRepo ?? UPDATE_ENDPOINTS.giteeRepo;

  const allowLoopback = config?.allowInsecureLoopbackForTesting === true;
  const githubEntries: Array<{ source: string; url: string }> = [];
  for (const filename of assetNames) {
    const directUrl = `${githubWebBase}/${githubOwner}/${githubRepo}/releases/download/${encodeURIComponent(tag)}/${encodeURIComponent(filename)}`;
    const proxied = applyGhProxy(directUrl, config?.customGhProxyPrefix, allowLoopback);
    if (proxied !== null) {
      githubEntries.push({ source: "github-proxy", url: proxied });
    }
    githubEntries.push({ source: "github-release", url: directUrl });
  }

  const giteeEntries: Array<{ source: string; url: string }> = [];
  for (const filename of assetNames) {
    const giteeUrl = `${giteeWebBase}/${giteeOwner}/${giteeRepo}/releases/download/${encodeURIComponent(tag)}/${encodeURIComponent(filename)}`;
    giteeEntries.push({ source: "gitee-release", url: giteeUrl });
  }

  const preferDomestic =
    preference === "domestic" || (preference === "auto" && recommendedSource === "gitee");

  const ordered = preferDomestic
    ? [...giteeEntries, ...githubEntries]
    : [...githubEntries, ...giteeEntries];

  for (const item of ordered) {
    add(item.source, item.url);
  }

  return candidates;
}

export function getOfficialNpmFallbackSpecs(entry: OfficialPluginCatalogEntry): string[] {
  const cleanId = entry.id.trim();
  const unscoped = cleanId.startsWith("prismux-plugin-") ? cleanId : `prismux-plugin-${cleanId}`;
  const scoped = `@fish-under-sea/${unscoped}`;
  return [
    `${unscoped}@${entry.version}`,
    `${unscoped}@latest`,
    `${scoped}@${entry.version}`,
    `${scoped}@latest`,
  ];
}

interface OfficialDownloadSecurityPolicy {
  extraAllowedHosts: ReadonlySet<string>;
  allowInsecureLoopbackForTesting: boolean;
}

function buildOfficialDownloadSecurityPolicy(
  config?: OfficialPluginSourceConfig,
): OfficialDownloadSecurityPolicy {
  const allowLoopback = config?.allowInsecureLoopbackForTesting === true;
  const extraAllowedHosts = new Set<string>();
  const registerConfiguredHost = (rawUrl: string | undefined): void => {
    if (typeof rawUrl !== "string" || rawUrl.trim().length === 0) {
      return;
    }
    try {
      const parsed = new URL(rawUrl.trim());
      const host = parsed.hostname.toLowerCase();
      if (
        parsed.protocol === "https:" ||
        (allowLoopback && parsed.protocol === "http:" && isLoopbackHostname(host))
      ) {
        extraAllowedHosts.add(host);
      }
    } catch {
      // Invalid URLs will be rejected during request validation
    }
  };
  registerConfiguredHost(config?.customGhProxyPrefix);
  registerConfiguredHost(config?.githubWebBase);
  registerConfiguredHost(config?.giteeWebBase);
  return {
    extraAllowedHosts,
    allowInsecureLoopbackForTesting: allowLoopback,
  };
}

function isAllowedOfficialDownloadHost(
  hostname: string,
  security: OfficialDownloadSecurityPolicy,
): boolean {
  const host = hostname.trim().toLowerCase();
  if (
    OFFICIAL_PLUGIN_ALLOWED_EXACT_HOSTS.has(host) ||
    GITEE_SUBDOMAIN_RE.test(host) ||
    security.extraAllowedHosts.has(host)
  ) {
    return true;
  }
  return security.allowInsecureLoopbackForTesting && isLoopbackHostname(host);
}

function validateOfficialDownloadUrl(
  rawUrl: string,
  security: OfficialDownloadSecurityPolicy,
  previousProtocol?: string,
): URL {
  let parsedUrl: URL;
  try {
    parsedUrl = new URL(rawUrl);
  } catch {
    throw new Error(`Invalid download URL: ${rawUrl}`);
  }

  if (previousProtocol === "https:" && parsedUrl.protocol !== "https:") {
    throw new Error(`HTTPS-to-${parsedUrl.protocol} redirect downgrade is forbidden (${rawUrl}).`);
  }

  const host = parsedUrl.hostname.toLowerCase();
  const isLoopback = isLoopbackHostname(host);
  if (parsedUrl.protocol !== "https:") {
    if (
      !(parsedUrl.protocol === "http:" && security.allowInsecureLoopbackForTesting && isLoopback)
    ) {
      throw new Error(
        `Insecure or unsupported protocol "${parsedUrl.protocol}" for ${rawUrl} (HTTPS required).`,
      );
    }
  }

  if (!isAllowedOfficialDownloadHost(host, security)) {
    throw new Error(`Blocked disallowed download/redirect host "${host}" for ${rawUrl}.`);
  }

  return parsedUrl;
}

function fetchBinaryWithRedirects(
  rawUrl: string,
  timeoutMs: number,
  maxBytes: number,
  security: OfficialDownloadSecurityPolicy,
  headers: Record<string, string> = {},
  redirectsRemaining = MAX_REDIRECTS,
  previousProtocol?: string,
): Promise<{ statusCode: number; contentType: string; bytes: Buffer; finalUrl: string }> {
  return new Promise((resolvePromise, rejectPromise) => {
    let parsedUrl: URL;
    try {
      parsedUrl = validateOfficialDownloadUrl(rawUrl, security, previousProtocol);
    } catch (err) {
      rejectPromise(err instanceof Error ? err : new Error(String(err)));
      return;
    }

    const transport = parsedUrl.protocol === "https:" ? https : http;
    const req = transport.request(
      parsedUrl,
      {
        method: "GET",
        agent: false,
        headers: {
          "user-agent": "Prismux-Plugin-Installer/0.1",
          accept: "application/octet-stream, application/gzip, */*",
          connection: "close",
          ...headers,
        },
      },
      (res) => {
        const statusCode = res.statusCode ?? 0;
        const location = res.headers.location;
        if (
          statusCode === 301 ||
          statusCode === 302 ||
          statusCode === 303 ||
          statusCode === 307 ||
          statusCode === 308
        ) {
          res.resume();
          if (typeof location !== "string" || location.trim().length === 0) {
            rejectPromise(
              new Error(`Redirect HTTP ${statusCode} missing Location header (${rawUrl}).`),
            );
            return;
          }
          if (redirectsRemaining <= 0) {
            rejectPromise(new Error(`Too many redirects while downloading ${rawUrl}.`));
            return;
          }
          let nextParsed: URL;
          try {
            nextParsed = new URL(location, parsedUrl);
          } catch {
            rejectPromise(new Error(`Invalid redirect Location "${location}".`));
            return;
          }
          const nextHeaders =
            nextParsed.origin === parsedUrl.origin
              ? headers
              : stripSensitiveRedirectHeaders(headers);
          fetchBinaryWithRedirects(
            nextParsed.toString(),
            timeoutMs,
            maxBytes,
            security,
            nextHeaders,
            redirectsRemaining - 1,
            parsedUrl.protocol,
          ).then(resolvePromise, rejectPromise);
          return;
        }

        const contentType = String(res.headers["content-type"] ?? "");
        const chunks: Buffer[] = [];
        let totalBytes = 0;

        res.on("data", (chunk: Buffer | Uint8Array) => {
          const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
          totalBytes += buf.byteLength;
          if (totalBytes > maxBytes) {
            req.destroy(new Error(`Downloaded archive exceeds limit (${maxBytes} bytes).`));
            return;
          }
          chunks.push(buf);
        });

        res.on("end", () => {
          resolvePromise({
            statusCode,
            contentType,
            bytes: Buffer.concat(chunks),
            finalUrl: parsedUrl.toString(),
          });
        });

        res.on("error", (err) => {
          rejectPromise(err);
        });
      },
    );

    req.setTimeout(timeoutMs, () => {
      req.destroy(new Error(`Request timed out after ${timeoutMs}ms`));
    });

    req.on("error", (err) => {
      rejectPromise(err);
    });

    req.end();
  });
}

/**
 * Attempts to download an official `.wb-plugin` archive from GitHub/Gitee release
 * mirrors while strictly checking HTTPS-only, redirect allowlists, gzip header, and
 * fail-closed catalog SHA-256 checksum.
 */
export async function downloadOfficialPluginReleaseArchive(
  entry: OfficialPluginCatalogEntry,
  options?: {
    preference?: NetworkRoutePreference;
    config?: OfficialPluginSourceConfig;
    recommendedSource?: "github" | "gitee";
    headers?: Record<string, string>;
  },
): Promise<OfficialArchiveDownloadResult> {
  const expectedSha = typeof entry.sha256 === "string" ? entry.sha256.trim().toLowerCase() : "";
  if (!SHA256_HEX_RE.test(expectedSha)) {
    throw new Error(
      `Refusing to download official plugin "${entry.id}": missing valid 64-char SHA-256 checksum.`,
    );
  }

  const timeoutMs = options?.config?.timeoutMs ?? DEFAULT_DOWNLOAD_TIMEOUT_MS;
  const maxBytes = options?.config?.maxArchiveBytes ?? DEFAULT_MAX_ARCHIVE_BYTES;
  const security = buildOfficialDownloadSecurityPolicy(options?.config);

  const candidates = buildOfficialPluginReleaseUrls(
    entry,
    options?.preference ?? "auto",
    options?.config,
    options?.recommendedSource,
  );

  const attempts: OfficialDownloadAttempt[] = [];
  let tamperError: ChecksumMismatchError | undefined;

  for (const candidate of candidates) {
    try {
      const response = await fetchBinaryWithRedirects(
        candidate.url,
        timeoutMs,
        maxBytes,
        security,
        options?.headers ?? {},
      );

      if (response.statusCode < 200 || response.statusCode >= 300) {
        attempts.push({
          source: candidate.source,
          url: candidate.url,
          ok: false,
          statusCode: response.statusCode,
          reason: `HTTP ${response.statusCode}`,
        });
        continue;
      }

      const bytes = response.bytes;
      const isGzip = bytes.byteLength >= 2 && bytes[0] === 0x1f && bytes[1] === 0x8b;
      if (!isGzip) {
        attempts.push({
          source: candidate.source,
          url: candidate.url,
          ok: false,
          statusCode: response.statusCode,
          reason: `响应内容不是有效的 .wb-plugin (gzip) 归档（content-type: ${response.contentType || "unknown"}）`,
        });
        continue;
      }

      const actualSha = createHash("sha256").update(bytes).digest("hex");
      if (actualSha !== expectedSha) {
        tamperError = new ChecksumMismatchError(expectedSha, actualSha, "sha256");
        attempts.push({
          source: candidate.source,
          url: candidate.url,
          ok: false,
          statusCode: response.statusCode,
          reason: `SHA-256 校验不匹配（期望 ${expectedSha.slice(0, 12)}…，实际 ${actualSha.slice(0, 12)}…）`,
        });
        continue;
      }

      attempts.push({
        source: candidate.source,
        url: candidate.url,
        ok: true,
        statusCode: response.statusCode,
      });
      return {
        ok: true,
        bytes,
        sha256: actualSha,
        sourceUsed: `${candidate.source}:${candidate.url}`,
        attempts,
      };
    } catch (err) {
      attempts.push({
        source: candidate.source,
        url: candidate.url,
        ok: false,
        reason: err instanceof Error ? err.message : String(err),
      });
    }
  }

  return {
    ok: false,
    ...(tamperError !== undefined ? { tamperError } : {}),
    attempts,
  };
}

const MAX_REMOTE_CATALOG_BYTES = 1024 * 1024;
const DEFAULT_REMOTE_CATALOG_TIMEOUT_MS = 4_500;

function parseSemverParts(version: string): {
  major: number;
  minor: number;
  patch: number;
  prerelease: string[];
} | null {
  const cleaned = version.trim().replace(/^v/i, "");
  const match = /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+.*)?$/.exec(cleaned);
  if (!match) return null;
  return {
    major: Number(match[1]),
    minor: Number(match[2]),
    patch: Number(match[3]),
    prerelease: match[4] ? match[4].split(".") : [],
  };
}

export function compareOfficialPluginSemver(a: string, b: string): number {
  const pa = parseSemverParts(a);
  const pb = parseSemverParts(b);
  if (!pa || !pb) {
    return a.localeCompare(b);
  }
  if (pa.major !== pb.major) return pa.major - pb.major;
  if (pa.minor !== pb.minor) return pa.minor - pb.minor;
  if (pa.patch !== pb.patch) return pa.patch - pb.patch;
  if (pa.prerelease.length === 0 && pb.prerelease.length === 0) return 0;
  if (pa.prerelease.length === 0) return 1;
  if (pb.prerelease.length === 0) return -1;
  const maxLen = Math.max(pa.prerelease.length, pb.prerelease.length);
  for (let i = 0; i < maxLen; i += 1) {
    const segA = pa.prerelease[i];
    const segB = pb.prerelease[i];
    if (segA === undefined) return -1;
    if (segB === undefined) return 1;
    const numA = /^\d+$/.test(segA) ? Number(segA) : null;
    const numB = /^\d+$/.test(segB) ? Number(segB) : null;
    if (numA !== null && numB !== null && numA !== numB) return numA - numB;
    if (numA !== null && numB === null) return -1;
    if (numA === null && numB !== null) return 1;
    const cmp = segA.localeCompare(segB);
    if (cmp !== 0) return cmp;
  }
  return 0;
}

/**
 * Merges a locally bundled official plugin catalog with an online fetched catalog,
 * keeping whichever entry has the higher SemVer version — and when both carry the
 * same version, preferring the live remote entry so refreshed Release checksums
 * supersede a stale bundled `official.json`.
 */
export function mergeOfficialPluginCatalogs(
  localCatalog: OfficialPluginCatalog,
  remoteCatalog: OfficialPluginCatalog | null,
): OfficialPluginCatalog {
  if (!remoteCatalog || !Array.isArray(remoteCatalog.plugins)) {
    return localCatalog;
  }
  const byId = new Map<string, OfficialPluginCatalogEntry>();
  for (const entry of localCatalog.plugins) {
    byId.set(entry.id, entry);
  }
  for (const remoteEntry of remoteCatalog.plugins) {
    if (
      !remoteEntry ||
      typeof remoteEntry.id !== "string" ||
      typeof remoteEntry.version !== "string" ||
      typeof remoteEntry.sha256 !== "string"
    ) {
      continue;
    }
    const existing = byId.get(remoteEntry.id);
    const versionCmp = existing
      ? compareOfficialPluginSemver(remoteEntry.version, existing.version)
      : 1;
    const remoteHasValidSha = SHA256_HEX_RE.test(remoteEntry.sha256.trim().toLowerCase());
    if (!existing || versionCmp > 0 || (versionCmp === 0 && remoteHasValidSha)) {
      byId.set(remoteEntry.id, remoteEntry);
    }
  }
  const retiredById = new Map(
    (localCatalog.retiredPlugins ?? []).map((item) => [item.id, item] as const),
  );
  for (const remoteRetired of remoteCatalog.retiredPlugins ?? []) {
    if (remoteRetired && typeof remoteRetired.id === "string") {
      retiredById.set(remoteRetired.id, remoteRetired);
    }
  }
  return {
    schemaVersion: 1,
    generatedAt: remoteCatalog.generatedAt || localCatalog.generatedAt,
    plugins: [...byId.values()],
    ...(retiredById.size > 0 ? { retiredPlugins: [...retiredById.values()] } : {}),
  };
}

export interface RemoteOfficialCatalogFetchResult {
  readonly ok: boolean;
  readonly catalog?: OfficialPluginCatalog;
  readonly sourceUsed?: string;
  readonly attempts: OfficialDownloadAttempt[];
}

export async function fetchRemoteOfficialPluginCatalog(options?: {
  preference?: NetworkRoutePreference;
  config?: OfficialPluginSourceConfig & {
    readonly remoteCatalogUrls?: readonly string[];
  };
  recommendedSource?: "github" | "gitee";
  latestReleaseTag?: string;
  timeoutMs?: number;
}): Promise<RemoteOfficialCatalogFetchResult> {
  if (
    options?.config?.disableRemoteFallback === true ||
    process.env["PRISMUX_DISABLE_REMOTE_PLUGIN_CATALOG"] === "1"
  ) {
    return { ok: false, attempts: [] };
  }

  const config = options?.config;
  const preference = options?.preference ?? "auto";
  const allowLoopback = config?.allowInsecureLoopbackForTesting === true;
  const timeoutMs = Math.max(
    1_500,
    Math.min(12_000, options?.timeoutMs ?? config?.timeoutMs ?? DEFAULT_REMOTE_CATALOG_TIMEOUT_MS),
  );

  const githubWebBase = normalizeBaseUrl(config?.githubWebBase ?? UPDATE_ENDPOINTS.githubWebBase);
  const githubOwner = config?.githubOwner ?? UPDATE_ENDPOINTS.githubOwner;
  const githubRepo = config?.githubRepo ?? UPDATE_ENDPOINTS.githubRepo;
  const giteeWebBase = normalizeBaseUrl(config?.giteeWebBase ?? UPDATE_ENDPOINTS.giteeWebBase);
  const giteeOwner = config?.giteeOwner ?? UPDATE_ENDPOINTS.giteeOwner;
  const giteeRepo = config?.giteeRepo ?? UPDATE_ENDPOINTS.giteeRepo;

  const tag = options?.latestReleaseTag?.trim();
  const normalizedTag = tag ? (tag.startsWith("v") ? tag : `v${tag}`) : null;

  const giteeUrls: Array<{ source: string; url: string }> = [];
  if (normalizedTag) {
    giteeUrls.push({
      source: "gitee-release-catalog",
      url: `${giteeWebBase}/${giteeOwner}/${giteeRepo}/releases/download/${encodeURIComponent(normalizedTag)}/prismux-plugins-official.json`,
    });
  }
  giteeUrls.push({
    source: "gitee-raw-catalog",
    url: `${giteeWebBase}/${giteeOwner}/${giteeRepo}/raw/main/plugins-official/catalog/official.json`,
  });

  const githubUrls: Array<{ source: string; url: string }> = [];
  const rawGithubTargets: Array<{ source: string; url: string }> = [];
  if (normalizedTag) {
    rawGithubTargets.push({
      source: "github-release-catalog",
      url: `${githubWebBase}/${githubOwner}/${githubRepo}/releases/download/${encodeURIComponent(normalizedTag)}/prismux-plugins-official.json`,
    });
  }
  const isDefaultGithubHost = githubWebBase === normalizeBaseUrl(UPDATE_ENDPOINTS.githubWebBase);
  rawGithubTargets.push(
    {
      source: "github-latest-catalog",
      url: `${githubWebBase}/${githubOwner}/${githubRepo}/releases/latest/download/prismux-plugins-official.json`,
    },
    ...(isDefaultGithubHost
      ? [
          {
            source: "github-raw-catalog",
            url: `https://raw.githubusercontent.com/${githubOwner}/${githubRepo}/main/plugins-official/catalog/official.json`,
          },
        ]
      : [
          {
            source: "github-raw-catalog",
            url: `${githubWebBase}/${githubOwner}/${githubRepo}/raw/main/plugins-official/catalog/official.json`,
          },
        ]),
  );
  for (const item of rawGithubTargets) {
    const proxied = applyGhProxy(item.url, config?.customGhProxyPrefix, allowLoopback);
    if (proxied) {
      githubUrls.push({ source: `${item.source}-proxy`, url: proxied });
    }
    githubUrls.push(item);
  }

  const candidates: Array<{ source: string; url: string }> = [];
  for (const customUrl of config?.remoteCatalogUrls ?? []) {
    if (customUrl.trim().length > 0) {
      candidates.push({ source: "custom-catalog", url: customUrl.trim() });
    }
  }
  if (
    preference === "domestic" ||
    (preference === "auto" && options?.recommendedSource === "gitee")
  ) {
    candidates.push(...giteeUrls, ...githubUrls);
  } else {
    candidates.push(...githubUrls, ...giteeUrls);
  }

  const security = buildOfficialDownloadSecurityPolicy(config);
  const attempts: OfficialDownloadAttempt[] = [];
  for (const candidate of candidates) {
    try {
      const response = await fetchBinaryWithRedirects(
        candidate.url,
        timeoutMs,
        MAX_REMOTE_CATALOG_BYTES,
        security,
        { Accept: "application/json" },
      );
      if (response.statusCode < 200 || response.statusCode >= 300) {
        attempts.push({
          source: candidate.source,
          url: candidate.url,
          ok: false,
          statusCode: response.statusCode,
          reason: `HTTP ${response.statusCode}`,
        });
        continue;
      }
      const parsed: unknown = JSON.parse(response.bytes.toString("utf8"));
      if (
        !parsed ||
        typeof parsed !== "object" ||
        !Array.isArray((parsed as { plugins?: unknown }).plugins)
      ) {
        attempts.push({
          source: candidate.source,
          url: candidate.url,
          ok: false,
          statusCode: response.statusCode,
          reason: "Invalid official catalog JSON structure",
        });
        continue;
      }
      attempts.push({
        source: candidate.source,
        url: candidate.url,
        ok: true,
        statusCode: response.statusCode,
      });
      return {
        ok: true,
        catalog: parsed as OfficialPluginCatalog,
        sourceUsed: `${candidate.source}:${candidate.url}`,
        attempts,
      };
    } catch (err) {
      attempts.push({
        source: candidate.source,
        url: candidate.url,
        ok: false,
        reason: err instanceof Error ? err.message : String(err),
      });
    }
  }

  return { ok: false, attempts };
}
