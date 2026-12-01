/* oxlint-disable prismux/no-global-process-runtime -- Runs in the packaged engine before an Effect runtime exists. */
// @effect-diagnostics nodeBuiltinImport:off
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeModule from "node:module";
import * as NodeV8 from "node:v8";
import * as NodeZlib from "node:zlib";
import * as NodeURL from "node:url";

export const runtimeIdentity = () =>
  [
    process.versions.electron,
    process.version,
    process.platform,
    process.arch,
    NodeV8.cachedDataVersionTag(),
  ].join("-");

// Node 24's portable key is CRC32 of the one-byte ESM type followed by the relative filename.
// Generation verifies this against files produced by the packaged engine before shipping them.
export const cacheKey = (active: string, filename: string) =>
  NodeZlib.crc32(NodePath.relative(active, filename), NodeZlib.crc32(Buffer.from([1])))
    .toString(16)
    .padStart(8, "0");

export function seedPreparedCache(prepared: string, active: string, runtime: string): boolean {
  try {
    const manifest: unknown = JSON.parse(
      NodeFS.readFileSync(NodePath.join(prepared, "manifest.json"), "utf8"),
    );
    if (
      typeof manifest !== "object" ||
      manifest === null ||
      !("format" in manifest) ||
      manifest.format !== 1 ||
      !("runtime" in manifest) ||
      manifest.runtime !== runtime ||
      !("entries" in manifest) ||
      !Array.isArray(manifest.entries) ||
      manifest.entries.length === 0
    )
      return false;
    for (const entry of manifest.entries) {
      if (
        typeof entry?.module !== "string" ||
        typeof entry?.file !== "string" ||
        !/^[a-f0-9]{8}$/.test(entry.file) ||
        !/^(app|server)\.asar\/apps\/server\/dist\/[^/\\]+\.mjs$/.test(entry.module)
      )
        return false;
      const source = NodePath.join(prepared, entry.file);
      const destination = NodePath.join(
        active,
        cacheKey(active, NodePath.join(NodePath.dirname(prepared), entry.module)),
      );
      try {
        // Node replaces cache files atomically. A directory link would instead allow writes into signed resources.
        // Cross-version isolation is guaranteed by enablePreparedServerCache's build-fingerprinted directory identity.
        if (process.platform === "win32") NodeFS.linkSync(source, destination);
        else NodeFS.symlinkSync(source, destination);
      } catch {}
      if (!NodeFS.existsSync(destination)) return false;
    }
    return true;
  } catch {
    return false;
  }
}

