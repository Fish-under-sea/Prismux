import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";
import {
  formatOfficialPluginPackageName,
  OFFICIAL_PLUGIN_IDS,
  type InstalledPluginRecord,
  type OfficialPluginCatalog,
} from "@prismux/protocol";
import type { PluginEntry } from "./entry.js";
import type { PluginResourceLimits } from "./messages.js";
import type { CordisPluginContext } from "./types.js";

const DEFAULT_MAX_OLD_GEN_MB = 128;
const DEFAULT_MAX_YOUNG_GEN_MB = 16;
const DEFAULT_STACK_SIZE_MB = 4;

function boundedMb(
  value: number | undefined,
  fallback: number,
  maxCap: number,
  label: string,
): number {
  if (value === undefined) return fallback;
  if (!Number.isFinite(value) || value <= 0 || value > maxCap) {
    throw new Error(`插件资源限制 ${label} 必须为 (0, ${maxCap}] 范围内的有限正数 (MiB)`);
  }
  return value;
}

export function resolveWorkerResourceLimits(
  limits?: PluginResourceLimits,
): Required<PluginResourceLimits> {
  return {
    maxOldGenerationSizeMb: boundedMb(
      limits?.maxOldGenerationSizeMb,
      DEFAULT_MAX_OLD_GEN_MB,
      1024,
      "maxOldGenerationSizeMb",
    ),
    maxYoungGenerationSizeMb: boundedMb(
      limits?.maxYoungGenerationSizeMb,
      DEFAULT_MAX_YOUNG_GEN_MB,
      256,
      "maxYoungGenerationSizeMb",
    ),
    stackSizeMb: boundedMb(limits?.stackSizeMb, DEFAULT_STACK_SIZE_MB, 32, "stackSizeMb"),
  };
}

const runtimeDir = NodePath.dirname(NodeURL.fileURLToPath(import.meta.url));

// 老版本安装记录没有校验标记，仅当随程序提供的目录也确认完整身份和摘要时才继承官方权限。
// 不搜索进程当前目录，避免项目文件冒充官方目录。
export function isVerifiedOfficial(record: InstalledPluginRecord): boolean {
  const { id, version } = record.manifest;
  if (
    record.distribution !== "managed" ||
    !OFFICIAL_PLUGIN_IDS.some((name) => name === id) ||
    record.packageName !== formatOfficialPluginPackageName(id) ||
    !record.sha256 ||
    !/^[0-9a-f]{64}$/i.test(record.sha256)
  )
    return false;
  if ("verifiedOfficial" in record && record.verifiedOfficial === true) return true;
  const candidates = [
    process.env.PRISMUX_CATALOG_PATH,
    NodePath.resolve(runtimeDir, "../../../../plugins-official/catalog/official.json"),
    NodePath.resolve(runtimeDir, "../../../../catalog/official.json"),
  ];
  for (const path of candidates) {
    if (!path || !NodeFS.existsSync(path)) continue;
    try {
      const catalog = JSON.parse(NodeFS.readFileSync(path, "utf8")) as OfficialPluginCatalog;
      return (
        catalog.schemaVersion === 1 &&
        catalog.plugins.some(
          (entry) =>
            entry.id === id &&
            entry.status === "verified" &&
            entry.packageName === record.packageName &&
            entry.version === version &&
            entry.sha256 === record.sha256,
        )
      );
    } catch {
      return false;
    }
  }
  return false;
}

export function workerOptions(
  entry: PluginEntry,
  ctx: CordisPluginContext,
  official: boolean,
  resourceLimits?: PluginResourceLimits,
) {
  const { id, permissions } = ctx.manifest;
  const env: Record<string, string> = {};
  const execArgv = [
    "--permission",
    "--allow-fs-read=" + runtimeDir,
    "--allow-fs-read=" + entry.root,
  ];
  const privateData = official && id === "composer-mascots";
  if (ctx.dataDir) {
    // 仅写权限也要在受限文件接口中检查祖先路径，插件本身仍无法调用读取操作。
    if (
      privateData ||
      permissions.includes("fs:read") ||
      (!official && permissions.includes("fs:write"))
    )
      execArgv.push("--allow-fs-read=" + ctx.dataDir);
    if (privateData || permissions.includes("fs:write"))
      execArgv.push("--allow-fs-write=" + ctx.dataDir);
  }
  if (official && id === "atoll" && permissions.includes("fs:read")) {
    env.ATOLL_HOME = process.env.ATOLL_HOME || NodePath.join(NodeOS.homedir(), ".atoll");
    if (process.env.ATOLL_PORT) env.ATOLL_PORT = process.env.ATOLL_PORT;
    execArgv.push("--allow-fs-read=" + NodePath.join(env.ATOLL_HOME, "host", "agent-api", "token"));
  }
  if (official && id === "qq") {
    if (permissions.includes("pty:spawn")) execArgv.push("--allow-child-process");
    if (ctx.dataDir && permissions.includes("fs:write")) {
      env.TEMP = env.TMP = env.TMPDIR = ctx.dataDir;
    }
    for (const key of [
      "PATH",
      "PATHEXT",
      "SystemRoot",
      "ComSpec",
      "HOME",
      "USERPROFILE",
      "APPDATA",
      "LOCALAPPDATA",
      "ProgramFiles",
      "ProgramFiles(x86)",
      "PRISMUX_QQ_DISABLE_LIVE_LINUX",
      "NODE_TEST_CONTEXT",
    ]) {
      const value = process.env[key];
      if (value) env[key] = value;
    }
  }
  return {
    env,
    execArgv,
    stdout: true,
    stderr: true,
    resourceLimits: resolveWorkerResourceLimits(resourceLimits),
  };
}
