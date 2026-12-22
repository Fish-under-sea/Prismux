import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  unlinkSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { after, test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  assertPluginSelfUpdateAllowed,
  ChecksumMismatchError,
  CordisPluginHost,
  CordisStreamingInstaller,
  EncryptedPluginCredentialStore,
  ManagedPluginSelfUpdateError,
  type CordisPluginModule,
} from "@prismux/cordis-kernel";
import type { OfficialPluginCatalogEntry } from "@prismux/protocol";

function findRepoRoot(startDir: string): string {
  let cursor = resolve(startDir);
  while (true) {
    if (existsSync(join(cursor, "plugins-official", "catalog", "official.json"))) {
      return cursor;
    }
    const parent = dirname(cursor);
    if (parent === cursor) {
      throw new Error("Unable to locate Prismux monorepo root from test directory.");
    }
    cursor = parent;
  }
}

function getSanitizedNodeEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env };
  delete env["ELECTRON_RUN_AS_NODE"];
  delete env["ELECTRON_NO_ATTACH_CONSOLE"];
  return env;
}

const tempRoots: string[] = [];
const cleanupJunctions: string[] = [];

after(() => {
  for (const linkPath of cleanupJunctions) {
    try {
      if (existsSync(linkPath)) {
        const stat = lstatSync(linkPath);
        if (stat.isSymbolicLink()) {
          unlinkSync(linkPath);
        } else {
          rmSync(linkPath, { recursive: true, force: true });
        }
      }
    } catch {
      // Best-effort temp link cleanup
    }
  }

  for (const root of tempRoots) {
    try {
      rmSync(root, { recursive: true, force: true });
    } catch {
      // Best-effort temp dir cleanup
    }
  }
});

function createTempMarketRoot(): {
  repoRoot: string;
  tempRoot: string;
  archiveOutDir: string;
  pluginsDir: string;
  dataDir: string;
} {
  const here = dirname(fileURLToPath(import.meta.url));
  const repoRoot = findRepoRoot(here);
  const tempRoot = mkdtempSync(join(tmpdir(), "prismux-official-market-"));
  tempRoots.push(tempRoot);

  // NOTE: Intentionally NO node_modules/@prismux/protocol symlink here —
  // official plugins must load cleanly as zero-external-dependency ESM inside ~/.prismux/plugins/<id>/.
  const archiveOutDir = join(tempRoot, "archives");
  const pluginsDir = join(tempRoot, "plugins");
  const dataDir = join(tempRoot, "data");
  mkdirSync(archiveOutDir, { recursive: true });
  mkdirSync(pluginsDir, { recursive: true });
  mkdirSync(dataDir, { recursive: true });

  return { repoRoot, tempRoot, archiveOutDir, pluginsDir, dataDir };
}

function readRootPackageVersion(repoRoot: string): string {
  const pkgRaw = JSON.parse(readFileSync(join(repoRoot, "package.json"), "utf8")) as {
    version?: unknown;
  };
  if (typeof pkgRaw.version !== "string" || pkgRaw.version.trim().length === 0) {
    throw new Error("Root package.json is missing a valid version string.");
  }
  return pkgRaw.version.trim();
}

function packOfficialPluginArchive(
  repoRoot: string,
  pluginId: string,
  outDir: string,
  version: string,
): Buffer {
  const packScript = join(repoRoot, "scripts", "pack-plugin.ts");
  const pluginDir = join(repoRoot, "plugins-official", `plugin-${pluginId}`);
  execFileSync(process.execPath, [packScript, "--plugin", pluginDir, "--out", outDir], {
    cwd: repoRoot,
    env: getSanitizedNodeEnv(),
    encoding: "utf8",
  });
  const canonicalName = pluginId.startsWith("prismux-plugin-")
    ? `${pluginId}-${version}.wb-plugin`
    : `prismux-plugin-${pluginId}-${version}.wb-plugin`;
  const canonicalPath = join(outDir, canonicalName);
  if (existsSync(canonicalPath)) {
    return readFileSync(canonicalPath);
  }
  const legacyPath = join(outDir, `${pluginId}-${version}.wb-plugin`);
  return readFileSync(legacyPath);
}

