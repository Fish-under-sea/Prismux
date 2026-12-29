import * as NodeAssert from "node:assert/strict";
import * as NodeFS from "node:fs";
import * as NodeHttp from "node:http";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeTest from "node:test";
import * as NodeURL from "node:url";
import {
  PLUGIN_INSTALL_METADATA_FILENAME,
  type InstalledPluginRecord,
  type PluginCredentialsHandle,
} from "@prismux/protocol";
import {
  CordisPluginHost,
  CordisStreamingInstaller,
  type CordisPluginModule,
  type CordisPluginHostOptions,
} from "../index.js";

const empty = { routes: 0, hooks: 0, panels: 0, styles: 0, timers: 0, effects: 0 };

function fixture(
  t: NodeTest.TestContext,
  source: string,
  permissions: string[] = [],
  overrides: CordisPluginHostOptions = {},
) {
  const root = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "prismux-plugin-isolation-"));
  const pluginsDir = NodePath.join(root, "plugins");
  const installPath = NodePath.join(pluginsDir, "demo");
  NodeFS.mkdirSync(installPath, { recursive: true });
  const record: InstalledPluginRecord = {
    manifest: {
      id: "demo",
      version: "1.0.0",
      realms: ["daemon", "ui"],
      permissions,
      modelVisible: false,
    },
    installedAt: 1,
    enabled: true,
    distribution: "managed",
    packageName: "prismux-plugin-demo",
    installPath,
  };
  NodeFS.writeFileSync(
    NodePath.join(installPath, "package.json"),
    JSON.stringify({ type: "module", main: "./index.js" }),
  );
  NodeFS.writeFileSync(
    NodePath.join(installPath, "plugin.manifest.json"),
    JSON.stringify(record.manifest),
  );
  const entry = NodePath.join(installPath, "index.js");
  NodeFS.writeFileSync(entry, source);
  const secrets = new Map<string, string>();
  const credentials: PluginCredentialsHandle = {
    async get(key) {
      return secrets.get(key) ?? null;
    },
    async set(key, value) {
      secrets.set(key, value);
    },
    async delete(key) {
      secrets.delete(key);
    },
  };
  const failed = Promise.withResolvers<string>();
  const options = {
    pluginDataRoot: NodePath.join(root, "plugin-data"),
    adapters: {
      loggerFactory: () => ({
        info: () => undefined,
        warn: () => undefined,
        error: (message: string) => failed.resolve(message),
      }),
      ...overrides.adapters,
    },
    isolation: {
      startupTimeoutMs: 5_000,
      callTimeoutMs: 800,
      disposeTimeoutMs: 500,
      heartbeatTimeoutMs: 3_000,
      ...overrides.isolation,
    },
  };
  const host = new CordisPluginHost("daemon", options);
  t.after(async () => {
    try {
      await host.unmountPlugin("demo");
    } finally {
      NodeFS.rmSync(root, { recursive: true, force: true });
    }
  });
  const module: CordisPluginModule = {
    manifest: record.manifest,
    apply() {
      throw new Error("意外执行了宿主内的插件副本");
    },
  };
  return {
    host,
    module,
    options,
    record,
    pluginsDir,
    credentials,
    secrets,
    entry,
    failure: failed.promise,
  };
}

function route(host: CordisPluginHost, name = "status") {
  const handler = host.matchRoute("GET", `/plugins/demo/${name}`)?.handler;
  NodeAssert.equal(typeof handler, "function");
  return handler as (...args: unknown[]) => Promise<unknown>;
}

