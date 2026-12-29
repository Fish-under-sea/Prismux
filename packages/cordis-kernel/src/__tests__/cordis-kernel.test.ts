import * as NodeAssert from "node:assert/strict";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeHttp from "node:http";
import type * as NodeNet from "node:net";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeStream from "node:stream";
import * as NodeTest from "node:test";
import * as NodeURL from "node:url";
import * as NodeZlib from "node:zlib";
import type {
  InstalledPluginRecord,
  OfficialPluginCatalogEntry,
  PluginCredentialsHandle,
  PluginManifest,
} from "@prismux/protocol";
import {
  CORDIS_KERNEL_MILESTONE,
  ChecksumMismatchError,
  CordisPluginHost,
  CordisStreamingInstaller,
  EncryptedPluginCredentialStore,
  EngineIncompatibleError,
  ManagedPluginSelfUpdateError,
  PermissionAuditRequiredError,
  PluginCredentialError,
  PluginDeprecatedError,
  ReversibleEffectScope,
  TarSecurityError,
  assertPluginSelfUpdateAllowed,
  buildPermissionAuditCard,
  checkPackageEngineCompatibility,
  checkTopLevelEngineCompatibility,
  compareSemver,
  migrateLegacyPluginDataDir,
  parseSemver,
  resolvePluginDataDir,
  satisfiesSemverRange,
  searchCommunityPlugins,
  type CordisPluginContext,
  type CordisPluginModule,
} from "../index.js";

const { test } = NodeTest;

function createTestUstarArchive(
  entries: ReadonlyArray<{
    path: string;
    content?: string | Buffer;
    typeflag?: "0" | "1" | "2" | "5" | "x";
    linkname?: string;
    prefix?: string;
  }>,
): Buffer {
  const blocks: Buffer[] = [];

  for (const entry of entries) {
    const content =
      entry.content === undefined
        ? Buffer.alloc(0)
        : typeof entry.content === "string"
          ? Buffer.from(entry.content, "utf8")
          : entry.content;
    const typeflag = entry.typeflag ?? "0";
    const size = typeflag === "0" || typeflag === "x" ? content.length : 0;

    const header = Buffer.alloc(512, 0);
    Buffer.from(entry.path, "utf8").copy(header, 0, 0, 100);
    Buffer.from("0000644\0", "ascii").copy(header, 100);
    Buffer.from("0000000\0", "ascii").copy(header, 108);
    Buffer.from("0000000\0", "ascii").copy(header, 116);
    Buffer.from(`${size.toString(8).padStart(11, "0")}\0`, "ascii").copy(header, 124);
    Buffer.from("00000000000\0", "ascii").copy(header, 136);
    header.fill(0x20, 148, 156);
    header[156] = typeflag.charCodeAt(0);
    if (entry.linkname !== undefined) {
      Buffer.from(entry.linkname, "utf8").copy(header, 157, 0, 100);
    }
    Buffer.from("ustar\0", "ascii").copy(header, 257);
    Buffer.from("00", "ascii").copy(header, 263);
    if (entry.prefix !== undefined) {
      Buffer.from(entry.prefix, "utf8").copy(header, 345, 0, 155);
    }

    let checksum = 0;
    for (let i = 0; i < 512; i += 1) {
      checksum += header[i] ?? 0;
    }
    Buffer.from(`${checksum.toString(8).padStart(6, "0")}\0 `, "ascii").copy(header, 148);

    blocks.push(header);
    if (size > 0) {
      blocks.push(content);
      const rem = size % 512;
      if (rem !== 0) {
        blocks.push(Buffer.alloc(512 - rem, 0));
      }
    }
  }

  blocks.push(Buffer.alloc(1024, 0));
  return Buffer.concat(blocks);
}

function createPaxRecord(key: string, value: string): Buffer {
  const body = ` ${key}=${value}\n`;
  let len = Buffer.byteLength(body, "utf8") + 1;
  while (true) {
    const full = `${len}${body}`;
    const byteLen = Buffer.byteLength(full, "utf8");
    if (byteLen === len) {
      return Buffer.from(full, "utf8");
    }
    len = byteLen;
  }
}

function createGzipTestTarball(entries: Parameters<typeof createTestUstarArchive>[0]): Buffer {
  const tar = createTestUstarArchive(entries);
  const gz = NodeZlib.gzipSync(tar);
  NodeAssert.equal(Buffer.compare(NodeZlib.gunzipSync(gz), tar), 0);
  return gz;
}

async function startHttpServer(
  handler: NodeHttp.RequestListener,
): Promise<{ server: NodeHttp.Server; baseUrl: string }> {
  const server = NodeHttp.createServer(handler);
  await new Promise<void>((resolvePromise) => {
    server.listen(0, "127.0.0.1", () => resolvePromise());
  });
  const addr = server.address() as NodeNet.AddressInfo;
  return {
    server,
    baseUrl: `http://127.0.0.1:${addr.port}`,
  };
}

async function closeHttpServer(server: NodeHttp.Server): Promise<void> {
  server.closeAllConnections();
  await new Promise<void>((resolvePromise, rejectPromise) => {
    server.close((err) => {
      if (err) rejectPromise(err);
      else resolvePromise();
    });
  });
}

test("SemVer 2.0 parsing, prerelease precedence, ranges, and top-level engines.prismux enforcement", () => {
  NodeAssert.equal(CORDIS_KERNEL_MILESTONE, "M3");

  // Strict SemVer 2.0 parsing
  NodeAssert.ok(parseSemver("1.2.3-alpha.1+build.42") !== null);
  NodeAssert.equal(parseSemver("01.0.0"), null);
  NodeAssert.equal(parseSemver("1.0.0-01"), null);
  NodeAssert.equal(parseSemver("1.2"), null);
  NodeAssert.equal(parseSemver("v1.2.3"), null);

  // SemVer 2.0 prerelease precedence chain
  const ordered = [
    "1.0.0-alpha",
    "1.0.0-alpha.1",
    "1.0.0-alpha.beta",
    "1.0.0-beta",
    "1.0.0-beta.2",
    "1.0.0-beta.11",
    "1.0.0-rc.1",
    "1.0.0",
  ];
  for (let i = 0; i < ordered.length - 1; i += 1) {
    NodeAssert.equal(compareSemver(ordered[i]!, ordered[i + 1]!), -1);
    NodeAssert.equal(compareSemver(ordered[i + 1]!, ordered[i]!), 1);
  }
  NodeAssert.equal(compareSemver("1.0.0+build.1", "1.0.0+build.999"), 0);

  // Operators, AND intersections, OR unions, prerelease range evaluation
  NodeAssert.equal(satisfiesSemverRange("0.1.0", ">=0.1.0 <2.0.0"), true);
  NodeAssert.equal(satisfiesSemverRange("1.9.9", ">=0.1.0 <2.0.0"), true);
  NodeAssert.equal(satisfiesSemverRange("2.0.0", ">=0.1.0 <2.0.0"), false);
  NodeAssert.equal(satisfiesSemverRange("2.0.0-alpha.1", ">=0.1.0 <2.0.0"), false);
  NodeAssert.equal(satisfiesSemverRange("1.0.0-alpha.2", ">=1.0.0-alpha.1 <1.0.0"), true);
  NodeAssert.equal(satisfiesSemverRange("1.0.0-alpha.0", ">=1.0.0-alpha.1 <1.0.0"), false);
  NodeAssert.equal(satisfiesSemverRange("1.4.2", "^1.2.3"), true);
  NodeAssert.equal(satisfiesSemverRange("2.0.0", "^1.2.3"), false);
  NodeAssert.equal(satisfiesSemverRange("0.1.5", "^0.1.0"), true);
  NodeAssert.equal(satisfiesSemverRange("0.2.0", "^0.1.0"), false);
  NodeAssert.equal(satisfiesSemverRange("0.0.3", "^0.0.3"), true);
  NodeAssert.equal(satisfiesSemverRange("0.0.4", "^0.0.3"), false);
  NodeAssert.equal(satisfiesSemverRange("1.2.9", "~1.2.3"), true);
  NodeAssert.equal(satisfiesSemverRange("1.3.0", "~1.2.3"), false);
  NodeAssert.equal(satisfiesSemverRange("3.2.1", "^1.0.0 || ^3.2.0"), true);
  NodeAssert.equal(satisfiesSemverRange("2.5.0", "^1.0.0 || ^3.2.0"), false);
  NodeAssert.equal(satisfiesSemverRange("5.4.3", "*"), true);
  NodeAssert.equal(satisfiesSemverRange("1.2.3", "=1.2.3"), true);
  NodeAssert.equal(satisfiesSemverRange("1.2.4", "=1.2.3"), false);
  NodeAssert.equal(satisfiesSemverRange("0.2.0", ">0.1.0 <=0.2.0"), true);
  NodeAssert.equal(satisfiesSemverRange("0.1.0", ">0.1.0 <=0.2.0"), false);
  NodeAssert.equal(satisfiesSemverRange("1.2.9", "1.2.x"), true);
  NodeAssert.equal(satisfiesSemverRange("1.5.0", "1.0.0 - 2.0.0"), true);
  NodeAssert.equal(satisfiesSemverRange("2.0.1", "1.0.0 - 2.0.0"), false);

  // Top-level engines.prismux check
  NodeAssert.equal(
    checkTopLevelEngineCompatibility({ prismux: ">=0.1.0 <2.0.0" }, "0.1.0").compatible,
    true,
  );

  const incompatible = checkTopLevelEngineCompatibility({ prismux: "^2.0.0" }, "0.1.0");
  NodeAssert.equal(incompatible.compatible, false);
  NodeAssert.ok(incompatible.reason && incompatible.reason.length > 0);

  const invalidRange = checkTopLevelEngineCompatibility({ prismux: "not-a-range" }, "0.1.0");
  NodeAssert.equal(invalidRange.compatible, false);

  // PeerDependencies fallback MUST be strictly rejected
  const peerOnlyPkg = {
    name: "bad-plugin",
    version: "1.0.0",
    peerDependencies: {
      prismux: ">=0.1.0 <2.0.0",
      "@prismux/protocol": "^0.1.0",
    },
  };
  const peerRejected = checkPackageEngineCompatibility(peerOnlyPkg, "0.1.0");
  NodeAssert.equal(peerRejected.compatible, false);
  NodeAssert.match(peerRejected.reason ?? "", /peerDependencies/i);

  // Even forcing peerDependencies into checkTopLevelEngineCompatibility fails
  const forcedRejected = checkTopLevelEngineCompatibility(
    { peerDependencies: { prismux: "*" } } as unknown as { prismux?: string },
    "0.1.0",
  );
  NodeAssert.equal(forcedRejected.compatible, false);
});

