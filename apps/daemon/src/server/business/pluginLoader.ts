import * as NodeCrypto from "node:crypto";
import * as NodeFSP from "node:fs/promises";
import * as NodeModule from "node:module";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";
import type { CordisPluginModule } from "@prismux/cordis-kernel";
import {
  PLUGIN_INSTALL_METADATA_FILENAME,
  type InstalledPluginRecord,
  type OfficialPluginCatalogEntry,
  type PrismuxPluginModule,
} from "@prismux/protocol";
import { isPathStrictlyInsideDirAsync, pathExistsAsync } from "@prismux/wallpaper/node";
import {
  OFFICIAL_ATOLL_PACKAGE_NAME,
  OFFICIAL_ATOLL_PLUGIN_ID,
} from "../../plugins/ApprovalBridgePolicy.js";
import { writeFileAtomic } from "../../utils/atomicWrite.js";
import { BusinessRouteError, isPlainRecord } from "./errors.js";

const SYNC_INSTALL_META_FILENAME = PLUGIN_INSTALL_METADATA_FILENAME;
const PLUGIN_ESM_GEN_QUERY_KEY = "pmx_plug_gen";
let pluginEsmCacheBustHookInstalled = false;

export const TRUSTED_PLUGIN_REGISTRY_HOSTS = new Set<string>([
  "registry.npmjs.org",
  "registry.npmmirror.com",
  "cdn.npmmirror.com",
  "npm.pkg.github.com",
]);

export const RESERVED_APPROVAL_PLUGIN_IDS: readonly string[] = [OFFICIAL_ATOLL_PLUGIN_ID];
export const RESERVED_APPROVAL_PACKAGE_NAMES: readonly string[] = [
  OFFICIAL_ATOLL_PACKAGE_NAME,
  "prismux-plugin-atoll",
  "@fish-under-sea/prismux-plugin-atoll",
];

export function stripNpmSpecVersion(rawSpec: string): string {
  const trimmed = rawSpec.trim();
  if (trimmed.startsWith("@")) {
    const slashIdx = trimmed.indexOf("/");
    if (slashIdx === -1) return trimmed.toLowerCase();
    const atIdx = trimmed.indexOf("@", slashIdx + 1);
    return (atIdx === -1 ? trimmed : trimmed.slice(0, atIdx)).toLowerCase();
  }
  const atIdx = trimmed.indexOf("@");
  return (atIdx === -1 ? trimmed : trimmed.slice(0, atIdx)).toLowerCase();
}

export function validateTrustedPluginRegistryUrl(
  rawUrl: unknown,
  fieldName: string,
): string | undefined {
  if (rawUrl === undefined || rawUrl === null) {
    return undefined;
  }
  if (typeof rawUrl !== "string") {
    throw new BusinessRouteError(
      400,
      "INVALID_REGISTRY_URL",
      `${fieldName} 必须是合法的 HTTPS 镜像源 URL 字符串。`,
    );
  }
  const trimmed = rawUrl.trim();
  if (trimmed.length === 0) {
    return undefined;
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new BusinessRouteError(400, "INVALID_REGISTRY_URL", `${fieldName} 格式无效：${trimmed}`);
  }
  if (parsed.protocol !== "https:") {
    throw new BusinessRouteError(
      400,
      "INVALID_REGISTRY_URL",
      `${fieldName} 仅允许使用 HTTPS 协议，禁止明文 HTTP 或其他协议：${trimmed}`,
    );
  }
  if (parsed.username !== "" || parsed.password !== "") {
    throw new BusinessRouteError(
      400,
      "INVALID_REGISTRY_URL",
      `${fieldName} 禁止在 URL 中内嵌凭据。`,
    );
  }
  const host = parsed.hostname.toLowerCase();
  if (!TRUSTED_PLUGIN_REGISTRY_HOSTS.has(host)) {
    throw new BusinessRouteError(
      400,
      "INVALID_REGISTRY_URL",
      `${fieldName} 主机 "${host}" 不在受信任的插件镜像白名单内（仅允许 registry.npmjs.org / registry.npmmirror.com / cdn.npmmirror.com / npm.pkg.github.com）。`,
    );
  }
  return trimmed;
}