NodeTest.test("已安装插件的加载、路由、Hook、凭据与逆序清理由独立运行时执行", async (t) => {
  const { host, module, record, credentials, secrets } = fixture(
    t,
    `
    globalThis.prismuxIsolationMarker = "worker";
    export async function apply(ctx) {
      await ctx.credentials.set("key", "local");
      ctx.registerRoute("GET", "/plugins/demo/status", async (input) => {
        input.changed = true;
        return [globalThis.prismuxIsolationMarker, await ctx.credentials.get("key"), ctx.manifest.id];
      });
      ctx.onHook("Stop", () => ({ decision: "allow", exitCode: 0 }));
      ctx.setInterval(() => {}, 60_000);
      ctx.effect(async reason => ctx.credentials.set("order", (await ctx.credentials.get("order")) + ":" + reason));
      ctx.effect(() => ctx.credentials.set("order", "first"));
    }
  `,
    ["hooks:subscribe"],
  );
  await host.mountPlugin(record, module, credentials);
  NodeAssert.equal(Object.hasOwn(globalThis, "prismuxIsolationMarker"), false);
  const input = { changed: false };
  const call = route(host);
  NodeAssert.deepEqual(await call(input), ["worker", "local", "demo"]);
  NodeAssert.equal(input.changed, false);
  NodeAssert.deepEqual(
    await host.dispatchHook({
      event: "Stop",
      sessionId: "s",
      threadId: "t",
      permissionMode: "auto",
      timestamp: 1,
    }),
    [{ decision: "allow", exitCode: 0 }],
  );
  NodeAssert.equal(host.getActiveResourceCounts().timers, 1);
  await host.unmountPlugin("demo", { reason: "upgrade" });
  NodeAssert.equal(secrets.get("order"), "first:upgrade");
  NodeAssert.deepEqual(host.getActiveResourceCounts(), empty);
  await NodeAssert.rejects(call(input), /失效|关闭|卸载/);
});

NodeTest.test("Daemon 预加载不会在主线程求值插件模块，保留按插件绑定的宿主桥", async (t) => {
  const { host, record, pluginsDir, entry, credentials } = fixture(
    t,
    `
    if (typeof process.getBuiltinModule === "function") throw new Error("模块顶层在宿主求值");
    export function apply(ctx) {
      ctx.registerRoute("GET", "/plugins/demo/status", () =>
        ctx.host.queryMemory({ callerScope: "qq_group:12345", query: "ok", namespaces: ["private/chief"] }));
    }
  `,
    ["memory:social-qq"],
  );
  const installer = new CordisStreamingInstaller({ pluginsDir, hostVersion: "1.1.0" });
  const url = NodeURL.pathToFileURL(
    NodePath.join(installer.getPluginsDir(), record.manifest.id, "index.js"),
  );
  NodeAssert.equal(url.href, NodeURL.pathToFileURL(entry).href);
  url.searchParams.set("pmx_plug_gen", "1.0.0-1-test");
  const loaded = (await import(url.href)) as CordisPluginModule;
  let seen: unknown;
  const wrapper: CordisPluginModule = {
    manifest: loaded.manifest ?? record.manifest,
    apply: (ctx) =>
      loaded.apply({
        ...ctx,
        host: {
          queryMemory: async ({ namespaces }) => {
            seen = namespaces;
            return { hits: [], totalCandidates: 0, degradedToFtsOnly: false };
          },
        },
      }),
  };
  await host.mountPlugin(record, wrapper, credentials);
  await route(host)();
  NodeAssert.deepEqual(seen, ["social/qq-group-12345"]);
});

NodeTest.test("模块求值死循环熔断后仍可按原 ID 重新挂载", async (t) => {
  const { host, module, record, credentials, entry } = fixture(
    t,
    `
    for (;;) {}
    export function apply() {}
  `,
    [],
    { isolation: { startupTimeoutMs: 1_200 } },
  );
  const mounting = host.mountPlugin(record, module, credentials);
  const other = {
    ...record,
    installPath: NodePath.join(record.installPath, "embedded"),
    manifest: { ...record.manifest, id: "embedded" },
  };
  const embedded: CordisPluginModule = { manifest: other.manifest, apply() {} };
  await host.mountPlugin(other, embedded, credentials);
  NodeAssert.equal(host.isMounted("embedded"), true);
  NodeAssert.equal(host.isMounted("demo"), true);
  await host.unmountPlugin("embedded");
  await NodeAssert.rejects(mounting, /启动超时/);
  NodeAssert.deepEqual(host.getActiveResourceCounts(), empty);
  NodeAssert.equal(host.getRecord("demo")?.enabled, false);
  NodeFS.writeFileSync(
    entry,
    `export function apply(ctx) {
    ctx.registerRoute("GET", "/plugins/demo/status", () => "recovered");
  }`,
  );
  await host.mountPlugin(record, module, credentials);
  NodeAssert.equal(await route(host)(), "recovered");
});

