import * as NodePath from "node:path";
import * as NodeProcess from "node:process";
import { parseSemver } from "@prismux/cordis-kernel";
import type { UpdatePackageKind } from "@prismux/protocol";
import {
  MAX_RELEASE_NOTES_CHARS,
  SOFTWARE_SHA256SUMS_RE,
  SPLIT_7Z_EXE_RE,
  normalizeBaseUrl,
  normalizeTagToVersion,
  type RawReleaseAsset,
} from "./updaterTypes.js";

/**
 * Selects the software-dedicated checksum manifest from a release's assets:
 * 1. Exact versioned `Prismux-<ver>-SHA256SUMS.txt`
 * 2. Generic `Prismux-*-SHA256SUMS.txt` / `Prismux-SHA256SUMS.txt` (strictly excluding `prismux-plugin(s)-*`)
 * 3. Legacy `SHA256SUMS.txt` / `SHA256SUMS`
 */
export function selectSoftwareChecksumAsset<T extends { name: string }>(
  rawAssets: readonly T[],
  version?: string,
): T | undefined {
  if (version && version.trim().length > 0) {
    const exactVersioned = `prismux-${version.trim().toLowerCase()}-sha256sums.txt`;
    const exactMatch = rawAssets.find((item) => item.name.toLowerCase() === exactVersioned);
    if (exactMatch !== undefined) {
      return exactMatch;
    }
  }

  const dedicatedMatch = rawAssets.find((item) => SOFTWARE_SHA256SUMS_RE.test(item.name.trim()));
  if (dedicatedMatch !== undefined) {
    return dedicatedMatch;
  }

  return rawAssets.find((item) => {
    const lower = item.name.trim().toLowerCase();
    return lower === "sha256sums.txt" || lower === "sha256sums";
  });
}

export function extractAssetName(asset: RawReleaseAsset, downloadUrl: string): string {
  if (typeof asset.name === "string" && asset.name.trim().length > 0) {
    return asset.name.trim();
  }
  try {
    const parsed = new URL(downloadUrl);
    const segment = parsed.pathname.split("/").filter(Boolean).pop();
    if (segment && segment.length > 0) {
      return decodeURIComponent(segment);
    }
  } catch {
    // 解析 URL 失败时回退为空字符串
  }
  return "";
}

export function assetMatchesTargetArch(lowerName: string, targetArch: string): boolean {
  const normalizedArch = targetArch.trim().toLowerCase();
  const isArm64 = normalizedArch === "arm64" || normalizedArch === "aarch64";
  const isX64 =
    normalizedArch === "x64" || normalizedArch === "amd64" || normalizedArch === "x86_64";
  if (lowerName.includes("universal")) {
    return true;
  }
  const hasArmTag = /(?:^|[-_.])(arm64|aarch64)(?:[-_.]|$)/.test(lowerName);
  const hasX64Tag = /(?:^|[-_.])(x64|amd64|x86_64)(?:[-_.]|$)/.test(lowerName);
  if (!hasArmTag && !hasX64Tag) {
    return true;
  }
  if (isArm64) return hasArmTag;
  if (isX64) return hasX64Tag;
  return true;
}

export function classifyPackageAssetKind(
  assetName: string,
  version: string,
  targetPlatform: NodeJS.Platform = NodeProcess.platform,
  targetArch: string = NodeProcess.arch,
): Exclude<UpdatePackageKind, "split-7z-exe"> | null {
  const lower = assetName.toLowerCase();
  if (
    lower.endsWith(".sha256") ||
    lower.endsWith(".sig") ||
    lower.endsWith(".asc") ||
    lower.endsWith(".blockmap") ||
    lower.endsWith(".wb-plugin") ||
    SPLIT_7Z_EXE_RE.test(assetName)
  ) {
    return null;
  }

  if (targetPlatform === "darwin") {
    if (lower.includes("-win-") || lower.includes("-linux-")) {
      return null;
    }
    if (lower.endsWith(".dmg") && assetMatchesTargetArch(lower, targetArch)) {
      return "mac-dmg";
    }
    if (
      lower.endsWith(".zip") &&
      (lower.includes("mac") ||
        lower.includes("darwin") ||
        lower.includes("arm64") ||
        lower.includes("universal")) &&
      !lower.includes("portable") &&
      assetMatchesTargetArch(lower, targetArch)
    ) {
      return "mac-zip";
    }
    return null;
  }

  if (targetPlatform === "linux") {
    if (lower.includes("-win-") || lower.includes("-mac-") || lower.includes("-darwin-")) {
      return null;
    }
    if (lower.endsWith(".appimage") && assetMatchesTargetArch(lower, targetArch)) {
      return "linux-appimage";
    }
    if (lower.endsWith(".deb") && assetMatchesTargetArch(lower, targetArch)) {
      return "linux-deb";
    }
    return null;
  }

  if (lower.includes("-mac-") || lower.includes("-darwin-") || lower.includes("-linux-")) {
    return null;
  }

  const lowerVersion = version.toLowerCase();
  const portableExact = `prismux-portable-${lowerVersion}-win-x64.zip`;
  const unifiedWinPrefix = `prismux-${lowerVersion}-win-`;
  const legacySetupExact = `prismux-setup-${lowerVersion}.exe`;

  if (
    lower === portableExact ||
    (lower.startsWith("prismux-portable-") && lower.endsWith("-win-x64.zip")) ||
    (lower.includes("portable") && lower.endsWith(".zip"))
  ) {
    return assetMatchesTargetArch(lower, targetArch) ? "portable-zip" : null;
  }

  if (
    lower.endsWith(".exe") &&
    assetMatchesTargetArch(lower, targetArch) &&
    (lower.startsWith(unifiedWinPrefix) ||
      (lower.startsWith("prismux-") && lower.includes("-win-")) ||
      lower === legacySetupExact ||
      lower.startsWith("prismux-setup-") ||
      lower.includes("setup"))
  ) {
    return "setup-exe";
  }

  return null;
}

