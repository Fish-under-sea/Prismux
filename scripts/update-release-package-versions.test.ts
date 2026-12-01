import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import { Command } from "effect/cli";
import * as TestConsole from "effect/testing/TestConsole";
import { fromJsonStringPretty } from "@prismux/core-shared/schemaJson";

import {
  ReleaseVersionDriftError,
  releasePackageFiles,
  updateReleasePackageVersions,
  updateReleasePackageVersionsCommand,
  workspaceAuxiliaryVersionFiles,
  workspaceVersionPackageFiles,
} from "./update-release-package-versions.ts";

const ScriptTestLayer = Layer.mergeAll(NodeServices.layer, TestConsole.layer);
const runCli = Command.runWith(updateReleasePackageVersionsCommand, { version: "0.0.0" });
const PackageJsonSchema = Schema.Record(Schema.String, Schema.Unknown);
const PackageJsonPrettyJson = fromJsonStringPretty(PackageJsonSchema);
const decodePackageJson = Schema.decodeEffect(PackageJsonPrettyJson);
const encodePackageJson = Schema.encodeEffect(PackageJsonPrettyJson);

const writePackageJsonFixtures = Effect.fn("writePackageJsonFixtures")(function* (
  rootDir: string,
  version: string,
  files: ReadonlyArray<string> = releasePackageFiles,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;

  for (const relativePath of files) {
    const filePath = path.join(rootDir, relativePath);
    yield* fs.makeDirectory(path.dirname(filePath), { recursive: true });
    yield* fs.writeFileString(
      filePath,
      `${yield* encodePackageJson({
        name: relativePath,
        version,
        private: true,
      })}\n`,
    );
  }
});

const writeFullWorkspaceFixtures = Effect.fn("writeFullWorkspaceFixtures")(function* (
  rootDir: string,
  version: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;

  yield* writePackageJsonFixtures(rootDir, version, [
    ...workspaceVersionPackageFiles,
    ...workspaceAuxiliaryVersionFiles.pluginManifests,
  ]);

  const catalogPath = path.join(rootDir, workspaceAuxiliaryVersionFiles.pluginCatalog);
  yield* fs.makeDirectory(path.dirname(catalogPath), { recursive: true });
  yield* fs.writeFileString(
    catalogPath,
    `${yield* encodePackageJson({
      schemaVersion: 1,
      plugins: [{ id: "qq", version, status: "verified" }],
      retiredPlugins: [{ id: "pet", status: "deprecated" }],
    })}\n`,
  );

  const brandPath = path.join(rootDir, workspaceAuxiliaryVersionFiles.brandModule);
  yield* fs.makeDirectory(path.dirname(brandPath), { recursive: true });
  yield* fs.writeFileString(
    brandPath,
    `export const DEFAULT_APP_VERSION = "${version}" as const;\n`,
  );

  for (const sourceFallbackPath of workspaceAuxiliaryVersionFiles.pluginSourceFallbacks) {
    const fullPath = path.join(rootDir, sourceFallbackPath);
    yield* fs.makeDirectory(path.dirname(fullPath), { recursive: true });
    yield* fs.writeFileString(
      fullPath,
      `export const manifest = {\n  version: readBundledManifestVersion("${version}"),\n};\n`,
    );
  }

  const cargoTomlPath = path.join(rootDir, workspaceAuxiliaryVersionFiles.cargoToml);
  yield* fs.makeDirectory(path.dirname(cargoTomlPath), { recursive: true });
  yield* fs.writeFileString(
    cargoTomlPath,
    `[package]\nname = "prismux-resource-monitor"\nversion = "${version}"\n\n[dependencies]\nserde = { version = "1.0.228" }\n`,
  );

  const cargoLockPath = path.join(rootDir, workspaceAuxiliaryVersionFiles.cargoLock);
  yield* fs.makeDirectory(path.dirname(cargoLockPath), { recursive: true });
  yield* fs.writeFileString(
    cargoLockPath,
    `[[package]]\nname = "other-crate"\nversion = "0.1.0"\n\n[[package]]\nname = "prismux-resource-monitor"\nversion = "${version}"\ndependencies = [\n "serde",\n]\n`,
  );
});

const readReleaseVersions = Effect.fn("readReleaseVersions")(function* (
  rootDir: string,
  files: ReadonlyArray<string> = releasePackageFiles,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const versions = new Map<string, string>();

  for (const relativePath of files) {
    const filePath = path.join(rootDir, relativePath);
    const packageJson = yield* fs.readFileString(filePath).pipe(Effect.flatMap(decodePackageJson));
    versions.set(relativePath, String(packageJson.version));
  }

  return versions;
});

