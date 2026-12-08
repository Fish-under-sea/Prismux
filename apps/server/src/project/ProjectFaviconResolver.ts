import * as Cache from "effect/Cache";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as PlatformError from "effect/PlatformError";
import * as Schema from "effect/Schema";

import * as WorkspacePaths from "../workspace/WorkspacePaths.ts";
import * as PrismuxProjectFileLoader from "./PrismuxProjectFileLoader.ts";

const FAVICON_CACHE_CAPACITY = 512;
const ICON_SOURCE_SCAN_BYTES = 128 * 1024;
const README_SCAN_BYTES = 16 * 1024;
const FAVICON_POSITIVE_CACHE_TTL = Duration.minutes(10);
// Shortened negative cache avoids trapping freshly cloned repos without icons for a full minute.
const FAVICON_NEGATIVE_CACHE_TTL = Duration.seconds(10);

// Strict per-resolution disk-scanning budgets to prevent I/O storms on huge monorepos.
const MAX_FS_OPS_PER_RESOLVE = 200;
const MAX_READDIRS_PER_RESOLVE = 32;
const MAX_SOURCE_READS_PER_RESOLVE = 24;
const MAX_MONOREPO_GROUP_CHILDREN = 16;
const MAX_SHALLOW_SCAN_DEPTH = 2;
const MAX_DIR_ENTRIES_PER_SCAN = 128;

interface ScanBudget {
  fsOpsRemaining: number;
  readdirsRemaining: number;
  sourceReadsRemaining: number;
}

function createScanBudget(): ScanBudget {
  return {
    fsOpsRemaining: MAX_FS_OPS_PER_RESOLVE,
    readdirsRemaining: MAX_READDIRS_PER_RESOLVE,
    sourceReadsRemaining: MAX_SOURCE_READS_PER_RESOLVE,
  };
}

function consumeFsOp(budget: ScanBudget): boolean {
  if (budget.fsOpsRemaining <= 0) return false;
  budget.fsOpsRemaining -= 1;
  return true;
}

function consumeReaddir(budget: ScanBudget): boolean {
  if (budget.readdirsRemaining <= 0 || budget.fsOpsRemaining <= 0) return false;
  budget.readdirsRemaining -= 1;
  budget.fsOpsRemaining -= 1;
  return true;
}

function consumeSourceRead(budget: ScanBudget): boolean {
  if (budget.sourceReadsRemaining <= 0 || budget.fsOpsRemaining <= 0) return false;
  budget.sourceReadsRemaining -= 1;
  budget.fsOpsRemaining -= 1;
  return true;
}

function faviconCacheKey(cwd: string, faviconPath?: string): string {
  return `${faviconPath ?? ""}\0${cwd}`;
}

function parseFaviconCacheKey(key: string): {
  readonly cwd: string;
  readonly faviconPath?: string;
} {
  const separatorIndex = key.indexOf("\0");
  if (separatorIndex === -1) {
    return { cwd: key };
  }
  const faviconPath = key.slice(0, separatorIndex);
  const cwd = key.slice(separatorIndex + 1);
  return faviconPath.length === 0 ? { cwd } : { cwd, faviconPath };
}

// L2: Tracked repository root and common framework/desktop icon paths.
// Untracked IDE files (such as `.idea/icon.svg`) are intentionally excluded here so
// fresh clones on different machines resolve identically.
const FAVICON_CANDIDATES = [
  "favicon.svg",
  "favicon.ico",
  "favicon.png",
  "favicon.webp",
  "logo.svg",
  "logo.png",
  "logo.webp",
  "logo.ico",
  "icon.svg",
  "icon.png",
  "icon.webp",
  "icon.ico",
  "apple-touch-icon.png",
  "android-chrome-512x512.png",
  "android-chrome-192x192.png",
  "public/favicon.svg",
  "public/favicon.ico",
  "public/favicon.png",
  "public/favicon.webp",
  "public/logo.svg",
  "public/logo.png",
  "public/logo.webp",
  "public/logo.ico",
  "public/icon.svg",
  "public/icon.png",
  "public/icon.webp",
  "public/icon.ico",
  "public/apple-touch-icon.png",
  "public/android-chrome-512x512.png",
  "public/android-chrome-192x192.png",
  "static/favicon.svg",
  "static/favicon.ico",
  "static/favicon.png",
  "static/favicon.webp",
  "static/logo.svg",
  "static/logo.png",
  "static/icon.svg",
  "static/icon.png",
  "app/favicon.ico",
  "app/favicon.png",
  "app/favicon.svg",
  "app/icon.svg",
  "app/icon.png",
  "app/icon.ico",
  "src/favicon.ico",
  "src/favicon.svg",
  "src/favicon.png",
  "src/app/favicon.ico",
  "src/app/icon.svg",
  "src/app/icon.png",
  "assets/brand/icon.svg",
  "assets/brand/icon.png",
  "assets/brand/icon.webp",
  "assets/brand/icon.ico",
  "assets/brand/logo.svg",
  "assets/brand/logo.png",
  "assets/brand/logo.webp",
  "assets/brand/logo.ico",
  "assets/icon.svg",
  "assets/icon.png",
  "assets/icon.webp",
  "assets/icon.ico",
  "assets/logo.svg",
  "assets/logo.png",
  "assets/logo.webp",
  "assets/logo.ico",
  "build/icon.svg",
  "build/icon.png",
  "build/icon.ico",
  "build/icon.icns",
  "resources/icon.svg",
  "resources/icon.png",
  "resources/icon.ico",
  "resources/icon.icns",
  "src-tauri/icons/icon.png",
  "src-tauri/icons/icon.ico",
  "src-tauri/icons/icon.icns",
  "src-tauri/icons/128x128.png",
  "src-tauri/icons/32x32.png",
  "images/logo.svg",
  "images/logo.png",
  "images/logo.webp",
  "images/logo.ico",
  "images/icon.svg",
  "images/icon.png",
  "images/icon.webp",
  "images/icon.ico",
  "img/logo.svg",
  "img/logo.png",
  "img/logo.webp",
  "img/logo.ico",
  "img/icon.svg",
  "img/icon.png",
  "img/icon.webp",
  "img/icon.ico",
  ".github/logo.svg",
  ".github/logo.png",
  ".github/logo.webp",
  ".github/logo.ico",
  ".github/icon.svg",
  ".github/icon.png",
  ".github/icon.webp",
  ".github/icon.ico",
  "docs/public/favicon.svg",
  "docs/public/favicon.png",
  "docs/public/favicon.ico",
  "docs/public/logo.svg",
  "docs/public/logo.png",
  "docs/public/icon.svg",
  "docs/public/icon.png",
  "Resources/AppIcon.icns",
  "AppIcon.icns",
] as const;

