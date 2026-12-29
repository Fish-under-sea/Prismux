import * as Config from "effect/Config";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import type {
  GitCommandError,
  GitManagerServiceError,
  GitPreparePullRequestThreadInput,
  GitPreparePullRequestThreadResult,
  GitPullRequestRefInput,
  GitResolvePullRequestResult,
  GitRunStackedActionInput,
  GitRunStackedActionResult,
  ThreadPullRequestKey,
  VcsCreateWorktreeInput,
  VcsCreateWorktreeResult,
  VcsStatusInput,
  VcsStatusLocalResult,
  VcsStatusRemoteResult,
  VcsStatusResult,
} from "@prismux/core-contracts";

import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import * as ProjectSetupScriptRunner from "../project/ProjectSetupScriptRunner.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as PullRequestService from "../pullRequest/PullRequestService.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as SourceControlProviderRegistry from "../sourceControl/SourceControlProviderRegistry.ts";
import * as TextGeneration from "../textGeneration/TextGeneration.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import {
  createPrLookupEpochTracker,
  matchesBranchHeadContext,
  parseRepositoryNameWithOwnerFromRemoteUrl,
  pullRequestRepositoryKey,
} from "./manager/helpers.ts";
import { makePrLookupContext } from "./manager/prLookupContext.ts";
import { makePullRequestCreation } from "./manager/pullRequestCreation.ts";
import { makePullRequestThreads } from "./manager/pullRequestThreads.ts";
import { makeSettingsAndEnv } from "./manager/settingsAndEnv.ts";
import { makeStackedActions } from "./manager/stackedActions.ts";
import { makeStatusAndPrLookup } from "./manager/statusAndPrLookup.ts";
import {
  PR_LOOKUP_EPOCH_CAPACITY,
  type GitActionProgressReporter,
  type GitBranchPullRequest,
  type GitCreatePullRequestInput,
  type GitCreatePullRequestResult,
  type GitLocalStatusOptions,
  type GitManagerRuntimeDeps,
  type GitRemoteStatusOptions,
  type GitRunStackedActionOptions,
  type PrLookupEpochTracker,
} from "./manager/types.ts";

export {
  PR_LOOKUP_EPOCH_CAPACITY,
  createPrLookupEpochTracker,
  matchesBranchHeadContext,
  parseRepositoryNameWithOwnerFromRemoteUrl,
  pullRequestRepositoryKey,
  type GitActionProgressReporter,
  type GitBranchPullRequest,
  type GitCreatePullRequestResult,
  type GitLocalStatusOptions,
  type GitRemoteStatusOptions,
  type GitRunStackedActionOptions,
  type PrLookupEpochTracker,
};

export class GitManager extends Context.Service<
  GitManager,
  {
    readonly createWorktree: (
      input: VcsCreateWorktreeInput,
      options?: GitVcsDriver.CreateWorktreeOptions,
    ) => Effect.Effect<VcsCreateWorktreeResult, GitCommandError>;
    readonly status: (
      input: VcsStatusInput,
    ) => Effect.Effect<VcsStatusResult, GitManagerServiceError>;
    readonly localStatus: (
      input: VcsStatusInput,
      options?: GitLocalStatusOptions,
    ) => Effect.Effect<VcsStatusLocalResult, GitManagerServiceError>;
    readonly remoteStatus: (
      input: VcsStatusInput,
      options?: GitRemoteStatusOptions,
    ) => Effect.Effect<VcsStatusRemoteResult | null, GitManagerServiceError>;
    /**
     * refresh queries the host; freshGitState rereads only git state and is required before persisting.
     * A merged or closed answer is confirmed against git state unless confirmTerminal is false;
     * callers that opt out confirm before acting on it.
     */
    readonly branchPullRequest: (
      input: { readonly cwd: string; readonly branch: string },
      options?: {
        readonly refresh?: boolean;
        readonly freshGitState?: boolean;
        readonly confirmTerminal?: boolean;
        /** Also accept a pull request merged inside a fork when the host searched upstream. */
        readonly includeHeadRepository?: boolean;
      },
    ) => Effect.Effect<GitBranchPullRequest | null, GitManagerServiceError>;
    /** Whether T3 checked this pull request out onto the branch, which ties it to later threads. */
    readonly checkedOutPullRequest: (input: {
      readonly cwd: string;
      readonly branch: string;
      readonly url: string;
    }) => Effect.Effect<boolean>;
    readonly invalidateLocalStatus: (cwd: string) => Effect.Effect<void, never>;
    readonly invalidateRemoteStatus: (cwd: string) => Effect.Effect<void, never>;
    readonly invalidateStatus: (cwd: string) => Effect.Effect<void, never>;
    readonly resolvePullRequest: (
      input: GitPullRequestRefInput,
    ) => Effect.Effect<GitResolvePullRequestResult, GitManagerServiceError>;
    readonly preparePullRequestThread: (
      input: GitPreparePullRequestThreadInput,
    ) => Effect.Effect<GitPreparePullRequestThreadResult, GitManagerServiceError>;
    readonly runStackedAction: (
      input: GitRunStackedActionInput,
      options?: GitRunStackedActionOptions,
    ) => Effect.Effect<GitRunStackedActionResult, GitManagerServiceError>;
    /** Pushes the checkout's branch when needed, then opens its PR or returns the one already open. */
    readonly createPullRequest: (
      input: GitCreatePullRequestInput,
    ) => Effect.Effect<GitCreatePullRequestResult, GitManagerServiceError>;
    readonly subscribePullRequestStateChanges: Effect.Effect<
      Stream.Stream<ThreadPullRequestKey>,
      never,
      Scope.Scope
    >;
  }
