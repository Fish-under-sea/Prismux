import * as NodeOS from "node:os";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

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

export function writeFileAtomicSync(targetPath: string, content: string | Uint8Array): void {
  const dir = NodePath.dirname(targetPath);
  NodeFS.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const temp = NodePath.join(dir, `.tmp-${NodeCrypto.randomUUID()}.tmp`);
  const fd = NodeFS.openSync(temp, "wx", 0o600);
  let published = false;
  try {
    try {
      NodeFS.writeFileSync(fd, content);
      NodeFS.fsyncSync(fd);
    } finally {
      NodeFS.closeSync(fd);
    }
    for (let attempt = 0; ; attempt++) {
      try {
        NodeFS.renameSync(temp, targetPath);
        published = true;
        break;
      } catch (error) {
        if (
          NodeOS.platform() !== "win32" ||
          attempt >= 5 ||
          !["EBUSY", "EPERM", "EACCES"].includes((error as NodeJS.ErrnoException).code ?? "")
        )
          throw error;
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10 * 2 ** attempt);
      }
    }
  } finally {
    if (!published) NodeFS.rmSync(temp, { force: true });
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