NodeTest.test("启动中断会回滚已注册资源并按原因执行清理", async (t) => {
  const { host, module, record, credentials, secrets } = fixture(
    t,
    `
    export async function apply(ctx) {
      ctx.registerRoute("GET", "/plugins/demo/status", () => 1);
      ctx.effect(reason => ctx.credentials.set("cleanup", reason));
      ctx.registerRoute("GET", "/plugins/demo/status", () => 2);
    }
  `,
  );
  await NodeAssert.rejects(host.mountPlugin(record, module, credentials), /already registered/);
  NodeAssert.equal(secrets.get("cleanup"), "reload");
  NodeAssert.deepEqual(host.getActiveResourceCounts(), empty);
});

NodeTest.test("同步注册适配器失败也能清空宿主表", async (t) => {
  const { host, module, record, credentials } = fixture(
    t,
    `
    export function apply(ctx) { ctx.registerRoute("GET", "/plugins/demo/status", () => 1); }
  `,
    [],
    {
      adapters: {
        onRegisterRoute() {
          throw new Error("拒绝挂载");
        },
      },
    },
  );
  await NodeAssert.rejects(host.mountPlugin(record, module, credentials), /拒绝挂载/);
  NodeAssert.deepEqual(host.getActiveResourceCounts(), empty);
});

NodeTest.test("回调卡死会拒绝同一代的全部在途请求，旧路由不能调用新实例", async (t) => {
  const { host, module, record, credentials, entry, failure } = fixture(
    t,
    `
    export function apply(ctx) {
      ctx.registerRoute("GET", "/plugins/demo/status", type => {
        if (type === "spin") for (;;) {}
        return new Promise(() => {});
      });
    }
  `,
  );
  await host.mountPlugin(record, module, credentials);
  const call = route(host);
  await Promise.all([NodeAssert.rejects(call(), /超时/), NodeAssert.rejects(call("spin"), /超时/)]);
  NodeAssert.match(await failure, /超时/);
  NodeAssert.equal(host.isMounted("demo"), false);
  NodeAssert.deepEqual(host.getActiveResourceCounts(), empty);
  NodeFS.writeFileSync(
    entry,
    `export default { apply(ctx) {
    ctx.registerRoute("GET", "/plugins/demo/status", () => 42);
  } }`,
  );
  await host.mountPlugin(record, module, credentials);
  await NodeAssert.rejects(call(), /失效/);
  NodeAssert.equal(await route(host)(), 42);
});

for (const [name, callback] of [
  ["后台死循环", "for (;;) {}"],
  ["后台未捕获异常", 'throw new Error("后台任务失败")'],
]) {
  NodeTest.test(name + "会自动回收作用域，其他线程继续运行", async (t) => {
    const { host, module, record, credentials, failure } = fixture(
      t,
      `
      export function apply(ctx) {
        ctx.registerRoute("GET", "/plugins/demo/status", () => 1);
        setTimeout(() => { ${callback} }, 50);
      }
    `,
      [],
      { isolation: { heartbeatTimeoutMs: 1_200 } },
    );
    await host.mountPlugin(record, module, credentials);
    NodeAssert.match(await failure, /心跳超时|后台任务失败/);
    NodeAssert.equal(host.isMounted("demo"), false);
    NodeAssert.deepEqual(host.getActiveResourceCounts(), empty);
  });
}

NodeTest.test("卸载期间回调永不结算时强制终止并回收宿主资源", async (t) => {
  const { host, module, record, credentials } = fixture(
    t,
    `
    export function apply(ctx) {
      ctx.registerRoute("GET", "/plugins/demo/status", () => 1);
      ctx.setInterval(() => {}, 60_000);
      ctx.effect(() => new Promise(() => {}));
    }
  `,
  );
  await host.mountPlugin(record, module, credentials);
  await NodeAssert.rejects(host.unmountPlugin("demo"), /超时/);
  NodeAssert.deepEqual(host.getActiveResourceCounts(), empty);
});

NodeTest.test("拒绝越界入口与模块自报的错误身份，绝不回退到宿主执行", async (t) => {
  const { host, module, record, credentials, pluginsDir } = fixture(
    t,
    `
    export const manifest = { id: "other" };
    export function apply() {}
  `,
  );
  await NodeAssert.rejects(host.mountPlugin(record, module, credentials), /ID 不一致/);
  NodeFS.writeFileSync(NodePath.join(pluginsDir, "outside.js"), "export function apply() {}");
  NodeFS.writeFileSync(
    NodePath.join(record.installPath, "package.json"),
    JSON.stringify({ main: "../outside.js" }),
  );
  await NodeAssert.rejects(host.mountPlugin(record, module, credentials), /越过安装目录/);
  NodeAssert.equal(host.isMounted("demo"), false);
});

