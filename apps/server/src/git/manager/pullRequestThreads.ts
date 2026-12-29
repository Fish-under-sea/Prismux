import * as Effect from "effect/Effect";
import {
  GitManagerError,
  type GitManagerServiceError,
  type GitPreparePullRequestThreadInput,
  type GitPreparePullRequestThreadResult,
  GitPullRequestMaterializationError,
  type GitPullRequestRefInput,
  type GitResolvePullRequestResult,
} from "@prismux/core-contracts";

import { sourceControlDefinitions } from "../../sourceControl/sourceControlDefinitions.ts";
import {
  asUserAction,
  checkedOutPullRequestKey,
  normalizePullRequestReference,
  pullRequestHostOptions,
  pullRequestRepositoryKey,
  resolveHeadRepositoryNameWithOwner,
  resolvePullRequestWorktreeLocalBranchName,
  shouldPreferSshRemote,
  toPullRequestHeadRemoteInfo,
  toResolvedPullRequest,
} from "./helpers.ts";
import type { SettingsAndEnv } from "./settingsAndEnv.ts";
import type { StatusAndPrLookup } from "./statusAndPrLookup.ts";
import type {
  GitManagerRuntimeDeps,
  PullRequestHeadRemoteInfo,
  ResolvedPullRequest,
} from "./types.ts";

export type PullRequestThreadsDeps = Pick<
  GitManagerRuntimeDeps,
  "gitCore" | "projectSetupScriptRunner"
>;

