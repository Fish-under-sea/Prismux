import { statSync } from "node:fs";
import { join } from "node:path";
import type { PortableModeResolution } from "./types.js";

export interface ResolvePortableDataDirInput {
  executableDir: string;
  defaultDataDir: string;
}

export interface SyncVaultPaths {
  isPortable: boolean;
  dataDir: string;
  assetsDir: string;
  pluginsDir: string;
  pluginDataDir: string;
  dbPath: string;
  cacheDir: string;
  logsDir: string;
  configDir: string;
  credentialsDir: string;
  backupsDir: string;
  syncStatePath: string;
}

/**
 * Detects Magpie-style Portable Mode: if `<executableDir>/data` exists and is a directory,
 * all databases, caches, logs, configs, and credentials converge inside it.
 */
export function resolvePortableDataDir(input: ResolvePortableDataDirInput): PortableModeResolution {
  const candidate = join(input.executableDir, "data");
  try {
    const stat = statSync(candidate);
    if (stat.isDirectory()) {
      return {
        isPortable: true,
        dataDir: candidate,
      };
    }
  } catch {
    // Missing or inaccessible `data` directory falls back to standard user dataDir.
  }

  return {
    isPortable: false,
    dataDir: input.defaultDataDir,
  };
}

/**
 * Resolves all vault storage paths from a portable/standard mode resolution.
 * In portable mode, 100% of returned paths reside inside `<executableDir>/data/`.
 */
export function resolveVaultPaths(resolution: PortableModeResolution): SyncVaultPaths {
  return { isPortable: resolution.isPortable, ...resolvePrismuxDataLayout(resolution.dataDir) };
}
export function resolvePrismuxDataLayout(dataDir: string): Omit<SyncVaultPaths, "isPortable"> {
  return {
    dataDir,
    dbPath: join(dataDir, "data", "memory.db"),
    cacheDir: join(dataDir, "caches"),
    configDir: join(dataDir, "config"),
    logsDir: join(dataDir, "logs"),
    credentialsDir: join(dataDir, "credentials"),
    assetsDir: join(dataDir, "assets"),
    pluginsDir: join(dataDir, "plugins"),
    pluginDataDir: join(dataDir, "plugin-data"),
    backupsDir: join(dataDir, "backups"),
    syncStatePath: join(dataDir, "sync-state.json"),
  };
}