// Post-repo fallbacks rank strictly below L1-L5 committed assets.
// `.idea/icon.svg` is last because IDE folders are typically untracked and differ across machines.
const FALLBACK_FAVICON_CANDIDATES = ["web/favicon.png", ".idea/icon.svg"] as const;

const ROOT_HTML_AND_ROUTE_SOURCE_FILES = [
  "index.html",
  "public/index.html",
  "app/routes/__root.tsx",
  "src/routes/__root.tsx",
  "app/root.tsx",
  "src/root.tsx",
  "src/index.html",
] as const;

const ROOT_MANIFEST_FILES = [
  "manifest.webmanifest",
  "manifest.json",
  "public/manifest.webmanifest",
  "public/manifest.json",
] as const;

const MONOREPO_FIXED_SUBDIRS = [
  "app",
  "client",
  "frontend",
  "web",
  "desktop",
  "site",
  "docs",
] as const;
const MONOREPO_GROUP_DIRS = ["apps", "packages"] as const;

const SHALLOW_SCAN_ROOT_DIRS = ["assets", "icons", "brand", "logo"] as const;
const APPS_SHALLOW_SUBDIRS = ["public", "resources", "build", "assets"] as const;

const EXCLUDED_SCAN_DIRS = new Set([
  "node_modules",
  ".git",
  "dist",
  "target",
  ".work",
  "out",
  ".next",
  ".nuxt",
  ".turbo",
  ".cache",
  ".venv",
  "venv",
  "coverage",
  "__pycache__",
  ".idea",
  ".vscode",
]);

const ICON_EXTENSION_RANK: Readonly<Record<string, number>> = {
  ".svg": 0,
  ".png": 1,
  ".webp": 2,
  ".ico": 3,
  ".icns": 4,
};

const ICON_EXTENSIONS_ORDERED = [".svg", ".png", ".webp", ".ico", ".icns"] as const;
const README_ALLOWED_IMAGE_EXTENSIONS = new Set([
  ".svg",
  ".png",
  ".webp",
  ".ico",
  ".icns",
  ".jpg",
  ".jpeg",
]);

const SHALLOW_ICON_BASENAME_RE = /(?:favicon|app[-_]?icon|icon|logo|brand)/i;
const SHALLOW_BRAND_DIR_SEGMENT_RE = /(?:^|\/)(?:brand|logo|icons)(?:$|\/)/i;
const SHALLOW_EXCLUDED_BASENAME_RE =
  /(?:screenshot|preview|demo|badge|shield|banner|social[-_]?card|og[-_]?image)/i;
const LIKELY_FILE_EXTENSION_RE =
  /\.(?:[cm]?[jt]sx?|json|md|txt|ya?ml|toml|lock|html?|css|scss|less|svg|png|webp|ico|icns|jpe?g|gif|map|wasm|pdf|zip|gz|tar|sh|bat|ps1)$/i;

const HTML_LINK_RE = /<link\b[^<>]*>/gi;
const HTML_REL_ATTR_RE = /\brel\s*=\s*(?:"([^"]*)"|'([^']*)')/i;
const HTML_HREF_ATTR_RE = /\bhref\s*=\s*(?:"([^"]*)"|'([^']*)')/i;
const ICON_REL_TOKENS = new Set(["icon", "shortcut icon", "apple-touch-icon", "mask-icon"]);
const OBJECT_ICON_REL_RE = /\brel\s*:\s*["'](?:icon|shortcut icon|apple-touch-icon|mask-icon)["']/i;
const OBJECT_ICON_HREF_RE = /\bhref\s*:\s*["']([^"']+)["']/i;

const EXTERNAL_OR_DATA_URL_RE = /^(?:https?:|data:|mailto:|javascript:|\/\/)/i;
const README_IMAGE_TOKEN_RE = /!\[([^\]]*)\]\(([^)\r\n]+)\)|<img\b([^<>]*)>/gi;
const HTML_IMG_SRC_RE = /\bsrc\s*=\s*(?:"([^"]*)"|'([^']*)')/i;
const HTML_IMG_ALT_RE = /\balt\s*=\s*(?:"([^"]*)"|'([^']*)')/i;
const README_EXCLUDED_SRC_RE =
  /(?:badge|shield|screenshot|preview|demo|(?:^|[/\\_-])(?:key|stat|section|button|btn|divider|spacer|qr|qrcode|join-qq)(?:$|[/\\._-])|(?:^|[/\\])(?:config-)?hero-(?:zh|en)-(?:light|dark))/i;
const README_EXCLUDED_ALT_RE =
  /\b(?:badge|shield|screenshot|preview)\b|build\s+status|coverage|^(?:中文|简体中文|繁體中文|english|日本語|한국어|zh|en)$/i;
const README_DEMO_ALT_RE = /\bdemo\b/i;
const README_BRAND_HINT_RE = /\b(?:logo|icon|brand|mascot)\b/i;

export class ProjectFaviconResolutionError extends Schema.TaggedError<ProjectFaviconResolutionError>()(
  "ProjectFaviconResolutionError",
  {
    operation: Schema.Literals([
      "normalize-workspace",
      "resolve-path",
      "stat-candidate",
      "read-source",
    ]),
    workspaceRoot: Schema.String,
    relativePath: Schema.optional(Schema.String),
    absolutePath: Schema.optional(Schema.String),
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return `Failed to resolve project favicon during ${this.operation} for workspace ${this.workspaceRoot}.`;
  }
}

