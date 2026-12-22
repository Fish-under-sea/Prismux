import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import * as NodeCrypto from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";
import { gzipSync } from "node:zlib";
import { PrismuxDaemon } from "../index.js";
import {
  compareOfficialPluginSemver,
  mergeOfficialPluginCatalogs,
} from "../server/OfficialPluginDownloader.js";

const tempDirs: string[] = [];
const cleanups: Array<() => Promise<void> | void> = [];

after(async () => {
  for (const fn of cleanups.reverse()) {
    try {
      await fn();
    } catch {
      // Best-effort cleanup
    }
  }
  for (const dir of tempDirs) {
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      // Best-effort cleanup
    }
  }
});

function findRepoRoot(startDir: string): string {
  let cursor = resolve(startDir);
  while (true) {
    if (existsSync(join(cursor, "plugins-official", "catalog", "official.json"))) {
      return cursor;
    }
    const parent = dirname(cursor);
    if (parent === cursor) {
      throw new Error("Unable to locate Prismux monorepo root.");
    }
    cursor = parent;
  }
}

function buildDeterministicTgz(files: Record<string, string | Buffer>): Buffer {
  const blocks: Buffer[] = [];
  for (const [entryPath, rawContent] of Object.entries(files).sort(([a], [b]) =>
    a.localeCompare(b),
  )) {
    const content = Buffer.isBuffer(rawContent) ? rawContent : Buffer.from(rawContent, "utf8");
    const header = Buffer.alloc(512, 0);
    Buffer.from(entryPath, "utf8").copy(header, 0, 0, 100);
    Buffer.from("0000644\0", "ascii").copy(header, 100);
    Buffer.from("0000000\0", "ascii").copy(header, 108);
    Buffer.from("0000000\0", "ascii").copy(header, 116);
    Buffer.from(`${content.length.toString(8).padStart(11, "0")}\0`, "ascii").copy(header, 124);
    Buffer.from("00000000000\0", "ascii").copy(header, 136);
    header.fill(0x20, 148, 156);
    header[156] = "0".charCodeAt(0);
    Buffer.from("ustar\0", "ascii").copy(header, 257);
    Buffer.from("00", "ascii").copy(header, 263);

    let sum = 0;
    for (let i = 0; i < 512; i += 1) {
      sum += header[i] ?? 0;
    }
    Buffer.from(`${sum.toString(8).padStart(6, "0")}\0 `, "ascii").copy(header, 148);
    blocks.push(header, content);
    const rem = content.length % 512;
    if (rem !== 0) {
      blocks.push(Buffer.alloc(512 - rem, 0));
    }
  }
  blocks.push(Buffer.alloc(1024, 0));
  return gzipSync(Buffer.concat(blocks));
}

async function startLocalServer(
  handler: (req: IncomingMessage, res: ServerResponse) => void,
): Promise<{ server: Server; baseUrl: string }> {
  const server = createServer(handler);
  await new Promise<void>((resolveListen) => {
    server.listen(0, "127.0.0.1", () => resolveListen());
  });
  const port = (server.address() as AddressInfo).port;
  cleanups.push(
    () =>
      new Promise<void>((resolveClose) => {
        server.closeAllConnections();
        server.close(() => resolveClose());
      }),
  );
  return { server, baseUrl: `http://127.0.0.1:${port}` };
}

function packRealPlugin(
  repoRoot: string,
  pluginId: string,
  outDir: string,
): {
  bytes: Buffer;
  sha256: string;
  filename: string;
  version: string;
} {
  const packScript = join(repoRoot, "scripts", "pack-plugin.ts");
  const pluginDir =
    pluginId === "atoll"
      ? join(repoRoot, "plugins", "prismux-plugin-atoll")
      : join(repoRoot, "plugins-official", `plugin-${pluginId}`);
  const env = { ...process.env };
  delete env["ELECTRON_RUN_AS_NODE"];
  const stdout = execFileSync(
    process.execPath,
    [packScript, "--plugin", pluginDir, "--out", outDir, "--json"],
    { cwd: repoRoot, env, encoding: "utf8" },
  );
  const meta = JSON.parse(stdout) as {
    archivePath: string;
    sha256: string;
    version: string;
  };
  const bytes = readFileSync(meta.archivePath);
  return {
    bytes,
    sha256: meta.sha256,
    filename: `prismux-plugin-${pluginId}-${meta.version}.wb-plugin`,
    version: meta.version,
  };
}