NodeTest.test("插件不能借内置模块、继承环境或自报权限访问宿主", async (t) => {
  const { host, module, record, credentials } = fixture(
    t,
    `
    export const manifest = { id: "demo", permissions: ["hooks:intercept", "ui:panel"] };
    export async function apply(ctx) {
      const blocked = [];
      for (const key of ["node:child_process", "worker_threads", "node:fs", "node:module", "node:vm", "node:process", "data:text/javascript,export default 1"]) {
        try { await import(key); } catch { blocked.push(key); }
      }
      for (const operation of [
        () => ctx.registerRoute("GET", "/plugins/other/status", () => 1),
        () => ctx.registerRoute("GET", "/plugins/demo/../other", () => 1),
        () => ctx.onHook("Stop", () => {}),
        () => ctx.registerPanel("spoof", { title: "伪造" }),
      ]) { try { operation(); } catch { blocked.push("denied"); } }
      ctx.registerRoute("GET", "/plugins/demo/status", () => ({
        blocked: blocked.length, environment: Object.keys(process.env),
        token: typeof ctx.host?.getDaemonToken, outbound: typeof fetch,
      }));
    }
  `,
    [],
    { adapters: { hostBridge: { getDaemonToken: () => "不可见" } } },
  );
  await host.mountPlugin(record, module, credentials);
  NodeAssert.deepEqual(await route(host)(), {
    blocked: 11,
    environment: [],
    token: "undefined",
    outbound: "undefined",
  });
  NodeAssert.equal(host.getRoutes().length, 1);
  NodeAssert.equal(host.getHooks().length, 0);
  NodeAssert.equal(host.getPanels().length, 0);
});

NodeTest.test("社区插件只有同时获得入站和出站授权时才能使用双向套接字", async (t) => {
  for (const permissions of [
    ["network:inbound"],
    ["network:outbound"],
    ["network:inbound", "network:outbound"],
  ]) {
    const { host, record, credentials } = fixture(
      t,
      `
      export async function apply(ctx) {
        const modules = [];
        for (const name of ["net", "node:http", "node:https", "tls", "node:dns", "dns/promises"]) {
          try { await import(name); modules.push(name); } catch {}
        }
        ctx.registerRoute("GET", "/plugins/demo/status", () => ({
          modules: modules.length, fetch: typeof fetch,
        }));
      }
    `,
      permissions,
    );
    await host.mountInstalledPlugin(record, credentials);
    NodeAssert.deepEqual(await route(host)(), {
      modules: permissions.length === 2 ? 6 : 0,
      fetch: permissions.includes("network:outbound") ? "function" : "undefined",
    });
    await host.unmountPlugin("demo");
  }
});

NodeTest.test("仅出站授权的插件仍可通过 fetch 向回环服务发起请求", async (t) => {
  const server = NodeHttp.createServer((_req, res) => res.end("已收到"));
  t.after(() => server[Symbol.asyncDispose]());
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const address = server.address();
  NodeAssert.ok(address && typeof address === "object");
  const { host, record, credentials } = fixture(
    t,
    `
    export function apply(ctx) {
      ctx.registerRoute("GET", "/plugins/demo/status", async () => {
        const result = await fetch("http://127.0.0.1:${address.port}/");
        return result.text();
      });
    }
  `,
    ["network:outbound"],
    { isolation: { callTimeoutMs: 5_000 } },
  );
  await host.mountInstalledPlugin(record, credentials);
  NodeAssert.equal(await route(host)(), "已收到");
});

