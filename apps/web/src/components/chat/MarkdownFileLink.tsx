import { useNativeFileDrag } from "../../useNativeFileDrag";
import { useAssetUrlState } from "../../assets/assetUrls";
import { formatFilePathForClipboard } from "@prismux/client-runtime/media-actions";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
  type AtomCommandResult,
} from "@prismux/client-runtime/state/runtime";
import type {
  ContextMenuSource,
  DesktopFileApplication,
  EnvironmentId,
  ScopedThreadRef,
} from "@prismux/core-contracts";
import { memo, useEffect, useRef, useState, type MouseEvent as ReactMouseEvent } from "react";
import { useGT } from "gt-react";
import { Code2Icon, FileTextIcon, FolderIcon } from "lucide-react";

import { contextMenuSourceOf } from "../../contextMenuSource";
import { cn } from "../../lib/utils";
import { shouldOpenMarkdownFileLinkInEditor } from "../../markdown-links";
import type { markdownFileCopyPaths } from "../../markdownFileHostPath";
import { documentChipKindForFileName } from "../../pierre-icons";
import { useFloatingWindowStore } from "../../prismux/floatingWindowStore";
import { ContextChip } from "../ContextChip";
import {
  DshResourceContextMenu,
  prepareFileContextMenuApplications,
  readDesktopShellBridge,
} from "../prismux/DshResourceContextMenu";
import { stackedThreadToast, toastManager } from "../ui/toast";
import { useSharedTooltip, withSharedTooltip } from "../ui/shared-tooltip";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";
import { FileTagChipContent } from "./FileTagChip";
import {
  hasMarkdownFilePrimaryAction,
  shouldUseMarkdownFileBrowserPrimaryAction,
} from "./MarkdownFileLink.logic";
import { reportMarkdownActionFailure } from "./markdownActionFailure";
import { WorkspaceEntryTooltip } from "./WorkspaceEntryIcon";

interface MarkdownFileLinkProps {
  environmentId: EnvironmentId | null;
  href: string;
  targetPath: string;
  iconPath: string;
  cwd?: string | undefined;
  canUseShellActions?: boolean | undefined;
  isAppBundle?: boolean;
  workspaceRelativePath: string | null;
  panelPath: string | null;
  line?: number | undefined;
  label: string;
  copyMarkdown: string;
  theme: "light" | "dark";
  threadRef?: ScopedThreadRef | undefined;
  onOpen?: (() => Promise<AtomCommandResult<unknown, unknown>>) | undefined;
  onOpenInPanel: (panelPath: string, line: number | undefined) => void;
  onOpenInFloat?: (() => void) | undefined;
  resolveAbsolutePath?: (() => Promise<string>) | undefined;
  onCanOperateHostCheck?: (() => boolean) | undefined;
  resolveDragPath: () => Promise<string>;
  resolveCopyPaths: () => Promise<ReturnType<typeof markdownFileCopyPaths>>;
  openInEditorMenuLabel: string;
  onOpenInBrowser?: (() => Promise<AtomCommandResult<unknown, unknown>>) | undefined;
  onOpenMedia?: (() => void) | undefined;
  onReveal?: (() => Promise<AtomCommandResult<unknown, unknown>>) | undefined;
  revealLabel?: string | undefined;
}

const MARKDOWN_FILE_LINK_CLASS_NAME = "chat-markdown-file-link";

const CODE_AND_CONFIG_EXTENSIONS = new Set([
  "ts",
  "tsx",
  "mts",
  "cts",
  "js",
  "jsx",
  "mjs",
  "cjs",
  "json",
  "jsonc",
  "yaml",
  "yml",
  "toml",
  "xml",
  "py",
  "pyi",
  "rs",
  "go",
  "java",
  "kt",
  "kts",
  "swift",
  "c",
  "cc",
  "cpp",
  "cxx",
  "h",
  "hh",
  "hpp",
  "cs",
  "rb",
  "php",
  "sh",
  "bash",
  "zsh",
  "fish",
  "ps1",
  "psm1",
  "bat",
  "cmd",
  "css",
  "scss",
  "sass",
  "less",
  "html",
  "htm",
  "vue",
  "svelte",
  "astro",
  "sql",
  "graphql",
  "gql",
  "dockerfile",
  "env",
  "ini",
  "cfg",
  "conf",
  "lock",
  "gradle",
  "tf",
  "hcl",
  "nix",
  "lua",
  "zig",
  "ex",
  "exs",
  "erl",
  "scala",
]);

