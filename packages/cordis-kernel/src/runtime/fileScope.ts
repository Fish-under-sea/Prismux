import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";
import * as NodeWorkerThreads from "node:worker_threads";
import type { WorkerStart } from "./messages.js";
import { containsPath } from "./paths.js";

// 这些模块在载入社区代码前初始化。权限和根目录取自启动快照，与交给插件的可变对象脱离。
const { context, entry }: WorkerStart = NodeWorkerThreads.workerData;
const dataDir = context.dataDir;
const canRead = context.manifest.permissions.includes("fs:read");
const canWrite = context.manifest.permissions.includes("fs:write");
const { relative, resolve, sep, join } = NodePath;
const { lstatSync } = NodeFS;

type Access = "read" | "write" | "rename" | "copy" | "mkdir";

function checkPath(input: unknown, write: boolean, allowRoot = false): string {
  if (write ? !canWrite : !canRead) throw new Error("插件缺少文件读写权限");
  const value = input instanceof NodeURL.URL ? NodeURL.fileURLToPath(input) : input;
  if (
    typeof value !== "string" ||
    !value ||
    value.includes("\0") ||
    value.startsWith("\\\\?\\") ||
    value.startsWith("\\\\.\\") ||
    value.startsWith("\\\\")
  ) {
    throw new Error("插件文件操作需要明确的文件路径");
  }
  const path = resolve(value);
  const root =
    dataDir && containsPath(dataDir, path, true)
      ? dataDir
      : !write && containsPath(entry.root, path, true)
        ? entry.root
        : undefined;
  if (!root || (write && !allowRoot && relative(root, path) === "")) {
    throw new Error("文件路径越过插件授权目录");
  }
  // 新建文件可能尚不存在，逐段拒绝符号链接、联接和硬链接，不能只检查最终路径。
  let current = root;
  for (const part of ["", ...relative(root, path).split(sep)]) {
    if (part.includes(":")) throw new Error("插件文件路径无效");
    current = join(current, part);
    const stat = lstatSync(current, { throwIfNoEntry: false });
    if (!stat) break;
    if (stat.isSymbolicLink() || (stat.isFile() && stat.nlink > 1)) {
      throw new Error("插件文件路径包含链接");
    }
  }
  return path;
}

export function scoped<T extends (...args: never[]) => unknown>(fn: T, access: Access): T;
export function scoped(fn: (...args: never[]) => unknown, access: Access) {
  return (...args: unknown[]) => {
    args[0] = checkPath(args[0], access !== "read" && access !== "copy", access === "mkdir");
    if (access === "rename" || access === "copy") args[1] = checkPath(args[1], true);
    return Reflect.apply(fn, undefined, args);
  };
}
