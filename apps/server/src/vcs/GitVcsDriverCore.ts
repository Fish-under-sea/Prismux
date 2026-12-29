import * as Cache from "effect/Cache";
import * as Digest from "effect/crypto/Digest";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import { ChildProcessSpawner } from "effect/process";

import * as HostProcess from "@prismux/core-shared/HostProcess";
import { makeIsServerInternalPath } from "../auth/serverInternalPaths.ts";
import * as ServerConfig from "../config.ts";
import type * as GitVcsDriver from "./GitVcsDriver.ts";
import { VcsAutomaticFetchInterval } from "./VcsAutomaticFetchInterval.ts";
import { makeGitBaseBranch } from "./gitCore/baseBranch.ts";
import { makeGitCommitOps } from "./gitCore/commit.ts";
import { PATCH_RENDER_PREFIX_ARGS } from "./gitCore/constants.ts";
import { isNonRepositoryGitStderr } from "./gitCore/errors.ts";
import {
  createSharedConfigLockPool,
  makeGitCommandExecutor,
  windowsLongPathConfigEnv,
  type SharedConfigLockPool,
} from "./gitCore/execution.ts";
import {
  parseGitCheckoutProgressLine,
  splitNullSeparatedGitStdoutPaths,
} from "./gitCore/parsers.ts";
import { makeGitRefsSnapshot } from "./gitCore/refsSnapshot.ts";
import { makeGitRemoteSyncOps } from "./gitCore/remoteSync.ts";
import { makeGitRepositoryState } from "./gitCore/repositoryState.ts";
import { makeGitReviewOps } from "./gitCore/review.ts";
import { makeGitStatusOps } from "./gitCore/status.ts";
import { makeGitWorktreesAndBranchesOps } from "./gitCore/worktreesAndBranches.ts";

export type { SharedConfigLockPool };
export {
  PATCH_RENDER_PREFIX_ARGS,
  createSharedConfigLockPool,
  isNonRepositoryGitStderr,
  parseGitCheckoutProgressLine,
  splitNullSeparatedGitStdoutPaths,
  windowsLongPathConfigEnv,
};

