import { compareSemver, parseSemver } from "@prismux/cordis-kernel";
import type {
  SourceEndpointProbe,
  SourceProbeReport,
  UpdateAssetInfo,
  UpdateCheckResult,
  UpdatePackageKind,
  UpdatePolicyConfig,
  UpdateSourceId,
  UpdateSplitArchivePart,
} from "@prismux/protocol";
import { fetchText, openHttpWithRedirects } from "./updaterHttp.js";
import {
  classifyPackageAssetKind,
  extractAssetName,
  extractGiteeReleaseBodyFromHtml,
  normalizeReleaseNotesBody,
  parseGiteeWebReleasesHtml,
  parseGitHubReleasesAtomXml,
  parseGitHubWebReleasesFallback,
  parseGitHubWebReleasesHtml,
  parseSha256SumsText,
  parseSingleAssetSha256Text,
  selectSoftwareChecksumAsset,
  type GitHubWebParsedRelease,
} from "./updaterReleaseParsers.js";
import {
  SPLIT_7Z_EXE_RE,
  THROUGHPUT_PROBE_MAX_BYTES,
  THROUGHPUT_PROBE_MIN_BYTES,
  THROUGHPUT_PROBE_TIMEOUT_MS,
  UpdateHttpError,
  computeWeightedSourceScore,
  formatLogSpeed,
  isRecord,
  isValidSha256Hex,
  normalizeTagToVersion,
  type AppUpdaterEndpoints,
  type AppUpdaterTimerApi,
  type DownloadUpdateOptions,
  type ParsedReleaseCandidate,
  type RawReleaseAsset,
  type RawReleaseRecord,
  type UpdaterHttpSecurityOptions,
  type UpdaterLogCallback,
} from "./updaterTypes.js";

export interface UpdaterSourceCheckContext {
  readonly currentVersion: string;
  readonly portableMode: boolean;
  readonly targetPlatform: NodeJS.Platform;
  readonly targetArch: string;
  readonly endpoints: AppUpdaterEndpoints;
  readonly maxRedirects: number;
  readonly timers: AppUpdaterTimerApi;
  getPolicy(): UpdatePolicyConfig;
  getHttpSecurityOptions(): UpdaterHttpSecurityOptions;
  resolveSourceUrl(rawUrl: string, source: UpdateSourceId): string;
  appendProgressLog: UpdaterLogCallback;
}

function extractSampleAssetUrlFromReleaseBody(
  ctx: UpdaterSourceCheckContext,
  bodyText: string,
  source: UpdateSourceId,
): string | null {
  const trimmed = bodyText.trim();
  if (!trimmed.startsWith("[") && !trimmed.startsWith("{")) {
    return null;
  }
  try {
    const parsed = JSON.parse(trimmed) as unknown;
    const list = Array.isArray(parsed) ? parsed : [parsed];
    for (const rel of list) {
      if (!isRecord(rel) || !Array.isArray(rel.assets)) continue;
      let fallbackUrl: string | null = null;
      for (const rawAsset of rel.assets) {
        if (!isRecord(rawAsset)) continue;
        const rawUrl =
          typeof rawAsset.browser_download_url === "string"
            ? rawAsset.browser_download_url.trim()
            : "";
        const name = typeof rawAsset.name === "string" ? rawAsset.name.toLowerCase() : "";
        if (!rawUrl) continue;
        if (name.endsWith(".exe") || SPLIT_7Z_EXE_RE.test(name)) {
          return ctx.resolveSourceUrl(rawUrl, source);
        }
        if (!fallbackUrl && !name.endsWith(".txt") && !name.endsWith(".json")) {
          fallbackUrl = ctx.resolveSourceUrl(rawUrl, source);
        }
      }
      if (fallbackUrl) return fallbackUrl;
    }
  } catch {
    // 非 JSON 响应体直接忽略
  }
  return null;
}

