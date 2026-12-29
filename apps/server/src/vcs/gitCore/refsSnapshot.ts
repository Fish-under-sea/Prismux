import * as Cache from "effect/Cache";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import type * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import type * as Path from "effect/Path";

import type { VcsRef } from "@prismux/core-contracts";
import { dedupeRemoteBranchesWithLocalMatches } from "@prismux/core-shared/git";
import { parseRemoteNames, parseRemoteRefWithRemoteNames } from "../../git/remoteRefs.ts";
import type * as GitVcsDriver from "../GitVcsDriver.ts";
import {
  GitRefsRefreshCacheKey,
  GitRefsSnapshotCacheKey,
  LIST_REFS_REFRESH_COALESCE_TTL,
  LIST_REFS_REFRESH_FAILURE_COOLDOWN,
  LIST_REFS_SNAPSHOT_CACHE_CAPACITY,
  LIST_REFS_SNAPSHOT_CACHE_TTL,
  REF_SNAPSHOT_MAX_OUTPUT_BYTES,
  REPOSITORY_PATHS_CACHE_CAPACITY,
  type GitRefsSnapshot,
} from "./constants.ts";
import { isMissingGitCwdError } from "./errors.ts";
import type { GitCommandExecutor } from "./execution.ts";
import {
  filterBranchesForListQuery,
  paginateBranches,
  parseDefaultBranchFromRemoteHeadRef,
} from "./parsers.ts";
import type { GitRepositoryState } from "./repositoryState.ts";

export interface GitRefsSnapshotDeps {
  readonly fileSystem: FileSystem.FileSystem;
  readonly path: Path.Path;
  readonly exec: GitCommandExecutor;
  readonly repoState: GitRepositoryState;
}