const isWorkspaceRootNotExistsError = Schema.is(WorkspacePaths.WorkspaceRootNotExistsError);

export const isMissingWorkspaceRoot = (error: ProjectFaviconResolutionError): boolean =>
  error.operation === "normalize-workspace" && isWorkspaceRootNotExistsError(error.cause);

export class ProjectFaviconResolver extends Context.Service<
  ProjectFaviconResolver,
  {
    readonly resolvePath: (
      cwd: string,
      faviconPath?: string,
    ) => Effect.Effect<string | null, ProjectFaviconResolutionError>;
    /** Forgets cached lookups for a workspace whose files changed, such as a finished clone. */
    readonly invalidate: (cwd: string) => Effect.Effect<void>;
  }
>()("@prismux/server/project/ProjectFaviconResolver") {}

function toPosixPath(value: string): string {
  return value.replaceAll("\\", "/");
}

function posixDirname(relativePath: string): string {
  const normalized = toPosixPath(relativePath);
  const slashIndex = normalized.lastIndexOf("/");
  return slashIndex <= 0 ? "" : normalized.slice(0, slashIndex);
}

function topLevelSegmentLower(relativePath: string): string {
  const normalized = toPosixPath(relativePath).replace(/^\/+/, "");
  const slashIndex = normalized.indexOf("/");
  const segment = slashIndex === -1 ? normalized : normalized.slice(0, slashIndex);
  return segment.toLowerCase();
}

function lowerExtension(filePath: string): string {
  const normalized = toPosixPath(filePath);
  const slashIndex = normalized.lastIndexOf("/");
  const baseName = slashIndex === -1 ? normalized : normalized.slice(slashIndex + 1);
  const dotIndex = baseName.lastIndexOf(".");
  return dotIndex <= 0 ? "" : baseName.slice(dotIndex).toLowerCase();
}

function baseNameWithoutExtension(fileName: string): string {
  const dotIndex = fileName.lastIndexOf(".");
  return dotIndex <= 0 ? fileName : fileName.slice(0, dotIndex);
}

function isIconLinkRel(rawRel: string): boolean {
  const normalized = rawRel.trim().toLowerCase().replace(/\s+/g, " ");
  if (ICON_REL_TOKENS.has(normalized)) return true;
  const tokens = normalized.split(" ");
  return (
    tokens.includes("icon") || tokens.includes("apple-touch-icon") || tokens.includes("mask-icon")
  );
}

/** Cleans HTML/manifest/README hrefs by stripping template tokens, query/hash, and leading slashes. */
export function cleanIconHref(rawHref: string): string | null {
  let value = rawHref.trim();
  if (value.length === 0) return null;
  if (EXTERNAL_OR_DATA_URL_RE.test(value)) return null;

  // Strip CRA / Vite template placeholders.
  value = value.replace(/^%PUBLIC_URL%/i, "").replace(/^%BASE_URL%/i, "");
  // Reject unresolved interpolation syntax (e.g. `${base}/icon.png` or `{{url}}`).
  if (value.includes("${") || value.includes("{{") || value.includes("<%")) {
    return null;
  }

  // Strip query string and hash fragment.
  const queryOrHashIdx = value.search(/[?#]/);
  if (queryOrHashIdx !== -1) {
    value = value.slice(0, queryOrHashIdx);
  }

  value = value.trim().replaceAll("\\", "/");
  // Strip leading `./` and `/` segments (keep `../` intact so sandbox check rejects escapes).
  while (value.startsWith("./") || value.startsWith("/")) {
    value = value.startsWith("./") ? value.slice(2) : value.slice(1);
  }
  return value.length > 0 ? value : null;
}

/** Extracts all valid icon href candidates from HTML `<link>` tags and route object literals. */
export function extractIconHrefs(source: string): ReadonlyArray<string> {
  const results: Array<string> = [];
  const seen = new Set<string>();
  const pushHref = (raw: string | undefined) => {
    if (!raw) return;
    const cleaned = cleanIconHref(raw);
    if (!cleaned || seen.has(cleaned)) return;
    seen.add(cleaned);
    results.push(cleaned);
  };

  for (const [tag] of source.matchAll(HTML_LINK_RE)) {
    const relMatch = tag.match(HTML_REL_ATTR_RE);
    const relValue = relMatch?.[1] ?? relMatch?.[2];
    if (!relValue || !isIconLinkRel(relValue)) continue;
    const hrefMatch = tag.match(HTML_HREF_ATTR_RE);
    pushHref(hrefMatch?.[1] ?? hrefMatch?.[2]);
  }

  for (const run of source.split("}")) {
    if (!OBJECT_ICON_REL_RE.test(run)) continue;
    const hrefMatch = run.match(OBJECT_ICON_HREF_RE);
    pushHref(hrefMatch?.[1]);
  }

  return results;
}

function parseManifestIconResolutionScore(sizes: unknown, src: string): number {
  if (lowerExtension(src) === ".svg") return 10_000_000;
  if (typeof sizes !== "string") return 0;
  if (sizes.toLowerCase().includes("any")) return 9_000_000;
  let best = 0;
  for (const match of sizes.matchAll(/(\d+)x(\d+)/gi)) {
    const w = Number.parseInt(match[1] ?? "0", 10);
    const h = Number.parseInt(match[2] ?? "0", 10);
    if (Number.isFinite(w) && Number.isFinite(h)) {
      best = Math.max(best, w * h);
    }
  }
  return best;
}

function extractManifestIconHrefs(rawJson: string): ReadonlyArray<string> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawJson);
  } catch {
    return [];
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return [];
  const icons = (parsed as { icons?: unknown }).icons;
  if (!Array.isArray(icons)) return [];

  const scored: Array<{ readonly href: string; readonly score: number; readonly index: number }> =
    [];
  for (let index = 0; index < icons.length; index += 1) {
    const item = icons[index];
    if (typeof item !== "object" || item === null || Array.isArray(item)) continue;
    const src = (item as { src?: unknown }).src;
    if (typeof src !== "string") continue;
    const cleaned = cleanIconHref(src);
    if (!cleaned) continue;
    const sizes = (item as { sizes?: unknown }).sizes;
    scored.push({
      href: cleaned,
      score: parseManifestIconResolutionScore(sizes, cleaned),
      index,
    });
  }

  scored.sort((a, b) => b.score - a.score || a.index - b.index);
  const deduped: Array<string> = [];
  const seen = new Set<string>();
  for (const item of scored) {
    if (!seen.has(item.href)) {
      seen.add(item.href);
      deduped.push(item.href);
    }
  }
  return deduped;
}

