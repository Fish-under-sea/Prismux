import * as NodeFS from "node:fs";
import * as NodeModule from "node:module";
import * as NodePath from "node:path";
import * as NodeUtil from "node:util";
import {
  PLUGIN_INSTALL_METADATA_FILENAME,
  type InstalledPluginRecord,
  type PluginRealm,
} from "@prismux/protocol";
import { containsPath } from "./paths.js";
import type { CordisPluginContext } from "./types.js";

// Daemon 使用带代次的 URL 预载入口，再为 apply 包装按插件授权的宿主桥。
// 只替换该私有加载协议。所有代次共享这一份空壳，真正的模块缓存随 Worker 销毁。
export const manifest = Object.freeze({});
export const startIsolated = Symbol("CordisPluginHost.startIsolated");
type DeferredContext = CordisPluginContext & {
  [startIsolated]: (scoped: CordisPluginContext) => Promise<void>;
};

export function apply(ctx: DeferredContext): Promise<void> {
  return ctx[startIsolated](ctx);
}

let installed = false;

export function deferDaemonImports(): void {
  if (installed) return;
  NodeModule.registerHooks({
    resolve(specifier, context, nextResolve) {
      if (
        specifier.startsWith("file:") &&
        specifier.includes("pmx_plug_gen=") &&
        new URL(specifier).searchParams.has("pmx_plug_gen")
      ) {
        return { shortCircuit: true, url: import.meta.url };
      }
      return nextResolve(specifier, context);
    },
  });
  installed = true;
}

function checkedFile(root: string, candidate: string): string {
  const path = NodeFS.realpathSync(candidate);
  if (!containsPath(root, path) || !NodeFS.statSync(path).isFile()) {
    throw new Error("插件文件越过安装目录或不是普通文件");
  }
  return path;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export interface PluginEntry {
  root: string;
  file: string;
}

export function currentGeneration(
  record: InstalledPluginRecord,
  root = record.installPath,
): boolean {
  const path = NodePath.join(root, PLUGIN_INSTALL_METADATA_FILENAME);
  if (!NodeFS.existsSync(path)) return true;
  try {
    const saved: unknown = JSON.parse(NodeFS.readFileSync(checkedFile(root, path), "utf8"));
    return (
      isRecord(saved) &&
      saved.installedAt === record.installedAt &&
      saved.packageName === record.packageName &&
      saved.distribution === record.distribution &&
      saved.sha256 === record.sha256 &&
      NodeUtil.isDeepStrictEqual(saved.manifest, record.manifest)
    );
  } catch {
    return false;
  }
}

/** 按唯一入口解析口径（对象/字符串 exports → main）选择指定域的相对入口路径。 */
export function selectPluginEntryRelativePath(
  pkg: Record<string, unknown>,
  realm: PluginRealm,
): { readonly entry: unknown; readonly hasExportsTarget: boolean } {
  const target = isRecord(pkg.exports)
    ? (pkg.exports["./" + realm] ?? pkg.exports["."])
    : pkg.exports;
  const source = typeof target === "string" ? target : isRecord(target) ? target.import : undefined;
  const entry = typeof source === "string" && source ? source : pkg.main;
  return { entry, hasExportsTarget: target !== undefined };
}

// 与 Daemon 的入口选择顺序一致。禁止将未找到、越界或损坏的已声明入口降级为内存模块。
export function resolvePluginEntry(
  record: InstalledPluginRecord,
  realm: PluginRealm,
): PluginEntry | undefined {
  const packagePath = NodePath.join(record.installPath, "package.json");
  if (!NodeFS.existsSync(packagePath)) return undefined;
  if (!NodeFS.lstatSync(record.installPath).isDirectory()) throw new Error("插件安装目录无效");
  const root = NodeFS.realpathSync(record.installPath);
  if (!currentGeneration(record, root)) throw new Error("插件安装记录已变更，请重新加载后再启用");
  const pkg: unknown = JSON.parse(NodeFS.readFileSync(checkedFile(root, packagePath), "utf8"));
  if (!isRecord(pkg)) throw new Error("插件 package.json 无效");
  const { entry, hasExportsTarget } = selectPluginEntryRelativePath(pkg, realm);
  if (entry === undefined && !hasExportsTarget) return undefined;
  if (typeof entry !== "string" || !entry || NodePath.isAbsolute(entry))
    throw new Error("插件入口无效");
  return { root, file: checkedFile(root, NodePath.resolve(root, entry)) };
}