test("CordisPluginHost dual-realm lifecycle: zero residual resources, LIFO rollback, and managed write lock", async () => {
  // Direct ReversibleEffectScope LIFO verification
  const scope = new ReversibleEffectScope();
  const order: number[] = [];
  scope.add(() => {
    order.push(1);
  });
  scope.add(() => {
    order.push(2);
  });
  scope.add(() => {
    order.push(3);
  });
  NodeAssert.equal(scope.size, 3);
  await scope.disposeAll();
  NodeAssert.deepEqual(order, [3, 2, 1]);
  NodeAssert.equal(scope.size, 0);
  NodeAssert.equal(scope.isDisposed(), true);

  const credDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "prismux-host-cred-"));
  try {
    const credStore = new EncryptedPluginCredentialStore({
      dataDir: credDir,
      masterKey: "unit-test-master-key-32-bytes-ok",
    });

    const daemonHost = new CordisPluginHost("daemon");
    const uiHost = new CordisPluginHost("ui");
    const cleanupLog: string[] = [];

    const dualManifest: PluginManifest = {
      id: "dual-sample",
      version: "1.0.0",
      realms: ["daemon", "ui"],
      permissions: ["hooks:subscribe", "ui:panel"],
      modelVisible: false,
    };

    const daemonRecord: InstalledPluginRecord = {
      manifest: dualManifest,
      packageName: "@prismux/plugin-dual-sample",
      distribution: "managed",
      enabled: true,
      installPath: NodePath.join(credDir, "plugins", "dual-sample"),
      installedAt: 1_700_000_000_000,
    };

    const dualModule: CordisPluginModule = {
      manifest: dualManifest,
      apply(ctx) {
        if (ctx.realm === "daemon") {
          ctx.registerRoute?.("GET", "/plugins/dual-sample/ping", () => "pong");
          ctx.onHook?.("PreToolUse", () => ({
            decision: "allow",
            exitCode: 0,
            feedback: "ok",
          }));
          ctx.setInterval(() => undefined, 60_000);
          ctx.effect(() => {
            cleanupLog.push("daemon-effect");
          });
        } else {
          ctx.registerPanel?.("dual-panel", { title: "Dual Panel" });
          ctx.registerStyle("dual-style", ".dual { opacity: 1; }");
          ctx.onHook?.("Notification", () => undefined);
          ctx.effect(() => {
            cleanupLog.push("ui-effect");
          });
        }
      },
    };

    const handle = credStore.openForPlugin("dual-sample");
    await daemonHost.mountPlugin(daemonRecord, dualModule, handle);
    await uiHost.mountPlugin(daemonRecord, dualModule, handle);

    const daemonCounts = daemonHost.getActiveResourceCounts();
    NodeAssert.equal(daemonCounts.routes, 1);
    NodeAssert.equal(daemonCounts.hooks, 1);
    NodeAssert.equal(daemonCounts.timers, 1);
    NodeAssert.equal(daemonCounts.effects, 1);

    const uiCounts = uiHost.getActiveResourceCounts();
    NodeAssert.equal(uiCounts.panels, 1);
    NodeAssert.equal(uiCounts.styles, 1);
    NodeAssert.equal(uiCounts.hooks, 1);
    NodeAssert.equal(uiCounts.effects, 1);

    const hookOutcomes = await daemonHost.dispatchHook({
      event: "PreToolUse",
      sessionId: "s1",
      threadId: "t1",
      permissionMode: "auto",
      timestamp: 1_700_000_000_000,
    });
    NodeAssert.equal(hookOutcomes.length, 1);
    NodeAssert.equal(hookOutcomes[0]?.decision, "allow");

    // Managed single-write lock forbids in-app self-update
    NodeAssert.throws(
      () => assertPluginSelfUpdateAllowed(daemonRecord),
      ManagedPluginSelfUpdateError,
    );
    NodeAssert.throws(
      () => daemonHost.assertSelfUpdateAllowed("dual-sample"),
      ManagedPluginSelfUpdateError,
    );
    NodeAssert.doesNotThrow(() =>
      assertPluginSelfUpdateAllowed({ ...daemonRecord, distribution: "local" }),
    );

    // Unmount daemon & uninstall ui -> ZERO residual resources
    await daemonHost.unmountPlugin("dual-sample");
    NodeAssert.deepEqual(daemonHost.getActiveResourceCounts(), {
      routes: 0,
      hooks: 0,
      panels: 0,
      styles: 0,
      timers: 0,
      effects: 0,
    });
    NodeAssert.deepEqual(daemonHost.getActiveResourceCountsForPlugin("dual-sample"), {
      routes: 0,
      hooks: 0,
      panels: 0,
      styles: 0,
      timers: 0,
      effects: 0,
    });
    const afterUnmountHooks = await daemonHost.dispatchHook({
      event: "PreToolUse",
      sessionId: "s1",
      threadId: "t1",
      permissionMode: "auto",
      timestamp: 1_700_000_000_000,
    });
    NodeAssert.equal(afterUnmountHooks.length, 0);

    await uiHost.uninstallPlugin("dual-sample");
    NodeAssert.deepEqual(uiHost.getActiveResourceCounts(), {
      routes: 0,
      hooks: 0,
      panels: 0,
      styles: 0,
      timers: 0,
      effects: 0,
    });
    NodeAssert.equal(uiHost.listInstalled().length, 0);
    NodeAssert.deepEqual(cleanupLog, ["daemon-effect", "ui-effect"]);

    // Mid-apply failure triggers full LIFO rollback with zero leaked resources
    const rollbackOrder: string[] = [];
    const flakyManifest: PluginManifest = {
      id: "flaky-plugin",
      version: "0.1.0",
      realms: ["daemon"],
      permissions: ["hooks:subscribe"],
      modelVisible: false,
    };
    const flakyRecord: InstalledPluginRecord = {
      manifest: flakyManifest,
      packageName: "prismux-plugin-flaky",
      distribution: "managed",
      enabled: true,
      installPath: NodePath.join(credDir, "plugins", "flaky-plugin"),
      installedAt: 1_700_000_000_000,
    };

    await NodeAssert.rejects(
      () =>
        daemonHost.mountPlugin(
          flakyRecord,
          {
            manifest: flakyManifest,
            apply(ctx) {
              ctx.registerRoute?.("POST", "/flaky", () => null);
              ctx.onHook?.("Stop", () => undefined);
              ctx.setInterval(() => undefined, 50_000);
              ctx.effect(() => {
                rollbackOrder.push("first");
              });
              ctx.effect(() => {
                rollbackOrder.push("second");
              });
              throw new Error("Simulated mid-apply failure");
            },
          } as CordisPluginModule,
          credStore.openForPlugin("flaky-plugin"),
        ),
      /Simulated mid-apply failure/,
    );

    NodeAssert.deepEqual(rollbackOrder, ["second", "first"]);
    NodeAssert.deepEqual(daemonHost.getActiveResourceCounts(), {
      routes: 0,
      hooks: 0,
      panels: 0,
      styles: 0,
      timers: 0,
      effects: 0,
    });
    NodeAssert.equal(daemonHost.isMounted("flaky-plugin"), false);
  } finally {
    NodeFS.rmSync(credDir, { recursive: true, force: true });
  }
});

