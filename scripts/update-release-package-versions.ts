#!/usr/bin/env node

import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Config from "effect/Config";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import { Argument, Command, Flag } from "effect/cli";
import { fromJsonStringPretty } from "@prismux/core-shared/schemaJson";

import {
  releasePackageFiles,
  workspaceAuxiliaryVersionFiles,
  workspaceVersionPackageFiles,
} from "./lib/tagged-source-version.ts";

export class ReleasePackageManifestError extends Schema.TaggedError<ReleasePackageManifestError>()(
  "ReleasePackageManifestError",
  {
    operation: Schema.Literals(["read", "decode", "encode", "write"]),
    filePath: Schema.String,
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return `Failed to ${this.operation} release package manifest '${this.filePath}'.`;
  }
}

export class ReleaseVersionDriftError extends Schema.TaggedError<ReleaseVersionDriftError>()(
  "ReleaseVersionDriftError",
  {
    expectedVersion: Schema.String,
    mismatchedFiles: Schema.Array(Schema.String),
  },
) {
  override get message(): string {
    return `Release version drift detected (expected '${this.expectedVersion}'): ${this.mismatchedFiles.join(", ")}`;
  }
}

export class ReleaseGitHubOutputConfigurationError extends Schema.TaggedError<ReleaseGitHubOutputConfigurationError>()(
  "ReleaseGitHubOutputConfigurationError",
  { cause: Schema.Defect() },
) {
  override get message(): string {
    return "Failed to resolve GITHUB_OUTPUT for release package version output.";
  }
}

export class ReleaseGitHubOutputWriteError extends Schema.TaggedError<ReleaseGitHubOutputWriteError>()(
  "ReleaseGitHubOutputWriteError",
  {
    filePath: Schema.String,
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return `Failed to append release package version output to '${this.filePath}'.`;
  }
}

export { releasePackageFiles, workspaceAuxiliaryVersionFiles, workspaceVersionPackageFiles };

export const RELEASE_VERSION_SYNC_SCOPES = ["desktop-bundle", "workspace"] as const;
export type ReleaseVersionSyncScope = (typeof RELEASE_VERSION_SYNC_SCOPES)[number];

interface UpdateReleasePackageVersionsOptions {
  readonly rootDir?: string | undefined;
  readonly scope?: ReleaseVersionSyncScope | undefined;
  readonly check?: boolean | undefined;
}

const PackageJsonSchema = Schema.Record(Schema.String, Schema.Unknown);
const PackageJsonPrettyJson = fromJsonStringPretty(PackageJsonSchema);
const decodePackageJson = Schema.decodeUnknownEffect(PackageJsonPrettyJson);
const encodePackageJson = Schema.encodeEffect(PackageJsonPrettyJson);