export const makeGitVcsDriverCore = Effect.fn("makeGitVcsDriverCore")(function* () {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const commandSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const { worktreesDir, worktreeCheckoutCacheDir } = yield* ServerConfig.ServerConfig;
  const isServerInternalPath = yield* makeIsServerInternalPath;
  const digest = yield* Digest.Digest;
  const random = yield* SecureRandom.SecureRandom;
  const hostPlatform = yield* HostProcess.Platform;
  const serviceScope = yield* Effect.scope;
  const automaticFetchInterval = yield* VcsAutomaticFetchInterval;

  // Late-bound lock-key resolver keeps L0 execution strictly acyclic from L1 repositoryState.
  let resolveLockKeyFn: (cwd: string) => Effect.Effect<string | null> = () => Effect.succeed(null);
  const exec = makeGitCommandExecutor({
    fileSystem,
    path,
    commandSpawner,
    hostPlatform,
    resolveLockKey: (cwd) => resolveLockKeyFn(cwd),
  });

  const repoState = yield* makeGitRepositoryState({
    fileSystem,
    path,
    exec,
  });
  resolveLockKeyFn = (cwd) =>
    repoState.resolveRepositoryPaths(cwd).pipe(
      Effect.map((repositoryPaths) => repositoryPaths?.gitCommonDir ?? null),
      Effect.orElseSucceed(() => null),
    );

  const baseBranch = yield* makeGitBaseBranch({
    fileSystem,
    path,
    digest,
    exec,
    repoState,
  });

  const refsSnapshot = yield* makeGitRefsSnapshot({
    fileSystem,
    path,
    exec,
    repoState,
  });

  const review = makeGitReviewOps({
    fileSystem,
    path,
    digest,
    random,
    isServerInternalPath,
    exec,
    repoState,
    baseBranch,
  });

  const statusOps = yield* makeGitStatusOps({
    fileSystem,
    path,
    serviceScope,
    automaticFetchInterval,
    exec,
    repoState,
    baseBranch,
    refsSnapshot,
    readBranchChangeTotals: review.readBranchChangeTotals,
  });

  const commitOps = makeGitCommitOps({
    fileSystem,
    path,
    exec,
  });

  const remoteSync = makeGitRemoteSyncOps({
    exec,
    repoState,
    baseBranch,
    statusFetches: statusOps.statusFetches,
    refreshStatusUpstream: statusOps.refreshStatusUpstream,
    readStatusDetailsRemote: statusOps.readStatusDetailsRemote,
  });

  const worktreesAndBranches = yield* makeGitWorktreesAndBranchesOps({
    fileSystem,
    path,
    worktreesDir,
    worktreeCheckoutCacheDir,
    digest,
    random,
    serviceScope,
    exec,
    repoState,
  });

  const { withListRefsInvalidation, invalidateWorktreeCreationCaches, invalidateListRefsSnapshot } =
    refsSnapshot;

  const initRepoWithListRefsInvalidation: GitVcsDriver.GitVcsDriver["Service"]["initRepo"] = (
    input,
  ) =>
    worktreesAndBranches.initRepo(input).pipe(
      Effect.ensuring(
        Effect.gen(function* () {
          const cacheKey = repoState.normalizeRepositoryPathsCacheKey(input.cwd);
          yield* Cache.invalidate(repoState.repositoryPathsRefreshCache, cacheKey);
          yield* Cache.invalidate(repoState.repositoryPathsCache, cacheKey);
          yield* invalidateListRefsSnapshot(input.cwd).pipe(Effect.ignore);
        }),
      ),
    );

  // Forwarders retain the underlying Git operation spans.
  const service: GitVcsDriver.GitVcsDriver["Service"] = {
    execute: exec.execute,
    status: statusOps.status,
    statusDetails: statusOps.statusDetails,
    statusDetailsLocal: statusOps.statusDetailsLocal,
    statusDetailsRemote: statusOps.statusDetailsRemote,
    readLocalStatusRefSnapshot: refsSnapshot.readLocalStatusRefSnapshot,
    readRefSnapshot: refsSnapshot.readRefSnapshot,
    prepareCommitContext: commitOps.prepareCommitContext,
    commit: Effect.fnUntraced(function* (cwd, subject, body, options) {
      return yield* withListRefsInvalidation(cwd, commitOps.commit(cwd, subject, body, options));
    }),
    resolvePushTarget: remoteSync.resolvePushTarget,
    pushCurrentBranch: Effect.fnUntraced(function* (cwd, fallbackBranch, options) {
      return yield* withListRefsInvalidation(
        cwd,
        remoteSync.pushCurrentBranch(cwd, fallbackBranch, options),
      );
    }),
    pullCurrentBranch: Effect.fnUntraced(function* (cwd) {
      return yield* withListRefsInvalidation(cwd, remoteSync.pullCurrentBranch(cwd));
    }),
    readRangeContext: review.readRangeContext,
    getReviewBranchCommits: review.getReviewBranchCommits,
    getReviewDiffPreview: review.getReviewDiffPreview,
    getReviewDiffFileContents: review.getReviewDiffFileContents,
    readConfigValue: exec.readConfigValue,
    readBranchBase: repoState.readBranchBase,
    resolveBranchName: repoState.resolveBranchName,
    listRefs: refsSnapshot.listRefs,
    createWorktree: Effect.fnUntraced(function* (input, options) {
      return yield* worktreesAndBranches
        .createWorktree(input, options)
        .pipe(Effect.ensuring(invalidateWorktreeCreationCaches(input.cwd)));
    }),
    clearWorktreeCheckoutCache: worktreesAndBranches.checkoutCache?.clear ?? Effect.void,
    fetchRefIntoBranch: Effect.fnUntraced(function* (input) {
      return yield* withListRefsInvalidation(input.cwd, remoteSync.fetchRefIntoBranch(input));
    }),
    fetchRefCommit: remoteSync.fetchRefCommit,
    resolveCommit: remoteSync.resolveCommit,
    refreshCheckedOutBranch: Effect.fnUntraced(function* (input) {
      return yield* withListRefsInvalidation(input.cwd, remoteSync.refreshCheckedOutBranch(input));
    }),
    ensureRemote: Effect.fnUntraced(function* (input) {
      return yield* withListRefsInvalidation(input.cwd, remoteSync.ensureRemote(input));
    }),
    resolvePrimaryRemoteName: repoState.resolvePrimaryRemoteName,
    resolveDefaultBranchName: repoState.resolveDefaultBranchName,
    fetchRemote: Effect.fnUntraced(function* (input) {
      return yield* withListRefsInvalidation(
        input.cwd,
        remoteSync
          .fetchRemote(input)
          .pipe(
            Effect.flatMap((fetched) =>
              fetched
                ? Effect.void
                : remoteSync
                    .fetchRemote({ cwd: input.cwd, remoteName: input.remoteName })
                    .pipe(Effect.asVoid),
            ),
          ),
      );
    }),
    remoteExists: repoState.remoteExists,
    remoteBranchExists: repoState.remoteBranchExists,
    resolveRemoteTrackingCommit: remoteSync.resolveRemoteTrackingCommit,
    resolveWorktreeBaseRemote: remoteSync.resolveWorktreeBaseRemote,
    fetchWorktreeBaseCommit: Effect.fnUntraced(function* (input) {
      return yield* withListRefsInvalidation(input.cwd, remoteSync.fetchWorktreeBaseCommit(input));
    }),
    fetchRemoteBranch: Effect.fnUntraced(function* (input) {
      return yield* withListRefsInvalidation(input.cwd, remoteSync.fetchRemoteBranch(input));
    }),
    fetchRemoteTrackingBranch: Effect.fnUntraced(function* (input) {
      return yield* withListRefsInvalidation(
        input.cwd,
        remoteSync.fetchRemoteTrackingBranch(input),
      );
    }),
    setBranchUpstream: Effect.fnUntraced(function* (input) {
      return yield* withListRefsInvalidation(input.cwd, remoteSync.setBranchUpstream(input));
    }),
    createBranch: Effect.fnUntraced(function* (input) {
      return yield* withListRefsInvalidation(input.cwd, repoState.createBranch(input));
    }),
    writeConfigValue: exec.writeConfigValue,
    removeWorktree: Effect.fnUntraced(function* (input) {
      return yield* withListRefsInvalidation(input.cwd, worktreesAndBranches.removeWorktree(input));
    }),
    pruneWorktrees: Effect.fnUntraced(function* (input) {
      return yield* withListRefsInvalidation(input.cwd, worktreesAndBranches.pruneWorktrees(input));
    }),
    deleteLocalBranch: Effect.fnUntraced(function* (input) {
      return yield* withListRefsInvalidation(
        input.cwd,
        worktreesAndBranches.deleteLocalBranch(input),
      );
    }),
    renameBranch: Effect.fnUntraced(function* (input) {
      return yield* withListRefsInvalidation(input.cwd, worktreesAndBranches.renameBranch(input));
    }),
    createRef: Effect.fnUntraced(function* (input) {
      return yield* withListRefsInvalidation(input.cwd, worktreesAndBranches.createRef(input));
    }),
    switchRef: Effect.fnUntraced(function* (input) {
      return yield* withListRefsInvalidation(input.cwd, worktreesAndBranches.switchRef(input));
    }),
    initRepo: initRepoWithListRefsInvalidation,
    invalidateRefs: refsSnapshot.invalidateRefs,
    listLocalBranchNames: repoState.listLocalBranchNames,
    listWorktreePaths: repoState.listWorktreePaths,
  };
  return service;
});