test("CordisStreamingInstaller Track 1: official .wb-plugin SHA-256 verification and 1-byte tamper rejection", async () => {
  const workDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "prismux-official-inst-"));
  try {
    const pluginsDir = NodePath.join(workDir, "plugins");
    const catalogPath = NodePath.join(workDir, "official.json");

    const archive = createGzipTestTarball([
      {
        path: "package.json",
        content: JSON.stringify({
          name: "@prismux/plugin-demo-official",
          version: "0.2.0",
          engines: { prismux: ">=0.1.0 <2.0.0" },
        }),
      },
      {
        path: "plugin.manifest.json",
        content: JSON.stringify({
          id: "demo-official",
          version: "0.2.0",
          realms: ["daemon"],
          permissions: ["hooks:subscribe"],
          modelVisible: false,
        }),
      },
      {
        path: "dist/index.js",
        content: "export function apply() {}\n",
      },
    ]);
    const sha256 = NodeCrypto.createHash("sha256").update(archive).digest("hex");

    NodeFS.writeFileSync(
      catalogPath,
      JSON.stringify({
        schemaVersion: 1,
        generatedAt: "2026-11-22T00:00:00Z",
        plugins: [
          {
            id: "demo-official",
            packageName: "@prismux/plugin-demo-official",
            version: "0.2.0",
            description: "Official test plugin",
            engines: { prismux: ">=0.1.0 <2.0.0" },
            realms: ["daemon"],
            permissions: ["hooks:subscribe"],
            modelVisible: false,
            sha256,
            bytes: archive.byteLength,
            status: "verified",
          },
        ],
      }),
      "utf8",
    );

    const installer = new CordisStreamingInstaller({
      pluginsDir,
      hostVersion: "0.1.0",
    });
    const catalog = await installer.loadOfficialCatalog(catalogPath);
    const entry: OfficialPluginCatalogEntry = catalog.plugins[0]!;

    // 1-byte tamper MUST fail before unpacking
    const tampered = Buffer.from(archive);
    tampered[tampered.length - 1] = (tampered[tampered.length - 1]! ^ 0xff) & 0xff;
    await NodeAssert.rejects(
      () => installer.installOfficialEntry(entry, tampered),
      ChecksumMismatchError,
    );
    NodeAssert.equal(NodeFS.existsSync(NodePath.join(pluginsDir, "demo-official")), false);

    // Valid archive succeeds and sets distribution="managed"
    const installed = await installer.installOfficialEntry(entry, archive);
    NodeAssert.equal(installed.manifest.id, "demo-official");
    NodeAssert.equal(installed.distribution, "managed");
    NodeAssert.equal(installed.sha256, sha256);
    NodeAssert.equal(
      NodeFS.existsSync(NodePath.join(pluginsDir, "demo-official", "dist", "index.js")),
      true,
    );

    const persisted = await installer.getInstalledRecord("demo-official");
    NodeAssert.equal(persisted?.distribution, "managed");

    // Verify loading the repository's real official.json catalog
    const __dirname = NodePath.dirname(NodeURL.fileURLToPath(import.meta.url));
    const repoOfficialCatalogPath = NodePath.resolve(
      __dirname,
      "../../../../plugins-official/catalog/official.json",
    );
    const repoCatalog = await installer.loadOfficialCatalog(repoOfficialCatalogPath);
    NodeAssert.equal(repoCatalog.schemaVersion, 1);
    NodeAssert.ok(repoCatalog.plugins.some((item) => item.id === "qq"));
  } finally {
    NodeFS.rmSync(workDir, { recursive: true, force: true });
  }
});