async function probeAssetThroughputBps(
  ctx: UpdaterSourceCheckContext,
  sampleUrl: string,
  source: UpdateSourceId,
  timeoutMs: number,
): Promise<number | null> {
  const budgetMs = Math.min(timeoutMs, THROUGHPUT_PROBE_TIMEOUT_MS);
  try {
    const reqHeaders: Record<string, string> =
      source === "github" ? { range: `bytes=0-${THROUGHPUT_PROBE_MAX_BYTES - 1}` } : {};
    const response = await openHttpWithRedirects(
      sampleUrl,
      reqHeaders,
      budgetMs,
      ctx.maxRedirects,
      "GET",
      true,
      ctx.getHttpSecurityOptions(),
    );
    if (response.statusCode !== 200 && response.statusCode !== 206) {
      response.stream.resume();
      return null;
    }
    const startedAt = performance.now();
    let received = 0;
    let timer: ReturnType<typeof setTimeout> | null = null;
    try {
      timer = ctx.timers.setTimeout(() => {
        response.stream.destroy();
      }, budgetMs);
      for await (const chunk of response.stream) {
        const len = Buffer.isBuffer(chunk) ? chunk.length : (chunk as Uint8Array).byteLength;
        received += len;
        if (received >= THROUGHPUT_PROBE_MAX_BYTES) {
          response.stream.destroy();
          break;
        }
      }
    } catch {
      // 达到采样上限或超时后主动中止流属于预期行为
    } finally {
      if (timer !== null) {
        ctx.timers.clearTimeout(timer);
      }
    }
    const elapsedSec = Math.max(0.005, (performance.now() - startedAt) / 1000);
    if (received < THROUGHPUT_PROBE_MIN_BYTES) {
      return null;
    }
    return Math.round(received / elapsedSec);
  } catch {
    return null;
  }
}

async function probeSingleSource(
  ctx: UpdaterSourceCheckContext,
  source: UpdateSourceId,
  url: string,
  headers: Record<string, string>,
  timeoutMs: number,
  method: "GET" | "HEAD" = "GET",
  followRedirects = true,
): Promise<SourceEndpointProbe> {
  const startedAt = performance.now();
  try {
    const response = await openHttpWithRedirects(
      url,
      headers,
      timeoutMs,
      ctx.maxRedirects,
      method,
      followRedirects,
      ctx.getHttpSecurityOptions(),
    );
    const latencyMs = Math.max(0, Math.round(performance.now() - startedAt));
    const reachable = response.statusCode >= 200 && response.statusCode < 400;

    let throughputBps: number | null = null;
    if (reachable && method === "GET") {
      const bodyChunks: Buffer[] = [];
      let bodyBytes = 0;
      const maxBodyBytes = 256 * 1024;
      try {
        for await (const chunk of response.stream) {
          const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as Uint8Array);
          if (bodyBytes + buf.length <= maxBodyBytes) {
            bodyChunks.push(buf);
            bodyBytes += buf.length;
          } else {
            response.stream.destroy();
            break;
          }
        }
      } catch {
        // 忽略探测体主动截断导致的流错误
      }
      const bodyText = Buffer.concat(bodyChunks).toString("utf8");
      const sampleAssetUrl = extractSampleAssetUrlFromReleaseBody(ctx, bodyText, source);
      if (sampleAssetUrl !== null) {
        throughputBps = await probeAssetThroughputBps(ctx, sampleAssetUrl, source, timeoutMs);
      }
    } else {
      response.stream.resume();
    }

    return {
      source,
      url,
      reachable,
      statusCode: response.statusCode,
      latencyMs,
      throughputBps,
      ...(reachable ? {} : { error: `HTTP ${response.statusCode}` }),
    };
  } catch (error) {
    return {
      source,
      url,
      reachable: false,
      statusCode: null,
      latencyMs: null,
      throughputBps: null,
      error: error instanceof Error ? error.message : String(error),
    };
  }
}