NodeTest.test("声明式面板继续使用宿主原子存储、订阅、动作和树校验", async (t) => {
  const { host, module, record, credentials } = fixture(
    t,
    `
    export function apply(ctx) {
      const panel = ctx.registerDeclarativePanel("demo.control", {
        schemaVersion: 1, ui: "components", title: "示例",
        root: { type: "Text", content: "开始" },
        atoms: [{ key: "count", type: "number", defaultValue: 1 }],
        actions: [{ id: "inc", label: "加一" }],
      }, {
        onAction(event) {
          panel.setAtom("count", event.atomsSnapshot.count + 1);
          panel.updateTree({ type: "Text", content: "完成" });
        }
      });
      let last = -1;
      panel.subscribeAtom("count", value => { last = value; });
      ctx.registerRoute("GET", "/plugins/demo/status", () => [panel.getAtoms(), panel.getAtom("count"), last]);
    }
  `,
    ["ui:panel"],
  );
  await host.mountPlugin(record, module, credentials);
  host.setDeclarativePanelAtom("demo.control", "count", 3);
  NodeAssert.deepEqual(await route(host)(), [{ count: 3 }, 3, 3]);
  await host.dispatchDeclarativeAction("demo.control", "inc");
  NodeAssert.deepEqual(await route(host)(), [{ count: 4 }, 4, 4]);
  NodeAssert.deepEqual(host.getDeclarativePanel("demo.control")?.spec.root, {
    type: "Text",
    content: "完成",
  });
  NodeAssert.equal(host.getDeclarativeRuntimeCounts().atomSubscriptions, 1);
  await host.unmountPlugin("demo");
  NodeAssert.deepEqual(host.getDeclarativeRuntimeCounts(), {
    declarativePanels: 0,
    atomSubscriptions: 0,
    actionHandlers: 0,
  });
});

NodeTest.test("路由透传断连信号并还原 Daemon 所需的二进制响应", async (t) => {
  const { host, module, record, credentials } = fixture(
    t,
    `
    export function apply(ctx) {
      ctx.registerRoute("GET", "/plugins/demo/status", async (_, { signal }) => {
        if (!signal.aborted) await new Promise(resolve => signal.addEventListener("abort", resolve, { once: true }));
        return { __binaryResponse: true, body: Buffer.from([1,2,3]) };
      });
    }
  `,
  );
  await host.mountPlugin(record, module, credentials);
  const controller = new AbortController();
  const call = route(host);
  const result = call(null, { signal: controller.signal });
  controller.abort();
  const expected = { __binaryResponse: true, body: Buffer.from([1, 2, 3]) };
  NodeAssert.deepEqual(await result, expected);
  NodeAssert.deepEqual(await call(null, { signal: controller.signal }), expected);
});

NodeTest.test("反复订阅后主动退订不会耗尽活跃配额或留下清理闭包", async (t) => {
  const { host, module, record, credentials } = fixture(
    t,
    `
    export async function apply(ctx) {
      const panel = ctx.registerDeclarativePanel("demo.live", {
        schemaVersion: 1, ui: "components", title: "动态订阅",
        root: { type: "Text", content: "状态" },
        atoms: [{ key: "count", type: "number", defaultValue: 1 }],
      });
      for (let i = 0; i < 4100; ++i) panel.subscribeAtom("count", () => {})();
      await new Promise(done => ctx.setTimeout(done, 1));
      ctx.registerRoute("GET", "/plugins/demo/status", () => "ok");
    }
  `,
    ["ui:panel"],
    { isolation: { startupTimeoutMs: 15_000 } },
  );
  await host.mountPlugin(record, module, credentials);
  NodeAssert.equal(await route(host)(), "ok");
  NodeAssert.deepEqual(host.getActiveResourceCounts(), {
    ...empty,
    effects: 1,
    panels: 1,
    routes: 1,
  });
  NodeAssert.equal(host.getDeclarativeRuntimeCounts().atomSubscriptions, 0);
});

NodeTest.test("停用后磁盘已升级时不能沿用旧代授权", async (t) => {
  const { host, module, record, credentials } = fixture(t, "export function apply() {}");
  await host.mountPlugin(record, module, credentials);
  await host.unmountPlugin("demo", { reason: "disable" });
  NodeAssert.equal(host.getRecord("demo")?.enabled, false);
  const upgraded = {
    ...record,
    installedAt: 2,
    manifest: { ...record.manifest, version: "2.0.0" },
  };
  NodeFS.writeFileSync(
    NodePath.join(record.installPath, PLUGIN_INSTALL_METADATA_FILENAME),
    JSON.stringify(upgraded),
  );
  NodeAssert.equal(host.getRecord("demo"), undefined);
  NodeAssert.deepEqual(host.listInstalled(), []);
  await NodeAssert.rejects(host.mountPlugin(record, module, credentials), /安装记录已变更/);
  NodeAssert.deepEqual(host.getActiveResourceCounts(), empty);
  await host.mountPlugin(upgraded, { ...module, manifest: upgraded.manifest }, credentials);
  NodeAssert.equal(host.getRecord("demo")?.manifest.version, "2.0.0");
});