export function parseSha256SumsText(text: string): Map<string, string> {
  const map = new Map<string, string>();
  const lines = text.split(/\r?\n/);
  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (line.length === 0 || line.startsWith("#")) {
      continue;
    }
    const match = /^([0-9a-fA-F]{64})\s+\*?(.+)$/.exec(line);
    if (match !== null) {
      const digest = match[1]!.toLowerCase();
      const fileToken = NodePath.basename(match[2]!.trim()).toLowerCase();
      if (fileToken.length > 0) {
        map.set(fileToken, digest);
      }
    }
  }
  return map;
}

export function parseSingleAssetSha256Text(text: string, expectedAssetName: string): string | null {
  const lines = text
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0 && !line.startsWith("#"));
  const expectedLower = NodePath.basename(expectedAssetName).toLowerCase();

  for (const line of lines) {
    const bareMatch = /^([0-9a-fA-F]{64})$/.exec(line);
    if (bareMatch !== null) {
      return bareMatch[1]!.toLowerCase();
    }
    const pairMatch = /^([0-9a-fA-F]{64})\s+\*?(.+)$/.exec(line);
    if (pairMatch !== null) {
      const digest = pairMatch[1]!.toLowerCase();
      const fileToken = NodePath.basename(pairMatch[2]!.trim()).toLowerCase();
      if (fileToken === expectedLower) {
        return digest;
      }
    }
  }
  return null;
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function safeDecodeUriComponent(raw: string): string {
  try {
    return decodeURIComponent(raw);
  } catch {
    return raw;
  }
}

const NAMED_HTML_ENTITIES: Readonly<Record<string, string>> = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
  nbsp: " ",
};

