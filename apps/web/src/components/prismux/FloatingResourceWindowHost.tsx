/* oxlint-disable prismux/no-untranslated-copy -- Prismux-native Chinese floating resource preview window copy */
import type {
  EditorId,
  EnvironmentId,
  ProjectId,
  ResolvedKeybindingsConfig,
  ScopedThreadRef,
} from "@prismux/core-contracts";
import {
  Code2Icon,
  ExternalLinkIcon,
  FileTextIcon,
  FolderOpenIcon,
  GlobeIcon,
  Maximize2Icon,
  Minimize2Icon,
  MinusIcon,
  PanelRightIcon,
  RefreshCwIcon,
  XIcon,
} from "lucide-react";
import {
  lazy,
  Suspense,
  useEffect,
  useRef,
  useState,
  type PointerEvent as ReactPointerEvent,
  type ReactNode,
} from "react";
import { createPortal } from "react-dom";

/* oxlint-disable prismux/no-untranslated-copy -- Prismux-native Chinese floating resource preview window copy */
import type { DraftId } from "../../composerDraftStore";
import { cn } from "../../lib/utils";
import { readLocalApi } from "../../localApi";
import {
  computeResizedRect,
  readCurrentViewport,
  useFloatingWindowStore,
  type FloatingResizeDirection,
  type FloatingResourceWindow,
  type FloatingWindowRect,
} from "../../prismux/floatingWindowStore";
import { rightPanelHostRef, useRightPanelStore } from "../../rightPanelStore";
import { RenderErrorBoundary } from "../RenderErrorBoundary";
import { Spinner } from "../ui/spinner";

const FilePreviewPanel = lazy(() => import("../files/FilePreviewPanel"));

const CODE_FILE_EXTENSIONS = new Set([
  "ts",
  "tsx",
  "js",
  "jsx",
  "mjs",
  "cjs",
  "json",
  "yaml",
  "yml",
  "toml",
  "py",
  "rs",
  "go",
  "java",
  "kt",
  "c",
  "cpp",
  "h",
  "cs",
  "rb",
  "php",
  "sh",
  "ps1",
  "css",
  "scss",
  "html",
  "htm",
  "xml",
  "sql",
  "vue",
  "svelte",
]);

const RESIZE_HANDLES: ReadonlyArray<{
  readonly dir: FloatingResizeDirection;
  readonly className: string;
}> = [
  { dir: "n", className: "inset-x-3 -top-1 h-2 cursor-ns-resize" },
  { dir: "s", className: "inset-x-3 -bottom-1 h-2 cursor-ns-resize" },
  { dir: "e", className: "inset-y-3 -right-1 w-2 cursor-ew-resize" },
  { dir: "w", className: "inset-y-3 -left-1 w-2 cursor-ew-resize" },
  { dir: "ne", className: "-top-1 -right-1 size-3.5 cursor-nesw-resize" },
  { dir: "nw", className: "-top-1 -left-1 size-3.5 cursor-nwse-resize" },
  { dir: "se", className: "-right-1 -bottom-1 size-3.5 cursor-nwse-resize" },
  { dir: "sw", className: "-bottom-1 -left-1 size-3.5 cursor-nesw-resize" },
];

function isSafeHttpUrl(rawUrl: string | undefined): rawUrl is string {
  if (!rawUrl) return false;
  try {
    const parsed = new URL(rawUrl);
    return parsed.protocol === "http:" || parsed.protocol === "https:";
  } catch {
    return false;
  }
}

function isCodeFilePath(filePath: string | undefined): boolean {
  if (!filePath) return false;
  const base = filePath.replaceAll("\\", "/").split("/").pop() ?? "";
  const dot = base.lastIndexOf(".");
  if (dot <= 0) return false;
  return CODE_FILE_EXTENSIONS.has(base.slice(dot + 1).toLowerCase());
}

function resolveDisplaySubtitle(win: FloatingResourceWindow): string | null {
  if (win.kind === "url" && win.url) {
    try {
      return new URL(win.url).hostname;
    } catch {
      return win.url;
    }
  }
  if (win.kind === "file" && win.filePath) {
    return win.line !== undefined ? `${win.filePath}:${win.line}` : win.filePath;
  }
  return null;
}

