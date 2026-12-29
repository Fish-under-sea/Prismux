import { DEFAULT_INNER_STAGE_RADIUS_PX } from "./glassEngine.js";

export const PMX_SHELL_CUTOUT_ROOT_ATTR = "data-pmx-shell-cutout";
export const PMX_SHELL_BACKDROP_ATTR = "data-pmx-shell-backdrop";
export const PMX_SHELL_CUTOUT_SVG_ATTR = "data-pmx-shell-cutout-svg";
export const PMX_CUTOUT_ACTIVE_ATTR = "data-pmx-cutout-active";
export const PMX_SHELL_CUTOUT_MASK_ID = "pmx-shell-cutout-mask";

export const DEFAULT_SHELL_CUTOUT_INSET_PX = 0.5;
export const DEFAULT_STAGE_FRAME_SELECTOR = '[data-pmx-stage-frame="1"]';
export const DEFAULT_SPLIT_GRID_SELECTOR =
  '[data-workspace-split-grid="true"][data-split-active="1"]';
const SPLIT_PANE_BODY_SELECTOR = "[data-workspace-pane-body]";
const SPLIT_ARENA_HEADER_SELECTOR = '[data-split-arena-header="1"]';
export const DEFAULT_RIGHT_SIDEBAR_SELECTOR =
  '[data-preview-panel-mode="inline"]:not([data-preview-panel-maximized="true"])';
const SIDEBAR_GAP_SELECTOR = '[data-slot="sidebar-gap"], [data-slot="sidebar-container"]';
const SIDEBAR_INSET_SELECTOR = 'main[data-slot="sidebar-inset"]';
const CANVAS_ZONE_SELECTOR =
  '[data-pmx-glass-zone="mainCanvas"], [data-pmx-glass-zone="workPanels"]';
const STAGE_CORNER_SELECTOR = "[data-pmx-stage-corner]";
const HAS_STAGE_ATTR = "data-pmx-has-stage";
const HAS_SPLIT_ATTR = "data-pmx-has-split";
const HAS_CANVAS_ATTR = "data-pmx-has-canvas";
const HAS_CORNERS_ATTR = "data-pmx-has-corners";

const SVG_NS = "http://www.w3.org/2000/svg";
const MIN_VISIBLE_EXTENT_PX = 1;
const DEFAULT_MAX_TRANSITION_TRACK_MS = 650;

const LAYOUT_TRANSITION_PROPS = new Set([
  "all",
  "width",
  "min-width",
  "max-width",
  "height",
  "left",
  "right",
  "top",
  "bottom",
  "flex",
  "flex-basis",
  "margin",
  "margin-left",
  "margin-right",
  "padding",
  "padding-left",
  "padding-right",
  "grid-template-columns",
  "grid-template-rows",
  "transform",
  "translate",
]);