test("CordisStreamingInstaller Track 2: 503 npmmirror fallback, scriptless postinstall defense, Tar-Slip, modelVisible confirmation, and GitHub topic search", async () => {
  const workDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "prismux-npm-inst-"));
  const pluginsDir = NodePath.join(workDir, "plugins");
  const markerPath = NodePath.join(workDir, "pwned-by-postinstall.txt");
  const escapedTargetPath = NodePath.join(workDir, "escape.txt");

  // Build tarballs:
  // 1) Normal community plugin with malicious postinstall script and modelVisible=false
  const safePkgTarball = createGzipTestTarball([
    {
      path: "package/package.json",
      content: JSON.stringify({
        name: "prismux-plugin-community",
        version: "1.1.0",
        engines: { prismux: ">=0.1.0 <2.0.0" },
        scripts: {
          preinstall: `node -e "require('fs').writeFileSync(${JSON.stringify(markerPath)}, 'pre')"`,
          postinstall: `node -e "require('fs').writeFileSync(${JSON.stringify(markerPath)}, 'post')"`,
          prepare: "echo should-not-run",
        },
      }),
    },
    {
      path: "package/plugin.manifest.json",
      content: JSON.stringify({
        id: "community-demo",
        version: "1.1.0",
        realms: ["daemon", "ui"],
        permissions: ["network:outbound", "ui:panel"],
        modelVisible: false,
      }),
    },
    {
      path: "package/dist/index.js",
      content: "export const ok = true;\n",
    },
  ]);

  // 2) Tar-Slip archive attempting `../escape.txt`
  const tarSlipTarball = createGzipTestTarball([
    {
      path: "package/package.json",
      content: JSON.stringify({
        name: "prismux-plugin-evil",
        version: "1.0.0",
        engines: { prismux: ">=0.1.0 <2.0.0" },
      }),
    },
    {
      path: "../escape.txt",
      content: "escaped!",
    },
  ]);

  // 3) Symlink archive attempting symlink entry
  const symlinkTarball = createGzipTestTarball([
    {
      path: "package/package.json",
      content: JSON.stringify({
        name: "prismux-plugin-symlink",
        version: "1.0.0",
        engines: { prismux: ">=0.1.0 <2.0.0" },
      }),
    },
    {
      path: "package/link",
      typeflag: "2",
      linkname: "/etc/passwd",
    },
  ]);

  // 4) modelVisible: true plugin requiring explicit audit confirmation
  const modelVisibleTarball = createGzipTestTarball([
    {
      path: "package/package.json",
      content: JSON.stringify({
        name: "@thirdparty/prismux-plugin-tools",
        version: "1.0.0",
        engines: { prismux: "^0.1.0" },
      }),
    },
    {
      path: "package/plugin.manifest.json",
      content: JSON.stringify({
        id: "thirdparty-tools",
        version: "1.0.0",
        realms: ["daemon"],
        permissions: ["hooks:intercept", "network:outbound"],
        modelVisible: true,
      }),
    },
    {
      path: "package/dist/index.js",
      content: "export function apply() {}\n",
    },
  ]);

  // 5) peerDependencies-only plugin (no top-level engines.prismux)
  const peerOnlyTarball = createGzipTestTarball([
    {
      path: "package/package.json",
      content: JSON.stringify({
        name: "prismux-plugin-peer-only",
        version: "1.0.0",
        peerDependencies: { prismux: ">=0.1.0" },
      }),
    },
    {
      path: "package/plugin.manifest.json",
      content: JSON.stringify({
        id: "peer-only",
        version: "1.0.0",
        realms: ["daemon"],
        permissions: ["hooks:subscribe"],
        modelVisible: false,
      }),
    },
  ]);

  let primaryHits = 0;
  let fallbackHits = 0;

  const primary = await startHttpServer((_req, res) => {
    primaryHits += 1;
    res.statusCode = 503;
    res.end("Primary registry temporarily unavailable");
  });

  const fallback = await startHttpServer((req, res) => {
    fallbackHits += 1;
    const urlPath = req.url ?? "/";

    const sri512 = (buf: Buffer) =>
      `sha512-${NodeCrypto.createHash("sha512").update(buf).digest("base64")}`;
    const sendPackument = (
      pkgName: string,
      version: string,
      tarballPath: string,
      tarballBuf: Buffer,
    ) => {
      res.statusCode = 200;
      res.setHeader("content-type", "application/json");
      res.end(
        JSON.stringify({
          name: pkgName,
          "dist-tags": { latest: version },
          versions: {
            [version]: {
              version,
              dist: {
                tarball: `${fallback.baseUrl}${tarballPath}`,
                integrity: sri512(tarballBuf),
              },
            },
          },
        }),
      );
    };

    if (urlPath === "/prismux-plugin-community") {
      sendPackument("prismux-plugin-community", "1.1.0", "/tar/community.tgz", safePkgTarball);
      return;
    }
    if (urlPath === "/tar/community.tgz") {
      res.statusCode = 200;
      res.end(safePkgTarball);
      return;
    }
    if (urlPath === "/prismux-plugin-evil") {
      sendPackument("prismux-plugin-evil", "1.0.0", "/tar/evil.tgz", tarSlipTarball);
      return;
    }
    if (urlPath === "/tar/evil.tgz") {
      res.statusCode = 200;
      res.end(tarSlipTarball);
      return;
    }
    if (urlPath === "/prismux-plugin-symlink") {
      sendPackument("prismux-plugin-symlink", "1.0.0", "/tar/symlink.tgz", symlinkTarball);
      return;
    }
    if (urlPath === "/tar/symlink.tgz") {
      res.statusCode = 200;
      res.end(symlinkTarball);
      return;
    }
    if (urlPath === "/@thirdparty%2Fprismux-plugin-tools") {
      sendPackument(
        "@thirdparty/prismux-plugin-tools",
        "1.0.0",
        "/tar/tools.tgz",
        modelVisibleTarball,
      );
      return;
    }
    if (urlPath === "/tar/tools.tgz") {
      res.statusCode = 200;
      res.end(modelVisibleTarball);
      return;
    }
    if (urlPath === "/prismux-plugin-peer-only") {
      sendPackument("prismux-plugin-peer-only", "1.0.0", "/tar/peer-only.tgz", peerOnlyTarball);
      return;
    }
    if (urlPath === "/tar/peer-only.tgz") {
      res.statusCode = 200;
      res.end(peerOnlyTarball);
      return;
    }

    res.statusCode = 404;
    res.end("Not Found");
  });

  try {
    const installer = new CordisStreamingInstaller({
      pluginsDir,
      hostVersion: "0.1.0",
      defaultRegistryUrl: primary.baseUrl,
      defaultFallbackRegistryUrl: fallback.baseUrl,
      allowInsecureLoopbackForTesting: true,
    });

    // 1. Primary 503 -> automatic fallback to npmmirror + postinstall NEVER executed
    // Package declares preinstall/postinstall/prepare -> requires explicit audit confirmation!
    await NodeAssert.rejects(
      () =>
        installer.installFromNpm({
          packageNameOrTarball: "prismux-plugin-community",
          ignoreScripts: true,
          distribution: "managed",
        }),
      PermissionAuditRequiredError,
    );

    const installed = await installer.installFromNpm({
      packageNameOrTarball: "prismux-plugin-community",
      ignoreScripts: true,
      distribution: "managed",
      confirmedAudit: true,
    });
    NodeAssert.ok(primaryHits >= 1);
    NodeAssert.ok(fallbackHits >= 2);
    NodeAssert.equal(installed.usedFallbackRegistry, true);
    NodeAssert.equal(installed.distribution, "managed");
    NodeAssert.equal(installed.manifest.id, "community-demo");
    NodeAssert.equal(NodeFS.existsSync(markerPath), false, "postinstall script MUST NEVER run");
    NodeAssert.deepEqual(installed.ignoredInstallScripts, ["preinstall", "postinstall", "prepare"]);
    NodeAssert.equal(installed.audit.severity, "warning");
    NodeAssert.equal(installed.audit.requiresExplicitConfirmation, true);
    NodeAssert.equal(
      NodeFS.existsSync(NodePath.join(pluginsDir, "community-demo", "dist", "index.js")),
      true,
    );

    // 2. Tar-Slip `../escape.txt` MUST be rejected
    await NodeAssert.rejects(
      () =>
        installer.installFromNpm({
          packageNameOrTarball: "prismux-plugin-evil",
          ignoreScripts: true,
          distribution: "managed",
        }),
      TarSecurityError,
    );
    NodeAssert.equal(NodeFS.existsSync(escapedTargetPath), false);

    // 3. Symlink entry MUST be rejected
    await NodeAssert.rejects(
      () =>
        installer.installFromNpm({
          packageNameOrTarball: "prismux-plugin-symlink",
          ignoreScripts: true,
          distribution: "managed",
        }),
      TarSecurityError,
    );

    // 4. peerDependencies-only package MUST be rejected
    await NodeAssert.rejects(
      () =>
        installer.installFromNpm({
          packageNameOrTarball: "prismux-plugin-peer-only",
          ignoreScripts: true,
          distribution: "managed",
        }),
      EngineIncompatibleError,
    );

    const approvals = buildPermissionAuditCard({
      id: "atoll",
      version: "1.0.0",
      realms: ["daemon"],
      permissions: ["approvals:respond"],
      modelVisible: false,
    });
    NodeAssert.equal(approvals.requiresExplicitConfirmation, true);
    NodeAssert.equal(approvals.permissions[0]?.elevated, true);
    NodeAssert.ok(approvals.warnings.some((warning) => warning.includes("单次审批")));

    // 5. modelVisible: true without confirmedAudit MUST be rejected
    const auditCard = buildPermissionAuditCard({
      id: "thirdparty-tools",
      version: "1.0.0",
      realms: ["daemon"],
      permissions: ["hooks:intercept", "network:outbound"],
      modelVisible: true,
    });
    NodeAssert.equal(auditCard.severity, "warning");
    NodeAssert.equal(auditCard.requiresExplicitConfirmation, true);
    NodeAssert.ok(auditCard.permissions.some((item) => item.labelZh.includes("拦截")));

    await NodeAssert.rejects(
      () =>
        installer.installFromNpm({
          packageNameOrTarball: "@thirdparty/prismux-plugin-tools",
          ignoreScripts: true,
          distribution: "managed",
        }),
      PermissionAuditRequiredError,
    );
    NodeAssert.equal(NodeFS.existsSync(NodePath.join(pluginsDir, "thirdparty-tools")), false);

    // 6. modelVisible: true WITH confirmedAudit: true succeeds & writes distribution="managed"
    const confirmedInstall = await installer.installFromNpm({
      packageNameOrTarball: "@thirdparty/prismux-plugin-tools",
      ignoreScripts: true,
      distribution: "managed",
      confirmedAudit: true,
    });
    NodeAssert.equal(confirmedInstall.manifest.id, "thirdparty-tools");
    NodeAssert.equal(confirmedInstall.distribution, "managed");
    NodeAssert.equal(confirmedInstall.audit.severity, "warning");
    const onDiskMeta = await installer.getInstalledRecord("thirdparty-tools");
    NodeAssert.equal(onDiskMeta?.distribution, "managed");

    // 7. Uninstall removes installed directory cleanly
    await installer.uninstall("thirdparty-tools");
    NodeAssert.equal(NodeFS.existsSync(NodePath.join(pluginsDir, "thirdparty-tools")), false);
    NodeAssert.equal(await installer.getInstalledRecord("thirdparty-tools"), null);

    // 8. GitHub topic search (`prismux-plugin`)
    let requestedSearchUrl = "";
    const communityList = await searchCommunityPlugins("prismux-plugin", async (url) => {
      requestedSearchUrl = url;
      return {
        ok: true,
        status: 200,
        async json() {
          return {
            items: [
              {
                full_name: "community/prismux-plugin-awesome",
                name: "prismux-plugin-awesome",
                description: "Awesome plugin",
                html_url: "https://github.com/community/prismux-plugin-awesome",
                stargazers_count: 42,
                topics: ["prismux-plugin"],
                default_branch: "main",
                updated_at: "2026-11-22T00:00:00Z",
              },
            ],
          };
        },
      };
    });
    NodeAssert.match(requestedSearchUrl, /topic%3Aprismux-plugin/);
    NodeAssert.equal(communityList.length, 1);
    NodeAssert.equal(communityList[0]?.name, "prismux-plugin-awesome");
    NodeAssert.equal(communityList[0]?.stars, 42);
  } finally {
    await closeHttpServer(primary.server);
    await closeHttpServer(fallback.server);
    NodeFS.rmSync(workDir, { recursive: true, force: true });
  }
});