it.layer(ScriptTestLayer)("update-release-package-versions", (it) => {
  it.effect("updates desktop-bundle release package versions by default", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const baseDir = yield* fs.makeTempDirectoryScoped({
        prefix: "update-release-package-versions-",
      });

      yield* writePackageJsonFixtures(baseDir, "0.0.1");

      const result = yield* updateReleasePackageVersions("1.2.3", { rootDir: baseDir });
      const versions = yield* readReleaseVersions(baseDir);

      assert.deepStrictEqual(result, { changed: true });
      assert.deepStrictEqual(
        Array.from(versions.entries()),
        releasePackageFiles.map((relativePath) => [relativePath, "1.2.3"]),
      );
    }),
  );

  it.effect("returns changed=false when all versions already match", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const baseDir = yield* fs.makeTempDirectoryScoped({
        prefix: "update-release-package-versions-unchanged-",
      });

      yield* writePackageJsonFixtures(baseDir, "1.2.3");

      const result = yield* updateReleasePackageVersions("1.2.3", { rootDir: baseDir });

      assert.deepStrictEqual(result, { changed: false });
    }),
  );

  it.effect(
    "synchronizes all 19 workspace version manifests (packages, plugin manifest/catalog/source, brand.ts, Cargo.toml/Cargo.lock) for RC tags",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const baseDir = yield* fs.makeTempDirectoryScoped({
          prefix: "update-release-package-versions-workspace-",
        });

        yield* writeFullWorkspaceFixtures(baseDir, "0.2.8-rc.3");

        const checkFailure = yield* Effect.flip(
          updateReleasePackageVersions("0.2.9-rc.1", {
            rootDir: baseDir,
            scope: "workspace",
            check: true,
          }),
        );
        assert.instanceOf(checkFailure, ReleaseVersionDriftError);
        assert.equal(checkFailure.mismatchedFiles.length, 19);

        const result = yield* updateReleasePackageVersions("0.2.9-rc.1", {
          rootDir: baseDir,
          scope: "workspace",
        });
        assert.deepStrictEqual(result, { changed: true });

        const versions = yield* readReleaseVersions(baseDir, [
          ...workspaceVersionPackageFiles,
          ...workspaceAuxiliaryVersionFiles.pluginManifests,
        ]);
        for (const [, ver] of versions) {
          assert.equal(ver, "0.2.9-rc.1");
        }

        const catalog = yield* fs
          .readFileString(path.join(baseDir, workspaceAuxiliaryVersionFiles.pluginCatalog))
          .pipe(Effect.flatMap(decodePackageJson));
        assert.deepStrictEqual(catalog.plugins, [
          { id: "qq", version: "0.2.9-rc.1", status: "verified" },
        ]);

        const brandContent = yield* fs.readFileString(
          path.join(baseDir, workspaceAuxiliaryVersionFiles.brandModule),
        );
        assert.include(brandContent, 'DEFAULT_APP_VERSION = "0.2.9-rc.1" as const;');

        const qqIndexContent = yield* fs.readFileString(
          path.join(baseDir, workspaceAuxiliaryVersionFiles.pluginSourceFallbacks[0]),
        );
        assert.include(qqIndexContent, 'readBundledManifestVersion("0.2.9-rc.1")');

        const cargoToml = yield* fs.readFileString(
          path.join(baseDir, workspaceAuxiliaryVersionFiles.cargoToml),
        );
        assert.include(cargoToml, 'version = "0.2.9-rc.1"');
        assert.include(cargoToml, 'serde = { version = "1.0.228" }');

        const cargoLock = yield* fs.readFileString(
          path.join(baseDir, workspaceAuxiliaryVersionFiles.cargoLock),
        );
        assert.include(
          cargoLock,
          'name = "prismux-resource-monitor"\nversion = "0.2.9-rc.1"',
        );
        assert.include(cargoLock, 'name = "other-crate"\nversion = "0.1.0"');

        // Idempotent second run and --check pass cleanly.
        const secondResult = yield* updateReleasePackageVersions("0.2.9-rc.1", {
          rootDir: baseDir,
          scope: "workspace",
          check: true,
        });
        assert.deepStrictEqual(secondResult, { changed: false });
      }),
  );

  it.effect("accepts flags before the version positional and appends changed output", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const baseDir = yield* fs.makeTempDirectoryScoped({
        prefix: "update-release-package-versions-cli-",
      });
      const githubOutputPath = path.join(baseDir, "github-output.txt");

      yield* writeFullWorkspaceFixtures(baseDir, "0.0.1");

      yield* runCli(["--github-output", "--root", baseDir, "2.0.0-rc.1"]).pipe(
        Effect.provide(
          ConfigProvider.layer(
            ConfigProvider.fromEnv({
              env: {
                GITHUB_OUTPUT: githubOutputPath,
              },
            }),
          ),
        ),
      );

      const githubOutput = yield* fs.readFileString(githubOutputPath);
      assert.equal(githubOutput, "changed=true\n");

      // Also supports explicit desktop-bundle scope via CLI.
      const bundleDir = yield* fs.makeTempDirectoryScoped({
        prefix: "update-release-package-versions-cli-bundle-",
      });
      yield* writePackageJsonFixtures(bundleDir, "0.0.1");
      yield* runCli(["--scope", "desktop-bundle", "--root", bundleDir, "2.0.0"]);
      const versions = yield* readReleaseVersions(bundleDir);
      assert.deepStrictEqual(
        Array.from(versions.entries()),
        releasePackageFiles.map((relativePath) => [relativePath, "2.0.0"]),
      );
    }),
  );
});
