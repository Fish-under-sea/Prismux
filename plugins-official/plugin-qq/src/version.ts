import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeProcess from "node:process";

const FALLBACK_PLUGIN_QQ_VERSION = "0.3.3-rc.2";

export function readBundledPluginManifestVersion(
  fallback: string = FALLBACK_PLUGIN_QQ_VERSION,
): string {
  for (const relativeManifest of ["../plugin.manifest.json", "../package.json"]) {
    try {
      const raw = NodeFS.readFileSync(new URL(relativeManifest, import.meta.url), "utf8");
      const parsed = JSON.parse(raw) as { version?: unknown };
      if (typeof parsed.version === "string" && parsed.version.trim().length > 0) {
        return parsed.version.trim();
      }
    } catch {
      // Try next bundled manifest or fall back to constant version.
    }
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
  const dir = NodePath.dirname(targetPath);
  NodeFS.mkdirSync(dir, { recursive: true });
  const tmpPath = NodePath.join(dir, `.tmp-${NodeProcess.pid}-${NodeCrypto.randomUUID()}.tmp`);
  let fd: number | null = null;
  try {
    fd = NodeFS.openSync(tmpPath, "wx", 0o600);
    NodeFS.writeSync(fd, content, 0, "utf8");
    try {
      NodeFS.fsyncSync(fd);
    } catch {
      // Some virtual filesystems do not support fsync on regular files.
    }
    NodeFS.closeSync(fd);
    fd = null;
    NodeFS.renameSync(tmpPath, targetPath);
  } catch (err) {
    if (fd !== null) {
      try {
        NodeFS.closeSync(fd);
      } catch {
        // Ignore close failure during error cleanup.
      }
    }
    try {
      if (NodeFS.existsSync(tmpPath)) {
        NodeFS.unlinkSync(tmpPath);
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
    if (!NodeFS.existsSync(filePath)) return null;
    const backupPath = `${filePath}.corrupt.${Date.now()}`;
    NodeFS.copyFileSync(filePath, backupPath);
    return backupPath;
  } catch {
    return null;
  }
}
