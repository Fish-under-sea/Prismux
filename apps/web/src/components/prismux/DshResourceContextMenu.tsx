/* oxlint-disable prismux/no-untranslated-copy -- Prismux-native Chinese DSH resource context menu copy */
import type {
  ContextMenuSource,
  DesktopDefaultBrowserInfo,
  DesktopFileApplication,
  DesktopShellBridge,
} from "@prismux/core-contracts";
import {
  ArrowUpRightIcon,
  ChevronRightIcon,
  CopyIcon,
  DownloadIcon,
  ExternalLinkIcon,
  FolderOpenIcon,
  GlobeIcon,
  Link2Icon,
  PanelRightOpenIcon,
} from "lucide-react";
import {
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type ReactNode,
} from "react";
import { createPortal } from "react-dom";

import { cn, isMacPlatform } from "../../lib/utils";

/** DSH `open-in-app.client.js` fast-wait window before opening menu without cached icon metadata. */
export const FIRST_ANSWER_WAIT_MS = 300;
const CLIENT_APPS_CACHE_TTL_MS = 10 * 60 * 1000;
const CLIENT_APPS_CACHE_MAX = 128;
const VIEWPORT_PADDING_PX = 8;

interface CachedAppsRecord {
  readonly apps: readonly DesktopFileApplication[];
  readonly expiresAt: number;
}

const clientFileAppsCache = new Map<string, CachedAppsRecord>();
const clientFileAppsInFlight = new Map<string, Promise<readonly DesktopFileApplication[]>>();
let clientDefaultBrowserCache: DesktopDefaultBrowserInfo | null | undefined = undefined;
let clientDefaultBrowserInFlight: Promise<DesktopDefaultBrowserInfo | null> | null = null;

/** Singleton active-menu closer so opening a second DSH menu immediately dismisses the previous one. */
let activeMenuCloser: (() => void) | null = null;

export function dismissActiveDshResourceContextMenu(): void {
  const close = activeMenuCloser;
  activeMenuCloser = null;
  close?.();
}

export function clearDshResourceMenuCaches(): void {
  clientFileAppsCache.clear();
  clientFileAppsInFlight.clear();
  clientDefaultBrowserCache = undefined;
  clientDefaultBrowserInFlight = null;
}

export function readDesktopShellBridge(): DesktopShellBridge | undefined {
  if (typeof window === "undefined") return undefined;
  return window.desktopBridge?.shell;
}

export function clientFileAssociationKey(filePath: string): string {
  const trimmed = filePath.trim();
  const base = trimmed.slice(Math.max(trimmed.lastIndexOf("/"), trimmed.lastIndexOf("\\")) + 1);
  const dot = base.lastIndexOf(".");
  if (dot > 0 && dot < base.length - 1) {
    return `ext:${base.slice(dot).toLowerCase()}`;
  }
  return `path:${trimmed.toLowerCase()}`;
}

export function getCachedFileApplications(
  filePath: string,
  now = Date.now(),
): readonly DesktopFileApplication[] | undefined {
  const key = clientFileAssociationKey(filePath);
  const entry = clientFileAppsCache.get(key);
  if (!entry) return undefined;
  if (entry.expiresAt <= now) {
    clientFileAppsCache.delete(key);
    return undefined;
  }
  clientFileAppsCache.delete(key);
  clientFileAppsCache.set(key, entry);
  return entry.apps;
}

export function fetchFileApplicationsWithCache(
  filePath: string,
  bridge: DesktopShellBridge | undefined = readDesktopShellBridge(),
  now = Date.now(),
): Promise<readonly DesktopFileApplication[]> {
  if (!bridge) {
    return Promise.resolve([]);
  }
  const cached = getCachedFileApplications(filePath, now);
  if (cached !== undefined) {
    return Promise.resolve(cached);
  }
  const key = clientFileAssociationKey(filePath);
  const existing = clientFileAppsInFlight.get(key);
  if (existing !== undefined) {
    return existing;
  }
  const task = bridge
    .listFileApplications(filePath)
    .then((apps) => {
      const normalized = Array.isArray(apps) ? apps : [];
      clientFileAppsCache.delete(key);
      clientFileAppsCache.set(key, {
        apps: normalized,
        expiresAt: Date.now() + CLIENT_APPS_CACHE_TTL_MS,
      });
      while (clientFileAppsCache.size > CLIENT_APPS_CACHE_MAX) {
        const oldest = clientFileAppsCache.keys().next().value;
        if (oldest === undefined) break;
        clientFileAppsCache.delete(oldest);
      }
      return normalized;
    })
    .catch(() => [] as readonly DesktopFileApplication[])
    .finally(() => {
      if (clientFileAppsInFlight.get(key) === task) {
        clientFileAppsInFlight.delete(key);
      }
    });
  clientFileAppsInFlight.set(key, task);
  return task;
}