export function enablePreparedServerCache(entry: string, cacheRoot: string): boolean {
  try {
    const archive = entry.match(/^(.*[\\/](?:app|server)\.asar)[\\/]/)?.[1];
    if (!archive) return false;
    const resources = NodeFS.realpathSync(NodePath.dirname(archive));
    // Keep different installations and builds separate without reading or copying their source files.
    const prepared = NodePath.join(resources, "server-compile-cache");
    const manifestPath = NodePath.join(prepared, "manifest.json");
    if (process.env.APPIMAGE && !NodeFS.existsSync(manifestPath))
      return false;
    // Include archive file stats, Electron version, and (on non-Windows) manifest.json bytes in
    // the cache directory identity so in-place upgrades to the same install path never collide
    // with stale V8 compile-cache files from a previous release (0xFFFF7003).
    let archiveSignature = "";
    try {
      const archiveStat = NodeFS.statSync(archive);
      if (archiveStat.isFile()) {
        archiveSignature = `${archiveStat.size}:${Math.trunc(archiveStat.mtimeMs)}`;
      }
    } catch {}
    let manifestSignature = "";
    if (process.platform !== "win32") {
      try {
        if (NodeFS.existsSync(manifestPath)) {
          manifestSignature = NodeFS.readFileSync(manifestPath, "utf8");
        }
      } catch {}
    }
    const identity = NodeZlib.crc32(
      `${resources}\0${archiveSignature}\0${process.versions.electron ?? ""}\0${manifestSignature}`,
    ).toString(16);
    NodeFS.mkdirSync(NodePath.join(cacheRoot, "server"), { recursive: true });
    if (process.env.APPIMAGE) {
      try {
        for (const candidate of NodeFS.readdirSync(NodePath.join(cacheRoot, "server"), {
          withFileTypes: true,
        })) {
          if (!candidate.isDirectory() || !candidate.name.startsWith("appimage-")) continue;
          const abandoned = NodePath.join(cacheRoot, "server", candidate.name);
          let hasStaleLink = false;
          // Node nests files under an engine/UID directory and can replace links with regular files.
          const removable = NodeFS.readdirSync(abandoned, { withFileTypes: true }).every(
            (engine) =>
              engine.isDirectory() &&
              NodeFS.readdirSync(NodePath.join(abandoned, engine.name), {
                withFileTypes: true,
              }).every((file) => {
                if (!/^[a-f0-9]{8}$/.test(file.name)) return false;
                if (!file.isSymbolicLink()) return file.isFile();
                const target = NodeFS.readlinkSync(
                  NodePath.join(abandoned, engine.name, file.name),
                );
                const mount = target.match(/^(.*[\\/]\.mount_[^/\\]+)[\\/]/)?.[1];
                if (
                  !mount ||
                  !NodePath.isAbsolute(target) ||
                  NodePath.basename(NodePath.dirname(target)) !== "server-compile-cache" ||
                  !/^[a-f0-9]{8}$/.test(NodePath.basename(target))
                )
                  return false;
                if (NodeFS.lstatSync(mount, { throwIfNoEntry: false })) return false;
                hasStaleLink = true;
                return true;
              }),
          );
          if (removable && hasStaleLink) NodeFS.rmSync(abandoned, { recursive: true, force: true });
        }
      } catch {
        // Concurrent removal or restricted permissions must not prevent enabling this launch's cache.
      }
    }
    const directory = process.env.APPIMAGE
      ? NodeFS.mkdtempSync(NodePath.join(cacheRoot, "server", "appimage-"))
      : NodePath.join(cacheRoot, "server", identity);
    if (process.env.APPIMAGE) {
      // Each mount has different module paths; discard its links rather than accumulating caches.
      process.once("exit", () => {
        try {
          NodeFS.rmSync(directory, { recursive: true, force: true });
        } catch {}
      });
    }
    const result = NodeModule.enableCompileCache({
      directory,
      portable: true,
    });
    const active = NodeModule.getCompileCacheDir();
    if (result.status !== NodeModule.constants.compileCacheStatus.ENABLED || !active) return false;
    // Never seed build-time pre-baked V8 bytecode on Windows: Electron 44 / Node 24's V8
    // CodeDeserializer aborts natively (0xFFFF7003 / 4294930435) on relocated large ESM chunks.
    // Same-path runtime compile cache generated locally on first launch is safe and fast.
    const seeded =
      process.platform === "win32"
        ? false
        : seedPreparedCache(prepared, active, runtimeIdentity());
    if (seeded) Reflect.set(globalThis, Symbol.for("prismux.preparedServerCache"), true);
    return true;
  } catch {
    return false;
  }
}

export async function generatePreparedServerCache(resourcesInput: string): Promise<void> {
  const resources = NodeFS.realpathSync(resourcesInput);
  const prepared = NodePath.join(resources, "server-compile-cache");
  const archive = NodeFS.existsSync(NodePath.join(resources, "server.asar"))
    ? "server.asar"
    : "app.asar";
  const dist = NodePath.join(resources, archive, "apps/server/dist");
  NodeFS.mkdirSync(prepared, { recursive: true });
  const result = NodeModule.enableCompileCache({ directory: prepared, portable: true });
  if (result.status !== NodeModule.constants.compileCacheStatus.ENABLED)
    throw new Error("Cannot enable release compile cache");
  const files = NodeFS.readdirSync(dist);
  const cli = files.find((file) => /^binCli-.*\.mjs$/.test(file));
  if (!cli) throw new Error("Missing bundled server CLI");
  const servers = files.filter((file) => /^server-.*\.mjs$/.test(file));
  if (servers.length > 1) throw new Error("Ambiguous bundled server entry");
  const server = servers[0];
  if (!server) throw new Error("Missing bundled server entry");
  await import(NodeURL.pathToFileURL(NodePath.join(dist, cli)).href);
  // The CLI loads the server dynamically; importing its declarative layers does not launch them.
  await import(NodeURL.pathToFileURL(NodePath.join(dist, server)).href);
  NodeModule.flushCompileCache();
  const active = NodeModule.getCompileCacheDir()!;
  const entries = files
    .filter((file) => file.endsWith(".mjs"))
    .flatMap((file) => {
      const key = cacheKey(active, NodePath.join(dist, file));
      if (!NodeFS.existsSync(NodePath.join(active, key))) return [];
      NodeFS.copyFileSync(NodePath.join(active, key), NodePath.join(prepared, key));
      return [{ module: `${archive}/apps/server/dist/${file}`, file: key }];
    });
  if (![cli, server].every((file) => entries.some((entry) => entry.module.endsWith(`/${file}`))))
    throw new Error("Packaged engine cache key format is unsupported");
  NodeFS.writeFileSync(
    NodePath.join(prepared, "manifest.json"),
    JSON.stringify({ format: 1, runtime: runtimeIdentity(), entries }),
  );
  NodeFS.rmSync(active, { recursive: true });
}
