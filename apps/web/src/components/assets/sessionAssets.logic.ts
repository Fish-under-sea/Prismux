import type {
  AssetResource,
  ChatAttachment,
  OrchestrationV2ThreadProjection,
  ThreadId,
} from "@prismux/core-contracts";
import type { ThreadStructure } from "@prismux/client-runtime/state/models";
import { turnItemOutputImages } from "@prismux/client-runtime/work-log/item-detail";
import { formatPrismuxMcpToolDisplayName } from "@prismux/core-shared/prismuxMcpToolPresentation";
import { toolOutputImages } from "@prismux/core-shared/toolOutput";
import * as DateTime from "effect/DateTime";
import { msg } from "gt-react";
import { m } from "~/i18n/messages";

const GENERATED_VIDEO_TITLE_MSG = msg("Generated video");
const GENERATED_IMAGE_TITLE_MSG = msg("Generated image");

export type SessionAssetsProjectionLike = ThreadStructure | OrchestrationV2ThreadProjection;

export type SessionAssetCategory = "document" | "video" | "image";
export type SessionAssetFilter = "all" | SessionAssetCategory;
export type SessionAssetSource = "generated" | "plan" | "tool" | "attachment";

export interface SessionAssetDraftImageInput {
  readonly id: string;
  readonly name: string;
  readonly mimeType: string;
  readonly sizeBytes: number;
  readonly previewUrl?: string | undefined;
}

export interface SessionAssetDraftFileInput {
  readonly id: string;
  readonly name: string;
  readonly mimeType: string;
  readonly sizeBytes: number;
  readonly uploadedAttachmentId?: string | undefined;
}

export interface CollectSessionAssetsInput {
  readonly projection?: SessionAssetsProjectionLike | null | undefined;
  readonly threadAttachments?: ReadonlyArray<ChatAttachment> | undefined;
  readonly draftImages?: ReadonlyArray<SessionAssetDraftImageInput> | undefined;
  readonly draftFiles?: ReadonlyArray<SessionAssetDraftFileInput> | undefined;
  readonly threadId?: ThreadId | null | undefined;
  readonly workspaceRoot?: string | null | undefined;
  readonly isServerThread?: boolean | undefined;
}

export interface SessionAssetItem {
  readonly id: string;
  readonly category: SessionAssetCategory;
  readonly title: string;
  readonly subtitle: string | null;
  readonly relativePath: string | null;
  readonly filePath: string | null;
  readonly source: SessionAssetSource;
  readonly formatBadge: string;
  readonly mimeType: string | null;
  readonly sizeBytes: number | null;
  readonly previewUrl: string | null;
  readonly assetId: string | null;
  readonly assetResource: AssetResource | null;
  readonly markdown: string | null;
  readonly attachment: ChatAttachment | null;
  readonly createdAt: string | null;
  readonly sortTimestampMs: number;
  readonly sortOrder: number;
}

export interface SessionAssetCategoryCounts {
  readonly all: number;
  readonly document: number;
  readonly video: number;
  readonly image: number;
}

export const SESSION_ASSET_DOCUMENT_EXTENSIONS: ReadonlySet<string> = new Set([
  "md",
  "mdx",
  "pdf",
  "doc",
  "docx",
  "xls",
  "xlsx",
  "csv",
  "ppt",
  "pptx",
  "txt",
  "rtf",
  "odt",
  "ods",
  "odp",
  "html",
  "htm",
  "epub",
  "tex",
]);

export const SESSION_ASSET_VIDEO_EXTENSIONS: ReadonlySet<string> = new Set([
  "mp4",
  "webm",
  "mov",
  "mkv",
  "avi",
  "m4v",
  "ogv",
]);

export const SESSION_ASSET_IMAGE_EXTENSIONS: ReadonlySet<string> = new Set([
  "png",
  "jpg",
  "jpeg",
  "gif",
  "webp",
  "svg",
  "avif",
  "bmp",
  "ico",
]);

const STRONG_DOCUMENT_MIME_TYPES: ReadonlySet<string> = new Set([
  "application/pdf",
  "application/rtf",
  "text/rtf",
  "application/msword",
  "application/vnd.ms-excel",
  "application/vnd.ms-powerpoint",
  "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  "application/vnd.openxmlformats-officedocument.presentationml.presentation",
  "application/vnd.oasis.opendocument.text",
  "application/vnd.oasis.opendocument.spreadsheet",
  "application/vnd.oasis.opendocument.presentation",
  "application/epub+zip",
  "application/x-tex",
  "text/x-tex",
]);

const TEXT_DOCUMENT_MIME_TYPES: ReadonlySet<string> = new Set([
  "text/markdown",
  "text/x-markdown",
  "text/plain",
  "text/csv",
  "application/csv",
  "text/html",
]);

const MIME_BY_EXTENSION: Readonly<Record<string, string>> = {
  md: "text/markdown",
  mdx: "text/markdown",
  pdf: "application/pdf",
  doc: "application/msword",
  docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  xls: "application/vnd.ms-excel",
  xlsx: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  csv: "text/csv",
  ppt: "application/vnd.ms-powerpoint",
  pptx: "application/vnd.openxmlformats-officedocument.presentationml.presentation",
  txt: "text/plain",
  rtf: "application/rtf",
  odt: "application/vnd.oasis.opendocument.text",
  ods: "application/vnd.oasis.opendocument.spreadsheet",
  odp: "application/vnd.oasis.opendocument.presentation",
  html: "text/html",
  htm: "text/html",
  epub: "application/epub+zip",
  tex: "application/x-tex",
  mp4: "video/mp4",
  webm: "video/webm",
  mov: "video/quicktime",
  mkv: "video/x-matroska",
  avi: "video/x-msvideo",
  m4v: "video/mp4",
  ogv: "video/ogg",
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  gif: "image/gif",
  webp: "image/webp",
  svg: "image/svg+xml",
  avif: "image/avif",
  bmp: "image/bmp",
  ico: "image/x-icon",
};