export function getCachedDefaultBrowserInfo(): DesktopDefaultBrowserInfo | null | undefined {
  return clientDefaultBrowserCache;
}

export function fetchDefaultBrowserInfoWithCache(
  bridge: DesktopShellBridge | undefined = readDesktopShellBridge(),
): Promise<DesktopDefaultBrowserInfo | null> {
  if (!bridge) {
    return Promise.resolve(null);
  }
  if (clientDefaultBrowserCache !== undefined) {
    return Promise.resolve(clientDefaultBrowserCache);
  }
  if (clientDefaultBrowserInFlight !== null) {
    return clientDefaultBrowserInFlight;
  }
  const task = bridge
    .getDefaultBrowserInfo()
    .then((info) => {
      clientDefaultBrowserCache = info ?? null;
      return clientDefaultBrowserCache;
    })
    .catch(() => {
      clientDefaultBrowserCache = null;
      return null;
    })
    .finally(() => {
      if (clientDefaultBrowserInFlight === task) {
        clientDefaultBrowserInFlight = null;
      }
    });
  clientDefaultBrowserInFlight = task;
  return task;
}

/**
 * Waits for `pending` up to `ms` milliseconds (matching DSH's 300ms fast-wait window).
 * Never rejects; resolves as soon as `pending` settles, `ms` elapses, or `signal` aborts.
 */
export function settleWithin(
  pending: Promise<unknown>,
  ms = FIRST_ANSWER_WAIT_MS,
  signal?: AbortSignal,
): Promise<void> {
  if (signal?.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener("abort", finish);
      resolve();
    };
    const timer = setTimeout(finish, ms);
    signal?.addEventListener("abort", finish, { once: true });
    void pending.then(finish, finish);
  });
}

/**
 * Pre-fetches OS file applications with the 300ms DSH fast-wait before displaying the file menu.
 */
export async function prepareFileContextMenuApplications(
  filePath: string | null | undefined,
  options?: {
    readonly waitMs?: number;
    readonly signal?: AbortSignal;
    readonly bridge?: DesktopShellBridge | undefined;
  },
): Promise<{
  readonly initialApps: readonly DesktopFileApplication[];
  readonly pending: Promise<readonly DesktopFileApplication[]> | null;
}> {
  const bridge = options?.bridge ?? readDesktopShellBridge();
  if (!filePath || !bridge) {
    return { initialApps: [], pending: null };
  }
  const cached = getCachedFileApplications(filePath);
  if (cached !== undefined) {
    return { initialApps: cached, pending: null };
  }
  const pending = fetchFileApplicationsWithCache(filePath, bridge);
  await settleWithin(pending, options?.waitMs ?? FIRST_ANSWER_WAIT_MS, options?.signal);
  return {
    initialApps: getCachedFileApplications(filePath) ?? [],
    pending,
  };
}

/**
 * Pre-fetches real OS default browser info with the 300ms fast-wait before displaying the URL menu.
 */