export async function probeSourcesWithContext(
  ctx: UpdaterSourceCheckContext,
): Promise<SourceProbeReport> {
  ctx.appendProgressLog("info", "probe", "开始并发测速 GitHub / Gitee 双源线路…", {
    emit: true,
  });
  const timeoutMs = Math.min(ctx.getPolicy().timeoutMs, 8_000);
  const githubApiUrl = `${ctx.endpoints.githubApiBase}/repos/${ctx.endpoints.githubOwner}/${ctx.endpoints.githubRepo}/releases?per_page=1`;
  const githubWebLatestUrl = `${ctx.endpoints.githubWebBase}/${ctx.endpoints.githubOwner}/${ctx.endpoints.githubRepo}/releases/latest`;
  const giteeApiUrl = `${ctx.endpoints.giteeApiBase}/repos/${ctx.endpoints.giteeOwner}/${ctx.endpoints.giteeRepo}/releases?page=1&per_page=1`;
  const giteeWebLatestUrl = `${ctx.endpoints.giteeWebBase}/${ctx.endpoints.giteeOwner}/${ctx.endpoints.giteeRepo}/releases/latest`;
  const giteeWebReleasesUrl = `${ctx.endpoints.giteeWebBase}/${ctx.endpoints.giteeOwner}/${ctx.endpoints.giteeRepo}/releases`;

  const probeGithub = async (): Promise<SourceEndpointProbe> => {
    const apiProbe = await probeSingleSource(
      ctx,
      "github",
      githubApiUrl,
      { accept: "application/vnd.github+json" },
      timeoutMs,
    );
    if (!apiProbe.reachable && (apiProbe.statusCode === 403 || apiProbe.statusCode === 429)) {
      const webProbe = await probeSingleSource(
        ctx,
        "github",
        githubWebLatestUrl,
        { accept: "text/html,application/xhtml+xml,*/*;q=0.8" },
        timeoutMs,
        "HEAD",
        false,
      );
      if (webProbe.reachable) {
        return webProbe;
      }
    }
    return apiProbe;
  };

  const probeGitee = async (): Promise<SourceEndpointProbe> => {
    const apiProbe = await probeSingleSource(
      ctx,
      "gitee",
      giteeApiUrl,
      { accept: "application/json" },
      timeoutMs,
    );
    if (!apiProbe.reachable && (apiProbe.statusCode === 403 || apiProbe.statusCode === 429)) {
      const latestProbe = await probeSingleSource(
        ctx,
        "gitee",
        giteeWebLatestUrl,
        { accept: "text/html,application/xhtml+xml,*/*;q=0.8" },
        timeoutMs,
        "HEAD",
        false,
      );
      if (latestProbe.reachable) {
        return latestProbe;
      }
      const webProbe = await probeSingleSource(
        ctx,
        "gitee",
        giteeWebReleasesUrl,
        { accept: "text/html,application/xhtml+xml,*/*;q=0.8" },
        timeoutMs,
        "HEAD",
        false,
      );
      if (webProbe.reachable) {
        return webProbe;
      }
    }
    return apiProbe;
  };

  const [githubProbe, giteeProbe] = await Promise.all([probeGithub(), probeGitee()]);

  const ghScore = computeWeightedSourceScore(githubProbe.latencyMs, githubProbe.throughputBps);
  const giteeScore = computeWeightedSourceScore(giteeProbe.latencyMs, giteeProbe.throughputBps);
  githubProbe.weightedScore = ghScore;
  giteeProbe.weightedScore = giteeScore;

  let recommendedSource: UpdateSourceId = "github";
  if (githubProbe.reachable && giteeProbe.reachable) {
    const bothHaveThroughput =
      typeof githubProbe.throughputBps === "number" &&
      githubProbe.throughputBps > 0 &&
      typeof giteeProbe.throughputBps === "number" &&
      giteeProbe.throughputBps > 0;
    if (bothHaveThroughput && ghScore !== null && giteeScore !== null) {
      recommendedSource = giteeScore > ghScore ? "gitee" : "github";
    } else {
      const ghLatency = githubProbe.latencyMs ?? Number.POSITIVE_INFINITY;
      const giteeLatency = giteeProbe.latencyMs ?? Number.POSITIVE_INFINITY;
      recommendedSource = giteeLatency < ghLatency ? "gitee" : "github";
    }
  } else if (giteeProbe.reachable && !githubProbe.reachable) {
    recommendedSource = "gitee";
  } else if (githubProbe.reachable && !giteeProbe.reachable) {
    recommendedSource = "github";
  }

  const report: SourceProbeReport = {
    probedAt: Date.now(),
    recommendedSource,
    recommendedRoute: recommendedSource === "gitee" ? "domestic" : "global",
    sources: [githubProbe, giteeProbe],
  };

  const ghDesc = githubProbe.reachable
    ? `${githubProbe.latencyMs ?? 0}ms${githubProbe.throughputBps ? ` · ${formatLogSpeed(githubProbe.throughputBps)}` : ""}`
    : `不可达 (${githubProbe.error ?? "network"})`;
  const giteeDesc = giteeProbe.reachable
    ? `${giteeProbe.latencyMs ?? 0}ms${giteeProbe.throughputBps ? ` · ${formatLogSpeed(giteeProbe.throughputBps)}` : ""}`
    : `不可达 (${giteeProbe.error ?? "network"})`;
  ctx.appendProgressLog(
    "success",
    "probe",
    `源站测速完成：GitHub [${ghDesc}] | Gitee [${giteeDesc}] -> 优先路线 ${recommendedSource === "gitee" ? "Gitee（国内）" : "GitHub（国际）"}`,
    { emit: true },
  );
  return report;
}

