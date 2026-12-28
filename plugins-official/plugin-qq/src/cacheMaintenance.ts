import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import * as NodeOS from "node:os";

const hour = 3600000;
interface CacheEntry {
  paths: string[];
  modified: number;
  accessed: number;
  bytes: number;
}

async function sweep(
  dir: string,
  kind: "media" | "avatar" | "voice",
  ttl: number,
  limit: number,
  now: number,
): Promise<void> {
  const entries = new Map<string, CacheEntry>();

  async function collect(folder: string): Promise<void> {
    if (!(await NodeFSP.lstat(folder).catch(() => null))?.isDirectory()) return;
    for (const name of await NodeFSP.readdir(folder).catch(() => [])) {
      const path = NodePath.join(folder, name);
      const stat = await NodeFSP.lstat(path).catch(() => null);
      if (!stat) continue;
      if (stat.isDirectory() && kind === "media" && name === "keyframes") {
        await collect(path);
        continue;
      }
      if (!stat.isFile() || (name.startsWith(".tmp-") && now - stat.mtimeMs < hour)) continue;
      // 同一头像的图片与元数据按一项淘汰。
      const key = kind === "avatar" ? path.replace(/\.(?:bin|meta\.json)$/, "") : path;
      const item = entries.get(key) ?? { paths: [], modified: 0, accessed: 0, bytes: 0 };
      item.paths.push(path);
      item.bytes += stat.size;
      item.modified = Math.max(item.modified, stat.mtimeMs);
      item.accessed = Math.max(item.accessed, stat.atimeMs, stat.mtimeMs);
      entries.set(key, item);
    }
  }
  await collect(dir);
  let used = 0;
  for (const item of [...entries.values()].sort(
    (a, b) => b.accessed - a.accessed || b.modified - a.modified,
  )) {
    const size = kind === "avatar" ? 1 : item.bytes;
    if (now - item.modified <= ttl && used + size <= limit) {
      used += size;
      continue;
    }
    for (const path of item.paths) {
      // 扫描后可能已有新的下载替换同名文件。
      const stat = await NodeFSP.lstat(path).catch(() => null);
      if (stat?.isFile() && stat.mtimeMs <= item.modified)
        await NodeFSP.unlink(path).catch(() => undefined);
    }
  }
}
export async function maintainQqCaches(
  dataDir?: string,
  options: { now?: number; tempDir?: string; maxMediaBytes?: number; maxAvatars?: number } = {},
): Promise<void> {
  const now = options.now ?? Date.now();
  await sweep(
    NodePath.join(options.tempDir ?? NodeOS.tmpdir(), "prismux-qq-voice"),
    "voice",
    2 * hour,
    Infinity,
    now,
  );
  if (!dataDir) return;
  await sweep(
    NodePath.join(dataDir, "inbound-media"),
    "media",
    7 * 24 * hour,
    options.maxMediaBytes ?? 200 * 1024 * 1024,
    now,
  );
  await sweep(
    NodePath.join(dataDir, "avatar-cache"),
    "avatar",
    30 * 24 * hour,
    options.maxAvatars ?? 500,
    now,
  );
}