const BRAND_VERSION_PATTERN =
  /^(export\s+const\s+DEFAULT_APP_VERSION\s*=\s*")([^"]+)("\s+as\s+const;)/m;
const PLUGIN_FALLBACK_VERSION_PATTERN = /(readBundledManifestVersion\(\s*")([^"]+)("\s*\))/;
const CARGO_TOML_VERSION_PATTERN = /^(\[package\][\s\S]*?^version\s*=\s*")([^"]+)(")/m;
const CARGO_LOCK_VERSION_PATTERN =
  /(\[\[package\]\]\r?\nname\s*=\s*"prismux-resource-monitor"\r?\nversion\s*=\s*")([^"]+)(")/;

const syncJsonVersionFile = Effect.fn("syncJsonVersionFile")(function* (
  rootDir: string,
  relativePath: string,
  version: string,
  check: boolean,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const filePath = path.join(rootDir, relativePath);
  const rawText = yield* fs.readFileString(filePath).pipe(
    Effect.mapError(
      (cause) =>
        new ReleasePackageManifestError({
          operation: "read",
          filePath,
          cause,
        }),
    ),
  );
  const parsed = yield* decodePackageJson(rawText).pipe(
    Effect.mapError(
      (cause) =>
        new ReleasePackageManifestError({
          operation: "decode",
          filePath,
          cause,
        }),
    ),
  );
  if (parsed.version === version) {
    return false;
  }
  if (check) {
    return true;
  }

  // Prefer an in-place top-level `"version"` replacement so existing `vp fmt`
  // formatting (e.g. single-line arrays in `plugin.manifest.json`) is preserved
  // verbatim and never drifts between `release-all.ts` packaging and `vp fmt`.
  const inPlaceVersionRe = /^(\s*"version"\s*:\s*")([^"]+)(")/m;
  const nextText = inPlaceVersionRe.test(rawText)
    ? rawText.replace(inPlaceVersionRe, `$1${version}$3`)
    : `${yield* encodePackageJson({ ...parsed, version }).pipe(
        Effect.mapError(
          (cause) =>
            new ReleasePackageManifestError({
              operation: "encode",
              filePath,
              cause,
            }),
        ),
      )}\n`;
  yield* fs.writeFileString(filePath, nextText).pipe(
    Effect.mapError(
      (cause) =>
        new ReleasePackageManifestError({
          operation: "write",
          filePath,
          cause,
        }),
    ),
  );
  return true;
});

const syncOfficialCatalogVersionFile = Effect.fn("syncOfficialCatalogVersionFile")(function* (
  rootDir: string,
  relativePath: string,
  version: string,
  check: boolean,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const filePath = path.join(rootDir, relativePath);
  const rawText = yield* fs.readFileString(filePath).pipe(
    Effect.mapError(
      (cause) =>
        new ReleasePackageManifestError({
          operation: "read",
          filePath,
          cause,
        }),
    ),
  );
  const catalog = yield* decodePackageJson(rawText).pipe(
    Effect.mapError(
      (cause) =>
        new ReleasePackageManifestError({
          operation: "decode",
          filePath,
          cause,
        }),
    ),
  );
  if (!Array.isArray(catalog.plugins)) {
    return yield* new ReleasePackageManifestError({
      operation: "decode",
      filePath,
      cause: new Error("Catalog JSON is missing a plugins array."),
    });
  }

  let fileChanged = false;
  const nextPlugins = catalog.plugins.map((entry: unknown) => {
    if (entry === null || typeof entry !== "object" || Array.isArray(entry)) {
      return entry;
    }
    const record = entry as Record<string, unknown>;
    if (record.version === version) {
      return record;
    }
    fileChanged = true;
    return { ...record, version };
  });

  if (!fileChanged) {
    return false;
  }
  if (check) {
    return true;
  }

  const encoded = yield* encodePackageJson({ ...catalog, plugins: nextPlugins }).pipe(
    Effect.mapError(
      (cause) =>
        new ReleasePackageManifestError({
          operation: "encode",
          filePath,
          cause,
        }),
    ),
  );
  yield* fs.writeFileString(filePath, `${encoded}\n`).pipe(
    Effect.mapError(
      (cause) =>
        new ReleasePackageManifestError({
          operation: "write",
          filePath,
          cause,
        }),
    ),
  );
  return true;
});

const syncPatternVersionFile = Effect.fn("syncPatternVersionFile")(function* (
  rootDir: string,
  relativePath: string,
  pattern: RegExp,
  version: string,
  check: boolean,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const filePath = path.join(rootDir, relativePath);
  const rawText = yield* fs.readFileString(filePath).pipe(
    Effect.mapError(
      (cause) =>
        new ReleasePackageManifestError({
          operation: "read",
          filePath,
          cause,
        }),
    ),
  );
  const match = pattern.exec(rawText);
  if (match === null) {
    return yield* new ReleasePackageManifestError({
      operation: "decode",
      filePath,
      cause: new Error(`Version pattern ${String(pattern)} did not match '${relativePath}'.`),
    });
  }
  if (match[2] === version) {
    return false;
  }
  if (check) {
    return true;
  }

  const updatedText = rawText.replace(pattern, `$1${version}$3`);
  yield* fs.writeFileString(filePath, updatedText).pipe(
    Effect.mapError(
      (cause) =>
        new ReleasePackageManifestError({
          operation: "write",
          filePath,
          cause,
        }),
    ),
  );
  return true;
});

export const updateReleasePackageVersions = Effect.fn("updateReleasePackageVersions")(function* (
  version: string,
  options: UpdateReleasePackageVersionsOptions = {},
) {
  const path = yield* Path.Path;
  const rootDir = path.resolve(options.rootDir ?? process.cwd());
  const scope: ReleaseVersionSyncScope = options.scope ?? "desktop-bundle";
  const check = options.check === true;
  const mismatchedFiles: string[] = [];
  let changed = false;

  const jsonFiles: ReadonlyArray<string> =
    scope === "workspace"
      ? [...workspaceVersionPackageFiles, ...workspaceAuxiliaryVersionFiles.pluginManifests]
      : releasePackageFiles;

  for (const relativePath of jsonFiles) {
    const fileChanged = yield* syncJsonVersionFile(rootDir, relativePath, version, check);
    if (fileChanged) {
      changed = true;
      mismatchedFiles.push(relativePath);
    }
  }

  if (scope === "workspace") {
    const catalogChanged = yield* syncOfficialCatalogVersionFile(
      rootDir,
      workspaceAuxiliaryVersionFiles.pluginCatalog,
      version,
      check,
    );
    if (catalogChanged) {
      changed = true;
      mismatchedFiles.push(workspaceAuxiliaryVersionFiles.pluginCatalog);
    }

    const patternTargets: ReadonlyArray<readonly [string, RegExp]> = [
      [workspaceAuxiliaryVersionFiles.brandModule, BRAND_VERSION_PATTERN],
      ...workspaceAuxiliaryVersionFiles.pluginSourceFallbacks.map(
        (relativePath) => [relativePath, PLUGIN_FALLBACK_VERSION_PATTERN] as const,
      ),
      [workspaceAuxiliaryVersionFiles.cargoToml, CARGO_TOML_VERSION_PATTERN],
      [workspaceAuxiliaryVersionFiles.cargoLock, CARGO_LOCK_VERSION_PATTERN],
    ];

    for (const [relativePath, pattern] of patternTargets) {
      const fileChanged = yield* syncPatternVersionFile(
        rootDir,
        relativePath,
        pattern,
        version,
        check,
      );
      if (fileChanged) {
        changed = true;
        mismatchedFiles.push(relativePath);
      }
    }
  }

  if (check && mismatchedFiles.length > 0) {
    return yield* new ReleaseVersionDriftError({
      expectedVersion: version,
      mismatchedFiles,
    });
  }

  return { changed };
});

const writeGithubOutput = Effect.fn("writeGithubOutput")(function* (changed: boolean) {
  const fs = yield* FileSystem.FileSystem;
  const githubOutputPath = yield* Config.NonEmptyString("GITHUB_OUTPUT").pipe(
    Effect.mapError(
      (cause) =>
        new ReleaseGitHubOutputConfigurationError({
          cause,
        }),
    ),
  );
  yield* fs.writeFileString(githubOutputPath, `changed=${changed}\n`, { flag: "a" }).pipe(
    Effect.mapError(
      (cause) =>
        new ReleaseGitHubOutputWriteError({
          filePath: githubOutputPath,
          cause,
        }),
    ),
  );
});

export const updateReleasePackageVersionsCommand = Command.make(
  "update-release-package-versions",
  {
    version: Argument.String("version").pipe(
      Argument.withDescription("Release version to write into synchronized workspace manifests."),
    ),
    root: Flag.String("root").pipe(
      Flag.withDescription("Workspace root used to resolve the release package manifests."),
      Flag.optional,
    ),
    scope: Flag.Literals("scope", RELEASE_VERSION_SYNC_SCOPES).pipe(
      Flag.withDescription(
        "Manifest scope to synchronize: 'workspace' (all 19 versioned files) or 'desktop-bundle' (4 desktop build manifests).",
      ),
      Flag.withDefault("workspace"),
    ),
    check: Flag.Boolean("check").pipe(
      Flag.withDescription(
        "Verify all manifests in scope match the target version without writing.",
      ),
      Flag.withDefault(false),
    ),
    githubOutput: Flag.Boolean("github-output").pipe(
      Flag.withDescription("Append changed=<boolean> to GITHUB_OUTPUT."),
      Flag.withDefault(false),
    ),
  },
  ({ version, root, scope, check, githubOutput }) =>
    updateReleasePackageVersions(version, {
      rootDir: Option.getOrUndefined(root),
      scope,
      check,
    }).pipe(
      Effect.tap(({ changed }) =>
        changed
          ? Effect.void
          : Console.log("All release version manifests already match release version."),
      ),
      Effect.tap(({ changed }) => (githubOutput ? writeGithubOutput(changed) : Effect.void)),
    ),
).pipe(Command.withDescription("Update release package versions across the workspace."));

if (import.meta.main) {
  Command.run(updateReleasePackageVersionsCommand, { version: "0.0.0" }).pipe(
    Effect.provide(NodeServices.layer),
    NodeRuntime.runMain,
  );
}