function decodeHtmlEntities(raw: string): string {
  if (!raw.includes("&")) {
    return raw;
  }
  return raw.replace(
    /&(?:#x([0-9a-fA-F]+)|#(\d+)|(amp|lt|gt|quot|apos|nbsp));/gi,
    (match, hex: string | undefined, dec: string | undefined, named: string | undefined) => {
      if (hex !== undefined) {
        const cp = Number.parseInt(hex, 16);
        if (Number.isInteger(cp) && cp >= 0 && cp <= 0x10ffff) {
          return String.fromCodePoint(cp);
        }
        return match;
      }
      if (dec !== undefined) {
        const cp = Number.parseInt(dec, 10);
        if (Number.isInteger(cp) && cp >= 0 && cp <= 0x10ffff) {
          return String.fromCodePoint(cp);
        }
        return match;
      }
      if (named !== undefined) {
        return NAMED_HTML_ENTITIES[named.toLowerCase()] ?? match;
      }
      return match;
    },
  );
}

/**
 * 归一化 GitHub/Gitee API 或 Web HTML 中的发行说明正文：
 * 去除 UTF-8 BOM、统一换行符为 LF、裁剪首尾空白，并保留至多 `MAX_RELEASE_NOTES_CHARS`（24 KB）。
 */
export function normalizeReleaseNotesBody(raw: unknown): string | null {
  if (typeof raw !== "string") {
    return null;
  }
  const normalized = raw
    .replace(/^\uFEFF/, "")
    .replace(/\r\n?/g, "\n")
    .trim();
  if (normalized.length === 0) {
    return null;
  }
  if (normalized.length <= MAX_RELEASE_NOTES_CHARS) {
    return normalized;
  }
  let end = MAX_RELEASE_NOTES_CHARS;
  const lastCode = normalized.charCodeAt(end - 1);
  if (lastCode >= 0xd800 && lastCode <= 0xdbff) {
    end -= 1;
  }
  return normalized.slice(0, end).trimEnd();
}

export function extractGiteeReleaseBodyFromHtml(blockHtml: string): string | null {
  const richRendererMatch =
    /<rich-markdown-renderer\b[^>]*>[\s\S]*?<textarea\b[^>]*>([\s\S]*?)<\/textarea>/i.exec(
      blockHtml,
    );
  const textareaMatch =
    richRendererMatch ??
    /<textarea\b[^>]*class=["'][^"']*\bcontent\b[^"']*["'][^>]*>([\s\S]*?)<\/textarea>/i.exec(
      blockHtml,
    );
  if (textareaMatch === null) {
    return null;
  }
  return normalizeReleaseNotesBody(decodeHtmlEntities(textareaMatch[1] ?? ""));
}

function parseGiteeReleaseTimestamp(raw: string | null | undefined): string | null {
  if (typeof raw !== "string") {
    return null;
  }
  const trimmed = raw.trim();
  if (trimmed.length === 0) {
    return null;
  }
  const withOffset = /^(\d{4}-\d{2}-\d{2})\s+(\d{2}:\d{2}(?::\d{2})?)\s*([+-]\d{2}):?(\d{2})$/.exec(
    trimmed,
  );
  if (withOffset !== null) {
    const timePart = withOffset[2]!.length === 5 ? `${withOffset[2]!}:00` : withOffset[2]!;
    const isoCandidate = `${withOffset[1]!}T${timePart}${withOffset[3]!}:${withOffset[4]!}`;
    const parsed = new Date(isoCandidate);
    if (!Number.isNaN(parsed.getTime())) {
      return parsed.toISOString();
    }
  }
  const dateTimeLocal = /^(\d{4}-\d{2}-\d{2})\s+(\d{2}:\d{2}(?::\d{2})?)$/.exec(trimmed);
  if (dateTimeLocal !== null) {
    const timePart = dateTimeLocal[2]!.length === 5 ? `${dateTimeLocal[2]!}:00` : dateTimeLocal[2]!;
    const parsed = new Date(`${dateTimeLocal[1]!}T${timePart}+08:00`);
    if (!Number.isNaN(parsed.getTime())) {
      return parsed.toISOString();
    }
  }
  const fallback = new Date(trimmed);
  return Number.isNaN(fallback.getTime()) ? null : fallback.toISOString();
}

export interface GiteeWebParsedRelease {
  tag_name: string;
  name: string;
  body: string | null;
  published_at: string | null;
  prerelease: boolean;
  draft: false;
  html_url: string;
  assets: Array<{ name: string; browser_download_url: string }>;
}

/**
 * Gitee OpenAPI v5 匿名触发 HTTP 403/429 时，解析公开 Web Releases HTML 页面作为无令牌回退。
 */
export function parseGiteeWebReleasesHtml(
  html: string,
  webBase: string,
  owner: string,
  repo: string,
): GiteeWebParsedRelease[] {
  const normalizedBase = normalizeBaseUrl(webBase);
  const ownerEsc = escapeRegExp(owner);
  const repoEsc = escapeRegExp(repo);
  const downloadRe = new RegExp(
    `href=["'](?:https?:\\/\\/[^"']+)?\\/${ownerEsc}\\/${repoEsc}\\/releases\\/download\\/([^"'/?#]+)\\/([^"'?#]+)["']`,
    "gi",
  );
  const tagRe = new RegExp(
    `href=["'](?:https?:\\/\\/[^"']+)?\\/${ownerEsc}\\/${repoEsc}\\/releases\\/tag\\/([^"'/?#]+)["']`,
    "gi",
  );

  const tags = new Map<string, string>();
  const assetsByTag = new Map<
    string,
    Map<string, { name: string; browser_download_url: string }>
  >();
  const metaByTag = new Map<
    string,
    {
      name: string | null;
      body: string | null;
      publishedAt: string | null;
    }
  >();

  const registerTag = (rawTag: string): string | null => {
    const decoded = safeDecodeUriComponent(rawTag).trim();
    if (decoded.length === 0 || /[\s`<>]/.test(decoded)) {
      return null;
    }
    const parsed = parseSemver(normalizeTagToVersion(decoded));
    if (parsed === null) {
      return null;
    }
    const key = decoded.toLowerCase();
    if (!tags.has(key)) {
      tags.set(key, decoded);
    }
    return tags.get(key)!;
  };

  const cardStarts = [
    ...html.matchAll(/<div\b[^>]*class=["'][^"']*\brelease-tag-item\b[^"']*["'][^>]*>/gi),
  ];
  for (let i = 0; i < cardStarts.length; i += 1) {
    const startMatch = cardStarts[i]!;
    const startIdx = startMatch.index ?? 0;
    const endIdx =
      i + 1 < cardStarts.length ? (cardStarts[i + 1]!.index ?? html.length) : html.length;
    const cardHtml = html.slice(startIdx, endIdx);
    const openingTag = startMatch[0];

    const rawCardTag =
      /\bdata-tag=["']([^"']+)["']/i.exec(openingTag)?.[1] ??
      /\bdata-tag-name=["']([^"']+)["']/i.exec(cardHtml)?.[1] ??
      new RegExp(
        `href=["'](?:https?:\\/\\/[^"']+)?\\/${ownerEsc}\\/${repoEsc}\\/releases\\/tag\\/([^"'/?#]+)["']`,
        "i",
      ).exec(cardHtml)?.[1];
    if (!rawCardTag) {
      continue;
    }
    const canonicalTag = registerTag(rawCardTag);
    if (canonicalTag === null) {
      continue;
    }
    const tagKey = canonicalTag.toLowerCase();

    const titleMatch = /<a\b[^>]*class=["'][^"']*\btitle\b[^"']*["'][^>]*>([\s\S]*?)<\/a>/i.exec(
      cardHtml,
    );
    const cleanedTitle = titleMatch
      ? decodeHtmlEntities(titleMatch[1]!.replace(/<[^>]+>/g, "")).trim()
      : "";

    const body = extractGiteeReleaseBodyFromHtml(cardHtml);

    const commitDateAttr = /\bdata-commit-date=["']([^"']+)["']/i.exec(cardHtml)?.[1];
    const releaseTimeText =
      /<span\b[^>]*class=["'][^"']*\brelease-time\b[^"']*["'][^>]*>([\s\S]*?)<\/span>/i.exec(
        cardHtml,
      )?.[1];
    const publishedAt =
      parseGiteeReleaseTimestamp(commitDateAttr) ??
      parseGiteeReleaseTimestamp(
        releaseTimeText ? decodeHtmlEntities(releaseTimeText.replace(/<[^>]+>/g, "")) : null,
      );

    const existing = metaByTag.get(tagKey);
    metaByTag.set(tagKey, {
      name: existing?.name ?? (cleanedTitle.length > 0 ? cleanedTitle : null),
      body: existing?.body ?? body,
      publishedAt: existing?.publishedAt ?? publishedAt,
    });
  }

  for (const match of html.matchAll(tagRe)) {
    registerTag(match[1]!);
  }

  for (const match of html.matchAll(downloadRe)) {
    const canonicalTag = registerTag(match[1]!);
    if (canonicalTag === null) {
      continue;
    }
    const fileName = safeDecodeUriComponent(match[2]!).trim();
    if (
      fileName.length === 0 ||
      fileName.includes("/") ||
      fileName.includes("\\") ||
      fileName.includes("..")
    ) {
      continue;
    }
    const tagKey = canonicalTag.toLowerCase();
    let assetMap = assetsByTag.get(tagKey);
    if (assetMap === undefined) {
      assetMap = new Map<string, { name: string; browser_download_url: string }>();
      assetsByTag.set(tagKey, assetMap);
    }
    const fileKey = fileName.toLowerCase();
    if (!assetMap.has(fileKey)) {
      assetMap.set(fileKey, {
        name: fileName,
        browser_download_url: `${normalizedBase}/${owner}/${repo}/releases/download/${encodeURIComponent(canonicalTag)}/${encodeURIComponent(fileName)}`,
      });
    }
  }

  const records: GiteeWebParsedRelease[] = [];
  for (const [tagKey, tagName] of tags.entries()) {
    const parsed = parseSemver(normalizeTagToVersion(tagName));
    if (parsed === null) {
      continue;
    }
    const assetMap = assetsByTag.get(tagKey);
    const meta = metaByTag.get(tagKey);
    records.push({
      tag_name: tagName,
      name: meta?.name ?? tagName,
      body: meta?.body ?? null,
      published_at: meta?.publishedAt ?? null,
      prerelease: parsed.prerelease.length > 0,
      draft: false,
      html_url: `${normalizedBase}/${owner}/${repo}/releases/tag/${encodeURIComponent(tagName)}`,
      assets: assetMap ? [...assetMap.values()] : [],
    });
  }

  return records;
}

export interface GitHubWebParsedAsset {
  name: string;
  browser_download_url: string;
  size: number | null;
}

export interface GitHubWebParsedRelease {
  tag_name: string;
  name: string;
  body: string | null;
  published_at: string | null;
  prerelease: boolean;
  draft: false;
  html_url: string;
  assets: GitHubWebParsedAsset[];
}

export interface GitHubWebReleasesFallbackInput {
  releasesHtml?: string | null;
  atomXml?: string | null;
  expandedAssetsByTag?: ReadonlyMap<string, string> | Readonly<Record<string, string>>;
  webBase: string;
  owner: string;
  repo: string;
}

/**
 * 解析 GitHub 页面中的人类可读文件体积（如 `218 MB`、`72.4 KB`、`540 Bytes`、`1.2 GB`）。
 */
export function parseHumanReadableByteSize(raw: string | null | undefined): number | null {
  if (typeof raw !== "string") {
    return null;
  }
  const match = /\b(\d+(?:\.\d+)?)\s*(Bytes?|B|Ki?B|Mi?B|Gi?B)\b/i.exec(raw);
  if (match === null) {
    return null;
  }
  const value = Number.parseFloat(match[1]!);
  if (!Number.isFinite(value) || value < 0) {
    return null;
  }
  const unit = match[2]!.toLowerCase();
  if (unit === "b" || unit === "byte" || unit === "bytes") {
    return Math.round(value);
  }
  if (unit === "kb" || unit === "kib") {
    return Math.round(value * 1024);
  }
  if (unit === "mb" || unit === "mib") {
    return Math.round(value * 1024 * 1024);
  }
  if (unit === "gb" || unit === "gib") {
    return Math.round(value * 1024 * 1024 * 1024);
  }
  return null;
}

function htmlFragmentToPlainReleaseNotes(rawHtml: string): string | null {
  const withBreaks = rawHtml
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<\/(?:p|div|li|tr|h[1-6]|blockquote|pre)>/gi, "\n")
    .replace(/<li\b[^>]*>/gi, "- ")
    .replace(/<[^>]+>/g, "");
  const decoded = decodeHtmlEntities(withBreaks)
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n");
  return normalizeReleaseNotesBody(decoded);
}

function extractBalancedDivInnerHtmlByClass(html: string, classToken: string): string | null {
  const openRe = new RegExp(
    `<div\\b[^>]*class=["'][^"']*\\b${escapeRegExp(classToken)}\\b[^"']*["'][^>]*>`,
    "i",
  );
  const openMatch = openRe.exec(html);
  if (openMatch === null) {
    return null;
  }
  const startInner = openMatch.index + openMatch[0].length;
  const tagRe = /<\/?div\b[^>]*>/gi;
  tagRe.lastIndex = startInner;
  let depth = 1;
  let match: RegExpExecArray | null;
  while ((match = tagRe.exec(html)) !== null) {
    if (match[0].startsWith("</")) {
      depth -= 1;
      if (depth === 0) {
        return html.slice(startInner, match.index);
      }
    } else if (!match[0].endsWith("/>")) {
      depth += 1;
    }
  }
  return html.slice(startInner);
}

/**
 * 解析 `https://github.com/<owner>/<repo>/releases/expanded_assets/<tag>` HTML 片段，
 * 精准提取全部资产下载直链与文件体积。
 */
export function parseGitHubExpandedAssetsHtml(
  html: string,
  webBase: string,
  owner: string,
  repo: string,
  fallbackTag?: string,
): GitHubWebParsedAsset[] {
  const normalizedBase = normalizeBaseUrl(webBase);
  const ownerEsc = escapeRegExp(owner);
  const repoEsc = escapeRegExp(repo);
  const downloadRe = new RegExp(
    `href=["'](?:https?:\\/\\/[^"']+)?\\/${ownerEsc}\\/${repoEsc}\\/releases\\/download\\/([^"'/?#]+)\\/([^"'?#]+)["']`,
    "i",
  );
  const globalDownloadRe = new RegExp(downloadRe.source, "gi");

  const assetsByKey = new Map<string, GitHubWebParsedAsset>();
  const registerAsset = (rawTag: string, rawFileName: string, sizeBytes: number | null): void => {
    const tag = safeDecodeUriComponent(rawTag || fallbackTag || "").trim();
    const fileName = safeDecodeUriComponent(rawFileName).trim();
    if (
      tag.length === 0 ||
      fileName.length === 0 ||
      fileName.includes("/") ||
      fileName.includes("\\") ||
      fileName.includes("..") ||
      fileName.includes("\0")
    ) {
      return;
    }
    const key = fileName.toLowerCase();
    const existing = assetsByKey.get(key);
    if (existing !== undefined) {
      if (existing.size === null && sizeBytes !== null) {
        existing.size = sizeBytes;
      }
      return;
    }
    assetsByKey.set(key, {
      name: fileName,
      browser_download_url: `${normalizedBase}/${owner}/${repo}/releases/download/${encodeURIComponent(tag)}/${encodeURIComponent(fileName)}`,
      size: sizeBytes,
    });
  };

  for (const liMatch of html.matchAll(/<li\b[^>]*>([\s\S]*?)<\/li>/gi)) {
    const liBody = liMatch[1] ?? "";
    const dlMatch = downloadRe.exec(liBody);
    if (dlMatch === null) {
      continue;
    }
    const withoutAnchors = liBody
      .replace(/<a\b[^>]*>[\s\S]*?<\/a>/gi, " ")
      .replace(/<[^>]+>/g, " ");
    const sizeBytes = parseHumanReadableByteSize(decodeHtmlEntities(withoutAnchors));
    registerAsset(dlMatch[1]!, dlMatch[2]!, sizeBytes);
  }

  for (const dlMatch of html.matchAll(globalDownloadRe)) {
    registerAsset(dlMatch[1]!, dlMatch[2]!, null);
  }

  return [...assetsByKey.values()];
}

/**
 * 解析 `https://github.com/<owner>/<repo>/releases` 公开 Web HTML 页面，
 * 提取 tag、标题、发布时间、prerelease 标志、发行说明与内联资产链接。
 */
export function parseGitHubWebReleasesHtml(
  html: string,
  webBase: string,
  owner: string,
  repo: string,
): GitHubWebParsedRelease[] {
  const normalizedBase = normalizeBaseUrl(webBase);
  const ownerEsc = escapeRegExp(owner);
  const repoEsc = escapeRegExp(repo);
  const tagLinkRe = new RegExp(
    `href=["'](?:https?:\\/\\/[^"']+)?\\/${ownerEsc}\\/${repoEsc}\\/releases\\/tag\\/([^"'/?#]+)["']`,
    "gi",
  );
  const expandedSrcRe = new RegExp(
    `(?:src|href)=["'](?:https?:\\/\\/[^"']+)?\\/${ownerEsc}\\/${repoEsc}\\/releases\\/expanded_assets\\/([^"'/?#]+)["']`,
    "gi",
  );

  const tags = new Map<string, string>();
  const metaByTag = new Map<
    string,
    {
      name: string | null;
      body: string | null;
      publishedAt: string | null;
      prerelease: boolean;
    }
  >();
  const assetsByTag = new Map<string, Map<string, GitHubWebParsedAsset>>();

  const registerTag = (rawTag: string): string | null => {
    const decoded = safeDecodeUriComponent(rawTag).trim();
    if (decoded.length === 0 || /[\s`<>]/.test(decoded)) {
      return null;
    }
    if (parseSemver(normalizeTagToVersion(decoded)) === null) {
      return null;
    }
    const key = decoded.toLowerCase();
    if (!tags.has(key)) {
      tags.set(key, decoded);
    }
    return tags.get(key)!;
  };

  const sectionBlocks: string[] = [];
  for (const m of html.matchAll(/<section\b[^>]*>[\s\S]*?<\/section>/gi)) {
    sectionBlocks.push(m[0]);
  }
  if (sectionBlocks.length === 0) {
    const cardStarts = [...html.matchAll(/<div\b[^>]*data-testid=["']release-card["'][^>]*>/gi)];
    for (let i = 0; i < cardStarts.length; i += 1) {
      const startIdx = cardStarts[i]!.index ?? 0;
      const endIdx =
        i + 1 < cardStarts.length ? (cardStarts[i + 1]!.index ?? html.length) : html.length;
      sectionBlocks.push(html.slice(startIdx, endIdx));
    }
  }

  for (const block of sectionBlocks) {
    const tagMatch =
      new RegExp(
        `href=["'](?:https?:\\/\\/[^"']+)?\\/${ownerEsc}\\/${repoEsc}\\/releases\\/tag\\/([^"'/?#]+)["']`,
        "i",
      ).exec(block) ??
      new RegExp(
        `(?:src|href)=["'](?:https?:\\/\\/[^"']+)?\\/${ownerEsc}\\/${repoEsc}\\/releases\\/expanded_assets\\/([^"'/?#]+)["']`,
        "i",
      ).exec(block);
    if (tagMatch === null) {
      continue;
    }
    const canonicalTag = registerTag(tagMatch[1]!);
    if (canonicalTag === null) {
      continue;
    }
    const tagKey = canonicalTag.toLowerCase();
    const parsedSemver = parseSemver(normalizeTagToVersion(canonicalTag))!;

    const titleAnchorRe = new RegExp(
      `<a\\b[^>]*href=["'](?:https?:\\/\\/[^"']+)?\\/${ownerEsc}\\/${repoEsc}\\/releases\\/tag\\/${escapeRegExp(tagMatch[1]!)}["'][^>]*>([\\s\\S]*?)<\\/a>`,
      "i",
    );
    const titleAnchorMatch = titleAnchorRe.exec(block);
    const headingMatch = /<h[12]\b[^>]*>([\s\S]*?)<\/h[12]>/i.exec(block);
    const rawTitleHtml = titleAnchorMatch?.[1] ?? headingMatch?.[1] ?? "";
    const cleanedTitle = decodeHtmlEntities(rawTitleHtml.replace(/<[^>]+>/g, ""))
      .replace(/\s+/g, " ")
      .trim();

    const timeAttr =
      /<(?:relative-time|time)\b[^>]*\bdatetime=["']([^"']+)["']/i.exec(block)?.[1] ?? null;
    let publishedAt: string | null = null;
    if (timeAttr !== null) {
      const dt = new Date(timeAttr.trim());
      if (!Number.isNaN(dt.getTime())) {
        publishedAt = dt.toISOString();
      }
    }

    const prereleaseBadge = />\s*Pre-release\s*</i.test(block) || /\bPre-release\b/.test(block);
    const bodyInner = extractBalancedDivInnerHtmlByClass(block, "markdown-body");
    const body = bodyInner !== null ? htmlFragmentToPlainReleaseNotes(bodyInner) : null;

    const existingMeta = metaByTag.get(tagKey);
    metaByTag.set(tagKey, {
      name: existingMeta?.name ?? (cleanedTitle.length > 0 ? cleanedTitle : null),
      body: existingMeta?.body ?? body,
      publishedAt: existingMeta?.publishedAt ?? publishedAt,
      prerelease:
        existingMeta?.prerelease === true || prereleaseBadge || parsedSemver.prerelease.length > 0,
    });

    const inlineAssets = parseGitHubExpandedAssetsHtml(block, webBase, owner, repo, canonicalTag);
    if (inlineAssets.length > 0) {
      let assetMap = assetsByTag.get(tagKey);
      if (assetMap === undefined) {
        assetMap = new Map<string, GitHubWebParsedAsset>();
        assetsByTag.set(tagKey, assetMap);
      }
      for (const asset of inlineAssets) {
        const assetKey = asset.name.toLowerCase();
        if (!assetMap.has(assetKey)) {
          assetMap.set(assetKey, asset);
        }
      }
    }
  }

  for (const m of html.matchAll(tagLinkRe)) {
    registerTag(m[1]!);
  }
  for (const m of html.matchAll(expandedSrcRe)) {
    registerTag(m[1]!);
  }

  const allInlineAssets = new RegExp(
    `href=["'](?:https?:\\/\\/[^"']+)?\\/${ownerEsc}\\/${repoEsc}\\/releases\\/download\\/([^"'/?#]+)\\/([^"'?#]+)["']`,
    "gi",
  );
  for (const m of html.matchAll(allInlineAssets)) {
    const canonicalTag = registerTag(m[1]!);
    if (canonicalTag === null) continue;
    const fileName = safeDecodeUriComponent(m[2]!).trim();
    if (
      fileName.length === 0 ||
      fileName.includes("/") ||
      fileName.includes("\\") ||
      fileName.includes("..")
    ) {
      continue;
    }
    const tagKey = canonicalTag.toLowerCase();
    let assetMap = assetsByTag.get(tagKey);
    if (assetMap === undefined) {
      assetMap = new Map<string, GitHubWebParsedAsset>();
      assetsByTag.set(tagKey, assetMap);
    }
    const fileKey = fileName.toLowerCase();
    if (!assetMap.has(fileKey)) {
      assetMap.set(fileKey, {
        name: fileName,
        browser_download_url: `${normalizedBase}/${owner}/${repo}/releases/download/${encodeURIComponent(canonicalTag)}/${encodeURIComponent(fileName)}`,
        size: null,
      });
    }
  }

  const records: GitHubWebParsedRelease[] = [];
  for (const [tagKey, tagName] of tags.entries()) {
    const parsed = parseSemver(normalizeTagToVersion(tagName));
    if (parsed === null) {
      continue;
    }
    const meta = metaByTag.get(tagKey);
    const assetMap = assetsByTag.get(tagKey);
    records.push({
      tag_name: tagName,
      name: meta?.name ?? tagName,
      body: meta?.body ?? null,
      published_at: meta?.publishedAt ?? null,
      prerelease: meta?.prerelease ?? parsed.prerelease.length > 0,
      draft: false,
      html_url: `${normalizedBase}/${owner}/${repo}/releases/tag/${encodeURIComponent(tagName)}`,
      assets: assetMap ? [...assetMap.values()] : [],
    });
  }

  return records;
}

function unwrapXmlText(raw: string): string {
  const cdata = /^\s*<!\[CDATA\[([\s\S]*?)\]\]>\s*$/i.exec(raw);
  return cdata !== null ? cdata[1]! : decodeHtmlEntities(raw);
}

/**
 * 解析 `https://github.com/<owner>/<repo>/releases.atom` Atom Feed，
 * 当 HTML 列表页受限时作为二级无令牌回退提取版本标签、标题、时间与发行说明。
 */
export function parseGitHubReleasesAtomXml(
  xml: string,
  webBase: string,
  owner: string,
  repo: string,
): GitHubWebParsedRelease[] {
  const normalizedBase = normalizeBaseUrl(webBase);
  const ownerEsc = escapeRegExp(owner);
  const repoEsc = escapeRegExp(repo);
  const linkTagRe = new RegExp(
    `<link\\b[^>]*href=["'](?:https?:\\/\\/[^"']+)?\\/${ownerEsc}\\/${repoEsc}\\/releases\\/tag\\/([^"'/?#]+)["']`,
    "i",
  );
  const seenTags = new Set<string>();
  const records: GitHubWebParsedRelease[] = [];

  for (const entryMatch of xml.matchAll(/<entry\b[^>]*>([\s\S]*?)<\/entry>/gi)) {
    const entryXml = entryMatch[1] ?? "";
    const rawTag =
      linkTagRe.exec(entryXml)?.[1] ??
      /<id\b[^>]*>[^<]*\/([^/<]+)<\/id>/i.exec(entryXml)?.[1] ??
      null;
    if (!rawTag) {
      continue;
    }
    const tagName = safeDecodeUriComponent(rawTag).trim();
    const parsedSemver = parseSemver(normalizeTagToVersion(tagName));
    if (parsedSemver === null) {
      continue;
    }
    const tagKey = tagName.toLowerCase();
    if (seenTags.has(tagKey)) {
      continue;
    }
    seenTags.add(tagKey);

    const rawTitle = /<title\b[^>]*>([\s\S]*?)<\/title>/i.exec(entryXml)?.[1];
    const name = rawTitle ? unwrapXmlText(rawTitle).replace(/\s+/g, " ").trim() : tagName;

    const rawTime =
      /<updated\b[^>]*>([\s\S]*?)<\/updated>/i.exec(entryXml)?.[1] ??
      /<published\b[^>]*>([\s\S]*?)<\/published>/i.exec(entryXml)?.[1] ??
      null;
    let publishedAt: string | null = null;
    if (rawTime !== null) {
      const dt = new Date(unwrapXmlText(rawTime).trim());
      if (!Number.isNaN(dt.getTime())) {
        publishedAt = dt.toISOString();
      }
    }

    const rawContent = /<content\b[^>]*>([\s\S]*?)<\/content>/i.exec(entryXml)?.[1];
    const body = rawContent ? htmlFragmentToPlainReleaseNotes(unwrapXmlText(rawContent)) : null;

    records.push({
      tag_name: tagName,
      name: name.length > 0 ? name : tagName,
      body,
      published_at: publishedAt,
      prerelease: parsedSemver.prerelease.length > 0,
      draft: false,
      html_url: `${normalizedBase}/${owner}/${repo}/releases/tag/${encodeURIComponent(tagName)}`,
      assets: [],
    });
  }

  return records;
}

/**
 * 组合 GitHub Web HTML / Atom Feed 与 `expanded_assets/<tag>` HTML 的纯解析函数，
 * 用于在 GitHub API 触发 HTTP 403/429 匿名限流时无令牌精准还原 Releases 及资产列表。
 */
export function parseGitHubWebReleasesFallback(
  input: GitHubWebReleasesFallbackInput,
): GitHubWebParsedRelease[] {
  const fromHtml =
    typeof input.releasesHtml === "string" && input.releasesHtml.trim().length > 0
      ? parseGitHubWebReleasesHtml(input.releasesHtml, input.webBase, input.owner, input.repo)
      : [];
  const baseReleases =
    fromHtml.length > 0
      ? fromHtml
      : typeof input.atomXml === "string" && input.atomXml.trim().length > 0
        ? parseGitHubReleasesAtomXml(input.atomXml, input.webBase, input.owner, input.repo)
        : [];

  if (baseReleases.length === 0) {
    return [];
  }

  const lookupExpandedHtml = (tagName: string): string | undefined => {
    const source = input.expandedAssetsByTag;
    if (source === undefined) {
      return undefined;
    }
    if (source instanceof Map) {
      const direct = source.get(tagName);
      if (direct !== undefined) return direct;
      const lower = tagName.toLowerCase();
      for (const [k, v] of source.entries()) {
        if (k.toLowerCase() === lower) return v;
      }
      return undefined;
    }
    const record = source as Readonly<Record<string, string>>;
    if (Object.hasOwn(record, tagName)) {
      return record[tagName];
    }
    const lower = tagName.toLowerCase();
    for (const [k, v] of Object.entries(record)) {
      if (k.toLowerCase() === lower) return v;
    }
    return undefined;
  };

  return baseReleases.map((release) => {
    const expandedHtml = lookupExpandedHtml(release.tag_name);
    if (!expandedHtml) {
      return release;
    }
    const parsedExpanded = parseGitHubExpandedAssetsHtml(
      expandedHtml,
      input.webBase,
      input.owner,
      input.repo,
      release.tag_name,
    );
    if (parsedExpanded.length === 0) {
      return release;
    }
    const merged = new Map<string, GitHubWebParsedAsset>();
    for (const asset of release.assets) {
      merged.set(asset.name.toLowerCase(), { ...asset });
    }
    for (const asset of parsedExpanded) {
      const key = asset.name.toLowerCase();
      const existing = merged.get(key);
      if (existing === undefined) {
        merged.set(key, asset);
      } else {
        merged.set(key, {
          name: asset.name,
          browser_download_url: asset.browser_download_url,
          size: asset.size ?? existing.size,
        });
      }
    }
    return {
      ...release,
      assets: [...merged.values()],
    };
  });
}