async function fetchGitHubWebReleasesFallback(
  ctx: UpdaterSourceCheckContext,
  includePrerelease: boolean,
): Promise<GitHubWebParsedRelease[]> {
  const webBase = ctx.endpoints.githubWebBase;
  const owner = ctx.endpoints.githubOwner;
  const repo = ctx.endpoints.githubRepo;
  const security = ctx.getHttpSecurityOptions();
  const timeoutMs = ctx.getPolicy().timeoutMs;
  const htmlHeaders = { accept: "text/html,application/xhtml+xml,*/*;q=0.8" };
  const atomHeaders = { accept: "application/atom+xml,application/xml,text/xml;q=0.9,*/*;q=0.8" };

  let releasesHtml: string | null = null;
  let atomXml: string | null = null;
  let baseParsed: GitHubWebParsedRelease[] = [];

  const releasesPageUrl = `${webBase}/${owner}/${repo}/releases`;
  try {
    releasesHtml = await fetchText(
      releasesPageUrl,
      htmlHeaders,
      timeoutMs,
      ctx.maxRedirects,
      8 * 1024 * 1024,
      security,
    );
    baseParsed = parseGitHubWebReleasesHtml(releasesHtml, webBase, owner, repo);
  } catch (htmlError) {
    const msg = htmlError instanceof Error ? htmlError.message : String(htmlError);
    ctx.appendProgressLog(
      "warn",
      "check",
      `GitHub Web Releases 页面获取受限 (${msg})，尝试 Atom Feed 回退…`,
      { emit: true },
    );
  }

  if (baseParsed.length === 0) {
    const atomUrl = `${webBase}/${owner}/${repo}/releases.atom`;
    atomXml = await fetchText(
      atomUrl,
      atomHeaders,
      timeoutMs,
      ctx.maxRedirects,
      4 * 1024 * 1024,
      security,
    );
    baseParsed = parseGitHubReleasesAtomXml(atomXml, webBase, owner, repo);
  }

  if (baseParsed.length === 0) {
    return [];
  }

  // 筛选符合通道策略且 SemVer 最新的最多 4 个候选 tag 并发补拉 expanded_assets/<tag>
  const matchingTags = baseParsed
    .filter((rel) => includePrerelease || !rel.prerelease)
    .sort((a, b) =>
      compareSemver(normalizeTagToVersion(b.tag_name), normalizeTagToVersion(a.tag_name)),
    )
    .slice(0, 4)
    .map((rel) => rel.tag_name);

  const expandedAssetsByTag = new Map<string, string>();
  await Promise.all(
    matchingTags.map(async (tagName) => {
      const expandedUrl = `${webBase}/${owner}/${repo}/releases/expanded_assets/${encodeURIComponent(tagName)}`;
      try {
        const fragmentHtml = await fetchText(
          expandedUrl,
          htmlHeaders,
          Math.min(timeoutMs, 10_000),
          ctx.maxRedirects,
          4 * 1024 * 1024,
          security,
        );
        expandedAssetsByTag.set(tagName, fragmentHtml);
      } catch {
        // 单个 tag 的 expanded_assets 失败时不阻塞其余候选
      }
    }),
  );

  const combined = parseGitHubWebReleasesFallback({
    releasesHtml,
    atomXml,
    expandedAssetsByTag,
    webBase,
    owner,
    repo,
  });
  const totalAssets = combined.reduce((sum, rel) => sum + rel.assets.length, 0);
  ctx.appendProgressLog(
    "success",
    "check",
    `GitHub 无令牌回退解析完成：发现 ${combined.length} 个发行版，提取 ${totalAssets} 个直链资产`,
    { emit: true },
  );
  return combined;
}