export function makePullRequestThreads(
  deps: PullRequestThreadsDeps,
  env: SettingsAndEnv,
  statusLookup: Pick<StatusAndPrLookup, "invalidateStatus">,
) {
  const { gitCore, projectSetupScriptRunner } = deps;
  const {
    canonicalizeExistingPath,
    projectSettingsFor,
    readRemoteUrl,
    readWorktreeCreationSettings,
    sourceControlProvider,
  } = env;
  const { invalidateStatus } = statusLookup;

  const configurePullRequestHeadUpstreamBase = Effect.fn("configurePullRequestHeadUpstream")(
    function* (
      cwd: string,
      pullRequest: ResolvedPullRequest & PullRequestHeadRemoteInfo,
      localBranch = pullRequest.headBranch,
    ) {
      const repositoryNameWithOwner = resolveHeadRepositoryNameWithOwner(pullRequest) ?? "";
      if (repositoryNameWithOwner.length === 0 && pullRequest.isCrossRepository !== true) {
        const remoteName = yield* gitCore.resolvePrimaryRemoteName(cwd);
        yield* gitCore.fetchRemoteTrackingBranch({
          cwd,
          remoteName,
          remoteBranch: pullRequest.headBranch,
        });
        yield* gitCore.setBranchUpstream({
          cwd,
          branch: localBranch,
          remoteName,
          remoteBranch: pullRequest.headBranch,
        });
        return;
      }

      if (repositoryNameWithOwner.length === 0) {
        return;
      }

      const cloneUrls = yield* (yield* sourceControlProvider(cwd)).getRepositoryCloneUrls({
        cwd,
        repository: repositoryNameWithOwner,
        ...pullRequestHostOptions(pullRequest.url),
      });
      const originRemoteUrl = yield* readRemoteUrl(cwd, "origin");
      const remoteUrl = shouldPreferSshRemote(originRemoteUrl) ? cloneUrls.sshUrl : cloneUrls.url;
      const preferredRemoteName =
        pullRequest.headRepositoryOwnerLogin?.trim() ||
        repositoryNameWithOwner.split("/")[0]?.trim() ||
        "fork";
      const remoteName = yield* gitCore.ensureRemote({
        cwd,
        preferredName: preferredRemoteName,
        url: remoteUrl,
      });

      yield* gitCore.fetchRemoteTrackingBranch({
        cwd,
        remoteName,
        remoteBranch: pullRequest.headBranch,
      });
      yield* gitCore.setBranchUpstream({
        cwd,
        branch: localBranch,
        remoteName,
        remoteBranch: pullRequest.headBranch,
      });
    },
  );

  const configurePullRequestHeadUpstream = (
    cwd: string,
    pullRequest: ResolvedPullRequest & PullRequestHeadRemoteInfo,
    localBranch = pullRequest.headBranch,
  ) =>
    configurePullRequestHeadUpstreamBase(cwd, pullRequest, localBranch).pipe(
      Effect.catch((error) =>
        Effect.logWarning("GitManager.configurePullRequestHeadUpstream failed", {
          cwd,
          localBranch,
          headBranch: pullRequest.headBranch,
          cause: error,
        }).pipe(Effect.asVoid),
      ),
    );

  // The kind comes from the provider, not the remote alone: an unrecognised remote can resolve
  // to a known host.
  const changeRequestHeadRef = Effect.fn("GitManager.changeRequestHeadRef")(function* (
    cwd: string,
    number: number,
  ) {
    const provider = yield* sourceControlProvider(cwd);
    const ref = sourceControlDefinitions.get(provider.kind).changeRequestHeadRef?.(number);
    if (ref === undefined) {
      return yield* new GitManagerError({
        operation: "changeRequestHeadRef",
        cwd,
        detail: "This host publishes no ref for a change request's head.",
      });
    }
    return ref;
  });

  const fetchChangeRequestHeadIntoBranch = Effect.fn("GitManager.fetchChangeRequestHeadIntoBranch")(
    function* (cwd: string, number: number, branch: string) {
      const ref = yield* changeRequestHeadRef(cwd, number);
      yield* gitCore.fetchRefIntoBranch({ cwd, ref, branch });
    },
  );

  const materializePullRequestHeadBranchBase = Effect.fn("materializePullRequestHeadBranch")(
    function* (
      cwd: string,
      pullRequest: ResolvedPullRequest & PullRequestHeadRemoteInfo,
      localBranch = pullRequest.headBranch,
    ) {
      const repositoryNameWithOwner = resolveHeadRepositoryNameWithOwner(pullRequest) ?? "";

      if (repositoryNameWithOwner.length === 0) {
        yield* fetchChangeRequestHeadIntoBranch(cwd, pullRequest.number, localBranch).pipe(
          // Fall back to a branch fetch only for an open PR in the primary remote's repository.
          // A host can resolve a PR number from another repository, so verify the repository first.
          // Closed PR branches may have moved past the head recorded at closure.
          Effect.catch((cause) =>
            pullRequest.isCrossRepository === true || pullRequest.state !== "open"
              ? Effect.fail(cause)
              : Effect.gen(function* () {
                  const remoteName = yield* gitCore.resolvePrimaryRemoteName(cwd);
                  const remoteUrl = yield* readRemoteUrl(cwd, remoteName);
                  const pullRequestKey = pullRequestRepositoryKey(pullRequest.url);
                  if (
                    remoteUrl === null ||
                    pullRequestKey === null ||
                    sourceControlDefinitions.canonicalRepositoryKey(pullRequestKey) !==
                      sourceControlDefinitions.canonicalRepositoryKey(
                        sourceControlDefinitions.repositoryKeyFromRemote(remoteUrl),
                      )
                  ) {
                    return yield* cause;
                  }
                  yield* gitCore.fetchRemoteBranch({
                    cwd,
                    remoteName,
                    remoteBranch: pullRequest.headBranch,
                    localBranch,
                  });
                }),
          ),
        );
        return;
      }

      const cloneUrls = yield* (yield* sourceControlProvider(cwd)).getRepositoryCloneUrls({
        cwd,
        repository: repositoryNameWithOwner,
        ...pullRequestHostOptions(pullRequest.url),
      });
      const originRemoteUrl = yield* readRemoteUrl(cwd, "origin");
      const remoteUrl = shouldPreferSshRemote(originRemoteUrl) ? cloneUrls.sshUrl : cloneUrls.url;
      const preferredRemoteName =
        pullRequest.headRepositoryOwnerLogin?.trim() ||
        repositoryNameWithOwner.split("/")[0]?.trim() ||
        "fork";
      const remoteName = yield* gitCore.ensureRemote({
        cwd,
        preferredName: preferredRemoteName,
        url: remoteUrl,
      });

      yield* gitCore.fetchRemoteBranch({
        cwd,
        remoteName,
        remoteBranch: pullRequest.headBranch,
        localBranch,
      });
      yield* gitCore.setBranchUpstream({
        cwd,
        branch: localBranch,
        remoteName,
        remoteBranch: pullRequest.headBranch,
      });
    },
  );

  const materializePullRequestHeadBranch = (
    cwd: string,
    pullRequest: ResolvedPullRequest & PullRequestHeadRemoteInfo,
    localBranch = pullRequest.headBranch,
  ) =>
    materializePullRequestHeadBranchBase(cwd, pullRequest, localBranch).pipe(
      Effect.catch((primaryCause) =>
        fetchChangeRequestHeadIntoBranch(cwd, pullRequest.number, localBranch).pipe(
          Effect.mapError(
            (fallbackCause) =>
              new GitPullRequestMaterializationError({
                cwd,
                pullRequestNumber: pullRequest.number,
                headRepository: resolveHeadRepositoryNameWithOwner(pullRequest),
                headBranch: pullRequest.headBranch,
                localBranch,
                cause: new AggregateError(
                  [primaryCause, fallbackCause],
                  `Repository-head and pull-request-ref fetches both failed for pull request #${pullRequest.number}.`,
                  { cause: primaryCause },
                ),
              }),
          ),
        ),
      ),
    );

  const resolvePullRequest = Effect.fn("resolvePullRequest")(function* (
    input: GitPullRequestRefInput,
  ): Effect.fn.Return<GitResolvePullRequestResult, GitManagerServiceError> {
    const pullRequest = yield* (yield* sourceControlProvider(input.cwd))
      .getChangeRequest({
        cwd: input.cwd,
        reference: normalizePullRequestReference(input.reference),
      })
      .pipe(Effect.map((resolved) => toResolvedPullRequest(resolved)));

    return { pullRequest };
  }, asUserAction);

  const ensureNoTrackedChanges = Effect.fn("ensureNoTrackedChanges")(function* (
    cwd: string,
    pullRequestNumber: number,
  ) {
    const trackedChanges = yield* gitCore.execute({
      operation: "GitManager.preparePullRequestThread.trackedChanges",
      cwd,
      args: ["status", "--porcelain", "--untracked-files=no"],
    });
    if (trackedChanges.stdout.trim().length > 0) {
      return yield* new GitManagerError({
        operation: "preparePullRequestThread",
        cwd,
        detail: `This repository has uncommitted changes. Commit or stash them before checking out pull request #${pullRequestNumber} here, or check it out in its own folder.`,
      });
    }
  });

  // Some hosts only switch branches on checkout; use the existing lossless refresh to advance them.
  const moveToPullRequestHead = (cwd: string, headSha: string | undefined) =>
    headSha === undefined || !/^[0-9a-f]{7,64}$/i.test(headSha)
      ? Effect.succeed(false)
      : gitCore.resolveCommit({ cwd, revision: headSha }).pipe(
          Effect.flatMap(({ commitSha }) =>
            gitCore.refreshCheckedOutBranch({ cwd, targetCommit: commitSha }),
          ),
          Effect.map((refreshed) => refreshed.onTarget),
          Effect.orElseSucceed(() => false),
        );

  const preparePullRequestThread = Effect.fn("preparePullRequestThread")(function* (
    input: GitPreparePullRequestThreadInput,
  ): Effect.fn.Return<GitPreparePullRequestThreadResult, GitManagerServiceError> {
    const maybeRunSetupScript = (worktreePath: string) => {
      if (!input.threadId) {
        return Effect.void;
      }
      return projectSetupScriptRunner
        .runForThread({
          threadId: input.threadId,
          projectCwd: input.cwd,
          worktreePath,
        })
        .pipe(
          Effect.catch((error) =>
            Effect.logWarning("GitManager.preparePullRequestThread setup script failed", {
              threadId: input.threadId,
              worktreePath,
              cause: error,
            }).pipe(Effect.asVoid),
          ),
        );
    };
    return yield* Effect.gen(function* () {
      const normalizedReference = normalizePullRequestReference(input.reference);
      const rootWorktreePath = yield* canonicalizeExistingPath(input.cwd);
      const pullRequestSummary = yield* (yield* sourceControlProvider(input.cwd)).getChangeRequest({
        cwd: input.cwd,
        reference: normalizedReference,
      });
      const pullRequest = toResolvedPullRequest(pullRequestSummary);

      if (input.mode === "local") {
        yield* ensureNoTrackedChanges(input.cwd, pullRequest.number);
        yield* (yield* sourceControlProvider(input.cwd)).checkoutChangeRequest({
          cwd: input.cwd,
          reference: normalizedReference,
        });
        const details = yield* gitCore.statusDetails(input.cwd);
        const branch = details.branch ?? pullRequest.headBranch;
        yield* configurePullRequestHeadUpstream(
          input.cwd,
          {
            ...pullRequest,
            ...toPullRequestHeadRemoteInfo(pullRequestSummary),
          },
          branch,
        );
        return {
          pullRequest,
          branch,
          worktreePath: null,
          isOnPullRequestHead: yield* moveToPullRequestHead(input.cwd, pullRequestSummary.headSha),
        };
      }

      const ensureExistingWorktreeUpstream = Effect.fn("ensureExistingWorktreeUpstream")(function* (
        worktreePath: string,
      ) {
        const details = yield* gitCore.statusDetails(worktreePath);
        yield* configurePullRequestHeadUpstream(
          worktreePath,
          {
            ...pullRequest,
            ...toPullRequestHeadRemoteInfo(pullRequestSummary),
          },
          details.branch ?? pullRequest.headBranch,
        );
      });

      const pullRequestWithRemoteInfo = {
        ...pullRequest,
        ...toPullRequestHeadRemoteInfo(pullRequestSummary),
      } as const;
      const localBranches = pullRequestWithRemoteInfo.isCrossRepository
        ? new Set(
            (yield* gitCore.execute({
              operation: "GitManager.preparePullRequestThread.localBranches",
              cwd: input.cwd,
              args: ["for-each-ref", "--format=%(refname:lstrip=2)", "refs/heads"],
              timeoutMs: 5_000,
            })).stdout
              .split("\n")
              .filter((name) => name.length > 0),
          )
        : new Set<string>();
      const localPullRequestBranch = resolvePullRequestWorktreeLocalBranchName(
        pullRequestWithRemoteInfo,
        localBranches,
      );

      // Git refuses to move checked-out branches; advance reused checkouts from inside their worktree.
      const reuseExistingWorktree = Effect.fn("reuseExistingWorktree")(function* (
        worktreePath: string,
        checkedOutBranch: string,
      ) {
        if (checkedOutBranch !== localPullRequestBranch) {
          // Bare-name matches may be unrelated local branches; preserve their work and tracking config.
          return {
            pullRequest,
            branch: localPullRequestBranch,
            worktreePath,
            isOnPullRequestHead: false,
          };
        }

        // Capture upstream before its forced fetch so rewritten heads remain distinguishable from local commits.
        const upstreamCommitBeforeFetch = yield* gitCore
          .resolveCommit({ cwd: worktreePath, revision: "@{upstream}" })
          .pipe(
            Effect.map((resolved) => resolved.commitSha),
            Effect.orElseSucceed(() => null),
          );

        yield* ensureExistingWorktreeUpstream(worktreePath);

        // The pull request's own ref, because it is the only thing that certainly names its
        // head. The branch's upstream does not: configuring it is best-effort, so a branch cut
        // from `origin/main` whose head branch has since been deleted still resolves — and
        // following it would move the checkout onto main and call that the pull request.
        const refreshed = yield* changeRequestHeadRef(worktreePath, pullRequest.number).pipe(
          Effect.flatMap((ref) => gitCore.fetchRefCommit({ cwd: worktreePath, ref })),
          // A host that publishes no head ref leaves the remote-tracking branch,
          // taken only where it is the head branch's own rather than whatever the checkout
          // happened to be cut from.
          Effect.catch(() =>
            Effect.gen(function* () {
              const details = yield* gitCore.statusDetails(worktreePath);
              if (
                details.upstreamRef === null ||
                !details.upstreamRef.endsWith(`/${pullRequest.headBranch}`)
              ) {
                return yield* new GitManagerError({
                  operation: "preparePullRequestThread",
                  cwd: worktreePath,
                  detail: "The pull request head could not be resolved for this checkout.",
                });
              }
              return yield* gitCore.resolveCommit({
                cwd: worktreePath,
                revision: details.upstreamRef,
              });
            }),
          ),
          Effect.flatMap((target) =>
            gitCore.refreshCheckedOutBranch({
              cwd: worktreePath,
              targetCommit: target.commitSha,
              resetWhenHeadCommit: upstreamCommitBeforeFetch,
            }),
          ),
          Effect.catch((error) =>
            Effect.logWarning(
              "GitManager.preparePullRequestThread reused worktree refresh failed",
              {
                worktreePath,
                localBranch: localPullRequestBranch,
                cause: error,
              },
            ).pipe(Effect.as({ moved: false, onTarget: false })),
          ),
        );

        // Setup can disrupt other threads using this worktree; rerun only when the checkout moved.
        if (refreshed.moved) {
          yield* maybeRunSetupScript(worktreePath);
        }

        return {
          pullRequest,
          branch: localPullRequestBranch,
          worktreePath,
          isOnPullRequestHead: refreshed.onTarget,
        };
      });

      const findLocalHeadBranch = Effect.fn("findLocalHeadBranch")(function* (cwd: string) {
        for (const [index, name] of [
          ...new Set([localPullRequestBranch, pullRequest.headBranch]),
        ].entries()) {
          let cursor: number | undefined;
          do {
            const result = yield* gitCore.listRefs({
              cwd,
              refKind: "local",
              query: name,
              cursor,
              refresh: index === 0 && cursor === undefined,
            });
            for (const branch of result.refs) {
              if (branch.name !== name) {
                continue;
              }
              if (name === localPullRequestBranch) {
                return branch;
              }
              if (branch.worktreePath) {
                const worktreePath = yield* canonicalizeExistingPath(branch.worktreePath);
                if (worktreePath !== rootWorktreePath) {
                  return branch;
                }
              }
            }
            cursor = result.nextCursor ?? undefined;
          } while (cursor !== undefined);
        }

        return null;
      });

      // Claim the branch before refreshing, but initialize submodules only after selecting its head.
      const refreshNewWorktree = Effect.fn("refreshNewWorktree")(function* (cwd: string) {
        const upstreamCommitBeforeFetch = yield* gitCore
          .resolveCommit({ cwd, revision: "@{upstream}" })
          .pipe(
            Effect.map((resolved) => resolved.commitSha),
            Effect.orElseSucceed(() => null),
          );
        yield* configurePullRequestHeadUpstream(
          cwd,
          pullRequestWithRemoteInfo,
          localPullRequestBranch,
        );
        const target = yield* changeRequestHeadRef(cwd, pullRequest.number).pipe(
          Effect.flatMap((ref) => gitCore.fetchRefCommit({ cwd, ref })),
          Effect.filterOrFail(
            (resolved) =>
              pullRequestSummary.headSha === undefined ||
              resolved.commitSha === pullRequestSummary.headSha,
            () =>
              new GitManagerError({
                operation: "preparePullRequestThread",
                cwd,
                detail: "The fetched ref does not match the pull request head.",
              }),
          ),
          Effect.catch(() =>
            gitCore.resolveCommit({ cwd, revision: "@{upstream}" }).pipe(
              Effect.filterOrFail(
                (resolved) => resolved.commitSha === pullRequestSummary.headSha,
                () =>
                  new GitManagerError({
                    operation: "preparePullRequestThread",
                    cwd,
                    detail: "The configured upstream does not match the pull request head.",
                  }),
              ),
            ),
          ),
        );
        const { commitSha: headCommit } = yield* gitCore.resolveCommit({ cwd, revision: "HEAD" });
        // A head that was ever published loses nothing when reset, even if a fetch already moved its upstream.
        const gitLines = (args: ReadonlyArray<string>) =>
          gitCore
            .execute({
              operation: "GitManager.preparePullRequestThread.publishedHead",
              cwd,
              args,
              allowNonZeroExit: true,
              timeoutMs: 5_000,
            })
            .pipe(
              Effect.map((result) =>
                result.exitCode === 0 ? result.stdout.split("\n").filter(Boolean) : [],
              ),
            );
        const publishedHead =
          (yield* gitLines(["for-each-ref", "--contains", headCommit, "refs/remotes"])).length >
            0 ||
          (yield* gitLines(["log", "--walk-reflogs", "--format=%H", "@{upstream}"])).includes(
            headCommit,
          );
        return yield* gitCore
          .refreshCheckedOutBranch({
            cwd,
            targetCommit: target.commitSha,
            resetWhenHeadCommit: publishedHead ? headCommit : upstreamCommitBeforeFetch,
          })
          .pipe(Effect.map((result) => result.onTarget));
      });

      const createPullRequestWorktree = Effect.fn("createPullRequestWorktree")(function* (
        onWorktreeClaimed?: (path: string) => Effect.Effect<void>,
      ) {
        return yield* gitCore.createWorktree(
          {
            cwd: input.cwd,
            refName: localPullRequestBranch,
            path: null,
          },
          {
            ...(onWorktreeClaimed ? { progress: { onWorktreeClaimed } } : {}),
            ...(yield* readWorktreeCreationSettings),
            submodules: yield* projectSettingsFor(input).pipe(
              Effect.map(({ settings }) => settings.worktreeSubmodules),
              Effect.orElseSucceed(() => null),
            ),
          },
        );
      });

      const existingBranchBeforeFetch = yield* findLocalHeadBranch(input.cwd);
      const existingBranchBeforeFetchPath = existingBranchBeforeFetch?.worktreePath
        ? yield* canonicalizeExistingPath(existingBranchBeforeFetch.worktreePath)
        : null;
      if (
        existingBranchBeforeFetch?.worktreePath &&
        existingBranchBeforeFetchPath !== rootWorktreePath
      ) {
        return yield* reuseExistingWorktree(
          existingBranchBeforeFetch.worktreePath,
          existingBranchBeforeFetch.name,
        );
      }
      if (existingBranchBeforeFetchPath === rootWorktreePath) {
        return yield* new GitManagerError({
          operation: "preparePullRequestThread",
          cwd: input.cwd,
          detail:
            "This PR branch is already checked out in the main repo. Use Local, or switch the main repo off that branch before creating a worktree thread.",
        });
      }
      // Materializing would force this branch onto the head.
      if (existingBranchBeforeFetch !== null) {
        let isOnPullRequestHead = false;
        const worktree = yield* createPullRequestWorktree((cwd) =>
          refreshNewWorktree(cwd).pipe(
            Effect.catch((error) =>
              Effect.logWarning(
                "GitManager.preparePullRequestThread existing branch refresh failed",
                {
                  localBranch: localPullRequestBranch,
                  cause: error,
                },
              ).pipe(Effect.as(false)),
            ),
            Effect.tap((onTarget) =>
              Effect.sync(() => {
                isOnPullRequestHead = onTarget;
              }),
            ),
            Effect.asVoid,
          ),
        );
        yield* maybeRunSetupScript(worktree.worktree.path);
        return {
          pullRequest,
          branch: worktree.worktree.refName,
          worktreePath: worktree.worktree.path,
          isOnPullRequestHead,
        };
      }

      yield* materializePullRequestHeadBranch(
        input.cwd,
        pullRequestWithRemoteInfo,
        localPullRequestBranch,
      );

      const existingBranchAfterFetch = yield* findLocalHeadBranch(input.cwd);
      const existingBranchAfterFetchPath = existingBranchAfterFetch?.worktreePath
        ? yield* canonicalizeExistingPath(existingBranchAfterFetch.worktreePath)
        : null;
      if (
        existingBranchAfterFetch?.worktreePath &&
        existingBranchAfterFetchPath !== rootWorktreePath
      ) {
        return yield* reuseExistingWorktree(
          existingBranchAfterFetch.worktreePath,
          existingBranchAfterFetch.name,
        );
      }
      if (existingBranchAfterFetchPath === rootWorktreePath) {
        return yield* new GitManagerError({
          operation: "preparePullRequestThread",
          cwd: input.cwd,
          detail:
            "This PR branch is already checked out in the main repo. Use Local, or switch the main repo off that branch before creating a worktree thread.",
        });
      }

      const worktree = yield* createPullRequestWorktree();
      yield* ensureExistingWorktreeUpstream(worktree.worktree.path);
      yield* maybeRunSetupScript(worktree.worktree.path);

      return {
        pullRequest,
        branch: worktree.worktree.refName,
        worktreePath: worktree.worktree.path,
        isOnPullRequestHead: true,
      };
    }).pipe(
      Effect.tap((result) =>
        gitCore
          .writeConfigValue({
            cwd: input.cwd,
            key: checkedOutPullRequestKey(result.branch),
            value: result.pullRequest.url,
          })
          .pipe(
            Effect.catch((cause) =>
              Effect.logWarning("GitManager.preparePullRequestThread could not mark the branch", {
                branch: result.branch,
                cause,
              }),
            ),
          ),
      ),
      Effect.ensuring(invalidateStatus(input.cwd)),
    );
  }, asUserAction);

  return {
    resolvePullRequest,
    preparePullRequestThread,
  };
}

export type PullRequestThreads = ReturnType<typeof makePullRequestThreads>;