export async function resolveDefaultOfficialCatalogPathAsync(
  explicitPath?: string,
): Promise<string | null> {
  if (explicitPath && (await pathExistsAsync(explicitPath))) {
    return NodePath.resolve(explicitPath);
  }
  const envPath = process.env["PRISMUX_CATALOG_PATH"]?.trim();
  if (envPath && (await pathExistsAsync(envPath))) {
    return NodePath.resolve(envPath);
  }

  // Anchor to `apps/daemon/src/server` (or `dist/server`) to preserve packaged catalog lookup depth.
  const serverDir = NodePath.resolve(
    NodePath.dirname(NodeURL.fileURLToPath(import.meta.url)),
    "..",
  );
  const cliRelativeCandidates = [
    NodePath.resolve(serverDir, "catalog", "official.json"),
    NodePath.resolve(serverDir, "..", "catalog", "official.json"),
    NodePath.resolve(serverDir, "..", "..", "catalog", "official.json"),
    NodePath.resolve(process.cwd(), "catalog", "official.json"),
  ];
  for (const candidate of cliRelativeCandidates) {
    if (await pathExistsAsync(candidate)) {
      return candidate;
    }
  }

  const searchRoots = [serverDir, process.cwd()];
  for (const startDir of searchRoots) {
    let cur = NodePath.resolve(startDir);
    for (let depth = 0; depth < 8; depth += 1) {
      const candidate = NodePath.join(cur, "plugins-official", "catalog", "official.json");
      if (await pathExistsAsync(candidate)) {
        return candidate;
      }
      const parent = NodePath.dirname(cur);
      if (parent === cur) {
        break;
      }
      cur = parent;
    }
  }
  return null;
}

export function getOfficialPluginArchiveCandidateFilenames(
  pluginId: string,
  version: string,
): string[] {
  const canonicalName = pluginId.startsWith("prismux-plugin-")
    ? `${pluginId}-${version}.wb-plugin`
    : `prismux-plugin-${pluginId}-${version}.wb-plugin`;
  const legacyName = `${pluginId}-${version}.wb-plugin`;
  return canonicalName === legacyName ? [canonicalName] : [canonicalName, legacyName];
}

export async function findOfficialArchiveInSearchDirsAsync(
  entry: OfficialPluginCatalogEntry,
  searchRoots: readonly string[],
  extraDirs: readonly string[] = [],
): Promise<{ bytes: Buffer; filePath: string } | null> {
  const filenames = getOfficialPluginArchiveCandidateFilenames(entry.id, entry.version);
  const expectedSha = entry.sha256?.trim().toLowerCase() ?? "";
  if (!/^[0-9a-f]{64}$/.test(expectedSha)) {
    return null;
  }

  const candidateDirs: string[] = [];
  for (const dir of extraDirs) {
    if (dir.trim().length > 0) {
      candidateDirs.push(dir);
    }
  }
  for (const root of searchRoots) {
    candidateDirs.push(
      NodePath.join(root, "plugins-official", "dist"),
      NodePath.join(root, ".work", "plugin-dist"),
    );
  }

  for (const dir of candidateDirs) {
    for (const filename of filenames) {
      const candidate = NodePath.join(dir, filename);
      try {
        const bytes = await NodeFSP.readFile(candidate);
        if (bytes.byteLength === 0) {
          continue;
        }
        const actualSha = NodeCrypto.createHash("sha256").update(bytes).digest("hex");
        if (actualSha !== expectedSha) {
          continue;
        }
        return { bytes, filePath: candidate };
      } catch {
        continue;
      }
    }
  }
  return null;
}

export async function updateInstallMetadataEnabledFlagAsync(
  installDir: string,
  enabled: boolean,
): Promise<InstalledPluginRecord | null> {
  const metaPath = NodePath.join(installDir, SYNC_INSTALL_META_FILENAME);
  try {
    const rawText = await NodeFSP.readFile(metaPath, "utf8");
    const parsed = JSON.parse(rawText) as unknown;
    if (!isPlainRecord(parsed)) {
      return null;
    }
    parsed["enabled"] = enabled;
    await writeFileAtomic(metaPath, `${JSON.stringify(parsed, null, 2)}\n`);
    return parsed as unknown as InstalledPluginRecord;
  } catch {
    return null;
  }
}

/**
 * Propagates `?pmx_plug_gen=...` across relative ESM imports inside a plugin tree
 * so in-place hot upgrades reload submodules instead of hitting Node's stale ESM cache.
 */
