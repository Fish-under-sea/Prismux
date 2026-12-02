import {
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  statSync
} from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";

export const PLUGIN_DATA_DIR_NAME = "plugin-data" as const;

const SAFE_PLUGIN_ID_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9._-]*$/;

/**
 * Top-level entries belonging to the installed plugin package bundle itself.
 * These are replaced atomically on every upgrade and MUST NOT be copied into
 * the persistent user data directory (`~/.prismux/plugin-data/<pluginId>`).
 */
const PLUGIN_PACKAGE_OWNED_NAMES = new Set<string>([
  "package.json",
  "package-lock.json",
  "pnpm-lock.yaml",
  "yarn.lock",
  "manifest.json",
  ".prismux-install.json",
  "dist",
  "src",
  "lib",
  "build",
  "node_modules",
  "assets",
  "docs",
  "scripts",
  "test",
  "tests",
  "__tests__",
  "readme.md",
  "readme.en.md",
  "license",
  "license.md",
  "changelog.md",
  "third_party_notices.md",
  "tsconfig.json",
  ".npmignore",
  ".gitignore",
  ".git"
]);

export interface ResolvePluginDataDirOptions {
  readonly pluginDataRoot?: string | undefined;
  readonly installPath?: string | undefined;
}

export interface MigrateLegacyPluginDataOptions {
  readonly pluginId: string;
  readonly targetDataDir: string;
  readonly installPath?: string | undefined;
  readonly snapshotsRoot?: string | undefined;
}

export interface LegacyPluginDataMigrationResult {
  readonly migratedFiles: readonly string[];
  readonly sourcesChecked: readonly string[];
}

function assertSafePluginIdSegment(pluginId: string): string {
  const trimmed = pluginId.trim();
  if (
    trimmed.length === 0 ||
    !SAFE_PLUGIN_ID_PATTERN.test(trimmed) ||
    trimmed.includes("..")
  ) {
    throw new Error(`Invalid plugin id for data directory resolution: "${pluginId}".`);
  }
  return trimmed;
}

function isWithinParentDir(parentDir: string, candidatePath: string): boolean {
  const rel = relative(resolve(parentDir), resolve(candidatePath));
  return rel !== "" && !rel.startsWith("..") && !isAbsolute(rel);
}

/**
 * Derives the persistent plugin-data root directory from a `pluginsDir`.
 * - For `<dataDir>/plugins`, returns `<dataDir>/plugin-data` (sibling to `plugins`).
 * - For standalone/custom directories (e.g. unit test temp roots), returns `<pluginsDir>/.plugin-data`
 *   so data never escapes outside the caller's temporary workspace root.
 */
export function derivePluginDataRootFromPluginsDir(pluginsDir: string): string {
  const resolvedPluginsDir = resolve(pluginsDir);
  if (basename(resolvedPluginsDir).toLowerCase() === "plugins") {
    return resolve(dirname(resolvedPluginsDir), PLUGIN_DATA_DIR_NAME);
  }
  return resolve(resolvedPluginsDir, `.${PLUGIN_DATA_DIR_NAME}`);
}

/**
 * Resolves the persistent per-plugin data directory (`~/.prismux/plugin-data/<pluginId>`),
 * physically decoupled from the atomically-replaced package code directory (`~/.prismux/plugins/<pluginId>`).
 */
export function resolvePluginDataDir(
  pluginId: string,
  options: ResolvePluginDataDirOptions
): string | undefined {
  const safeId = assertSafePluginIdSegment(pluginId);

  if (options.pluginDataRoot && options.pluginDataRoot.trim().length > 0) {
    const root = resolve(options.pluginDataRoot);
    const target = resolve(root, safeId);
    const rel = relative(root, target);
    if (rel.startsWith("..") || isAbsolute(rel) || rel === "" || rel.includes(sep)) {
      throw new Error(`Unsafe plugin data path resolved for "${safeId}": "${target}".`);
    }
    return target;
  }

  if (options.installPath && options.installPath.trim().length > 0) {
    const resolvedInstall = resolve(options.installPath);
    const parentPluginsDir = dirname(resolvedInstall);
    const derivedRoot = derivePluginDataRootFromPluginsDir(parentPluginsDir);
    return resolve(derivedRoot, safeId);
  }

  return undefined;
}

function isPackageOwnedTopLevelEntry(entryName: string): boolean {
  const lower = entryName.toLowerCase();
  if (PLUGIN_PACKAGE_OWNED_NAMES.has(lower)) {
    return true;
  }
  if (lower.endsWith(".wb-plugin") || lower.startsWith(".tmp-") || lower.startsWith(".backup-")) {
    return true;
  }
  return false;
}