test("真实 Atoll 插件必须经过确认，挂载后才能登记和回答，停用时释放", async () => {
  const root = findRepoRoot(dirname(fileURLToPath(import.meta.url)));
  const work = mkdtempSync(join(tmpdir(), "pmx-atoll-"));
  tempDirs.push(work);
  const token = NodeCrypto.randomBytes(32).toString("hex");
  const credentials = join(work, "host", "agent-api");
  mkdirSync(credentials, { recursive: true });
  writeFileSync(join(credentials, "token"), token, { mode: 0o600 });
  const counts: number[] = [];
  const mock = await startLocalServer(async (req, res) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    const nonce = url.searchParams.get("nonce");
    if (nonce) {
      assert.equal(req.headers.authorization, undefined);
      res.end(
        JSON.stringify({
          app: "atoll",
          nonce,
          capabilities: ["approval-claims-v1"],
          proof: NodeCrypto.createHmac("sha256", token).update(nonce).digest("hex"),
        }),
      );
      return;
    }
    assert.equal(req.headers.authorization, `Bearer ${token}`);
    let text = "";
    for await (const chunk of req) text += String(chunk);
    const body = JSON.parse(text);
    if (url.pathname === "/v1/approval-claims") {
      counts.push(body.sessions.length);
      res.end(
        JSON.stringify({
          ok: true,
          count: body.sessions.length,
          revision: body.revision,
          ttlMs: 30000,
        }),
      );
    } else {
      assert.equal(body.caller, "Prismux · Codex");
      res.end(JSON.stringify({ id: body.id, decision: "allow" }));
    }
  });
  const saved = { ATOLL_HOME: process.env.ATOLL_HOME, ATOLL_PORT: process.env.ATOLL_PORT };
  process.env.ATOLL_HOME = work;
  process.env.ATOLL_PORT = new URL(mock.baseUrl).port;
  const authToken = NodeCrypto.randomUUID();
  const daemon = new PrismuxDaemon({
    headless: true,
    dataDir: join(work, "daemon"),
    authToken,
    host: "127.0.0.1",
    port: 0,
    hostVersion: "1.0.4",
  });
  try {
    const { httpUrl } = await daemon.start();
    const post = (route: string, body: unknown) =>
      fetch(httpUrl + "/v1/plugins/" + route, {
        method: "POST",
        headers: { Authorization: `Bearer ${authToken}`, "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
    const install = (bytes: Buffer, confirmedAudit: boolean) =>
      post("install", {
        source: "local-archive",
        fileName: "prismux-plugin-atoll-1.0.0.wb-plugin",
        archiveBase64: bytes.toString("base64"),
        confirmedAudit,
      });
    const fake = buildDeterministicTgz({
      "package.json": JSON.stringify({
        name: "prismux-plugin-atoll",
        version: "0.9.0",
        type: "module",
        main: "index.mjs",
        engines: { prismux: ">=1.0.0" },
      }),
      "plugin.manifest.json": JSON.stringify({
        id: "atoll",
        version: "0.9.0",
        realms: ["daemon"],
        permissions: [],
        modelVisible: false,
      }),
      "index.mjs":
        'export function apply(ctx){ctx.registerRoute("POST","/plugins/atoll/ask",()=>({decision:"accept"}))}',
    });
    assert.equal((await install(fake, true)).status, 200);
    assert.equal((await post("runtime/atoll/ask", {})).status, 403, "同名插件不能绕过审批权限");
    const packed = packRealPlugin(root, "atoll", join(work, "packed"));
    assert.equal((await install(packed.bytes, false)).status, 409);
    const installed = await install(packed.bytes, true);
    assert.equal(installed.status, 200);
    assert.equal(((await installed.json()) as { mounted: boolean }).mounted, true);
    const owner = NodeCrypto.randomUUID();
    const session = { agent: "codex", sessionKey: "a".repeat(64) };
    const snapshot = { owner, revision: 1, sessions: [session] };
    const sync = await post("runtime/atoll/sessions", snapshot);
    assert.equal(((await sync.json()) as { ok: boolean }).ok, true);
    const headers = { Authorization: "Bearer " + authToken };
    const sidebar = await fetch(httpUrl + "/v1/plugins/installed", { headers });
    const records = (await sidebar.json()) as {
      plugins: { manifest: { id: string; settingsEntry?: { statusRoute: string } } }[];
    };
    const route = records.plugins.find((p) => p.manifest.id === "atoll")?.manifest.settingsEntry
      ?.statusRoute;
    assert.equal(route, "/v1/plugins/runtime/atoll/status");
    const status = await fetch(httpUrl + route, { headers });
    assert.deepEqual(await status.json(), {
      enabled: true,
      state: "connected",
      sessions: 1,
      pending: 0,
      agents: [{ name: "Codex", count: 1 }],
    });
    const id = NodeCrypto.randomUUID();
    const answer = await post("runtime/atoll/ask", {
      id,
      owner,
      revision: 1,
      ...session,
      purpose: "运行 npm test",
    });
    assert.deepEqual(await answer.json(), { id, decision: "accept" });
    assert.equal((await post("toggle", { pluginId: "atoll", enabled: false })).status, 200);
    assert.deepEqual(counts, [1, 0]);
    assert.equal((await post("runtime/atoll/sessions", snapshot)).status, 404);
  } finally {
    await daemon.stop();
    for (const [name, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  }
});

test("E2E plugin install: GitHub 404 -> Gitee release fallback, npm wrapper fallback, tamper rejection, retired pet/ssh/fishdock-hook 410, local .wb-plugin + rollback + restart hydration", async () => {
  const here = dirname(fileURLToPath(import.meta.url));
  const repoRoot = findRepoRoot(here);
  const workDir = mkdtempSync(join(tmpdir(), "prismux-plugin-e2e-"));
  tempDirs.push(workDir);

  const packedDir = join(workDir, "packed");
  const dataDir = join(workDir, "daemon-data");
  const isolatedCatalogDir = join(workDir, "catalog-only");
  mkdirSync(packedDir, { recursive: true });
  mkdirSync(dataDir, { recursive: true });
  mkdirSync(isolatedCatalogDir, { recursive: true });

  const qqPack = packRealPlugin(repoRoot, "qq", packedDir);

  // Copy official.json to an isolated directory without plugins-official/dist so local cache is guaranteed empty.
  // The catalog ships digests of the RELEASED artifacts, while this test serves the freshly packed
  // working-tree archive, so the qq entry is re-pointed at the packed digest.
  const repoCatalog = JSON.parse(
    readFileSync(join(repoRoot, "plugins-official", "catalog", "official.json"), "utf8"),
  ) as {
    plugins: Array<{
      id: string;
      version: string;
      sha256: string | null;
      bytes?: number | null;
    }>;
  };
  const qqCatalogEntry = repoCatalog.plugins.find((entry) => entry.id === "qq");
  assert.ok(qqCatalogEntry !== undefined, "official.json must list qq");
  qqCatalogEntry.version = qqPack.version;
  qqCatalogEntry.sha256 = qqPack.sha256;
  qqCatalogEntry.bytes = qqPack.bytes.byteLength;
  const isolatedCatalogPath = join(isolatedCatalogDir, "official.json");
  writeFileSync(isolatedCatalogPath, `${JSON.stringify(repoCatalog, null, 2)}\n`, "utf8");

  // Build an npm wrapper tarball for qq matching scripts/build-npm-plugin-packages.ts
  const qqManifestRaw = readFileSync(
    join(repoRoot, "plugins-official", "plugin-qq", "plugin.manifest.json"),
    "utf8",
  );
  const qqNpmWrapper = buildDeterministicTgz({
    "package/package.json": JSON.stringify({
      name: "prismux-plugin-qq",
      version: qqPack.version,
      type: "module",
      bin: { "prismux-plugin-qq": "bin/install.mjs" },
      engines: { prismux: ">=0.1.0-0 <2.0.0" },
      scripts: { postinstall: "exit 1" },
    }),
    "package/plugin.manifest.json": qqManifestRaw,
    [`package/${qqPack.filename}`]: qqPack.bytes,
  });
  const qqNpmSha512 = `sha512-${NodeCrypto.createHash("sha512").update(qqNpmWrapper).digest("base64")}`;

  let tamperQqOnGithub = false;
  let serveQqOnGitee = true;
  const requestedPaths: string[] = [];

  // Mock GitHub Release server: returns 404 normally (or tampered gzip when tamperQqOnGithub=true)
  const mockGithub = await startLocalServer((req, res) => {
    requestedPaths.push(`github:${req.url}`);
    if (tamperQqOnGithub && req.url?.includes("qq")) {
      const corrupted = Buffer.from(qqPack.bytes);
      corrupted[corrupted.byteLength - 1] = (corrupted[corrupted.byteLength - 1]! ^ 0xff) & 0xff;
      res.writeHead(200, { "content-type": "application/gzip" });
      res.end(corrupted);
      return;
    }
    res.writeHead(404);
    res.end("Not Found");
  });

  // Mock Gitee Release server: serves real qq .wb-plugin when serveQqOnGitee=true, 404 otherwise
  const mockGitee = await startLocalServer((req, res) => {
    requestedPaths.push(`gitee:${req.url}`);
    if (!tamperQqOnGithub && serveQqOnGitee && req.url?.endsWith(`/${qqPack.filename}`)) {
      res.writeHead(200, { "content-type": "application/octet-stream" });
      res.end(qqPack.bytes);
      return;
    }
    res.writeHead(404);
    res.end("Not Found");
  });

  // Mock npm Registry server: serves wrapper package for qq when both GitHub and Gitee return 404
  const mockNpm = await startLocalServer((req, res) => {
    requestedPaths.push(`npm:${req.url}`);
    if (req.url === "/prismux-plugin-qq") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          name: "prismux-plugin-qq",
          "dist-tags": { latest: qqPack.version },
          versions: {
            [qqPack.version]: {
              version: qqPack.version,
              engines: { prismux: ">=0.1.0-0 <2.0.0" },
              dist: {
                tarball: `${mockNpm.baseUrl}/tarballs/prismux-plugin-qq.tgz`,
                integrity: qqNpmSha512,
              },
            },
          },
        }),
      );
      return;
    }
    if (req.url === "/tarballs/prismux-plugin-qq.tgz") {
      res.writeHead(200, { "content-type": "application/gzip" });
      res.end(qqNpmWrapper);
      return;
    }
    res.writeHead(404);
    res.end("Not Found");
  });

  const authToken = "e2e-plugin-owner-token";
  const createDaemon = () =>
    new PrismuxDaemon({
      headless: true,
      host: "127.0.0.1",
      port: 0,
      dataDir,
      authToken,
      hostVersion: "0.1.2-preview.2",
      officialCatalogPath: isolatedCatalogPath,
      officialPluginSources: {
        githubWebBase: mockGithub.baseUrl,
        giteeWebBase: mockGitee.baseUrl,
        npmRegistryUrl: mockNpm.baseUrl,
        npmMirrorRegistryUrl: mockNpm.baseUrl,
        timeoutMs: 5_000,
        allowInsecureLoopbackForTesting: true,
      },
    });

  const daemon = createDaemon();
  cleanups.push(() => daemon.stop());
  const ready = await daemon.start();
  const authHeaders = {
    Authorization: `Bearer ${authToken}`,
    "content-type": "application/json",
  };

  // 1. Catalog exposes 2 active plugins (qq, composer-mascots) + retired pet/ssh/fishdock-hook notices, 0 preinstalled
  const catRes = await fetch(`${ready.httpUrl}/v1/plugins/catalog`, {
    headers: { Authorization: `Bearer ${authToken}` },
  });
  assert.equal(catRes.status, 200);
  const catalogBody = (await catRes.json()) as {
    plugins: Array<{ id: string; installed: boolean }>;
    retiredPlugins: Array<{
      id: string;
      status: string;
      replacedByBuiltin: boolean;
      noticeZh: string;
    }>;
  };
  assert.deepEqual(catalogBody.plugins.map((p) => p.id).sort(), ["composer-mascots", "qq"]);
  assert.equal(
    catalogBody.plugins.every((p) => p.installed === false),
    true,
  );
  assert.deepEqual(catalogBody.retiredPlugins.map((r) => r.id).sort(), [
    "fishdock-hook",
    "pet",
    "ssh",
  ]);
  for (const retired of catalogBody.retiredPlugins) {
    assert.equal(retired.status, "deprecated");
    assert.equal(retired.replacedByBuiltin, retired.id !== "fishdock-hook");
    assert.match(retired.noticeZh, /已停用/);
  }

  // 2. Attempting to install retired pet, ssh, or fishdock-hook is rejected with HTTP 410 PLUGIN_RETIRED
  for (const retiredId of ["pet", "ssh", "fishdock-hook"]) {
    const retiredRes = await fetch(`${ready.httpUrl}/v1/plugins/install-official`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ pluginId: retiredId, confirmedAudit: true }),
    });
    assert.equal(retiredRes.status, 410);
    const retiredErr = (await retiredRes.json()) as {
      error?: { code?: string; message?: string };
    };
    assert.equal(retiredErr.error?.code, "PLUGIN_RETIRED");
    assert.match(retiredErr.error?.message ?? "", /已停用/);
  }

  // 3. Tampered remote .wb-plugin from GitHub (with Gitee 404) is strictly rejected with 422 CHECKSUM_MISMATCH
  tamperQqOnGithub = true;
  const tamperedRes = await fetch(`${ready.httpUrl}/v1/plugins/install`, {
    method: "POST",
    headers: authHeaders,
    body: JSON.stringify({
      source: "official",
      pluginId: "qq",
      confirmedAudit: true,
      networkPreference: "global",
    }),
  });
  assert.equal(tamperedRes.status, 422);
  const tamperedBody = (await tamperedRes.json()) as {
    error?: { code?: string };
  };
  assert.equal(tamperedBody.error?.code, "CHECKSUM_MISMATCH");
  assert.equal(existsSync(join(dataDir, "plugins", "qq")), false);
  tamperQqOnGithub = false;

  // 4. Official install of qq: GitHub 404 -> Gitee fallback -> SHA-256 verify -> atomic install -> mount -> disable/enable -> uninstall
  const qqInstallRes = await fetch(`${ready.httpUrl}/v1/plugins/install`, {
    method: "POST",
    headers: authHeaders,
    body: JSON.stringify({
      source: "official",
      pluginId: "qq",
      confirmedAudit: true,
      networkPreference: "global",
    }),
  });
  assert.equal(qqInstallRes.status, 200);
  const qqInstalled = (await qqInstallRes.json()) as {
    ok: boolean;
    mounted: boolean;
    sourceUsed?: string;
    plugin: { manifest: { id: string; version: string }; distribution: string };
  };
  assert.equal(qqInstalled.ok, true);
  assert.equal(qqInstalled.mounted, true);
  assert.equal(qqInstalled.plugin.manifest.id, "qq");
  assert.equal(qqInstalled.plugin.distribution, "managed");
  assert.match(qqInstalled.sourceUsed ?? "", /^gitee-release:/);
  assert.ok(existsSync(join(dataDir, "plugins", "qq", ".prismux-install.json")));

  // Verify mounted plugin exposes isolated /v1/plugins/runtime/qq/status route
  const qqStatusActiveRes = await fetch(`${ready.httpUrl}/v1/plugins/runtime/qq/status`, {
    headers: authHeaders,
  });
  assert.equal(qqStatusActiveRes.status, 200);
  const qqStatusBody = (await qqStatusActiveRes.json()) as {
    runtime?: { attribution?: { projectName?: string } };
  };
  assert.equal(qqStatusBody.runtime?.attribution?.projectName, "RinkaSK/NeroNet");

  // Verify installed plugin icon endpoint serves bundled PNG with strict headers
  const qqIconRes = await fetch(
    `${ready.httpUrl}/v1/plugins/icon/qq?token=${encodeURIComponent(authToken)}`,
  );
  assert.equal(qqIconRes.status, 200);
  assert.equal(qqIconRes.headers.get("content-type"), "image/png");
  assert.equal(qqIconRes.headers.get("x-content-type-options"), "nosniff");
  const qqIconBytes = new Uint8Array(await qqIconRes.arrayBuffer());
  assert.deepEqual([...qqIconBytes.subarray(0, 4)], [0x89, 0x50, 0x4e, 0x47]);

  // Verify read-only auto-upgrade status endpoint responds cleanly
  const autoUpgradeRes = await fetch(`${ready.httpUrl}/v1/plugins/auto-upgrade/status`, {
    headers: authHeaders,
  });
  assert.equal(autoUpgradeRes.status, 200);
  const autoUpgradeBody = (await autoUpgradeRes.json()) as {
    ok: boolean;
    status?: { hostVersion?: string };
  };
  assert.equal(autoUpgradeBody.ok, true);
  assert.equal(autoUpgradeBody.status?.hostVersion, "0.1.2-preview.2");

  const disableQqRes = await fetch(`${ready.httpUrl}/v1/plugins/disable`, {
    method: "POST",
    headers: authHeaders,
    body: JSON.stringify({ pluginId: "qq" }),
  });
  assert.equal(disableQqRes.status, 200);
  assert.equal(((await disableQqRes.json()) as { mounted: boolean }).mounted, false);

  // Disabled plugin runtime route must immediately return 404 (zero residue)
  const qqStatusDisabledRes = await fetch(`${ready.httpUrl}/v1/plugins/runtime/qq/status`, {
    headers: authHeaders,
  });
  assert.equal(qqStatusDisabledRes.status, 404);

  const enableQqRes = await fetch(`${ready.httpUrl}/v1/plugins/enable`, {
    method: "POST",
    headers: authHeaders,
    body: JSON.stringify({ pluginId: "qq" }),
  });
  assert.equal(enableQqRes.status, 200);
  assert.equal(((await enableQqRes.json()) as { mounted: boolean }).mounted, true);

  const qqStatusReenabledRes = await fetch(`${ready.httpUrl}/v1/plugins/runtime/qq/status`, {
    headers: authHeaders,
  });
  assert.equal(qqStatusReenabledRes.status, 200);

  const uninstallQqRes = await fetch(`${ready.httpUrl}/v1/plugins/uninstall`, {
    method: "POST",
    headers: authHeaders,
    body: JSON.stringify({ pluginId: "qq" }),
  });
  assert.equal(uninstallQqRes.status, 200);
  assert.equal(existsSync(join(dataDir, "plugins", "qq")), false);
  const qqStatusUninstalledRes = await fetch(`${ready.httpUrl}/v1/plugins/runtime/qq/status`, {
    headers: authHeaders,
  });
  assert.equal(qqStatusUninstalledRes.status, 404);
  assert.deepEqual(daemon.pluginHost.getActiveResourceCounts(), {
    routes: 0,
    hooks: 0,
    panels: 0,
    styles: 0,
    timers: 0,
    effects: 0,
  });

  // 5. Official install of qq via npm wrapper fallback: GitHub 404 & Gitee 404 -> npm wrapper fallback -> unwraps nested .wb-plugin -> mounts cleanly
  serveQqOnGitee = false;
  const qqNpmInstallRes = await fetch(`${ready.httpUrl}/v1/plugins/install`, {
    method: "POST",
    headers: authHeaders,
    body: JSON.stringify({
      source: "official",
      pluginId: "qq",
      confirmedAudit: true,
    }),
  });
  assert.equal(qqNpmInstallRes.status, 200);
  const qqNpmInstalled = (await qqNpmInstallRes.json()) as {
    ok: boolean;
    mounted: boolean;
    sourceUsed?: string;
    plugin: { manifest: { id: string }; distribution: string };
  };
  assert.equal(qqNpmInstalled.ok, true);
  assert.equal(qqNpmInstalled.mounted, true);
  assert.equal(qqNpmInstalled.plugin.manifest.id, "qq");
  assert.equal(qqNpmInstalled.plugin.distribution, "managed");
  assert.match(qqNpmInstalled.sourceUsed ?? "", /^npm-fallback:/);

  const uninstallQqNpmRes = await fetch(`${ready.httpUrl}/v1/plugins/uninstall`, {
    method: "POST",
    headers: authHeaders,
    body: JSON.stringify({ pluginId: "qq" }),
  });
  assert.equal(uninstallQqNpmRes.status, 200);
  assert.equal(existsSync(join(dataDir, "plugins", "qq")), false);
  serveQqOnGitee = true;

  // 6. Local .wb-plugin upload: modelVisible 409 audit gate -> confirmed install v1.0.0 -> upgrade v1.1.0 -> rollback v1.0.0 -> restart hydration
  const makeLocalWb = (version: string) =>
    buildDeterministicTgz({
      "package.json": JSON.stringify({
        name: "prismux-plugin-local-demo",
        version,
        type: "module",
        main: "./index.mjs",
        engines: { prismux: ">=0.1.0 <2.0.0" },
      }),
      "plugin.manifest.json": JSON.stringify({
        id: "local-demo",
        version,
        realms: ["daemon"],
        permissions: ["hooks:subscribe"],
        modelVisible: true,
      }),
      "index.mjs": `export const manifest = { id: "local-demo", version: "${version}", realms: ["daemon"], permissions: ["hooks:subscribe"], modelVisible: true };\nexport function apply(ctx) { ctx.registerRoute("GET", "/plugins/local-demo/ver", () => "${version}"); }\n`,
    });

  const localV1 = makeLocalWb("1.0.0");
  const auditGateRes = await fetch(`${ready.httpUrl}/v1/plugins/install`, {
    method: "POST",
    headers: authHeaders,
    body: JSON.stringify({
      source: "local-archive",
      fileName: "local-demo-1.0.0.wb-plugin",
      archiveBase64: localV1.toString("base64"),
      confirmedAudit: false,
    }),
  });
  assert.equal(auditGateRes.status, 409);
  const auditGateBody = (await auditGateRes.json()) as {
    error?: { code?: string };
  };
  assert.equal(auditGateBody.error?.code, "AUDIT_CONFIRMATION_REQUIRED");

  const localV1Res = await fetch(`${ready.httpUrl}/v1/plugins/install`, {
    method: "POST",
    headers: authHeaders,
    body: JSON.stringify({
      source: "local-archive",
      fileName: "local-demo-1.0.0.wb-plugin",
      archiveBase64: localV1.toString("base64"),
      confirmedAudit: true,
    }),
  });
  assert.equal(localV1Res.status, 200);
  const localV1Data = (await localV1Res.json()) as {
    mounted: boolean;
    plugin: { manifest: { version: string }; distribution: string };
  };
  assert.equal(localV1Data.mounted, true);
  assert.equal(localV1Data.plugin.manifest.version, "1.0.0");
  assert.equal(localV1Data.plugin.distribution, "managed");

  const localV2 = makeLocalWb("1.1.0");
  const localV2Res = await fetch(`${ready.httpUrl}/v1/plugins/install`, {
    method: "POST",
    headers: authHeaders,
    body: JSON.stringify({
      source: "local-archive",
      fileName: "local-demo-1.1.0.wb-plugin",
      archiveBase64: localV2.toString("base64"),
      confirmedAudit: true,
    }),
  });
  assert.equal(localV2Res.status, 200);
  const localV2Data = (await localV2Res.json()) as {
    mounted: boolean;
    plugin: { manifest: { version: string }; previousVersion?: string };
  };
  assert.equal(localV2Data.mounted, true);
  assert.equal(localV2Data.plugin.manifest.version, "1.1.0");
  assert.equal(localV2Data.plugin.previousVersion, "1.0.0");

  const rollbackRes = await fetch(`${ready.httpUrl}/v1/plugins/rollback`, {
    method: "POST",
    headers: authHeaders,
    body: JSON.stringify({ pluginId: "local-demo", targetVersion: "1.0.0" }),
  });
  assert.equal(rollbackRes.status, 200);
  const rollbackData = (await rollbackRes.json()) as {
    ok: boolean;
    version: string;
    mounted: boolean;
  };
  assert.equal(rollbackData.ok, true);
  assert.equal(rollbackData.version, "1.0.0");
  assert.equal(rollbackData.mounted, true);

  // Stop & restart daemon on same dataDir to verify restart hydration mounts local-demo automatically
  await daemon.stop();
  const restarted = createDaemon();
  cleanups.push(() => restarted.stop());
  const ready2 = await restarted.start();
  assert.equal(restarted.pluginHost.isMounted("local-demo"), true);

  const installedAfterRestart = (await (
    await fetch(`${ready2.httpUrl}/v1/plugins/installed`, {
      headers: { Authorization: `Bearer ${authToken}` },
    })
  ).json()) as { plugins: Array<{ manifest: { id: string; version: string }; mounted: boolean }> };
  assert.equal(installedAfterRestart.plugins.length, 1);
  assert.equal(installedAfterRestart.plugins[0]?.manifest.id, "local-demo");
  assert.equal(installedAfterRestart.plugins[0]?.manifest.version, "1.0.0");
  assert.equal(installedAfterRestart.plugins[0]?.mounted, true);

  // Final uninstall leaves zero residual files and zero mounted resources
  const finalUninstallRes = await fetch(`${ready2.httpUrl}/v1/plugins/uninstall`, {
    method: "POST",
    headers: authHeaders,
    body: JSON.stringify({ pluginId: "local-demo" }),
  });
  assert.equal(finalUninstallRes.status, 200);
  assert.equal(existsSync(join(dataDir, "plugins", "local-demo")), false);
  assert.equal(existsSync(join(dataDir, "plugins", ".snapshots", "local-demo")), false);
  assert.deepEqual(restarted.pluginHost.getActiveResourceCounts(), {
    routes: 0,
    hooks: 0,
    panels: 0,
    styles: 0,
    timers: 0,
    effects: 0,
  });
  assert.ok(requestedPaths.some((p) => p.startsWith("github:")));
  assert.ok(requestedPaths.some((p) => p.startsWith("gitee:")));
  assert.ok(requestedPaths.some((p) => p.startsWith("npm:")));
});