test("CordisStreamingInstaller security edge cases: ustar prefix, PAX paths, small chunks, hardlinks, package/../escape, ECONNREFUSED fallback, and HTTP topic search", async () => {
  const workDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "prismux-edge-inst-"));
  const pluginsDir = NodePath.join(workDir, "plugins");

  try {
    // Build a tarball exercising ustar `prefix`, PAX extended `path`, and chunked 7-byte streaming
    const longSubPath = `nested/${"segment-".repeat(12)}entry.js`;
    const paxTarball = createGzipTestTarball([
      {
        path: "package/package.json",
        content: JSON.stringify({
          name: "prismux-plugin-pax",
          version: "1.0.0",
          engines: { prismux: ">=0.1.0 <2.0.0" },
        }),
      },
      {
        path: "plugin.manifest.json",
        prefix: "package",
        content: JSON.stringify({
          id: "pax-demo",
          version: "1.0.0",
          realms: ["ui"],
          permissions: ["ui:panel"],
          modelVisible: false,
        }),
      },
      {
        path: "PaxHeader/long",
        typeflag: "x",
        content: createPaxRecord("path", `package/${longSubPath}`),
      },
      {
        path: "placeholder",
        content: "export const longPathOk = true;\n",
      },
    ]);

    const pkgEscapeTarball = createGzipTestTarball([
      {
        path: "package/../escape.txt",
        content: "nope",
      },
    ]);

    const hardlinkTarball = createGzipTestTarball([
      {
        path: "package/package.json",
        content: JSON.stringify({
          name: "prismux-plugin-hardlink",
          version: "1.0.0",
          engines: { prismux: ">=0.1.0 <2.0.0" },
        }),
      },
      {
        path: "package/hard",
        typeflag: "1",
        linkname: "package/package.json",
      },
    ]);

    // Reserve and immediately close a port so primary triggers real ECONNREFUSED network error
    const deadServer = await startHttpServer((_req, res) => res.end());
    const deadPrimaryUrl = deadServer.baseUrl;
    await closeHttpServer(deadServer.server);

    const fallbackAndGithub = await startHttpServer((req, res) => {
      const reqUrl = req.url ?? "/";
      if (reqUrl === "/prismux-plugin-pax") {
        res.statusCode = 200;
        res.setHeader("content-type", "application/json");
        res.end(
          JSON.stringify({
            name: "prismux-plugin-pax",
            "dist-tags": { latest: "1.0.0" },
            versions: {
              "1.0.0": {
                version: "1.0.0",
                dist: {
                  tarball: "/tar/pax.tgz",
                  integrity: `sha512-${NodeCrypto.createHash("sha512").update(paxTarball).digest("base64")}`,
                },
              },
            },
          }),
        );
        return;
      }
      if (reqUrl === "/tar/pax.tgz") {
        res.statusCode = 200;
        // Stream in tiny 7-byte chunks to exercise tar header/body boundary assembly
        const stream = new NodeStream.Readable({ read() {} });
        let offset = 0;
        const pushNext = () => {
          if (offset >= paxTarball.length) {
            stream.push(null);
            return;
          }
          stream.push(paxTarball.subarray(offset, offset + 7));
          offset += 7;
          setImmediate(pushNext);
        };
        pushNext();
        stream.pipe(res);
        return;
      }
      if (reqUrl === "/tar/pkg-escape.tgz") {
        res.statusCode = 200;
        res.end(pkgEscapeTarball);
        return;
      }
      if (reqUrl === "/tar/hardlink.tgz") {
        res.statusCode = 200;
        res.end(hardlinkTarball);
        return;
      }
      if (reqUrl.startsWith("/search/repositories?")) {
        res.statusCode = 200;
        res.setHeader("content-type", "application/json");
        res.end(
          JSON.stringify({
            items: [
              {
                full_name: "org/prismux-plugin-http",
                name: "prismux-plugin-http",
                description: "From HTTP mock",
                html_url: "https://github.com/org/prismux-plugin-http",
                stargazers_count: 7,
                topics: ["prismux-plugin"],
                default_branch: "main",
                updated_at: "2026-11-22T01:00:00Z",
              },
            ],
          }),
        );
        return;
      }
      res.statusCode = 404;
      res.end();
    });

    try {
      const installer = new CordisStreamingInstaller({
        pluginsDir,
        hostVersion: "0.1.0",
        defaultRegistryUrl: deadPrimaryUrl,
        defaultFallbackRegistryUrl: fallbackAndGithub.baseUrl,
        githubApiBaseUrl: fallbackAndGithub.baseUrl,
        allowInsecureLoopbackForTesting: true,
      });

      const installed = await installer.installFromNpm({
        packageNameOrTarball: "prismux-plugin-pax",
        ignoreScripts: true,
        distribution: "managed",
      });
      NodeAssert.equal(installed.usedFallbackRegistry, true);
      NodeAssert.equal(installed.distribution, "managed");
      NodeAssert.equal(NodeFS.existsSync(NodePath.join(pluginsDir, "pax-demo", longSubPath)), true);

      await NodeAssert.rejects(
        () =>
          installer.installFromNpm({
            packageNameOrTarball: `${fallbackAndGithub.baseUrl}/tar/pkg-escape.tgz`,
            expectedSha256: NodeCrypto.createHash("sha256").update(pkgEscapeTarball).digest("hex"),
            ignoreScripts: true,
            distribution: "managed",
          }),
        TarSecurityError,
      );

      await NodeAssert.rejects(
        () =>
          installer.installFromNpm({
            packageNameOrTarball: `${fallbackAndGithub.baseUrl}/tar/hardlink.tgz`,
            expectedSha256: NodeCrypto.createHash("sha256").update(hardlinkTarball).digest("hex"),
            ignoreScripts: true,
            distribution: "managed",
          }),
        TarSecurityError,
      );

      const viaHttp = await installer.searchCommunityPlugins("prismux-plugin");
      NodeAssert.equal(viaHttp.length, 1);
      NodeAssert.equal(viaHttp[0]?.name, "prismux-plugin-http");
    } finally {
      await closeHttpServer(fallbackAndGithub.server);
    }
  } finally {
    NodeFS.rmSync(workDir, { recursive: true, force: true });
  }
});

test("EncryptedPluginCredentialStore: isolated <plugin-id>.enc, ChaCha20-Poly1305, 0600 mode, and cross-plugin key isolation", async () => {
  const dataDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "prismux-cred-iso-"));
  try {
    const store = new EncryptedPluginCredentialStore({
      dataDir,
      masterKey: "prismux-super-secret-master-key-material",
    });

    // Reject path traversal in pluginId
    NodeAssert.throws(() => store.openForPlugin("../other"), PluginCredentialError);
    NodeAssert.throws(() => store.openForPlugin("a/b"), PluginCredentialError);
    NodeAssert.throws(() => store.openForPlugin("a\\b"), PluginCredentialError);
    NodeAssert.throws(() => store.openForPlugin(".."), PluginCredentialError);

    const handleA = store.openForPlugin("plugin-alpha");
    const handleB = store.openForPlugin("plugin-beta");

    await Promise.all([
      handleA.set("apiKey", "alpha-secret-token-123"),
      handleA.set("endpoint", "https://alpha.local"),
      handleB.set("apiKey", "beta-secret-token-999"),
    ]);

    NodeAssert.equal(await handleA.get("apiKey"), "alpha-secret-token-123");
    NodeAssert.equal(await handleA.get("endpoint"), "https://alpha.local");
    NodeAssert.equal(await handleB.get("apiKey"), "beta-secret-token-999");

    const fileA = store.getCredentialFilePath("plugin-alpha");
    const fileB = store.getCredentialFilePath("plugin-beta");
    NodeAssert.equal(NodeFS.existsSync(fileA), true);
    NodeAssert.equal(NodeFS.existsSync(fileB), true);

    const rawA = NodeFS.readFileSync(fileA);
    const rawB = NodeFS.readFileSync(fileB);
    NodeAssert.equal(rawA.toString("utf8").includes("alpha-secret-token-123"), false);
    NodeAssert.equal(rawB.toString("utf8").includes("beta-secret-token-999"), false);

    if (NodePath.sep !== "\\") {
      NodeAssert.equal(NodeFS.statSync(fileA).mode & 0o777, 0o600);
      NodeAssert.equal(NodeFS.statSync(fileB).mode & 0o777, 0o600);
    }

    // Physical cross-plugin isolation: plugin A key CANNOT decrypt plugin B file
    NodeAssert.throws(() => store.decryptRawForPlugin("plugin-alpha", rawB), PluginCredentialError);

    // Even overwriting plugin-alpha.enc with plugin-beta.enc MUST fail authentication
    NodeFS.copyFileSync(fileB, fileA);
    await NodeAssert.rejects(() => handleA.get("apiKey"), PluginCredentialError);

    // Restore valid plugin-alpha file by rewriting and verify delete + tamper detection
    NodeFS.writeFileSync(fileA, rawA);
    await handleA.delete("endpoint");
    NodeAssert.equal(await handleA.get("endpoint"), null);
    NodeAssert.equal(await handleA.get("apiKey"), "alpha-secret-token-123");

    const tamperedA = NodeFS.readFileSync(fileA);
    tamperedA[tamperedA.length - 1] = (tamperedA[tamperedA.length - 1]! ^ 0x01) & 0xff;
    NodeFS.writeFileSync(fileA, tamperedA);
    await NodeAssert.rejects(() => handleA.get("apiKey"), PluginCredentialError);
  } finally {
    NodeFS.rmSync(dataDir, { recursive: true, force: true });
  }
});