export const makeGitRefsSnapshot = Effect.fn("makeGitRefsSnapshot")(function* (
  deps: GitRefsSnapshotDeps,
) {
  const { fileSystem, path, exec, repoState } = deps;
  const { executeGit, executeGitWithStableDiagnostics } = exec;
  const {
    resolveGitCommonDir,
    worktreeBranchPathsCache,
    resolveRepositoryPaths,
    repositoryPathsCache,
    repositoryPathsRefreshCache,
    normalizeRepositoryPathsCacheKey,
    readCurrentBranch,
    branchExists,
    readGitCommonDir,
    invalidateStatusStaticCaches,
  } = repoState;

  const readLocalStatusRefSnapshot = Effect.fn("GitVcsDriver.readLocalStatusRefSnapshot")(
    function* (cwd: string) {
      const result = yield* executeGit(
        "GitVcsDriver.readLocalStatusRefSnapshot",
        cwd,
        ["show-ref", "--head"],
        {
          allowNonZeroExit: true,
          maxOutputBytes: REF_SNAPSHOT_MAX_OUTPUT_BYTES,
        },
      );
      if (result.exitCode !== 0) return null;
      const symbolicHead = yield* executeGit(
        "GitVcsDriver.readLocalStatusRefSnapshot",
        cwd,
        ["symbolic-ref", "--quiet", "HEAD"],
        { allowNonZeroExit: true },
      );
      // Exit 1 means detached HEAD; other failures require a full status read.
      if (symbolicHead.exitCode !== 0 && symbolicHead.exitCode !== 1) return null;
      // Deepening a shallow clone changes ancestry without moving refs.
      const gitCommonDir = yield* resolveGitCommonDir(cwd);
      const shallowPath = path.join(gitCommonDir, "shallow");
      const shallow = (yield* fileSystem.exists(shallowPath))
        ? yield* fileSystem.readFileString(shallowPath)
        : "";
      return `${result.stdout}\0${symbolicHead.stdout}\0${shallow}`;
    },
    Effect.orElseSucceed(() => null),
  );

  const readRefSnapshot: GitVcsDriver.GitVcsDriver["Service"]["readRefSnapshot"] = Effect.fn(
    "GitVcsDriver.readRefSnapshot",
  )(
    function* (cwd, refs) {
      const localRefs = refs ?? (yield* readLocalStatusRefSnapshot(cwd));
      if (localRefs === null) return null;
      const gitCommonDir = yield* resolveGitCommonDir(cwd);
      const worktrees = yield* Cache.get(worktreeBranchPathsCache, gitCommonDir).pipe(
        Effect.timeoutOption(5_000),
        Effect.map(Option.getOrNull),
      );
      return worktrees === null ? null : `${localRefs}\0${worktrees.stamp}`;
    },
    Effect.orElseSucceed(() => null),
  );

  const readGitRefsSnapshot = Effect.fn("readGitRefsSnapshot")(function* (gitCommonDir: string) {
    const fetchCwd =
      path.basename(gitCommonDir) === ".git" ? path.dirname(gitCommonDir) : gitCommonDir;
    const gitDirArgs = ["--git-dir", gitCommonDir] as const;
    // Read occupancy first so a concurrent worktree addition changes the cached stamp.
    const worktrees = yield* Cache.get(worktreeBranchPathsCache, gitCommonDir);
    const [refsResult, defaultRefResult, remoteNamesResult] = yield* Effect.all(
      [
        executeGitWithStableDiagnostics(
          "GitVcsDriver.listRefs.snapshotRefs",
          fetchCwd,
          [
            ...gitDirArgs,
            "for-each-ref",
            "--format=%(refname)%09%(committerdate:unix)%09%(symref)%09%(upstream)",
            "refs/heads",
            "refs/remotes",
          ],
          {
            timeoutMs: 30_000,
            maxOutputBytes: 16 * 1024 * 1024,
            fallbackErrorDetail: "Git ref snapshot enumeration failed.",
          },
        ),
        executeGit(
          "GitVcsDriver.listRefs.defaultRef",
          fetchCwd,
          [
            ...gitDirArgs,
            "rev-parse",
            "--verify",
            "--quiet",
            "--symbolic-full-name",
            "refs/remotes/origin/HEAD",
          ],
          {
            timeoutMs: 5_000,
            allowNonZeroExit: true,
          },
        ),
        executeGit("GitVcsDriver.listRefs.remoteNames", fetchCwd, [...gitDirArgs, "remote"], {
          timeoutMs: 5_000,
          allowNonZeroExit: true,
        }),
      ],
      { concurrency: 2 },
    );

    const remoteNames =
      remoteNamesResult.exitCode === 0 ? parseRemoteNames(remoteNamesResult.stdout) : [];
    if (remoteNamesResult.exitCode !== 0 && remoteNamesResult.stderr.trim().length > 0) {
      yield* Effect.logWarning(
        `GitVcsDriver.listRefs: remote name lookup returned code ${remoteNamesResult.exitCode} for ${gitCommonDir}: ${remoteNamesResult.stderr.trim()}. Falling back to an empty remote name list.`,
      );
    }
    const defaultBranch =
      defaultRefResult.exitCode === 0
        ? parseDefaultBranchFromRemoteHeadRef(defaultRefResult.stdout, "origin")
        : null;
    const localBranches: Array<{ readonly ref: VcsRef; readonly lastCommit: number }> = [];
    const remoteBranches: Array<{ readonly ref: VcsRef; readonly lastCommit: number }> = [];

    for (const line of refsResult.stdout.split("\n")) {
      if (line.length === 0) continue;
      const [fullRefName, lastCommitRaw, symbolicTarget, upstreamRef] = line.split("\t");
      if (!fullRefName || symbolicTarget) continue;
      const parsedLastCommit = Number.parseInt(lastCommitRaw ?? "0", 10);
      const lastCommit = Number.isFinite(parsedLastCommit) ? parsedLastCommit : 0;

      if (fullRefName.startsWith("refs/heads/")) {
        const name = fullRefName.slice("refs/heads/".length);
        localBranches.push({
          ref: {
            name,
            current: false,
            isRemote: false,
            isDefault: name === defaultBranch,
            worktreePath: worktrees?.paths.get(name) ?? null,
            ...(upstreamRef ? { upstreamRef } : {}),
          },
          lastCommit,
        });
        continue;
      }
      if (!fullRefName.startsWith("refs/remotes/")) continue;

      const name = fullRefName.slice("refs/remotes/".length);
      const parsedRemoteRef = parseRemoteRefWithRemoteNames(name, remoteNames);
      const remoteBranch: VcsRef = {
        name,
        current: false,
        isRemote: true,
        isDefault:
          defaultBranch !== null &&
          parsedRemoteRef?.remoteName === "origin" &&
          parsedRemoteRef.branchName === defaultBranch,
        worktreePath: null,
        ...(parsedRemoteRef ? { remoteName: parsedRemoteRef.remoteName } : {}),
      };
      remoteBranches.push({ ref: remoteBranch, lastCommit });
    }

    const byRecencyThenName = (
      left: { readonly ref: VcsRef; readonly lastCommit: number },
      right: { readonly ref: VcsRef; readonly lastCommit: number },
    ) =>
      left.lastCommit !== right.lastCommit
        ? right.lastCommit - left.lastCommit
        : left.ref.name.localeCompare(right.ref.name);

    return {
      defaultBranch,
      localBranches: localBranches.toSorted(byRecencyThenName).map(({ ref }) => ref),
      remoteBranches: remoteBranches.toSorted(byRecencyThenName).map(({ ref }) => ref),
      hasPrimaryRemote: remoteNames.length > 0,
      worktreeStamp: worktrees?.stamp ?? null,
    } satisfies GitRefsSnapshot;
  });

  const listRefsEpochByCommonDir = new Map<string, number>();
  let listRefsEpochSequence = 0;
  const bumpListRefsEpoch = (gitCommonDir: string): number => {
    const nextEpoch = ++listRefsEpochSequence;
    listRefsEpochByCommonDir.delete(gitCommonDir);
    listRefsEpochByCommonDir.set(gitCommonDir, nextEpoch);
    if (listRefsEpochByCommonDir.size > LIST_REFS_SNAPSHOT_CACHE_CAPACITY) {
      const oldestKey = listRefsEpochByCommonDir.keys().next().value;
      if (oldestKey !== undefined) {
        listRefsEpochByCommonDir.delete(oldestKey);
      }
    }
    return nextEpoch;
  };
  const listRefsGenerationByCommonDir = new Map<string, number>();
  let listRefsGenerationSequence = 0;
  const setListRefsGeneration = (gitCommonDir: string, generation: number): number => {
    listRefsGenerationByCommonDir.delete(gitCommonDir);
    listRefsGenerationByCommonDir.set(gitCommonDir, generation);
    if (listRefsGenerationByCommonDir.size > LIST_REFS_SNAPSHOT_CACHE_CAPACITY) {
      const oldestKey = listRefsGenerationByCommonDir.keys().next().value;
      if (oldestKey !== undefined) {
        listRefsGenerationByCommonDir.delete(oldestKey);
      }
    }
    return generation;
  };
  const currentListRefsGeneration = (gitCommonDir: string): number => {
    const current = listRefsGenerationByCommonDir.get(gitCommonDir);
    return current === undefined
      ? setListRefsGeneration(gitCommonDir, ++listRefsGenerationSequence)
      : setListRefsGeneration(gitCommonDir, current);
  };
  const bumpListRefsGeneration = (gitCommonDir: string): number =>
    setListRefsGeneration(gitCommonDir, ++listRefsGenerationSequence);

  const listRefsSnapshotCache = yield* Cache.makeWith(
    (cacheKey: GitRefsSnapshotCacheKey) => readGitRefsSnapshot(cacheKey.gitCommonDir),
    {
      capacity: LIST_REFS_SNAPSHOT_CACHE_CAPACITY,
      timeToLive: (exit) => (Exit.isSuccess(exit) ? LIST_REFS_SNAPSHOT_CACHE_TTL : Duration.zero),
    },
  );
  // Readers only ask for the current epoch and Cache expires entries lazily, so a superseded
  // snapshot (megabytes in a repository with many remote branches) would stay until evicted.
  const advanceListRefsEpoch = Effect.fn("GitVcsDriver.advanceListRefsEpoch")(function* (
    gitCommonDir: string,
  ) {
    const previous = listRefsEpochByCommonDir.get(gitCommonDir);
    const epoch = bumpListRefsEpoch(gitCommonDir);
    if (previous !== undefined) {
      yield* Cache.invalidate(
        listRefsSnapshotCache,
        new GitRefsSnapshotCacheKey({ gitCommonDir, epoch: previous }),
      );
    }
    return epoch;
  });
  const listRefsRefreshSnapshotCache = yield* Cache.makeWith(
    (cacheKey: GitRefsRefreshCacheKey) =>
      advanceListRefsEpoch(cacheKey.gitCommonDir).pipe(
        Effect.flatMap((epoch) =>
          Cache.get(
            listRefsSnapshotCache,
            new GitRefsSnapshotCacheKey({ gitCommonDir: cacheKey.gitCommonDir, epoch }),
          ),
        ),
      ),
    {
      capacity: LIST_REFS_SNAPSHOT_CACHE_CAPACITY,
      timeToLive: (exit) =>
        Exit.isSuccess(exit) ? LIST_REFS_REFRESH_COALESCE_TTL : LIST_REFS_REFRESH_FAILURE_COOLDOWN,
    },
  );
  const invalidateListRefsSnapshots = Effect.fn("GitVcsDriver.invalidateListRefsSnapshots")(
    function* (gitCommonDir: string, generation: number) {
      bumpListRefsGeneration(gitCommonDir);
      yield* advanceListRefsEpoch(gitCommonDir);
      yield* Cache.invalidate(
        listRefsRefreshSnapshotCache,
        new GitRefsRefreshCacheKey({ gitCommonDir, generation }),
      );
    },
  );
  const resolveListRefsSnapshot = Effect.fn("resolveListRefsSnapshot")(function* (
    gitCommonDir: string,
    refresh: boolean,
  ) {
    while (true) {
      const generation = currentListRefsGeneration(gitCommonDir);
      const currentEpoch = listRefsEpochByCommonDir.get(gitCommonDir);
      if (refresh || currentEpoch === undefined) {
        const key = new GitRefsRefreshCacheKey({ gitCommonDir, generation });
        const cached = yield* Cache.getOption(listRefsRefreshSnapshotCache, key);
        if (Option.isNone(cached)) {
          const snapshot = yield* Cache.get(listRefsRefreshSnapshotCache, key);
          if (currentListRefsGeneration(gitCommonDir) === generation) return snapshot;
          continue;
        }
        // A joined load may have read occupancy before this refresh was requested.
        const worktrees = yield* Cache.get(worktreeBranchPathsCache, gitCommonDir).pipe(
          Effect.orElseSucceed(() => null),
        );
        if (currentListRefsGeneration(gitCommonDir) !== generation) continue;
        if (worktrees === null || cached.value.worktreeStamp === worktrees.stamp)
          return cached.value;
        yield* invalidateListRefsSnapshots(gitCommonDir, generation);
        continue;
      }
      const snapshot = yield* Cache.get(
        listRefsSnapshotCache,
        new GitRefsSnapshotCacheKey({ gitCommonDir, epoch: currentEpoch }),
      );
      if (currentListRefsGeneration(gitCommonDir) === generation) {
        return snapshot;
      }
    }
  });
  const invalidateListRefsSnapshot = Effect.fn("invalidateListRefsSnapshot")(function* (
    cwd: string,
    gitCommonDir?: string | null,
  ) {
    const repositoryPathsCacheKey = normalizeRepositoryPathsCacheKey(cwd);
    const commonDir =
      gitCommonDir === undefined
        ? (yield* Cache.get(repositoryPathsCache, repositoryPathsCacheKey))?.gitCommonDir
        : gitCommonDir;
    if (commonDir == null) return;
    yield* invalidateListRefsSnapshots(commonDir, currentListRefsGeneration(commonDir));
    yield* Cache.invalidate(repositoryPathsRefreshCache, repositoryPathsCacheKey);
    yield* Cache.invalidate(repositoryPathsCache, repositoryPathsCacheKey);
  });

  // Single-flight only: concurrent ref lists share one read, and none outlives a checkout.
  const listRefsCurrentBranchCache = yield* Cache.makeWith(
    (cwd: string) => readCurrentBranch("GitVcsDriver.listRefs.currentBranch", cwd),
    { capacity: REPOSITORY_PATHS_CACHE_CAPACITY, timeToLive: () => Duration.zero },
  );

  const listRefs: GitVcsDriver.GitVcsDriver["Service"]["listRefs"] = Effect.fn("listRefs")(
    function* (input) {
      const repositoryPaths = yield* resolveRepositoryPaths(input.cwd, input.refresh === true).pipe(
        Effect.catchTags({
          GitCommandError: (error) =>
            isMissingGitCwdError(error) ? Effect.succeed(null) : Effect.fail(error),
        }),
      );
      if (repositoryPaths === null) {
        return {
          refs: [],
          isRepo: false,
          hasPrimaryRemote: false,
          nextCursor: null,
          totalCount: 0,
        };
      }

      // Both caches outlive a checkout made outside Prismux, so this checkout's branch is read
      // on every call and replaces whatever the cached snapshot claims for it.
      const [snapshot, currentBranch] = yield* Effect.all(
        [
          resolveListRefsSnapshot(repositoryPaths.gitCommonDir, input.refresh === true),
          Cache.get(listRefsCurrentBranchCache, normalizeRepositoryPathsCacheKey(input.cwd)).pipe(
            Effect.orElseSucceed(() => null),
          ),
        ],
        { concurrency: 2 },
      );
      const { worktreeRoot } = repositoryPaths;
      // The snapshot misses a branch created outside Prismux until it refreshes. An unborn HEAD
      // names a branch with no ref yet, so the ref must exist before it is listed.
      const currentBranchUnlisted =
        currentBranch !== null && !snapshot.localBranches.some((ref) => ref.name === currentBranch);
      const unlistedCurrentBranch: ReadonlyArray<VcsRef> =
        currentBranchUnlisted &&
        (yield* branchExists(input.cwd, currentBranch).pipe(Effect.orElseSucceed(() => false)))
          ? [
              {
                name: currentBranch,
                current: true,
                isRemote: false,
                isDefault: currentBranch === snapshot.defaultBranch,
                worktreePath: worktreeRoot,
              },
            ]
          : [];
      const listedBranches = snapshot.localBranches.map((ref) => {
        const current = ref.name === currentBranch;
        return {
          ...ref,
          worktreePath:
            worktreeRoot === null
              ? ref.worktreePath
              : current
                ? worktreeRoot
                : ref.worktreePath === worktreeRoot
                  ? null
                  : ref.worktreePath,
          current,
        };
      });
      const localBranches = [...unlistedCurrentBranch, ...listedBranches];
      const combinedBranches = input.includeMatchingRemoteRefs
        ? [...localBranches, ...snapshot.remoteBranches]
        : dedupeRemoteBranchesWithLocalMatches([...localBranches, ...snapshot.remoteBranches]);
      const allBranches = combinedBranches.toSorted((left, right) => {
        const leftPriority = left.current ? 0 : left.isDefault ? 1 : 2;
        const rightPriority = right.current ? 0 : right.isDefault ? 1 : 2;
        return leftPriority - rightPriority;
      });
      const branchesForKind =
        input.refKind === "local"
          ? allBranches.filter((ref) => !ref.isRemote)
          : input.refKind === "remote"
            ? allBranches.filter((ref) => ref.isRemote)
            : allBranches;
      const refs = paginateBranches({
        refs: filterBranchesForListQuery(branchesForKind, input.query),
        cursor: input.cursor,
        limit: input.limit,
      });

      return {
        ...(repositoryPaths.isAtRepositoryRoot === undefined
          ? {}
          : { isAtRepositoryRoot: repositoryPaths.isAtRepositoryRoot }),
        refs: [...refs.refs],
        isRepo: true,
        hasPrimaryRemote: snapshot.hasPrimaryRemote,
        nextCursor: refs.nextCursor,
        totalCount: refs.totalCount,
      };
    },
  );

  const withListRefsInvalidation = <A, E>(
    cwd: string,
    effect: Effect.Effect<A, E>,
  ): Effect.Effect<A, E> =>
    effect.pipe(
      Effect.ensuring(
        Effect.all([
          invalidateListRefsSnapshot(cwd).pipe(Effect.ignore),
          invalidateStatusStaticCaches(cwd).pipe(Effect.ignore),
        ]),
      ),
    );

  const invalidateWorktreeCreationCaches = Effect.fn(
    "GitVcsDriverCore.invalidateWorktreeCreationCaches",
  )(function* (cwd: string) {
    // Prefer the in-memory repositoryPathsCache hit to avoid spawning an extra `git rev-parse`
    // at the end of every worktree creation.
    let gitCommonDir = yield* Cache.getOption(
      repositoryPathsCache,
      normalizeRepositoryPathsCacheKey(cwd),
    ).pipe(
      Effect.map((cached) => Option.getOrNull(cached)?.gitCommonDir ?? null),
      Effect.orElseSucceed(() => null),
    );
    if (gitCommonDir === null) {
      gitCommonDir = yield* readGitCommonDir(cwd).pipe(
        Effect.catchTags({ GitCommandError: () => Effect.succeed(null) }),
      );
    }
    yield* Effect.all([
      invalidateListRefsSnapshot(cwd, gitCommonDir).pipe(Effect.ignore),
      invalidateStatusStaticCaches(cwd, gitCommonDir).pipe(Effect.ignore),
    ]);
  });

  const invalidateRefs: GitVcsDriver.GitVcsDriver["Service"]["invalidateRefs"] = Effect.fn(
    "GitVcsDriver.invalidateRefs",
  )(function* (cwd) {
    // First, so a cached "not a repository" cannot end the ref invalidation early.
    const cacheKey = normalizeRepositoryPathsCacheKey(cwd);
    yield* Cache.invalidate(repositoryPathsRefreshCache, cacheKey);
    yield* Cache.invalidate(repositoryPathsCache, cacheKey);
    return yield* withListRefsInvalidation(cwd, Effect.void);
  });

  return {
    readLocalStatusRefSnapshot,
    readRefSnapshot,
    readGitRefsSnapshot,
    currentListRefsGeneration,
    resolveListRefsSnapshot,
    invalidateListRefsSnapshot,
    listRefs,
    withListRefsInvalidation,
    invalidateWorktreeCreationCaches,
    invalidateRefs,
  };
});

export type GitRefsSnapshotService = Effect.Success<ReturnType<typeof makeGitRefsSnapshot>>;
