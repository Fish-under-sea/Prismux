import * as Cache from "effect/Cache";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import type * as FileSystem from "effect/FileSystem";
import type * as Path from "effect/Path";

import { GitCommandError } from "@prismux/core-contracts";
import {
  parseRemoteNames,
  parseRemoteNamesInGitOrder,
  parseRemoteRefWithRemoteNames,
} from "../../git/remoteRefs.ts";
import type * as GitVcsDriver from "../GitVcsDriver.ts";
import {
  LIST_REFS_SNAPSHOT_CACHE_CAPACITY,
  NON_REPOSITORY_PATHS_CACHE_TTL,
  REPOSITORY_PATHS_CACHE_CAPACITY,
  REPOSITORY_PATHS_CACHE_TTL,
  REPOSITORY_PATHS_REFRESH_COALESCE_TTL,
  STATUS_DEFAULT_BRANCH_CACHE_TTL,
  STATUS_ORIGIN_EXISTS_CACHE_TTL,
  branchBaseConfigKey,
  legacyBranchBaseConfigKey,
  legacyT3BranchBaseConfigKey,
  type GitRepositoryPaths,
} from "./constants.ts";
import { gitCommandContext, isNonRepositoryGitStderr, retryWhileConfigLocked } from "./errors.ts";
import type { GitCommandExecutor } from "./execution.ts";
import {
  branchNameFromHeadRef,
  parseDefaultBranchFromRemoteHeadRef,
  parseUpstreamRefByFirstSeparator,
  parseUpstreamRefWithRemoteNames,
  parseWorktreeBranchPaths,
  refuseOptionLikeRefName,
} from "./parsers.ts";

export interface GitRepositoryStateDeps {
  readonly fileSystem: FileSystem.FileSystem;
  readonly path: Path.Path;
  readonly exec: GitCommandExecutor;
}