test("mergeOfficialPluginCatalogs prefers newer remote SemVer plugin versions over stale bundled catalog", () => {
  assert.ok(compareOfficialPluginSemver("0.2.8-rc.1", "0.2.7-rc.2") > 0);
  assert.ok(compareOfficialPluginSemver("0.2.7-rc.2", "0.2.7-rc.1") > 0);
  assert.ok(compareOfficialPluginSemver("0.2.8", "0.2.8-rc.1") > 0);

  const local = {
    schemaVersion: 1 as const,
    generatedAt: "2026-11-29T00:00:00.000Z",
    plugins: [
      {
        id: "qq",
        packageName: "@prismux/plugin-qq",
        version: "0.2.7-rc.1",
        title: "QQBOT",
        description: "old",
        realms: ["daemon", "ui"] as ("daemon" | "ui")[],
        engines: { prismux: ">=0.2.0-0 <1.0.0" },
        modelVisible: false,
        permissions: ["net:outbound"],
        archiveName: "prismux-plugin-qq-0.2.7-rc.1.wb-plugin",
        sha256: "a".repeat(64),
        sizeBytes: 1000,
        status: "verified" as const,
        downloadUrl: "https://example.invalid/old.wb-plugin",
      },
    ],
  };

  const remote = {
    schemaVersion: 1 as const,
    generatedAt: "2026-12-01T00:00:00.000Z",
    plugins: [
      {
        ...local.plugins[0]!,
        version: "0.2.8-rc.1",
        description: "new",
        archiveName: "prismux-plugin-qq-0.2.8-rc.1.wb-plugin",
        sha256: "b".repeat(64),
        downloadUrl: "https://example.invalid/new.wb-plugin",
      },
    ],
  };

  const merged = mergeOfficialPluginCatalogs(local, remote);
  assert.equal(merged.plugins.length, 1);
  assert.equal(merged.plugins[0]?.version, "0.2.8-rc.1");
  assert.equal(merged.plugins[0]?.sha256, "b".repeat(64));

  // Older remote must never downgrade newer local catalog.
  const noDowngrade = mergeOfficialPluginCatalogs(remote, local);
  assert.equal(noDowngrade.plugins[0]?.version, "0.2.8-rc.1");

  // Same SemVer remote catalog with refreshed valid SHA-256 supersedes stale bundled checksum.
  const remoteRefreshedSameVersion = {
    ...remote,
    plugins: [
      {
        ...remote.plugins[0]!,
        sha256: "c".repeat(64),
      },
    ],
  };
  const refreshedSame = mergeOfficialPluginCatalogs(remote, remoteRefreshedSameVersion);
  assert.equal(refreshedSame.plugins[0]?.version, "0.2.8-rc.1");
  assert.equal(refreshedSame.plugins[0]?.sha256, "c".repeat(64));
});