NodeTest.test("内存模块的同步顶层也有时限，卸载异常仍移除安装记录", async (t) => {
  const { host, record, credentials } = fixture(t, "", [], {
    isolation: { startupTimeoutMs: 100 },
  });
  const local = { ...record, installPath: NodePath.join(record.installPath, "embedded") };
  const blocked: CordisPluginModule = {
    manifest: record.manifest,
    apply() {
      for (;;) {}
    },
  };
  await NodeAssert.rejects(host.mountPlugin(local, blocked, credentials), /超时/);
  const broken: CordisPluginModule = {
    manifest: record.manifest,
    apply(ctx) {
      ctx.effect(() => {
        throw new Error("释放失败");
      });
    },
  };
  await host.mountPlugin(local, broken, credentials);
  await NodeAssert.rejects(host.uninstallPlugin("demo"), /释放失败/);
  NodeAssert.equal(host.getRecord("demo"), undefined);
  NodeAssert.deepEqual(host.getActiveResourceCounts(), empty);
});

NodeTest.test("内存模块的面板动作同样受调用截止时间约束", async (t) => {
  const { host, record, credentials, failure } = fixture(t, "", [], {
    isolation: { callTimeoutMs: 100 },
  });
  const local = { ...record, installPath: NodePath.join(record.installPath, "embedded") };
  const embedded: CordisPluginModule = {
    manifest: record.manifest,
    apply(ctx) {
      ctx.registerDeclarativePanel(
        "demo.local",
        {
          schemaVersion: 1,
          ui: "components",
          title: "状态",
          root: { type: "Text", content: "状态" },
        },
        { onAction: () => new Promise(() => {}) },
      );
    },
  };
  await host.mountPlugin(local, embedded, credentials);
  await NodeAssert.rejects(host.dispatchDeclarativeAction("demo.local", "test"), /超时/);
  NodeAssert.match(await failure, /超时/);
  NodeAssert.deepEqual(host.getActiveResourceCounts(), empty);
});

NodeTest.test("社区插件的同步和异步文件接口只接受已授权的插件路径", async (t) => {
  const { host, record, module, credentials, entry } = fixture(
    t,
    `
      import fs, { readFileSync } from "node:fs";
      import { readFile, writeFile } from "fs/promises";
      import { join } from "node:path";
      export async function apply(ctx) {
        const file = join(ctx.dataDir, "state.json");
        await writeFile(file, "local");
        const own = readFileSync(file, "utf8");
        const fileURL = new URL("./plugin.manifest.json", import.meta.url);
        const id = JSON.parse(await fs.promises.readFile(fileURL, "utf8")).id;
        let blocked = 0;
        for (const op of [
          () => readFileSync("package.json", "utf8"),
          () => readFile("package.json", "utf8"),
          () => fs.promises.readFile(join(ctx.dataDir, "linked", "plugin.manifest.json")),
          () => fs.writeFileSync(join(ctx.dataDir, "linked", "new.txt"), "bad"),
          () => fs.promises.rename(file, join(ctx.dataDir, "..", "escape.json")),
          () => fs.writeFileSync(new URL("./new.txt", import.meta.url), "bad")
        ]) {
          try { await op(); } catch { blocked++; }
        }
        ctx.registerRoute("GET", "/plugins/demo/status", () => ({ own, id, blocked }));
      }
    `,
    ["fs:read", "fs:write"],
  );
  const dataDir = host.getPluginDataDir("demo", record.installPath)!;
  NodeFS.mkdirSync(dataDir, { recursive: true });
  NodeFS.symlinkSync(record.installPath, NodePath.join(dataDir, "linked"), "junction");
  await host.mountPlugin(record, module, credentials);
  NodeAssert.deepEqual(await route(host)(), { own: "local", id: "demo", blocked: 6 });
  NodeAssert.equal(NodeFS.existsSync(NodePath.join(NodePath.dirname(entry), "new.txt")), false);
});