test("official catalog metadata verifies active qq, composer-mascots & atoll plugins, documents retired pet/ssh/fishdock-hook, and deterministic .wb-plugin market install mounts/unmounts with zero residual and zero node_modules", async () => {
  const { repoRoot, archiveOutDir, pluginsDir, dataDir } = createTempMarketRoot();
  const rootVersion = readRootPackageVersion(repoRoot);
  const installer = new CordisStreamingInstaller({
    pluginsDir,
    hostVersion: rootVersion,
  });

  const catalogPath = join(repoRoot, "plugins-official", "catalog", "official.json");
  const catalog = await installer.loadOfficialCatalog(catalogPath);
  assert.equal(catalog.schemaVersion, 1);

  const entryById = new Map<string, OfficialPluginCatalogEntry>();
  for (const item of catalog.plugins) {
    entryById.set(item.id, item);
    assert.equal(item.status, "verified", `${item.id} must be verified in catalog`);
    assert.match(item.sha256 ?? "", /^[0-9a-f]{64}$/, `${item.id} must have sha256`);
    assert.ok((item.bytes ?? 0) > 0, `${item.id} must have positive bytes`);
  }

  assert.equal(catalog.plugins.length, 3);
  assert.equal(entryById.has("purge"), false);
  assert.equal(entryById.has("pet"), false);
  assert.equal(entryById.has("ssh"), false);
  assert.equal(entryById.has("fishdock-hook"), false);
  assert.ok(entryById.has("qq"), "Catalog must include qq");
  assert.ok(entryById.has("composer-mascots"), "Catalog must include composer-mascots");
  assert.ok(entryById.has("atoll"), "Catalog must include atoll");

  const retiredList = catalog.retiredPlugins ?? [];
  for (const retiredId of ["pet", "ssh", "fishdock-hook"]) {
    const retired = retiredList.find((item) => item.id === retiredId);
    assert.ok(retired !== undefined, `Catalog retiredPlugins must include ${retiredId}`);
    assert.equal(retired.status, "deprecated");
    assert.equal(retired.replacedByBuiltin, retiredId !== "fishdock-hook");
    assert.match(retired.noticeZh, /已停用/);
  }

  const host = new CordisPluginHost("daemon");
  const credStore = new EncryptedPluginCredentialStore({
    dataDir,
    masterKey: "official-plugins-market-test-master-key",
  });

  for (const targetId of ["qq", "composer-mascots", "atoll"] as const) {
    const entry = entryById.get(targetId);
    assert.ok(entry !== undefined);

    const archiveBytes = packOfficialPluginArchive(repoRoot, targetId, archiveOutDir, rootVersion);
    const actualSha256 = createHash("sha256").update(archiveBytes).digest("hex");

    // The catalog ships hashes of the RELEASED artifacts, while this test packs the
    // current working tree, so the two legitimately differ. Verify the catalog
    // contract structurally and install against the freshly packed digest instead.
    assert.equal(entry.version, rootVersion, `${targetId} catalog version must match repo`);
    const installEntry: OfficialPluginCatalogEntry = {
      ...entry,
      sha256: actualSha256,
      bytes: archiveBytes.byteLength,
    };

    const installed = await installer.installOfficialEntry(installEntry, archiveBytes, {
      confirmedAudit: targetId === "atoll",
    });
    assert.equal(installed.distribution, "managed");
    assert.equal(installed.manifest.id, targetId);
    assert.equal(installed.sha256, actualSha256);
    assert.throws(() => assertPluginSelfUpdateAllowed(installed), ManagedPluginSelfUpdateError);

    const installedPkg = JSON.parse(
      readFileSync(join(installed.installPath, "package.json"), "utf8"),
    ) as { main?: string };
    const entryUrl = pathToFileURL(
      join(installed.installPath, installedPkg.main ?? join("dist", "index.js")),
    ).href;
    const loadedRaw = (await import(entryUrl)) as Record<string, unknown>;
    assert.ok(loadedRaw["manifest"] !== undefined);
    assert.equal(typeof loadedRaw["apply"], "function");

    const pluginModule = loadedRaw as unknown as CordisPluginModule;
    await host.mountPlugin(installed, pluginModule, credStore.openForPlugin(installed.manifest.id));
    assert.equal(host.isMounted(targetId), true);
  }

  const mountedCounts = host.getActiveResourceCounts();
  assert.ok(mountedCounts.routes >= 9);
  assert.ok(mountedCounts.hooks >= 2);
  assert.ok(mountedCounts.effects >= 2);

  await host.unmountPlugin("atoll");
  await host.unmountPlugin("composer-mascots");
  await host.unmountPlugin("qq");

  assert.equal(host.isMounted("atoll"), false);
  assert.equal(host.isMounted("composer-mascots"), false);
  assert.equal(host.isMounted("qq"), false);
  assert.deepEqual(host.getActiveResourceCounts(), {
    routes: 0,
    hooks: 0,
    panels: 0,
    styles: 0,
    timers: 0,
    effects: 0,
  });
});

test("installOfficialEntry rejects 1-byte tampered .wb-plugin archive with ChecksumMismatchError", async () => {
  const { repoRoot, archiveOutDir, pluginsDir } = createTempMarketRoot();
  const rootVersion = readRootPackageVersion(repoRoot);
  const installer = new CordisStreamingInstaller({
    pluginsDir,
    hostVersion: rootVersion,
  });

  const catalog = await installer.loadOfficialCatalog(
    join(repoRoot, "plugins-official", "catalog", "official.json"),
  );
  const qqEntry = catalog.plugins.find((entry) => entry.id === "qq");
  assert.ok(qqEntry !== undefined);

  const original = packOfficialPluginArchive(repoRoot, "qq", archiveOutDir, rootVersion);
  const tampered = Buffer.from(original);
  const tamperIndex = Math.floor(tampered.length / 2);
  const originalByte = tampered[tamperIndex];
  assert.ok(originalByte !== undefined);
  tampered[tamperIndex] = originalByte ^ 0xff;

  const packedEntry: OfficialPluginCatalogEntry = {
    ...qqEntry,
    sha256: createHash("sha256").update(original).digest("hex"),
    bytes: original.byteLength,
  };

  await assert.rejects(
    () => installer.installOfficialEntry(packedEntry, tampered),
    (err: unknown) => {
      assert.ok(err instanceof ChecksumMismatchError);
      assert.equal(err.expected, packedEntry.sha256);
      assert.notEqual(err.actual, packedEntry.sha256);
      return true;
    },
  );
});