function expandExtensionlessIconRef(cleaned: string): ReadonlyArray<string> {
  const ext = lowerExtension(cleaned);
  if (ext !== "") return [cleaned];
  return [cleaned, ...ICON_EXTENSIONS_ORDERED.map((candidateExt) => `${cleaned}${candidateExt}`)];
}

function extractPackageJsonIconHrefs(rawJson: string): ReadonlyArray<string> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawJson);
  } catch {
    return [];
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return [];
  const pkg = parsed as Record<string, unknown>;
  const build =
    typeof pkg.build === "object" && pkg.build !== null && !Array.isArray(pkg.build)
      ? (pkg.build as Record<string, unknown>)
      : null;

  const rawValues: Array<string> = [];
  const pushStr = (value: unknown) => {
    if (typeof value === "string" && value.trim().length > 0) {
      rawValues.push(value);
    }
  };

  pushStr(pkg.icon);
  if (build) {
    pushStr(build.icon);
    for (const target of ["mac", "win", "linux"] as const) {
      const targetConfig = build[target];
      if (
        typeof targetConfig === "object" &&
        targetConfig !== null &&
        !Array.isArray(targetConfig)
      ) {
        pushStr((targetConfig as Record<string, unknown>).icon);
      }
    }
  }

  const results: Array<string> = [];
  const seen = new Set<string>();
  for (const raw of rawValues) {
    const cleaned = cleanIconHref(raw);
    if (!cleaned) continue;
    for (const expanded of expandExtensionlessIconRef(cleaned)) {
      if (!seen.has(expanded)) {
        seen.add(expanded);
        results.push(expanded);
      }
    }
  }
  return results;
}

function iconPreferenceScore(relPath: string): number {
  const ext = lowerExtension(relPath);
  const rank = ICON_EXTENSION_RANK[ext] ?? 99;
  // Prefer higher-resolution names when extensions tie (e.g. icon.png / 128x128.png over 32x32.png).
  const sizeMatch = relPath.match(/(\d+)x(\d+)/i);
  const area = sizeMatch ? Number.parseInt(sizeMatch[1] ?? "0", 10) : 512;
  return rank * 100_000 - Math.min(area, 10_000);
}

function extractTauriConfigIconHrefs(rawJson: string): ReadonlyArray<string> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawJson);
  } catch {
    return [];
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return [];
  const root = parsed as Record<string, unknown>;

  const bundle =
    typeof root.bundle === "object" && root.bundle !== null && !Array.isArray(root.bundle)
      ? (root.bundle as Record<string, unknown>)
      : typeof root.tauri === "object" &&
          root.tauri !== null &&
          !Array.isArray(root.tauri) &&
          typeof (root.tauri as Record<string, unknown>).bundle === "object" &&
          (root.tauri as Record<string, unknown>).bundle !== null
        ? ((root.tauri as Record<string, unknown>).bundle as Record<string, unknown>)
        : null;
  if (!bundle) return [];

  const iconField = bundle.icon;
  const rawList: Array<string> =
    typeof iconField === "string"
      ? [iconField]
      : Array.isArray(iconField)
        ? iconField.filter((item): item is string => typeof item === "string")
        : [];

  const cleanedList: Array<string> = [];
  const seen = new Set<string>();
  for (const raw of rawList) {
    const cleaned = cleanIconHref(raw);
    if (!cleaned || seen.has(cleaned)) continue;
    seen.add(cleaned);
    cleanedList.push(cleaned);
  }
  cleanedList.sort((a, b) => iconPreferenceScore(a) - iconPreferenceScore(b) || a.localeCompare(b));
  return cleanedList;
}

function extractReadmeLocalImageHrefs(readmeText: string): ReadonlyArray<string> {
  const brandPreferred: Array<string> = [];
  const generic: Array<string> = [];
  const seen = new Set<string>();

  for (const match of readmeText.matchAll(README_IMAGE_TOKEN_RE)) {
    let rawSrc: string | undefined;
    let altText = "";

    if (match[2] !== undefined) {
      // Markdown image: ![alt](target "optional title")
      altText = (match[1] ?? "").trim();
      let target = match[2].trim();
      if (target.startsWith("<")) {
        const endAngle = target.indexOf(">");
        if (endAngle > 1) {
          target = target.slice(1, endAngle);
        }
      } else {
        const spaceIdx = target.search(/\s/);
        if (spaceIdx > 0) {
          target = target.slice(0, spaceIdx);
        }
      }
      rawSrc = target;
    } else if (match[3] !== undefined) {
      // HTML <img ...>
      const attrs = match[3];
      const srcMatch = attrs.match(HTML_IMG_SRC_RE);
      rawSrc = srcMatch?.[1] ?? srcMatch?.[2];
      const altMatch = attrs.match(HTML_IMG_ALT_RE);
      altText = (altMatch?.[1] ?? altMatch?.[2] ?? "").trim();
    }

    if (!rawSrc) continue;
    const cleaned = cleanIconHref(rawSrc);
    if (!cleaned) continue;
    if (!README_ALLOWED_IMAGE_EXTENSIONS.has(lowerExtension(cleaned))) continue;
    if (README_EXCLUDED_SRC_RE.test(cleaned)) continue;
    if (README_EXCLUDED_ALT_RE.test(altText)) continue;
    if (
      README_DEMO_ALT_RE.test(altText) &&
      !README_BRAND_HINT_RE.test(altText) &&
      !README_BRAND_HINT_RE.test(cleaned)
    ) {
      continue;
    }
    if (!seen.has(cleaned)) {
      seen.add(cleaned);
      if (README_BRAND_HINT_RE.test(altText) || README_BRAND_HINT_RE.test(cleaned)) {
        brandPreferred.push(cleaned);
      } else {
        generic.push(cleaned);
      }
    }
  }

  return [...brandPreferred, ...generic];
}

