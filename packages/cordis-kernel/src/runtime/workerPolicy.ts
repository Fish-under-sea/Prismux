import * as NodeFS from "node:fs";
import * as NodeModule from "node:module";
import * as NodeURL from "node:url";
import "./files.js";
import type { WorkerStart } from "./messages.js";
import { containsPath } from "./paths.js";

const safeBuiltins = [
  "assert",
  "assert/strict",
  "buffer",
  "crypto",
  "events",
  "path",
  "path/posix",
  "path/win32",
  "perf_hooks",
  "querystring",
  "stream",
  "stream/promises",
  "stream/web",
  "string_decoder",
  "timers",
  "timers/promises",
  "url",
  "util",
  "util/types",
  "zlib",
];

// 此文件仅在隔离线程执行。Node 权限控制文件与进程能力，模块钩子进一步收窄插件可用的入口。
export function installWorkerPolicy({ entry, context, official }: WorkerStart): void {
  if (!process.permission) throw new Error("插件隔离需要 Node 权限模型");
  const permissions = new Set(context.manifest.permissions);
  const allowed = new Set(safeBuiltins);
  if (official) {
    allowed.add("os");
    allowed.add("process");
  }
  if (
    permissions.has("fs:read") ||
    permissions.has("fs:write") ||
    (official && context.manifest.id === "composer-mascots")
  ) {
    allowed.add("fs");
    allowed.add("fs/promises");
  }
  // 原生套接字同时具备监听和外连能力。单向授权只通过宿主路由或 fetch 使用。
  if (permissions.has("network:inbound") && permissions.has("network:outbound")) {
    for (const name of ["http", "https", "net", "tls", "dns", "dns/promises"]) allowed.add(name);
  } else if (official && context.manifest.id === "atoll" && permissions.has("network:outbound")) {
    // 已校验的 Atoll 客户端用 node:http 访问本机审批服务。
    allowed.add("http");
  }
  if (official && context.manifest.id === "qq" && permissions.has("pty:spawn")) {
    allowed.add("child_process");
  }
  if (!permissions.has("network:outbound")) {
    for (const key of ["fetch", "WebSocket", "EventSource"]) {
      Object.defineProperty(globalThis, key, { value: undefined, configurable: false });
    }
  }
  if (!official) {
    const { platform, arch, version } = process;
    Object.defineProperty(globalThis, "process", {
      value: Object.freeze({ platform, arch, version, env: Object.freeze({}) }),
      writable: false,
      configurable: false,
    });
  }
  NodeModule.registerHooks({
    resolve(specifier, context, nextResolve) {
      if (NodeModule.isBuiltin(specifier)) {
        const name = specifier.replace(/^node:/, "");
        if (!allowed.has(name)) {
          throw new Error("插件无权加载内置模块 " + specifier);
        }
        if (!official && (name === "fs" || name === "fs/promises")) {
          const file = name === "fs" ? "./files.js" : "./filePromises.js";
          return { shortCircuit: true, url: new NodeURL.URL(file, import.meta.url).href };
        }
        return nextResolve(specifier, context);
      }
      const result = nextResolve(specifier, context);
      if (!result.url.startsWith("file:")) throw new Error("插件只允许加载安装目录内的模块");
      const path = NodeFS.realpathSync(NodeURL.fileURLToPath(result.url));
      if (!containsPath(entry.root, path)) {
        throw new Error("插件模块越过安装目录");
      }
      return result;
    },
    load(url, context, nextLoad) {
      const loaded = nextLoad(url, context);
      if (
        !official &&
        loaded.format !== "builtin" &&
        loaded.format !== "module" &&
        loaded.format !== "json"
      )
        throw new Error("社区插件必须使用 ESM 模块");
      return loaded;
    },
  });
}
