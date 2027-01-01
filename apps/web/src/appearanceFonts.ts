import {
  DEFAULT_CODE_FONT_SIZE,
  DEFAULT_INTERFACE_FONT_SIZE,
  DEFAULT_PROMPT_FONT_SIZE,
  MAX_CODE_FONT_SIZE,
  MAX_INTERFACE_FONT_SIZE,
  MAX_PROMPT_FONT_SIZE,
  MIN_CODE_FONT_SIZE,
  MIN_INTERFACE_FONT_SIZE,
  MIN_PROMPT_FONT_SIZE,
} from "@prismux/core-contracts";

export const DEFAULT_SANS_FONT_STACK =
  '-apple-system, BlinkMacSystemFont, "Segoe UI Variable", "Inter Variable", "Inter", "Segoe UI", "PingFang SC", "Noto Sans CJK SC", "Source Han Sans SC", "Microsoft YaHei", system-ui, sans-serif';

// 部分渲染引擎会将 `ui-monospace` 映射到比例字体，优先使用跨三端明确等宽字体及 CJK 等宽回退。
export const DEFAULT_CODE_FONT_STACK =
  '"JetBrains Mono", "Cascadia Code", "SF Mono", "SFMono-Regular", "Fira Code", Menlo, Consolas, "Noto Sans Mono CJK SC", "Liberation Mono", monospace';

export const TYPOGRAPHY_ADVANCED_STORAGE_KEY = "prismux:typography-advanced";

export function resolveTerminalFontPreference(input: {
  readonly advanced: boolean;
  readonly code: string;
  readonly terminal: string;
}): string {
  if (input.advanced) return input.terminal;
  return input.code;
}

export function resolveTerminalFontSizePreference(input: {
  readonly advanced: boolean;
  readonly code: number;
  readonly terminal: number;
}): number {
  if (input.advanced) return input.terminal;
  return input.code;
}