export interface FloatingResourceWindowHostProps {
  readonly environmentId?: EnvironmentId | undefined;
  readonly threadRef?: ScopedThreadRef | null | undefined;
  readonly cwd?: string | undefined;
  readonly projectName?: string | null | undefined;
  readonly projectId?: ProjectId | undefined;
  readonly composerDraftTarget?: ScopedThreadRef | DraftId | undefined;
  readonly keybindings?: ResolvedKeybindingsConfig | undefined;
  readonly availableEditors?: ReadonlyArray<EditorId> | undefined;
  readonly workspaceMutationId?: string | null | undefined;
  readonly onDockFile?: ((win: FloatingResourceWindow) => void) | undefined;
  readonly onDockUrl?: ((win: FloatingResourceWindow) => void) | undefined;
  readonly onOpenExternalUrl?: ((url: string) => void | Promise<void>) | undefined;
  readonly onOpenExternalFile?: ((filePath: string) => void | Promise<void>) | undefined;
  readonly onRevealFile?: ((filePath: string) => void | Promise<void>) | undefined;
  readonly renderFileContent?: ((win: FloatingResourceWindow) => ReactNode) | undefined;
  readonly renderUrlContent?: ((win: FloatingResourceWindow) => ReactNode) | undefined;
}

interface FloatingWindowCardProps {
  readonly win: FloatingResourceWindow;
  readonly isTopmost: boolean;
  readonly hostProps: FloatingResourceWindowHostProps;
}

function FloatingUrlPreviewBody({
  url,
  title,
  onOpenExternal,
}: {
  readonly url: string;
  readonly title: string;
  readonly onOpenExternal: () => void;
}) {
  const [reloadNonce, setReloadNonce] = useState(0);

  if (!isSafeHttpUrl(url)) {
    return (
      <div className="flex min-h-0 flex-1 flex-col items-center justify-center gap-2 p-6 text-center text-xs text-muted-foreground">
        <p className="font-medium text-foreground">无法预览该链接</p>
        <p className="max-w-sm break-all">{url}</p>
      </div>
    );
  }

  return (
    <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
      <div className="flex h-8 shrink-0 items-center gap-1.5 border-b border-border/60 bg-background/60 px-2.5 text-xs">
        <button
          type="button"
          onClick={() => setReloadNonce((n) => n + 1)}
          aria-label="重新加载网页"
          className="inline-flex size-6 shrink-0 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
        >
          <RefreshCwIcon className="size-3.5" />
        </button>
        <div className="min-w-0 flex-1 truncate rounded-md border border-border/50 bg-background/70 px-2 py-0.5 font-mono text-2xs text-muted-foreground select-all">
          {url}
        </div>
        <button
          type="button"
          onClick={onOpenExternal}
          aria-label="在外部浏览器中打开"
          className="inline-flex size-6 shrink-0 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
        >
          <ExternalLinkIcon className="size-3.5" />
        </button>
      </div>
      <iframe
        key={`${url}#${reloadNonce}`}
        src={url}
        title={title}
        sandbox="allow-scripts allow-forms allow-popups allow-downloads"
        referrerPolicy="no-referrer"
        className="min-h-0 w-full flex-1 border-0 bg-white"
      />
    </div>
  );
}