async function resolveSha256ForAssetName(
  ctx: UpdaterSourceCheckContext,
  assetName: string,
  release: ParsedReleaseCandidate,
  source: UpdateSourceId,
  sumsMap: Map<string, string>,
  sumsSourceUrl: string | undefined,
): Promise<{ sha256: string | null; sha256SourceUrl?: string }> {
  const companionName = `${assetName.toLowerCase()}.sha256`;
  const companion = release.rawAssets.find((item) => item.name.toLowerCase() === companionName);
  if (companion !== undefined) {
    const companionUrl = ctx.resolveSourceUrl(companion.downloadUrl, source);
    try {
      const companionText = await fetchText(
        companionUrl,
        {},
        ctx.getPolicy().timeoutMs,
        ctx.maxRedirects,
        256 * 1024,
        ctx.getHttpSecurityOptions(),
      );
      const parsedDigest = parseSingleAssetSha256Text(companionText, assetName);
      if (isValidSha256Hex(parsedDigest)) {
        return { sha256: parsedDigest, sha256SourceUrl: companionUrl };
      }
    } catch {
      // 回退到 SHA256SUMS.txt 清单
    }
  }

  const fromSums = sumsMap.get(assetName.toLowerCase());
  if (isValidSha256Hex(fromSums)) {
    return {
      sha256: fromSums,
      ...(sumsSourceUrl !== undefined ? { sha256SourceUrl: sumsSourceUrl } : {}),
    };
  }

  return { sha256: null };
}

async function resolveReleaseAssetsWithSha256(
  ctx: UpdaterSourceCheckContext,
  release: ParsedReleaseCandidate,
  source: UpdateSourceId,
): Promise<UpdateAssetInfo[]> {
  const checksumAsset = selectSoftwareChecksumAsset(release.rawAssets, release.version);

  let sumsMap = new Map<string, string>();
  let sumsSourceUrl: string | undefined;
  if (checksumAsset !== undefined) {
    sumsSourceUrl = ctx.resolveSourceUrl(checksumAsset.downloadUrl, source);
    try {
      const sumsText = await fetchText(
        sumsSourceUrl,
        {},
        ctx.getPolicy().timeoutMs,
        ctx.maxRedirects,
        8 * 1024 * 1024,
        ctx.getHttpSecurityOptions(),
      );
      sumsMap = parseSha256SumsText(sumsText);
    } catch {
      // 保留空映射；独立 .sha256 伴随文件仍可完成校验
    }
  }

  const resolvedAssets: UpdateAssetInfo[] = [];

  // 1. 标准单文件安装包（按目标平台与架构过滤）
  for (const rawAsset of release.rawAssets) {
    const kind = classifyPackageAssetKind(
      rawAsset.name,
      release.version,
      ctx.targetPlatform,
      ctx.targetArch,
    );
    if (kind === null) {
      continue;
    }

    const { sha256, sha256SourceUrl } = await resolveSha256ForAssetName(
      ctx,
      rawAsset.name,
      release,
      source,
      sumsMap,
      sumsSourceUrl,
    );

    const effectiveUrl = ctx.resolveSourceUrl(rawAsset.downloadUrl, source);
    resolvedAssets.push({
      name: rawAsset.name,
      kind,
      downloadUrl: rawAsset.downloadUrl,
      effectiveUrl,
      sizeBytes: rawAsset.sizeBytes,
      sha256,
      ...(sha256SourceUrl !== undefined ? { sha256SourceUrl, sha256Url: sha256SourceUrl } : {}),
      source,
    });
  }

  // 2. Gitee 分卷 7z 归档：`<name>.exe.7z.001..N`（仅 Windows）
  const splitGroups = new Map<
    string,
    {
      expectedExeName: string;
      entries: Array<{
        index: number;
        name: string;
        downloadUrl: string;
        sizeBytes: number | null;
      }>;
    }
  >();

  if (ctx.targetPlatform === "win32") {
    for (const rawAsset of release.rawAssets) {
      const match = SPLIT_7Z_EXE_RE.exec(rawAsset.name);
      if (match === null) {
        continue;
      }
      const expectedExeName = match[1]!;
      const partIndex = Number.parseInt(match[2]!, 10);
      if (!Number.isInteger(partIndex) || partIndex < 1) {
        continue;
      }
      const key = expectedExeName.toLowerCase();
      let group = splitGroups.get(key);
      if (group === undefined) {
        group = { expectedExeName, entries: [] };
        splitGroups.set(key, group);
      }
      group.entries.push({
        index: partIndex,
        name: rawAsset.name,
        downloadUrl: rawAsset.downloadUrl,
        sizeBytes: rawAsset.sizeBytes,
      });
    }
  }

  for (const group of splitGroups.values()) {
    group.entries.sort((a, b) => a.index - b.index);
    let contiguous = group.entries.length > 0;
    for (let i = 0; i < group.entries.length; i += 1) {
      if (group.entries[i]!.index !== i + 1) {
        contiguous = false;
        break;
      }
    }
    if (!contiguous) {
      continue;
    }

    const parts: UpdateSplitArchivePart[] = [];
    for (const entry of group.entries) {
      const { sha256: partSha } = await resolveSha256ForAssetName(
        ctx,
        entry.name,
        release,
        source,
        sumsMap,
        sumsSourceUrl,
      );
      parts.push({
        name: entry.name,
        url: entry.downloadUrl,
        effectiveUrl: ctx.resolveSourceUrl(entry.downloadUrl, source),
        ...(entry.sizeBytes !== null ? { size: entry.sizeBytes } : {}),
        sha256: partSha,
      });
    }

    const allHaveSize = group.entries.every((e) => e.sizeBytes !== null);
    const totalBytes = allHaveSize
      ? group.entries.reduce((acc, e) => acc + (e.sizeBytes ?? 0), 0)
      : null;

    const { sha256, sha256SourceUrl } = await resolveSha256ForAssetName(
      ctx,
      group.expectedExeName,
      release,
      source,
      sumsMap,
      sumsSourceUrl,
    );

    const firstPart = parts[0]!;
    resolvedAssets.push({
      name: group.expectedExeName,
      kind: "split-7z-exe",
      downloadUrl: firstPart.url,
      effectiveUrl: firstPart.effectiveUrl ?? firstPart.url,
      sizeBytes: totalBytes,
      totalBytes,
      sha256,
      expectedSha256: sha256,
      expectedExeName: group.expectedExeName,
      ...(sha256SourceUrl !== undefined ? { sha256SourceUrl, sha256Url: sha256SourceUrl } : {}),
      parts,
      source,
    });
  }

  return resolvedAssets;
}