export const optionOnNotFound = <A, R>(
  effect: Effect.Effect<A, PlatformError.PlatformError, R>,
): Effect.Effect<Option.Option<A>, PlatformError.PlatformError, R> =>
  effect.pipe(
    Effect.asSome,
    Effect.catchTags({
      PlatformError: (error) =>
        error.reason._tag === "NotFound" ? Effect.succeed(Option.none<A>()) : Effect.fail(error),
    }),
  );

export const make = Effect.gen(function* () {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const workspacePaths = yield* WorkspacePaths.WorkspacePaths;
  const projectFileLoader = yield* PrismuxProjectFileLoader.PrismuxProjectFileLoader;

  const joinPosixRelative = (...segments: ReadonlyArray<string>): string =>
    segments
      .map((seg) => toPosixPath(seg).replace(/^\/+|\/+$/g, ""))
      .filter((seg) => seg.length > 0)
      .join("/");

  const resolveIconHrefCandidates = (
    sourceFile: string,
    cleanHref: string,
  ): ReadonlyArray<string> => {
    const sourceDir = posixDirname(sourceFile);
    const candidates: Array<string> = [];
    const seen = new Set<string>();
    const add = (candidate: string) => {
      const normalized = toPosixPath(candidate);
      if (!seen.has(normalized)) {
        seen.add(normalized);
        candidates.push(normalized);
      }
    };

    if (sourceDir.length > 0) {
      add(joinPosixRelative(sourceDir, "public", cleanHref));
      add(joinPosixRelative(sourceDir, cleanHref));
    }
    add(joinPosixRelative("public", cleanHref));
    add(cleanHref);
    return candidates;
  };

  const readDirectorySafe = (
    absoluteDir: string,
    budget: ScanBudget,
  ): Effect.Effect<ReadonlyArray<string> | null> => {
    if (!consumeReaddir(budget)) {
      return Effect.succeed(null);
    }
    return fileSystem.readDirectory(absoluteDir).pipe(
      Effect.map((entries) => [...entries].sort((a, b) => a.localeCompare(b))),
      Effect.orElseSucceed(() => null),
    );
  };

  const findExistingFile = Effect.fn("ProjectFaviconResolver.findExistingFile")(function* (
    projectCwd: string,
    relativeCandidates: ReadonlyArray<string>,
    candidateScope: "workspace" | "filesystem",
    budget: ScanBudget,
    rootEntriesLower: ReadonlySet<string> | null = null,
  ): Effect.fn.Return<string | null, ProjectFaviconResolutionError> {
    for (const relativePath of relativeCandidates) {
      if (
        candidateScope === "workspace" &&
        rootEntriesLower !== null &&
        !relativePath.startsWith("..")
      ) {
        const top = topLevelSegmentLower(relativePath);
        if (top.length > 0 && !rootEntriesLower.has(top)) {
          continue;
        }
      }
      const candidate = yield* (
        candidateScope === "filesystem" && path.isAbsolute(relativePath)
          ? Effect.succeed({ absolutePath: relativePath, relativePath })
          : workspacePaths.resolveRelativePathWithinRoot({
              workspaceRoot: projectCwd,
              relativePath,
            })
      ).pipe(
        Effect.asSome,
        Effect.catchTags({
          WorkspacePathOutsideRootError: () =>
            Effect.succeed(
              Option.none<{ readonly absolutePath: string; readonly relativePath: string }>(),
            ),
        }),
      );
      if (Option.isNone(candidate)) {
        continue;
      }
      if (!consumeFsOp(budget)) {
        return null;
      }
      const stats = yield* optionOnNotFound(fileSystem.stat(candidate.value.absolutePath)).pipe(
        Effect.mapError(
          (cause) =>
            new ProjectFaviconResolutionError({
              operation: "stat-candidate",
              workspaceRoot: projectCwd,
              relativePath,
              absolutePath: candidate.value.absolutePath,
              cause,
            }),
        ),
      );
      if (Option.isSome(stats) && stats.value.type === "File") {
        return candidate.value.absolutePath;
      }
    }
    return null;
  });

  const readWorkspaceTextPrefix = Effect.fn("ProjectFaviconResolver.readWorkspaceTextPrefix")(
    function* (
      projectCwd: string,
      sourceFile: string,
      maxBytes: number,
      budget: ScanBudget,
    ): Effect.fn.Return<string | null, ProjectFaviconResolutionError> {
      const sourcePath = yield* workspacePaths
        .resolveRelativePathWithinRoot({
          workspaceRoot: projectCwd,
          relativePath: sourceFile,
        })
        .pipe(
          Effect.mapError(
            (cause) =>
              new ProjectFaviconResolutionError({
                operation: "resolve-path",
                workspaceRoot: projectCwd,
                relativePath: sourceFile,
                cause,
              }),
          ),
        );
      if (!consumeFsOp(budget)) {
        return null;
      }
      const stats = yield* optionOnNotFound(fileSystem.stat(sourcePath.absolutePath)).pipe(
        Effect.mapError(
          (cause) =>
            new ProjectFaviconResolutionError({
              operation: "stat-candidate",
              workspaceRoot: projectCwd,
              relativePath: sourceFile,
              absolutePath: sourcePath.absolutePath,
              cause,
            }),
        ),
      );
      if (Option.isNone(stats) || stats.value.type !== "File") {
        return null;
      }
      if (!consumeSourceRead(budget)) {
        return null;
      }
      const source = yield* optionOnNotFound(
        fileSystem.open(sourcePath.absolutePath, { flag: "r" }).pipe(
          Effect.flatMap((file) => file.readAlloc(maxBytes)),
          Effect.scoped,
        ),
      ).pipe(
        Effect.mapError(
          (cause) =>
            new ProjectFaviconResolutionError({
              operation: "read-source",
              workspaceRoot: projectCwd,
              relativePath: sourceFile,
              absolutePath: sourcePath.absolutePath,
              cause,
            }),
        ),
      );
      if (Option.isNone(source) || Option.isNone(source.value)) {
        return null;
      }
      return new TextDecoder().decode(source.value.value);
    },
  );

  const findIconFromSource = Effect.fn("ProjectFaviconResolver.findIconFromSource")(function* (
    projectCwd: string,
    sourceFile: string,
    extractor: (text: string) => ReadonlyArray<string>,
    budget: ScanBudget,
    rootEntriesLower: ReadonlySet<string> | null,
    maxBytes = ICON_SOURCE_SCAN_BYTES,
  ): Effect.fn.Return<string | null, ProjectFaviconResolutionError> {
    if (rootEntriesLower !== null && !rootEntriesLower.has(topLevelSegmentLower(sourceFile))) {
      return null;
    }
    const text = yield* readWorkspaceTextPrefix(projectCwd, sourceFile, maxBytes, budget);
    if (text === null) {
      return null;
    }
    const hrefs = extractor(text);
    for (const href of hrefs) {
      const candidates = resolveIconHrefCandidates(sourceFile, href);
      const found = yield* findExistingFile(
        projectCwd,
        candidates,
        "workspace",
        budget,
        rootEntriesLower,
      );
      if (found) {
        return found;
      }
    }
    return null;
  });

  // Probe concurrently but join in list order so lower-ranked probes cannot delay a hit.
  // A failure surfaces only if no earlier probe found a file; scope exit interrupts remaining probes.
  const firstInOrder = Effect.fn("ProjectFaviconResolver.firstInOrder")(function* <A>(
    items: ReadonlyArray<A>,
    probe: (item: A) => Effect.Effect<string | null, ProjectFaviconResolutionError>,
  ) {
    if (items.length === 0) return null;
    const fibers = yield* Effect.forEach(items, (item) => Effect.forkScoped(probe(item)));
    for (const fiber of fibers) {
      const found = yield* Fiber.join(fiber);
      if (found) {
        return found;
      }
    }
    return null;
  }, Effect.scoped);

  const discoverMonorepoChildren = Effect.fn("ProjectFaviconResolver.discoverMonorepoChildren")(
    function* (
      projectCwd: string,
      groupDir: string,
      budget: ScanBudget,
      rootEntriesLower: ReadonlySet<string> | null,
    ): Effect.fn.Return<ReadonlyArray<string>> {
      if (rootEntriesLower !== null && !rootEntriesLower.has(groupDir.toLowerCase())) {
        return [];
      }
      const groupPath = yield* workspacePaths
        .resolveRelativePathWithinRoot({
          workspaceRoot: projectCwd,
          relativePath: groupDir,
        })
        .pipe(Effect.option);
      if (Option.isNone(groupPath)) return [];
      const entries = yield* readDirectorySafe(groupPath.value.absolutePath, budget);
      if (entries === null) return [];

      const subdirs: Array<string> = [];
      for (const entry of entries) {
        if (subdirs.length >= MAX_MONOREPO_GROUP_CHILDREN) break;
        if (EXCLUDED_SCAN_DIRS.has(entry.toLowerCase())) continue;
        // Skip obvious non-directory files before stating to save syscalls.
        if (LIKELY_FILE_EXTENSION_RE.test(entry)) continue;
        if (!consumeFsOp(budget)) break;
        const entryAbs = path.join(groupPath.value.absolutePath, entry);
        const stat = yield* fileSystem.stat(entryAbs).pipe(Effect.option);
        if (Option.isSome(stat) && stat.value.type === "Directory") {
          subdirs.push(`${groupDir}/${entry}`);
        }
      }
      return subdirs;
    },
  );

  const probeMonorepoSubdirSources = Effect.fn("ProjectFaviconResolver.probeMonorepoSubdirSources")(
    function* (
      projectCwd: string,
      subDir: string,
      budget: ScanBudget,
      rootEntriesLower: ReadonlySet<string> | null,
    ): Effect.fn.Return<string | null, ProjectFaviconResolutionError> {
      const subDirResolved = yield* workspacePaths
        .resolveRelativePathWithinRoot({
          workspaceRoot: projectCwd,
          relativePath: subDir,
        })
        .pipe(Effect.option);
      if (Option.isNone(subDirResolved)) return null;

      const dirEntries = yield* readDirectorySafe(subDirResolved.value.absolutePath, budget);
      if (dirEntries === null) return null;
      const entrySet = new Set(dirEntries.map((name) => name.toLowerCase()));

      const probes: Array<{
        readonly file: string;
        readonly extractor: (text: string) => ReadonlyArray<string>;
      }> = [];

      if (entrySet.has("index.html")) {
        probes.push({ file: `${subDir}/index.html`, extractor: extractIconHrefs });
      }
      if (entrySet.has("public")) {
        probes.push({ file: `${subDir}/public/index.html`, extractor: extractIconHrefs });
      }
      if (entrySet.has("manifest.webmanifest")) {
        probes.push({
          file: `${subDir}/manifest.webmanifest`,
          extractor: extractManifestIconHrefs,
        });
      }
      if (entrySet.has("manifest.json")) {
        probes.push({ file: `${subDir}/manifest.json`, extractor: extractManifestIconHrefs });
      }
      if (entrySet.has("public")) {
        probes.push({
          file: `${subDir}/public/manifest.webmanifest`,
          extractor: extractManifestIconHrefs,
        });
        probes.push({
          file: `${subDir}/public/manifest.json`,
          extractor: extractManifestIconHrefs,
        });
      }
      if (entrySet.has("package.json")) {
        probes.push({ file: `${subDir}/package.json`, extractor: extractPackageJsonIconHrefs });
      }
      if (entrySet.has("src-tauri")) {
        probes.push({
          file: `${subDir}/src-tauri/tauri.conf.json`,
          extractor: extractTauriConfigIconHrefs,
        });
      }

      for (const probe of probes) {
        if (budget.fsOpsRemaining <= 0) return null;
        const found = yield* findIconFromSource(
          projectCwd,
          probe.file,
          probe.extractor,
          budget,
          rootEntriesLower,
        );
        if (found) return found;
      }
      return null;
    },
  );

  const shallowScanForIcons = Effect.fn("ProjectFaviconResolver.shallowScanForIcons")(function* (
    projectCwd: string,
    scanRoots: ReadonlyArray<string>,
    budget: ScanBudget,
    rootEntriesLower: ReadonlySet<string> | null,
  ): Effect.fn.Return<string | null, ProjectFaviconResolutionError> {
    interface ShallowMatch {
      readonly matchRank: number;
      readonly extRank: number;
      readonly depth: number;
      readonly relativePath: string;
    }

    const matches: Array<ShallowMatch> = [];

    const walk: (relDir: string, depth: number) => Effect.Effect<void> = Effect.fn(
      "ProjectFaviconResolver.walkShallowDir",
    )(function* (relDir: string, depth: number) {
      if (depth > MAX_SHALLOW_SCAN_DEPTH || budget.fsOpsRemaining <= 0) return;
      const resolved = yield* workspacePaths
        .resolveRelativePathWithinRoot({
          workspaceRoot: projectCwd,
          relativePath: relDir,
        })
        .pipe(Effect.option);
      if (Option.isNone(resolved)) return;

      const entries = yield* readDirectorySafe(resolved.value.absolutePath, budget);
      if (entries === null) return;

      const childDirs: Array<string> = [];
      const limitedEntries = entries.slice(0, MAX_DIR_ENTRIES_PER_SCAN);

      const inDedicatedBrandDir = SHALLOW_BRAND_DIR_SEGMENT_RE.test(toPosixPath(relDir));

      for (const entry of limitedEntries) {
        const lowerName = entry.toLowerCase();
        if (EXCLUDED_SCAN_DIRS.has(lowerName)) continue;

        const ext = lowerExtension(entry);
        const extRank = ICON_EXTENSION_RANK[ext];
        const childRel = `${relDir}/${entry}`;

        if (extRank !== undefined) {
          const base = baseNameWithoutExtension(entry);
          const basenameMatched = SHALLOW_ICON_BASENAME_RE.test(base);
          if (
            (basenameMatched || inDedicatedBrandDir) &&
            !SHALLOW_EXCLUDED_BASENAME_RE.test(base)
          ) {
            matches.push({
              matchRank: basenameMatched ? 0 : 1,
              extRank,
              depth,
              relativePath: toPosixPath(childRel),
            });
          }
          continue;
        }

        if (depth < MAX_SHALLOW_SCAN_DEPTH && !LIKELY_FILE_EXTENSION_RE.test(entry)) {
          if (!consumeFsOp(budget)) break;
          const childAbs = path.join(resolved.value.absolutePath, entry);
          const stat = yield* fileSystem.stat(childAbs).pipe(Effect.option);
          if (Option.isSome(stat) && stat.value.type === "Directory") {
            childDirs.push(childRel);
          }
        }
      }

      for (const childDir of childDirs) {
        if (budget.fsOpsRemaining <= 0 || budget.readdirsRemaining <= 0) break;
        yield* walk(childDir, depth + 1);
      }
    });

    for (const rootDir of scanRoots) {
      if (budget.fsOpsRemaining <= 0 || budget.readdirsRemaining <= 0) break;
      if (rootEntriesLower !== null && !rootEntriesLower.has(topLevelSegmentLower(rootDir))) {
        continue;
      }
      yield* walk(rootDir, 0);
    }

    if (matches.length === 0) return null;

    matches.sort(
      (a, b) =>
        a.matchRank - b.matchRank ||
        a.extRank - b.extRank ||
        a.depth - b.depth ||
        a.relativePath.localeCompare(b.relativePath),
    );

    for (const match of matches) {
      const verified = yield* findExistingFile(
        projectCwd,
        [match.relativePath],
        "workspace",
        budget,
        rootEntriesLower,
      );
      if (verified) return verified;
    }
    return null;
  });

  const resolvePathUncached = Effect.fn("ProjectFaviconResolver.resolvePathUncached")(function* (
    cwd: string,
    faviconPath?: string,
  ): Effect.fn.Return<string | null, ProjectFaviconResolutionError> {
    const projectCwd = yield* workspacePaths.normalizeWorkspaceRoot(cwd).pipe(
      Effect.mapError(
        (cause) =>
          new ProjectFaviconResolutionError({
            operation: "normalize-workspace",
            workspaceRoot: cwd,
            cause,
          }),
      ),
    );

    const budget = createScanBudget();

    // L1: Explicit configuration (project setting override -> prismux.json / t3.json iconPath).
    if (faviconPath !== undefined) {
      const existing = yield* findExistingFile(projectCwd, [faviconPath], "filesystem", budget);
      if (existing) {
        return existing;
      }
    }

    const projectFile = yield* projectFileLoader.load(projectCwd);
    if (Option.isSome(projectFile) && projectFile.value.iconPath !== undefined) {
      const existing = yield* findExistingFile(
        projectCwd,
        [projectFile.value.iconPath],
        "workspace",
        budget,
      );
      if (existing) {
        return existing;
      }
    }

    // Single top-level readdir lets L2-L5 skip absent roots with 0 stat syscalls.
    const rootEntries = yield* readDirectorySafe(projectCwd, budget);
    const rootEntriesLower: ReadonlySet<string> | null =
      rootEntries === null ? null : new Set(rootEntries.map((entry) => entry.toLowerCase()));

    // L2: Extended root and common framework/desktop candidates (filtered by existing top-level entries).
    const filteredL2Candidates =
      rootEntriesLower === null
        ? FAVICON_CANDIDATES
        : FAVICON_CANDIDATES.filter((candidate) =>
            rootEntriesLower.has(topLevelSegmentLower(candidate)),
          );
    const wellKnown = yield* firstInOrder(filteredL2Candidates, (candidate) =>
      findExistingFile(projectCwd, [candidate], "workspace", budget, rootEntriesLower),
    );
    if (wellKnown) {
      return wellKnown;
    }

    // L3: Enhanced HTML, manifest, package.json, and tauri.conf.json parsing (root + monorepo subdirs).
    const filteredRootHtmlSources =
      rootEntriesLower === null
        ? ROOT_HTML_AND_ROUTE_SOURCE_FILES
        : ROOT_HTML_AND_ROUTE_SOURCE_FILES.filter((sourceFile) =>
            rootEntriesLower.has(topLevelSegmentLower(sourceFile)),
          );
    const rootHtmlDeclared = yield* firstInOrder(filteredRootHtmlSources, (sourceFile) =>
      findIconFromSource(projectCwd, sourceFile, extractIconHrefs, budget, rootEntriesLower),
    );
    if (rootHtmlDeclared) {
      return rootHtmlDeclared;
    }

    const rootMetadataProbes: Array<{
      readonly file: string;
      readonly extractor: (text: string) => ReadonlyArray<string>;
    }> = [
      ...ROOT_MANIFEST_FILES.map((file) => ({ file, extractor: extractManifestIconHrefs })),
      { file: "package.json", extractor: extractPackageJsonIconHrefs },
      { file: "src-tauri/tauri.conf.json", extractor: extractTauriConfigIconHrefs },
    ];
    for (const probe of rootMetadataProbes) {
      if (budget.fsOpsRemaining <= 0) break;
      const found = yield* findIconFromSource(
        projectCwd,
        probe.file,
        probe.extractor,
        budget,
        rootEntriesLower,
      );
      if (found) return found;
    }

    const appsSubdirs = yield* discoverMonorepoChildren(
      projectCwd,
      MONOREPO_GROUP_DIRS[0],
      budget,
      rootEntriesLower,
    );
    const packagesSubdirs = yield* discoverMonorepoChildren(
      projectCwd,
      MONOREPO_GROUP_DIRS[1],
      budget,
      rootEntriesLower,
    );
    const fixedSubdirs = MONOREPO_FIXED_SUBDIRS.filter(
      (dir) => rootEntriesLower === null || rootEntriesLower.has(dir),
    );

    const monorepoSubdirs = [...appsSubdirs, ...packagesSubdirs, ...fixedSubdirs];
    for (const subDir of monorepoSubdirs) {
      if (budget.fsOpsRemaining <= 0) break;
      const found = yield* probeMonorepoSubdirSources(projectCwd, subDir, budget, rootEntriesLower);
      if (found) return found;
    }

    // L4: Bounded shallow directory scan (depth <= 2, strictly excluding heavy/build/vendor dirs).
    const shallowScanRoots: Array<string> = [
      ...SHALLOW_SCAN_ROOT_DIRS,
      ...appsSubdirs.flatMap((appDir) => APPS_SHALLOW_SUBDIRS.map((sub) => `${appDir}/${sub}`)),
    ];
    const shallowFound = yield* shallowScanForIcons(
      projectCwd,
      shallowScanRoots,
      budget,
      rootEntriesLower,
    );
    if (shallowFound) {
      return shallowFound;
    }

    // L5: README.md local logo fallback (first 16 KB, strictly local & sandbox-verified).
    const readmeCandidate =
      rootEntries !== null
        ? (rootEntries.find((entry) => entry.toLowerCase() === "readme.md") ?? null)
        : "README.md";
    if (readmeCandidate !== null) {
      const readmeIcon = yield* findIconFromSource(
        projectCwd,
        readmeCandidate,
        extractReadmeLocalImageHrefs,
        budget,
        rootEntriesLower,
        README_SCAN_BYTES,
      );
      if (readmeIcon) {
        return readmeIcon;
      }
    }

    // Post-repo fallbacks (Flutter web/favicon.png -> untracked local .idea/icon.svg).
    return yield* findExistingFile(
      projectCwd,
      FALLBACK_FAVICON_CANDIDATES,
      "workspace",
      budget,
      rootEntriesLower,
    );
  });

  const faviconCache = yield* Cache.makeWith<string, string | null, ProjectFaviconResolutionError>(
    (key) => {
      const { cwd, faviconPath } = parseFaviconCacheKey(key);
      return resolvePathUncached(cwd, faviconPath);
    },
    {
      capacity: FAVICON_CACHE_CAPACITY,
      timeToLive: Exit.match({
        onSuccess: (value: string | null) =>
          value === null ? FAVICON_NEGATIVE_CACHE_TTL : FAVICON_POSITIVE_CACHE_TTL,
        onFailure: (cause) =>
          Option.exists(Cause.findErrorOption(cause), isMissingWorkspaceRoot)
            ? FAVICON_NEGATIVE_CACHE_TTL
            : Duration.zero,
      }),
    },
  );

  const resolvePath: ProjectFaviconResolver["Service"]["resolvePath"] = Effect.fn(
    "ProjectFaviconResolver.resolvePath",
  )(function* (cwd, faviconPath) {
    const key = faviconCacheKey(cwd, faviconPath);
    const cached = yield* Cache.get(faviconCache, key);
    if (cached === null) {
      return null;
    }

    const stats = yield* optionOnNotFound(fileSystem.stat(cached)).pipe(
      Effect.mapError(
        (cause) =>
          new ProjectFaviconResolutionError({
            operation: "stat-candidate",
            workspaceRoot: cwd,
            absolutePath: cached,
            cause,
          }),
      ),
    );
    if (Option.isSome(stats) && stats.value.type === "File") {
      return cached;
    }

    yield* Cache.invalidate(faviconCache, key);
    return yield* Cache.get(faviconCache, key);
  });

  const invalidate: ProjectFaviconResolver["Service"]["invalidate"] = (cwd) => {
    const normalizedTarget = path.resolve(cwd);
    return Cache.keys(faviconCache).pipe(
      Effect.flatMap((keys) =>
        Effect.forEach(
          Array.from(keys).filter((key) => {
            const entryCwd = parseFaviconCacheKey(key).cwd;
            return entryCwd === cwd || path.resolve(entryCwd) === normalizedTarget;
          }),
          (key) => Cache.invalidate(faviconCache, key),
          { discard: true },
        ),
      ),
    );
  };

  return ProjectFaviconResolver.of({ resolvePath, invalidate });
});

export const layer = Layer.effect(ProjectFaviconResolver, make);