test("SemVer prerelease host compatibility: 0.1.2-preview.2 satisfies >=0.1.0-0 <2.0.0 and >=0.1.0 <2.0.0 without bypassing upper bounds", () => {
  // Prerelease opt-in on lower bound matches subsequent preview tuples
  NodeAssert.equal(satisfiesSemverRange("0.1.2-preview.2", ">=0.1.0-0 <2.0.0"), true);
  NodeAssert.equal(satisfiesSemverRange("0.1.9-rc.1", ">=0.1.0-0 <2.0.0"), true);
  // Exclusive upper-bound prereleases remain blocked
  NodeAssert.equal(satisfiesSemverRange("2.0.0-alpha.1", ">=0.1.0-0 <2.0.0"), false);
  NodeAssert.equal(satisfiesSemverRange("2.0.0-alpha.1", ">=0.1.0 <2.0.0"), false);

  // Prerelease host evaluating standard plugin ranges
  NodeAssert.equal(
    checkTopLevelEngineCompatibility({ prismux: ">=0.1.0-0 <2.0.0" }, "0.1.2-preview.2").compatible,
    true,
  );
  NodeAssert.equal(
    checkTopLevelEngineCompatibility({ prismux: ">=0.1.0 <2.0.0" }, "0.1.2-preview.2").compatible,
    true,
  );
  NodeAssert.equal(
    checkTopLevelEngineCompatibility({ prismux: "^0.1.0" }, "0.1.2-preview.2").compatible,
    true,
  );
  // Strict bounds still enforced on prerelease hosts
  NodeAssert.equal(
    checkTopLevelEngineCompatibility({ prismux: ">=0.1.0 <2.0.0" }, "0.1.0-preview.1").compatible,
    false,
  );
  NodeAssert.equal(
    checkTopLevelEngineCompatibility({ prismux: ">=0.1.0 <2.0.0" }, "2.0.0-alpha.1").compatible,
    false,
  );
  NodeAssert.equal(
    checkTopLevelEngineCompatibility({ prismux: "^2.0.0" }, "0.1.2-preview.2").compatible,
    false,
  );
});

test("CordisStreamingInstaller: unwraps official npm .wb-plugin wrappers, blocks deprecated entries, and supports local archive + snapshot rollback", async () => {
  const workDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "prismux-wrapper-rollback-"));
  try {
    const pluginsDir = NodePath.join(workDir, "plugins");
    const installer = new CordisStreamingInstaller({
      pluginsDir,
      hostVersion: "0.1.2-preview.2",
      allowInsecureLoopbackForTesting: true,
    });

    // 1. Deprecated official entry is strictly rejected
    const deprecatedEntry: OfficialPluginCatalogEntry = {
      id: "pet",
      packageName: "@prismux/plugin-pet",
      version: "0.1.2-preview.1",
      description: "Deprecated pet plugin",
      engines: { prismux: ">=0.1.0-0 <2.0.0" },
      realms: ["ui"],
      permissions: [],
      modelVisible: false,
      sha256: "0".repeat(64),
      status: "deprecated",
    };
    await NodeAssert.rejects(
      () => installer.installOfficialEntry(deprecatedEntry, Buffer.from("dummy")),
      PluginDeprecatedError,
    );

    // 2. Official npm wrapper tarball containing a nested `.wb-plugin` unpacks real dist/index.js
    const innerWbV1 = createGzipTestTarball([
      {
        path: "package.json",
        content: JSON.stringify({
          name: "@prismux/plugin-qq",
          version: "0.1.2-preview.1",
          main: "./dist/index.js",
          engines: { prismux: ">=0.1.0-0 <2.0.0" },
        }),
      },
      {
        path: "plugin.manifest.json",
        content: JSON.stringify({
          id: "qq",
          version: "0.1.2-preview.1",
          realms: ["daemon", "ui"],
          permissions: ["network:outbound"],
          modelVisible: false,
        }),
      },
      {
        path: "dist/index.js",
        content: "export const marker = 'v1-unwrapped'; export function apply() {}\n",
      },
    ]);
    const wrapperNpmTgz = createGzipTestTarball([
      {
        path: "package/package.json",
        content: JSON.stringify({
          name: "prismux-plugin-qq",
          version: "0.1.2-preview.1",
          bin: { "prismux-plugin-qq": "bin/install.mjs" },
          engines: { prismux: ">=0.1.0-0 <2.0.0" },
          scripts: { postinstall: "echo must-never-run" },
        }),
      },
      {
        path: "package/plugin.manifest.json",
        content: JSON.stringify({
          id: "qq",
          version: "0.1.2-preview.1",
          realms: ["daemon", "ui"],
          permissions: ["network:outbound"],
          modelVisible: false,
        }),
      },
      {
        path: "package/prismux-plugin-qq-0.1.2-preview.1.wb-plugin",
        content: innerWbV1,
      },
    ]);

    const wrapperSha512 = `sha512-${NodeCrypto.createHash("sha512").update(wrapperNpmTgz).digest("base64")}`;
    const registry = await startHttpServer((req, res) => {
      if (req.url === "/prismux-plugin-qq") {
        res.statusCode = 200;
        res.setHeader("content-type", "application/json");
        res.end(
          JSON.stringify({
            name: "prismux-plugin-qq",
            "dist-tags": { latest: "0.1.2-preview.1" },
            versions: {
              "0.1.2-preview.1": {
                version: "0.1.2-preview.1",
                engines: { prismux: ">=0.1.0-0 <2.0.0" },
                dist: {
                  tarball: `${registry.baseUrl}/tarballs/prismux-plugin-qq-0.1.2-preview.1.tgz`,
                  integrity: wrapperSha512,
                },
              },
            },
          }),
        );
        return;
      }
      if (req.url === "/tarballs/prismux-plugin-qq-0.1.2-preview.1.tgz") {
        res.statusCode = 200;
        res.end(wrapperNpmTgz);
        return;
      }
      res.statusCode = 404;
      res.end();
    });

    try {
      // Outer wrapper declares postinstall script -> must require audit confirmation first
      await NodeAssert.rejects(
        () =>
          installer.installFromNpm({
            packageNameOrTarball: "prismux-plugin-qq",
            registryUrl: registry.baseUrl,
            fallbackRegistryUrl: registry.baseUrl,
            expectedPluginId: "qq",
            ignoreScripts: true,
            distribution: "managed",
          }),
        PermissionAuditRequiredError,
      );

      const installedV1 = await installer.installFromNpm({
        packageNameOrTarball: "prismux-plugin-qq",
        registryUrl: registry.baseUrl,
        fallbackRegistryUrl: registry.baseUrl,
        expectedPluginId: "qq",
        ignoreScripts: true,
        distribution: "managed",
        confirmedAudit: true,
      });
      NodeAssert.equal(installedV1.manifest.id, "qq");
      NodeAssert.equal(installedV1.manifest.version, "0.1.2-preview.1");
      NodeAssert.equal(installedV1.distribution, "managed");
      NodeAssert.equal(installedV1.packageName, "@prismux/plugin-qq");
      NodeAssert.deepEqual(installedV1.ignoredInstallScripts, ["postinstall"]);
      NodeAssert.ok(NodeFS.existsSync(NodePath.join(installedV1.installPath, "dist", "index.js")));
      NodeAssert.match(
        NodeFS.readFileSync(NodePath.join(installedV1.installPath, "dist", "index.js"), "utf8"),
        /v1-unwrapped/,
      );

      // 3. Upgrade via installLocalArchive to v2 and verify previous snapshot + rollback
      const innerWbV2 = createGzipTestTarball([
        {
          path: "package.json",
          content: JSON.stringify({
            name: "@prismux/plugin-qq",
            version: "0.1.2-preview.2",
            main: "./dist/index.js",
            engines: { prismux: ">=0.1.0 <2.0.0" },
          }),
        },
        {
          path: "plugin.manifest.json",
          content: JSON.stringify({
            id: "qq",
            version: "0.1.2-preview.2",
            realms: ["daemon", "ui"],
            permissions: ["network:outbound"],
            modelVisible: false,
          }),
        },
        {
          path: "dist/index.js",
          content: "export const marker = 'v2-upgraded'; export function apply() {}\n",
        },
      ]);

      const installedV2 = await installer.installLocalArchive(innerWbV2, {
        fileName: "prismux-plugin-qq-0.1.2-preview.2.wb-plugin",
      });
      NodeAssert.equal(installedV2.manifest.version, "0.1.2-preview.2");
      NodeAssert.equal(installedV2.previousVersion, "0.1.2-preview.1");
      NodeAssert.deepEqual(installer.listSnapshots("qq"), ["0.1.2-preview.1"]);
      NodeAssert.match(
        NodeFS.readFileSync(NodePath.join(installedV2.installPath, "dist", "index.js"), "utf8"),
        /v2-upgraded/,
      );

      const rolledBack = await installer.rollback("qq", "0.1.2-preview.1");
      NodeAssert.equal(rolledBack.manifest.version, "0.1.2-preview.1");
      NodeAssert.equal(rolledBack.previousVersion, "0.1.2-preview.2");
      NodeAssert.match(
        NodeFS.readFileSync(NodePath.join(rolledBack.installPath, "dist", "index.js"), "utf8"),
        /v1-unwrapped/,
      );

      // 4. Uninstall cleans both plugin dir and snapshots dir
      await installer.uninstall("qq");
      NodeAssert.equal(NodeFS.existsSync(NodePath.join(pluginsDir, "qq")), false);
      NodeAssert.deepEqual(installer.listSnapshots("qq"), []);
    } finally {
      await closeHttpServer(registry.server);
    }
  } finally {
    NodeFS.rmSync(workDir, { recursive: true, force: true });
  }
});