/**
 * Recursively copies missing files from `srcPath` into `destPath` without ever overwriting
 * existing files in `destPath`. Skips symlinks to prevent directory traversal outside the plugin.
 */
function copyMissingTree(
  srcPath: string,
  destPath: string,
  relPrefix: string,
  migratedFiles: string[]
): void {
  let stat;
  try {
    stat = lstatSync(srcPath);
  } catch {
    return;
  }
  if (stat.isSymbolicLink()) {
    return;
  }

  if (stat.isDirectory()) {
    let children;
    try {
      children = readdirSync(srcPath, { withFileTypes: true });
    } catch {
      return;
    }
    for (const child of children) {
      if (child.name.startsWith(".tmp-")) {
        continue;
      }
      const childRel = relPrefix ? `${relPrefix}/${child.name}` : child.name;
      copyMissingTree(
        join(srcPath, child.name),
        join(destPath, child.name),
        childRel,
        migratedFiles
      );
    }
    return;
  }

  if (!stat.isFile()) {
    return;
  }

  if (existsSync(destPath)) {
    return;
  }

  mkdirSync(dirname(destPath), { recursive: true });
  copyFileSync(srcPath, destPath);
  migratedFiles.push(relPrefix);
}

function listSnapshotsNewestFirst(snapshotsRoot: string): string[] {
  if (!existsSync(snapshotsRoot)) {
    return [];
  }
  try {
    return readdirSync(snapshotsRoot, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => {
        const dir = join(snapshotsRoot, entry.name);
        let mtimeMs = 0;
        try {
          mtimeMs = statSync(dir).mtimeMs;
        } catch {
          mtimeMs = 0;
        }
        return { dir, mtimeMs };
      })
      .sort((a, b) => b.mtimeMs - a.mtimeMs)
      .map((item) => item.dir);
  } catch {
    return [];
  }
}

/**
 * Idempotently migrates legacy plugin user data stored inside an old `installPath`
 * (or previous upgrade snapshots under `.snapshots/<pluginId>/*`) into the persistent
 * `targetDataDir` (`~/.prismux/plugin-data/<pluginId>`).
 *
 * Guarantees:
 * - Never overwrites files that already exist in `targetDataDir`.
 * - Never copies package-owned code/metadata (`dist/`, `package.json`, `.prismux-install.json`, etc.).
 * - Never mutates or deletes the source directories.
 */
export function migrateLegacyPluginDataDir(
  options: MigrateLegacyPluginDataOptions
): LegacyPluginDataMigrationResult {
  const safeId = assertSafePluginIdSegment(options.pluginId);
  const resolvedTarget = resolve(options.targetDataDir);
  const candidateSources: string[] = [];

  if (options.installPath && options.installPath.trim().length > 0) {
    const resolvedInstall = resolve(options.installPath);
    if (resolvedInstall !== resolvedTarget && existsSync(resolvedInstall)) {
      candidateSources.push(resolvedInstall);
    }
  }

  const inferredSnapshotsRoot =
    options.snapshotsRoot && options.snapshotsRoot.trim().length > 0
      ? resolve(options.snapshotsRoot)
      : options.installPath && options.installPath.trim().length > 0
        ? resolve(dirname(resolve(options.installPath)), ".snapshots", safeId)
        : undefined;

  if (inferredSnapshotsRoot) {
    for (const snapDir of listSnapshotsNewestFirst(inferredSnapshotsRoot)) {
      if (snapDir !== resolvedTarget) {
        candidateSources.push(snapDir);
      }
    }
  }

  const migratedFiles: string[] = [];
  const sourcesChecked: string[] = [];

  for (const sourceDir of candidateSources) {
    sourcesChecked.push(sourceDir);
    let entries;
    try {
      entries = readdirSync(sourceDir, { withFileTypes: true });
    } catch {
      continue;
    }

    for (const entry of entries) {
      if (isPackageOwnedTopLevelEntry(entry.name)) {
        continue;
      }
      const srcEntry = join(sourceDir, entry.name);
      const destEntry = join(resolvedTarget, entry.name);
      if (!isWithinParentDir(resolvedTarget, destEntry)) {
        continue;
      }
      try {
        copyMissingTree(srcEntry, destEntry, entry.name, migratedFiles);
      } catch {
        // Best-effort migration should never abort plugin mount or upgrade.
      }
    }
  }

  return {
    migratedFiles,
    sourcesChecked
  };
}
