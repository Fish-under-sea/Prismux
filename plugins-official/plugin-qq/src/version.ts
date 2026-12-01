import { randomUUID } from "node:crypto";
import {
  closeSync,
  copyFileSync,
  existsSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeSync
} from "node:fs";
import { dirname, join } from "node:path";
import process from "node:process";
import { DEFAULT_APP_VERSION } from "@prismux/protocol";

export function readBundledPluginManifestVersion(
  fallback: string = DEFAULT_APP_VERSION
): string {
  try {
    const raw = readFileSync(new URL("../plugin.manifest.json", import.meta.url), "utf8");
    const parsed = JSON.parse(raw) as { version?: unknown };
    if (typeof parsed.version === "string" && parsed.version.trim().length > 0) {
      return parsed.version.trim();
    }
  } catch {
    // Fallback to protocol DEFAULT_APP_VERSION if manifest file is unavailable.
  }
  return fallback;
}

export const PLUGIN_QQ_VERSION: string = readBundledPluginManifestVersion();
export const PLUGIN_QQ_USER_AGENT = `Prismux-Plugin-QQ/${PLUGIN_QQ_VERSION}`;

/**
 * Atomically writes a UTF-8 file via same-directory temp file + fsync + rename
 * so power loss or concurrent crashes never leave a truncated 0-byte config file.
 */
export function writeFileAtomicSync(targetPath: string, content: string): void {
  const dir = dirname(targetPath);
  mkdirSync(dir, { recursive: true });
  const tmpPath = join(dir, `.tmp-${process.pid}-${randomUUID()}.tmp`);
  let fd: number | null = null;
  try {
    fd = openSync(tmpPath, "wx", 0o600);
    writeSync(fd, content, 0, "utf8");
    try {
      fsyncSync(fd);
    } catch {
      // Some virtual filesystems do not support fsync on regular files.
    }
    closeSync(fd);
    fd = null;
    renameSync(tmpPath, targetPath);
  } catch (err) {
    if (fd !== null) {
      try {
        closeSync(fd);
      } catch {
        // Ignore close failure during error cleanup.
      }
    }
    try {
      if (existsSync(tmpPath)) {
        unlinkSync(tmpPath);
      }
    } catch {
      // Ignore temp cleanup error.
    }
    throw err;
  }
}

/**
 * Preserves a diagnostic `.corrupt.<timestamp>` copy before recovering from malformed JSON.
 */
export function backupCorruptConfigFileSync(filePath: string): string | null {
  try {
    if (!existsSync(filePath)) return null;
    const backupPath = `${filePath}.corrupt.${Date.now()}`;
    copyFileSync(filePath, backupPath);
    return backupPath;
  } catch {
    return null;
  }
}