export function ensurePluginEsmCacheBustHook(): void {
  if (pluginEsmCacheBustHookInstalled) {
    return;
  }
  pluginEsmCacheBustHookInstalled = true;
  if (typeof NodeModule.registerHooks !== "function") {
    return;
  }
  NodeModule.registerHooks({
    resolve(specifier, context, nextResolve) {
      const parentUrl = context.parentURL;
      if (!parentUrl || !parentUrl.includes(`${PLUGIN_ESM_GEN_QUERY_KEY}=`)) {
        return nextResolve(specifier, context);
      }
      if (!specifier.startsWith("./") && !specifier.startsWith("../")) {
        return nextResolve(specifier, context);
      }
      const resolved = nextResolve(specifier, context);
      if (!resolved.url.startsWith("file:")) {
        return resolved;
      }
      try {
        const parentParsed = new URL(parentUrl);
        const gen = parentParsed.searchParams.get(PLUGIN_ESM_GEN_QUERY_KEY);
        if (!gen) {
          return resolved;
        }
        const resolvedParsed = new URL(resolved.url);
        if (!resolvedParsed.searchParams.has(PLUGIN_ESM_GEN_QUERY_KEY)) {
          resolvedParsed.searchParams.set(PLUGIN_ESM_GEN_QUERY_KEY, gen);
          return {
            ...resolved,
            url: resolvedParsed.href,
          };
        }
      } catch {
        // Ignore malformed URLs and keep default Node resolution.
      }
      return resolved;
    },
  });
}

export async function tryLoadDaemonPluginModule(
  pluginsDir: string,
  record: InstalledPluginRecord,
  onError?: (reason: string) => void,
): Promise<PrismuxPluginModule | CordisPluginModule | null> {
  const pluginDir = NodePath.join(pluginsDir, record.manifest.id);
  if (!(await pathExistsAsync(pluginDir))) {
    onError?.(`插件目录不存在：${pluginDir}`);
    return null;
  }
  const pkgJsonPath = NodePath.join(pluginDir, "package.json");
  if (!(await pathExistsAsync(pkgJsonPath))) {
    onError?.(`缺少 package.json：${pkgJsonPath}`);
    return null;
  }
  try {
    const pkg = JSON.parse(await NodeFSP.readFile(pkgJsonPath, "utf8")) as unknown;
    if (!isPlainRecord(pkg)) {
      onError?.("package.json 不是合法 JSON 对象。");
      return null;
    }
    let relEntry: string | null = null;
    if (isPlainRecord(pkg["exports"])) {
      const daemonExp = pkg["exports"]["./daemon"] ?? pkg["exports"]["."];
      if (typeof daemonExp === "string") {
        relEntry = daemonExp;
      } else if (isPlainRecord(daemonExp) && typeof daemonExp["import"] === "string") {
        relEntry = daemonExp["import"];
      }
    }
    if (!relEntry && typeof pkg["main"] === "string") {
      relEntry = pkg["main"];
    }
    if (!relEntry) {
      return null;
    }
    const candidate = NodePath.resolve(pluginDir, relEntry);
    if (
      !(await isPathStrictlyInsideDirAsync(candidate, pluginDir)) ||
      !(await pathExistsAsync(candidate))
    ) {
      onError?.(`插件入口文件不存在或越界：${relEntry}`);
      return null;
    }
    ensurePluginEsmCacheBustHook();
    const cacheTag = `${record.manifest.version}-${record.installedAt || Date.now()}-${NodeCrypto.randomUUID()}`;
    const entryUrl = NodeURL.pathToFileURL(candidate);
    entryUrl.searchParams.set(PLUGIN_ESM_GEN_QUERY_KEY, cacheTag);
    const loaded = (await import(entryUrl.href)) as Record<string, unknown>;
    const modCandidate =
      isPlainRecord(loaded["default"]) && typeof loaded["default"]["apply"] === "function"
        ? loaded["default"]
        : typeof loaded["apply"] === "function"
          ? loaded
          : null;
    if (!modCandidate) {
      onError?.(`插件入口 ${relEntry} 未导出 apply(ctx) 函数。`);
      return null;
    }
    const modManifest = isPlainRecord(modCandidate["manifest"])
      ? modCandidate["manifest"]
      : record.manifest;
    return {
      manifest: modManifest as PrismuxPluginModule["manifest"],
      apply: modCandidate["apply"] as CordisPluginModule["apply"],
    };
  } catch (err) {
    onError?.(`加载插件模块失败：${err instanceof Error ? err.message : String(err)}`);
    return null;
  }
}