export function pickRecommendedAsset(
  assets: readonly UpdateAssetInfo[],
  targetPlatform: NodeJS.Platform,
  portableMode: boolean,
): UpdateAssetInfo | null {
  if (assets.length === 0) {
    return null;
  }
  const order: UpdatePackageKind[] =
    targetPlatform === "darwin"
      ? ["mac-dmg", "mac-zip"]
      : targetPlatform === "linux"
        ? ["linux-appimage", "linux-deb"]
        : portableMode
          ? ["portable-zip", "setup-exe", "split-7z-exe"]
          : ["setup-exe", "split-7z-exe", "portable-zip"];

  for (const kind of order) {
    const matched = assets.find((item) => item.kind === kind);
    if (matched !== undefined) {
      return matched;
    }
  }
  return assets[0] ?? null;
}

export function selectDownloadAsset(
  checkResult: UpdateCheckResult,
  targetPlatform: NodeJS.Platform,
  portableMode: boolean,
  options?: DownloadUpdateOptions,
): UpdateAssetInfo | null {
  if (options?.asset !== undefined) {
    return options.asset;
  }
  if (options?.assetName !== undefined && options.assetName.trim().length > 0) {
    const wanted = options.assetName.trim().toLowerCase();
    const byName = checkResult.assets.find(
      (item) =>
        item.name.toLowerCase() === wanted || item.expectedExeName?.toLowerCase() === wanted,
    );
    if (byName !== undefined) {
      return byName;
    }
  }
  if (options?.kind !== undefined) {
    const matched = checkResult.assets.find((item) => item.kind === options.kind);
    if (matched !== undefined) {
      return matched;
    }
    if (options.kind === "setup-exe") {
      const splitMatch = checkResult.assets.find((item) => item.kind === "split-7z-exe");
      if (splitMatch !== undefined) {
        return splitMatch;
      }
    }
  }
  if (!checkResult.hasUpdate) {
    return null;
  }
  return (
    checkResult.recommendedAsset ??
    pickRecommendedAsset(checkResult.assets, targetPlatform, portableMode)
  );
}