export const makeGitRepositoryState = Effect.fn("makeGitRepositoryState")(function* (
  deps: GitRepositoryStateDeps,
) {
  const { fileSystem, path, exec } = deps;
  const {
    executeGit,
    executeGitWithStableDiagnostics,
    runGitStdout,
    executeWorktreeList,
    readConfigValue,
  } = exec;

  const normalizeRepositoryPathsCacheKey = (cwd: string) => path.normalize(path.resolve(cwd));

  const resolveGitCommonDirOutput = Effect.fn("resolveGitCommonDirOutput")(function* (
    cwd: string,
    commonDirOutput: string,
  ) {
    // Git reports relative paths from the physical cwd, which can differ from a symlink.
    const physicalCwd = yield* fileSystem.realPath(cwd).pipe(Effect.orElseSucceed(() => cwd));
    const resolvedGitCommonDir = path.isAbsolute(commonDirOutput)
      ? path.normalize(commonDirOutput)
      : path.resolve(physicalCwd, commonDirOutput);
    return yield* fileSystem
      .realPath(resolvedGitCommonDir)
      .pipe(Effect.orElseSucceed(() => resolvedGitCommonDir));
  });

  const readGitCommonDir = Effect.fn("readGitCommonDir")(function* (cwd: string) {
    const commonDirResult = yield* executeGitWithStableDiagnostics(
      "GitVcsDriver.resolveRepositoryPaths.commonDir",
      cwd,
      ["rev-parse", "--git-common-dir"],
      {
        timeoutMs: 5_000,
        allowNonZeroExit: true,
      },
    );
    if (commonDirResult.exitCode !== 0) {
      const stderr = commonDirResult.stderr.trim();
      if (isNonRepositoryGitStderr(stderr)) {
        return null;
      }
      return yield* new GitCommandError({
        ...gitCommandContext({
          operation: "GitVcsDriver.resolveRepositoryPaths.commonDir",
          cwd,
          args: ["rev-parse", "--git-common-dir"],
        }),
        detail: "Failed to resolve the Git common directory.",
        exitCode: commonDirResult.exitCode,
        stdoutLength: commonDirResult.stdout.length,
        stderrLength: commonDirResult.stderr.length,
      });
    }

    return yield* resolveGitCommonDirOutput(cwd, commonDirResult.stdout.replace(/\n$/, ""));
  });

  const normalizeWorktreeRootOutput = (cwd: string, output: string) =>
    output.length > 0
      ? path.normalize(path.isAbsolute(output) ? output : path.resolve(cwd, output))
      : null;

  const readWorktreeRoot = Effect.fn("readWorktreeRoot")(function* (cwd: string) {
    const result = yield* executeGit(
      "GitVcsDriver.resolveRepositoryPaths.worktreeRoot",
      cwd,
      ["rev-parse", "--show-toplevel"],
      {
        timeoutMs: 5_000,
        allowNonZeroExit: true,
      },
    );
    // Git terminates --show-toplevel with exactly one "\n" on every platform (stdout is
    // binary mode on Windows). Whitespace before it belongs to the path and must survive,
    // because this root becomes the editor target for every repository-relative status path.
    const output = result.stdout.endsWith("\n") ? result.stdout.slice(0, -1) : result.stdout;
    return result.exitCode === 0 ? normalizeWorktreeRootOutput(cwd, output) : null;
  });

  const readCurrentBranch = (operation: string, cwd: string) =>
    executeGit(operation, cwd, ["symbolic-ref", "--quiet", "HEAD"], {
      timeoutMs: 5_000,
      allowNonZeroExit: true,
    }).pipe(
      Effect.map((result) => (result.exitCode === 0 ? branchNameFromHeadRef(result.stdout) : null)),
    );

  const resolveRepositoryPathsUncached = Effect.fn("resolveRepositoryPathsUncached")(function* (
    cwd: string,
  ) {
    const layout = yield* executeGitWithStableDiagnostics(
      "GitVcsDriver.resolveRepositoryPaths.layout",
      cwd,
      ["rev-parse", "--git-common-dir", "--show-toplevel"],
      { timeoutMs: 5_000, allowNonZeroExit: true },
    );
    // --show-toplevel fails outside a work tree (a bare repository), and a newline in either
    // path splits the output further; both fall back to separate reads.
    const fields = layout.stdout.replace(/\n$/, "").split("\n");
    const [commonDirOutput, worktreeRootOutput] =
      layout.exitCode === 0 && fields.length === 2 && fields.every((field) => field.length > 0)
        ? fields
        : [];
    const gitCommonDir =
      commonDirOutput === undefined
        ? yield* readGitCommonDir(cwd)
        : yield* resolveGitCommonDirOutput(cwd, commonDirOutput);
    if (gitCommonDir === null) return null;
    const worktreeRoot =
      worktreeRootOutput !== undefined
        ? normalizeWorktreeRootOutput(cwd, worktreeRootOutput)
        : layout.exitCode === 0
          ? yield* readWorktreeRoot(cwd)
          : null;
    // Git reports physical roots, so resolve project aliases before comparing.
    const isAtRepositoryRoot =
      worktreeRoot === null
        ? undefined
        : yield* fileSystem.realPath(cwd).pipe(
            Effect.map((physicalCwd) => path.relative(worktreeRoot, physicalCwd) === ""),
            Effect.orElseSucceed(() => undefined),
          );

    return {
      gitCommonDir,
      worktreeRoot,
      isAtRepositoryRoot,
    } satisfies GitRepositoryPaths;
  });

  const repositoryPathsCache = yield* Cache.makeWith(
    (cwd: string) => resolveRepositoryPathsUncached(cwd),
    {
      capacity: REPOSITORY_PATHS_CACHE_CAPACITY,
      timeToLive: Exit.match({
        onSuccess: (repositoryPaths) =>
          repositoryPaths === null ? NON_REPOSITORY_PATHS_CACHE_TTL : REPOSITORY_PATHS_CACHE_TTL,
        onFailure: () => Duration.zero,
      }),
    },
  );
  const repositoryPathsRefreshCache = yield* Cache.makeWith(
    (cwd: string) =>
      Cache.invalidate(repositoryPathsCache, cwd).pipe(
        Effect.andThen(Cache.get(repositoryPathsCache, cwd)),
      ),
    {
      capacity: REPOSITORY_PATHS_CACHE_CAPACITY,
      timeToLive: Exit.match({
        onSuccess: (repositoryPaths) =>
          repositoryPaths === null
            ? NON_REPOSITORY_PATHS_CACHE_TTL
            : REPOSITORY_PATHS_REFRESH_COALESCE_TTL,
        onFailure: () => Duration.zero,
      }),
    },
  );

  const resolveRepositoryPaths = (cwd: string, refresh = false) => {
    const cacheKey = normalizeRepositoryPathsCacheKey(cwd);
    return Cache.get(refresh ? repositoryPathsRefreshCache : repositoryPathsCache, cacheKey);
  };

  const resolveGitCommonDir = Effect.fn("resolveGitCommonDir")(function* (cwd: string) {
    const repositoryPaths = yield* resolveRepositoryPaths(cwd);
    if (repositoryPaths !== null) {
      return repositoryPaths.gitCommonDir;
    }
    return yield* new GitCommandError({
      ...gitCommandContext({
        operation: "GitVcsDriver.resolveGitCommonDir",
        cwd,
        args: ["rev-parse", "--git-common-dir"],
      }),
      detail: "Cannot resolve a Git common directory outside a repository.",
    });
  });

  const resolveReviewRepository = Effect.fn("resolveReviewRepository")(function* (
    cwd: string,
    needsCurrentBranch: boolean,
  ) {
    // A cached layout outlives a removed cwd, which must still read as a missing cwd.
    if (
      !needsCurrentBranch &&
      !(yield* fileSystem.exists(cwd).pipe(Effect.orElseSucceed(() => true)))
    ) {
      return null;
    }
    const repository = yield* resolveRepositoryPaths(cwd);
    if (repository?.worktreeRoot == null) return null;
    // The cached branch outlives a checkout made outside Prismux, so it is read fresh.
    const currentBranch = needsCurrentBranch
      ? yield* readCurrentBranch("GitVcsDriver.review.currentBranch", cwd)
      : null;
    return { worktreeRoot: repository.worktreeRoot, currentBranch };
  });

  const readWorktreeBranchPaths = Effect.fn("GitVcsDriver.readWorktreeBranchPaths")(function* (
    gitCommonDir: string,
  ) {
    const cwd = path.basename(gitCommonDir) === ".git" ? path.dirname(gitCommonDir) : gitCommonDir;
    const result = yield* executeWorktreeList(
      "GitVcsDriver.readWorktreeBranchPaths",
      cwd,
      ["--git-dir", gitCommonDir],
      { allowNonZeroExit: true, maxOutputBytes: 16 * 1024 * 1024 },
    );
    if (result.exitCode !== 0) return null;

    const entries = [...parseWorktreeBranchPaths(result.stdout)].map(
      ([branchName, worktreePath]) =>
        [branchName, path.normalize(path.resolve(worktreePath))] as const,
    );
    // Without core.worktree, Git reports a separate git dir as the main checkout.
    const normalizedGitCommonDir = path.normalize(path.resolve(gitCommonDir));
    const existing = yield* Effect.filter(
      entries,
      ([, worktreePath]) =>
        worktreePath === normalizedGitCommonDir
          ? Effect.succeed(false)
          : fileSystem.stat(worktreePath).pipe(
              Effect.as(true),
              Effect.orElseSucceed(() => false),
            ),
      { concurrency: 16 },
    );
    return {
      paths: new Map(existing),
      stamp: existing
        .map((entry) => JSON.stringify(entry))
        .sort()
        .join("\n"),
    };
  });

  // Share overlapping reads without retaining occupancy across external Git commands.
  const worktreeBranchPathsCache = yield* Cache.makeWith(readWorktreeBranchPaths, {
    capacity: LIST_REFS_SNAPSHOT_CACHE_CAPACITY,
    timeToLive: () => Duration.zero,
  });

  const resolveDefaultBranchName = (
    cwd: string,
    remoteName: string,
    gitDirArgs: ReadonlyArray<string> = [],
  ): Effect.Effect<string | null, GitCommandError> =>
    executeGit(
      "GitVcsDriver.resolveDefaultBranchName",
      cwd,
      // Unlike `symbolic-ref`, this fails when the remote deleted the branch HEAD points at.
      [
        ...gitDirArgs,
        "rev-parse",
        "--verify",
        "--quiet",
        "--symbolic-full-name",
        `refs/remotes/${remoteName}/HEAD`,
      ],
      { allowNonZeroExit: true },
    ).pipe(
      Effect.map((result) => {
        if (result.exitCode !== 0) {
          return null;
        }
        return parseDefaultBranchFromRemoteHeadRef(result.stdout, remoteName);
      }),
    );

  const remoteBranchExists: GitVcsDriver.GitVcsDriver["Service"]["remoteBranchExists"] = (input) =>
    executeGit(
      "GitVcsDriver.remoteBranchExists",
      input.cwd,
      ["show-ref", "--verify", "--quiet", `refs/remotes/${input.remoteName}/${input.refName}`],
      {
        allowNonZeroExit: true,
      },
    ).pipe(Effect.map((result) => result.exitCode === 0));

  const remoteExists: GitVcsDriver.GitVcsDriver["Service"]["remoteExists"] = (input) =>
    executeGit(
      "GitVcsDriver.remoteExists",
      input.cwd,
      ["remote", "get-url", "--", input.remoteName],
      {
        allowNonZeroExit: true,
      },
    ).pipe(Effect.map((result) => result.exitCode === 0));

  const originRemoteExists = (cwd: string): Effect.Effect<boolean, GitCommandError> =>
    remoteExists({ cwd, remoteName: "origin" });

  const listRemoteNames = (
    cwd: string,
    gitDirArgs: ReadonlyArray<string> = [],
  ): Effect.Effect<ReadonlyArray<string>, GitCommandError> =>
    runGitStdout("GitVcsDriver.listRemoteNames", cwd, [...gitDirArgs, "remote"]).pipe(
      Effect.map(parseRemoteNamesInGitOrder),
    );

  const resolvePublishBranchName = Effect.fn("resolvePublishBranchName")(function* (
    cwd: string,
    branchName: string,
  ) {
    const remoteNames = yield* listRemoteNames(cwd).pipe(Effect.orElseSucceed(() => []));
    const parsedRemoteRef = parseRemoteRefWithRemoteNames(branchName, remoteNames);
    return parsedRemoteRef?.branchName ?? branchName;
  });

  const resolvePrimaryDefaultBranchName = Effect.fn("GitVcsDriver.resolvePrimaryDefaultBranchName")(
    function* (cwd: string, gitDirArgs: ReadonlyArray<string> = []) {
      const originDefault = yield* resolveDefaultBranchName(cwd, "origin", gitDirArgs);
      if (originDefault !== null) return originDefault;
      const remoteNames = yield* listRemoteNames(cwd, gitDirArgs);
      const [firstRemote] = remoteNames;
      return firstRemote === undefined || remoteNames.includes("origin")
        ? null
        : yield* resolveDefaultBranchName(cwd, firstRemote, gitDirArgs);
    },
  );

  const defaultBranchCache = yield* Cache.makeWith(
    (gitCommonDir: string) =>
      Effect.gen(function* () {
        const fetchCwd =
          path.basename(gitCommonDir) === ".git" ? path.dirname(gitCommonDir) : gitCommonDir;
        return yield* resolvePrimaryDefaultBranchName(fetchCwd, ["--git-dir", gitCommonDir]);
      }),
    {
      capacity: 2_048,
      timeToLive: Exit.match({
        onSuccess: () => STATUS_DEFAULT_BRANCH_CACHE_TTL,
        onFailure: () => Duration.zero,
      }),
    },
  );

  const primaryRemoteExistsCache = yield* Cache.makeWith(
    (gitCommonDir: string) =>
      Effect.gen(function* () {
        const fetchCwd =
          path.basename(gitCommonDir) === ".git" ? path.dirname(gitCommonDir) : gitCommonDir;
        return yield* executeGit(
          "GitVcsDriver.statusDetails.primaryRemoteExists",
          fetchCwd,
          ["--git-dir", gitCommonDir, "remote"],
          { allowNonZeroExit: true },
        ).pipe(Effect.map((result) => result.exitCode === 0 && result.stdout.trim().length > 0));
      }),
    {
      capacity: 2_048,
      // A remote added outside Prismux must show on the next status read, so only a hit is kept.
      timeToLive: Exit.match({
        onSuccess: (exists) => (exists ? STATUS_ORIGIN_EXISTS_CACHE_TTL : Duration.zero),
        onFailure: () => Duration.zero,
      }),
    },
  );

  const invalidateStatusStaticCaches = Effect.fn("GitVcsDriverCore.invalidateStatusStaticCaches")(
    function* (cwd: string, gitCommonDir?: string | null) {
      const commonDir =
        gitCommonDir === undefined
          ? yield* readGitCommonDir(cwd).pipe(
              Effect.catchTags({ GitCommandError: () => Effect.succeed(null) }),
            )
          : gitCommonDir;
      const cacheKey = commonDir ?? normalizeRepositoryPathsCacheKey(cwd);
      yield* Cache.invalidate(defaultBranchCache, cacheKey);
      yield* Cache.invalidate(primaryRemoteExistsCache, cacheKey);
    },
  );

  const hasAnyRemote = (cwd: string) =>
    resolveRepositoryPaths(cwd).pipe(
      Effect.orElseSucceed(() => null),
      Effect.flatMap((paths) =>
        paths === null
          ? listRemoteNames(cwd).pipe(Effect.map((remoteNames) => remoteNames.length > 0))
          : Cache.get(primaryRemoteExistsCache, paths.gitCommonDir),
      ),
    );

  // Local-only repositories are normal and status polls them, so the span succeeds with null.
  // Callers that need a remote fail in their own span.
  const findPrimaryRemoteName = Effect.fn("resolvePrimaryRemoteName")(function* (cwd: string) {
    if (!(yield* hasAnyRemote(cwd))) {
      return null;
    }
    if (yield* originRemoteExists(cwd)) {
      return "origin";
    }
    const [firstRemote] = yield* listRemoteNames(cwd);
    return firstRemote ?? null;
  });

  const resolvePrimaryRemoteName = (cwd: string) =>
    findPrimaryRemoteName(cwd).pipe(
      Effect.filterOrFail(
        (remoteName): remoteName is string => remoteName !== null,
        () =>
          new GitCommandError({
            ...gitCommandContext({
              operation: "GitVcsDriver.resolvePrimaryRemoteName",
              cwd,
              args: ["remote"],
            }),
            detail: "No git remote is configured for this repository.",
          }),
      ),
    );

  const branchExists = (cwd: string, refName: string): Effect.Effect<boolean, GitCommandError> =>
    executeGit(
      "GitVcsDriver.branchExists",
      cwd,
      ["show-ref", "--verify", "--quiet", `refs/heads/${refName}`],
      {
        allowNonZeroExit: true,
        timeoutMs: 5_000,
      },
    ).pipe(Effect.map((result) => result.exitCode === 0));

  const resolveAvailableBranchName = Effect.fn("resolveAvailableBranchName")(function* (
    cwd: string,
    requestedBranch: string,
  ) {
    // Exceeding the limit fails the command, so the set is never built from a partial list.
    const { stdout } = yield* executeGit(
      "GitVcsDriver.resolveAvailableBranchName",
      cwd,
      ["for-each-ref", "--format=%(refname:strip=2)", "refs/heads/"],
      { maxOutputBytes: 16 * 1024 * 1024 },
    );
    // Reserve case variants too: loose refs can live on case-insensitive filesystems.
    const branches = new Set(
      stdout
        .split("\n")
        .filter(Boolean)
        .map((name) => name.toLowerCase()),
    );
    // A branch nested under a name (`t3-fix/child`) blocks it as surely as one with the name.
    const blockedNames = new Set(branches);
    for (const branch of branches) {
      const segments = branch.split("/");
      for (let index = 1; index < segments.length; index += 1) {
        blockedNames.add(segments.slice(0, index).join("/"));
      }
    }
    // An ancestor ref blocks every suffix beneath it, so flatten to a sibling.
    const segments = requestedBranch.split("/");
    const blockedByParent = segments.some(
      (_, index) => index > 0 && branches.has(segments.slice(0, index).join("/").toLowerCase()),
    );
    const desiredBranch = blockedByParent ? segments.join("-") : requestedBranch;
    if (!blockedNames.has(desiredBranch.toLowerCase())) return desiredBranch;
    for (let suffix = 1; suffix <= 100; suffix += 1) {
      const candidate = `${desiredBranch}-${suffix}`;
      if (!blockedNames.has(candidate.toLowerCase())) return candidate;
    }

    return yield* new GitCommandError({
      ...gitCommandContext({
        operation: "GitVcsDriver.renameBranch",
        cwd,
        args: ["branch", "-m", "--", desiredBranch],
      }),
      detail: `Could not find an available branch name for '${desiredBranch}'.`,
    });
  });

  // `git branch` writes a remote start point's upstream itself and fails outright if the
  // config is locked, so tracking is recorded afterwards by a write that retries.
  const createBranchAt = Effect.fn("createBranchAt")(function* (
    operation: string,
    input: GitVcsDriver.GitCreateBranchInput,
    fallbackErrorDetail: string,
    knownStartRef?: string | null,
  ) {
    // `git branch` does not read a lone - as the previous checkout.
    const startPoint = input.startPoint === "-" ? "@{-1}" : input.startPoint;
    yield* executeGitWithStableDiagnostics(
      operation,
      input.cwd,
      ["branch", "--no-track", "--", input.branch, startPoint],
      { fallbackErrorDetail },
    );
    const startRef =
      knownStartRef !== undefined && knownStartRef !== null
        ? knownStartRef
        : yield* executeGit(
            `${operation}.resolveStartPoint`,
            input.cwd,
            ["rev-parse", "--symbolic-full-name", startPoint],
            { allowNonZeroExit: true },
          ).pipe(Effect.map((result) => (result.exitCode === 0 ? result.stdout.trim() : "")));
    if (!startRef.startsWith("refs/remotes/")) return;
    yield* executeGitWithStableDiagnostics(
      `${operation}.track`,
      input.cwd,
      ["branch", `--set-upstream-to=${startRef}`, "--", input.branch],
      { writesSharedConfig: true },
    ).pipe(
      retryWhileConfigLocked,
      Effect.catch((cause) =>
        Effect.logWarning("created the branch without tracking its start point", { cause }),
      ),
    );
  });

  const createBranch: GitVcsDriver.GitVcsDriver["Service"]["createBranch"] = Effect.fn(
    "createBranch",
  )(function* (input) {
    yield* refuseOptionLikeRefName("GitVcsDriver.createBranch", input.cwd, input.startPoint);
    yield* createBranchAt("GitVcsDriver.createBranch", input, "git branch create failed");
  });

  const readBranchBase: GitVcsDriver.GitVcsDriver["Service"]["readBranchBase"] = Effect.fn(
    "GitVcsDriver.readBranchBase",
  )(function* (cwd, branch) {
    const base = yield* readConfigValue(cwd, branchBaseConfigKey(branch));
    if (base !== null) return base;
    const legacyT3Base = yield* readConfigValue(cwd, legacyT3BranchBaseConfigKey(branch));
    return legacyT3Base ?? (yield* readConfigValue(cwd, legacyBranchBaseConfigKey(branch)));
  });

  const resolveBranchBase = Effect.fn("GitVcsDriver.resolveBranchBase")(function* (
    cwd: string,
    refName: string,
  ) {
    const result = yield* executeGit(
      "GitVcsDriver.resolveBranchName.resolveRef",
      cwd,
      ["rev-parse", "--symbolic-full-name", "--verify", "--end-of-options", refName],
      { allowNonZeroExit: true },
    );
    if (result.exitCode !== 0) {
      const remoteName = yield* resolvePrimaryRemoteName(cwd).pipe(
        Effect.orElseSucceed(() => null),
      );
      return remoteName && (yield* remoteBranchExists({ cwd, remoteName, refName }))
        ? { baseRef: `refs/remotes/${remoteName}/${refName}`, branchName: refName }
        : null;
    }
    const ref = result.stdout.trim();
    if (ref.startsWith("refs/heads/")) {
      const branchName = ref.slice("refs/heads/".length);
      return { baseRef: ref, branchName };
    }
    if (!ref.startsWith("refs/remotes/")) return null;
    const remoteNames = yield* listRemoteNames(cwd);
    const remoteRef = parseRemoteRefWithRemoteNames(
      ref.slice("refs/remotes/".length),
      remoteNames.toSorted((left, right) => right.length - left.length),
    );
    return remoteRef ? { baseRef: ref, branchName: remoteRef.branchName } : null;
  });

  const resolveBranchName = Effect.fn("GitVcsDriver.resolveBranchName")(function* (
    cwd: string,
    refName: string,
  ) {
    const base = yield* resolveBranchBase(cwd, refName);
    return base?.branchName ?? null;
  });

  const listLocalBranchNames: GitVcsDriver.GitVcsDriver["Service"]["listLocalBranchNames"] = (
    cwd,
  ) =>
    runGitStdout("GitVcsDriver.listLocalBranchNames", cwd, [
      "branch",
      "--list",
      "--no-column",
      "--format=%(refname:lstrip=2)",
    ]).pipe(
      Effect.map((stdout) => {
        const branchNames: Array<string> = [];
        for (const line of stdout.split("\n")) {
          const branchName = line.trim();
          if (branchName.length > 0) {
            branchNames.push(branchName);
          }
        }
        return branchNames;
      }),
    );

  const listWorktreePaths: GitVcsDriver.GitVcsDriver["Service"]["listWorktreePaths"] = (cwd) =>
    executeWorktreeList("GitVcsDriver.listWorktreePaths", cwd, []).pipe(
      // A `prunable` record's directory is gone; another checkout may now sit there.
      Effect.map(({ stdout }) =>
        stdout.split("\0\0").flatMap((record) => {
          const fields = record.split("\0");
          const worktree = fields.find((field) => field.startsWith("worktree "));
          return worktree === undefined || fields.some((field) => field.startsWith("prunable"))
            ? []
            : [path.resolve(cwd, worktree.slice("worktree ".length))];
        }),
      ),
    );

  // `--abbrev-ref` prints `remotes/origin/<name>` when a local `origin/<name>` branch exists.
  const readCurrentUpstreamRef = Effect.fn("readCurrentUpstreamRef")(function* (cwd: string) {
    const upstreamRef = yield* runGitStdout(
      "GitVcsDriver.resolveCurrentUpstream",
      cwd,
      ["rev-parse", "--symbolic-full-name", "@{upstream}"],
      true,
    ).pipe(Effect.map((stdout) => stdout.trim().replace(/^refs\/(?:remotes|heads)\//, "")));

    if (upstreamRef.length === 0 || upstreamRef === "@{upstream}") {
      return null;
    }
    return upstreamRef;
  });

  const resolveCurrentUpstream = Effect.fn("resolveCurrentUpstream")(function* (
    cwd: string,
    knownUpstreamRef?: string,
  ) {
    const upstreamRef = knownUpstreamRef ?? (yield* readCurrentUpstreamRef(cwd));
    if (upstreamRef === null) {
      return null;
    }

    const remoteNames = yield* runGitStdout("GitVcsDriver.listRemoteNames", cwd, ["remote"]).pipe(
      Effect.map(parseRemoteNames),
      Effect.orElseSucceed((): ReadonlyArray<string> => []),
    );
    return (
      parseUpstreamRefWithRemoteNames(upstreamRef, remoteNames) ??
      parseUpstreamRefByFirstSeparator(upstreamRef)
    );
  });

  const resolveComparisonBaseRef = Effect.fn("resolveComparisonBaseRef")(function* (
    cwd: string,
    baseRef: string,
  ) {
    const comparisonRef =
      baseRef.startsWith("refs/heads/") || baseRef.startsWith("refs/remotes/")
        ? baseRef
        : baseRef.includes("/") && !baseRef.startsWith("refs/")
          ? `refs/remotes/${baseRef}`
          : null;
    if (comparisonRef === null) return null;
    const resolved = yield* executeGit(
      "GitVcsDriver.resolveComparisonBaseRef",
      cwd,
      ["show-ref", "--verify", "--quiet", comparisonRef],
      { allowNonZeroExit: true },
    );
    return resolved.exitCode === 0 ? { baseRef, comparisonRef } : null;
  });

  // Tracking may point to a different remote than the primary one. Resolve its
  // full ref so a similarly named local branch or tag cannot shadow it.
  const resolveTrackedRemoteBaseRef = Effect.fn("resolveTrackedRemoteBaseRef")(function* (
    cwd: string,
    refName: string,
  ) {
    const upstream = yield* executeGit(
      "GitVcsDriver.resolveTrackedRemoteBaseRef",
      cwd,
      ["rev-parse", "--symbolic-full-name", `${refName}@{upstream}`],
      { allowNonZeroExit: true },
    );
    const comparisonRef = upstream.stdout.trim();
    if (upstream.exitCode !== 0 || !comparisonRef.startsWith("refs/remotes/")) return null;
    return { baseRef: comparisonRef.slice("refs/remotes/".length), comparisonRef };
  });

  return {
    normalizeRepositoryPathsCacheKey,
    readGitCommonDir,
    readWorktreeRoot,
    readCurrentBranch,
    repositoryPathsCache,
    repositoryPathsRefreshCache,
    resolveRepositoryPaths,
    resolveGitCommonDir,
    resolveReviewRepository,
    readWorktreeBranchPaths,
    worktreeBranchPathsCache,
    resolveDefaultBranchName,
    remoteBranchExists,
    remoteExists,
    originRemoteExists,
    listRemoteNames,
    resolvePublishBranchName,
    resolvePrimaryDefaultBranchName,
    defaultBranchCache,
    primaryRemoteExistsCache,
    invalidateStatusStaticCaches,
    hasAnyRemote,
    findPrimaryRemoteName,
    resolvePrimaryRemoteName,
    branchExists,
    resolveAvailableBranchName,
    createBranchAt,
    createBranch,
    readBranchBase,
    resolveBranchBase,
    resolveBranchName,
    listLocalBranchNames,
    listWorktreePaths,
    readCurrentUpstreamRef,
    resolveCurrentUpstream,
    resolveComparisonBaseRef,
    resolveTrackedRemoteBaseRef,
  };
});

export type GitRepositoryState = Effect.Success<ReturnType<typeof makeGitRepositoryState>>;
