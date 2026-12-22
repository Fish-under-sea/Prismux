// @effect-diagnostics-next-line nodeBuiltinImport:off -- Build configs resolve the tag before an Effect runtime exists.
import * as NodeChildProcess from "node:child_process";

/** Core desktop-bundle manifests aligned temporarily during `build-desktop-artifact`. */
export const releasePackageFiles = [
  "apps/server/package.json",
  "apps/desktop/package.json",
  "apps/web/package.json",
  "packages/contracts/package.json",
] as const;

/** All versioned `package.json` manifests across the Prismux monorepo synchronized on release. */
export const workspaceVersionPackageFiles = [
  "package.json",
  "apps/daemon/package.json",
  "apps/desktop/package.json",
  "apps/server/package.json",
  "apps/web/package.json",
  "packages/contracts/package.json",
  "packages/cordis-kernel/package.json",
  "packages/memory-core/package.json",
  "packages/prismux-appearance/package.json",
  "packages/prismux-wallpaper/package.json",
  "packages/protocol/package.json",
  "packages/sync-vault/package.json",
  "plugins-official/plugin-qq/package.json",
  "plugins-official/plugin-composer-mascots/package.json",
  "plugins-official/plugin-atoll/package.json",
] as const;

/** Non-`package.json` manifests and version constants synchronized alongside workspace packages. */
export const workspaceAuxiliaryVersionFiles = {
  pluginManifests: [
    "plugins-official/plugin-qq/plugin.manifest.json",
    "plugins-official/plugin-composer-mascots/plugin.manifest.json",
    "plugins-official/plugin-atoll/plugin.manifest.json",
  ] as const,
  pluginSourceFallbacks: [] as const,
  pluginCatalog: "plugins-official/catalog/official.json",
  brandModule: "packages/protocol/src/brand.ts",
  cargoToml: "native/resource-monitor/Cargo.toml",
  cargoLock: "native/resource-monitor/Cargo.lock",
} as const;

/** Matches stable release tags (`vX.Y.Z`) and RC release tags (`vX.Y.Z-rc.N`), excluding nightly/preview tags. */
export const RELEASE_TAG_PATTERN = /^v\d+\.\d+\.\d+(?:-rc\.\d+)?$/;

/**
 * A release is tagged on the commit it was built from, and the manifest bump lands on main
 * afterwards, so source at `vX.Y.Z` or `vX.Y.Z-rc.N` may still carry the previous version. Server,
 * web and desktop builds must all resolve through here, or the client reports a different version
 * than its server.
 */
export function resolveTaggedSourceVersion(repoRoot: string, manifestVersion: string): string {
  const git = (...args: ReadonlyArray<string>) =>
    NodeChildProcess.execFileSync("git", args, { cwd: repoRoot, encoding: "utf8", stdio: "pipe" });

  try {
    // Release jobs and the desktop packager write the version they build into the manifests.
    git("diff", "--quiet", "HEAD", "--", ...releasePackageFiles);
    const releaseTags = git("tag", "--points-at", "HEAD")
      .split("\n")
      .map((tag) => tag.trim())
      .filter((tag) => RELEASE_TAG_PATTERN.test(tag));
    if (releaseTags.length === 1) return releaseTags[0]!.slice(1);
  } catch {
    // No Git, a source archive, or edited manifests: the manifest is the version.
  }
  return manifestVersion;
}