function DshFileLinkGlyph({ pathValue, targetPath }: { pathValue: string; targetPath: string }) {
  const normalized = (pathValue || targetPath).trim().replaceAll("\\", "/");
  const isDirectory = normalized.endsWith("/");
  const baseName = normalized.replace(/\/+$/, "").split("/").pop() ?? normalized;
  const dotIndex = baseName.lastIndexOf(".");
  const ext = dotIndex > 0 ? baseName.slice(dotIndex + 1).toLowerCase() : "";
  const Icon = isDirectory
    ? FolderIcon
    : CODE_AND_CONFIG_EXTENSIONS.has(ext) ||
        /^dockerfile$/i.test(baseName) ||
        /^makefile$/i.test(baseName)
      ? Code2Icon
      : FileTextIcon;
  return (
    <span
      data-pmx-file-link-icon="true"
      aria-hidden="true"
      className="chat-markdown-file-link-glyph inline-flex shrink-0 items-center justify-center"
    >
      <Icon strokeWidth={1.85} />
    </span>
  );
}

export const MarkdownFileLink = memo(function MarkdownFileLink({
  environmentId,
  href,
  targetPath,
  iconPath,
  cwd,
  canUseShellActions,
  isAppBundle = false,
  workspaceRelativePath: _workspaceRelativePath,
  panelPath,
  line,
  label,
  copyMarkdown,
  theme,
  threadRef,
  onOpen,
  onOpenInPanel,
  onOpenInFloat,
  resolveAbsolutePath,
  onCanOperateHostCheck,
  openInEditorMenuLabel,
  onOpenInBrowser,
  onOpenMedia,
  onReveal,
  revealLabel,
  resolveCopyPaths,
  resolveDragPath,
}: MarkdownFileLinkProps) {
  const gt = useGT();
  const nativeDrag = useNativeFileDrag(environmentId, resolveDragPath);
  const menuAbortRef = useRef<AbortController | null>(null);
  const [contextMenuState, setContextMenuState] = useState<{
    readonly position: { readonly x: number; readonly y: number };
    readonly source: ContextMenuSource;
    readonly filePathForApps: string;
    readonly initialApplications: readonly DesktopFileApplication[];
    readonly pendingApplications: Promise<readonly DesktopFileApplication[]> | null;
  } | null>(null);

  // oxlint-disable-next-line prismux/no-unreasoned-state-sync -- aborts in-flight native file-association query on unmount
  useEffect(
    () => () => {
      menuAbortRef.current?.abort();
    },
    [],
  );
  const handleOpenInEditor = () => {
    if (!onOpen) {
      return;
    }
    void (async () => {
      try {
        const result = await onOpen();
        if (result._tag === "Success" || isAtomCommandInterrupted(result)) {
          return;
        }
        reportMarkdownActionFailure(
          { operation: "open-file-in-editor", target: targetPath },
          result.cause,
        );
        const error = squashAtomCommandFailure(result);
        toastManager.add(
          stackedThreadToast({
            type: "error",
            title: gt("Unable to open file"),
            description: error instanceof Error ? error.message : gt("An error occurred."),
          }),
        );
      } catch (cause) {
        reportMarkdownActionFailure(
          { operation: "open-file-in-editor", target: targetPath },
          cause,
        );
        toastManager.add(
          stackedThreadToast({
            type: "error",
            title: gt("Unable to open file"),
            description: cause instanceof Error ? cause.message : gt("An error occurred."),
          }),
        );
      }
    })();
  };

  const handleOpenInFilePreview = () => {
    if (threadRef && panelPath) {
      onOpenInPanel(panelPath, line);
      return;
    }
    if (onOpenMedia) {
      onOpenMedia();
      return;
    }
    handleOpenInEditor();
  };

  const handleOpenInBrowser = () => {
    if (!onOpenInBrowser) {
      return;
    }
    void (async () => {
      try {
        const result = await onOpenInBrowser();
        if (result._tag === "Success" || isAtomCommandInterrupted(result)) {
          return;
        }
        reportMarkdownActionFailure(
          { operation: "open-file-in-browser", target: targetPath },
          result.cause,
        );
        const error = squashAtomCommandFailure(result);
        toastManager.add(
          stackedThreadToast({
            type: "error",
            title: gt("Unable to open file in browser"),
            description: error instanceof Error ? error.message : gt("An error occurred."),
          }),
        );
      } catch (cause) {
        reportMarkdownActionFailure(
          { operation: "open-file-in-browser", target: targetPath },
          cause,
        );
        toastManager.add(
          stackedThreadToast({
            type: "error",
            title: gt("Unable to open file in browser"),
            description: cause instanceof Error ? cause.message : gt("An error occurred."),
          }),
        );
      }
    })();
  };

  const handleRevealInFileManager = () => {
    if (!onReveal) {
      return;
    }
    void (async () => {
      try {
        const result = await onReveal();
        if (result._tag === "Success" || isAtomCommandInterrupted(result)) {
          return;
        }
        reportMarkdownActionFailure(
          { operation: "reveal-file-in-file-manager", target: targetPath },
          result.cause,
        );
        const error = squashAtomCommandFailure(result);
        toastManager.add(
          stackedThreadToast({
            type: "error",
            title: gt("Unable to reveal file"),
            description: error instanceof Error ? error.message : gt("An error occurred."),
          }),
        );
      } catch (cause) {
        reportMarkdownActionFailure(
          { operation: "reveal-file-in-file-manager", target: targetPath },
          cause,
        );
        toastManager.add(
          stackedThreadToast({
            type: "error",
            title: gt("Unable to reveal file"),
            description: cause instanceof Error ? cause.message : gt("An error occurred."),
          }),
        );
      }
    })();
  };

  const handleCopy = (resolveValue: () => Promise<string>, title: string) => {
    const failureTitle =
      title === "Relative path"
        ? gt("Failed to copy relative path")
        : gt("Failed to copy full path");
    if (typeof window === "undefined" || !navigator.clipboard?.writeText) {
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title: failureTitle,
          description: gt("Clipboard API unavailable."),
        }),
      );
      return;
    }

    const value = resolveValue().then((text) => formatFilePathForClipboard(text, targetPath));
    // Start the write before workspace lookup finishes so Safari retains the user gesture.
    const write =
      typeof navigator.clipboard.write === "function" && typeof ClipboardItem !== "undefined"
        ? navigator.clipboard.write([
            new ClipboardItem({
              "text/plain": value.then((text) => new Blob([text], { type: "text/plain" })),
            }),
          ])
        : value.then((text) => navigator.clipboard.writeText(text));
    void Promise.all([write, value]).then(
      () => {
        toastManager.add(
          stackedThreadToast({
            type: "success",
            // oxlint-disable-next-line prismux/no-untranslated-copy -- Prismux-native Chinese toast aligned with DSH file menu
            title: "已复制文件路径",
          }),
        );
      },
      (error) => {
        reportMarkdownActionFailure(
          { operation: "copy-file-path", target: targetPath, copyTarget: title },
          error,
        );
        toastManager.add(
          stackedThreadToast({
            type: "error",
            title: failureTitle,
            description: error instanceof Error ? error.message : gt("An error occurred."),
          }),
        );
      },
    );
  };

  const canOperateHostNow = () => {
    if (canUseShellActions === false) return false;
    if (onCanOperateHostCheck && !onCanOperateHostCheck()) return false;
    return true;
  };

  const resolveHostFilePath = async (): Promise<string> => {
    if (resolveAbsolutePath) {
      return resolveAbsolutePath();
    }
    const copyPaths = await resolveCopyPaths();
    return copyPaths.fullPath;
  };

  const handleOpenInFloatWindow = () => {
    if (onOpenInFloat) {
      onOpenInFloat();
      return;
    }
    void (async () => {
      const fullPath = await resolveHostFilePath().catch(() => targetPath);
      useFloatingWindowStore.getState().openFile({
        filePath: panelPath ?? targetPath,
        absolutePath: fullPath,
        title: label,
        line,
        threadRef,
        environmentId: environmentId ?? undefined,
        cwd,
      });
    })();
  };

  const handleOpenWithNativeApp = (applicationId: string | null) => {
    if (!canOperateHostNow()) return;
    void (async () => {
      const bridge = readDesktopShellBridge();
      if (bridge && canUseShellActions !== false) {
        try {
          const fullPath = await resolveHostFilePath();
          if (!canOperateHostNow()) return;
          const opened = await bridge.openWithApplication(fullPath, applicationId);
          if (opened) return;
        } catch (cause) {
          reportMarkdownActionFailure(
            { operation: "open-file-in-editor", target: targetPath },
            cause,
          );
        }
      }
      if (!canOperateHostNow()) return;
      if (onOpen) {
        handleOpenInEditor();
      } else {
        toastManager.add(
          stackedThreadToast({
            type: "error",
            title: gt("Unable to open file"),
            // oxlint-disable-next-line prismux/no-untranslated-copy -- Prismux-native Chinese toast aligned with DSH file menu
            description: "当前环境暂不支持使用外部应用打开此文件。",
          }),
        );
      }
    })();
  };

  const handleRevealNativeOrFallback = () => {
    if (!canOperateHostNow()) return;
    void (async () => {
      const bridge = readDesktopShellBridge();
      if (bridge && canUseShellActions !== false) {
        try {
          const fullPath = await resolveHostFilePath();
          if (!canOperateHostNow()) return;
          const revealed = await bridge.showItemInFolder(fullPath);
          if (revealed) return;
        } catch (cause) {
          reportMarkdownActionFailure(
            { operation: "reveal-file-in-file-manager", target: targetPath },
            cause,
          );
        }
      }
      if (!canOperateHostNow()) return;
      handleRevealInFileManager();
    })();
  };

  const handleSaveFileAs = () => {
    if (!canOperateHostNow()) return;
    void (async () => {
      const bridge = readDesktopShellBridge();
      if (!bridge) {
        toastManager.add(
          stackedThreadToast({
            type: "info",
            // oxlint-disable-next-line prismux/no-untranslated-copy -- Prismux-native Chinese toast aligned with DSH file menu
            title: "请在桌面端另存为",
            // oxlint-disable-next-line prismux/no-untranslated-copy -- Prismux-native Chinese toast aligned with DSH file menu
            description: "浏览器环境暂不支持直接另存为本地文件。",
          }),
        );
        return;
      }
      try {
        const fullPath = await resolveHostFilePath();
        if (!canOperateHostNow()) return;
        const suggestedName = fullPath.replaceAll("\\", "/").split("/").pop() || label || "file";
        const result = await bridge.saveFileAs(fullPath, suggestedName);
        if (result.status === "saved") {
          toastManager.add(
            stackedThreadToast({
              type: "success",
              // oxlint-disable-next-line prismux/no-untranslated-copy -- Prismux-native Chinese toast aligned with DSH file menu
              title: "文件已保存",
              description: result.savedPath ?? undefined,
            }),
          );
        }
      } catch (cause) {
        reportMarkdownActionFailure({ operation: "save-file-as", target: targetPath }, cause);
        toastManager.add(
          stackedThreadToast({
            type: "error",
            // oxlint-disable-next-line prismux/no-untranslated-copy -- Prismux-native Chinese toast aligned with DSH file menu
            title: "另存为失败",
            description:
              // oxlint-disable-next-line prismux/no-untranslated-copy -- Prismux-native Chinese toast aligned with DSH file menu
              cause instanceof Error ? cause.message : "请检查文件路径后重试。",
          }),
        );
      }
    })();
  };

  const showFileContextMenu = async (
    position: { x: number; y: number },
    source: ContextMenuSource,
  ) => {
    menuAbortRef.current?.abort();
    const controller = new AbortController();
    menuAbortRef.current = controller;

    const appLookupPath = iconPath || targetPath;
    const prepared = canOperateHostNow()
      ? await prepareFileContextMenuApplications(appLookupPath, {
          signal: controller.signal,
        })
      : { initialApps: [] as readonly DesktopFileApplication[], pending: null };
    if (controller.signal.aborted) return;

    setContextMenuState({
      position,
      source,
      filePathForApps: appLookupPath,
      initialApplications: prepared.initialApps,
      pendingApplications: prepared.pending,
    });
  };

  const handleContextMenu = (event: ReactMouseEvent<HTMLElement>) => {
    event.preventDefault();
    event.stopPropagation();
    const position =
      event.clientX === 0 && event.clientY === 0
        ? (() => {
            const bounds = event.currentTarget.getBoundingClientRect();
            return { x: bounds.left, y: bounds.bottom };
          })()
        : { x: event.clientX, y: event.clientY };
    void showFileContextMenu(position, contextMenuSourceOf(event));
  };

  const canOpenInEditor = onOpen !== undefined;
  const canOpenInBrowser = onOpenInBrowser !== undefined;
  const canOpenInPanel = threadRef !== undefined && Boolean(panelPath);
  const hasPrimaryAction = hasMarkdownFilePrimaryAction({
    canOpenInEditor,
    canOpenInBrowser,
    canOpenInPanel,
    canOpenMedia: onOpenMedia !== undefined,
  });
  const useBrowserPrimaryAction = shouldUseMarkdownFileBrowserPrimaryAction({
    canOpenInEditor,
    canOpenInBrowser,
    canOpenInPanel,
  });
  const chipKind = documentChipKindForFileName(iconPath) ?? "mention";

  const tooltipContent = (
    <WorkspaceEntryTooltip path={iconPath} label={targetPath} environmentId={environmentId} />
  );
  const sharedTooltip = useSharedTooltip({
    render: () => tooltipContent,
    contentKey: `${iconPath}\u0000${targetPath}`,
    variant: "code",
  });
  const chip = hasPrimaryAction ? (
    <ContextChip
      {...nativeDrag}
      kind={chipKind}
      dir="ltr"
      render={<a href={href} />}
      className={MARKDOWN_FILE_LINK_CLASS_NAME}
      data-markdown-copy={copyMarkdown}
      onClick={(event) => {
        event.preventDefault();
        event.stopPropagation();
        if (onOpen && shouldOpenMarkdownFileLinkInEditor(event)) {
          handleOpenInEditor();
          return;
        }
        if (useBrowserPrimaryAction) {
          handleOpenInBrowser();
          return;
        }
        handleOpenInFilePreview();
      }}
      onContextMenu={handleContextMenu}
    >
      <FileTagChipContent
        icon={
          isAppBundle ? (
            <AppBundleIcon environmentId={environmentId} path={iconPath} />
          ) : (
            <DshFileLinkGlyph pathValue={iconPath} targetPath={targetPath} />
          )
        }
        path={iconPath}
        environmentId={environmentId}
        label={label}
        theme={theme}
      />
    </ContextChip>
  ) : (
    <ContextChip
      {...nativeDrag}
      kind={chipKind}
      dir="ltr"
      render={<button type="button" />}
      aria-label={gt("File options for {label}", { label })}
      aria-haspopup="menu"
      className={cn(MARKDOWN_FILE_LINK_CLASS_NAME, "select-text")}
      data-markdown-copy={copyMarkdown}
      onClick={handleContextMenu}
      onContextMenu={handleContextMenu}
    >
      <FileTagChipContent
        icon={
          isAppBundle ? (
            <AppBundleIcon environmentId={environmentId} path={iconPath} />
          ) : (
            <DshFileLinkGlyph pathValue={iconPath} targetPath={targetPath} />
          )
        }
        path={iconPath}
        environmentId={environmentId}
        label={label}
        theme={theme}
      />
    </ContextChip>
  );
  const hostShellAllowed = canUseShellActions !== false;
  const hasDesktopShell = Boolean(readDesktopShellBridge());
  const canOpenSidebarItem = canOpenInPanel || onOpenMedia !== undefined || canOpenInBrowser;
  const canRevealItem = hostShellAllowed && (hasDesktopShell || onReveal !== undefined);
  const canOpenWithItem = hostShellAllowed && (hasDesktopShell || onOpen !== undefined);
  const canSaveAsItem = hostShellAllowed;

  const contextMenuOverlay = contextMenuState ? (
    <DshResourceContextMenu
      kind="file"
      position={contextMenuState.position}
      source={contextMenuState.source}
      filePath={contextMenuState.filePathForApps}
      initialApplications={contextMenuState.initialApplications}
      pendingApplications={contextMenuState.pendingApplications}
      canOpenInSidebar={canOpenSidebarItem}
      canOpenInFloat={Boolean(panelPath || targetPath)}
      canReveal={canRevealItem}
      canOpenWithApp={canOpenWithItem}
      canSaveAs={canSaveAsItem}
      revealLabel={revealLabel}
      // oxlint-disable-next-line prismux/no-untranslated-copy -- Prismux-native Chinese DSH file menu fallback label
      fallbackOpenLabel={onOpen && !hasDesktopShell ? openInEditorMenuLabel : "用默认应用打开"}
      onOpenInSidebar={() => {
        if (useBrowserPrimaryAction && onOpenInBrowser) {
          handleOpenInBrowser();
        } else {
          handleOpenInFilePreview();
        }
      }}
      onOpenInFloat={handleOpenInFloatWindow}
      onReveal={handleRevealNativeOrFallback}
      onOpenWithApplication={handleOpenWithNativeApp}
      onCopyPath={() =>
        handleCopy(() => resolveCopyPaths().then((paths) => paths.fullPath), "Full path")
      }
      onSaveAs={handleSaveFileAs}
      onClose={() => setContextMenuState(null)}
    />
  ) : null;

  if (sharedTooltip) {
    return (
      <>
        {withSharedTooltip(chip, sharedTooltip)}
        {contextMenuOverlay}
      </>
    );
  }
  return (
    <>
      <Tooltip>
        <TooltipTrigger render={chip} />
        <TooltipPopup side="top" variant="code" className="pointer-events-auto">
          {tooltipContent}
        </TooltipPopup>
      </Tooltip>
      {contextMenuOverlay}
    </>
  );
}, areMarkdownFileLinkPropsEqual);