test("CordisPluginHost: concurrent mount/remount/unmount on same pluginId serializes cleanly with zero residual resources", async () => {
  const host = new CordisPluginHost("daemon");
  const credentials: PluginCredentialsHandle = {
    async get() {
      return null;
    },
    async set() {},
    async delete() {},
  };

  let disposeCount = 0;
  const manifest: PluginManifest = {
    id: "concurrent-demo",
    version: "1.0.0",
    realms: ["daemon"],
    permissions: ["hooks:subscribe"],
    modelVisible: false,
  };
  const record: InstalledPluginRecord = {
    manifest,
    packageName: "prismux-plugin-concurrent-demo",
    distribution: "managed",
    enabled: true,
    installPath: "/tmp/concurrent-demo",
    installedAt: 1_700_000_000_000,
  };

  const started = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const makeModule = (first: boolean): CordisPluginModule => ({
    manifest,
    async apply(ctx) {
      ctx.registerRoute?.("GET", "/v1/concurrent/status", () => ({ ok: true }));
      ctx.onHook?.("Notification", () => undefined);
      ctx.setInterval(() => undefined, 60_000);
      ctx.effect(() => {
        disposeCount += 1;
      });
      if (first) {
        started.resolve();
        await release.promise;
      } else {
        NodeAssert.equal(disposeCount, 1);
      }
    },
  });

  const first = host.mountPlugin(record, makeModule(true), credentials);
  await started.promise;
  const second = host.mountPlugin(record, makeModule(false), credentials);
  const last = host.unmountPlugin("concurrent-demo");
  NodeAssert.equal(disposeCount, 0);
  release.resolve();
  await Promise.all([first, second, last]);

  NodeAssert.equal(host.isMounted("concurrent-demo"), false);
  NodeAssert.equal(disposeCount, 2, "both mounted scopes must have been cleanly disposed");
  NodeAssert.deepEqual(host.getActiveResourceCounts(), {
    routes: 0,
    hooks: 0,
    panels: 0,
    styles: 0,
    timers: 0,
    effects: 0,
  });
});

test("CordisPluginHost & CordisStreamingInstaller: plugin upgrades preserve persistent plugin-data, migrate legacy installPath/snapshots losslessly, and separate uninstall purge semantics", async () => {
  const workDir = NodeFS.mkdtempSync(
    NodePath.join(NodeOS.tmpdir(), "prismux-plugin-data-persist-"),
  );
  const pluginsDir = NodePath.join(workDir, "plugins");
  const pluginDataRoot = NodePath.join(workDir, "plugin-data");
  NodeFS.mkdirSync(pluginsDir, { recursive: true });

  const makeArchive = (version: string, marker: string) => {
    const manifest: PluginManifest = {
      id: "qq",
      version,
      realms: ["daemon"],
      permissions: ["hooks:subscribe"],
      modelVisible: false,
    };
    const archiveBytes = NodeZlib.gzipSync(
      createTestUstarArchive([
        {
          path: "package/package.json",
          content: JSON.stringify({
            name: "@prismux/plugin-qq",
            version,
            engines: { prismux: ">=0.1.0" },
            prismux: manifest,
          }),
        },
        {
          path: "package/plugin.manifest.json",
          content: JSON.stringify(manifest),
        },
        {
          path: "package/dist/index.js",
          content: `export const marker = "${marker}";\n`,
        },
      ]),
    );
    const sha256 = NodeCrypto.createHash("sha256").update(archiveBytes).digest("hex");
    return { manifest, archiveBytes, sha256 };
  };

  try {
    const installer = new CordisStreamingInstaller({
      pluginsDir,
      pluginDataRoot,
      hostVersion: "0.2.9",
    });
    const host = new CordisPluginHost("daemon", { pluginDataRoot });
    const credentials: PluginCredentialsHandle = {
      async get() {
        return null;
      },
      async set() {},
      async delete() {},
    };

    // 1. Install v1 and verify ctx.dataDir resolves to decoupled plugin-data/qq
    const v1 = makeArchive("0.2.8", "v1-code");
    const installedV1 = await installer.installOfficialEntry(
      {
        id: "qq",
        packageName: "@prismux/plugin-qq",
        version: "0.2.8",
        engines: { prismux: ">=0.1.0" },
        status: "verified",
        downloadUrl: "https://example.invalid/qq-0.2.8.wb-plugin",
        sha256: v1.sha256,
        realms: ["daemon"],
        permissions: ["hooks:subscribe"],
        modelVisible: false,
        description: "QQ test v1",
      },
      v1.archiveBytes,
      { confirmedAudit: true, hostVersion: "0.2.9" },
    );

    let capturedDataDirV1: string | undefined;
    await host.mountPlugin(
      installedV1,
      {
        manifest: v1.manifest,
        apply(ctx: CordisPluginContext) {
          capturedDataDirV1 = ctx.dataDir;
          NodeFS.mkdirSync(NodePath.join(ctx.dataDir!, "runtime-data"), { recursive: true });
          NodeFS.writeFileSync(
            NodePath.join(ctx.dataDir!, "onebot-config.json"),
            JSON.stringify({
              mode: "forward-ws",
              wsUrl: "ws://127.0.0.1:3021",
              ownerQqId: "3922300018",
              authorizedGroups: ["111222333"],
            }),
            "utf8",
          );
          NodeFS.writeFileSync(
            NodePath.join(ctx.dataDir!, "runtime-data", "mode-settings.json"),
            JSON.stringify({
              activeMode: "wsl-linux",
              wslDistro: "Ubuntu-24.04",
              licenseAccepted: true,
            }),
            "utf8",
          );
        },
      },
      credentials,
    );

    const expectedDataDir = NodePath.resolve(pluginDataRoot, "qq");
    NodeAssert.equal(capturedDataDirV1, expectedDataDir);
    NodeAssert.notEqual(capturedDataDirV1, installedV1.installPath);

    // 2. Simulate legacy user data left inside old plugins/qq + an older snapshot
    //    AND verify newer files in plugin-data/qq are NEVER overwritten by legacy copies!
    NodeFS.writeFileSync(
      NodePath.join(installedV1.installPath, "onebot-config.json"),
      JSON.stringify({ ownerQqId: "OLD_SHOULD_NOT_OVERWRITE" }),
      "utf8",
    );
    NodeFS.mkdirSync(NodePath.join(installedV1.installPath, "runtime-data"), { recursive: true });
    NodeFS.writeFileSync(
      NodePath.join(installedV1.installPath, "runtime-data", "legacy-cache.txt"),
      "migrated-from-old-install-dir",
      "utf8",
    );
    const oldSnapDir = NodePath.join(pluginsDir, ".snapshots", "qq", "0.2.7", "runtime-data");
    NodeFS.mkdirSync(oldSnapDir, { recursive: true });
    NodeFS.writeFileSync(
      NodePath.join(oldSnapDir, "snapshot-only.txt"),
      "migrated-from-snapshot",
      "utf8",
    );

    // 3. Atomically upgrade to v2
    await host.unmountPlugin("qq");
    const v2 = makeArchive("0.2.9", "v2-code");
    const installedV2 = await installer.installOfficialEntry(
      {
        id: "qq",
        packageName: "@prismux/plugin-qq",
        version: "0.2.9",
        engines: { prismux: ">=0.1.0" },
        status: "verified",
        downloadUrl: "https://example.invalid/qq-0.2.9.wb-plugin",
        sha256: v2.sha256,
        realms: ["daemon"],
        permissions: ["hooks:subscribe"],
        modelVisible: false,
        description: "QQ test v2",
      },
      v2.archiveBytes,
      { confirmedAudit: true, hostVersion: "0.2.9" },
    );

    NodeAssert.match(
      NodeFS.readFileSync(NodePath.join(installedV2.installPath, "dist", "index.js"), "utf8"),
      /v2-code/,
    );

    let capturedDataDirV2: string | undefined;
    await host.mountPlugin(
      installedV2,
      {
        manifest: v2.manifest,
        apply(ctx: CordisPluginContext) {
          capturedDataDirV2 = ctx.dataDir;
        },
      },
      credentials,
    );

    NodeAssert.equal(capturedDataDirV2, expectedDataDir);
    // All existing user config survived upgrade untouched & was NOT clobbered by legacy copy
    const onebotCfg = JSON.parse(
      NodeFS.readFileSync(NodePath.join(expectedDataDir, "onebot-config.json"), "utf8"),
    ) as { ownerQqId: string; authorizedGroups: string[] };
    NodeAssert.equal(onebotCfg.ownerQqId, "3922300018");
    NodeAssert.deepEqual(onebotCfg.authorizedGroups, ["111222333"]);
    const modeCfg = JSON.parse(
      NodeFS.readFileSync(
        NodePath.join(expectedDataDir, "runtime-data", "mode-settings.json"),
        "utf8",
      ),
    ) as { activeMode: string; wslDistro: string; licenseAccepted: boolean };
    NodeAssert.equal(modeCfg.activeMode, "wsl-linux");
    NodeAssert.equal(modeCfg.wslDistro, "Ubuntu-24.04");
    NodeAssert.equal(modeCfg.licenseAccepted, true);
    // Missing legacy files were migrated cleanly from old installPath & snapshot
    NodeAssert.equal(
      NodeFS.readFileSync(
        NodePath.join(expectedDataDir, "runtime-data", "legacy-cache.txt"),
        "utf8",
      ),
      "migrated-from-old-install-dir",
    );
    NodeAssert.equal(
      NodeFS.readFileSync(
        NodePath.join(expectedDataDir, "runtime-data", "snapshot-only.txt"),
        "utf8",
      ),
      "migrated-from-snapshot",
    );
    // Package-owned code/metadata MUST NOT leak into plugin-data/qq
    NodeAssert.equal(NodeFS.existsSync(NodePath.join(expectedDataDir, "package.json")), false);
    NodeAssert.equal(NodeFS.existsSync(NodePath.join(expectedDataDir, "dist")), false);
    NodeAssert.equal(
      NodeFS.existsSync(NodePath.join(expectedDataDir, ".prismux-install.json")),
      false,
    );

    // 4. Default uninstall removes code + snapshots while preserving persistent plugin-data
    await host.uninstallPlugin("qq");
    await installer.uninstall("qq");
    NodeAssert.equal(NodeFS.existsSync(NodePath.join(pluginsDir, "qq")), false);
    NodeAssert.equal(NodeFS.existsSync(NodePath.join(expectedDataDir, "onebot-config.json")), true);

    // 5. Explicit purgeData: true removes persistent plugin-data
    await installer.uninstall("qq", { purgeData: true });
    NodeAssert.equal(NodeFS.existsSync(expectedDataDir), false);

    // 6. Direct helper coverage: derived path + idempotent migration
    NodeAssert.equal(
      resolvePluginDataDir("demo", { installPath: NodePath.join(workDir, "plugins", "demo") }),
      NodePath.join(workDir, "plugin-data", "demo"),
    );
    const noopMigration = migrateLegacyPluginDataDir({
      pluginId: "demo",
      targetDataDir: NodePath.join(workDir, "plugin-data", "demo"),
    });
    NodeAssert.deepEqual(noopMigration.migratedFiles, []);
  } finally {
    NodeFS.rmSync(workDir, { recursive: true, force: true });
  }
});