const SOURCE_PRIORITY: Readonly<Record<SessionAssetSource, number>> = {
  plan: 4,
  generated: 3,
  tool: 2,
  attachment: 1,
};

const WRITE_LIKE_TOOL_NAME_RE =
  /(?:write|create|save|export|generate|render|capture|screenshot|snap|record|video|convert|download|artifact|plot|chart|diagram|pdf|docx|xlsx|pptx|edit|patch|image|media)/i;

const STRUCTURED_PATH_KEYS = new Set([
  "path",
  "file_path",
  "filepath",
  "output_path",
  "outputpath",
  "target_path",
  "targetpath",
  "save_path",
  "savepath",
  "destination",
  "dest",
  "filename",
  "file_name",
  "uri",
  "url",
  "image_url",
  "imageurl",
  "video_url",
  "videourl",
  "data_uri",
  "datauri",
]);

const CONTENT_PAYLOAD_KEYS = new Set([
  "content",
  "markdown",
  "text",
  "html",
  "body",
  "new_str",
  "newStr",
]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function normalizeMime(mimeType: string | null | undefined): string {
  if (!mimeType) return "";
  return mimeType.split(";", 1)[0]?.trim().toLowerCase() ?? "";
}

export function extractFileExtension(rawPathOrUrl: string | null | undefined): string | null {
  if (!rawPathOrUrl) return null;
  let cleaned = rawPathOrUrl.trim();
  if (!cleaned) return null;
  if (cleaned.startsWith("<") && cleaned.endsWith(">")) {
    cleaned = cleaned.slice(1, -1).trim();
  }
  if (/^data:/i.test(cleaned)) return null;
  if (/^(?:https?:|file:|\/\/)/i.test(cleaned)) {
    try {
      cleaned = new URL(cleaned, "https://assets.invalid").pathname;
    } catch {
      cleaned = cleaned.split(/[?#]/, 1)[0] ?? cleaned;
    }
  } else {
    cleaned = cleaned.split(/[?#]/, 1)[0] ?? cleaned;
  }
  try {
    cleaned = decodeURIComponent(cleaned);
  } catch {
    // Keep raw path when percent-encoding is partial.
  }
  const normalized = cleaned.replace(/\\/g, "/");
  const baseName = normalized.split("/").at(-1) ?? "";
  const dotIndex = baseName.lastIndexOf(".");
  if (dotIndex <= 0 || dotIndex === baseName.length - 1) return null;
  const ext = baseName.slice(dotIndex + 1).toLowerCase();
  return /^[a-z0-9]{1,10}$/.test(ext) ? ext : null;
}

export function classifySessionAsset(input: {
  readonly path?: string | null | undefined;
  readonly mimeType?: string | null | undefined;
  readonly attachmentType?: string | null | undefined;
  readonly isExternalUrl?: boolean | undefined;
}): SessionAssetCategory | null {
  const mime = normalizeMime(input.mimeType);
  const ext = extractFileExtension(input.path);

  if (ext !== null) {
    if (SESSION_ASSET_IMAGE_EXTENSIONS.has(ext)) return "image";
    if (SESSION_ASSET_VIDEO_EXTENSIONS.has(ext)) return "video";
    if (SESSION_ASSET_DOCUMENT_EXTENSIONS.has(ext)) {
      if (input.isExternalUrl && (ext === "html" || ext === "htm")) {
        return null;
      }
      return "document";
    }
    // Non-asset explicit extension (e.g. .ts, .tsx, .py, .json): only allow strong binary/media MIME overrides.
    if (input.attachmentType === "image" || mime.startsWith("image/")) return "image";
    if (mime.startsWith("video/")) return "video";
    if (STRONG_DOCUMENT_MIME_TYPES.has(mime)) return "document";
    return null;
  }

  if (input.attachmentType === "image" || mime.startsWith("image/")) return "image";
  if (mime.startsWith("video/")) return "video";
  if (STRONG_DOCUMENT_MIME_TYPES.has(mime) || TEXT_DOCUMENT_MIME_TYPES.has(mime)) {
    return "document";
  }
  return null;
}

export function resolveSafeMediaPreviewUrl(url: string | null | undefined): string | null {
  if (!url) return null;
  const trimmed = url.trim();
  if (!trimmed) return null;
  if (trimmed.startsWith("/")) {
    return trimmed.startsWith("//") ? null : trimmed;
  }
  if (/^blob:/i.test(trimmed)) return trimmed;
  if (/^data:(?:image|video)\/[\w.+-]+(?:;[\w=.-]+)*,/i.test(trimmed)) return trimmed;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol === "http:" || parsed.protocol === "https:") {
      return parsed.toString();
    }
  } catch {
    return null;
  }
  return null;
}

export function formatSessionAssetSize(bytes: number | null | undefined): string {
  if (typeof bytes !== "number" || !Number.isFinite(bytes) || bytes <= 0) {
    return "";
  }
  if (bytes < 1024) return `${Math.round(bytes)} B`;
  const kb = bytes / 1024;
  if (kb < 1024) return `${kb >= 100 ? Math.round(kb) : kb.toFixed(1)} KB`;
  const mb = kb / 1024;
  if (mb < 1024) return `${mb >= 100 ? Math.round(mb) : mb.toFixed(1)} MB`;
  const gb = mb / 1024;
  return `${gb.toFixed(1)} GB`;
}

export function resolveAssetFormatBadge(input: {
  readonly category: SessionAssetCategory;
  readonly source: SessionAssetSource;
  readonly path?: string | null | undefined;
  readonly mimeType?: string | null | undefined;
}): string {
  if (input.source === "plan") return "PLAN";
  const ext = extractFileExtension(input.path);
  if (ext) return ext.slice(0, 5).toUpperCase();
  const mime = normalizeMime(input.mimeType);
  if (mime === "application/pdf") return "PDF";
  if (mime === "text/markdown" || mime === "text/x-markdown") return "MD";
  if (mime === "text/csv" || mime === "application/csv") return "CSV";
  if (mime === "text/plain") return "TXT";
  if (mime === "text/html") return "HTML";
  if (mime.includes("wordprocessingml") || mime === "application/msword") return "DOCX";
  if (mime.includes("spreadsheetml") || mime === "application/vnd.ms-excel") return "XLSX";
  if (mime.includes("presentationml") || mime === "application/vnd.ms-powerpoint") return "PPTX";
  if (mime.startsWith("image/")) {
    const sub = mime.slice("image/".length).split("+", 1)[0] ?? "IMG";
    return sub === "jpeg" ? "JPG" : sub.slice(0, 5).toUpperCase();
  }
  if (mime.startsWith("video/")) {
    const sub = mime.slice("video/".length).split("+", 1)[0] ?? "VIDEO";
    return sub === "quicktime"
      ? "MOV"
      : sub === "x-matroska"
        ? "MKV"
        : sub.slice(0, 5).toUpperCase();
  }
  return input.category === "document" ? "DOC" : input.category === "video" ? "VIDEO" : "IMG";
}

function toTimestampInfo(value: unknown): { readonly iso: string | null; readonly ms: number } {
  if (value === null || value === undefined) return { iso: null, ms: 0 };
  if (DateTime.isDateTime(value)) {
    const ms = DateTime.toEpochMillis(value);
    return { iso: DateTime.formatIso(value), ms: Number.isFinite(ms) ? ms : 0 };
  }
  if (value instanceof Date) {
    const ms = value.getTime();
    return Number.isFinite(ms) ? { iso: value.toISOString(), ms } : { iso: null, ms: 0 };
  }
  if (typeof value === "string" && value.trim()) {
    const ms = Date.parse(value);
    return Number.isFinite(ms) ? { iso: value.trim(), ms } : { iso: value.trim(), ms: 0 };
  }
  if (typeof value === "number" && Number.isFinite(value) && value > 0) {
    return { iso: new Date(value).toISOString(), ms: value };
  }
  return { iso: null, ms: 0 };
}

function normalizeSlashes(raw: string): string {
  return raw.replace(/\\/g, "/").replace(/\/+/g, "/");
}

function stripSurroundingDelimiters(raw: string): string {
  let text = raw.trim();
  if (text.startsWith("<") && text.endsWith(">")) {
    text = text.slice(1, -1).trim();
  }
  if (
    (text.startsWith('"') && text.endsWith('"')) ||
    (text.startsWith("'") && text.endsWith("'"))
  ) {
    text = text.slice(1, -1).trim();
  }
  return text.replace(/[),.;:]+$/, "");
}

function isExternalHttpUrl(raw: string): boolean {
  return /^https?:\/\//i.test(raw.trim());
}

interface NormalizedPathResult {
  readonly normalizedPath: string;
  readonly relativePath: string | null;
  readonly filePath: string;
  readonly fileName: string;
  readonly dirPath: string;
}

function normalizeLocalAssetPath(
  rawPath: string,
  workspaceRoot: string | null | undefined,
): NormalizedPathResult | null {
  let cleaned = stripSurroundingDelimiters(rawPath);
  if (!cleaned || isExternalHttpUrl(cleaned) || /^data:/i.test(cleaned)) return null;

  if (/^file:\/\//i.test(cleaned)) {
    cleaned = cleaned.replace(/^file:\/\/\/?/i, "");
    try {
      cleaned = decodeURIComponent(cleaned);
    } catch {
      // Keep raw path
    }
    if (/^\/[A-Za-z]:\//.test(cleaned)) {
      cleaned = cleaned.slice(1);
    } else if (!/^[A-Za-z]:\//.test(cleaned) && !cleaned.startsWith("/")) {
      cleaned = `/${cleaned}`;
    }
  }

  cleaned = cleaned.split(/[?#]/, 1)[0] ?? cleaned;
  cleaned = normalizeSlashes(cleaned).replace(/^\.\//, "");
  if (!cleaned || cleaned === "." || cleaned === "/") return null;

  let relativePath: string | null = null;
  if (workspaceRoot?.trim()) {
    const normRoot = normalizeSlashes(workspaceRoot.trim()).replace(/\/+$/, "");
    const rootWithSlash = `${normRoot}/`;
    const isWindowsDrive = /^[A-Za-z]:\//.test(normRoot);
    const matchesRoot = isWindowsDrive
      ? cleaned.toLowerCase().startsWith(rootWithSlash.toLowerCase())
      : cleaned.startsWith(rootWithSlash);
    if (matchesRoot) {
      relativePath = cleaned.slice(rootWithSlash.length);
    }
  }

  const isAbsolute =
    cleaned.startsWith("/") || /^[A-Za-z]:\//.test(cleaned) || cleaned.startsWith("~/");
  if (relativePath === null && !isAbsolute) {
    relativePath = cleaned;
  }

  const effectivePath = relativePath ?? cleaned;
  const slashIndex = effectivePath.lastIndexOf("/");
  const fileName = slashIndex >= 0 ? effectivePath.slice(slashIndex + 1) : effectivePath;
  const dirPath = slashIndex >= 0 ? effectivePath.slice(0, slashIndex) : "";
  if (!fileName) return null;

  return {
    normalizedPath: effectivePath,
    relativePath,
    filePath: effectivePath,
    fileName,
    dirPath,
  };
}

function extractFirstMarkdownHeading(markdown: string): string | null {
  for (const line of markdown.split(/\r?\n/)) {
    const match = /^\s*#{1,3}\s+(.+?)\s*$/.exec(line);
    if (match?.[1]) {
      const title = match[1].replace(/[*_`]/g, "").trim();
      if (title) return title;
    }
  }
  return null;
}

function stripFencedCodeBlocks(text: string): string {
  return text.replace(/```[\s\S]*?```/g, " ").replace(/~~~[\s\S]*?~~~/g, " ");
}

function buildWorkspaceMediaResource(
  category: SessionAssetCategory,
  path: string,
  input: CollectSessionAssetsInput,
): AssetResource | null {
  if (category !== "image" && category !== "video") return null;
  if (input.isServerThread && input.threadId) {
    return {
      _tag: "media-file",
      threadId: input.threadId,
      path,
    };
  }
  if (input.workspaceRoot?.trim()) {
    return {
      _tag: "draft-workspace-file",
      cwd: input.workspaceRoot.trim(),
      path,
    };
  }
  return null;
}

function inferMimeFromPath(
  path: string | null | undefined,
  explicitMime?: string | null,
): string | null {
  const normalizedExplicit = normalizeMime(explicitMime);
  if (normalizedExplicit) return normalizedExplicit;
  const ext = extractFileExtension(path);
  return ext ? (MIME_BY_EXTENSION[ext] ?? null) : null;
}

function isMarkdownLikePath(path: string | null | undefined): boolean {
  const ext = extractFileExtension(path);
  return ext === "md" || ext === "mdx" || ext === "txt";
}

function urlDisplayName(rawUrl: string): {
  readonly fileName: string;
  readonly host: string | null;
} {
  try {
    const parsed = new URL(rawUrl);
    const segment = decodeURIComponent(parsed.pathname.split("/").filter(Boolean).at(-1) ?? "");
    return {
      fileName: segment || parsed.hostname,
      host: parsed.hostname || null,
    };
  } catch {
    return { fileName: rawUrl, host: null };
  }
}

function hashShort(value: string): string {
  let hash = 2166136261;
  for (let i = 0; i < value.length; i += 1) {
    hash ^= value.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return (hash >>> 0).toString(36);
}

interface MutableAssetDraft {
  id: string;
  category: SessionAssetCategory;
  title: string;
  subtitle: string | null;
  relativePath: string | null;
  filePath: string | null;
  source: SessionAssetSource;
  formatBadge: string;
  mimeType: string | null;
  sizeBytes: number | null;
  previewUrl: string | null;
  assetId: string | null;
  assetResource: AssetResource | null;
  markdown: string | null;
  attachment: ChatAttachment | null;
  createdAt: string | null;
  sortTimestampMs: number;
  sortOrder: number;
}

const ALL_ASSET_EXT_PATTERN = [
  ...SESSION_ASSET_DOCUMENT_EXTENSIONS,
  ...SESSION_ASSET_VIDEO_EXTENSIONS,
  ...SESSION_ASSET_IMAGE_EXTENSIONS,
].join("|");

const MARKDOWN_IMAGE_RE = /!\[([^\]]*)\]\(([^)\n]+)\)/g;
const MARKDOWN_LINK_RE = /(?<!!)\[([^\]]+)\]\(([^)\n]+)\)/g;
const INLINE_CODE_PATH_RE = new RegExp(
  "`([^`\\n]+\\.(?:" + ALL_ASSET_EXT_PATTERN + ")(?:#[^`\\n]*)?)`",
  "gi",
);
const BARE_URL_ASSET_RE = new RegExp(
  "(?:https?|file):\\/\\/[^\\s<>)\"'`]+\\.(?:" + ALL_ASSET_EXT_PATTERN + ")(?:[?#][^\\s<>)\"'`]*)?",
  "gi",
);
const DATA_MEDIA_URI_RE = /data:(image|video)\/[\w.+-]+;base64,[A-Za-z0-9+/=]{16,}/gi;
const COMMAND_PATH_TOKEN_RE = new RegExp(
  "(?:^|[\\s\"'=:(])((?:[A-Za-z]:[\\\\/]|\\.{0,2}[\\\\/])?[A-Za-z0-9_./\\\\-]+\\.(?:" +
    ALL_ASSET_EXT_PATTERN +
    "))(?=$|[\\s\"',);:])",
  "gi",
);

export function collectSessionAssets(
  input: CollectSessionAssetsInput,
): ReadonlyArray<SessionAssetItem> {
  const byKey = new Map<string, MutableAssetDraft>();
  let orderCounter = 0;

  const upsert = (key: string, candidate: Omit<MutableAssetDraft, "id" | "sortOrder">): void => {
    orderCounter += 1;
    const existing = byKey.get(key);
    if (!existing) {
      byKey.set(key, {
        ...candidate,
        id: key,
        sortOrder: orderCounter,
      });
      return;
    }

    if (SOURCE_PRIORITY[candidate.source] > SOURCE_PRIORITY[existing.source]) {
      existing.source = candidate.source;
      existing.formatBadge = candidate.formatBadge;
    }
    if (!existing.title && candidate.title) {
      existing.title = candidate.title;
    }
    if (!existing.subtitle && candidate.subtitle) {
      existing.subtitle = candidate.subtitle;
    }
    if (!existing.relativePath && candidate.relativePath) {
      existing.relativePath = candidate.relativePath;
    }
    if (!existing.filePath && candidate.filePath) {
      existing.filePath = candidate.filePath;
    }
    if (!existing.mimeType && candidate.mimeType) {
      existing.mimeType = candidate.mimeType;
    }
    if (existing.sizeBytes === null && candidate.sizeBytes !== null) {
      existing.sizeBytes = candidate.sizeBytes;
    }
    if (!existing.previewUrl && candidate.previewUrl) {
      existing.previewUrl = candidate.previewUrl;
    }
    if (!existing.assetId && candidate.assetId) {
      existing.assetId = candidate.assetId;
    }
    if (!existing.assetResource && candidate.assetResource) {
      existing.assetResource = candidate.assetResource;
    }
    if (
      candidate.markdown &&
      (!existing.markdown || candidate.markdown.length >= existing.markdown.length)
    ) {
      existing.markdown = candidate.markdown;
    }
    if (!existing.attachment && candidate.attachment) {
      existing.attachment = candidate.attachment;
    }
    if (candidate.sortTimestampMs > existing.sortTimestampMs) {
      existing.sortTimestampMs = candidate.sortTimestampMs;
      existing.createdAt = candidate.createdAt;
    }
    existing.sortOrder = Math.max(existing.sortOrder, orderCounter);
  };

  const addLocalOrUrlTarget = (params: {
    readonly rawTarget: string;
    readonly label?: string | null;
    readonly source: SessionAssetSource;
    readonly mimeType?: string | null;
    readonly markdown?: string | null;
    readonly timestamp: { readonly iso: string | null; readonly ms: number };
  }): void => {
    const cleaned = stripSurroundingDelimiters(params.rawTarget);
    if (!cleaned) return;

    // 1. Data URI media
    if (/^data:(image|video)\//i.test(cleaned)) {
      const safeUrl = resolveSafeMediaPreviewUrl(cleaned);
      if (!safeUrl) return;
      const mime = /^data:([^;,]+)/i.exec(safeUrl)?.[1]?.toLowerCase() ?? null;
      const category: SessionAssetCategory = mime?.startsWith("video/") ? "video" : "image";
      const key = `data:${category}:${hashShort(safeUrl.slice(0, 256))}:${safeUrl.length}`;
      upsert(key, {
        category,
        title:
          params.label?.trim() ||
          (category === "video" ? m(GENERATED_VIDEO_TITLE_MSG) : m(GENERATED_IMAGE_TITLE_MSG)),
        subtitle: mime,
        relativePath: null,
        filePath: null,
        source: params.source,
        formatBadge: resolveAssetFormatBadge({ category, source: params.source, mimeType: mime }),
        mimeType: mime,
        sizeBytes: null,
        previewUrl: safeUrl,
        assetId: null,
        assetResource: null,
        markdown: null,
        attachment: null,
        createdAt: params.timestamp.iso,
        sortTimestampMs: params.timestamp.ms,
      });
      return;
    }

    // 2. External http(s) URL
    if (isExternalHttpUrl(cleaned)) {
      const safeUrl = resolveSafeMediaPreviewUrl(cleaned);
      if (!safeUrl) return;
      const category = classifySessionAsset({
        path: safeUrl,
        mimeType: params.mimeType,
        isExternalUrl: true,
      });
      if (!category) return;
      const { fileName, host } = urlDisplayName(safeUrl);
      const mime = inferMimeFromPath(safeUrl, params.mimeType);
      const key = `url:${category}:${safeUrl}`;
      upsert(key, {
        category,
        title: params.label?.trim() || fileName,
        subtitle: host,
        relativePath: null,
        filePath: safeUrl,
        source: params.source,
        formatBadge: resolveAssetFormatBadge({
          category,
          source: params.source,
          path: safeUrl,
          mimeType: mime,
        }),
        mimeType: mime,
        sizeBytes: null,
        previewUrl: safeUrl,
        assetId: null,
        assetResource: null,
        markdown: null,
        attachment: null,
        createdAt: params.timestamp.iso,
        sortTimestampMs: params.timestamp.ms,
      });
      return;
    }

    // 3. Local / workspace file path
    const normalized = normalizeLocalAssetPath(cleaned, input.workspaceRoot);
    if (!normalized) return;
    const category = classifySessionAsset({
      path: normalized.normalizedPath,
      mimeType: params.mimeType,
    });
    if (!category) return;
    const mime = inferMimeFromPath(normalized.normalizedPath, params.mimeType);
    const key = `path:${category}:${normalized.normalizedPath.toLowerCase()}`;
    const labelText = params.label?.trim();
    const title =
      labelText && labelText.length <= 80 && !/^(?:link|here|view|open|click)$/i.test(labelText)
        ? labelText
        : normalized.fileName;

    upsert(key, {
      category,
      title,
      subtitle: normalized.dirPath || null,
      relativePath: normalized.relativePath,
      filePath: normalized.filePath,
      source: params.source,
      formatBadge: resolveAssetFormatBadge({
        category,
        source: params.source,
        path: normalized.normalizedPath,
        mimeType: mime,
      }),
      mimeType: mime,
      sizeBytes: null,
      previewUrl: null,
      assetId: null,
      assetResource: buildWorkspaceMediaResource(category, normalized.filePath, input),
      markdown:
        category === "document" && isMarkdownLikePath(normalized.normalizedPath)
          ? (params.markdown ?? null)
          : null,
      attachment: null,
      createdAt: params.timestamp.iso,
      sortTimestampMs: params.timestamp.ms,
    });
  };

  const addAttachment = (
    attachment: ChatAttachment,
    timestamp: { readonly iso: string | null; readonly ms: number },
  ): void => {
    const category = classifySessionAsset({
      path: attachment.name,
      mimeType: attachment.mimeType,
      attachmentType: attachment.type,
    });
    if (!category) return;
    const key = `attachment:${attachment.id}`;
    const mime = inferMimeFromPath(attachment.name, attachment.mimeType);
    const resource: AssetResource = {
      _tag: "attachment",
      attachmentId: attachment.id,
      fileName: attachment.name,
      mimeType: attachment.mimeType,
      disposition: "inline",
    };
    upsert(key, {
      category,
      title: attachment.name,
      subtitle: formatSessionAssetSize(attachment.sizeBytes) || mime,
      relativePath: null,
      filePath: null,
      source: "attachment",
      formatBadge: resolveAssetFormatBadge({
        category,
        source: "attachment",
        path: attachment.name,
        mimeType: mime,
      }),
      mimeType: mime,
      sizeBytes: attachment.sizeBytes,
      previewUrl: null,
      assetId: attachment.id,
      assetResource: resource,
      markdown: null,
      attachment,
      createdAt: timestamp.iso,
      sortTimestampMs: timestamp.ms,
    });
  };

  const scanTextForAssets = (
    rawText: string,
    source: SessionAssetSource,
    timestamp: { readonly iso: string | null; readonly ms: number },
    options?: { readonly scanCommandPaths?: boolean },
  ): void => {
    if (!rawText.trim()) return;
    const cleaned = stripFencedCodeBlocks(rawText);

    for (const match of cleaned.matchAll(MARKDOWN_IMAGE_RE)) {
      const alt = match[1] ?? "";
      const target = match[2] ?? "";
      if (target) {
        addLocalOrUrlTarget({ rawTarget: target, label: alt || null, source, timestamp });
      }
    }

    for (const match of cleaned.matchAll(MARKDOWN_LINK_RE)) {
      const label = match[1] ?? "";
      const target = match[2] ?? "";
      if (target) {
        addLocalOrUrlTarget({ rawTarget: target, label: label || null, source, timestamp });
      }
    }

    for (const match of cleaned.matchAll(INLINE_CODE_PATH_RE)) {
      const target = match[1] ?? "";
      if (target) {
        addLocalOrUrlTarget({ rawTarget: target, source, timestamp });
      }
    }

    for (const match of cleaned.matchAll(BARE_URL_ASSET_RE)) {
      const target = match[0] ?? "";
      if (target) {
        addLocalOrUrlTarget({ rawTarget: target, source, timestamp });
      }
    }

    for (const match of cleaned.matchAll(DATA_MEDIA_URI_RE)) {
      const target = match[0] ?? "";
      if (target) {
        addLocalOrUrlTarget({ rawTarget: target, source, timestamp });
      }
    }

    if (options?.scanCommandPaths) {
      for (const match of cleaned.matchAll(COMMAND_PATH_TOKEN_RE)) {
        const token = match[1] ?? "";
        if (!token || token.startsWith("-")) continue;
        addLocalOrUrlTarget({ rawTarget: token, source, timestamp });
      }
    }
  };

  const scanUnknownStructuredValue = (
    value: unknown,
    source: SessionAssetSource,
    timestamp: { readonly iso: string | null; readonly ms: number },
    depth = 0,
    allowPlainPathKeys = true,
  ): void => {
    if (depth > 5 || value === null || value === undefined) return;
    if (typeof value === "string") {
      scanTextForAssets(value, source, timestamp, { scanCommandPaths: allowPlainPathKeys });
      return;
    }
    if (Array.isArray(value)) {
      for (const entry of value.slice(0, 64)) {
        scanUnknownStructuredValue(entry, source, timestamp, depth + 1, allowPlainPathKeys);
      }
      return;
    }
    if (!isRecord(value)) return;

    // Extract optional companion content for write-file style inputs
    let inlineMarkdown: string | null = null;
    for (const contentKey of CONTENT_PAYLOAD_KEYS) {
      const candidate = value[contentKey];
      if (typeof candidate === "string" && candidate.trim().length > 0) {
        inlineMarkdown = candidate;
        break;
      }
    }

    for (const [key, entry] of Object.entries(value)) {
      const lowerKey = key.toLowerCase();
      if (typeof entry === "string" && entry.trim()) {
        if (allowPlainPathKeys && STRUCTURED_PATH_KEYS.has(lowerKey)) {
          addLocalOrUrlTarget({
            rawTarget: entry,
            source,
            markdown: inlineMarkdown,
            timestamp,
          });
        } else if (
          lowerKey === "text" ||
          lowerKey === "message" ||
          lowerKey === "summary" ||
          lowerKey === "result"
        ) {
          scanTextForAssets(entry, source, timestamp, { scanCommandPaths: allowPlainPathKeys });
        }
      } else if (entry && typeof entry === "object") {
        scanUnknownStructuredValue(entry, source, timestamp, depth + 1, allowPlainPathKeys);
      }
    }
  };

  const projection = input.projection;

  const planTimestampsById = new Map<
    string,
    { readonly iso: string | null; readonly ms: number }
  >();
  for (const item of projection?.turnItems ?? []) {
    if (item.type === "proposed_plan") {
      const itemUpdatedAt = "updatedAt" in item ? item.updatedAt : undefined;
      planTimestampsById.set(
        item.planId,
        toTimestampInfo(item.completedAt ?? itemUpdatedAt ?? item.startedAt),
      );
    }
  }

  // 1. Plans from projection.plans (non-superseded proposed_plan)
  let planCounter = 0;
  for (const plan of projection?.plans ?? []) {
    if (plan.kind !== "proposed_plan" || plan.status === "superseded") continue;
    const markdown = plan.markdown.trim();
    if (!markdown) continue;
    planCounter += 1;
    const planRecord = plan as unknown as { updatedAt?: unknown; createdAt?: unknown };
    const ts =
      planTimestampsById.get(plan.id) ??
      toTimestampInfo(planRecord.updatedAt ?? planRecord.createdAt);
    const title = extractFirstMarkdownHeading(markdown) ?? `实施计划 #${planCounter}`;
    upsert(`plan:${plan.id}`, {
      category: "document",
      title,
      subtitle: plan.status === "completed" ? "completed" : "plan",
      relativePath: null,
      filePath: null,
      source: "plan",
      formatBadge: "PLAN",
      mimeType: "text/markdown",
      sizeBytes: null,
      previewUrl: null,
      assetId: null,
      assetResource: null,
      markdown: plan.markdown,
      attachment: null,
      createdAt: ts.iso,
      sortTimestampMs: ts.ms,
    });
  }

  // 2. Turn items (proposed_plan, file_change, dynamic_tool, command_execution, user/assistant messages, subagents)
  for (const item of projection?.turnItems ?? []) {
    const itemUpdatedAt = "updatedAt" in item ? item.updatedAt : undefined;
    const ts = toTimestampInfo(item.completedAt ?? itemUpdatedAt ?? item.startedAt);

    switch (item.type) {
      case "proposed_plan": {
        const markdown = item.markdown.trim();
        if (!markdown) break;
        const superseded = (projection?.plans ?? []).some(
          (p) => p.id === item.planId && p.status === "superseded",
        );
        if (superseded) break;
        planCounter += 1;
        const title = extractFirstMarkdownHeading(markdown) ?? `实施计划 #${planCounter}`;
        upsert(`plan:${item.planId}`, {
          category: "document",
          title,
          subtitle: "plan",
          relativePath: null,
          filePath: null,
          source: "plan",
          formatBadge: "PLAN",
          mimeType: "text/markdown",
          sizeBytes: null,
          previewUrl: null,
          assetId: null,
          assetResource: null,
          markdown: item.markdown,
          attachment: null,
          createdAt: ts.iso,
          sortTimestampMs: ts.ms,
        });
        break;
      }

      case "file_change": {
        const content = item.newStr ?? null;
        const normalizedPrimaryFile = item.fileName ? normalizeSlashes(item.fileName) : "";
        if (item.changes && item.changes.length > 0) {
          for (const change of item.changes) {
            if (/^delet/i.test(change.operation)) continue;
            const matchesPrimary =
              item.changes.length === 1 ||
              (normalizedPrimaryFile !== "" &&
                normalizeSlashes(change.path) === normalizedPrimaryFile);
            addLocalOrUrlTarget({
              rawTarget: change.path,
              source: "generated",
              mimeType: change.mimeType ?? null,
              markdown: matchesPrimary ? content : null,
              timestamp: ts,
            });
          }
        } else if (item.fileName) {
          addLocalOrUrlTarget({
            rawTarget: item.fileName,
            source: "generated",
            markdown: content,
            timestamp: ts,
          });
        }
        break;
      }

      case "dynamic_tool": {
        // 2a. Structured tool output images (reuse shared turnItemOutputImages + inline base64 data)
        const imageResources = turnItemOutputImages(item);
        const inlineImages = item.outputOmitted === true ? [] : toolOutputImages(item.output);
        const normalizedToolName = item.toolName?.trim()
          ? formatPrismuxMcpToolDisplayName(item.toolName.trim())
          : null;
        const toolLabel = item.title?.trim() || normalizedToolName || "Tool image";

        imageResources.forEach((resource, idx) => {
          const inline = inlineImages[idx];
          const mime = inline?.mimeType ?? "image/png";
          const dataUrl =
            inline?.data && inline.data.length > 0
              ? resolveSafeMediaPreviewUrl(`data:${mime};base64,${inline.data}`)
              : null;
          upsert(`tool-img:${item.id}:${idx}`, {
            category: "image",
            title: imageResources.length > 1 ? `${toolLabel} #${idx + 1}` : toolLabel,
            subtitle: normalizedToolName,
            relativePath: null,
            filePath: null,
            source: "tool",
            formatBadge: resolveAssetFormatBadge({
              category: "image",
              source: "tool",
              mimeType: mime,
            }),
            mimeType: mime,
            sizeBytes: null,
            previewUrl: dataUrl,
            assetId: `${item.id}:${idx}`,
            assetResource: resource,
            markdown: null,
            attachment: null,
            createdAt: ts.iso,
            sortTimestampMs: ts.ms,
          });
        });

        // 2b. Viewed image path if explicitly reported by provider
        if (item.viewedImagePath) {
          addLocalOrUrlTarget({
            rawTarget: item.viewedImagePath,
            source: "tool",
            timestamp: ts,
          });
        }

        // 2c. Write/generate/record tool inputs & all structured outputs
        const nameHint = `${item.toolName ?? ""} ${item.title ?? ""}`;
        const hasContentPayload =
          isRecord(item.input) &&
          Object.keys(item.input).some(
            (key) =>
              CONTENT_PAYLOAD_KEYS.has(key.toLowerCase()) &&
              typeof item.input === "object" &&
              item.input !== null &&
              typeof (item.input as Record<string, unknown>)[key] === "string",
          );
        const isWriteLikeTool = WRITE_LIKE_TOOL_NAME_RE.test(nameHint) || hasContentPayload;
        if (isWriteLikeTool && item.input !== undefined) {
          scanUnknownStructuredValue(item.input, "generated", ts, 0, true);
        }
        if (item.outputOmitted !== true && item.output !== undefined) {
          scanUnknownStructuredValue(item.output, "tool", ts, 0, true);
        }
        break;
      }

      case "command_execution": {
        if (item.outputOmitted !== true && item.output) {
          scanTextForAssets(item.output, "tool", ts, { scanCommandPaths: true });
        }
        if (item.input) {
          // Extract explicit redirection or -o / --output targets from command input
          const redirectMatches = item.input.matchAll(
            /(?:--output(?:=|\s+)|-o\s+|>\s*)(["']?[^\s"']+\.[A-Za-z0-9]{1,8}["']?)/gi,
          );
          for (const match of redirectMatches) {
            if (match[1]) {
              addLocalOrUrlTarget({
                rawTarget: match[1],
                source: "generated",
                timestamp: ts,
              });
            }
          }
        }
        break;
      }

      case "user_message": {
        for (const attachment of item.attachments ?? []) {
          addAttachment(attachment, ts);
        }
        break;
      }

      case "assistant_message": {
        for (const attachment of item.attachments ?? []) {
          addAttachment(attachment, ts);
        }
        if ("text" in item && typeof item.text === "string" && item.text) {
          scanTextForAssets(item.text, "generated", ts);
        }
        break;
      }

      case "subagent": {
        if (item.result) {
          scanTextForAssets(item.result, "generated", ts);
        }
        break;
      }

      default:
        break;
    }
  }

  // 3. Projection messages (attachments + assistant message links/images)
  for (const message of projection?.messages ?? []) {
    const ts = toTimestampInfo(message.updatedAt ?? message.createdAt);
    for (const attachment of message.attachments ?? []) {
      addAttachment(attachment, ts);
    }
    if (message.role === "assistant" && message.text) {
      scanTextForAssets(message.text, "generated", ts);
    }
  }

  // 4. Projection subagent results (in case subagents carry result outside turnItems)
  for (const subagent of projection?.subagents ?? []) {
    const subRecord = subagent as unknown as Record<string, unknown>;
    if (typeof subRecord.result === "string" && subRecord.result.trim()) {
      const ts = toTimestampInfo(subRecord.completedAt ?? subRecord.updatedAt);
      scanTextForAssets(subRecord.result, "generated", ts);
    }
  }

  // 5. Projection checkpoints (catches session-modified doc/video/image files)
  for (const checkpoint of projection?.checkpoints ?? []) {
    const ts = toTimestampInfo(checkpoint.capturedAt);
    for (const file of checkpoint.files) {
      addLocalOrUrlTarget({
        rawTarget: file.path,
        source: "generated",
        timestamp: ts,
      });
    }
  }

  // 6. Explicit threadAttachments + live composer draft attachments
  const nowFallback = { iso: null, ms: 0 };
  for (const attachment of input.threadAttachments ?? []) {
    addAttachment(attachment, nowFallback);
  }

  for (const img of input.draftImages ?? []) {
    const key = `attachment:${img.id}`;
    const mime = inferMimeFromPath(img.name, img.mimeType) ?? "image/png";
    const safePreview = resolveSafeMediaPreviewUrl(img.previewUrl);
    upsert(key, {
      category: "image",
      title: img.name,
      subtitle: formatSessionAssetSize(img.sizeBytes) || mime,
      relativePath: null,
      filePath: null,
      source: "attachment",
      formatBadge: resolveAssetFormatBadge({
        category: "image",
        source: "attachment",
        path: img.name,
        mimeType: mime,
      }),
      mimeType: mime,
      sizeBytes: img.sizeBytes,
      previewUrl: safePreview,
      assetId: img.id,
      assetResource: null,
      markdown: null,
      attachment: null,
      createdAt: null,
      sortTimestampMs: 0,
    });
  }

  for (const file of input.draftFiles ?? []) {
    const category = classifySessionAsset({
      path: file.name,
      mimeType: file.mimeType,
      attachmentType: "file",
    });
    if (!category) continue;
    const attachmentId = file.uploadedAttachmentId ?? file.id;
    const key = `attachment:${attachmentId}`;
    const mime = inferMimeFromPath(file.name, file.mimeType);
    const resource: AssetResource | null = file.uploadedAttachmentId
      ? {
          _tag: "attachment",
          attachmentId: file.uploadedAttachmentId,
          fileName: file.name,
          mimeType: file.mimeType,
          disposition: "inline",
        }
      : null;
    upsert(key, {
      category,
      title: file.name,
      subtitle: formatSessionAssetSize(file.sizeBytes) || mime,
      relativePath: null,
      filePath: null,
      source: "attachment",
      formatBadge: resolveAssetFormatBadge({
        category,
        source: "attachment",
        path: file.name,
        mimeType: mime,
      }),
      mimeType: mime,
      sizeBytes: file.sizeBytes,
      previewUrl: null,
      assetId: attachmentId,
      assetResource: resource,
      markdown: null,
      attachment: null,
      createdAt: null,
      sortTimestampMs: 0,
    });
  }

  return Array.from(byKey.values()).toSorted((a, b) => {
    if (a.sortTimestampMs !== b.sortTimestampMs) {
      return b.sortTimestampMs - a.sortTimestampMs;
    }
    if (a.sortOrder !== b.sortOrder) {
      return b.sortOrder - a.sortOrder;
    }
    return a.title.localeCompare(b.title);
  });
}

export function countSessionAssetsByCategory(
  items: ReadonlyArray<SessionAssetItem>,
): SessionAssetCategoryCounts {
  let document = 0;
  let video = 0;
  let image = 0;
  for (const item of items) {
    if (item.category === "document") document += 1;
    else if (item.category === "video") video += 1;
    else if (item.category === "image") image += 1;
  }
  return {
    all: items.length,
    document,
    video,
    image,
  };
}

export function filterSessionAssets(
  items: ReadonlyArray<SessionAssetItem>,
  filter: SessionAssetFilter,
  query = "",
): ReadonlyArray<SessionAssetItem> {
  const normalizedQuery = query.trim().toLowerCase();
  return items.filter((item) => {
    if (filter !== "all" && item.category !== filter) return false;
    if (!normalizedQuery) return true;
    const haystack = [
      item.title,
      item.relativePath ?? "",
      item.filePath ?? "",
      item.subtitle ?? "",
      item.formatBadge,
    ]
      .join(" ")
      .toLowerCase();
    return haystack.includes(normalizedQuery);
  });
}