function areMarkdownFileLinkPropsEqual(
  previous: Readonly<MarkdownFileLinkProps>,
  next: Readonly<MarkdownFileLinkProps>,
): boolean {
  return (
    previous.href === next.href &&
    previous.targetPath === next.targetPath &&
    previous.iconPath === next.iconPath &&
    previous.cwd === next.cwd &&
    previous.canUseShellActions === next.canUseShellActions &&
    previous.environmentId === next.environmentId &&
    previous.workspaceRelativePath === next.workspaceRelativePath &&
    previous.panelPath === next.panelPath &&
    previous.line === next.line &&
    previous.label === next.label &&
    previous.copyMarkdown === next.copyMarkdown &&
    previous.theme === next.theme &&
    previous.threadRef === next.threadRef &&
    previous.isAppBundle === next.isAppBundle &&
    previous.onOpen === next.onOpen &&
    previous.onOpenInPanel === next.onOpenInPanel &&
    previous.onOpenInFloat === next.onOpenInFloat &&
    previous.resolveAbsolutePath === next.resolveAbsolutePath &&
    previous.onCanOperateHostCheck === next.onCanOperateHostCheck &&
    previous.openInEditorMenuLabel === next.openInEditorMenuLabel &&
    previous.onOpenInBrowser === next.onOpenInBrowser &&
    previous.onOpenMedia === next.onOpenMedia &&
    previous.onReveal === next.onReveal &&
    previous.resolveCopyPaths === next.resolveCopyPaths &&
    previous.resolveDragPath === next.resolveDragPath &&
    previous.revealLabel === next.revealLabel
  );
}

function AppBundleIcon(props: { environmentId: EnvironmentId | null; path: string }) {
  const asset = useAssetUrlState(props.environmentId, {
    _tag: "native-app-icon",
    app: { _tag: "app-path", path: props.path },
  });
  const [failedUrl, setFailedUrl] = useState<string | null>(null);
  const [loadedUrl, setLoadedUrl] = useState<string | null>(null);
  const url = asset._tag === "Success" && asset.url !== failedUrl ? asset.url : null;
  const loaded = url !== null && loadedUrl === url;
  return (
    <span
      data-app-bundle-icon=""
      aria-hidden="true"
      className="relative me-[0.2em] inline-block size-[1em] align-[calc((1cap-1em)/2)]"
    >
      <FolderIcon className={cn("size-full text-icon-muted", loaded && "invisible")} />
      {url !== null && (
        <img
          src={url}
          alt=""
          className={cn("absolute inset-0 size-full object-contain", !loaded && "invisible")}
          onLoad={() => setLoadedUrl(url)}
          onError={() => setFailedUrl(url)}
        />
      )}
    </span>
  );
}
