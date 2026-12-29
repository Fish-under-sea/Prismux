import * as Cache from "effect/Cache";
import * as Digest from "effect/crypto/Digest";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Hex from "effect/encoding/Hex";
import * as Exit from "effect/Exit";
import type * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import type * as Path from "effect/Path";

import {
  BASE_BRANCH_CACHE_TTL,
  BaseBranchCacheKey,
  DEFAULT_BASE_BRANCH_CANDIDATES,
} from "./constants.ts";
import type { GitCommandExecutor } from "./execution.ts";
import type { GitRepositoryState } from "./repositoryState.ts";

export interface GitBaseBranchDeps {
  readonly fileSystem: FileSystem.FileSystem;
  readonly path: Path.Path;
  readonly digest: Digest.Digest["Service"];
  readonly exec: GitCommandExecutor;
  readonly repoState: GitRepositoryState;
}

export const makeGitBaseBranch = Effect.fn("makeGitBaseBranch")(function* (
  deps: GitBaseBranchDeps,
) {
  const { fileSystem, path, digest, exec, repoState } = deps;
  const { executeGit, readConfigValue } = exec;
  const {
    resolveComparisonBaseRef,
    branchExists,
    readBranchBase,
    resolveTrackedRemoteBaseRef,
    findPrimaryRemoteName,
    resolveDefaultBranchName,
    remoteBranchExists,
    resolveRepositoryPaths,
    normalizeRepositoryPathsCacheKey,
  } = repoState;

  const findBaseBranchForNoUpstream = Effect.fn("resolveBaseBranchForNoUpstream")(function* (
    cwd: string,
    refName: string,
    options?: { readonly allowRemoteOfCurrent?: boolean },
    trace?: { dependsOnRemoteOfCurrent: boolean; degraded: boolean },
  ) {
    const configuredBaseRef = yield* readConfigValue(
      cwd,
      `branch.${refName}.prismux-merge-base-ref`,
    );
    if (
      configuredBaseRef?.startsWith("refs/heads/") ||
      configuredBaseRef?.startsWith("refs/remotes/")
    ) {
      const base = yield* resolveComparisonBaseRef(cwd, configuredBaseRef);
      if (base !== null) {
        const shortRef = configuredBaseRef.replace(/^refs\/remotes\//, "");
        return {
          ...base,
          baseRef: (yield* branchExists(cwd, shortRef)) ? configuredBaseRef : shortRef,
        };
      }
    }

    const configuredBaseBranch = (yield* readBranchBase(cwd, refName)) ?? "";
    const configuredBase = yield* resolveComparisonBaseRef(cwd, configuredBaseBranch);
    if (
      configuredBase !== null &&
      configuredBaseBranch.includes("/") &&
      !configuredBaseBranch.startsWith("refs/") &&
      (yield* branchExists(cwd, configuredBaseBranch))
    ) {
      const comparisonRef = `refs/heads/${configuredBaseBranch}`;
      return { baseRef: comparisonRef, comparisonRef };
    }
    if (configuredBase !== null) return configuredBase;
    if (configuredBaseBranch.length > 0 && configuredBaseBranch !== refName) {
      const trackedBase = yield* resolveTrackedRemoteBaseRef(cwd, configuredBaseBranch);
      if (trackedBase !== null) return trackedBase;
    }

    const primaryRemoteName = yield* findPrimaryRemoteName(cwd).pipe(
      Effect.orElseSucceed(() => {
        if (trace) trace.degraded = true;
        return null;
      }),
    );
    const candidates = [
      Effect.succeed(configuredBaseBranch),
      primaryRemoteName === null
        ? Effect.succeed(null)
        : resolveDefaultBranchName(cwd, primaryRemoteName),
      ...DEFAULT_BASE_BRANCH_CANDIDATES.map(Effect.succeed),
    ];

    for (const readCandidate of candidates) {
      const candidate = yield* readCandidate;
      if (!candidate) {
        continue;
      }

      const remotePrefix =
        primaryRemoteName && primaryRemoteName !== "origin" ? `${primaryRemoteName}/` : null;
      const normalizedCandidate = candidate.startsWith("origin/")
        ? candidate.slice("origin/".length)
        : remotePrefix && candidate.startsWith(remotePrefix)
          ? candidate.slice(remotePrefix.length)
          : candidate;
      if (normalizedCandidate.length === 0) {
        continue;
      }
      if (normalizedCandidate === refName) {
        // Without allowRemoteOfCurrent the answer it would have given here is unknown.
        if (trace) trace.dependsOnRemoteOfCurrent = true;
        if (options?.allowRemoteOfCurrent) {
          const trackedRemoteBase = yield* resolveTrackedRemoteBaseRef(cwd, refName);
          if (trackedRemoteBase !== null) return trackedRemoteBase;
          if (trace) trace.dependsOnRemoteOfCurrent = false;
          if (
            primaryRemoteName &&
            (yield* remoteBranchExists({
              cwd,
              remoteName: primaryRemoteName,
              refName: normalizedCandidate,
            }))
          ) {
            if (trace) trace.dependsOnRemoteOfCurrent = true;
            return {
              baseRef: `${primaryRemoteName}/${normalizedCandidate}`,
              comparisonRef: `refs/remotes/${primaryRemoteName}/${normalizedCandidate}`,
            };
          }
        }
        continue;
      }

      if (
        primaryRemoteName &&
        (yield* remoteBranchExists({
          cwd,
          remoteName: primaryRemoteName,
          refName: normalizedCandidate,
        }))
      ) {
        return {
          baseRef: `${primaryRemoteName}/${normalizedCandidate}`,
          comparisonRef: `refs/remotes/${primaryRemoteName}/${normalizedCandidate}`,
        };
      }

      if (yield* branchExists(cwd, normalizedCandidate)) {
        return {
          baseRef: normalizedCandidate,
          comparisonRef: `refs/heads/${normalizedCandidate}`,
        };
      }
    }

    return null;
  });

  // The effective config listing covers included, global, system and worktree config. Git writes
  // packed-refs and each loose ref by rename, so their stats change whenever a ref could. Directory
  // stats are left out: Git for Windows' no-op fetch touches refs/remotes/<remote>.
  // Cost: one git process, a listing per refs directory and a stat per loose ref.
  const readBaseBranchInputsStamp = Effect.fn("GitVcsDriverCore.readBaseBranchInputsStamp")(
    function* (cwd: string, gitCommonDir: string) {
      const effectiveConfig = yield* executeGit(
        "GitVcsDriver.readBaseBranchInputsStamp",
        cwd,
        ["config", "--list", "-z"],
        { allowNonZeroExit: true },
      );
      if (effectiveConfig.exitCode !== 0 || effectiveConfig.stdoutTruncated) return null;
      const configHash = Hex.encode(
        yield* digest.digest(Digest.sha256, new TextEncoder().encode(effectiveConfig.stdout)),
      );
      const statToken = (target: string) =>
        fileSystem.stat(target).pipe(
          Effect.map(
            (info) =>
              `${Option.getOrElse(info.ino, () => "")}:${info.size}:${Option.match(info.mtime, {
                onNone: () => "",
                onSome: (mtime) => mtime.getTime(),
              })}`,
          ),
          Effect.catchReason("PlatformError", "NotFound", () => Effect.succeed("-")),
        );
      const tokens = yield* Effect.forEach(
        ["packed-refs", "reftable/tables.list"],
        (name) => statToken(path.join(gitCommonDir, name)),
        { concurrency: "unbounded" },
      );
      const directories = [
        path.join(gitCommonDir, "refs", "heads"),
        path.join(gitCommonDir, "refs", "remotes"),
      ];
      const looseRefs: Array<string> = [];
      for (let index = 0; index < directories.length; index++) {
        const directory = directories[index]!;
        const entries = yield* fileSystem
          .readDirectoryEntries(directory)
          .pipe(Effect.catchReason("PlatformError", "NotFound", () => Effect.succeed([])));
        for (const entry of entries.toSorted((a, b) => a.name.localeCompare(b.name))) {
          const entryPath = path.join(directory, entry.name);
          if (entry.type === "Directory") directories.push(entryPath);
          else looseRefs.push(entryPath);
        }
      }
      tokens.push(
        ...(yield* Effect.forEach(
          looseRefs,
          (ref) => Effect.map(statToken(ref), (token) => `${ref}=${token}`),
          { concurrency: 16 },
        )),
      );
      tokens.push(configHash);
      return tokens.join("\0");
    },
  );

  const baseBranchCache = yield* Cache.makeWith(
    Effect.fnUntraced(function* (key: BaseBranchCacheKey) {
      const trace = { dependsOnRemoteOfCurrent: false, degraded: false };
      const base = yield* findBaseBranchForNoUpstream(
        key.cwd,
        key.refName,
        { allowRemoteOfCurrent: key.allowRemoteOfCurrent },
        trace,
      );
      return { base, ...trace };
    }),
    {
      capacity: 2_048,
      timeToLive: Exit.match({
        onSuccess: () => BASE_BRANCH_CACHE_TTL,
        onFailure: () => Duration.zero,
      }),
    },
  );

  const resolveBaseBranchForNoUpstream = Effect.fn("resolveBaseBranchForNoUpstream.cached")(
    function* (
      cwd: string,
      refName: string,
      options?: { readonly allowRemoteOfCurrent?: boolean },
    ) {
      const gitCommonDir = (yield* resolveRepositoryPaths(cwd).pipe(
        Effect.orElseSucceed(() => null),
      ))?.gitCommonDir;
      const inputsStamp =
        gitCommonDir === undefined
          ? null
          : yield* readBaseBranchInputsStamp(cwd, gitCommonDir).pipe(
              Effect.orElseSucceed(() => null),
            );
      if (inputsStamp === null) {
        return yield* findBaseBranchForNoUpstream(cwd, refName, options);
      }
      const key = {
        cwd: normalizeRepositoryPathsCacheKey(cwd),
        refName,
        inputsStamp,
      };
      const allowRemoteOfCurrent = options?.allowRemoteOfCurrent === true;
      const cacheKey = new BaseBranchCacheKey({ ...key, allowRemoteOfCurrent });
      const entry = yield* Cache.get(baseBranchCache, cacheKey);
      // A fallback forced by a failed remote lookup must not outlive the failure.
      if (entry.degraded) {
        yield* Cache.invalidate(baseBranchCache, cacheKey);
      } else if (!entry.dependsOnRemoteOfCurrent) {
        yield* Cache.set(
          baseBranchCache,
          new BaseBranchCacheKey({ ...key, allowRemoteOfCurrent: !allowRemoteOfCurrent }),
          entry,
        );
      }
      return entry.base;
    },
  );

  const computeAheadCountAgainstBase = Effect.fn("computeAheadCountAgainstBase")(function* (
    cwd: string,
    refName: string,
  ) {
    const base = yield* resolveBaseBranchForNoUpstream(cwd, refName);
    if (!base) {
      return 0;
    }

    const result = yield* executeGit(
      "GitVcsDriver.computeAheadCountAgainstBase",
      cwd,
      ["rev-list", "--count", "--end-of-options", `${base.comparisonRef}..HEAD`],
      { allowNonZeroExit: true },
    );
    if (result.exitCode !== 0) {
      return 0;
    }

    const parsed = Number.parseInt(result.stdout.trim(), 10);
    return Number.isFinite(parsed) ? Math.max(0, parsed) : 0;
  });

  return {
    findBaseBranchForNoUpstream,
    readBaseBranchInputsStamp,
    baseBranchCache,
    resolveBaseBranchForNoUpstream,
    computeAheadCountAgainstBase,
  };
});

export type GitBaseBranch = Effect.Success<ReturnType<typeof makeGitBaseBranch>>;
