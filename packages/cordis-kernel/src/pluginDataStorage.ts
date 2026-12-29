import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import { isSafePluginId } from "./runtime/hookIsolation.js";
import { containsPath } from "./runtime/paths.js";

export const PLUGIN_DATA_DIR_NAME = "plugin-data" as const;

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
  "plugin.manifest.json",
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
  ".git",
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
  const trimmed = typeof pluginId === "string" ? pluginId.trim() : "";
  if (!isSafePluginId(trimmed)) {
    throw new Error(`Invalid plugin id for data directory resolution: "${pluginId}".`);
  }
  return trimmed;
}

function isWithinParentDir(parentDir: string, candidatePath: string): boolean {
  return containsPath(NodePath.resolve(parentDir), NodePath.resolve(candidatePath), false);
}

/**
 * Derives the persistent plugin-data root directory from a `pluginsDir`.
 * - For `<dataDir>/plugins`, returns `<dataDir>/plugin-data` (sibling to `plugins`).
 * - For standalone/custom directories (e.g. unit test temp roots), returns `<pluginsDir>/.plugin-data`
 *   so data never escapes outside the caller's temporary workspace root.
 */
export function derivePluginDataRootFromPluginsDir(pluginsDir: string): string {
  const resolvedPluginsDir = NodePath.resolve(pluginsDir);
  if (NodePath.basename(resolvedPluginsDir).toLowerCase() === "plugins") {
    return NodePath.resolve(NodePath.dirname(resolvedPluginsDir), PLUGIN_DATA_DIR_NAME);
  }
  return NodePath.resolve(resolvedPluginsDir, `.${PLUGIN_DATA_DIR_NAME}`);
}

/**
 * Resolves the persistent per-plugin data directory (`~/.prismux/plugin-data/<pluginId>`),
 * physically decoupled from the atomically-replaced package code directory (`~/.prismux/plugins/<pluginId>`).
 */
export function resolvePluginDataDir(
  pluginId: string,
  options: ResolvePluginDataDirOptions,
): string | undefined {
  const safeId = assertSafePluginIdSegment(pluginId);

  if (options.pluginDataRoot && options.pluginDataRoot.trim().length > 0) {
    const root = NodePath.resolve(options.pluginDataRoot);
    const target = NodePath.resolve(root, safeId);
    const rel = NodePath.relative(root, target);
    if (
      rel.startsWith("..") ||
      NodePath.isAbsolute(rel) ||
      rel === "" ||
      rel.includes(NodePath.sep)
    ) {
      throw new Error(`Unsafe plugin data path resolved for "${safeId}": "${target}".`);
    }
    return target;
  }

  if (options.installPath && options.installPath.trim().length > 0) {
    const resolvedInstall = NodePath.resolve(options.installPath);
    const parentPluginsDir = NodePath.dirname(resolvedInstall);
    const derivedRoot = derivePluginDataRootFromPluginsDir(parentPluginsDir);
    return NodePath.resolve(derivedRoot, safeId);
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
  migratedFiles: string[],
  sourceRealRoot: string,
): void {
  let stat;
  try {
    stat = NodeFS.lstatSync(srcPath);
  } catch {
    return;
  }
  if (
    stat.isSymbolicLink() ||
    NodeFS.lstatSync(destPath, { throwIfNoEntry: false })?.isSymbolicLink()
  ) {
    return;
  }
  try {
    const srcReal = NodeFS.realpathSync(srcPath);
    if (!containsPath(sourceRealRoot, srcReal, true)) {
      return;
    }
  } catch {
    return;
  }

  if (stat.isDirectory()) {
    let children;
    try {
      children = NodeFS.readdirSync(srcPath, { withFileTypes: true });
    } catch {
      return;
    }
    for (const child of children) {
      if (child.name.startsWith(".tmp-")) {
        continue;
      }
      const childRel = relPrefix ? `${relPrefix}/${child.name}` : child.name;
      copyMissingTree(
        NodePath.join(srcPath, child.name),
        NodePath.join(destPath, child.name),
        childRel,
        migratedFiles,
        sourceRealRoot,
      );
    }
    return;
  }

  if (!stat.isFile()) {
    return;
  }

  if (NodeFS.existsSync(destPath)) {
    return;
  }

  NodeFS.mkdirSync(NodePath.dirname(destPath), { recursive: true });
  NodeFS.copyFileSync(srcPath, destPath, NodeFS.constants.COPYFILE_EXCL);
  migratedFiles.push(relPrefix);
}

function listSnapshotsNewestFirst(snapshotsRoot: string): string[] {
  if (!NodeFS.existsSync(snapshotsRoot)) {
    return [];
  }
  try {
    return NodeFS.readdirSync(snapshotsRoot, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => {
        const dir = NodePath.join(snapshotsRoot, entry.name);
        let mtimeMs = 0;
        try {
          mtimeMs = NodeFS.statSync(dir).mtimeMs;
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

/** 从旧安装目录和快照补齐用户数据。跳过插件代码与元数据，保留已有文件和源目录。 */
export function migrateLegacyPluginDataDir(
  options: MigrateLegacyPluginDataOptions,
): LegacyPluginDataMigrationResult {
  const safeId = assertSafePluginIdSegment(options.pluginId);
  const resolvedTarget = NodePath.resolve(options.targetDataDir);
  if (NodeFS.lstatSync(resolvedTarget, { throwIfNoEntry: false })?.isSymbolicLink()) {
    return { migratedFiles: [], sourcesChecked: [] };
  }
  const candidateSources: string[] = [];

  if (options.installPath && options.installPath.trim().length > 0) {
    const resolvedInstall = NodePath.resolve(options.installPath);
    if (resolvedInstall !== resolvedTarget && NodeFS.existsSync(resolvedInstall)) {
      candidateSources.push(resolvedInstall);
    }
  }

  const inferredSnapshotsRoot =
    options.snapshotsRoot && options.snapshotsRoot.trim().length > 0
      ? NodePath.resolve(options.snapshotsRoot)
      : options.installPath && options.installPath.trim().length > 0
        ? NodePath.resolve(
            NodePath.dirname(NodePath.resolve(options.installPath)),
            ".snapshots",
            safeId,
          )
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
    let sourceRealRoot: string;
    try {
      if (!NodeFS.lstatSync(sourceDir).isDirectory()) continue;
      sourceRealRoot = NodeFS.realpathSync(sourceDir);
      entries = NodeFS.readdirSync(sourceDir, { withFileTypes: true });
    } catch {
      continue;
    }

    for (const entry of entries) {
      if (isPackageOwnedTopLevelEntry(entry.name)) {
        continue;
      }
      const srcEntry = NodePath.join(sourceDir, entry.name);
      const destEntry = NodePath.join(resolvedTarget, entry.name);
      if (!isWithinParentDir(resolvedTarget, destEntry)) {
        continue;
      }
      try {
        copyMissingTree(srcEntry, destEntry, entry.name, migratedFiles, sourceRealRoot);
      } catch {
        // Best-effort migration should never abort plugin mount or upgrade.
      }
    }
  }

  return {
    migratedFiles,
    sourcesChecked,
  };
}