function FloatingWindowCard({ win, isTopmost, hostProps }: FloatingWindowCardProps) {
  const focusWindow = useFloatingWindowStore((s) => s.focusWindow);
  const moveWindow = useFloatingWindowStore((s) => s.moveWindow);
  const resizeWindow = useFloatingWindowStore((s) => s.resizeWindow);
  const toggleMinimize = useFloatingWindowStore((s) => s.toggleMinimize);
  const toggleMaximize = useFloatingWindowStore((s) => s.toggleMaximize);
  const closeWindow = useFloatingWindowStore((s) => s.closeWindow);
  const dockToSidebar = useFloatingWindowStore((s) => s.dockToSidebar);

  const [interacting, setInteracting] = useState(false);

  const dragRef = useRef<{
    readonly pointerId: number;
    readonly startClientX: number;
    readonly startClientY: number;
    readonly startRect: FloatingWindowRect;
  } | null>(null);

  const resizeRef = useRef<{
    readonly pointerId: number;
    readonly direction: FloatingResizeDirection;
    readonly startClientX: number;
    readonly startClientY: number;
    readonly startRect: FloatingWindowRect;
  } | null>(null);

  const effectiveThreadRef = win.threadRef ?? hostProps.threadRef ?? undefined;
  const effectiveEnvironmentId =
    win.environmentId ?? effectiveThreadRef?.environmentId ?? hostProps.environmentId;
  const effectiveCwd = win.cwd ?? hostProps.cwd ?? "";
  const effectiveAbsolutePath = win.absolutePath ?? win.filePath;
  const subtitle = resolveDisplaySubtitle(win);

  const handleHeaderPointerDown = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (event.button !== 0) return;
    if ((event.target as Element | null)?.closest("button")) return;
    focusWindow(win.id);
    if (win.maximized) return;
    event.preventDefault();
    try {
      event.currentTarget.setPointerCapture(event.pointerId);
    } catch {
      // Synthetic pointer events in tests may not register an active pointer id.
    }
    dragRef.current = {
      pointerId: event.pointerId,
      startClientX: event.clientX,
      startClientY: event.clientY,
      startRect: win.rect,
    };
    setInteracting(true);
  };

  const handleHeaderPointerMove = (event: ReactPointerEvent<HTMLDivElement>) => {
    const active = dragRef.current;
    if (!active || active.pointerId !== event.pointerId) return;
    const dx = event.clientX - active.startClientX;
    const dy = event.clientY - active.startClientY;
    moveWindow(win.id, active.startRect.x + dx, active.startRect.y + dy, readCurrentViewport());
  };

  const handleHeaderPointerEnd = (event: ReactPointerEvent<HTMLDivElement>) => {
    const active = dragRef.current;
    if (!active || active.pointerId !== event.pointerId) return;
    dragRef.current = null;
    setInteracting(false);
    try {
      if (event.currentTarget.hasPointerCapture(event.pointerId)) {
        event.currentTarget.releasePointerCapture(event.pointerId);
      }
    } catch {
      // Ignore synthetic capture release errors.
    }
  };

  const handleResizePointerDown =
    (direction: FloatingResizeDirection) => (event: ReactPointerEvent<HTMLDivElement>) => {
      if (event.button !== 0 || win.maximized) return;
      event.preventDefault();
      event.stopPropagation();
      focusWindow(win.id);
      try {
        event.currentTarget.setPointerCapture(event.pointerId);
      } catch {
        // Synthetic pointer events in tests may not register an active pointer id.
      }
      resizeRef.current = {
        pointerId: event.pointerId,
        direction,
        startClientX: event.clientX,
        startClientY: event.clientY,
        startRect: win.rect,
      };
      setInteracting(true);
    };

  const handleResizePointerMove = (event: ReactPointerEvent<HTMLDivElement>) => {
    const active = resizeRef.current;
    if (!active || active.pointerId !== event.pointerId) return;
    const dx = event.clientX - active.startClientX;
    const dy = event.clientY - active.startClientY;
    const nextRect = computeResizedRect(
      active.startRect,
      active.direction,
      dx,
      dy,
      readCurrentViewport(),
    );
    resizeWindow(win.id, nextRect, readCurrentViewport());
  };

  const handleResizePointerEnd = (event: ReactPointerEvent<HTMLDivElement>) => {
    const active = resizeRef.current;
    if (!active || active.pointerId !== event.pointerId) return;
    resizeRef.current = null;
    setInteracting(false);
    try {
      if (event.currentTarget.hasPointerCapture(event.pointerId)) {
        event.currentTarget.releasePointerCapture(event.pointerId);
      }
    } catch {
      // Ignore synthetic capture release errors.
    }
  };

  const handleDockToSidebar = () => {
    dockToSidebar(win.id, {
      onDockFile: (target) => {
        if (hostProps.onDockFile) {
          hostProps.onDockFile(target);
          return;
        }
        const targetRef = target.threadRef ?? hostProps.threadRef;
        if (targetRef && target.filePath) {
          useRightPanelStore
            .getState()
            .openFile(rightPanelHostRef(targetRef), target.filePath, target.line);
        }
      },
      onDockUrl: hostProps.onDockUrl,
    });
  };

  const handleRevealFile = () => {
    if (!effectiveAbsolutePath) return;
    if (hostProps.onRevealFile) {
      void hostProps.onRevealFile(effectiveAbsolutePath);
      return;
    }
    void window.desktopBridge?.shell?.showItemInFolder(effectiveAbsolutePath);
  };

  const handleOpenExternal = () => {
    if (win.kind === "url" && win.url) {
      if (hostProps.onOpenExternalUrl) {
        void hostProps.onOpenExternalUrl(win.url);
        return;
      }
      void readLocalApi()?.shell.openExternal(win.url);
      return;
    }
    if (win.kind === "file" && effectiveAbsolutePath) {
      if (hostProps.onOpenExternalFile) {
        void hostProps.onOpenExternalFile(effectiveAbsolutePath);
        return;
      }
      void window.desktopBridge?.shell?.openWithApplication(effectiveAbsolutePath, null);
    }
  };

  const renderBody = (): ReactNode => {
    if (win.kind === "url") {
      if (hostProps.renderUrlContent) {
        return hostProps.renderUrlContent(win);
      }
      return (
        <FloatingUrlPreviewBody
          url={win.url ?? ""}
          title={win.title}
          onOpenExternal={handleOpenExternal}
        />
      );
    }

    if (hostProps.renderFileContent) {
      return hostProps.renderFileContent(win);
    }

    if (effectiveEnvironmentId && effectiveThreadRef && win.filePath) {
      return (
        <RenderErrorBoundary
          resetKeys={[win.id, win.filePath]}
          fallback={
            <div className="flex min-h-0 flex-1 flex-col items-center justify-center gap-2 p-6 text-center text-xs text-muted-foreground">
              <p className="font-medium text-foreground">预览加载失败</p>
              <p className="max-w-md break-all font-mono">{effectiveAbsolutePath}</p>
            </div>
          }
        >
          <Suspense
            fallback={
              <div className="flex min-h-0 flex-1 items-center justify-center text-muted-foreground">
                <Spinner size="lg" />
              </div>
            }
          >
            <FilePreviewPanel
              key={`float:${effectiveEnvironmentId}:${win.filePath}`}
              environmentId={effectiveEnvironmentId}
              cwd={effectiveCwd}
              projectName={hostProps.projectName ?? ""}
              projectId={hostProps.projectId}
              relativePath={win.filePath}
              threadRef={effectiveThreadRef}
              composerDraftTarget={hostProps.composerDraftTarget ?? effectiveThreadRef}
              keybindings={hostProps.keybindings ?? []}
              availableEditors={hostProps.availableEditors ?? []}
              openInShortcutEnabled={false}
              revealLine={win.line ?? null}
              revealRequestId={win.line !== undefined ? 1 : 0}
              onOpenFile={(nextPath) => {
                useFloatingWindowStore.getState().openFile({
                  filePath: nextPath,
                  threadRef: effectiveThreadRef,
                  environmentId: effectiveEnvironmentId,
                  cwd: effectiveCwd,
                });
              }}
              onNavigateFolder={() => undefined}
              folderTrail={undefined}
              onPendingChange={() => undefined}
              selectedFilePending={false}
              workspaceMutationId={hostProps.workspaceMutationId ?? null}
            />
          </Suspense>
        </RenderErrorBoundary>
      );
    }

    return (
      <div className="flex min-h-0 flex-1 flex-col items-center justify-center gap-2 p-6 text-center text-xs text-muted-foreground">
        <FileTextIcon className="size-8 opacity-50" />
        <p className="font-medium text-foreground">{win.title}</p>
        {effectiveAbsolutePath ? (
          <p className="max-w-md break-all font-mono text-2xs">{effectiveAbsolutePath}</p>
        ) : null}
      </div>
    );
  };

  const HeaderIcon =
    win.kind === "url" ? GlobeIcon : isCodeFilePath(win.filePath) ? Code2Icon : FileTextIcon;

  return (
    <section
      role="dialog"
      aria-label={`浮窗预览：${win.title}`}
      data-floating-resource-window={win.id}
      data-floating-resource-kind={win.kind}
      data-floating-window-active={isTopmost ? "true" : "false"}
      data-floating-window-maximized={win.maximized ? "true" : "false"}
      data-pmx-glass-zone="overlays"
      data-pmx-overlay-shell="true"
      onPointerDown={() => focusWindow(win.id)}
      style={{
        position: "fixed",
        left: `${win.rect.x}px`,
        top: `${win.rect.y}px`,
        width: `${win.rect.width}px`,
        height: `${win.rect.height}px`,
        zIndex: win.zIndex,
        background: "var(--pmx-glass-zone-overlays-bg, var(--popover, rgba(22, 23, 28, 0.94)))",
        backdropFilter:
          "blur(var(--pmx-glass-zone-overlays-blur, 28px)) saturate(var(--pmx-glass-zone-overlays-saturation, 1.45))",
        WebkitBackdropFilter:
          "blur(var(--pmx-glass-zone-overlays-blur, 28px)) saturate(var(--pmx-glass-zone-overlays-saturation, 1.45))",
        boxShadow: isTopmost
          ? "0 24px 64px -16px rgba(0, 0, 0, 0.58), 0 0 0 1px color-mix(in srgb, var(--pmx-accent, var(--primary)) 24%, transparent)"
          : "0 16px 42px -16px rgba(0, 0, 0, 0.42)",
      }}
      className={cn(
        "pointer-events-auto flex flex-col overflow-hidden rounded-2xl border text-foreground transition-shadow duration-150",
        isTopmost ? "border-primary/40" : "border-border/70",
      )}
    >
      {/* Titlebar (draggable with Pointer Capture, double-click to maximize/restore) */}
      <header
        data-floating-window-header="true"
        onPointerDown={handleHeaderPointerDown}
        onPointerMove={handleHeaderPointerMove}
        onPointerUp={handleHeaderPointerEnd}
        onPointerCancel={handleHeaderPointerEnd}
        onDoubleClick={(event) => {
          if ((event.target as Element | null)?.closest("button")) return;
          toggleMaximize(win.id, readCurrentViewport());
        }}
        className={cn(
          "flex h-10 shrink-0 select-none items-center justify-between gap-2 border-b border-border/60 bg-background/50 px-3",
          win.maximized ? "cursor-default" : "cursor-grab active:cursor-grabbing",
        )}
      >
        <div className="flex min-w-0 flex-1 items-center gap-2">
          <HeaderIcon className="size-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />
          <span className="truncate text-xs font-medium text-foreground">{win.title}</span>
          {subtitle && subtitle !== win.title ? (
            <span className="hidden truncate font-mono text-2xs text-muted-foreground/80 sm:inline">
              {subtitle}
            </span>
          ) : null}
        </div>

        <div className="flex shrink-0 items-center gap-0.5">
          <button
            type="button"
            data-floating-action="dock-sidebar"
            aria-label="停靠回侧边栏"
            onClick={handleDockToSidebar}
            className="inline-flex size-6.5 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
          >
            <PanelRightIcon className="size-3.5" />
          </button>

          {win.kind === "file" && effectiveAbsolutePath ? (
            <button
              type="button"
              data-floating-action="reveal"
              aria-label="在文件夹中显示"
              onClick={handleRevealFile}
              className="inline-flex size-6.5 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
            >
              <FolderOpenIcon className="size-3.5" />
            </button>
          ) : null}

          <button
            type="button"
            data-floating-action="open-external"
            aria-label={win.kind === "url" ? "在外部浏览器中打开" : "在外部应用中打开"}
            onClick={handleOpenExternal}
            className="inline-flex size-6.5 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
          >
            <ExternalLinkIcon className="size-3.5" />
          </button>

          <button
            type="button"
            data-floating-action="minimize"
            aria-label="最小化"
            onClick={() => toggleMinimize(win.id)}
            className="inline-flex size-6.5 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
          >
            <MinusIcon className="size-3.5" />
          </button>

          <button
            type="button"
            data-floating-action="maximize"
            aria-label={win.maximized ? "还原" : "最大化"}
            onClick={() => toggleMaximize(win.id, readCurrentViewport())}
            className="inline-flex size-6.5 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
          >
            {win.maximized ? (
              <Minimize2Icon className="size-3.5" />
            ) : (
              <Maximize2Icon className="size-3.5" />
            )}
          </button>

          <button
            type="button"
            data-floating-action="close"
            aria-label="关闭"
            onClick={() => closeWindow(win.id)}
            className="inline-flex size-6.5 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-destructive/15 hover:text-destructive"
          >
            <XIcon className="size-3.5" />
          </button>
        </div>
      </header>

      {/* Body container — disables pointer events while dragging/resizing so iframes do not steal capture */}
      <div
        data-floating-window-body="true"
        className={cn(
          "flex min-h-0 flex-1 flex-col overflow-hidden bg-background/85",
          interacting && "pointer-events-none select-none",
        )}
      >
        {renderBody()}
      </div>

      {/* 8-direction resize handles */}
      {!win.maximized
        ? RESIZE_HANDLES.map(({ dir, className }) => (
            <div
              key={dir}
              aria-hidden="true"
              data-floating-resize-handle={dir}
              onPointerDown={handleResizePointerDown(dir)}
              onPointerMove={handleResizePointerMove}
              onPointerUp={handleResizePointerEnd}
              onPointerCancel={handleResizePointerEnd}
              className={cn("absolute z-10 touch-none", className)}
            />
          ))
        : null}
    </section>
  );
}

