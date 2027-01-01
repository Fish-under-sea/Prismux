// @effect-diagnostics nodeBuiltinImport:off - plain Node script CI runs against the built client.
// Boots the built web client in headless Chromium and fails if it reaches showBootError.
// Source-level browser tests never run the production chunk graph, where boot breaks hide.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";
import { chromium } from "playwright";

const distDir = NodeURL.fileURLToPath(new URL("../dist/", import.meta.url));
const origin = "http://prismux-boot.test";
// With no server, the client retries its session for about 15s before it renders.
const timeoutMs = 60_000;

if (!NodeFS.existsSync(NodePath.join(distDir, "index.html"))) {
  console.error(`No web build at ${distDir}. Run the web build first.`);
  process.exit(1);
}

if (NodeFS.existsSync(NodePath.join(distDir, "boot-agents"))) {
  throw new Error("生产构建仍包含已移除的星河开屏素材。");
}

const browser = await chromium.launch();
try {
  const page = await browser.newPage();
  let artworkWorkerStarted = false;
  page.on("worker", (worker) => {
    if (/\/minimalArtwork\.worker-[^/]+\.js$/.test(worker.url())) artworkWorkerStarted = true;
  });
  const errors: string[] = [];
  const unexpected = new Set<string>();
  page.on("pageerror", (error) => errors.push(error.stack ?? error.message));
  page.on("console", (message) => {
    if (message.type() === "error") errors.push(message.text());
  });

  // Serve dist with an SPA fallback; the client has no server here, so other requests fail fast.
  await page.route("**/*", (route) => {
    const url = new URL(route.request().url());
    // 构建阶段检查静态依赖，此处另抓预加载和过早执行的动态请求。
    if (url.origin !== origin) {
      if (url.protocol === "https:" || url.protocol === "http:") unexpected.add(url.origin);
      return route.abort();
    }
    if (
      /\/(?:boot-agents\/|v1\/plugins\/runtime\/(?:composer-mascots|qq)\/|assets\/(?:QqBotPluginWorkspace|QqGroupLiveMonitorView|QqSidebarStatus|ComposerMascotRoofStage|ComposerMascotSettingsContent|composerMascotConfig)-)/.test(
        url.pathname,
      )
    )
      unexpected.add(url.pathname);
    const file = NodePath.join(distDir, decodeURIComponent(url.pathname));
    const isAsset =
      file.startsWith(distDir) && NodeFS.statSync(file, { throwIfNoEntry: false })?.isFile();
    if (isAsset) return route.fulfill({ path: file });
    if (url.pathname.startsWith("/api/") || url.pathname.startsWith("/.well-known/")) {
      return route.fulfill({ status: 503 });
    }
    return route.fulfill({ path: NodePath.join(distDir, "index.html") });
  });

  await page.goto(`${origin}/`);
  // React replaces the static #boot-shell splash when it mounts; showBootError fills it instead.
  const settled = await page.waitForSelector("#root > :not(#boot-shell), #boot-error-reload", {
    timeout: timeoutMs,
  });

  if (await settled.evaluate((node) => node.id === "boot-error-reload")) {
    console.error("The built web client failed to boot:");
    for (const error of errors) console.error(error);
    process.exitCode = 1;
  } else {
    if (unexpected.size > 0) {
      throw new Error(`默认冷启动提前加载了可选模块或外部资源\n${[...unexpected].join("\n")}`);
    }
    if (!artworkWorkerStarted) throw new Error("生产构建没有启动开屏绘制线程。");
    await page.waitForSelector("#pmx-boot-splash", { state: "detached", timeout: timeoutMs });
    console.log("生产构建完成 React 挂载与独立开屏绘制，首屏未加载 QQ 或伴宠模块。");
  }
} finally {
  await browser.close();
}
