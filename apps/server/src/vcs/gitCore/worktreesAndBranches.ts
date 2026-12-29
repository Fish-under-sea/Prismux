import * as Cache from "effect/Cache";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Digest from "effect/crypto/Digest";
import type * as SecureRandom from "effect/crypto/SecureRandom";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Hex from "effect/encoding/Hex";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import type * as PlatformError from "effect/PlatformError";
import type * as Scope from "effect/Scope";

import {
  GitCommandError,
  LEGACY_T3_PROJECT_FILE_NAME,
  PRISMUX_PROJECT_FILE_NAME,
} from "@prismux/core-contracts";
import * as HostProcess from "@prismux/core-shared/HostProcess";
import { parsePrismuxProjectFile } from "@prismux/core-shared/prismuxProjectFile";
import { resolveProjectFileBackedSetting } from "@prismux/core-shared/projectSettings";
import {
  ensureInsideWorktreeGitExclude,
  resolveWorktreeCreationLocation,
} from "../../worktreesDirectory.ts";
import type * as GitVcsDriver from "../GitVcsDriver.ts";
import { BackgroundGitWork } from "../GitVcsDriverContext.ts";
import { removeEmptyDirectory, type RemoveEmptyDirectoryError } from "../removeEmptyDirectory.ts";
import { makeWorktreeCheckoutCache } from "../worktreeCheckoutCache.ts";
import { removeLinkedWorktree, sweepStalePrismuxTrash } from "../worktreeRemoval.ts";
import {
  NON_INTERACTIVE_GIT_ENV,
  WORKTREE_INDEX_REFRESH_TIMEOUT_MS,
  WORKTREE_REMOVE_TIMEOUT_MS,
  branchBaseConfigKey,
  type ExecuteGitOptions,
} from "./constants.ts";
import {
  checkoutFailureDetail,
  classifyGitFailure,
  gitCommandContext,
  isMissingWorktreeStderr,
  retryWhileConfigLocked,
} from "./errors.ts";
import type { GitCommandExecutor } from "./execution.ts";
import {
  deriveLocalBranchNameFromRemoteRef,
  parseGitCheckoutProgressLine,
  parseTrackingBranchByUpstreamRef,
  refuseOptionLikeRefName,
  splitNullSeparatedPaths,
} from "./parsers.ts";
import type { GitRepositoryState } from "./repositoryState.ts";

export interface GitWorktreesAndBranchesDeps {
  readonly fileSystem: FileSystem.FileSystem;
  readonly path: Path.Path;
  readonly worktreesDir: string;
  readonly worktreeCheckoutCacheDir: string;
  readonly digest: Digest.Digest["Service"];
  readonly random: SecureRandom.SecureRandom["Service"];
  readonly serviceScope: Scope.Scope;
  readonly exec: GitCommandExecutor;
  readonly repoState: GitRepositoryState;
}