export async function checkSingleSourceWithContext(
  ctx: UpdaterSourceCheckContext,
  source: UpdateSourceId,
  includePrerelease: boolean,
  usedFallbackSource: boolean,
  probeReport: SourceProbeReport | undefined,
  priorErrors: Array<{ source: UpdateSourceId; message: string }>,
): Promise<UpdateCheckResult> {
  const releasesUrl =
    source === "github"
      ? `${ctx.endpoints.githubApiBase}/repos/${ctx.endpoints.githubOwner}/${ctx.endpoints.githubRepo}/releases?per_page=20`
      : `${ctx.endpoints.giteeApiBase}/repos/${ctx.endpoints.giteeOwner}/${ctx.endpoints.giteeRepo}/releases?page=1&per_page=20&direction=desc`;

  const headers: Record<string, string> =
    source === "github"
      ? { accept: "application/vnd.github+json" }
      : { accept: "application/json" };

  const timeoutMs = ctx.getPolicy().timeoutMs;
  const security = ctx.getHttpSecurityOptions();
  let parsedJson: unknown;
  let usedGiteeWebFallback = false;

  ctx.appendProgressLog(
    "info",
    "check",
    `正在从 ${source === "gitee" ? "Gitee" : "GitHub"} 检查新版本（通道：${includePrerelease ? "先行版" : "正式版"}）…`,
    { emit: true },
  );
  try {
    const rawText = await fetchText(
      releasesUrl,
      headers,
      timeoutMs,
      ctx.maxRedirects,
      8 * 1024 * 1024,
      security,
    );
    parsedJson = JSON.parse(rawText) as unknown;
  } catch (error) {
    if (
      source === "gitee" &&
      error instanceof UpdateHttpError &&
      (error.statusCode === 403 || error.statusCode === 429)
    ) {
      usedGiteeWebFallback = true;
      ctx.appendProgressLog(
        "warn",
        "check",
        `Gitee API 返回 HTTP ${error.statusCode}，切换至无令牌 Web Releases HTML 回退解析…`,
        { emit: true },
      );
      const giteeWebUrl = `${ctx.endpoints.giteeWebBase}/${ctx.endpoints.giteeOwner}/${ctx.endpoints.giteeRepo}/releases`;
      const html = await fetchText(
        giteeWebUrl,
        { accept: "text/html,application/xhtml+xml,*/*;q=0.8" },
        timeoutMs,
        ctx.maxRedirects,
        8 * 1024 * 1024,
        security,
      );
      parsedJson = parseGiteeWebReleasesHtml(
        html,
        ctx.endpoints.giteeWebBase,
        ctx.endpoints.giteeOwner,
        ctx.endpoints.giteeRepo,
      );
    } else if (
      source === "github" &&
      error instanceof UpdateHttpError &&
      (error.statusCode === 403 || error.statusCode === 429)
    ) {
      ctx.appendProgressLog(
        "warn",
        "check",
        `GitHub API 触发匿名限流 (HTTP ${error.statusCode})，自动切换至无令牌 Web/Atom 回退通道…`,
        { emit: true },
      );
      parsedJson = await fetchGitHubWebReleasesFallback(ctx, includePrerelease);
    } else {
      throw error;
    }
  }
  if (!Array.isArray(parsedJson)) {
    throw new Error(`Expected JSON array of releases from ${source}.`);
  }

  const candidates: ParsedReleaseCandidate[] = [];
  for (const item of parsedJson) {
    if (!isRecord(item)) {
      continue;
    }
    const raw = item as RawReleaseRecord;
    if (raw.draft === true) {
      continue;
    }
    if (typeof raw.tag_name !== "string" || raw.tag_name.trim().length === 0) {
      continue;
    }
    const tagName = raw.tag_name.trim();
    const version = normalizeTagToVersion(tagName);
    const parsedSemver = parseSemver(version);
    if (parsedSemver === null) {
      continue;
    }
    const prerelease = raw.prerelease === true || parsedSemver.prerelease.length > 0;
    if (!includePrerelease && prerelease) {
      continue;
    }

    const rawAssetsList = Array.isArray(raw.assets) ? raw.assets : [];
    const rawAssets: ParsedReleaseCandidate["rawAssets"] = [];
    for (const rawAsset of rawAssetsList) {
      if (!isRecord(rawAsset)) {
        continue;
      }
      const typedAsset = rawAsset as RawReleaseAsset;
      if (
        typeof typedAsset.browser_download_url !== "string" ||
        typedAsset.browser_download_url.trim().length === 0
      ) {
        continue;
      }
      const downloadUrl = typedAsset.browser_download_url.trim();
      const name = extractAssetName(typedAsset, downloadUrl);
      if (name.length === 0) {
        continue;
      }
      const sizeBytes =
        typeof typedAsset.size === "number" && Number.isFinite(typedAsset.size)
          ? typedAsset.size
          : null;
      rawAssets.push({ name, downloadUrl, sizeBytes });
    }

    const fallbackHtmlUrl =
      source === "github"
        ? `${ctx.endpoints.githubWebBase}/${ctx.endpoints.githubOwner}/${ctx.endpoints.githubRepo}/releases/tag/${encodeURIComponent(tagName)}`
        : `${ctx.endpoints.giteeWebBase}/${ctx.endpoints.giteeOwner}/${ctx.endpoints.giteeRepo}/releases/tag/${encodeURIComponent(tagName)}`;

    candidates.push({
      version,
      tagName,
      prerelease,
      releaseName:
        typeof raw.name === "string" && raw.name.trim().length > 0 ? raw.name.trim() : tagName,
      releaseNotes: normalizeReleaseNotesBody(raw.body),
      publishedAt:
        typeof raw.published_at === "string" && raw.published_at.trim().length > 0
          ? raw.published_at.trim()
          : typeof raw.created_at === "string" && raw.created_at.trim().length > 0
            ? raw.created_at.trim()
            : null,
      htmlUrl:
        typeof raw.html_url === "string" && raw.html_url.trim().length > 0
          ? raw.html_url.trim()
          : fallbackHtmlUrl,
      rawAssets,
    });
  }

  candidates.sort((a, b) => compareSemver(b.version, a.version));
  const best = candidates[0];
  if (best === undefined) {
    return {
      checkedAt: Date.now(),
      currentVersion: ctx.currentVersion,
      hasUpdate: false,
      latestVersion: null,
      tagName: null,
      channel: null,
      prerelease: false,
      releaseName: null,
      releaseNotes: null,
      publishedAt: null,
      htmlUrl: null,
      sourceUsed: source,
      usedFallbackSource,
      recommendedAsset: null,
      assets: [],
      ...(probeReport !== undefined ? { probeReport } : {}),
      ...(priorErrors.length > 0 ? { errors: [...priorErrors] } : {}),
    };
  }

  let resolvedReleaseNotes = best.releaseNotes;
  if (usedGiteeWebFallback && resolvedReleaseNotes === null && best.htmlUrl !== null) {
    try {
      const tagHtml = await fetchText(
        best.htmlUrl,
        { accept: "text/html,application/xhtml+xml,*/*;q=0.8" },
        Math.min(timeoutMs, 8_000),
        ctx.maxRedirects,
        8 * 1024 * 1024,
        security,
      );
      resolvedReleaseNotes = extractGiteeReleaseBodyFromHtml(tagHtml);
    } catch {
      // 详情页补拉为尽力而为，不影响主版本检测结果
    }
  }

  const hasUpdate = compareSemver(best.version, ctx.currentVersion) > 0;
  const assets = hasUpdate ? await resolveReleaseAssetsWithSha256(ctx, best, source) : [];
  const recommendedAsset = pickRecommendedAsset(assets, ctx.targetPlatform, ctx.portableMode);

  return {
    checkedAt: Date.now(),
    currentVersion: ctx.currentVersion,
    hasUpdate,
    latestVersion: best.version,
    tagName: best.tagName,
    channel: best.prerelease ? "prerelease" : "stable",
    prerelease: best.prerelease,
    releaseName: best.releaseName,
    releaseNotes: resolvedReleaseNotes,
    publishedAt: best.publishedAt,
    htmlUrl: best.htmlUrl,
    sourceUsed: source,
    usedFallbackSource,
    recommendedAsset,
    assets,
    ...(probeReport !== undefined ? { probeReport } : {}),
    ...(priorErrors.length > 0 ? { errors: [...priorErrors] } : {}),
  };
}