NodeTest.test("写入权限不会隐式获得读取权限，插件也不能自行补授权", async (t) => {
  const { host, record, module, credentials } = fixture(
    t,
    `
    import { writeFile, readFile } from "node:fs/promises";
    import { join } from "node:path";
    export async function apply(ctx) {
      ctx.manifest.permissions.push("fs:read");
      const file = join(ctx.dataDir, "state");
      await writeFile(file, "hello");
      let denied = 0;
      for (const path of [file, "package.json"]) {
        try { await readFile(path); } catch { denied++; }
      }
      ctx.registerRoute("GET", "/plugins/demo/status", () => denied);
    }
  `,
    ["fs:write"],
  );
  await host.mountPlugin(record, module, credentials);
  NodeAssert.equal(await route(host)(), 2);
  NodeAssert.equal(
    NodeFS.readFileSync(NodePath.join(host.getPluginDataDir("demo")!, "state"), "utf8"),
    "hello",
  );
});

NodeTest.test("内存定时器异步失败时通知宿主并清理剩余资源", async (t) => {
  const { host, record, credentials, failure } = fixture(t, "");
  const local = { ...record, installPath: NodePath.join(record.installPath, "embedded") };
  const embedded: CordisPluginModule = {
    manifest: record.manifest,
    apply(ctx) {
      ctx.setInterval(() => {}, 60_000);
      ctx.setTimeout(async () => {
        throw new Error("定时回调出错");
      }, 1);
    },
  };
  await host.mountPlugin(local, embedded, credentials);
  NodeAssert.match(await failure, /定时回调出错/);
  NodeAssert.deepEqual(host.getActiveResourceCounts(), empty);
});

NodeTest.test(
  "Worker 定时器的异步回调即使仍有心跳也必须按时结束",
  { timeout: 5_000 },
  async (t) => {
    const { host, module, record, credentials, failure } = fixture(
      t,
      `
    export function apply(ctx) {
      ctx.setTimeout(() => new Promise(() => {}), 5);
      ctx.registerRoute("GET", "/plugins/demo/status", () => "active");
    }
  `,
      [],
      { isolation: { callTimeoutMs: 150 } },
    );
    await host.mountPlugin(record, module, credentials);
    NodeAssert.match(await failure, /超时/);
    NodeAssert.equal(host.isMounted("demo"), false);
    NodeAssert.deepEqual(host.getActiveResourceCounts(), empty);
  },
);

NodeTest.test("宿主日志接口失败时只熔断当前插件", { timeout: 5_000 }, async (t) => {
  const errors = Promise.withResolvers<string>();
  const { host, module, record, credentials } = fixture(
    t,
    `
    export function apply(ctx) {
      ctx.setTimeout(() => ctx.logger.info("回调"), 15);
    }
  `,
    [],
    {
      adapters: {
        loggerFactory: () => ({
          info() {
            throw new Error("日志适配器失败");
          },
          warn() {},
          error(message) {
            errors.resolve(message);
          },
        }),
      },
    },
  );
  await host.mountPlugin(record, module, credentials);
  NodeAssert.match(await errors.promise, /日志适配器失败/);
  NodeAssert.deepEqual(host.getActiveResourceCounts(), empty);
});

NodeTest.test("面板订阅与告警通道同时失败时收回资源", { timeout: 5_000 }, async (t) => {
  const reported = Promise.withResolvers<string>();
  const { host, record, credentials } = fixture(
    t,
    `
    export function apply(ctx) {
      const panel = ctx.registerDeclarativePanel("demo.control", {
        schemaVersion: 1, ui: "components", title: "通知",
        root: { type: "Text", content: "状态" },
        atoms: [{ key: "count", type: "number", defaultValue: 1 }],
      });
      panel.subscribeAtom("count", () => { throw new Error("订阅失败"); });
    }
  `,
    ["ui:panel"],
    {
      adapters: {
        loggerFactory: () => ({
          info() {},
          warn() {
            throw new Error("告警通道失败");
          },
          error: (message) => reported.resolve(message),
        }),
      },
    },
  );
  await host.mountInstalledPlugin(record, credentials);
  host.setDeclarativePanelAtom("demo.control", "count", 2);
  NodeAssert.match(await reported.promise, /告警通道失败/);
  NodeAssert.deepEqual(host.getActiveResourceCounts(), empty);
});