export async function prepareUrlContextMenuBrowser(options?: {
  readonly waitMs?: number;
  readonly signal?: AbortSignal;
  readonly bridge?: DesktopShellBridge | undefined;
}): Promise<{
  readonly initialBrowser: DesktopDefaultBrowserInfo | null;
  readonly pending: Promise<DesktopDefaultBrowserInfo | null> | null;
}> {
  const bridge = options?.bridge ?? readDesktopShellBridge();
  if (!bridge) {
    return { initialBrowser: null, pending: null };
  }
  const cached = getCachedDefaultBrowserInfo();
  if (cached !== undefined) {
    return { initialBrowser: cached, pending: null };
  }
  const pending = fetchDefaultBrowserInfoWithCache(bridge);
  await settleWithin(pending, options?.waitMs ?? FIRST_ANSWER_WAIT_MS, options?.signal);
  return {
    initialBrowser: getCachedDefaultBrowserInfo() ?? null,
    pending,
  };
}

export interface DshMenuPosition {
  readonly x: number;
  readonly y: number;
}

export interface DshExtraUrlMenuAction {
  readonly id: string;
  readonly label: string;
  readonly onSelect: () => void | Promise<void>;
}

export interface DshFileResourceContextMenuProps {
  readonly kind: "file";
  readonly position: DshMenuPosition;
  readonly source?: ContextMenuSource | undefined;
  readonly filePath: string;
  readonly initialApplications?: readonly DesktopFileApplication[] | undefined;
  readonly pendingApplications?: Promise<readonly DesktopFileApplication[]> | null | undefined;
  readonly canOpenInSidebar?: boolean | undefined;
  readonly canOpenInFloat?: boolean | undefined;
  readonly canReveal?: boolean | undefined;
  readonly canOpenWithApp?: boolean | undefined;
  readonly canSaveAs?: boolean | undefined;
  readonly revealLabel?: string | undefined;
  readonly fallbackOpenLabel?: string | undefined;
  readonly onOpenInSidebar: () => void | Promise<void>;
  readonly onOpenInFloat: () => void | Promise<void>;
  readonly onReveal: () => void | Promise<void>;
  readonly onOpenWithApplication: (applicationId: string | null) => void | Promise<void>;
  readonly onCopyPath: () => void | Promise<void>;
  readonly onSaveAs: () => void | Promise<void>;
  readonly onClose: () => void;
  readonly shellBridge?: DesktopShellBridge | undefined;
}

export interface DshUrlResourceContextMenuProps {
  readonly kind: "url";
  readonly position: DshMenuPosition;
  readonly source?: ContextMenuSource | undefined;
  readonly url: string;
  readonly initialBrowserInfo?: DesktopDefaultBrowserInfo | null | undefined;
  readonly pendingBrowserInfo?: Promise<DesktopDefaultBrowserInfo | null> | null | undefined;
  readonly canOpenInSidebar?: boolean | undefined;
  readonly extraAction?: DshExtraUrlMenuAction | undefined;
  readonly onOpenInSidebar: () => void | Promise<void>;
  readonly onOpenExternal: () => void | Promise<void>;
  readonly onCopyLink: () => void | Promise<void>;
  readonly onClose: () => void;
  readonly shellBridge?: DesktopShellBridge | undefined;
}

export type DshResourceContextMenuProps =
  | DshFileResourceContextMenuProps
  | DshUrlResourceContextMenuProps;

function NativeAppGlyph({
  iconDataUrl,
  fallback,
  testId,
}: {
  readonly iconDataUrl: string | null | undefined;
  readonly fallback: ReactNode;
  readonly testId?: string;
}) {
  const [failedSrc, setFailedSrc] = useState<string | null>(null);
  if (iconDataUrl && iconDataUrl !== failedSrc) {
    return (
      <img
        src={iconDataUrl}
        width={16}
        height={16}
        alt=""
        draggable={false}
        data-dsh-native-icon={testId ?? "true"}
        className="size-4 shrink-0 rounded-xs object-contain"
        onError={() => setFailedSrc(iconDataUrl)}
      />
    );
  }
  return (
    <span className="inline-flex size-4 shrink-0 items-center justify-center">{fallback}</span>
  );
}

interface InternalMenuRow {
  readonly id: string;
  readonly label: string;
  readonly icon: ReactNode;
  readonly disabled: boolean;
  readonly separatorBefore?: boolean;
  readonly shortcutHint?: string;
  readonly children?: ReadonlyArray<{
    readonly id: string;
    readonly label: string;
    readonly icon: ReactNode;
    readonly onSelect: () => void | Promise<void>;
  }>;
  readonly onSelect: () => void | Promise<void>;
}