function quoteFontFamilyName(name: string): string {
  const bare = name.trim();
  if (bare.length === 0) return "";
  if (/^(['"]).*\1$/.test(bare)) return bare;
  if (/^[a-zA-Z][a-zA-Z0-9-]*$/.test(bare)) return bare;
  return `"${bare.replaceAll('"', "")}"`;
}

function cssFontFamilies(input: string): string | null {
  const families = input
    .split(",")
    .map(quoteFontFamilyName)
    .filter((name) => name.length > 0);
  return families.length > 0 ? families.join(", ") : null;
}

export function appearanceFontStack(custom: string, defaultStack: string): string {
  const families = cssFontFamilies(custom);
  return families === null ? defaultStack : `${families}, ${defaultStack}`;
}

export interface AppearanceFontPreferences {
  readonly sans: string;
  readonly code: string;
  readonly composer: string;
  readonly sizeInterface: number;
  readonly sizePrompt: number;
  readonly sizeCode: number;
  readonly smoothing: boolean;
  readonly separate: boolean;
}

/** Interface size sets the root; prompt and code use pixels to avoid double scaling. */
export function applyAppearanceFontVariables(
  root: HTMLElement,
  preferences: AppearanceFontPreferences,
): void {
  const families: ReadonlyArray<readonly [variable: string, custom: string, fallback: string]> = [
    ["--font-sans", preferences.sans, DEFAULT_SANS_FONT_STACK],
    ["--font-mono", preferences.code, DEFAULT_CODE_FONT_STACK],
    ["--font-composer", preferences.separate ? preferences.composer : "", "var(--font-sans)"],
  ];
  for (const [variable, custom, fallback] of families) {
    const list = cssFontFamilies(custom);
    if (list === null) {
      root.style.removeProperty(variable);
    } else {
      root.style.setProperty(variable, `${list}, ${fallback}`);
    }
  }

  applyListMarkerWidth(root, preferences.sans);
  root.style.fontSize = `${clampInterfaceFontSize(preferences.sizeInterface)}px`;
  root.style.setProperty(
    "--font-size-prompt",
    preferences.separate ? `${clampPromptFontSize(preferences.sizePrompt)}px` : "var(--text-sm)",
  );
  const code = clampCodeFontSize(preferences.sizeCode);
  root.style.setProperty("--font-size-code", `${code}px`);
  root.style.setProperty("--diffs-font-size", `${code}px`);

  if (preferences.smoothing) {
    root.style.setProperty("-webkit-font-smoothing", "antialiased");
  } else {
    root.style.removeProperty("-webkit-font-smoothing");
  }
}

function clampFontSize(value: number, minimum: number, maximum: number, fallback: number): number {
  if (!Number.isFinite(value)) return fallback;
  return Math.min(maximum, Math.max(minimum, Math.round(value)));
}

function clampInterfaceFontSize(value: number): number {
  return clampFontSize(
    value,
    MIN_INTERFACE_FONT_SIZE,
    MAX_INTERFACE_FONT_SIZE,
    DEFAULT_INTERFACE_FONT_SIZE,
  );
}

function clampPromptFontSize(value: number): number {
  return clampFontSize(value, MIN_PROMPT_FONT_SIZE, MAX_PROMPT_FONT_SIZE, DEFAULT_PROMPT_FONT_SIZE);
}

function clampCodeFontSize(value: number): number {
  return clampFontSize(value, MIN_CODE_FONT_SIZE, MAX_CODE_FONT_SIZE, DEFAULT_CODE_FONT_SIZE);
}

const FONT_PROBE_TEXT = "mmmmmmmmMMWli1O0@# fjord";
// The widest single-digit `ol` marker; CSS can't measure it to size the list gutter.
const LIST_MARKER_PROBE_TEXT = "0. ";
const PROBE_FONT_SIZE = 16;
let fontProbeContext: CanvasRenderingContext2D | null | undefined;

export function applyListMarkerWidth(root: HTMLElement, sans: string): void {
  const markerWidth = probeWidth(
    appearanceFontStack(sans, DEFAULT_SANS_FONT_STACK),
    LIST_MARKER_PROBE_TEXT,
  );
  if (markerWidth === null) {
    root.style.removeProperty("--list-marker-sans");
  } else {
    root.style.setProperty("--list-marker-sans", `${(markerWidth / PROBE_FONT_SIZE).toFixed(3)}em`);
  }
}

function getFontProbeContext(): CanvasRenderingContext2D | null {
  if (fontProbeContext === undefined) {
    fontProbeContext = document.createElement("canvas").getContext("2d");
  }
  // 离屏画布不继承页面语言。Windows 下相同的通用字体会按语言选择不同的字形。
  if (fontProbeContext) {
    const { canvas } = fontProbeContext;
    const language = document.documentElement.lang;
    if (canvas.lang !== language) {
      if (language) canvas.lang = language;
      else canvas.removeAttribute("lang");
    }
  }
  return fontProbeContext;
}

function probeWidth(fontList: string, text = FONT_PROBE_TEXT): number | null {
  const context = getFontProbeContext();
  if (context === null) return null;
  context.font = `${PROBE_FONT_SIZE}px ${fontList}`;
  return context.measureText(text).width;
}

/** Probes canvas metrics because document.fonts.check() accepts uninstalled families. */
export function isFontFamilyAvailable(family: string): boolean {
  const families = cssFontFamilies(family);
  if (families === null) return false;
  if (/^(system-ui|sans-serif|serif|monospace|ui-monospace)$/i.test(families)) return true;
  try {
    for (const generic of ["monospace", "serif", "sans-serif"]) {
      const baseline = probeWidth(generic);
      const candidate = probeWidth(`${families}, ${generic}`);
      if (baseline === null || candidate === null) return false;
      if (candidate !== baseline) return true;
    }
    return false;
  } catch {
    return false;
  }
}

const MONOSPACE_PROBE_VARIANTS = ["normal 400", "normal 700", "italic 400", "italic 700"] as const;
const MONOSPACE_PROBE_GLYPHS = ["i", "M", "W", "0", "@", "#", ".", " "] as const;
const MONOSPACE_ADVANCE_TOLERANCE = 0.01;

function areFontAdvancesMonospace(advances: readonly number[]): boolean {
  const reference = advances[0];
  if (
    reference === undefined ||
    reference <= 0 ||
    advances.some((advance) => !Number.isFinite(advance) || advance <= 0)
  ) {
    return true;
  }
  return advances.every((advance) => Math.abs(advance - reference) < MONOSPACE_ADVANCE_TOLERANCE);
}

export function isMonospaceFamily(family: string): boolean {
  const families = cssFontFamilies(family);
  if (families === null) return true;
  try {
    const context = getFontProbeContext();
    if (context === null) return true;
    for (const variant of MONOSPACE_PROBE_VARIANTS) {
      context.font = `${variant} 32px ${families}, monospace`;
      const advances = MONOSPACE_PROBE_GLYPHS.map((glyph) => context.measureText(glyph).width);
      if (!areFontAdvancesMonospace(advances)) return false;
    }
    return true;
  } catch {
    return true;
  }
}

const SANS_GENERIC_CANDIDATES = [
  "Segoe UI Variable",
  "Segoe UI",
  "Roboto",
  "Noto Sans CJK SC",
  "Source Han Sans SC",
  "Noto Sans",
  "PingFang SC",
  "Microsoft YaHei",
  "Ubuntu",
  "Cantarell",
  "DejaVu Sans",
  "Liberation Sans",
  "Helvetica Neue",
  "Arial",
] as const;
const MONO_GENERIC_CANDIDATES = [
  "JetBrains Mono",
  "Cascadia Code",
  "Cascadia Mono",
  "Menlo",
  "Consolas",
  "Fira Code",
  "Noto Sans Mono CJK SC",
  "DejaVu Sans Mono",
  "Ubuntu Mono",
  "Liberation Mono",
  "Noto Sans Mono",
  "Roboto Mono",
  "Monaco",
  "Courier New",
] as const;

const GENERIC_PROBE_TEXT = "RagIl10O@ fjord quiz";

const GENERIC_FAMILY =
  /^(system-ui|sans-serif|serif|monospace|ui-monospace|-apple-system|BlinkMacSystemFont)$/i;

function monoGeneric(generic: string): boolean {
  return /^(ui-)?monospace$/i.test(generic);
}

// Canvas 与 CSS 的通用字体可能不同。一次挂载所有候选，再集中读取宽度，避免读写交替迫使整页重新布局。
function measureDomProbeWidths(families: readonly string[]): Map<string, number> {
  const widths = new Map<string, number>();
  if (typeof document === "undefined" || !document.body) return widths;
  const probes = new Map<string, HTMLSpanElement>();
  const host = document.createElement("div");
  host.style.cssText =
    "position:fixed;inset:0 auto auto 0;contain:strict;visibility:hidden;overflow:hidden;width:0;height:0;";
  const add = (name: string) => {
    if (probes.has(name)) return;
    const span = document.createElement("span");
    span.style.cssText = "position:absolute;white-space:pre;font-size:100px;";
    span.style.fontFamily = name;
    span.textContent = GENERIC_PROBE_TEXT;
    probes.set(name, span);
    host.appendChild(span);
  };
  for (const family of families) {
    if (!GENERIC_FAMILY.test(family) || family.toLowerCase() === "serif") continue;
    add(family);
    for (const candidate of monoGeneric(family)
      ? MONO_GENERIC_CANDIDATES
      : SANS_GENERIC_CANDIDATES) {
      add(`"${candidate}"`);
    }
  }
  if (/mac|iphone|ipad|ipod/i.test(navigator.platform)) add("-apple-system");
  try {
    document.body.appendChild(host);
    for (const [name, span] of probes) {
      const width = span.getBoundingClientRect().width;
      if (width > 0) widths.set(name, width);
    }
  } catch {
    widths.clear();
  } finally {
    host.remove();
  }
  return widths;
}

function resolveGenericFamilyLabel(
  generic: string,
  widths: ReadonlyMap<string, number>,
): string | null {
  const genericWidth = widths.get(generic);
  if (genericWidth === undefined) return null;
  const matches = (name: string) => {
    const width = widths.get(name);
    return width !== undefined && Math.abs(genericWidth - width) < 0.01;
  };
  const mono = monoGeneric(generic);
  for (const candidate of mono ? MONO_GENERIC_CANDIDATES : SANS_GENERIC_CANDIDATES) {
    if (matches(`"${candidate}"`) && isFontFamilyAvailable(candidate)) return candidate;
  }
  // 苹果系统字体不一定能按名字选择，用实际字宽区分界面与等宽字体。
  if (/mac|iphone|ipad|ipod/i.test(navigator.platform)) {
    return mono && !matches("-apple-system") ? "SF Mono" : "SF Pro";
  }
  return null;
}

// Synthetic Apple labels are not necessarily available as named CSS families.
export function displayFontFamily(family: string): string {
  const label = family
    .trim()
    .replace(/^(['"])(.*)\1$/, "$2")
    .trim()
    .toLowerCase();
  if (label === "sf pro") return appearanceFontStack(family, DEFAULT_SANS_FONT_STACK);
  if (label === "sf mono") return DEFAULT_CODE_FONT_STACK;
  return cssFontFamilies(family) ?? "";
}

export function resolveDefaultFamilyLabel(stack: string): string | null {
  const families = stack.split(",").map((raw) => raw.trim().replace(/^(['"])(.*)\1$/, "$2"));
  let widths: ReadonlyMap<string, number> | undefined;
  for (const family of families) {
    if (!family || family.toLowerCase() === "serif") continue;
    if (GENERIC_FAMILY.test(family)) {
      widths ??= measureDomProbeWidths(families);
      const resolved = resolveGenericFamilyLabel(family, widths);
      if (resolved !== null) return resolved;
      continue;
    }
    if (isFontFamilyAvailable(family)) return family;
  }
  return null;
}

export interface InstalledFontFamiliesResult {
  readonly families: readonly string[];
  readonly status: "granted" | "denied" | "unsupported";
}

let installedFamiliesCache: InstalledFontFamiliesResult | null = null;

/** Call from a user gesture; the first call prompts for local-fonts permission. */
export async function queryInstalledFontFamilies(): Promise<InstalledFontFamiliesResult> {
  if (installedFamiliesCache !== null) return installedFamiliesCache;
  const query = (
    window as Window & {
      queryLocalFonts?: () => Promise<ReadonlyArray<{ readonly family: string }>>;
    }
  ).queryLocalFonts;
  if (typeof query !== "function") {
    installedFamiliesCache = { families: [], status: "unsupported" };
    return installedFamiliesCache;
  }
  try {
    const fonts = await query.call(window);
    const families = [...new Set(fonts.map((font) => font.family))]
      // Dot-prefixed macOS UI faces often refuse to render in web content.
      .filter((family) => !family.startsWith("."))
      .sort((left, right) => left.localeCompare(right));
    // Denied access can return an empty list instead of throwing.
    if (families.length === 0) return { families: [], status: "denied" };
    installedFamiliesCache = { families, status: "granted" };
    return installedFamiliesCache;
  } catch {
    return { families: [], status: "denied" };
  }
}