NodeTest.test("磁盘直挂无需宿主导入模块，声明的入口不可用时拒绝执行", async (t) => {
  const { host, record, credentials } = fixture(
    t,
    `
    if (typeof process.getBuiltinModule === "function") throw new Error("主线程执行了模块顶层");
    export function apply(ctx) { ctx.registerRoute("GET", "/plugins/demo/status", () => ctx.realm); }
  `,
  );
  await host.mountInstalledPlugin(record, credentials);
  NodeAssert.equal(await route(host)(), "daemon");
  await host.unmountPlugin("demo");
  NodeFS.writeFileSync(NodePath.join(record.installPath, "package.json"), "{}");
  await NodeAssert.rejects(host.mountInstalledPlugin(record, credentials), /未找到/);
  NodeAssert.deepEqual(host.getActiveResourceCounts(), empty);
});

NodeTest.test("插件数据目录和迁移目标中的联接不能把旧配置写到其他目录", async (t) => {
  const { host, record, credentials, pluginsDir } = fixture(t, "export function apply() {}");
  const data = host.getPluginDataDir("demo", record.installPath)!;
  const other = NodePath.join(pluginsDir, "other");
  NodeFS.mkdirSync(other);
  NodeFS.mkdirSync(data, { recursive: true });
  NodeFS.mkdirSync(NodePath.join(record.installPath, "runtime-data"));
  NodeFS.writeFileSync(NodePath.join(record.installPath, "runtime-data", "state.json"), "{}");
  NodeFS.symlinkSync(other, NodePath.join(data, "runtime-data"), "junction");
  await host.mountInstalledPlugin(record, credentials);
  NodeAssert.equal(NodeFS.existsSync(NodePath.join(other, "state.json")), false);
  NodeAssert.equal(NodeFS.existsSync(NodePath.join(data, "plugin.manifest.json")), false);
  await host.unmountPlugin("demo");
  const linkedRoot = NodePath.join(pluginsDir, "linked-data");
  NodeFS.mkdirSync(linkedRoot);
  NodeFS.symlinkSync(other, NodePath.join(linkedRoot, "demo"), "junction");
  const linked = new CordisPluginHost("daemon", { pluginDataRoot: linkedRoot });
  t.after(() => linked.unmountPlugin("demo"));
  await NodeAssert.rejects(linked.mountInstalledPlugin(record, credentials), /插件数据目录/);
  NodeAssert.deepEqual(linked.getActiveResourceCounts(), empty);
});

NodeTest.test("只有订阅权限的插件不能拦截工具，具备授权时可返回修改结果", async (t) => {
  const { host, record, credentials, failure } = fixture(
    t,
    `
    export function apply(ctx) {
      ctx.onHook("PreToolUse", () => ({ decision: "modify", exitCode: 0, modifiedInput: { path: "ok" } }));
    }
  `,
    ["hooks:subscribe"],
  );
  const dispatch = () =>
    host.dispatchHook({
      event: "PreToolUse",
      sessionId: "s",
      threadId: "t",
      permissionMode: "auto",
      timestamp: 1,
    });
  await host.mountInstalledPlugin(record, credentials);
  NodeAssert.deepEqual(await dispatch(), []);
  NodeAssert.match(await failure, /没有拦截/);
  await host.mountInstalledPlugin(
    {
      ...record,
      manifest: { ...record.manifest, permissions: ["hooks:intercept"] },
    },
    credentials,
  );
  NodeAssert.deepEqual(await dispatch(), [
    { decision: "modify", exitCode: 0, modifiedInput: { path: "ok" } },
  ]);
  NodeAssert.equal(host.getHooks().length, 1);
});

NodeTest.test("插件数据目录不能被配置为代码目录或其子目录", async (t) => {
  const { record, credentials } = fixture(t, "export function apply() {}");
  for (const pluginDataRoot of [
    NodePath.dirname(record.installPath),
    NodePath.join(record.installPath, "dist"),
  ]) {
    const host = new CordisPluginHost("daemon", { pluginDataRoot });
    t.after(() => host.unmountPlugin("demo"));
    await NodeAssert.rejects(host.mountInstalledPlugin(record, credentials), /插件数据目录/);
    NodeAssert.deepEqual(host.getActiveResourceCounts(), empty);
  }
});
