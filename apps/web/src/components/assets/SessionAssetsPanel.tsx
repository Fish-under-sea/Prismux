/* oxlint-disable shadcn/no-unknown-classes -- scoped panel styles live in ./sessionAssets.css (index.css is outside Track 3 scope) */
import type {
  AssetResource,
  ChatAttachment,
  ChatFileAttachment,
  EnvironmentId,
  ScopedThreadRef,
} from "@prismux/core-contracts";
import { msg, useLocale, useMessages } from "gt-react";
import {
  ArrowUpRightIcon,
  CheckIcon,
  ChevronLeftIcon,
  ChevronRightIcon,
  CopyIcon,
  ExternalLinkIcon,
  FileSpreadsheetIcon,
  FileTextIcon,
  FilmIcon,
  FolderOpenIcon,
  ImageIcon,
  LibraryIcon,
  Maximize2Icon,
  PlayIcon,
  PresentationIcon,
  ScrollTextIcon,
  SearchIcon,
  XIcon,
} from "lucide-react";
import { type KeyboardEvent as ReactKeyboardEvent, type UIEvent, useRef, useState } from "react";

import { useAssetUrls } from "~/assets/assetUrls";
import { useComposerDraftStore, type DraftId } from "~/composerDraftStore";
import { readLocalApi } from "~/localApi";
import ChatMarkdown from "../ChatMarkdown";
import { Button } from "../ui/button";
import {
  Dialog,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../ui/dialog";
import {
  collectSessionAssets,
  countSessionAssetsByCategory,
  filterSessionAssets,
  formatSessionAssetSize,
  resolveSafeMediaPreviewUrl,
  type SessionAssetDraftFileInput,
  type SessionAssetDraftImageInput,
  type SessionAssetFilter,
  type SessionAssetItem,
  type SessionAssetsProjectionLike,
  type SessionAssetSource,
} from "./sessionAssets.logic";
import "./sessionAssets.css";

const EMPTY_ASSET_RESOURCES: ReadonlyArray<AssetResource> = Object.freeze([]);
const EMPTY_DRAFT_IMAGES: ReadonlyArray<SessionAssetDraftImageInput> = Object.freeze([]);
const EMPTY_DRAFT_FILES: ReadonlyArray<SessionAssetDraftFileInput> = Object.freeze([]);

const ASSETS_MSG = {
  title: msg("Session assets"),
  all: msg("All"),
  documents: msg("Documents"),
  videos: msg("Videos"),
  images: msg("Images"),
  searchPlaceholder: msg("Search documents, videos, or images…"),
  clearSearch: msg("Clear search"),
  emptyAllTitle: msg("No session assets yet"),
  emptyAllDesc: msg(
    "Documents, plans, videos, images, and attachments produced in this conversation will be collected here.",
  ),
  emptyDocuments: msg("No documents in this session"),
  emptyVideos: msg("No videos in this session"),
  emptyImages: msg("No images in this session"),
  emptySearch: msg("No assets match your search"),
  showAllAssets: msg("Show all assets"),
  openInFiles: msg("Open in Files"),
  openExternally: msg("Open externally"),
  copyPath: msg("Copy path"),
  copied: msg("Copied"),
  preview: msg("Preview"),
  playVideo: msg("Play video"),
  collapsePlayer: msg("Collapse player"),
  expandPlayer: msg("Expand player"),
  copyMarkdown: msg("Copy Markdown"),
  sourcePlan: msg("Plan"),
  sourceGenerated: msg("Generated"),
  sourceTool: msg("Tool output"),
  sourceAttachment: msg("Attachment"),
  videoUnavailable: msg("Video preview unavailable in this view."),
  imageUnavailable: msg("Image preview unavailable"),
  previousImage: msg("Previous image"),
  nextImage: msg("Next image"),
  noInlineMarkdown: msg(
    "No inline Markdown preview available. Open this file in the Files panel to inspect it.",
  ),
} as const;

/* oxlint-disable prismux/no-untranslated-copy -- inline zh fallback table for newly registered msg() entries before integration-phase gt generate */
const ZH_FALLBACKS: Readonly<Record<keyof typeof ASSETS_MSG, string>> = {
  title: "会话资产",
  all: "全部",
  documents: "文档",
  videos: "视频",
  images: "图片",
  searchPlaceholder: "搜索文档、视频或图片…",
  clearSearch: "清空搜索",
  emptyAllTitle: "当前会话暂无资产",
  emptyAllDesc: "本会话生成的文档、计划方案、视频、截图与附件会自动归类汇总到这里。",
  emptyDocuments: "当前会话暂无文档",
  emptyVideos: "当前会话暂无视频",
  emptyImages: "当前会话暂无图片",
  emptySearch: "未找到匹配的会话资产",
  showAllAssets: "查看全部资产",
  openInFiles: "在文件面板打开",
  openExternally: "外部打开",
  copyPath: "复制路径",
  copied: "已复制",
  preview: "预览",
  playVideo: "播放视频",
  collapsePlayer: "收起播放器",
  expandPlayer: "放大播放",
  copyMarkdown: "复制 Markdown",
  sourcePlan: "计划",
  sourceGenerated: "生成",
  sourceTool: "工具输出",
  sourceAttachment: "附件",
  videoUnavailable: "当前视图暂无法直接播放该视频，可打开文件或复制路径查看。",
  imageUnavailable: "图片预览暂不可用",
  previousImage: "上一张图片",
  nextImage: "下一张图片",
  noInlineMarkdown: "暂无内联 Markdown 正文，可在右侧文件面板打开查看完整文档。",
};

const EN_SOURCES: Readonly<Record<keyof typeof ASSETS_MSG, string>> = {
  title: "Session assets",
  all: "All",
  documents: "Documents",
  videos: "Videos",
  images: "Images",
  searchPlaceholder: "Search documents, videos, or images…",
  clearSearch: "Clear search",
  emptyAllTitle: "No session assets yet",
  emptyAllDesc:
    "Documents, plans, videos, images, and attachments produced in this conversation will be collected here.",
  emptyDocuments: "No documents in this session",
  emptyVideos: "No videos in this session",
  emptyImages: "No images in this session",
  emptySearch: "No assets match your search",
  showAllAssets: "Show all assets",
  openInFiles: "Open in Files",
  openExternally: "Open externally",
  copyPath: "Copy path",
  copied: "Copied",
  preview: "Preview",
  playVideo: "Play video",
  collapsePlayer: "Collapse player",
  expandPlayer: "Expand player",
  copyMarkdown: "Copy Markdown",
  sourcePlan: "Plan",
  sourceGenerated: "Generated",
  sourceTool: "Tool output",
  sourceAttachment: "Attachment",
  videoUnavailable: "Video preview unavailable in this view.",
  imageUnavailable: "Image preview unavailable",
  previousImage: "Previous image",
  nextImage: "Next image",
  noInlineMarkdown:
    "No inline Markdown preview available. Open this file in the Files panel to inspect it.",
};
/* oxlint-enable prismux/no-untranslated-copy */

function useAssetsCopy() {
  const locale = useLocale();
  const resolve = useMessages();
  const isZh = (locale ?? "en").toLowerCase().startsWith("zh");

  return (key: keyof typeof ASSETS_MSG): string => {
    const translated = resolve(ASSETS_MSG[key]);
    if (isZh && translated === EN_SOURCES[key]) {
      return ZH_FALLBACKS[key];
    }
    return translated;
  };
}

function sourceLabel(
  source: SessionAssetSource,
  t: (key: keyof typeof ASSETS_MSG) => string,
): string {
  switch (source) {
    case "plan":
      return t("sourcePlan");
    case "generated":
      return t("sourceGenerated");
    case "tool":
      return t("sourceTool");
    case "attachment":
      return t("sourceAttachment");
  }
}

function DocumentIcon({ badge }: { readonly badge: string }) {
  if (badge === "PLAN") return <ScrollTextIcon className="size-4" aria-hidden />;
  if (badge === "XLS" || badge === "XLSX" || badge === "CSV" || badge === "ODS") {
    return <FileSpreadsheetIcon className="size-4" aria-hidden />;
  }
  if (badge === "PPT" || badge === "PPTX" || badge === "ODP") {
    return <PresentationIcon className="size-4" aria-hidden />;
  }
  return <FileTextIcon className="size-4" aria-hidden />;
}

function openExternalAssetUrl(rawUrl: string): void {
  const safeUrl = resolveSafeMediaPreviewUrl(rawUrl);
  if (!safeUrl || !/^https?:\/\//i.test(safeUrl)) return;
  const api = readLocalApi();
  if (api?.shell?.openExternal) {
    void api.shell.openExternal(safeUrl);
    return;
  }
  if (typeof window !== "undefined") {
    window.open(safeUrl, "_blank", "noopener,noreferrer");
  }
}

function isFileAttachment(attachment: ChatAttachment | null): attachment is ChatFileAttachment {
  return attachment !== null && attachment.type === "file";
}

export interface SessionAssetsPanelProps {
  readonly environmentId: EnvironmentId;
  readonly threadRef: ScopedThreadRef;
  readonly isServerThread: boolean;
  readonly projection: SessionAssetsProjectionLike | null;
  readonly composerDraftTarget?: ScopedThreadRef | DraftId | undefined;
  readonly workspaceRoot?: string | undefined;
  readonly threadAttachments?: ReadonlyArray<ChatAttachment> | undefined;
  readonly draftImagesOverride?: ReadonlyArray<SessionAssetDraftImageInput> | undefined;
  readonly draftFilesOverride?: ReadonlyArray<SessionAssetDraftFileInput> | undefined;
  readonly resolvedUrlByIdOverride?: ReadonlyMap<string, string> | undefined;
  readonly onOpenFile?: ((relativePath: string) => void) | undefined;
  readonly onOpenAttachment?: ((attachment: ChatFileAttachment) => void) | undefined;
  readonly onCopyPath?: ((path: string) => void) | undefined;
}

export function SessionAssetsPanel(props: SessionAssetsPanelProps) {
  const t = useAssetsCopy();
  const [activeFilter, setActiveFilter] = useState<SessionAssetFilter>("all");
  const [searchQuery, setSearchQuery] = useState("");
  const [isScrolled, setIsScrolled] = useState(false);
  const [copiedKey, setCopiedKey] = useState<string | null>(null);
  const [failedImageIds, setFailedImageIds] = useState<ReadonlySet<string>>(() => new Set());
  const [expandedVideoIds, setExpandedVideoIds] = useState<ReadonlySet<string>>(() => new Set());
  const [lightboxImageId, setLightboxImageId] = useState<string | null>(null);
  const [dialogVideoId, setDialogVideoId] = useState<string | null>(null);
  const [previewDocument, setPreviewDocument] = useState<SessionAssetItem | null>(null);
  const copyTimerRef = useRef<number | null>(null);

  const composerDraft = useComposerDraftStore((store) =>
    props.composerDraftTarget ? store.getComposerDraft(props.composerDraftTarget) : undefined,
  );
  const draftImages = props.draftImagesOverride ?? composerDraft?.images ?? EMPTY_DRAFT_IMAGES;
  const draftFiles = props.draftFilesOverride ?? composerDraft?.files ?? EMPTY_DRAFT_FILES;

  const allAssets = collectSessionAssets({
    projection: props.projection,
    threadAttachments: props.threadAttachments,
    draftImages,
    draftFiles,
    threadId: props.threadRef.threadId,
    workspaceRoot: props.workspaceRoot,
    isServerThread: props.isServerThread,
  });

  const counts = countSessionAssetsByCategory(allAssets);
  const filteredAssets = filterSessionAssets(allAssets, activeFilter, searchQuery);

  // Batch-resolve AssetResource URLs via Prismux's signed asset URL hook
  const resourceEntries: Array<{ readonly id: string; readonly resource: AssetResource }> = [];
  for (const item of allAssets) {
    if (item.assetResource && !item.previewUrl && !props.resolvedUrlByIdOverride?.has(item.id)) {
      resourceEntries.push({ id: item.id, resource: item.assetResource });
    }
  }

  const assetResources: ReadonlyArray<AssetResource> =
    resourceEntries.length === 0 ? EMPTY_ASSET_RESOURCES : resourceEntries.map((e) => e.resource);
  const fetchedUrls = useAssetUrls(props.environmentId, assetResources);

  const resolvedUrlById = new Map<string, string>();
  for (const item of allAssets) {
    const direct = resolveSafeMediaPreviewUrl(item.previewUrl);
    if (direct) {
      resolvedUrlById.set(item.id, direct);
    }
    const override = resolveSafeMediaPreviewUrl(props.resolvedUrlByIdOverride?.get(item.id));
    if (override) {
      resolvedUrlById.set(item.id, override);
    }
  }
  resourceEntries.forEach((entry, index) => {
    const safeUrl = resolveSafeMediaPreviewUrl(fetchedUrls[index]);
    if (safeUrl && !resolvedUrlById.has(entry.id)) {
      resolvedUrlById.set(entry.id, safeUrl);
    }
  });

  const allImageAssets = allAssets.filter((item) => item.category === "image");

  const visibleImages: SessionAssetItem[] = [];
  const visibleVideos: SessionAssetItem[] = [];
  const visibleDocuments: SessionAssetItem[] = [];
  for (const item of filteredAssets) {
    if (item.category === "image") visibleImages.push(item);
    else if (item.category === "video") visibleVideos.push(item);
    else visibleDocuments.push(item);
  }
  const groupedVisible = {
    images: visibleImages,
    videos: visibleVideos,
    documents: visibleDocuments,
  };

  const markCopied = (key: string) => {
    setCopiedKey(key);
    if (typeof window !== "undefined") {
      if (copyTimerRef.current !== null) window.clearTimeout(copyTimerRef.current);
      copyTimerRef.current = window.setTimeout(() => {
        setCopiedKey((current) => (current === key ? null : current));
      }, 1500);
    }
  };

  const handleCopyAssetPath = (item: SessionAssetItem) => {
    if (item.relativePath && props.onCopyPath) {
      props.onCopyPath(item.relativePath);
      markCopied(item.id);
      return;
    }
    const textToCopy = item.filePath ?? resolvedUrlById.get(item.id) ?? item.title;
    if (typeof navigator !== "undefined" && navigator.clipboard?.writeText) {
      void navigator.clipboard.writeText(textToCopy).catch(() => undefined);
    }
    markCopied(item.id);
  };

  const handleCopyMarkdown = (markdown: string, key: string) => {
    if (typeof navigator !== "undefined" && navigator.clipboard?.writeText) {
      void navigator.clipboard.writeText(markdown).catch(() => undefined);
    }
    markCopied(key);
  };

  const handleOpenAssetInFiles = (item: SessionAssetItem) => {
    if (isFileAttachment(item.attachment) && props.onOpenAttachment) {
      props.onOpenAttachment(item.attachment);
      return;
    }
    if (item.relativePath && props.onOpenFile) {
      props.onOpenFile(item.relativePath);
    }
  };

  const handleDocumentClick = (item: SessionAssetItem) => {
    if (item.markdown) {
      setPreviewDocument(item);
      return;
    }
    if (isFileAttachment(item.attachment) && props.onOpenAttachment) {
      props.onOpenAttachment(item.attachment);
      return;
    }
    if (item.relativePath && props.onOpenFile) {
      props.onOpenFile(item.relativePath);
      return;
    }
    if (item.filePath && /^https?:\/\//i.test(item.filePath)) {
      openExternalAssetUrl(item.filePath);
      return;
    }
    setPreviewDocument(item);
  };

  const toggleInlineVideo = (id: string) => {
    setExpandedVideoIds((current) => {
      const next = new Set(current);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const handleScroll = (event: UIEvent<HTMLDivElement>) => {
    const nextScrolled = event.currentTarget.scrollTop > 2;
    if (nextScrolled !== isScrolled) {
      setIsScrolled(nextScrolled);
    }
  };

  const activeLightboxIndex =
    lightboxImageId !== null ? allImageAssets.findIndex((item) => item.id === lightboxImageId) : -1;
  const activeLightboxItem =
    activeLightboxIndex >= 0 ? (allImageAssets[activeLightboxIndex] ?? null) : null;
  const activeLightboxUrl = activeLightboxItem
    ? (resolvedUrlById.get(activeLightboxItem.id) ?? null)
    : null;

  const activeDialogVideo =
    dialogVideoId !== null ? (allAssets.find((item) => item.id === dialogVideoId) ?? null) : null;
  const activeDialogVideoUrl = activeDialogVideo
    ? (resolvedUrlById.get(activeDialogVideo.id) ?? null)
    : null;

  const stepLightbox = (delta: -1 | 1) => {
    if (allImageAssets.length <= 1 || activeLightboxIndex < 0) return;
    const nextIndex = (activeLightboxIndex + delta + allImageAssets.length) % allImageAssets.length;
    const target = allImageAssets[nextIndex];
    if (target) setLightboxImageId(target.id);
  };

  const handleLightboxKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    if (event.key === "ArrowLeft") {
      event.preventDefault();
      stepLightbox(-1);
    } else if (event.key === "ArrowRight") {
      event.preventDefault();
      stepLightbox(1);
    }
  };

  const filterTabs: ReadonlyArray<{
    readonly id: SessionAssetFilter;
    readonly label: string;
    readonly count: number;
  }> = [
    { id: "all", label: t("all"), count: counts.all },
    { id: "document", label: t("documents"), count: counts.document },
    { id: "video", label: t("videos"), count: counts.video },
    { id: "image", label: t("images"), count: counts.image },
  ];

  const showSectionHeadings = activeFilter === "all";

  const renderImageSection = (items: ReadonlyArray<SessionAssetItem>) => (
    <section className="pmx-assets-section" data-assets-section="image" aria-label={t("images")}>
      {showSectionHeadings ? (
        <div className="pmx-assets-section-heading">
          <ImageIcon className="size-3.5" aria-hidden />
          <span>{t("images")}</span>
          <span className="pmx-assets-section-count">{items.length}</span>
        </div>
      ) : null}
      <div className="pmx-assets-image-grid">
        {items.map((item) => {
          const previewUrl = resolvedUrlById.get(item.id) ?? null;
          const loadFailed = failedImageIds.has(item.id);
          const canOpenFile = Boolean(item.relativePath && props.onOpenFile);
          const isCopied = copiedKey === item.id;
          return (
            <article
              key={item.id}
              data-asset-card="image"
              data-asset-id={item.id}
              className="pmx-assets-card pmx-assets-image-card"
            >
              <button
                type="button"
                className="pmx-assets-thumb-trigger"
                aria-label={`${t("preview")}: ${item.title}`}
                onClick={() => setLightboxImageId(item.id)}
              >
                {previewUrl && !loadFailed ? (
                  <img
                    src={previewUrl}
                    alt={item.title}
                    loading="lazy"
                    decoding="async"
                    className="pmx-assets-thumb-img"
                    onError={() => {
                      setFailedImageIds((prev) => {
                        if (prev.has(item.id)) return prev;
                        const next = new Set(prev);
                        next.add(item.id);
                        return next;
                      });
                    }}
                  />
                ) : (
                  <span className="pmx-assets-thumb-fallback" data-asset-thumb-fallback="1">
                    <ImageIcon className="size-5" aria-hidden />
                    <span>{item.formatBadge}</span>
                  </span>
                )}
              </button>
              <div className="pmx-assets-card-footer">
                <div className="pmx-assets-meta">
                  <span className="pmx-assets-name">{item.title}</span>
                  <span className="pmx-assets-sub">
                    {[
                      sourceLabel(item.source, t),
                      item.sizeBytes ? formatSessionAssetSize(item.sizeBytes) : item.formatBadge,
                    ]
                      .filter(Boolean)
                      .join(" · ")}
                  </span>
                </div>
                <div className="pmx-assets-actions">
                  {canOpenFile ? (
                    <button
                      type="button"
                      className="pmx-assets-icon-btn"
                      aria-label={`${t("openInFiles")}: ${item.title}`}
                      onClick={() => handleOpenAssetInFiles(item)}
                    >
                      <FolderOpenIcon className="size-3.5" aria-hidden />
                    </button>
                  ) : null}
                  <button
                    type="button"
                    className="pmx-assets-icon-btn"
                    data-copied={isCopied ? "1" : undefined}
                    aria-label={`${isCopied ? t("copied") : t("copyPath")}: ${item.title}`}
                    onClick={() => handleCopyAssetPath(item)}
                  >
                    {isCopied ? (
                      <CheckIcon className="size-3.5" aria-hidden />
                    ) : (
                      <CopyIcon className="size-3.5" aria-hidden />
                    )}
                  </button>
                </div>
              </div>
            </article>
          );
        })}
      </div>
    </section>
  );

  const renderVideoSection = (items: ReadonlyArray<SessionAssetItem>) => (
    <section className="pmx-assets-section" data-assets-section="video" aria-label={t("videos")}>
      {showSectionHeadings ? (
        <div className="pmx-assets-section-heading">
          <FilmIcon className="size-3.5" aria-hidden />
          <span>{t("videos")}</span>
          <span className="pmx-assets-section-count">{items.length}</span>
        </div>
      ) : null}
      <div className="pmx-assets-video-list">
        {items.map((item) => {
          const playableUrl = resolvedUrlById.get(item.id) ?? null;
          const isExpanded = expandedVideoIds.has(item.id);
          const isExternal = Boolean(item.filePath && /^https?:\/\//i.test(item.filePath));
          const canOpenFile =
            Boolean(item.relativePath && props.onOpenFile) ||
            Boolean(item.attachment?.type === "file" && props.onOpenAttachment);
          const isCopied = copiedKey === item.id;
          return (
            <article
              key={item.id}
              data-asset-card="video"
              data-asset-id={item.id}
              className="pmx-assets-card pmx-assets-video-card"
            >
              <div className="pmx-assets-video-row">
                <button
                  type="button"
                  className="pmx-assets-doc-main"
                  aria-expanded={playableUrl ? isExpanded : undefined}
                  aria-label={`${isExpanded ? t("collapsePlayer") : t("playVideo")}: ${item.title}`}
                  onClick={() => {
                    if (playableUrl) {
                      toggleInlineVideo(item.id);
                    } else if (canOpenFile) {
                      handleOpenAssetInFiles(item);
                    } else if (isExternal && item.filePath) {
                      openExternalAssetUrl(item.filePath);
                    }
                  }}
                >
                  <span className="pmx-assets-icon-tile">
                    {playableUrl ? (
                      <PlayIcon className="size-3.5 fill-current" aria-hidden />
                    ) : (
                      <FilmIcon className="size-4" aria-hidden />
                    )}
                  </span>
                  <div className="pmx-assets-meta">
                    <div className="pmx-assets-name-row">
                      <span className="pmx-assets-name">{item.title}</span>
                      <span className="pmx-assets-badge">{item.formatBadge}</span>
                    </div>
                    <span className="pmx-assets-sub">
                      {[
                        sourceLabel(item.source, t),
                        item.relativePath ?? item.subtitle,
                        item.sizeBytes ? formatSessionAssetSize(item.sizeBytes) : null,
                      ]
                        .filter(Boolean)
                        .join(" · ")}
                    </span>
                  </div>
                </button>
                <div className="pmx-assets-actions">
                  {playableUrl ? (
                    <button
                      type="button"
                      className="pmx-assets-icon-btn"
                      aria-label={`${t("expandPlayer")}: ${item.title}`}
                      onClick={() => setDialogVideoId(item.id)}
                    >
                      <Maximize2Icon className="size-3.5" aria-hidden />
                    </button>
                  ) : null}
                  {canOpenFile ? (
                    <button
                      type="button"
                      className="pmx-assets-icon-btn"
                      aria-label={`${t("openInFiles")}: ${item.title}`}
                      onClick={() => handleOpenAssetInFiles(item)}
                    >
                      <FolderOpenIcon className="size-3.5" aria-hidden />
                    </button>
                  ) : isExternal && item.filePath ? (
                    <button
                      type="button"
                      className="pmx-assets-icon-btn"
                      aria-label={`${t("openExternally")}: ${item.title}`}
                      onClick={() => openExternalAssetUrl(item.filePath!)}
                    >
                      <ExternalLinkIcon className="size-3.5" aria-hidden />
                    </button>
                  ) : null}
                  <button
                    type="button"
                    className="pmx-assets-icon-btn"
                    data-copied={isCopied ? "1" : undefined}
                    aria-label={`${isCopied ? t("copied") : t("copyPath")}: ${item.title}`}
                    onClick={() => handleCopyAssetPath(item)}
                  >
                    {isCopied ? (
                      <CheckIcon className="size-3.5" aria-hidden />
                    ) : (
                      <CopyIcon className="size-3.5" aria-hidden />
                    )}
                  </button>
                </div>
              </div>
              {isExpanded && playableUrl ? (
                <div className="pmx-assets-video-stage" data-asset-video-inline="1">
                  <video
                    src={playableUrl}
                    controls
                    preload="metadata"
                    playsInline
                    aria-label={item.title}
                    className="pmx-assets-video-player"
                  />
                </div>
              ) : null}
            </article>
          );
        })}
      </div>
    </section>
  );

  const renderDocumentSection = (items: ReadonlyArray<SessionAssetItem>) => (
    <section
      className="pmx-assets-section"
      data-assets-section="document"
      aria-label={t("documents")}
    >
      {showSectionHeadings ? (
        <div className="pmx-assets-section-heading">
          <FileTextIcon className="size-3.5" aria-hidden />
          <span>{t("documents")}</span>
          <span className="pmx-assets-section-count">{items.length}</span>
        </div>
      ) : null}
      <div className="pmx-assets-doc-list">
        {items.map((item) => {
          const canOpenFile =
            Boolean(item.relativePath && props.onOpenFile) ||
            Boolean(item.attachment?.type === "file" && props.onOpenAttachment);
          const isExternal = Boolean(item.filePath && /^https?:\/\//i.test(item.filePath));
          const isCopied = copiedKey === item.id;
          return (
            <article
              key={item.id}
              data-asset-card="document"
              data-asset-id={item.id}
              className="pmx-assets-card pmx-assets-doc-row"
            >
              <button
                type="button"
                className="pmx-assets-doc-main"
                onClick={() => handleDocumentClick(item)}
              >
                <span className="pmx-assets-icon-tile">
                  <DocumentIcon badge={item.formatBadge} />
                </span>
                <div className="pmx-assets-meta">
                  <div className="pmx-assets-name-row">
                    <span className="pmx-assets-name">{item.title}</span>
                    <span
                      className={
                        item.source === "plan"
                          ? "pmx-assets-badge pmx-assets-badge--plan"
                          : "pmx-assets-badge"
                      }
                    >
                      {item.formatBadge}
                    </span>
                  </div>
                  <span className="pmx-assets-sub">
                    {[
                      sourceLabel(item.source, t),
                      item.relativePath ?? (item.source === "plan" ? null : item.subtitle),
                      item.sizeBytes ? formatSessionAssetSize(item.sizeBytes) : null,
                    ]
                      .filter(Boolean)
                      .join(" · ")}
                  </span>
                </div>
              </button>
              <div className="pmx-assets-actions">
                {canOpenFile ? (
                  <button
                    type="button"
                    className="pmx-assets-icon-btn"
                    aria-label={`${t("openInFiles")}: ${item.title}`}
                    onClick={() => handleOpenAssetInFiles(item)}
                  >
                    <FolderOpenIcon className="size-3.5" aria-hidden />
                  </button>
                ) : isExternal && item.filePath ? (
                  <button
                    type="button"
                    className="pmx-assets-icon-btn"
                    aria-label={`${t("openExternally")}: ${item.title}`}
                    onClick={() => openExternalAssetUrl(item.filePath!)}
                  >
                    <ExternalLinkIcon className="size-3.5" aria-hidden />
                  </button>
                ) : null}
                {item.relativePath || item.filePath ? (
                  <button
                    type="button"
                    className="pmx-assets-icon-btn"
                    data-copied={isCopied ? "1" : undefined}
                    aria-label={`${isCopied ? t("copied") : t("copyPath")}: ${item.title}`}
                    onClick={() => handleCopyAssetPath(item)}
                  >
                    {isCopied ? (
                      <CheckIcon className="size-3.5" aria-hidden />
                    ) : (
                      <CopyIcon className="size-3.5" aria-hidden />
                    )}
                  </button>
                ) : item.markdown ? (
                  <button
                    type="button"
                    className="pmx-assets-icon-btn"
                    data-copied={isCopied ? "1" : undefined}
                    aria-label={`${isCopied ? t("copied") : t("copyMarkdown")}: ${item.title}`}
                    onClick={() => handleCopyMarkdown(item.markdown!, item.id)}
                  >
                    {isCopied ? (
                      <CheckIcon className="size-3.5" aria-hidden />
                    ) : (
                      <CopyIcon className="size-3.5" aria-hidden />
                    )}
                  </button>
                ) : null}
              </div>
            </article>
          );
        })}
      </div>
    </section>
  );

  const emptyMessageForFilter = (filter: SessionAssetFilter): string => {
    if (searchQuery.trim()) return t("emptySearch");
    switch (filter) {
      case "document":
        return t("emptyDocuments");
      case "video":
        return t("emptyVideos");
      case "image":
        return t("emptyImages");
      default:
        return t("emptyAllTitle");
    }
  };

  return (
    <div
      className="pmx-assets-pane"
      data-session-assets-panel="1"
      data-testid="session-assets-panel"
    >
      <header className="pmx-assets-header" data-session-assets-header="1">
        <div className="pmx-assets-header-top">
          <div className="pmx-assets-title-wrap">
            <LibraryIcon className="pmx-assets-title-icon size-4" aria-hidden />
            <h2 className="pmx-assets-title">{t("title")}</h2>
          </div>
          <span className="pmx-assets-total-pill" data-testid="session-assets-total-count">
            {counts.all}
          </span>
        </div>

        <div
          className="pmx-assets-filters"
          role="tablist"
          aria-label={t("title")}
          data-session-assets-filters="1"
        >
          {filterTabs.map((tab) => {
            const selected = activeFilter === tab.id;
            return (
              <button
                key={tab.id}
                type="button"
                role="tab"
                aria-selected={selected}
                data-assets-filter={tab.id}
                className="pmx-assets-filter-pill"
                onClick={() => setActiveFilter(tab.id)}
              >
                <span>{tab.label}</span>
                <span className="pmx-assets-filter-count">{tab.count}</span>
              </button>
            );
          })}
        </div>

        <div className="pmx-assets-search-wrap">
          <SearchIcon className="pmx-assets-search-icon size-3.5" aria-hidden />
          <input
            type="search"
            value={searchQuery}
            onChange={(event) => setSearchQuery(event.target.value)}
            placeholder={t("searchPlaceholder")}
            aria-label={t("searchPlaceholder")}
            data-testid="session-assets-search"
            className="pmx-assets-search-input"
          />
          {searchQuery ? (
            <button
              type="button"
              className="pmx-assets-search-clear"
              aria-label={t("clearSearch")}
              onClick={() => setSearchQuery("")}
            >
              <XIcon className="size-3" aria-hidden />
            </button>
          ) : null}
        </div>
      </header>

      <div
        className="pmx-assets-scroll flex-1 min-h-0 overflow-y-auto"
        data-session-assets-scroll="1"
        data-scrolled={isScrolled ? "1" : "0"}
        onScroll={handleScroll}
      >
        {filteredAssets.length === 0 ? (
          <div className="pmx-assets-empty" data-session-assets-empty="1">
            <span className="pmx-assets-empty-icon">
              {activeFilter === "video" ? (
                <FilmIcon className="size-5" aria-hidden />
              ) : activeFilter === "image" ? (
                <ImageIcon className="size-5" aria-hidden />
              ) : activeFilter === "document" ? (
                <FileTextIcon className="size-5" aria-hidden />
              ) : (
                <LibraryIcon className="size-5" aria-hidden />
              )}
            </span>
            <p className="pmx-assets-empty-title">{emptyMessageForFilter(activeFilter)}</p>
            <p className="pmx-assets-empty-desc">{t("emptyAllDesc")}</p>
            {(activeFilter !== "all" || searchQuery.trim().length > 0) && counts.all > 0 ? (
              <Button
                type="button"
                size="xs"
                variant="outline"
                onClick={() => {
                  setActiveFilter("all");
                  setSearchQuery("");
                }}
              >
                {t("showAllAssets")}
              </Button>
            ) : null}
          </div>
        ) : (
          <div className="pmx-assets-sections">
            {groupedVisible.documents.length > 0
              ? renderDocumentSection(groupedVisible.documents)
              : null}
            {groupedVisible.videos.length > 0 ? renderVideoSection(groupedVisible.videos) : null}
            {groupedVisible.images.length > 0 ? renderImageSection(groupedVisible.images) : null}
          </div>
        )}
      </div>

      {/* Image Lightbox Preview Dialog */}
      <Dialog
        open={activeLightboxItem !== null}
        onOpenChange={(open) => {
          if (!open) setLightboxImageId(null);
        }}
      >
        <DialogPopup
          data-pmx-glass-zone="overlays"
          data-session-assets-lightbox="1"
          className="max-w-3xl"
          onKeyDown={handleLightboxKeyDown}
        >
          {activeLightboxItem ? (
            <>
              <DialogHeader>
                <DialogTitle>
                  {activeLightboxItem.title}
                  {allImageAssets.length > 1
                    ? ` (${activeLightboxIndex + 1}/${allImageAssets.length})`
                    : ""}
                </DialogTitle>
                <DialogDescription>
                  {[
                    activeLightboxItem.relativePath ?? activeLightboxItem.filePath,
                    activeLightboxItem.mimeType,
                    activeLightboxItem.sizeBytes
                      ? formatSessionAssetSize(activeLightboxItem.sizeBytes)
                      : null,
                  ]
                    .filter(Boolean)
                    .join(" · ")}
                </DialogDescription>
              </DialogHeader>
              <DialogPanel>
                <div className="relative flex min-h-48 max-h-[65vh] items-center justify-center overflow-hidden rounded-xl border border-border/60 bg-black/15 p-2">
                  {allImageAssets.length > 1 ? (
                    <Button
                      type="button"
                      size="icon-xs"
                      variant="secondary"
                      aria-label={t("previousImage")}
                      className="absolute left-2 z-10"
                      onClick={() => stepLightbox(-1)}
                    >
                      <ChevronLeftIcon className="size-4" aria-hidden />
                    </Button>
                  ) : null}
                  {activeLightboxUrl && !failedImageIds.has(activeLightboxItem.id) ? (
                    <img
                      src={activeLightboxUrl}
                      alt={activeLightboxItem.title}
                      className="max-h-[60vh] max-w-full rounded-lg object-contain"
                    />
                  ) : (
                    <div className="flex flex-col items-center gap-2 py-8 text-xs text-muted-foreground">
                      <ImageIcon className="size-7 opacity-60" aria-hidden />
                      <span>{t("imageUnavailable")}</span>
                    </div>
                  )}
                  {allImageAssets.length > 1 ? (
                    <Button
                      type="button"
                      size="icon-xs"
                      variant="secondary"
                      aria-label={t("nextImage")}
                      className="absolute right-2 z-10"
                      onClick={() => stepLightbox(1)}
                    >
                      <ChevronRightIcon className="size-4" aria-hidden />
                    </Button>
                  ) : null}
                </div>
              </DialogPanel>
              <DialogFooter>
                {activeLightboxItem.relativePath && props.onOpenFile ? (
                  <Button
                    type="button"
                    size="xs"
                    variant="default"
                    onClick={() => {
                      handleOpenAssetInFiles(activeLightboxItem);
                      setLightboxImageId(null);
                    }}
                  >
                    <ArrowUpRightIcon className="size-3.5" aria-hidden />
                    {t("openInFiles")}
                  </Button>
                ) : null}
                <Button
                  type="button"
                  size="xs"
                  variant="outline"
                  onClick={() => handleCopyAssetPath(activeLightboxItem)}
                >
                  <CopyIcon className="size-3.5" aria-hidden />
                  {copiedKey === activeLightboxItem.id ? t("copied") : t("copyPath")}
                </Button>
              </DialogFooter>
            </>
          ) : null}
        </DialogPopup>
      </Dialog>

      {/* Video Player Dialog */}
      <Dialog
        open={activeDialogVideo !== null}
        onOpenChange={(open) => {
          if (!open) setDialogVideoId(null);
        }}
      >
        <DialogPopup
          data-pmx-glass-zone="overlays"
          data-session-assets-video-dialog="1"
          className="max-w-3xl"
        >
          {activeDialogVideo ? (
            <>
              <DialogHeader>
                <DialogTitle>{activeDialogVideo.title}</DialogTitle>
                <DialogDescription>
                  {[
                    activeDialogVideo.relativePath ?? activeDialogVideo.filePath,
                    activeDialogVideo.mimeType,
                    activeDialogVideo.sizeBytes
                      ? formatSessionAssetSize(activeDialogVideo.sizeBytes)
                      : null,
                  ]
                    .filter(Boolean)
                    .join(" · ")}
                </DialogDescription>
              </DialogHeader>
              <DialogPanel>
                {activeDialogVideoUrl ? (
                  <div className="overflow-hidden rounded-xl border border-border/60 bg-black">
                    <video
                      src={activeDialogVideoUrl}
                      controls
                      preload="metadata"
                      playsInline
                      aria-label={activeDialogVideo.title}
                      className="max-h-[62vh] w-full bg-black object-contain"
                    />
                  </div>
                ) : (
                  <div className="rounded-xl border border-border/60 bg-foreground/[0.03] px-4 py-8 text-center text-xs text-muted-foreground">
                    {t("videoUnavailable")}
                  </div>
                )}
              </DialogPanel>
              <DialogFooter>
                {activeDialogVideo.relativePath && props.onOpenFile ? (
                  <Button
                    type="button"
                    size="xs"
                    variant="default"
                    onClick={() => {
                      handleOpenAssetInFiles(activeDialogVideo);
                      setDialogVideoId(null);
                    }}
                  >
                    <ArrowUpRightIcon className="size-3.5" aria-hidden />
                    {t("openInFiles")}
                  </Button>
                ) : null}
                <Button
                  type="button"
                  size="xs"
                  variant="outline"
                  onClick={() => handleCopyAssetPath(activeDialogVideo)}
                >
                  <CopyIcon className="size-3.5" aria-hidden />
                  {copiedKey === activeDialogVideo.id ? t("copied") : t("copyPath")}
                </Button>
              </DialogFooter>
            </>
          ) : null}
        </DialogPopup>
      </Dialog>

      {/* Markdown / Plan Document Preview Dialog */}
      <Dialog
        open={previewDocument !== null}
        onOpenChange={(open) => {
          if (!open) setPreviewDocument(null);
        }}
      >
        <DialogPopup
          data-pmx-glass-zone="overlays"
          data-session-assets-doc-dialog="1"
          className="max-w-2xl"
        >
          {previewDocument ? (
            <>
              <DialogHeader>
                <DialogTitle>{previewDocument.title}</DialogTitle>
                <DialogDescription>
                  {previewDocument.relativePath ??
                    previewDocument.filePath ??
                    `${sourceLabel(previewDocument.source, t)} · ${previewDocument.formatBadge}`}
                </DialogDescription>
              </DialogHeader>
              <DialogPanel>
                {previewDocument.markdown ? (
                  <div className="max-h-[60vh] overflow-y-auto rounded-xl border border-border/60 bg-foreground/[0.025] p-3.5">
                    <ChatMarkdown
                      text={previewDocument.markdown}
                      cwd={props.workspaceRoot}
                      threadRef={props.threadRef}
                    />
                  </div>
                ) : (
                  <div className="rounded-xl border border-border/60 bg-foreground/[0.03] px-4 py-6 text-center text-xs text-muted-foreground">
                    {t("noInlineMarkdown")}
                  </div>
                )}
              </DialogPanel>
              <DialogFooter>
                {previewDocument.markdown ? (
                  <Button
                    type="button"
                    size="xs"
                    variant="outline"
                    onClick={() =>
                      handleCopyMarkdown(previewDocument.markdown!, `md:${previewDocument.id}`)
                    }
                  >
                    <CopyIcon className="size-3.5" aria-hidden />
                    {copiedKey === `md:${previewDocument.id}` ? t("copied") : t("copyMarkdown")}
                  </Button>
                ) : null}
                {(previewDocument.relativePath && props.onOpenFile) ||
                (previewDocument.attachment?.type === "file" && props.onOpenAttachment) ? (
                  <Button
                    type="button"
                    size="xs"
                    variant="default"
                    onClick={() => {
                      handleOpenAssetInFiles(previewDocument);
                      setPreviewDocument(null);
                    }}
                  >
                    <ArrowUpRightIcon className="size-3.5" aria-hidden />
                    {t("openInFiles")}
                  </Button>
                ) : null}
              </DialogFooter>
            </>
          ) : null}
        </DialogPopup>
      </Dialog>
    </div>
  );
}