export function FloatingResourceWindowHost(props: FloatingResourceWindowHostProps) {
  const windows = useFloatingWindowStore((s) => s.windows);
  const focusWindow = useFloatingWindowStore((s) => s.focusWindow);
  const closeWindow = useFloatingWindowStore((s) => s.closeWindow);
  const moveWindow = useFloatingWindowStore((s) => s.moveWindow);

  // Re-clamp open floating windows when the host viewport resizes.
  // oxlint-disable-next-line prismux/no-unreasoned-state-sync -- binds host window resize listener while floating windows exist
  useEffect(() => {
    if (windows.length === 0) return;
    const onResize = () => {
      const viewport = readCurrentViewport();
      for (const win of useFloatingWindowStore.getState().windows) {
        if (!win.maximized && !win.minimized) {
          moveWindow(win.id, win.rect.x, win.rect.y, viewport);
        }
      }
    };
    window.addEventListener("resize", onResize);
    return () => window.removeEventListener("resize", onResize);
  }, [windows.length, moveWindow]);

  if (typeof document === "undefined" || windows.length === 0) {
    return null;
  }

  const visibleWindows = windows.filter((win) => !win.minimized);
  const minimizedWindows = windows.filter((win) => win.minimized);
  const highestZIndex = visibleWindows.reduce((max, win) => Math.max(max, win.zIndex), 0);

  return createPortal(
    <div data-floating-resource-host="true" className="pointer-events-none fixed inset-0 z-[75]">
      {visibleWindows.map((win) => (
        <FloatingWindowCard
          key={win.id}
          win={win}
          isTopmost={win.zIndex === highestZIndex}
          hostProps={props}
        />
      ))}

      {minimizedWindows.length > 0 ? (
        <div
          data-floating-minimized-dock="true"
          className="pointer-events-auto fixed right-4 bottom-4 z-[9990] flex max-w-[calc(100vw-2rem)] flex-wrap items-center justify-end gap-2"
        >
          {minimizedWindows.map((win) => (
            <div
              key={win.id}
              data-floating-minimized-pill={win.id}
              data-pmx-glass-zone="overlays"
              data-pmx-overlay-shell="true"
              style={{
                background:
                  "var(--pmx-glass-zone-overlays-bg, var(--popover, rgba(22, 23, 28, 0.92)))",
                backdropFilter: "blur(20px) saturate(1.4)",
                WebkitBackdropFilter: "blur(20px) saturate(1.4)",
              }}
              className="flex items-center gap-1.5 rounded-full border border-border/70 py-1 pr-1.5 pl-2.5 text-xs text-foreground shadow-lg"
            >
              <button
                type="button"
                aria-label={`还原 ${win.title}`}
                onClick={() => focusWindow(win.id)}
                className="flex max-w-44 items-center gap-1.5 truncate text-left hover:text-primary"
              >
                {win.kind === "url" ? (
                  <GlobeIcon className="size-3.5 shrink-0 text-muted-foreground" />
                ) : (
                  <FileTextIcon className="size-3.5 shrink-0 text-muted-foreground" />
                )}
                <span className="truncate">{win.title}</span>
              </button>
              <button
                type="button"
                aria-label={`关闭 ${win.title}`}
                onClick={() => closeWindow(win.id)}
                className="inline-flex size-4.5 items-center justify-center rounded-full text-muted-foreground hover:bg-destructive/15 hover:text-destructive"
              >
                <XIcon className="size-3" />
              </button>
            </div>
          ))}
        </div>
      ) : null}
    </div>,
    document.body,
  );
}