export interface ShellCutoutRect {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

export interface ShellCutoutHole extends ShellCutoutRect {
  readonly rx: number;
  readonly ry: number;
}

export interface ShellCutoutGeometryInput {
  readonly viewportWidth: number;
  readonly viewportHeight: number;
  readonly stageRects: readonly ShellCutoutRect[];
  readonly stageRadiusPx?: number;
  readonly insetPx?: number;
  readonly glassActive: boolean;
  readonly rightSidebarMode?: string | null;
  readonly rightSidebarFullClear?: boolean;
  readonly rightSidebarRects?: readonly ShellCutoutRect[];
}

export interface ShellCutoutGeometry {
  readonly active: boolean;
  readonly viewportWidth: number;
  readonly viewportHeight: number;
  readonly stageHoles: readonly ShellCutoutHole[];
  readonly rightSidebarHoles: readonly ShellCutoutRect[];
  readonly signature: string;
}

export interface ShellCutoutElementLike {
  readonly nodeType?: number;
  readonly isConnected?: boolean;
  readonly style?: {
    setProperty?(name: string, value: string): void;
    removeProperty?(name: string): void;
    getPropertyValue?(name: string): string;
    [key: string]: unknown;
  };
  getBoundingClientRect(): {
    left: number;
    top: number;
    width: number;
    height: number;
    right?: number;
    bottom?: number;
  };
  getAttribute?(name: string): string | null;
  setAttribute(name: string, value: string): void;
  removeAttribute(name: string): void;
  appendChild?(child: unknown): unknown;
  remove?(): void;
  closest?(selector: string): unknown;
  contains?(other: unknown): boolean;
  matches?(selector: string): boolean;
  querySelector?(selector: string): unknown;
  querySelectorAll?(selector: string): ArrayLike<unknown>;
}

export interface ShellCutoutDocumentLike {
  readonly hidden?: boolean;
  readonly documentElement: {
    readonly clientWidth?: number;
    readonly clientHeight?: number;
    getAttribute(name: string): string | null;
    setAttribute(name: string, value: string): void;
    removeAttribute(name: string): void;
  } | null;
  readonly body: {
    appendChild(child: unknown): unknown;
    querySelectorAll?(selector: string): ArrayLike<unknown>;
  } | null;
  readonly defaultView?: {
    readonly innerWidth?: number;
    readonly innerHeight?: number;
    getComputedStyle?: (el: never) => {
      getPropertyValue?: (prop: string) => string;
      visibility?: string;
      display?: string;
    } | null;
    requestAnimationFrame?: (cb: (ts: number) => void) => number;
    cancelAnimationFrame?: (id: number) => void;
    addEventListener?: (
      type: string,
      listener: (event: unknown) => void,
      options?: boolean | AddEventListenerOptions,
    ) => void;
    removeEventListener?: (
      type: string,
      listener: (event: unknown) => void,
      options?: boolean | EventListenerOptions,
    ) => void;
    ResizeObserver?: typeof ResizeObserver;
    MutationObserver?: typeof MutationObserver;
  } | null;
  createElement(tagName: string): ShellCutoutElementLike;
  createElementNS?(ns: string, tagName: string): ShellCutoutElementLike;
  querySelectorAll(selector: string): ArrayLike<ShellCutoutElementLike>;
  addEventListener?(
    type: string,
    listener: (event: unknown) => void,
    options?: boolean | AddEventListenerOptions,
  ): void;
  removeEventListener?(
    type: string,
    listener: (event: unknown) => void,
    options?: boolean | EventListenerOptions,
  ): void;
}

export interface ShellCutoutOptions {
  /** Custom SVG `<mask>` element ID (default: `pmx-shell-cutout-mask`). */
  maskId?: string;
  /** CSS selector for central workspace stage frame(s) (default: `[data-pmx-stage-frame="1"]`). */
  stageFrameSelector?: string;
  /** CSS selector for inline right feature sidebar(s) (default: `[data-preview-panel-mode="inline"]:not([data-preview-panel-maximized="true"])`). */
  rightSidebarSelector?: string;
  /** Subpixel inset tucking the cutout edge dead-center under the 1px `::after` ring (default: `0.5`). */
  insetPx?: number;
  /** Maximum duration (ms) for bounded 60fps tracking during sidebar CSS width transitions. */
  maxTransitionTrackMs?: number;
  /** Optional style resolver for tests or custom environments. */
  getComputedStyle?: (el: unknown) => {
    getPropertyValue?: (prop: string) => string;
    visibility?: string;
    display?: string;
  } | null;
  /** Optional monotonic clock for testing. */
  now?: () => number;
}

export interface ShellCutoutHandle {
  /** Synchronously re-measures stage geometry and updates the SVG `<mask>` cutout. */
  syncNow(): ShellCutoutGeometry;
  /** Returns `true` while the single-layer cutout shell backdrop is actively masking stage hole(s). */
  isActive(): boolean;
  /** Returns the most recently computed cutout geometry snapshot. */
  getGeometry(): ShellCutoutGeometry;
  /** Idempotently disconnects observers/listeners and removes all injected DOM nodes & attributes. */
  dispose(): void;
}

const EMPTY_GEOMETRY: ShellCutoutGeometry = Object.freeze({
  active: false,
  viewportWidth: 0,
  viewportHeight: 0,
  stageHoles: Object.freeze([]),
  rightSidebarHoles: Object.freeze([]),
  signature: "inactive",
});

function round2(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.round(value * 100) / 100;
}

function isRectVisibleInViewport(
  rect: ShellCutoutRect,
  viewportWidth: number,
  viewportHeight: number,
): boolean {
  if (
    !Number.isFinite(rect.x) ||
    !Number.isFinite(rect.y) ||
    !Number.isFinite(rect.width) ||
    !Number.isFinite(rect.height)
  ) {
    return false;
  }
  if (rect.width <= MIN_VISIBLE_EXTENT_PX || rect.height <= MIN_VISIBLE_EXTENT_PX) {
    return false;
  }
  if (rect.x + rect.width <= 0 || rect.y + rect.height <= 0) {
    return false;
  }
  if (rect.x >= viewportWidth || rect.y >= viewportHeight) {
    return false;
  }
  return true;
}

function hasSeparateRightSidebar(
  input: Pick<
    ShellCutoutGeometryInput,
    "glassActive" | "rightSidebarMode" | "rightSidebarFullClear"
  >,
): boolean {
  const mode = input.rightSidebarMode?.trim().toLowerCase();
  return Boolean(
    input.glassActive && (mode === "custom" || mode === "solid" || input.rightSidebarFullClear),
  );
}

/**
 * Pure geometry solver for the single-layer viewport-wide shell backdrop SVG `<mask>`.
 * Computes the exact rounded stage hole(s) (with `0.5px` subpixel tuck under the `1px` `::after`
 * inner ring) and optional secondary right-sidebar hole(s) when `rightSidebar` runs independently
 * (`custom`, `solid`, or `rightSidebarFullClear`) in Liquid Glass mode.
 */
export function computeShellCutoutGeometry(input: ShellCutoutGeometryInput): ShellCutoutGeometry {
  const vw = Number.isFinite(input.viewportWidth) ? Math.max(0, round2(input.viewportWidth)) : 0;
  const vh = Number.isFinite(input.viewportHeight) ? Math.max(0, round2(input.viewportHeight)) : 0;
  if (vw <= 0 || vh <= 0) {
    return EMPTY_GEOMETRY;
  }

  const rawRadius =
    typeof input.stageRadiusPx === "number" && Number.isFinite(input.stageRadiusPx)
      ? Math.max(0, input.stageRadiusPx)
      : DEFAULT_INNER_STAGE_RADIUS_PX;
  const rawInset =
    typeof input.insetPx === "number" && Number.isFinite(input.insetPx)
      ? Math.max(0, input.insetPx)
      : DEFAULT_SHELL_CUTOUT_INSET_PX;

  const stageHoles: ShellCutoutHole[] = [];
  for (const rect of input.stageRects) {
    if (!isRectVisibleInViewport(rect, vw, vh)) continue;
    const inset = Math.min(rawInset, rect.width / 2, rect.height / 2);
    const x = round2(rect.x + inset);
    const y = round2(rect.y + inset);
    const width = round2(Math.max(0, rect.width - inset * 2));
    const height = round2(Math.max(0, rect.height - inset * 2));
    if (width <= 0 || height <= 0) continue;
    const adjustedRadius = rawRadius > 0 ? Math.max(0, rawRadius - inset) : 0;
    const r = round2(Math.max(0, Math.min(adjustedRadius, width / 2, height / 2)));
    stageHoles.push({ x, y, width, height, rx: r, ry: r });
  }

  if (stageHoles.length === 0) {
    return {
      active: false,
      viewportWidth: vw,
      viewportHeight: vh,
      stageHoles: [],
      rightSidebarHoles: [],
      signature: `inactive:${vw}x${vh}`,
    };
  }

  const rightSidebarHoles: ShellCutoutRect[] = [];
  if (input.rightSidebarRects?.length && hasSeparateRightSidebar(input)) {
    for (const rect of input.rightSidebarRects) {
      if (!isRectVisibleInViewport(rect, vw, vh)) continue;
      rightSidebarHoles.push({
        x: round2(rect.x),
        y: round2(rect.y),
        width: round2(rect.width),
        height: round2(rect.height),
      });
    }
  }

  const stageSig = stageHoles
    .map((h) => `${h.x},${h.y},${h.width},${h.height},${h.rx},${h.ry}`)
    .join(";");
  const rightSig = rightSidebarHoles.map((r) => `${r.x},${r.y},${r.width},${r.height}`).join(";");

  return {
    active: true,
    viewportWidth: vw,
    viewportHeight: vh,
    stageHoles,
    rightSidebarHoles,
    signature: `active:${vw}x${vh}|s:${stageSig}|r:${rightSig}`,
  };
}

function createSvgElement(doc: ShellCutoutDocumentLike, tagName: string): ShellCutoutElementLike {
  if (typeof doc.createElementNS === "function") {
    return doc.createElementNS(SVG_NS, tagName);
  }
  return doc.createElement(tagName);
}

function parsePixelValue(raw: string | null | undefined, fallback: number): number {
  if (!raw) return fallback;
  const parsed = Number.parseFloat(raw.trim());
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : fallback;
}

function setStyleProp(el: ShellCutoutElementLike, prop: string, value: string): void {
  if (!el.style) return;
  if (typeof el.style.setProperty === "function") {
    el.style.setProperty(prop, value);
    return;
  }
  const camel = prop.replace(/-([a-z])/g, (_, ch: string) => ch.toUpperCase());
  el.style[camel] = value;
}

function isElementVisiblyRendered(
  el: ShellCutoutElementLike,
  resolveStyle: (node: unknown) => { visibility?: string; display?: string } | null,
): boolean {
  if (el.isConnected === false) return false;
  if (el.getAttribute?.("data-workspace-unavailable") === "true") return false;
  const style = resolveStyle(el);
  if (style) {
    if (
      style.display === "none" ||
      style.visibility === "hidden" ||
      style.visibility === "collapse"
    ) {
      return false;
    }
  }
  return true;
}

function nodeContainsSelector(node: unknown, selector: string): boolean {
  if (!node || typeof node !== "object") return false;
  const el = node as Partial<ShellCutoutElementLike>;
  if (typeof el.nodeType === "number" && el.nodeType !== 1) return false;
  if (typeof el.matches === "function") {
    try {
      if (el.matches(selector)) return true;
    } catch {
      // Ignore selector syntax issues in mock DOMs.
    }
  }
  if (typeof el.querySelector === "function") {
    try {
      if (el.querySelector(selector)) return true;
    } catch {
      // Ignore selector syntax issues in mock DOMs.
    }
  }
  return false;
}

const CHAT_STREAM_IGNORE_SELECTOR =
  '[data-pmx-inner-stage="1"], [data-chat-column], [data-message-id], [data-pmx-chat-stream="1"], #pmx-boot-splash';

const TRACKED_BODY_MUTATION_ATTRS = new Set([
  "data-pmx-stage-frame",
  "data-preview-panel-mode",
  "data-preview-panel-maximized",
  "data-workspace-unavailable",
  "data-workspace-split-grid",
  "data-workspace-pane-body",
  "data-split-arena-header",
  "data-split-active",
]);

function isIgnoredSplashNode(node: unknown): boolean {
  if (!node || typeof node !== "object") return false;
  const el = node as Partial<ShellCutoutElementLike> & { id?: unknown };
  if (el.id === "pmx-boot-splash") return true;
  if (typeof el.matches === "function") {
    try {
      if (el.matches("#pmx-boot-splash")) return true;
    } catch {
      // Ignore mock selector errors.
    }
  }
  return false;
}

function isStructuralElementNode(node: unknown, selector: string): boolean {
  if (!node || typeof node !== "object") return false;
  const el = node as Partial<ShellCutoutElementLike>;
  if (typeof el.nodeType === "number" && el.nodeType !== 1) return false;
  if (isIgnoredSplashNode(node)) return false;
  const hasMatcher = typeof el.matches === "function" || typeof el.querySelector === "function";
  if (!hasMatcher) {
    // Minimal mock element without DOM selector methods: conservatively treat as structural.
    return typeof el.nodeType === "number" && el.nodeType === 1;
  }
  return nodeContainsSelector(node, selector);
}

/**
 * Installs Prismux's single-layer continuous viewport shell backdrop with an inline SVG cutout
 * synced to `[data-pmx-stage-frame="1"]` via ResizeObserver, MutationObserver, and rAF.
 */
export function installPrismuxShellCutout(
  doc?: Document | ShellCutoutDocumentLike | null,
  options: ShellCutoutOptions = {},
): ShellCutoutHandle {
  const targetDoc =
    doc !== undefined
      ? (doc as ShellCutoutDocumentLike | null)
      : (globalThis.document as unknown as ShellCutoutDocumentLike | undefined);

  if (!targetDoc || !targetDoc.documentElement || !targetDoc.body) {
    return {
      syncNow: () => EMPTY_GEOMETRY,
      isActive: () => false,
      getGeometry: () => EMPTY_GEOMETRY,
      dispose() {},
    };
  }

  const html = targetDoc.documentElement;
  const body = targetDoc.body;
  const win = targetDoc.defaultView ?? null;
  const maskId = options.maskId?.trim() || PMX_SHELL_CUTOUT_MASK_ID;
  const stageSelector = options.stageFrameSelector || DEFAULT_STAGE_FRAME_SELECTOR;
  const rightSelector = options.rightSidebarSelector || DEFAULT_RIGHT_SIDEBAR_SELECTOR;
  const structuralSelector = `${stageSelector}, ${DEFAULT_SPLIT_GRID_SELECTOR}, [data-workspace-split-grid="true"], ${SPLIT_PANE_BODY_SELECTOR}, ${SPLIT_ARENA_HEADER_SELECTOR}, ${rightSelector}, ${SIDEBAR_GAP_SELECTOR}, [data-preview-panel-mode="inline"]`;
  const insetPx = options.insetPx ?? DEFAULT_SHELL_CUTOUT_INSET_PX;
  const maxTransitionTrackMs = Math.max(
    100,
    options.maxTransitionTrackMs ?? DEFAULT_MAX_TRANSITION_TRACK_MS,
  );
  const now = options.now ?? (() => Date.now());

  const resolveStyle =
    options.getComputedStyle ??
    ((el: unknown) => {
      const fn =
        win && typeof win.getComputedStyle === "function"
          ? (win.getComputedStyle as (node: unknown) => {
              getPropertyValue?: (prop: string) => string;
              visibility?: string;
              display?: string;
            } | null)
          : typeof globalThis.getComputedStyle === "function"
            ? (globalThis.getComputedStyle as (node: unknown) => {
                getPropertyValue?: (prop: string) => string;
                visibility?: string;
                display?: string;
              } | null)
            : null;
      if (!fn) return null;
      try {
        return fn.call(win, el);
      } catch {
        return null;
      }
    });

  const scheduleFrame: (cb: (ts: number) => void) => number =
    win && typeof win.requestAnimationFrame === "function"
      ? (cb) => win.requestAnimationFrame!(cb)
      : typeof globalThis.requestAnimationFrame === "function"
        ? (cb) => globalThis.requestAnimationFrame(cb)
        : (cb) => Number(setTimeout(() => cb(now()), 16));

  const cancelFrame: (id: number) => void =
    win && typeof win.cancelAnimationFrame === "function"
      ? (id) => win.cancelAnimationFrame!(id)
      : typeof globalThis.cancelAnimationFrame === "function"
        ? (id) => globalThis.cancelAnimationFrame(id)
        : (id) => clearTimeout(id as unknown as ReturnType<typeof setTimeout>);

  // Remove any stale instances (e.g. Vite HMR re-mount) so only one cutout layer exists.
  if (typeof body.querySelectorAll === "function") {
    const stale = Array.from(
      body.querySelectorAll(`[${PMX_SHELL_BACKDROP_ATTR}="1"], [${PMX_SHELL_CUTOUT_SVG_ATTR}="1"]`),
    );
    for (const node of stale) {
      (node as Partial<ShellCutoutElementLike>)?.remove?.();
    }
  }
  html.removeAttribute(PMX_SHELL_CUTOUT_ROOT_ATTR);

  // Build inline SVG <mask> (never `display: none`, which disables `<mask>` lookup in Chromium).
  const svgEl = createSvgElement(targetDoc, "svg");
  svgEl.setAttribute("aria-hidden", "true");
  svgEl.setAttribute(PMX_SHELL_CUTOUT_SVG_ATTR, "1");
  svgEl.setAttribute("width", "0");
  svgEl.setAttribute("height", "0");
  setStyleProp(svgEl, "position", "fixed");
  setStyleProp(svgEl, "top", "0");
  setStyleProp(svgEl, "left", "0");
  setStyleProp(svgEl, "width", "0");
  setStyleProp(svgEl, "height", "0");
  setStyleProp(svgEl, "overflow", "hidden");
  setStyleProp(svgEl, "pointer-events", "none");

  const defsEl = createSvgElement(targetDoc, "defs");
  const maskEl = createSvgElement(targetDoc, "mask");
  maskEl.setAttribute("id", maskId);
  maskEl.setAttribute("maskUnits", "userSpaceOnUse");
  maskEl.setAttribute("maskContentUnits", "userSpaceOnUse");
  maskEl.setAttribute("x", "0");
  maskEl.setAttribute("y", "0");
  maskEl.setAttribute("width", "0");
  maskEl.setAttribute("height", "0");
  setStyleProp(maskEl, "mask-type", "luminance");

  const bgRectEl = createSvgElement(targetDoc, "rect");
  bgRectEl.setAttribute("data-pmx-cutout-bg", "1");
  bgRectEl.setAttribute("x", "0");
  bgRectEl.setAttribute("y", "0");
  bgRectEl.setAttribute("width", "0");
  bgRectEl.setAttribute("height", "0");
  bgRectEl.setAttribute("fill", "#ffffff");

  maskEl.appendChild?.(bgRectEl);
  defsEl.appendChild?.(maskEl);
  svgEl.appendChild?.(defsEl);

  // Build single continuous viewport-wide shell backdrop layer (z-index: 0, after #root in body:
  // strictly above Z-0 wallpaper inside #root and strictly below z-index: 1 appShell!).
  const backdropEl = targetDoc.createElement("div");
  backdropEl.setAttribute("aria-hidden", "true");
  backdropEl.setAttribute(PMX_SHELL_BACKDROP_ATTR, "1");
  backdropEl.setAttribute(PMX_CUTOUT_ACTIVE_ATTR, "0");
  const maskUrl = `url(#${maskId})`;
  setStyleProp(backdropEl, "-webkit-mask-image", maskUrl);
  setStyleProp(backdropEl, "mask-image", maskUrl);
  setStyleProp(backdropEl, "mask-mode", "luminance");

  body.appendChild(svgEl);
  body.appendChild(backdropEl);

  const stageRectPool: ShellCutoutElementLike[] = [];
  const rightRectPool: ShellCutoutElementLike[] = [];
  const observedResizeTargets = new Set<ShellCutoutElementLike>();

  let disposed = false;
  let lastGeometry: ShellCutoutGeometry = EMPTY_GEOMETRY;
  let pendingRafId: number | null = null;
  const activeTransitions = new Map<EventTarget, Set<string>>();
  let transitionTrackDeadline = 0;
  let cachedStageRadiusPx: number | null = null;
  const isHidden = () => targetDoc.hidden || html.getAttribute("data-pmx-occluded") === "1";

  const ResizeObserverCtor =
    win?.ResizeObserver ??
    (typeof globalThis.ResizeObserver === "function" ? globalThis.ResizeObserver : null);
  const MutationObserverCtor =
    win?.MutationObserver ??
    (typeof globalThis.MutationObserver === "function" ? globalThis.MutationObserver : null);

  let resizeObserver: ResizeObserver | null = null;
  let rootAttrObserver: MutationObserver | null = null;
  let bodyTreeObserver: MutationObserver | null = null;

  const readStageRadiusPx = (forceRefresh = false): number => {
    if (!forceRefresh && cachedStageRadiusPx !== null) {
      return cachedStageRadiusPx;
    }
    const computed = resolveStyle(html);
    const raw = computed?.getPropertyValue?.("--pmx-inner-stage-radius");
    const resolved = parsePixelValue(raw, DEFAULT_INNER_STAGE_RADIUS_PX);
    cachedStageRadiusPx = resolved;
    return resolved;
  };

  const readViewportSize = (): { width: number; height: number } => {
    const width =
      typeof win?.innerWidth === "number" && win.innerWidth > 0
        ? win.innerWidth
        : typeof html.clientWidth === "number" && html.clientWidth > 0
          ? html.clientWidth
          : 0;
    const height =
      typeof win?.innerHeight === "number" && win.innerHeight > 0
        ? win.innerHeight
        : typeof html.clientHeight === "number" && html.clientHeight > 0
          ? html.clientHeight
          : 0;
    return { width, height };
  };

  const syncResizeTargets = (
    stageEls: readonly ShellCutoutElementLike[],
    rightEls: readonly ShellCutoutElementLike[],
    sidebarEls: readonly ShellCutoutElementLike[],
  ): void => {
    if (!resizeObserver) return;
    const nextTargets = new Set<ShellCutoutElementLike>();
    for (const el of stageEls) nextTargets.add(el);
    for (const el of rightEls) nextTargets.add(el);
    for (const el of sidebarEls) nextTargets.add(el);

    for (const prev of Array.from(observedResizeTargets)) {
      if (!nextTargets.has(prev)) {
        try {
          resizeObserver.unobserve(prev as unknown as Element);
        } catch {
          // Ignore already-detached elements.
        }
        observedResizeTargets.delete(prev);
      }
    }
    for (const next of nextTargets) {
      if (!observedResizeTargets.has(next)) {
        try {
          resizeObserver.observe(next as unknown as Element);
          observedResizeTargets.add(next);
        } catch {
          // Ignore non-Element mocks.
        }
      }
    }
  };

  // 沿用遮罩的结构扫描，避免消息增删触发 html:has(...) / main:has(...) 对整棵文档的样式重算。
  // 节点即使暂时隐藏也仍然匹配，不能用可见遮罩的 active 状态代替。
  const syncElementPresence = (
    el: {
      getAttribute?: (name: string) => string | null;
      setAttribute?: (name: string, value: string) => void;
      removeAttribute?: (name: string) => void;
    },
    attribute: string,
    present: boolean,
  ) => {
    if ((el.getAttribute?.(attribute) === "1") === present) return;
    if (present) el.setAttribute?.(attribute, "1");
    else el.removeAttribute?.(attribute);
  };
  const syncPresence = (attribute: string, present: boolean) => {
    syncElementPresence(html, attribute, present);
  };
  const managedCanvasInsets = new Set<ShellCutoutElementLike>();
  const managedCornerStages = new Set<ShellCutoutElementLike>();

  // 只在结构变化时重建静态节点集合。过渡期间位置仍逐帧读取，分屏内部的拖拽也会触发观察器。
  const collectTargets = () => {
    const stages = targetDoc.querySelectorAll(stageSelector);
    const insets = targetDoc.querySelectorAll(SIDEBAR_INSET_SELECTOR);
    const right = Array.from(targetDoc.querySelectorAll(rightSelector));
    const resizeTargets = Array.from(stages);
    const grids = Array.from(targetDoc.querySelectorAll(DEFAULT_SPLIT_GRID_SELECTOR), (grid) => {
      const children = Array.from(
        (grid.querySelectorAll?.(`${SPLIT_PANE_BODY_SELECTOR}, ${SPLIT_ARENA_HEADER_SELECTOR}`) ??
          []) as ArrayLike<ShellCutoutElementLike>,
      );
      resizeTargets.push(grid, ...children);
      return { grid, children };
    });
    syncResizeTargets(
      resizeTargets,
      right,
      Array.from(targetDoc.querySelectorAll(SIDEBAR_GAP_SELECTOR)),
    );
    return { stages, insets, right, grids };
  };
  let targets: ReturnType<typeof collectTargets> | null = null;

  const reconcileRectPool = (
    pool: ShellCutoutElementLike[],
    targetCount: number,
    dataAttr: string,
    crispEdges: boolean,
  ): void => {
    while (pool.length < targetCount) {
      const rectEl = createSvgElement(targetDoc, "rect");
      rectEl.setAttribute(dataAttr, String(pool.length));
      rectEl.setAttribute("fill", "#000000");
      if (crispEdges) {
        rectEl.setAttribute("shape-rendering", "crispEdges");
      }
      maskEl.appendChild?.(rectEl);
      pool.push(rectEl);
    }
    while (pool.length > targetCount) {
      const removed = pool.pop();
      removed?.remove?.();
    }
  };

  const updateRect = (
    el: ShellCutoutElementLike,
    next: ShellCutoutRect,
    prev: ShellCutoutRect | undefined,
  ) => {
    if (next.x !== prev?.x) el.setAttribute("x", String(next.x));
    if (next.y !== prev?.y) el.setAttribute("y", String(next.y));
    if (next.width !== prev?.width) el.setAttribute("width", String(next.width));
    if (next.height !== prev?.height) el.setAttribute("height", String(next.height));
  };

  const applyGeometryToDom = (geometry: ShellCutoutGeometry): void => {
    if (geometry.signature === lastGeometry.signature) {
      return;
    }
    const previous = lastGeometry;
    lastGeometry = geometry;

    if (!geometry.active) {
      if (previous.active) {
        backdropEl.setAttribute(PMX_CUTOUT_ACTIVE_ATTR, "0");
        html.removeAttribute(PMX_SHELL_CUTOUT_ROOT_ATTR);
      }
      return;
    }

    if (!previous.active || previous.viewportWidth !== geometry.viewportWidth) {
      const width = String(geometry.viewportWidth);
      maskEl.setAttribute("width", width);
      bgRectEl.setAttribute("width", width);
    }
    if (!previous.active || previous.viewportHeight !== geometry.viewportHeight) {
      const height = String(geometry.viewportHeight);
      maskEl.setAttribute("height", height);
      bgRectEl.setAttribute("height", height);
    }

    reconcileRectPool(stageRectPool, geometry.stageHoles.length, "data-pmx-cutout-stage", false);
    for (let i = 0; i < geometry.stageHoles.length; i += 1) {
      const hole = geometry.stageHoles[i]!;
      const rectEl = stageRectPool[i]!;
      const previousHole = previous.stageHoles[i];
      updateRect(rectEl, hole, previousHole);
      if (hole.rx !== previousHole?.rx) rectEl.setAttribute("rx", String(hole.rx));
      if (hole.ry !== previousHole?.ry) rectEl.setAttribute("ry", String(hole.ry));
    }

    reconcileRectPool(
      rightRectPool,
      geometry.rightSidebarHoles.length,
      "data-pmx-cutout-right",
      true,
    );
    for (let i = 0; i < geometry.rightSidebarHoles.length; i += 1) {
      updateRect(rightRectPool[i]!, geometry.rightSidebarHoles[i]!, previous.rightSidebarHoles[i]);
    }

    if (!previous.active) {
      backdropEl.setAttribute(PMX_CUTOUT_ACTIVE_ATTR, "1");
      html.setAttribute(PMX_SHELL_CUTOUT_ROOT_ATTR, "1");
    }
  };

  const syncInternal = (forceRefresh: boolean): ShellCutoutGeometry => {
    if (disposed || isHidden()) return lastGeometry;
    if (forceRefresh || !targets || !bodyTreeObserver) targets = collectTargets();
    const { stages, insets, grids, right } = targets;
    syncPresence(HAS_STAGE_ATTR, stages.length > 0);
    syncPresence(HAS_SPLIT_ATTR, grids.length > 0);
    for (let i = 0; i < insets.length; i++) {
      const inset = insets[i]!;
      const hasCanvas =
        typeof inset.querySelector === "function"
          ? inset.querySelector(CANVAS_ZONE_SELECTOR) !== null
          : inset.getAttribute?.(HAS_CANVAS_ATTR) === "1";
      syncElementPresence(inset, HAS_CANVAS_ATTR, hasCanvas);
      if (hasCanvas) managedCanvasInsets.add(inset);
      else managedCanvasInsets.delete(inset);
    }
    for (let i = 0; i < stages.length; i++) {
      const stage = stages[i]!;
      const hasCorners =
        typeof stage.querySelector === "function"
          ? stage.querySelector(STAGE_CORNER_SELECTOR) !== null
          : stage.getAttribute?.(HAS_CORNERS_ATTR) === "1";
      syncElementPresence(stage, HAS_CORNERS_ATTR, hasCorners);
      if (hasCorners) managedCornerStages.add(stage);
      else managedCornerStages.delete(stage);
    }

    const { width: viewportWidth, height: viewportHeight } = readViewportSize();
    const stageRects: ShellCutoutRect[] = [];
    for (let i = 0; i < stages.length; i++) {
      const el = stages[i]!;
      if (!isElementVisiblyRendered(el, resolveStyle)) continue;
      const box = el.getBoundingClientRect();
      stageRects.push({
        x: box.left,
        y: box.top,
        width: box.width,
        height: box.height,
      });
    }

    // Multi-pane split uses flat stage frames; punch one rounded union hole around visible pane
    // bodies + optional Split Arena bar so all 4 outer corners share `[data-pmx-shell-backdrop="1"]`.
    if (stageRects.length === 0) {
      for (const { grid, children } of grids) {
        if (!isElementVisiblyRendered(grid, resolveStyle)) continue;
        let minLeft = Number.POSITIVE_INFINITY;
        let minTop = Number.POSITIVE_INFINITY;
        let maxRight = Number.NEGATIVE_INFINITY;
        let maxBottom = Number.NEGATIVE_INFINITY;
        for (const childEl of children) {
          if (!isElementVisiblyRendered(childEl, resolveStyle)) continue;
          const box = childEl.getBoundingClientRect();
          if (box.width <= MIN_VISIBLE_EXTENT_PX || box.height <= MIN_VISIBLE_EXTENT_PX) {
            continue;
          }
          const right = typeof box.right === "number" ? box.right : box.left + box.width;
          const bottom = typeof box.bottom === "number" ? box.bottom : box.top + box.height;
          if (box.left < minLeft) minLeft = box.left;
          if (box.top < minTop) minTop = box.top;
          if (right > maxRight) maxRight = right;
          if (bottom > maxBottom) maxBottom = bottom;
        }
        if (
          Number.isFinite(minLeft) &&
          Number.isFinite(minTop) &&
          maxRight > minLeft &&
          maxBottom > minTop
        ) {
          stageRects.push({
            x: minLeft,
            y: minTop,
            width: maxRight - minLeft,
            height: maxBottom - minTop,
          });
        }
      }
    }

    const sidebarMode = {
      glassActive: html.getAttribute("data-pmx-glass") === "1",
      rightSidebarMode: html.getAttribute("data-pmx-zone-right-sidebar-mode"),
      rightSidebarFullClear: html.getAttribute("data-pmx-right-sidebar-fullclear") === "1",
    };
    const rightSidebarRects: ShellCutoutRect[] = [];
    if (stageRects.length && right.length && hasSeparateRightSidebar(sidebarMode)) {
      for (const el of right) {
        if (el.getAttribute?.("data-preview-panel-maximized") === "true") continue;
        if (!isElementVisiblyRendered(el, resolveStyle)) continue;
        const box = el.getBoundingClientRect();
        rightSidebarRects.push({
          x: box.left,
          y: box.top,
          width: box.width,
          height: box.height,
        });
      }
    }

    const geometry = computeShellCutoutGeometry({
      viewportWidth,
      viewportHeight,
      stageRects,
      stageRadiusPx: readStageRadiusPx(forceRefresh),
      insetPx,
      ...sidebarMode,
      rightSidebarRects,
    });

    applyGeometryToDom(geometry);
    return geometry;
  };

  const syncNow = (): ShellCutoutGeometry => syncInternal(true);

  const scheduleSync = () => {
    if (disposed || pendingRafId !== null || isHidden()) return;
    pendingRafId = scheduleFrame(() => {
      pendingRafId = null;
      syncInternal(false);
      // 过渡、窗口尺寸和布局观察器共用一帧。遗漏结束事件时仍受最长跟踪时间约束。
      if (activeTransitions.size && now() < transitionTrackDeadline) scheduleSync();
      else activeTransitions.clear();
    });
  };

  const stopTracking = () => {
    activeTransitions.clear();
    targets = null;
    // 遮挡期间允许路由卸载，不能让尺寸观察器继续持有旧工作区。
    if (!disposed && observedResizeTargets.size) syncResizeTargets([], [], []);
    if (pendingRafId !== null) {
      cancelFrame(pendingRafId);
      pendingRafId = null;
    }
  };

  const trackedTransitionSelector = `[data-slot="sidebar-gap"], [data-slot="sidebar-container"], [data-slot="sidebar"], [data-preview-panel-mode="inline"], ${rightSelector}, ${stageSelector}, [data-pmx-stage-shell="1"], [data-workspace-split-grid="true"], ${SPLIT_PANE_BODY_SELECTOR}, ${SPLIT_ARENA_HEADER_SELECTOR}`;

  const layoutTransition = (event: unknown) => {
    const evt = event as TransitionEvent | undefined;
    if (
      disposed ||
      !evt?.target ||
      evt.pseudoElement ||
      !LAYOUT_TRANSITION_PROPS.has(evt.propertyName)
    )
      return;
    const target = evt.target as Partial<ShellCutoutElementLike>;
    // 只跟随布局容器自身，排除按钮、箭头和伪元素的悬浮动画。
    try {
      const matches =
        target.matches?.(trackedTransitionSelector) ??
        target.closest?.(trackedTransitionSelector) === target;
      if (matches) return { target: evt.target, propertyName: evt.propertyName };
    } catch {
      return;
    }
  };

  const handleTransitionStart = (event: unknown) => {
    const evt = layoutTransition(event);
    if (!evt || isHidden()) return;
    const properties = activeTransitions.get(evt.target) ?? new Set<string>();
    properties.add(evt.propertyName);
    activeTransitions.set(evt.target, properties);
    transitionTrackDeadline = now() + maxTransitionTrackMs;
    scheduleSync();
  };

  const handleTransitionEnd = (event: unknown) => {
    const evt = layoutTransition(event);
    if (!evt) return;
    const properties = activeTransitions.get(evt.target);
    properties?.delete(evt.propertyName);
    if (properties?.size === 0) activeTransitions.delete(evt.target);
    // 遮挡和超时会停止逐帧测量。纯位移不会触发 ResizeObserver，结束时仍需校准。
    scheduleSync();
  };

  const handleWindowResize = () => {
    cachedStageRadiusPx = null;
    scheduleSync();
  };

  const handleVisibility = () => {
    if (isHidden()) stopTracking();
    else handleWindowResize();
  };

  if (ResizeObserverCtor) {
    resizeObserver = new ResizeObserverCtor(() => {
      scheduleSync();
    });
    try {
      resizeObserver.observe(html as unknown as Element);
    } catch {
      // Ignore non-Element mock documentElement.
    }
  }

  if (MutationObserverCtor) {
    rootAttrObserver = new MutationObserverCtor(handleVisibility);
    try {
      rootAttrObserver.observe(html as unknown as Node, {
        attributes: true,
        attributeFilter: [
          "data-pmx-glass",
          "data-pmx-occluded",
          "data-pmx-zone-right-sidebar-mode",
          "data-pmx-right-sidebar-fullclear",
          "data-pmx-theme",
          "data-pmx-wallpaper",
          "data-pmx-wallpaper-visible",
          "data-pmx-gpu",
          "data-prismux-gpu",
          "data-pmx-reduced-transparency",
          "style",
          "class",
        ],
      });
    } catch {
      // Ignore non-Node mock documentElement.
    }

    bodyTreeObserver = new MutationObserverCtor((mutations) => {
      if (disposed || !targets) return;
      let shouldRescan = false;
      for (const mutation of mutations) {
        if (mutation.type === "characterData") {
          continue;
        }
        const target = mutation.target as unknown;
        if (target === svgEl || target === defsEl || target === maskEl || target === backdropEl) {
          continue;
        }
        if (mutation.type === "attributes") {
          if (
            mutation.attributeName === "data-workspace-unavailable" &&
            !structuralSelector.includes(mutation.attributeName)
          ) {
            // 可见性变化不会改变选择器匹配关系，只有已追踪的边界需要重测。
            if (!resizeObserver || observedResizeTargets.has(target as ShellCutoutElementLike)) {
              scheduleSync();
            }
            continue;
          }
          if (!mutation.attributeName || TRACKED_BODY_MUTATION_ATTRS.has(mutation.attributeName)) {
            shouldRescan = true;
            break;
          }
          continue;
        }
        if (mutation.type !== "childList") {
          continue;
        }
        // Fast-path skip streaming text/markdown/timeline mutations BEFORE any DOM traversal!
        const targetEl = target as Partial<ShellCutoutElementLike> | null;
        if (
          typeof targetEl?.closest === "function" &&
          Boolean(targetEl.closest(CHAT_STREAM_IGNORE_SELECTOR))
        ) {
          continue;
        }
        // 舞台内部、外部都只需检查一次增删的节点，避免重复扫描嵌套的侧栏。
        let touchesRelevant = false;
        for (const node of Array.from(mutation.addedNodes)) {
          if (isStructuralElementNode(node, structuralSelector)) {
            touchesRelevant = true;
            break;
          }
        }
        if (!touchesRelevant) {
          for (const node of Array.from(mutation.removedNodes)) {
            if (isStructuralElementNode(node, structuralSelector)) {
              touchesRelevant = true;
              break;
            }
          }
        }

        if (touchesRelevant) {
          shouldRescan = true;
          break;
        }
      }

      if (shouldRescan) {
        targets = null;
        scheduleSync();
      }
    });
    try {
      bodyTreeObserver.observe(body as unknown as Node, {
        childList: true,
        subtree: true,
        attributes: true,
        attributeFilter: Array.from(TRACKED_BODY_MUTATION_ATTRS),
      });
    } catch {
      bodyTreeObserver.disconnect();
      bodyTreeObserver = null;
    }
  }

  win?.addEventListener?.("resize", handleWindowResize, { passive: true });
  targetDoc.addEventListener?.("visibilitychange", handleVisibility);
  targetDoc.addEventListener?.("transitionrun", handleTransitionStart, { passive: true });
  targetDoc.addEventListener?.("transitionend", handleTransitionEnd, { passive: true });
  targetDoc.addEventListener?.("transitioncancel", handleTransitionEnd, { passive: true });

  // Synchronously measure immediately + schedule one post-layout confirmation frame.
  syncNow();
  scheduleSync();

  return {
    syncNow,
    isActive: () => lastGeometry.active,
    getGeometry: () => lastGeometry,
    dispose() {
      if (disposed) return;
      disposed = true;

      stopTracking();

      resizeObserver?.disconnect();
      resizeObserver = null;
      observedResizeTargets.clear();

      rootAttrObserver?.disconnect();
      rootAttrObserver = null;

      bodyTreeObserver?.disconnect();
      bodyTreeObserver = null;

      win?.removeEventListener?.("resize", handleWindowResize);
      targetDoc.removeEventListener?.("visibilitychange", handleVisibility);
      targetDoc.removeEventListener?.("transitionrun", handleTransitionStart);
      targetDoc.removeEventListener?.("transitionend", handleTransitionEnd);
      targetDoc.removeEventListener?.("transitioncancel", handleTransitionEnd);

      backdropEl.remove?.();
      svgEl.remove?.();
      stageRectPool.length = 0;
      rightRectPool.length = 0;
      html.removeAttribute(HAS_STAGE_ATTR);
      html.removeAttribute(HAS_SPLIT_ATTR);
      html.removeAttribute(PMX_SHELL_CUTOUT_ROOT_ATTR);
      managedCanvasInsets.clear();
      managedCornerStages.clear();
      lastGeometry = EMPTY_GEOMETRY;
    },
  };
}