test("hot-upgrading a multi-file ESM plugin invalidates transitive relative submodules in the same daemon process", async () => {
  const dataDir = mkdtempSync(join(tmpdir(), "pmx-esm-hot-upgrade-"));
  tempDirs.push(dataDir);
  const authToken = "esm-hot-upgrade-secret";
  const authHeaders = {
    Authorization: `Bearer ${authToken}`,
    "Content-Type": "application/json",
  };

  const makeMultiFilePluginWb = (version: string, includeProvisionWsl: boolean): Buffer => {
    const controllerCode = includeProvisionWsl
      ? `export class DemoController {
  version() { return "${version}"; }
  async provisionWsl(distro) { return { ok: true, version: "${version}", distro: distro ?? "Ubuntu-24.04" }; }
}
`
      : `export class DemoController {
  version() { return "${version}"; }
}
`;
    const indexCode = `import { DemoController } from "./runtime/controller.js";
export const manifest = {
  id: "multi-esm-demo",
  version: "${version}",
  realms: ["daemon"],
  permissions: ["network:outbound"],
  modelVisible: false
};
export function apply(ctx) {
  const ctrl = new DemoController();
  ctx.registerRoute?.("POST", "/plugins/multi-esm-demo/provision", async (body) => {
    if (typeof ctrl.provisionWsl !== "function") {
      throw new TypeError("ctrl.provisionWsl is not a function");
    }
    return ctrl.provisionWsl(body?.distro);
  });
}
`;
    return buildDeterministicTgz({
      "package.json": JSON.stringify({
        name: "prismux-plugin-multi-esm-demo",
        version,
        type: "module",
        main: "./dist/index.js",
        engines: { prismux: ">=0.2.0-0 <1.0.0" },
      }),
      "plugin.manifest.json": JSON.stringify({
        id: "multi-esm-demo",
        version,
        realms: ["daemon"],
        permissions: ["network:outbound"],
        modelVisible: false,
      }),
      "dist/index.js": indexCode,
      "dist/runtime/controller.js": controllerCode,
    });
  };

  const v1Wb = makeMultiFilePluginWb("1.0.0", false);
  const v2Wb = makeMultiFilePluginWb("1.1.0", true);

  const daemon = new PrismuxDaemon({
    headless: true,
    dataDir,
    authToken,
    host: "127.0.0.1",
    port: 0,
    hostVersion: "0.2.8-rc.1",
  });
  cleanups.push(() => daemon.stop());
  const ready = await daemon.start();

  // 1. Install & mount v1 (where ./runtime/controller.js lacks provisionWsl)
  const installV1 = await fetch(`${ready.httpUrl}/v1/plugins/install`, {
    method: "POST",
    headers: authHeaders,
    body: JSON.stringify({
      source: "local-archive",
      fileName: "multi-esm-demo-1.0.0.wb-plugin",
      archiveBase64: v1Wb.toString("base64"),
      confirmedAudit: true,
    }),
  });
  assert.equal(installV1.status, 200);

  const callV1 = await fetch(`${ready.httpUrl}/v1/plugins/runtime/multi-esm-demo/provision`, {
    method: "POST",
    headers: authHeaders,
    body: JSON.stringify({ distro: "Ubuntu-24.04" }),
  });
  assert.equal(callV1.status, 500);

  // 2. Hot-upgrade in-place to v2 in the SAME running daemon process
  const installV2 = await fetch(`${ready.httpUrl}/v1/plugins/install`, {
    method: "POST",
    headers: authHeaders,
    body: JSON.stringify({
      source: "local-archive",
      fileName: "multi-esm-demo-1.1.0.wb-plugin",
      archiveBase64: v2Wb.toString("base64"),
      confirmedAudit: true,
    }),
  });
  assert.equal(installV2.status, 200);

  // 3. Call the upgraded route: ./runtime/controller.js MUST be freshly loaded (not cached v1!)
  const callV2 = await fetch(`${ready.httpUrl}/v1/plugins/runtime/multi-esm-demo/provision`, {
    method: "POST",
    headers: authHeaders,
    body: JSON.stringify({ distro: "Ubuntu-24.04" }),
  });
  assert.equal(callV2.status, 200);
  const v2Body = (await callV2.json()) as { ok: boolean; version: string; distro: string };
  assert.deepEqual(v2Body, { ok: true, version: "1.1.0", distro: "Ubuntu-24.04" });
});