function clampMenuCoords(
  preferredX: number,
  preferredY: number,
  width: number,
  height: number,
): DshMenuPosition {
  if (typeof window === "undefined") {
    return { x: preferredX, y: preferredY };
  }
  const maxX = Math.max(VIEWPORT_PADDING_PX, window.innerWidth - width - VIEWPORT_PADDING_PX);
  const maxY = Math.max(VIEWPORT_PADDING_PX, window.innerHeight - height - VIEWPORT_PADDING_PX);
  return {
    x: Math.round(Math.min(maxX, Math.max(VIEWPORT_PADDING_PX, preferredX))),
    y: Math.round(Math.min(maxY, Math.max(VIEWPORT_PADDING_PX, preferredY))),
  };
}

export function DshResourceContextMenu(props: DshResourceContextMenuProps) {
  const { position, source = "mouse", onClose } = props;
  const menuRef = useRef<HTMLDivElement>(null);
  const submenuRef = useRef<HTMLDivElement>(null);
  const triggerItemRef = useRef<HTMLButtonElement>(null);
  const previousFocusRef = useRef<HTMLElement | null>(
    typeof document !== "undefined" && document.activeElement instanceof HTMLElement
      ? document.activeElement
      : null,
  );

  const [coords, setCoords] = useState<DshMenuPosition>(position);
  const [submenuOpen, setSubmenuOpen] = useState(false);
  const [submenuCoords, setSubmenuCoords] = useState<DshMenuPosition | null>(null);

  const [applications, setApplications] = useState<readonly DesktopFileApplication[]>(() =>
    props.kind === "file"
      ? (props.initialApplications ?? getCachedFileApplications(props.filePath) ?? [])
      : [],
  );
  const [browserInfo, setBrowserInfo] = useState<DesktopDefaultBrowserInfo | null>(() =>
    props.kind === "url"
      ? (props.initialBrowserInfo ?? getCachedDefaultBrowserInfo() ?? null)
      : null,
  );

  // Register singleton closer so opening another menu immediately dismisses this one.
  // oxlint-disable-next-line prismux/no-unreasoned-state-sync -- synchronizes with module-level singleton overlay registry
  useEffect(() => {
    const prev = activeMenuCloser;
    const closeSelf = () => onClose();
    if (prev && prev !== closeSelf) {
      prev();
    }
    activeMenuCloser = closeSelf;
    return () => {
      if (activeMenuCloser === closeSelf) {
        activeMenuCloser = null;
      }
    };
  }, [onClose]);

  const filePropsPath = props.kind === "file" ? props.filePath : "";
  const filePropsPending = props.kind === "file" ? props.pendingApplications : null;
  const urlPropsPending = props.kind === "url" ? props.pendingBrowserInfo : null;
  const shellBridgeProp = props.shellBridge;

  // Reactively update file apps if the 300ms fast-wait did not settle before opening.
  // oxlint-disable-next-line prismux/no-unreasoned-state-sync -- subscribes to async native shell IPC application lookup
  useEffect(() => {
    if (props.kind !== "file") return;
    let active = true;
    const bridge = shellBridgeProp ?? readDesktopShellBridge();
    const pending =
      filePropsPending ?? (bridge ? fetchFileApplicationsWithCache(filePropsPath, bridge) : null);
    if (!pending) return;
    void pending.then((nextApps) => {
      if (active && nextApps.length > 0) {
        setApplications(nextApps);
      }
    });
    return () => {
      active = false;
    };
  }, [props.kind, filePropsPath, filePropsPending, shellBridgeProp]);

  // Reactively update default browser info if the 300ms fast-wait did not settle before opening.
  // oxlint-disable-next-line prismux/no-unreasoned-state-sync -- subscribes to async native shell IPC default browser lookup
  useEffect(() => {
    if (props.kind !== "url") return;
    let active = true;
    const bridge = shellBridgeProp ?? readDesktopShellBridge();
    const pending = urlPropsPending ?? (bridge ? fetchDefaultBrowserInfoWithCache(bridge) : null);
    if (!pending) return;
    void pending.then((nextInfo) => {
      if (active && nextInfo !== null) {
        setBrowserInfo(nextInfo);
      }
    });
    return () => {
      active = false;
    };
  }, [props.kind, urlPropsPending, shellBridgeProp]);

  // Clamp primary menu inside viewport bounds once measured.
  // oxlint-disable-next-line prismux/no-unreasoned-state-sync -- measures rendered portal DOM bounds for viewport clamping
  useLayoutEffect(() => {
    const node = menuRef.current;
    if (!node) return;
    const rect = node.getBoundingClientRect();
    setCoords(clampMenuCoords(position.x, position.y, rect.width || 228, rect.height || 200));
  }, [position.x, position.y]);

  // Position multi-app submenu beside trigger item with automatic left-flip near right edge.
  // oxlint-disable-next-line prismux/no-unreasoned-state-sync -- measures rendered submenu DOM bounds against viewport
  useLayoutEffect(() => {
    if (!submenuOpen) {
      return;
    }
    const trigger = triggerItemRef.current;
    const sub = submenuRef.current;
    if (!trigger) return;
    const triggerRect = trigger.getBoundingClientRect();
    const subWidth = sub?.getBoundingClientRect().width || 220;
    const subHeight = sub?.getBoundingClientRect().height || 180;
    const roomRight = window.innerWidth - triggerRect.right - VIEWPORT_PADDING_PX;
    const preferredX =
      roomRight >= subWidth + 6
        ? triggerRect.right + 6
        : Math.max(VIEWPORT_PADDING_PX, triggerRect.left - subWidth - 6);
    setSubmenuCoords(clampMenuCoords(preferredX, triggerRect.top - 4, subWidth, subHeight));
  }, [submenuOpen]);

  // Initial focus: keyboard opening selects first enabled item; mouse opening focuses container.
  // oxlint-disable-next-line prismux/no-unreasoned-state-sync -- transfers imperative DOM focus to opened menu portal
  useEffect(() => {
    const menu = menuRef.current;
    if (!menu) return;
    if (source === "keyboard") {
      const firstButton = menu.querySelector<HTMLButtonElement>(
        'button[role="menuitem"]:not(:disabled)',
      );
      (firstButton ?? menu).focus({ preventScroll: true });
    } else {
      menu.focus({ preventScroll: true });
    }
  }, [source]);

  // Outside click / contextmenu / Escape / window blur dismissal.
  // oxlint-disable-next-line prismux/no-unreasoned-state-sync -- binds global document/window dismissal listeners while menu is mounted
  useEffect(() => {
    const isInside = (target: EventTarget | null) =>
      target instanceof Node &&
      (Boolean(menuRef.current?.contains(target)) || Boolean(submenuRef.current?.contains(target)));

    const onPointerDown = (event: PointerEvent) => {
      if (isInside(event.target)) return;
      onClose();
    };
    const onDocumentContextMenu = (event: MouseEvent) => {
      if (isInside(event.target)) return;
      onClose();
    };
    const onDocumentKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      event.preventDefault();
      event.stopPropagation();
      if (submenuOpen) {
        setSubmenuOpen(false);
        triggerItemRef.current?.focus({ preventScroll: true });
        return;
      }
      onClose();
      previousFocusRef.current?.focus({ preventScroll: true });
    };
    const onWindowBlur = () => onClose();
    const onWindowResize = () => onClose();

    document.addEventListener("pointerdown", onPointerDown, true);
    document.addEventListener("contextmenu", onDocumentContextMenu, true);
    document.addEventListener("keydown", onDocumentKeyDown, true);
    window.addEventListener("blur", onWindowBlur);
    window.addEventListener("resize", onWindowResize);
    return () => {
      document.removeEventListener("pointerdown", onPointerDown, true);
      document.removeEventListener("contextmenu", onDocumentContextMenu, true);
      document.removeEventListener("keydown", onDocumentKeyDown, true);
      window.removeEventListener("blur", onWindowBlur);
      window.removeEventListener("resize", onWindowResize);
    };
  }, [onClose, submenuOpen]);

  const rows: InternalMenuRow[] = (() => {
    if (props.kind === "file") {
      const defaultApp = applications.find((app) => app.isDefault) ?? applications[0] ?? null;
      const defaultRevealLabel =
        props.revealLabel ??
        (typeof navigator !== "undefined" && isMacPlatform(navigator.platform)
          ? "在 Finder 中显示"
          : "在文件夹中显示");
      const openWithLabel = defaultApp
        ? `用 ${defaultApp.name} 打开`
        : (props.fallbackOpenLabel ?? "用默认应用打开");
      const hasMultipleApps = applications.length > 1;

      return [
        {
          id: "open-sidebar",
          label: "在侧边栏打开",
          icon: <PanelRightOpenIcon className="size-4 shrink-0 text-muted-foreground" />,
          disabled: props.canOpenInSidebar === false,
          onSelect: props.onOpenInSidebar,
        },
        {
          id: "open-float",
          label: "在浮窗中打开",
          icon: <ArrowUpRightIcon className="size-4 shrink-0 text-muted-foreground" />,
          disabled: props.canOpenInFloat === false,
          onSelect: props.onOpenInFloat,
        },
        {
          id: "reveal",
          label: defaultRevealLabel,
          icon: <FolderOpenIcon className="size-4 shrink-0 text-muted-foreground" />,
          disabled: props.canReveal === false,
          separatorBefore: true,
          onSelect: props.onReveal,
        },
        {
          id: "open-with",
          label: openWithLabel,
          icon: (
            <NativeAppGlyph
              iconDataUrl={defaultApp?.iconDataUrl}
              testId="file-app"
              fallback={<ExternalLinkIcon className="size-4 shrink-0 text-muted-foreground" />}
            />
          ),
          disabled: props.canOpenWithApp === false,
          ...(hasMultipleApps
            ? {
                children: applications.map((app) => ({
                  id: `app:${app.id}`,
                  label: app.isDefault ? `${app.name}（默认）` : app.name,
                  icon: (
                    <NativeAppGlyph
                      iconDataUrl={app.iconDataUrl}
                      testId={`file-app-${app.id}`}
                      fallback={
                        <ExternalLinkIcon className="size-4 shrink-0 text-muted-foreground" />
                      }
                    />
                  ),
                  onSelect: () => props.onOpenWithApplication(app.id),
                })),
              }
            : {}),
          onSelect: () => props.onOpenWithApplication(defaultApp?.id ?? null),
        },
        {
          id: "copy-path",
          label: "复制文件路径",
          icon: <CopyIcon className="size-4 shrink-0 text-muted-foreground" />,
          disabled: false,
          separatorBefore: true,
          onSelect: props.onCopyPath,
        },
        {
          id: "save-as",
          label: "另存为…",
          icon: <DownloadIcon className="size-4 shrink-0 text-muted-foreground" />,
          disabled: props.canSaveAs === false,
          onSelect: props.onSaveAs,
        },
      ];
    }

    const externalBrowserLabel = browserInfo?.name
      ? `在 ${browserInfo.name} 中打开`
      : "在外部浏览器中打开";

    const urlRows: InternalMenuRow[] = [
      {
        id: "open-sidebar",
        label: "在侧边栏打开",
        icon: <PanelRightOpenIcon className="size-4 shrink-0 text-muted-foreground" />,
        disabled: props.canOpenInSidebar === false,
        onSelect: props.onOpenInSidebar,
      },
      {
        id: "open-external",
        label: externalBrowserLabel,
        icon: (
          <NativeAppGlyph
            iconDataUrl={browserInfo?.iconDataUrl}
            testId="default-browser"
            fallback={<GlobeIcon className="size-4 shrink-0 text-muted-foreground" />}
          />
        ),
        disabled: false,
        onSelect: props.onOpenExternal,
      },
      {
        id: "copy-link",
        label: "复制链接地址",
        icon: <Link2Icon className="size-4 shrink-0 text-muted-foreground" />,
        disabled: false,
        onSelect: props.onCopyLink,
      },
    ];

    if (props.extraAction) {
      urlRows.push({
        id: props.extraAction.id,
        label: props.extraAction.label,
        icon: <Link2Icon className="size-4 shrink-0 text-muted-foreground" />,
        disabled: false,
        separatorBefore: true,
        onSelect: props.extraAction.onSelect,
      });
    }

    return urlRows;
  })();

  const openWithChildren = rows.find((row) => row.id === "open-with")?.children;

  const invokeAndClose = (action: () => void | Promise<void>) => {
    onClose();
    void Promise.resolve(action()).catch(() => undefined);
  };

  const handleMenuKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>, isSubmenu = false) => {
    const container = isSubmenu ? submenuRef.current : menuRef.current;
    if (!container) return;
    const buttons = [
      ...container.querySelectorAll<HTMLButtonElement>('button[role="menuitem"]:not(:disabled)'),
    ];
    if (buttons.length === 0) return;
    const currentIndex = buttons.indexOf(document.activeElement as HTMLButtonElement);

    switch (event.key) {
      case "ArrowDown": {
        event.preventDefault();
        const next = buttons[(currentIndex + 1) % buttons.length];
        next?.focus({ preventScroll: true });
        return;
      }
      case "ArrowUp": {
        event.preventDefault();
        const prev =
          buttons[(currentIndex <= 0 ? buttons.length - 1 : currentIndex - 1) % buttons.length];
        prev?.focus({ preventScroll: true });
        return;
      }
      case "Home": {
        event.preventDefault();
        buttons[0]?.focus({ preventScroll: true });
        return;
      }
      case "End": {
        event.preventDefault();
        buttons.at(-1)?.focus({ preventScroll: true });
        return;
      }
      case "ArrowRight": {
        if (!isSubmenu && document.activeElement === triggerItemRef.current && openWithChildren) {
          event.preventDefault();
          setSubmenuOpen(true);
          requestAnimationFrame(() => {
            submenuRef.current
              ?.querySelector<HTMLButtonElement>('button[role="menuitem"]:not(:disabled)')
              ?.focus({ preventScroll: true });
          });
        }
        return;
      }
      case "ArrowLeft": {
        if (isSubmenu) {
          event.preventDefault();
          setSubmenuOpen(false);
          triggerItemRef.current?.focus({ preventScroll: true });
        }
        return;
      }
      case "Tab": {
        onClose();
        return;
      }
      default:
        return;
    }
  };

  if (typeof document === "undefined") {
    return null;
  }

  return createPortal(
    <>
      <div
        ref={menuRef}
        role="menu"
        tabIndex={-1}
        aria-label={props.kind === "file" ? "文件操作菜单" : "网页链接菜单"}
        data-dsh-context-menu="true"
        data-dsh-context-menu-kind={props.kind}
        data-pmx-glass-zone="overlays"
        data-pmx-overlay-shell="true"
        onKeyDown={(event) => handleMenuKeyDown(event, false)}
        onContextMenu={(event) => event.preventDefault()}
        style={{
          position: "fixed",
          left: `${coords.x}px`,
          top: `${coords.y}px`,
          zIndex: 10020,
          background:
            "var(--pmx-glass-zone-overlays-bg, color-mix(in srgb, var(--popover, #18191e) 94%, transparent))",
          backdropFilter:
            "blur(var(--pmx-glass-zone-overlays-blur, 26px)) saturate(var(--pmx-glass-zone-overlays-saturation, 1.45))",
          WebkitBackdropFilter:
            "blur(var(--pmx-glass-zone-overlays-blur, 26px)) saturate(var(--pmx-glass-zone-overlays-saturation, 1.45))",
          boxShadow:
            "0 18px 48px -12px rgba(0, 0, 0, 0.52), 0 0 0 0.5px rgba(255, 255, 255, 0.08) inset",
        }}
        className="min-w-[216px] max-w-[304px] rounded-xl border border-border/75 p-1 text-popover-foreground outline-none"
      >
        {rows.map((row) => {
          const hasChildren = Boolean(row.children && row.children.length > 0);
          return (
            <div key={row.id} className="contents">
              {row.separatorBefore ? (
                <div
                  role="separator"
                  className="mx-2 my-1 h-px bg-border/65"
                  data-dsh-menu-separator="true"
                />
              ) : null}
              <button
                ref={row.id === "open-with" ? triggerItemRef : undefined}
                type="button"
                role="menuitem"
                disabled={row.disabled}
                aria-disabled={row.disabled ? "true" : undefined}
                aria-haspopup={hasChildren ? "menu" : undefined}
                aria-expanded={hasChildren ? (submenuOpen ? "true" : "false") : undefined}
                data-dsh-menu-item={row.id}
                data-browser-name={
                  props.kind === "url" && row.id === "open-external"
                    ? (browserInfo?.name ?? "")
                    : undefined
                }
                onMouseEnter={() => {
                  if (hasChildren && !row.disabled) {
                    setSubmenuOpen(true);
                  } else if (submenuOpen) {
                    setSubmenuOpen(false);
                  }
                }}
                onClick={() => {
                  if (row.disabled) return;
                  invokeAndClose(row.onSelect);
                }}
                className={cn(
                  "flex h-8 w-full cursor-default select-none items-center gap-2.5 rounded-lg px-2.5 text-left text-xs leading-5 outline-none transition-colors",
                  row.disabled
                    ? "pointer-events-none text-muted-foreground/50"
                    : "text-foreground hover:bg-accent/85 hover:text-accent-foreground focus-visible:bg-accent/85 focus-visible:text-accent-foreground",
                )}
              >
                {row.icon}
                <span className="min-w-0 flex-1 truncate">{row.label}</span>
                {hasChildren ? (
                  <ChevronRightIcon
                    className="ms-auto size-3.5 shrink-0 text-muted-foreground"
                    aria-hidden="true"
                  />
                ) : row.shortcutHint ? (
                  <span className="ms-auto shrink-0 font-mono text-2xs text-muted-foreground">
                    {row.shortcutHint}
                  </span>
                ) : null}
              </button>
            </div>
          );
        })}
      </div>

      {submenuOpen && openWithChildren && openWithChildren.length > 0 ? (
        <div
          ref={submenuRef}
          role="menu"
          tabIndex={-1}
          aria-label="选择打开方式"
          data-dsh-context-submenu="open-with"
          data-pmx-glass-zone="overlays"
          data-pmx-overlay-shell="true"
          onKeyDown={(event) => handleMenuKeyDown(event, true)}
          onContextMenu={(event) => event.preventDefault()}
          style={{
            position: "fixed",
            left: `${submenuCoords?.x ?? coords.x + 220}px`,
            top: `${submenuCoords?.y ?? coords.y}px`,
            zIndex: 10021,
            background:
              "var(--pmx-glass-zone-overlays-bg, color-mix(in srgb, var(--popover, #18191e) 94%, transparent))",
            backdropFilter:
              "blur(var(--pmx-glass-zone-overlays-blur, 26px)) saturate(var(--pmx-glass-zone-overlays-saturation, 1.45))",
            WebkitBackdropFilter:
              "blur(var(--pmx-glass-zone-overlays-blur, 26px)) saturate(var(--pmx-glass-zone-overlays-saturation, 1.45))",
            boxShadow:
              "0 18px 48px -12px rgba(0, 0, 0, 0.52), 0 0 0 0.5px rgba(255, 255, 255, 0.08) inset",
          }}
          className="min-w-[200px] max-w-[280px] rounded-xl border border-border/75 p-1 text-popover-foreground outline-none"
        >
          {openWithChildren.map((child) => (
            <button
              key={child.id}
              type="button"
              role="menuitem"
              data-dsh-submenu-item={child.id}
              onClick={() => invokeAndClose(child.onSelect)}
              className="flex h-8 w-full cursor-default select-none items-center gap-2.5 rounded-lg px-2.5 text-left text-xs leading-5 text-foreground outline-none transition-colors hover:bg-accent/85 hover:text-accent-foreground focus-visible:bg-accent/85 focus-visible:text-accent-foreground"
            >
              {child.icon}
              <span className="min-w-0 flex-1 truncate">{child.label}</span>
            </button>
          ))}
        </div>
      ) : null}
    </>,
    document.body,
  );
}