>()("@prismux/server/git/GitManager") {}

export const make = Effect.gen(function* () {
  const managerScope = yield* Effect.scope;
  const gitCore = yield* GitVcsDriver.GitVcsDriver;
  const sourceControlProviders = yield* SourceControlProviderRegistry.SourceControlProviderRegistry;
  const textGeneration = yield* TextGeneration.TextGeneration;
  const providerRegistry = yield* ProviderRegistry.ProviderRegistry;
  const projectSetupScriptRunner = yield* ProjectSetupScriptRunner.ProjectSetupScriptRunner;
  const random = yield* SecureRandom.SecureRandom;
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const serverSettingsService = yield* ServerSettings.ServerSettingsService;
  const pullRequests = yield* PullRequestService.PullRequestService;
  const threads = yield* ProjectionStore.ProjectionStoreV2;
  const projects = yield* ProjectStore.ProjectStoreV2;
  const tempDir = yield* Config.String("TMPDIR").pipe(
    Config.orElse(() => Config.String("TEMP")),
    Config.orElse(() => Config.String("TMP")),
    Config.withDefault("/tmp"),
  );

  // Turning fast checkout off deletes its cache right away, not at the next worktree.
  yield* serverSettingsService.streamChanges.pipe(
    Stream.map((settings) => settings.fastWorktreeCheckout),
    Stream.changes,
    Stream.filter((enabled) => !enabled),
    Stream.runForEach(() => gitCore.clearWorktreeCheckoutCache),
    Effect.forkScoped,
  );

  const deps: GitManagerRuntimeDeps = {
    gitCore,
    sourceControlProviders,
    textGeneration,
    providerRegistry,
    projectSetupScriptRunner,
    random,
    fileSystem,
    path,
    serverSettingsService,
    pullRequests,
    threads,
    projects,
    tempDir,
  };

  const env = makeSettingsAndEnv(deps);
  const lookupCtx = makePrLookupContext(deps, env);
  const statusAndPr = yield* makeStatusAndPrLookup(deps, env, lookupCtx);
  const prThreads = makePullRequestThreads(deps, env, statusAndPr);
  const prCreation = makePullRequestCreation(deps, env, lookupCtx, statusAndPr);
  const stacked = makeStackedActions(deps, env, lookupCtx, statusAndPr, prCreation);

  const createWorktree: GitManager["Service"]["createWorktree"] = Effect.fn(
    "GitManager.createWorktree",
  )(function* (input, options) {
    const submodules =
      options?.submodules !== undefined
        ? options.submodules
        : yield* env.projectSettingsFor(input).pipe(
            Effect.map(({ settings }) => settings.worktreeSubmodules),
            Effect.orElseSucceed(() => null),
          );
    const result = yield* gitCore.createWorktree(input, {
      ...(yield* env.readWorktreeCreationSettings),
      ...options,
      submodules,
    });
    if (input.newRefName && input.baseRefName) {
      // Best-effort host sync (nothing in Prismux reads it back): run in the background git lane
      // so external forge CLI / config writes never delay interactive worktree creation.
      yield* env
        .shareBranchBase(input.cwd, input.newRefName)
        .pipe(
          Effect.provideService(GitVcsDriver.BackgroundGitWork, true),
          Effect.ignore,
          Effect.forkIn(managerScope),
        );
    }
    return result;
  });

  return GitManager.of({
    createWorktree,
    localStatus: statusAndPr.localStatus,
    remoteStatus: statusAndPr.remoteStatus,
    status: statusAndPr.status,
    branchPullRequest: statusAndPr.branchPullRequest,
    checkedOutPullRequest: statusAndPr.checkedOutPullRequest,
    invalidateLocalStatus: statusAndPr.invalidateLocalStatus,
    invalidateRemoteStatus: statusAndPr.invalidateRemoteStatus,
    invalidateStatus: statusAndPr.invalidateStatus,
    resolvePullRequest: prThreads.resolvePullRequest,
    preparePullRequestThread: prThreads.preparePullRequestThread,
    runStackedAction: stacked.runStackedAction,
    createPullRequest: prCreation.createPullRequest,
    subscribePullRequestStateChanges: statusAndPr.subscribePullRequestStateChanges,
  });
});

export const layer = Layer.effect(GitManager, make);