export const makeGitWorktreesAndBranchesOps = Effect.fn("makeGitWorktreesAndBranchesOps")(
  function* (deps: GitWorktreesAndBranchesDeps) {
    const {
      fileSystem,
      path,
      worktreesDir,
      worktreeCheckoutCacheDir,
      digest,
      random,
      serviceScope,
      exec,
      repoState,
    } = deps;
    const {
      withSharedConfigLock,
      execute,
      executeGit,
      executeGitWithStableDiagnostics,
      runGit,
      runGitStdout,
      readConfigValue,
      writeConfigValue,
    } = exec;
    const {
      normalizeRepositoryPathsCacheKey,
      repositoryPathsCache,
      readGitCommonDir,
      branchExists,
      resolveAvailableBranchName,
      createBranchAt,
      resolveBranchBase,
    } = repoState;

    const checkoutCache = yield* makeWorktreeCheckoutCache({
      cacheDir: worktreeCheckoutCacheDir,
      execute,
    });

    interface WorktreeRefFilesProbe {
      readonly probed: boolean;
      readonly hasPrismuxProjectFile: boolean;
      readonly hasLegacyProjectFile: boolean;
      readonly hasGitmodules: boolean;
    }

    // One lightweight tree lookup checks prismux.json, t3.json, and .gitmodules together so
    // repositories without project files or submodules skip 3 separate git process spawns.
    const probeWorktreeRefFiles = Effect.fn("probeWorktreeRefFiles")(function* (
      cwd: string,
      refName: string,
    ): Effect.fn.Return<WorktreeRefFilesProbe, GitCommandError> {
      const ref = refName === "-" ? "@{-1}" : refName;
      const listed = yield* executeGit(
        "GitVcsDriver.createWorktree.probeRefFiles",
        cwd,
        [
          "ls-tree",
          "--full-tree",
          "--name-only",
          ref,
          "--",
          PRISMUX_PROJECT_FILE_NAME,
          LEGACY_T3_PROJECT_FILE_NAME,
          ".gitmodules",
        ],
        { allowNonZeroExit: true },
      );
      if (listed.exitCode !== 0) {
        return {
          probed: false,
          hasPrismuxProjectFile: false,
          hasLegacyProjectFile: false,
          hasGitmodules: false,
        };
      }
      const present = new Set(
        listed.stdout
          .split(/\r?\n/)
          .map((line) => line.trim())
          .filter((line) => line.length > 0),
      );
      return {
        probed: true,
        hasPrismuxProjectFile: present.has(PRISMUX_PROJECT_FILE_NAME),
        hasLegacyProjectFile: present.has(LEGACY_T3_PROJECT_FILE_NAME),
        hasGitmodules: present.has(".gitmodules"),
      };
    });

    // A new worktree has no files yet, so prismux.json (or legacy t3.json) and its pattern file come from the ref itself.
    const readProjectFileFromRef = Effect.fn("readProjectFileFromRef")(function* (
      cwd: string,
      ref: string,
      probe?: WorktreeRefFilesProbe,
    ) {
      if (!probe?.probed || probe.hasPrismuxProjectFile) {
        const primary = yield* executeGit(
          "GitVcsDriver.createWorktree.readProjectFile",
          cwd,
          ["show", `${ref}:${PRISMUX_PROJECT_FILE_NAME}`],
          { allowNonZeroExit: true },
        );
        if (primary.exitCode === 0) {
          return { fileName: PRISMUX_PROJECT_FILE_NAME, stdout: primary.stdout } as const;
        }
      }
      if (!probe?.probed || probe.hasLegacyProjectFile) {
        const legacy = yield* executeGit(
          "GitVcsDriver.createWorktree.readProjectFile",
          cwd,
          ["show", `${ref}:${LEGACY_T3_PROJECT_FILE_NAME}`],
          { allowNonZeroExit: true },
        );
        if (legacy.exitCode === 0) {
          yield* Effect.logWarning(
            `Loaded legacy ${LEGACY_T3_PROJECT_FILE_NAME} read-only from ${ref}; migrate this file to ${PRISMUX_PROJECT_FILE_NAME}.`,
            { cwd, ref },
          );
          return { fileName: LEGACY_T3_PROJECT_FILE_NAME, stdout: legacy.stdout } as const;
        }
      }
      return null;
    });

    const readWorktreeSparsePatterns = Effect.fn("readWorktreeSparsePatterns")(function* (
      cwd: string,
      refName: string,
      probe?: WorktreeRefFilesProbe,
    ) {
      if (probe?.probed && !probe.hasPrismuxProjectFile && !probe.hasLegacyProjectFile) {
        return { sparsePatterns: null, projectFile: null } as const;
      }
      // `git show` does not read a lone - as the previous checkout either.
      const ref = refName === "-" ? "@{-1}" : refName;
      const projectFile = yield* readProjectFileFromRef(cwd, ref, probe);
      if (projectFile === null) return { sparsePatterns: null, projectFile: null } as const;
      const file = parsePrismuxProjectFile(projectFile.stdout);
      if (file === null) {
        yield* Effect.logWarning(
          `${projectFile.fileName} is invalid; checking out the full worktree`,
          {
            cwd,
            ref,
          },
        );
        return { sparsePatterns: null, projectFile } as const;
      }
      if (file.worktreeSparsePatternsPath === undefined) {
        return { sparsePatterns: null, projectFile } as const;
      }
      // Git reads <ref>:./path from the working directory, so keep the path repository-relative.
      const patternsPath = file.worktreeSparsePatternsPath.replace(/^(?:\.\/)+/, "");
      const patterns = patternsPath.split("/").includes("..")
        ? null
        : yield* executeGit(
            "GitVcsDriver.createWorktree.readSparsePatterns",
            cwd,
            ["cat-file", "blob", `${ref}:${patternsPath}`],
            { allowNonZeroExit: true },
          );
      if (patterns === null || patterns.exitCode !== 0) {
        return yield* new GitCommandError({
          operation: "GitVcsDriver.createWorktree",
          command: "git worktree add",
          cwd,
          detail: `${projectFile.fileName} names the sparse-checkout pattern file "${file.worktreeSparsePatternsPath}", which is not a file in ${refName}.`,
        });
      }
      return { sparsePatterns: patterns.stdout, projectFile } as const;
    });

    // A checkout stamps most files in the second it writes the index, and Git re-reads every file
    // stamped in the index's own second or later ("racily clean") on each status, diff and add.
    // Prismux's own git calls never rewrite a worktree's index, so refresh it once.
    const refreshNewWorktreeIndex = Effect.fn("refreshNewWorktreeIndex")(function* (
      worktreePath: string,
    ) {
      const indexPath = path.resolve(
        worktreePath,
        (yield* runGitStdout("GitVcsDriver.createWorktree.indexPath", worktreePath, [
          "rev-parse",
          "--git-path",
          "index",
        ])).trim(),
      );
      const indexSecond = fileSystem.stat(indexPath).pipe(
        Effect.map(({ mtime }) => Option.map(mtime, (date) => Math.floor(date.getTime() / 1000))),
        Effect.orElseSucceed(() => Option.none<number>()),
      );
      // Older Git (such as 2.30) skips the write when racy entries merely check out clean.
      // A refresh re-reads every checked-out file, so allow five minutes outside shared permits.
      const refresh = runGit(
        "GitVcsDriver.createWorktree.refreshIndex",
        worktreePath,
        ["update-index", "-q", "--refresh", "--force-write-index"],
        { timeoutMs: WORKTREE_INDEX_REFRESH_TIMEOUT_MS },
      );
      const checkoutSecond = yield* indexSecond;
      // Wait out the checkout's own second BEFORE refreshing so we pay for ONE full refresh instead
      // of scanning the entire working tree twice whenever checkout finished within the same second.
      if (Option.isSome(checkoutSecond)) {
        const preDelay = (checkoutSecond.value + 1) * 1000 + 50 - (yield* Clock.currentTimeMillis);
        if (preDelay > 0 && preDelay < 2_000) {
          yield* Effect.sleep(Duration.millis(preDelay));
        }
      }
      yield* refresh;
      const refreshedSecond = yield* indexSecond;
      if (
        Option.isNone(checkoutSecond) ||
        Option.isNone(refreshedSecond) ||
        refreshedSecond.value > checkoutSecond.value
      ) {
        return;
      }
      // Clock jitter or coarse filesystem mtime granularity kept the index in the same second; retry once.
      const delay = (checkoutSecond.value + 1) * 1000 + 50 - (yield* Clock.currentTimeMillis);
      if (delay >= 2_000) return;
      if (delay > 0) yield* Effect.sleep(Duration.millis(delay));
      yield* refresh;
    });

    /**
     * Unlinks links under `target` without following them and removes the
     * directories that leaves empty. Returns false when anything else remains.
     */
    // Recursive filesystem traversal can visit many entries; removeWorktree owns the operation span.
    const removeLeftoverLinks = Effect.fnUntraced(function* (
      target: string,
    ): Effect.fn.Return<boolean, PlatformError.PlatformError | RemoveEmptyDirectoryError> {
      if (Option.isSome(yield* fileSystem.readLink(target).pipe(Effect.option))) {
        yield* fileSystem.remove(target);
        return true;
      }
      if ((yield* fileSystem.stat(target)).type !== "Directory") return false;
      let empty = true;
      for (const name of yield* fileSystem.readDirectory(target)) {
        if (!(yield* removeLeftoverLinks(path.join(target, name)))) empty = false;
      }
      // Only an empty directory goes, so files written since the listing stay.
      return empty && (yield* removeEmptyDirectory(target));
    });

    const pruneWorktrees: GitVcsDriver.GitVcsDriver["Service"]["pruneWorktrees"] = Effect.fn(
      "pruneWorktrees",
    )(function* (input) {
      yield* executeGit("GitVcsDriver.pruneWorktrees", input.cwd, ["worktree", "prune"], {
        timeoutMs: 15_000,
        fallbackErrorDetail: "git worktree prune failed",
      });
      const gitCommonDir =
        (yield* Cache.getOption(
          repositoryPathsCache,
          normalizeRepositoryPathsCacheKey(input.cwd),
        ).pipe(
          Effect.map((cached) => Option.getOrNull(cached)?.gitCommonDir ?? null),
          Effect.orElseSucceed(() => null),
        )) ??
        (yield* readGitCommonDir(input.cwd).pipe(
          Effect.catchTags({ GitCommandError: () => Effect.succeed(null) }),
        ));
      if (gitCommonDir !== null) {
        yield* sweepStalePrismuxTrash(gitCommonDir).pipe(
          Effect.provideService(FileSystem.FileSystem, fileSystem),
          Effect.provideService(Path.Path, path),
          Effect.ignore,
        );
      }
    });

    const removeWorktree: GitVcsDriver.GitVcsDriver["Service"]["removeWorktree"] = Effect.fn(
      "removeWorktree",
    )(function* (input) {
      // Git also matches a worktree by its short name, which can name a different
      // folder than this path. Resolving it once keeps Git, the Windows deletion
      // in removeLinkedWorktree, and the leftover cleanup below on one directory.
      const target = path.resolve(input.cwd, input.path);
      const result = yield* removeLinkedWorktree({
        operation: "GitVcsDriver.removeWorktree",
        cwd: input.cwd,
        worktreePath: target,
        force: input.force === true,
        execute,
        run: (args) =>
          executeGitWithStableDiagnostics("GitVcsDriver.removeWorktree", input.cwd, args, {
            timeoutMs: WORKTREE_REMOVE_TIMEOUT_MS,
            allowNonZeroExit: true,
          }).pipe(Effect.map((res) => ({ ...res, args }))),
      }).pipe(
        Effect.provideService(FileSystem.FileSystem, fileSystem),
        Effect.provideService(Path.Path, path),
      );
      if (result.exitCode === 0) {
        // Git for Windows reports success without removing NTFS junctions or their parent directories.
        // Log leftover cleanup failures: Git already unregistered the worktree, so removal cannot be retried.
        if (yield* fileSystem.exists(target).pipe(Effect.orElseSucceed(() => false))) {
          const removed = yield* removeLeftoverLinks(target).pipe(
            Effect.catch((error) =>
              Effect.logWarning("GitVcsDriver.removeWorktree: failed to delete leftover links", {
                path: target,
                error,
              }).pipe(Effect.as(true)),
            ),
          );
          if (!removed) {
            yield* Effect.logWarning(
              "GitVcsDriver.removeWorktree: kept files written after git removed the worktree",
              { path: target },
            );
          }
        }
        return;
      }
      // Threads share paths and outside Git can remove worktrees; already-gone removals are no-ops.
      const alreadyGone =
        isMissingWorktreeStderr(result.stderr) &&
        !(yield* fileSystem.exists(target).pipe(Effect.orElseSucceed(() => false)));
      if (alreadyGone) {
        yield* pruneWorktrees({ cwd: input.cwd });
        return;
      }
      yield* Effect.logWarning(
        `GitVcsDriver.removeWorktree: git worktree remove exited with code ${result.exitCode} for ${input.path} (stderr length ${result.stderr.length}).`,
      );
      return yield* new GitCommandError({
        ...gitCommandContext({
          operation: "GitVcsDriver.removeWorktree",
          cwd: input.cwd,
          args: result.args,
        }),
        detail: "git worktree remove failed",
        ...(result.exitCode === null ? {} : { exitCode: result.exitCode }),
        stdoutLength: result.stdout.length,
        stderrLength: result.stderr.length,
      });
    });

    const deleteLocalBranch: GitVcsDriver.GitVcsDriver["Service"]["deleteLocalBranch"] = Effect.fn(
      "deleteLocalBranch",
    )(function* (input) {
      yield* executeGit(
        "GitVcsDriver.deleteLocalBranch",
        input.cwd,
        ["branch", input.force === true ? "-D" : "-d", "--", input.refName],
        {
          timeoutMs: 10_000,
          fallbackErrorDetail: "git branch delete failed",
          // Under contention Git deletes the ref but keeps its config section.
          writesSharedConfig: true,
        },
      );
    });

    // Git writes the lock reason during registration, before checkout or user hooks can run.
    const releaseWorktreeRegistration = Effect.fn("releaseWorktreeRegistration")(function* (
      cwd: string,
      reason: string,
      remove: boolean,
      knownWorktreePath?: string,
    ) {
      // O(1) fast path when unlocking a freshly created worktree at a known path: avoids scanning
      // every `.git/worktrees/*` admin folder under repositories with many concurrent worktrees.
      if (!remove && knownWorktreePath !== undefined) {
        const dotGitContent = yield* fileSystem
          .readFileString(path.join(knownWorktreePath, ".git"))
          .pipe(Effect.orElseSucceed(() => ""));
        const gitdirMatch = /^gitdir:\s*(.+?)\s*$/m.exec(dotGitContent);
        if (gitdirMatch?.[1]) {
          const adminDir = path.resolve(knownWorktreePath, gitdirMatch[1]);
          const locked = yield* fileSystem
            .readFileString(path.join(adminDir, "locked"))
            .pipe(Effect.orElseSucceed(() => ""));
          if (locked.replace(/\r?\n$/, "") === reason) {
            yield* runGit("GitVcsDriver.createWorktree.unlock", cwd, [
              "worktree",
              "unlock",
              "--",
              knownWorktreePath,
            ]);
            return;
          }
        }
      }

      const commonDir =
        (yield* Cache.getOption(repositoryPathsCache, normalizeRepositoryPathsCacheKey(cwd)).pipe(
          Effect.map((cached) => Option.getOrNull(cached)?.gitCommonDir ?? null),
          Effect.orElseSucceed(() => null),
        )) ?? (yield* readGitCommonDir(cwd));
      if (commonDir === null) return;
      const registrations = path.join(commonDir, "worktrees");
      const entries = yield* fileSystem.readDirectory(registrations).pipe(
        Effect.catchIf(
          (error) => error.reason._tag === "NotFound",
          () => Effect.succeed([]),
        ),
      );
      for (const entry of entries) {
        const adminDir = path.join(registrations, entry);
        const locked = yield* fileSystem
          .readFileString(path.join(adminDir, "locked"))
          .pipe(Effect.orElseSucceed(() => ""));
        if (locked.replace(/\r?\n$/, "") !== reason) continue;
        // gitdir can be relative to the registration with worktree.useRelativePaths enabled.
        const gitdir = yield* fileSystem.readFileString(path.join(adminDir, "gitdir"));
        const registered = path.dirname(path.resolve(adminDir, gitdir.replace(/\r?\n$/, "")));
        yield* runGit("GitVcsDriver.createWorktree.unlock", cwd, [
          "worktree",
          "unlock",
          "--",
          registered,
        ]);
        if (remove) yield* removeWorktree({ cwd, path: registered, force: true });
      }
    });

    // Cache `git worktree add -h` capability check once per driver instance (saves 1 git spawn per worktree).
    let cachedSupportsWorktreeLockReason: boolean | null = null;
    const resolveSupportsWorktreeLockReason = Effect.fn("resolveSupportsWorktreeLockReason")(
      function* (cwd: string) {
        if (cachedSupportsWorktreeLockReason !== null) return cachedSupportsWorktreeLockReason;
        const addHelp = yield* executeGit(
          "GitVcsDriver.createWorktree.capabilities",
          cwd,
          ["worktree", "add", "-h"],
          { allowNonZeroExit: true },
        );
        const supported = `${addHelp.stdout}\n${addHelp.stderr}`.includes("--reason");
        if (addHelp.stdout.length > 0 || addHelp.stderr.length > 0) {
          cachedSupportsWorktreeLockReason = supported;
        }
        return supported;
      },
    );

    const createWorktree: GitVcsDriver.GitVcsDriver["Service"]["createWorktree"] = Effect.fn(
      "createWorktree",
    )(function* (input, options) {
      yield* refuseOptionLikeRefName("GitVcsDriver.createWorktree", input.cwd, input.refName);
      yield* refuseOptionLikeRefName("GitVcsDriver.createWorktree", input.cwd, input.newRefName);
      const targetBranch = input.newRefName ?? input.refName;
      const newRefName = input.newRefName;
      // Resolve sub/.. before taking the basename.
      const repoName = path.basename(path.resolve(input.cwd));
      const needsAutoPath = input.path == null;
      const location = needsAutoPath
        ? resolveWorktreeCreationLocation({
            worktreeLocationMode: options?.worktreeLocationMode,
            worktreesDirectory: options?.worktreesDirectory ?? "",
            defaultDir: worktreesDir,
            projectRoot: input.cwd,
            path,
            home: yield* HostProcess.HomeDirectory,
          })
        : null;
      if (needsAutoPath && location === null) {
        return yield* new GitCommandError({
          operation: "GitVcsDriver.createWorktree",
          command: "git worktree add",
          cwd: input.cwd,
          detail: `The worktree location "${options?.worktreesDirectory}" must be an absolute folder on this machine, not a drive root. Change it in Settings → Worktrees.`,
        });
      }

      // Batch every independent read-only preflight query into ONE parallel round-trip before mutating refs.
      const [gitCommonDir, refFilesProbe, supportsLockReason, configuredCheckoutWorkers, base] =
        yield* Effect.all(
          [
            needsAutoPath
              ? Effect.gen(function* () {
                  const cached = yield* Cache.getOption(
                    repositoryPathsCache,
                    normalizeRepositoryPathsCacheKey(input.cwd),
                  ).pipe(
                    Effect.map((entry) => Option.getOrNull(entry)?.gitCommonDir ?? null),
                    Effect.orElseSucceed(() => null),
                  );
                  return cached ?? (yield* readGitCommonDir(input.cwd));
                })
              : Effect.succeed<string | null>(null),
            probeWorktreeRefFiles(input.cwd, input.refName),
            newRefName ? resolveSupportsWorktreeLockReason(input.cwd) : Effect.succeed(false),
            readConfigValue(input.cwd, "checkout.workers"),
            input.newRefName && input.baseRefName
              ? resolveBranchBase(input.cwd, input.baseRefName)
              : Effect.succeed(null),
          ],
          { concurrency: "unbounded" },
        );

      let worktreePath = input.path;
      if (worktreePath == null && location !== null) {
        if (location.mode === "project-inside" && gitCommonDir !== null) {
          yield* ensureInsideWorktreeGitExclude(gitCommonDir, fileSystem, path);
        }
        const identity = `${gitCommonDir}\0${targetBranch}`;
        const hash = yield* digest.digest(Digest.sha256, new TextEncoder().encode(identity));
        // UTF-8 bytes bound UTF-16 length too, leaving room for files on Windows.
        let prefix = "";
        for (const character of targetBranch.replace(/\//g, "-")) {
          if (Buffer.byteLength(prefix + character) > 23) break;
          prefix += character;
        }
        const basePath = location.includeRepoSubdir
          ? path.join(location.parentDir, repoName, `${prefix}-${Hex.encode(hash).slice(0, 16)}`)
          : path.join(location.parentDir, `${prefix}-${Hex.encode(hash).slice(0, 16)}`);
        // The name is stable per branch, so a folder left by an earlier worktree must not block it.
        worktreePath = basePath;
        for (
          let suffix = 2;
          yield* fileSystem.exists(worktreePath).pipe(Effect.orElseSucceed(() => false));
          suffix++
        ) {
          worktreePath = `${basePath}-${suffix}`;
        }
      }
      // Later steps run git inside the worktree, so resolve a relative path the way worktree add does.
      worktreePath = path.resolve(input.cwd, worktreePath!);
      // Read before the branch exists, so a missing pattern file leaves nothing behind.
      const { sparsePatterns, projectFile: preloadedProjectFile } =
        yield* readWorktreeSparsePatterns(input.cwd, input.refName, refFilesProbe);
      const lockReason = supportsLockReason
        ? `prismux-create-${yield* random.uuidV4()}`
        : undefined;

      if (newRefName) {
        const knownStartRef =
          input.baseRefName !== undefined && input.baseRefName === input.refName
            ? (base?.baseRef ?? null)
            : null;
        // Kept apart from the checkout so the shared-config lock only covers the tracking write.
        yield* createBranchAt(
          "GitVcsDriver.createWorktree.createBranch",
          { cwd: input.cwd, branch: newRefName, startPoint: input.refName },
          "git branch failed",
          knownStartRef,
        );
      }
      const checkoutRef = newRefName ?? input.refName;
      const progress = options?.progress;
      const onCheckoutProgress = progress?.onCheckoutProgress;
      const checkoutProgressOptions: ExecuteGitOptions = onCheckoutProgress
        ? {
            // Git only prints checkout progress when stderr is a tty or the
            // delay elapsed. GIT_PROGRESS_DELAY=0 forces it through the pipe.
            env: { ...NON_INTERACTIVE_GIT_ENV, GIT_PROGRESS_DELAY: "0" },
            progress: {
              onStderrLine: (line) => {
                const parsed = parseGitCheckoutProgressLine(line);
                return parsed ? onCheckoutProgress(parsed) : Effect.void;
              },
            },
          }
        : {
            env: NON_INTERACTIVE_GIT_ENV,
          };

      const checkoutWorkers = configuredCheckoutWorkers ?? "0";
      // The cache clones a full checkout, so a sparse worktree uses Git's own checkout.
      const fastCheckout =
        checkoutCache !== undefined && options?.fastCheckout === true && sparsePatterns === null;
      const cacheGeneration = fastCheckout ? yield* checkoutCache.currentGeneration : 0;
      const stockCheckout = executeGitWithStableDiagnostics(
        "GitVcsDriver.createWorktree",
        input.cwd,
        [
          "-c",
          `checkout.workers=${checkoutWorkers}`,
          "worktree",
          "add",
          ...(sparsePatterns === null ? [] : ["--no-checkout"]),
          ...(lockReason ? ["--lock", "--reason", lockReason] : []),
          "--",
          worktreePath,
          checkoutRef,
        ],
        {
          fallbackErrorDetail: "git worktree add failed",
          // Large checkouts and post-checkout hooks can legitimately run for many
          // minutes; a fixed deadline kills them and leaves an orphaned worktree.
          timeoutMs: null,
          // Hooks and filter drivers may print without bound; only progress lines are read.
          appendTruncationMarker: true,
          keepLineCallbacksAfterTruncation: true,
          ...(sparsePatterns === null ? checkoutProgressOptions : { env: NON_INTERACTIVE_GIT_ENV }),
        },
      );
      const sparseCheckout =
        sparsePatterns === null
          ? Effect.void
          : Effect.gen(function* () {
              // The first sparse-checkout in a repository enables extensions.worktreeConfig.
              yield* runGit(
                "GitVcsDriver.createWorktree.sparseCheckout",
                worktreePath,
                ["sparse-checkout", "set", "--no-cone", "--stdin"],
                { stdin: sparsePatterns, writesSharedConfig: true },
              );
              yield* executeGitWithStableDiagnostics(
                "GitVcsDriver.createWorktree.checkout",
                worktreePath,
                ["-c", `checkout.workers=${checkoutWorkers}`, "checkout"],
                {
                  fallbackErrorDetail: "git checkout failed",
                  timeoutMs: null,
                  appendTruncationMarker: true,
                  keepLineCallbacksAfterTruncation: true,
                  ...checkoutProgressOptions,
                },
              );
            }).pipe(
              // A worktree without its files is no use. removeWorktree refuses a locked worktree,
              // so one that carries the lock reason is unlocked first.
              Effect.onError(() =>
                (lockReason
                  ? releaseWorktreeRegistration(input.cwd, lockReason, true)
                  : removeWorktree({ cwd: input.cwd, path: worktreePath, force: true })
                ).pipe(Effect.ignore),
              ),
            );
      // Set inside the claim's uninterruptible region: a pending cancel still surfaces as it ends.
      let claimed = false;
      const onWorktreeClaimed = progress?.onWorktreeClaimed;
      yield* (
        fastCheckout
          ? checkoutCache
              .create({
                cwd: input.cwd,
                worktreePath,
                refName: checkoutRef,
                checkoutWorkers,
                lockReason,
              })
              .pipe(Effect.flatMap((cloned) => (cloned ? Effect.void : stockCheckout)))
          : stockCheckout
      ).pipe(
        Effect.andThen(sparseCheckout),
        Effect.andThen(
          fastCheckout ? checkoutCache.schedule(worktreePath, cacheGeneration) : Effect.void,
        ),
        Effect.andThen(
          onWorktreeClaimed
            ? Effect.uninterruptible(
                onWorktreeClaimed(worktreePath).pipe(
                  Effect.andThen(
                    Effect.sync(() => {
                      claimed = true;
                    }),
                  ),
                ),
              )
            : Effect.void,
        ),
        Effect.onError((cause) =>
          newRefName && !claimed
            ? // A failed hook keeps its worktree, as Git does; only a cancel abandons it.
              (Cause.hasInterrupts(cause)
                ? lockReason
                  ? releaseWorktreeRegistration(input.cwd, lockReason, true)
                  : Effect.void
                : Effect.void
              ).pipe(
                Effect.andThen(
                  deleteLocalBranch({ cwd: input.cwd, refName: newRefName, force: true }),
                ),
                Effect.catch((cleanupCause) =>
                  Effect.logWarning("could not clean up a failed worktree or its branch", {
                    cause: cleanupCause,
                  }),
                ),
              )
            : Effect.void,
        ),
        Effect.onExit(() =>
          lockReason
            ? releaseWorktreeRegistration(input.cwd, lockReason, false, worktreePath).pipe(
                Effect.catch((unlockCause) =>
                  Effect.logWarning("could not unlock a created worktree", { cause: unlockCause }),
                ),
              )
            : Effect.void,
        ),
      );

      // worktree add leaves submodules empty, potentially omitting project skills, tools or source.
      // Reuse the preflight tree probe only when no onWorktreeClaimed callback could have moved HEAD.
      const canReusePreflightTree = onWorktreeClaimed === undefined && refFilesProbe.probed;
      const hasSubmodules = canReusePreflightTree
        ? refFilesProbe.hasGitmodules
        : yield* runGit("GitVcsDriver.createWorktree.findSubmodules", worktreePath, [
            "cat-file",
            "-e",
            "HEAD:.gitmodules",
          ]).pipe(
            Effect.as(true),
            Effect.orElseSucceed(() => false),
          );
      const submoduleMode = !hasSubmodules
        ? { value: "none" as const, source: "environment" as const }
        : resolveProjectFileBackedSetting(
            "worktreeSubmodules",
            options?.submodules ?? null,
            options?.submodules != null
              ? null
              : // Reuse the already-loaded project file only when HEAD still matches the probed ref.
                yield* (
                  canReusePreflightTree && preloadedProjectFile !== null
                    ? Effect.succeed(preloadedProjectFile)
                    : readProjectFileFromRef(
                        worktreePath,
                        "HEAD",
                        canReusePreflightTree ? refFilesProbe : undefined,
                      )
                ).pipe(
                  Effect.flatMap((projectFile) => {
                    if (projectFile === null) return Effect.succeed(null);
                    const file = parsePrismuxProjectFile(projectFile.stdout);
                    return file === null
                      ? Effect.logWarning(
                          `${projectFile.fileName} is invalid; initializing submodules recursively`,
                          {
                            worktreePath,
                          },
                        ).pipe(Effect.as(null))
                      : Effect.succeed(file);
                  }),
                  Effect.orElseSucceed(() => null),
                ),
          );
      if (hasSubmodules && submoduleMode.value === "none" && progress?.onSubmodulesDisabled) {
        yield* progress.onSubmodulesDisabled({
          source: submoduleMode.source === "prismux.json" ? "prismux.json" : "settings",
        });
      }
      if (submoduleMode.value !== "none") {
        if (progress?.onSubmodulesStarted) {
          yield* progress.onSubmodulesStarted();
        }
        const onSubmoduleLine = progress?.onSubmoduleLine;
        const updateSubmodules = (paths: readonly string[]) =>
          runGit(
            "GitVcsDriver.createWorktree.updateSubmodules",
            worktreePath,
            [
              "submodule",
              "update",
              "--init",
              ...(submoduleMode.value === "recursive" ? ["--recursive"] : []),
              // Git reports transfer progress to a pipe only when forced.
              ...(onSubmoduleLine ? ["--progress"] : []),
              // A clone left by a failed update already has HEAD at the gitlink, so Git would skip it.
              ...(paths.length > 0 ? ["--force", "--", ...paths] : []),
            ],
            {
              // Cloning scales with remote size; let it finish or be cancelled, like worktree add.
              timeoutMs: null,
              env: {
                ...NON_INTERACTIVE_GIT_ENV,
                ...(onSubmoduleLine ? { LANGUAGE: "C" } : {}),
              },
              ...(onSubmoduleLine
                ? {
                    progress: { onStdoutLine: onSubmoduleLine, onStderrLine: onSubmoduleLine },
                    // Progress for many submodules can pass the output cap; truncate instead of failing.
                    appendTruncationMarker: true,
                    keepLineCallbacksAfterTruncation: true,
                  }
                : {}),
            },
          );
        // One failed clone stops Git before it checks out any submodule, leaving the cloned ones
        // as empty working trees that read as modified; check those out on their own.
        const checkOutClonedSubmodules = Effect.gen(function* () {
          // Records are "submodule.<name>.path\n<path>".
          const submodulePaths = splitNullSeparatedPaths(
            yield* runGitStdout("GitVcsDriver.createWorktree.listSubmodules", worktreePath, [
              "config",
              "-z",
              // HEAD, not the working tree: sparse patterns can leave .gitmodules out.
              "--blob",
              "HEAD:.gitmodules",
              "--get-regexp",
              "^submodule\\..*\\.path$",
            ]),
            false,
          ).flatMap((record) => {
            const newline = record.indexOf("\n");
            return newline === -1 ? [] : [record.slice(newline + 1)];
          });
          const clonedPaths = yield* Effect.filter(submodulePaths, (submodulePath) =>
            fileSystem
              .exists(path.join(worktreePath, submodulePath, ".git"))
              .pipe(Effect.orElseSucceed(() => false)),
          );
          if (clonedPaths.length > 0) {
            yield* updateSubmodules(clonedPaths);
          }
        });
        // Registering submodule URLs writes the shared config; the clones that follow do not.
        yield* runGit(
          "GitVcsDriver.createWorktree.initSubmodules",
          worktreePath,
          ["submodule", "init"],
          { writesSharedConfig: true, env: NON_INTERACTIVE_GIT_ENV },
        ).pipe(
          Effect.andThen(updateSubmodules([])),
          Effect.matchEffect({
            onFailure: (cause) =>
              Effect.logWarning(
                "worktree submodule checkout failed; submodules may be incomplete",
                {
                  worktreePath,
                  cause,
                },
              ).pipe(
                Effect.andThen(
                  checkOutClonedSubmodules.pipe(
                    Effect.catch((retryCause) =>
                      Effect.logWarning("could not check out the submodules that did clone", {
                        worktreePath,
                        cause: retryCause,
                      }),
                    ),
                  ),
                ),
                Effect.andThen(
                  progress?.onSubmodulesFinished
                    ? progress.onSubmodulesFinished({ ok: false, detail: cause.message })
                    : Effect.void,
                ),
              ),
            onSuccess: () =>
              progress?.onSubmodulesFinished
                ? progress.onSubmodulesFinished({ ok: true, detail: null })
                : Effect.void,
          }),
        );
      }

      const runIndexRefresh = refreshNewWorktreeIndex(worktreePath).pipe(
        Effect.catch((cause) =>
          Effect.logWarning(
            "worktree index refresh failed; Git keeps re-reading its files until the index is rewritten",
            { worktreePath, cause },
          ),
        ),
      );
      if (options?.deferIndexRefresh === true) {
        // Freshly created idle workspaces have no concurrent setup script or agent yet; refresh
        // the racily-clean index in the background git lane so the user gets instant UI response.
        yield* runIndexRefresh.pipe(
          Effect.provideService(BackgroundGitWork, true),
          Effect.ignore,
          Effect.forkIn(serviceScope),
        );
      } else {
        // Before the worktree is returned: a refresh holds index.lock, so running it in the
        // background would race the setup script's and the agent's own git commands.
        yield* runIndexRefresh;
      }

      if (newRefName && base) {
        yield* Effect.gen(function* () {
          yield* writeConfigValue({
            cwd: input.cwd,
            key: branchBaseConfigKey(newRefName),
            value: base.branchName,
          });
          if (base.baseRef.startsWith("refs/remotes/")) {
            // The base key names a branch on the host; this one keeps the remote it came from.
            yield* writeConfigValue({
              cwd: input.cwd,
              key: `branch.${newRefName}.prismux-merge-base-ref`,
              value: base.baseRef,
            });
          }
        }).pipe(
          Effect.catchTags({
            GitCommandError: () =>
              Effect.logWarning(
                "worktree base-ref configuration failed; using base-branch fallback",
              ),
          }),
        );
      }

      return {
        worktree: {
          path: worktreePath,
          refName: targetBranch,
        },
      };
    });

    const renameBranch: GitVcsDriver.GitVcsDriver["Service"]["renameBranch"] = Effect.fn(
      "renameBranch",
    )(function* (input) {
      if (input.oldBranch === input.newBranch) {
        return { branch: input.newBranch };
      }
      // Parallel launches often generate the same name; picking it under the lock that serializes
      // the renames keeps a second launch from choosing a name the first is about to take.
      return yield* withSharedConfigLock(
        input.cwd,
        Effect.gen(function* () {
          const targetBranch = input.exactName
            ? input.newBranch
            : yield* resolveAvailableBranchName(input.cwd, input.newBranch);

          yield* executeGit(
            "GitVcsDriver.renameBranch",
            input.cwd,
            ["branch", "-m", "--", input.oldBranch, targetBranch],
            {
              timeoutMs: 10_000,
              fallbackErrorDetail: "git branch rename failed",
            },
          ).pipe(
            // Git exits non-zero after moving the ref when it cannot rewrite the locked config.
            Effect.catch((error) =>
              Effect.all(
                [branchExists(input.cwd, input.oldBranch), branchExists(input.cwd, targetBranch)],
                { concurrency: "unbounded" },
              ).pipe(
                Effect.orElseSucceed(() => [true, false] as const),
                Effect.flatMap(([oldExists, newExists]) =>
                  !oldExists && newExists
                    ? Effect.logWarning(
                        "GitVcsDriver.renameBranch: renamed the branch but could not move its config entries",
                      )
                    : Effect.fail(error),
                ),
              ),
            ),
          );

          return { branch: targetBranch };
        }),
      );
    });

    const switchRef: GitVcsDriver.GitVcsDriver["Service"]["switchRef"] = Effect.fn("switchRef")(
      function* (input) {
        const [localInputExists, remoteRefExists] = yield* Effect.all(
          [
            executeGit(
              "GitVcsDriver.switchRef.localInputExists",
              input.cwd,
              ["show-ref", "--verify", "--quiet", `refs/heads/${input.refName}`],
              {
                timeoutMs: 5_000,
                allowNonZeroExit: true,
              },
            ).pipe(Effect.map((result) => result.exitCode === 0)),
            executeGit(
              "GitVcsDriver.switchRef.remoteExists",
              input.cwd,
              ["show-ref", "--verify", "--quiet", `refs/remotes/${input.refName}`],
              {
                timeoutMs: 5_000,
                allowNonZeroExit: true,
              },
            ).pipe(Effect.map((result) => result.exitCode === 0)),
          ],
          { concurrency: "unbounded" },
        );

        const localTrackingBranch =
          remoteRefExists && !localInputExists
            ? yield* executeGit(
                "GitVcsDriver.switchRef.localTrackingBranch",
                input.cwd,
                // `:short` prefixes a name a tag shares with `heads/`, so names are unambiguous here.
                ["for-each-ref", "--format=%(refname:lstrip=2)\t%(upstream)", "refs/heads"],
                {
                  timeoutMs: 5_000,
                  allowNonZeroExit: true,
                },
              ).pipe(
                Effect.map((result) =>
                  result.exitCode === 0
                    ? parseTrackingBranchByUpstreamRef(
                        result.stdout,
                        `refs/remotes/${input.refName}`,
                      )
                    : null,
                ),
              )
            : null;

        const localTrackedBranchCandidate = deriveLocalBranchNameFromRemoteRef(input.refName);
        const localTrackedBranchTargetExists =
          remoteRefExists &&
          !localInputExists &&
          !localTrackingBranch &&
          localTrackedBranchCandidate
            ? yield* executeGit(
                "GitVcsDriver.switchRef.localTrackedBranchTargetExists",
                input.cwd,
                ["show-ref", "--verify", "--quiet", `refs/heads/${localTrackedBranchCandidate}`],
                {
                  timeoutMs: 5_000,
                  allowNonZeroExit: true,
                },
              ).pipe(Effect.map((result) => result.exitCode === 0))
            : false;

        const newTrackingBranch =
          !localInputExists &&
          remoteRefExists &&
          !localTrackingBranch &&
          !localTrackedBranchTargetExists
            ? localTrackedBranchCandidate
            : null;

        const checkoutArgs = localInputExists
          ? ["checkout", input.refName]
          : newTrackingBranch
            ? ["checkout", newTrackingBranch]
            : remoteRefExists && !localTrackingBranch
              ? ["checkout", "--track", input.refName]
              : remoteRefExists && localTrackingBranch
                ? ["checkout", localTrackingBranch]
                : ["checkout", input.refName];

        yield* refuseOptionLikeRefName("GitVcsDriver.switchRef", input.cwd, checkoutArgs.at(-1));

        // Created before the checkout so the shared-config lock is not held while files are written.
        // Not rolled back on failure: Git may already have switched HEAD to it (post-checkout hooks).
        if (newTrackingBranch) {
          const startRef = `refs/remotes/${input.refName}`;
          yield* executeGitWithStableDiagnostics(
            "GitVcsDriver.switchRef.createTrackingBranch",
            input.cwd,
            ["branch", "--no-track", "--", newTrackingBranch, startRef],
            { fallbackErrorDetail: "git branch create failed" },
          );
          // An untracked branch of this name would make every later switch to the remote detach.
          yield* executeGitWithStableDiagnostics(
            "GitVcsDriver.switchRef.trackRemote",
            input.cwd,
            ["branch", `--set-upstream-to=${startRef}`, "--", newTrackingBranch],
            { writesSharedConfig: true },
          ).pipe(
            retryWhileConfigLocked,
            Effect.tapError(() =>
              executeGit(
                "GitVcsDriver.switchRef.removeUntrackedBranch",
                input.cwd,
                ["update-ref", "-d", `refs/heads/${newTrackingBranch}`, startRef],
                { allowNonZeroExit: true },
              ),
            ),
          );
        }

        // A stale ref must not turn into a path checkout that discards local edits.
        const checkoutResult = yield* executeGitWithStableDiagnostics(
          "GitVcsDriver.switchRef.checkout",
          input.cwd,
          [...checkoutArgs, "--"],
          {
            // Killing a checkout midway (large or LFS repos) leaves a half-updated working tree.
            timeoutMs: null,
            allowNonZeroExit: true,
            // Creating a branch writes its upstream; Git also guesses a remote branch for a missing name.
            writesSharedConfig:
              checkoutArgs[1] === "--track" || (!localInputExists && !remoteRefExists),
          },
        );
        if (checkoutResult.exitCode !== 0) {
          const reason = classifyGitFailure(checkoutResult.stderr);
          return yield* new GitCommandError({
            ...gitCommandContext({
              operation: "GitVcsDriver.switchRef.checkout",
              cwd: input.cwd,
              args: [...checkoutArgs, "--"],
            }),
            ...(reason === null ? {} : { reason }),
            detail: checkoutFailureDetail(checkoutResult.stderr),
            ...(checkoutResult.exitCode === null ? {} : { exitCode: checkoutResult.exitCode }),
            stdoutLength: checkoutResult.stdout.length,
            stderrLength: checkoutResult.stderr.length,
          });
        }

        const refName = yield* runGitStdout("GitVcsDriver.switchRef.currentBranch", input.cwd, [
          "branch",
          "--show-current",
        ]).pipe(Effect.map((stdout) => stdout.trim() || null));

        return { refName };
      },
    );

    const createRef: GitVcsDriver.GitVcsDriver["Service"]["createRef"] = Effect.fn("createRef")(
      function* (input) {
        yield* executeGit("GitVcsDriver.createRef", input.cwd, ["branch", "--", input.refName], {
          timeoutMs: 10_000,
          fallbackErrorDetail: "git branch create failed",
          // `branch.autoSetupMerge=always` records HEAD's branch as the upstream.
          writesSharedConfig: true,
        });
        if (input.switchRef) {
          yield* switchRef({ cwd: input.cwd, refName: input.refName });
        }

        return { refName: input.refName };
      },
    );

    const initRepo: GitVcsDriver.GitVcsDriver["Service"]["initRepo"] = (input) =>
      executeGit("GitVcsDriver.initRepo", input.cwd, ["init"], {
        timeoutMs: 10_000,
        fallbackErrorDetail: "git init failed",
      }).pipe(Effect.asVoid);

    return {
      checkoutCache,
      createWorktree,
      removeWorktree,
      pruneWorktrees,
      deleteLocalBranch,
      renameBranch,
      switchRef,
      createRef,
      initRepo,
    };
  },
);