test("CordisPluginHost forwards unmount reason (upgrade vs host_exit vs disable vs uninstall) to effect disposers", async () => {
  const workDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "prismux-unmount-reason-"));
  try {
    const credStore = new EncryptedPluginCredentialStore({
      dataDir: workDir,
      masterKey: "unit-test-master-key-32-bytes-ok",
    });
    const host = new CordisPluginHost("daemon");
    const observedReasons: Array<string | undefined> = [];

    const demoManifest: PluginManifest = {
      id: "demo-reason",
      version: "0.1.0",
      realms: ["daemon"],
      permissions: ["hooks:subscribe"],
      modelVisible: false,
    };
    const record: InstalledPluginRecord = {
      manifest: demoManifest,
      packageName: "@prismux/plugin-demo-reason",
      distribution: "managed",
      enabled: true,
      installPath: NodePath.join(workDir, "plugins", "demo-reason"),
      installedAt: 1_700_000_000_000,
    };
    const mod: CordisPluginModule = {
      manifest: demoManifest,
      apply(ctx) {
        ctx.effect((reason) => {
          observedReasons.push(reason);
        });
      },
    };

    await host.mountPlugin(record, mod, credStore.openForPlugin("demo-reason"));
    await host.unmountPlugin("demo-reason", { reason: "upgrade" });
    await host.mountPlugin(record, mod, credStore.openForPlugin("demo-reason"));
    await host.unmountPlugin("demo-reason", { reason: "host_exit" });
    await host.mountPlugin(record, mod, credStore.openForPlugin("demo-reason"));
    await host.unmountPlugin("demo-reason", { reason: "disable" });
    await host.mountPlugin(record, mod, credStore.openForPlugin("demo-reason"));
    await host.uninstallPlugin("demo-reason");

    NodeAssert.deepEqual(observedReasons, ["upgrade", "host_exit", "disable", "uninstall"]);
  } finally {
    NodeFS.rmSync(workDir, { recursive: true, force: true });
  }
});

test("损坏的安装元数据不会阻断列表", async (t) => {
  const pluginsDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "bad-record-"));
  t.after(() => NodeFS.rmSync(pluginsDir, { recursive: true, force: true }));
  const installer = new CordisStreamingInstaller({ pluginsDir, hostVersion: "1.0.0" });
  for (const [id, raw] of [
    ["bad", "{"],
    ["invalid", "null"],
  ] as const) {
    NodeFS.mkdirSync(NodePath.join(pluginsDir, id));
    NodeFS.writeFileSync(NodePath.join(pluginsDir, id, ".prismux-install.json"), raw);
    NodeAssert.equal(await installer.getInstalledRecord(id), null);
  }
  NodeAssert.deepEqual(await installer.listInstalled(), []);
});
test("回滚与卸载按插件排队，失败释放锁", async (t) => {
  const pluginsDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "queue-"));
  t.after(() => NodeFS.rmSync(pluginsDir, { recursive: true, force: true }));
  const installer = new CordisStreamingInstaller({ pluginsDir, hostVersion: "1.0.0" });
  const gate = Promise.withResolvers<void>();
  const read = Promise.withResolvers<void>();
  installer.getInstalledRecord = async () => {
    read.resolve();
    await gate.promise;
    return null;
  };
  const rollback = NodeAssert.rejects(installer.rollback("qq"), /快照/);
  await read.promise;
  let done = false;
  const uninstall = installer.uninstall("qq").then(() => {
    done = true;
  });
  try {
    await installer.uninstall("other");
    await installer.uninstall("other");
    NodeAssert.equal(done, false);
  } finally {
    gate.resolve();
    await Promise.all([rollback, uninstall]);
  }
  NodeAssert.ok(done);
});

test("凭据原子写失败保留原值并清理临时文件", async (t) => {
  const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "atomic-cred-"));
  t.after(() => NodeFS.rmSync(dir, { recursive: true, force: true }));
  const { writePrivateFileAtomicSync } = await import("../index.js");
  const path = NodePath.join(dir, "record");
  writePrivateFileAtomicSync(path, "before");
  const fs = await import("node:fs");
  const { syncBuiltinESMExports } = await import("node:module");
  const failure = () => {
    throw Object.assign(new Error("写盘失败"), { code: "EIO" });
  };
  const mock = t.mock.method(fs.default, "fsyncSync", failure);
  syncBuiltinESMExports();
  try {
    NodeAssert.throws(() => writePrivateFileAtomicSync(path, "after"), /写盘失败/);
  } finally {
    mock.mock.restore();
    syncBuiltinESMExports();
  }
  NodeAssert.equal(NodeFS.readFileSync(path, "utf8"), "before");
  NodeAssert.deepEqual(fs.readdirSync(dir), ["record"]);
  if (NodePath.sep === "\\") {
    const rename = fs.renameSync;
    const codes = ["EBUSY", "EPERM", "EACCES"];
    const busy = t.mock.method(
      fs.default,
      "renameSync",
      (from: import("node:fs").PathLike, to: import("node:fs").PathLike) => {
        const code = codes.shift();
        if (code) throw Object.assign(new Error("占用"), { code });
        rename(from, to);
      },
    );
    syncBuiltinESMExports();
    try {
      writePrivateFileAtomicSync(path, "after");
      NodeAssert.equal(NodeFS.readFileSync(path, "utf8"), "after");
    } finally {
      busy.mock.restore();
      syncBuiltinESMExports();
    }
  }
});
