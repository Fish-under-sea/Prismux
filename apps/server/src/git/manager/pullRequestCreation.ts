import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Option from "effect/Option";
import {
  GitManagerError,
  type GitManagerServiceError,
  type ProjectId,
} from "@prismux/core-contracts";
import type * as SourceControlProvider from "@prismux/source-control-core/server/SourceControlProvider";

import { sourceControlDefinitions } from "../../sourceControl/sourceControlDefinitions.ts";
import { createdPullRequestKey } from "../createdPullRequestKey.ts";
import { extractBranchNameFromRemoteRef } from "../remoteRefs.ts";
import { publishedRemoteName } from "./helpers.ts";
import type { PrLookupContext } from "./prLookupContext.ts";
import type { SettingsAndEnv } from "./settingsAndEnv.ts";
import type { StatusAndPrLookup } from "./statusAndPrLookup.ts";
import type {
  BranchHeadContext,
  GitActionProgressEmitter,
  GitCreatePullRequestInput,
  GitCreatePullRequestResult,
  GitManagerRuntimeDeps,
} from "./types.ts";

export type PullRequestCreationDeps = Pick<
  GitManagerRuntimeDeps,
  "gitCore" | "fileSystem" | "path" | "pullRequests" | "projects" | "tempDir"
>;

export function makePullRequestCreation(
  deps: PullRequestCreationDeps,
  env: SettingsAndEnv,
  lookupCtx: PrLookupContext,
  statusLookup: Pick<StatusAndPrLookup, "invalidateStatus">,
) {
  const { gitCore, fileSystem, path, pullRequests, projects, tempDir } = deps;
  const { changeRequestTermsFor, pushCurrentBranch, randomUUIDv4, sourceControlProvider } = env;
  const { findOpenPr, readConfigValueNullable, resolveBranchHeadContext } = lookupCtx;
  const { invalidateStatus } = statusLookup;

  const createPrNeedsPush = Effect.fn("GitManager.createPrNeedsPush")(function* (
    cwd: string,
    status: {
      readonly branch: string | null;
      readonly hasUpstream: boolean;
      readonly aheadCount: number;
    },
  ) {
    if (!status.branch) return false;
    if (!status.hasUpstream || status.aheadCount > 0) return true;
    // A current upstream says nothing about a separate push remote, which may lack HEAD.
    const target = yield* gitCore
      .resolvePushTarget(cwd, { branch: status.branch, hasUpstream: true })
      .pipe(Effect.orElseSucceed(() => null));
    return target?.viaPushRemote === true;
  });

  const resolvePrBase = Effect.fn("resolvePrBase")(function* (
    cwd: string,
    branch: string,
    upstreamRef: string | null,
    headContext: Pick<BranchHeadContext, "isCrossRepository" | "remoteName">,
  ) {
    const configuredRef = yield* gitCore.readConfigValue(
      cwd,
      `branch.${branch}.prismux-merge-base-ref`,
    );
    if (configuredRef?.startsWith("refs/heads/") || configuredRef?.startsWith("refs/remotes/")) {
      const configuredBranch = yield* gitCore.resolveBranchName(cwd, configuredRef);
      if (configuredBranch) return { baseBranch: configuredBranch, baseRef: configuredRef };
    }

    const configured = yield* gitCore.readBranchBase(cwd, branch);
    if (configured) {
      const localRef = configured.startsWith("refs/") ? configured : `refs/heads/${configured}`;
      const localBranch = yield* gitCore.resolveBranchName(cwd, localRef);
      if (localBranch) {
        const shadowsRemote =
          configured.includes("/") &&
          !configured.startsWith("refs/") &&
          (yield* gitCore.resolveBranchName(cwd, `refs/remotes/${configured}`)) !== null;
        return {
          baseBranch: localBranch,
          baseRef: configured.startsWith("refs/") || shadowsRemote ? localRef : localBranch,
        };
      }
      if (configured.includes("/") && !configured.startsWith("refs/")) {
        const remoteRef = `refs/remotes/${configured}`;
        const remoteBranch = yield* gitCore.resolveBranchName(cwd, remoteRef);
        if (remoteBranch) return { baseBranch: remoteBranch, baseRef: remoteRef };
      }
      const configuredBranch = yield* gitCore.resolveBranchName(cwd, configured);
      if (configuredBranch) return { baseBranch: configuredBranch, baseRef: configuredBranch };
    }

    if (upstreamRef && !headContext.isCrossRepository) {
      const upstreamBranch = extractBranchNameFromRemoteRef(upstreamRef, {
        remoteName: headContext.remoteName,
      });
      if (upstreamBranch.length > 0 && upstreamBranch !== branch) {
        return { baseBranch: upstreamBranch, baseRef: upstreamBranch };
      }
    }

    const defaultFromProvider = yield* sourceControlProvider(cwd).pipe(
      Effect.flatMap((provider) => provider.getDefaultBranch({ cwd })),
      Effect.orElseSucceed(() => null),
    );
    if (defaultFromProvider) {
      return { baseBranch: defaultFromProvider, baseRef: defaultFromProvider };
    }

    const defaultFromRemote = yield* gitCore.resolvePrimaryRemoteName(cwd).pipe(
      Effect.flatMap((remoteName) => gitCore.resolveDefaultBranchName(cwd, remoteName)),
      Effect.orElseSucceed(() => null),
    );
    if (defaultFromRemote) {
      return { baseBranch: defaultFromRemote, baseRef: defaultFromRemote };
    }

    return { baseBranch: "main", baseRef: "main" };
  });

  const resolveBaseRangeRef = Effect.fn("resolveBaseRangeRef")(function* (
    cwd: string,
    baseBranch: string,
  ) {
    if (baseBranch.startsWith("refs/")) return baseBranch;
    const remoteName = yield* gitCore
      .resolvePrimaryRemoteName(cwd)
      .pipe(Effect.orElseSucceed(() => null));
    if (!remoteName) return baseBranch;

    return yield* gitCore
      .resolveRemoteTrackingCommit({
        cwd,
        refName: baseBranch,
        fallbackRemoteName: remoteName,
      })
      .pipe(
        Effect.map((resolved) => resolved.commitSha),
        Effect.orElseSucceed(() => baseBranch),
      );
  });

  const ensurePrHeadIsNotBase = Effect.fn("ensurePrHeadIsNotBase")(function* (
    cwd: string,
    status: { branch: string; upstreamRef: string | null; hasUpstream: boolean },
    changeRequestLabel: string,
  ) {
    const target = yield* gitCore.resolvePushTarget(cwd, status);
    if (!target) return;
    const headContext = yield* resolveBranchHeadContext(cwd, {
      branch: status.branch,
      upstreamRef: `${target.remoteName}/${target.branchName}`,
      remoteName: target.remoteName,
    });
    if (headContext.isCrossRepository) return;
    const { baseBranch } = yield* resolvePrBase(
      cwd,
      status.branch,
      status.upstreamRef,
      headContext,
    );
    if (baseBranch !== target.branchName) return;
    if (yield* findOpenPr(cwd, headContext)) return;
    return yield* new GitManagerError({
      operation: "runStackedAction",
      cwd,
      detail: `${baseBranch} is the base branch. Check out a feature branch to create ${changeRequestLabel}.`,
    });
  });

  const openPrFromBranch = Effect.fn("openPrFromBranch")(function* <E>(
    cwd: string,
    fallbackBranch: string | null,
    emit: GitActionProgressEmitter,
    pushRemoteRef: { readonly remoteName: string; readonly upstreamRef: string } | undefined,
    requestedBase: string | undefined,
    draft: boolean,
    content: (input: {
      readonly provider: SourceControlProvider.SourceControlProvider["Service"];
      readonly baseBranch: string;
      readonly baseRef: string;
      readonly headBranch: string;
    }) => Effect.Effect<{ readonly title: string; readonly body: string }, E>,
  ) {
    const provider = yield* sourceControlProvider(cwd);
    const terms = sourceControlDefinitions.get(provider.kind).changeRequest;
    const details = yield* gitCore.statusDetails(cwd);
    const branch = details.branch ?? fallbackBranch;
    if (!branch) {
      return yield* new GitManagerError({
        operation: "runPrStep",
        cwd,
        detail: "Cannot create a pull request from detached HEAD.",
      });
    }
    if (!details.hasUpstream) {
      return yield* new GitManagerError({
        operation: "runPrStep",
        cwd,
        detail: "Current branch has not been pushed. Push before creating a PR.",
      });
    }

    // A configured push remote receives the commits while the branch keeps
    // tracking its upstream, so the PR head is the push remote's branch.
    const headContext = yield* resolveBranchHeadContext(
      cwd,
      pushRemoteRef ? { branch, ...pushRemoteRef } : { branch, upstreamRef: details.upstreamRef },
    );

    const existing = yield* findOpenPr(cwd, headContext);
    if (existing) {
      return {
        status: "opened_existing" as const,
        url: existing.url,
        number: existing.number,
        baseBranch: existing.baseRefName,
        headBranch: existing.headRefName,
        title: existing.title,
      };
    }

    // A PR opened from the remote branch would leave out commits not pushed yet. The ahead
    // count is against the upstream, which a push to a separate push remote leaves behind.
    if (!pushRemoteRef && details.aheadCount > 0) {
      return yield* new GitManagerError({
        operation: "runPrStep",
        cwd,
        detail: `The branch has ${details.aheadCount} unpushed commit${details.aheadCount === 1 ? "" : "s"}. Push before opening the PR.`,
      });
    }
    const resolved = yield* resolvePrBase(cwd, branch, details.upstreamRef, headContext);
    const baseBranch = requestedBase ?? resolved.baseBranch;
    const generated = yield* content({
      provider,
      baseBranch,
      baseRef: requestedBase ?? resolved.baseRef,
      headBranch: headContext.headBranch,
    });
    const bodyFile = path.join(
      tempDir,
      `prismux-pr-body-${process.pid}-${yield* randomUUIDv4(cwd)}.md`,
    );
    yield* fileSystem.writeFileString(bodyFile, generated.body).pipe(
      Effect.mapError(
        (cause) =>
          new GitManagerError({
            operation: "runPrStep",
            cwd,
            detail: "Failed to write pull request body temp file.",
            cause,
          }),
      ),
      Effect.andThen(
        emit({
          kind: "phase_started",
          phase: "pr",
          label: `Creating ${terms.singular}...`,
        }),
      ),
      Effect.andThen(
        provider.createChangeRequest({
          cwd,
          baseRefName: baseBranch,
          headSelector: headContext.preferredHeadSelector,
          ...(provider.kind === "gitlab" &&
          headContext.isCrossRepository &&
          headContext.headRepositoryNameWithOwner
            ? {
                source: {
                  repository: headContext.headRepositoryNameWithOwner,
                  refName: headContext.headBranch,
                },
              }
            : {}),
          title: generated.title,
          bodyFile,
          ...(draft ? { draft: true } : {}),
        }),
      ),
      Effect.ensuring(fileSystem.remove(bodyFile).pipe(Effect.ignore)),
    );

    // The PR already exists at this point, so a failed lookup only loses its metadata.
    const created = yield* findOpenPr(cwd, headContext).pipe(
      Effect.catch((error) =>
        Effect.logWarning("GitManager.runPrStep lookup after create failed", {
          provider: provider.kind,
          errorTag: error._tag,
        }).pipe(Effect.as(null)),
      ),
    );
    if (!created) {
      return {
        status: "created" as const,
        baseBranch,
        headBranch: headContext.headBranch,
        title: generated.title,
      };
    }

    return {
      status: "created" as const,
      url: created.url,
      number: created.number,
      baseBranch: created.baseRefName,
      headBranch: created.headRefName,
      title: created.title,
    };
  });

  const openPrivatePullRequest = Effect.fn("GitManager.openPrivatePullRequest")(function* (
    input: GitCreatePullRequestInput,
  ) {
    const { cwd } = input;
    const provider = yield* sourceControlProvider(cwd);
    const definition = sourceControlDefinitions.get(provider.kind);
    const terms = definition.changeRequest;
    const fail = (detail: string, cause?: unknown) =>
      new GitManagerError({
        operation: "createPullRequest",
        cwd,
        detail,
        ...(cause === undefined ? {} : { cause }),
      });
    if (provider.privateChangeRequestRemote === undefined) {
      return yield* fail(
        `${definition.label} has no private ${terms.plural}. Nothing was pushed. Leave out private to open a public one.`,
      );
    }
    const status = yield* gitCore.statusDetails(cwd);
    const branch = status.branch;
    if (!branch) return yield* fail("Cannot create a pull request from detached HEAD.");
    const resolved = yield* resolvePrBase(cwd, branch, status.upstreamRef, {
      isCrossRepository: false,
      remoteName: publishedRemoteName(
        yield* readConfigValueNullable(cwd, `branch.${branch}.remote`),
      ),
    });
    const baseBranch = input.baseBranch ?? resolved.baseBranch;
    if (baseBranch === branch) {
      return yield* fail(
        `${branch} is the base branch. Check out a feature branch to create ${terms.shortLabelWithArticle}.`,
      );
    }
    const companion = yield* provider.privateChangeRequestRemote({ cwd });
    const remoteName = yield* gitCore.ensureRemote({
      cwd,
      preferredName: companion.repository.split("/")[0] || "private",
      url: companion.url,
    });
    // Recorded before the push, so a later push of this branch, by T3 or by plain `git push`,
    // goes to the companion too and never publishes the branch.
    yield* gitCore.writeConfigValue({
      cwd,
      key: `branch.${branch}.pushRemote`,
      value: remoteName,
    });
    yield* gitCore
      .execute({
        operation: "GitManager.openPrivatePullRequest.push",
        cwd,
        args: ["push", "--", remoteName, `refs/heads/${branch}:refs/heads/${branch}`],
        timeoutMs: null,
      })
      .pipe(
        Effect.mapError((cause) =>
          fail(`Could not push ${branch} to ${companion.repository}: ${cause.detail}`, cause),
        ),
        Effect.tapError(() => invalidateStatus(cwd)),
      );
    // The companion branch is the pull request's head, so status finds it through the upstream.
    yield* gitCore
      .setBranchUpstream({ cwd, branch, remoteName, remoteBranch: branch })
      .pipe(Effect.ensuring(invalidateStatus(cwd)));
    const findOpen = provider
      .listChangeRequests({ cwd, headSelector: branch, state: "open" })
      .pipe(
        Effect.map(
          (listed) =>
            listed.find(
              (pr) =>
                pr.headRefName === branch &&
                pr.headRepositoryNameWithOwner?.toLowerCase() ===
                  companion.repository.toLowerCase(),
            ) ?? null,
        ),
      );
    const existing = yield* findOpen;
    if (existing) {
      return {
        status: "opened_existing" as const,
        url: existing.url,
        number: existing.number,
        baseBranch: existing.baseRefName,
        headBranch: existing.headRefName,
        title: existing.title,
      };
    }
    const bodyFile = path.join(
      tempDir,
      `prismux-pr-body-${process.pid}-${yield* randomUUIDv4(cwd)}.md`,
    );
    yield* fileSystem.writeFileString(bodyFile, input.body).pipe(
      Effect.mapError((cause) => fail("Failed to write pull request body temp file.", cause)),
      Effect.andThen(
        provider
          .createChangeRequest({
            cwd,
            baseRefName: baseBranch,
            headSelector: branch,
            title: input.title,
            bodyFile,
            private: true,
            ...(input.draft === true ? { draft: true } : {}),
          })
          .pipe(Effect.ensuring(invalidateStatus(cwd))),
      ),
      Effect.ensuring(fileSystem.remove(bodyFile).pipe(Effect.ignore)),
    );
    // The PR already exists at this point, so a failed lookup only loses its metadata.
    const created = yield* findOpen.pipe(Effect.orElseSucceed(() => null));
    return {
      status: "created" as const,
      ...(created ? { url: created.url, number: created.number } : {}),
      baseBranch: created?.baseRefName ?? baseBranch,
      headBranch: created?.headRefName ?? branch,
      title: created?.title ?? input.title,
    };
  });

  const pushAndOpenPullRequest = Effect.fn("GitManager.pushAndOpenPullRequest")(function* (
    input: GitCreatePullRequestInput,
  ) {
    const status = yield* gitCore.statusDetails(input.cwd);
    const needsPush = yield* createPrNeedsPush(input.cwd, status);
    if (needsPush && status.branch) {
      yield* ensurePrHeadIsNotBase(
        input.cwd,
        { ...status, branch: status.branch },
        (yield* changeRequestTermsFor(input.cwd)).shortLabelWithArticle,
      );
    }
    const push = needsPush
      ? yield* pushCurrentBranch(input.cwd, status.branch).pipe(
          Effect.mapError(
            (cause) =>
              new GitManagerError({
                operation: "createPullRequest",
                cwd: input.cwd,
                detail: `Could not push ${status.branch}: ${cause.detail}${cause.reason === undefined ? "" : ` (${cause.reason})`}`,
                cause,
              }),
          ),
        )
      : null;
    const result = yield* Effect.gen(function* () {
      // Publishing records the upstream, which the PR step needs to find the head branch.
      if (!status.hasUpstream && push?.status === "pushed" && push.setUpstream === false) {
        return yield* new GitManagerError({
          operation: "createPullRequest",
          cwd: input.cwd,
          detail: `Pushed ${status.branch} to ${push.upstreamBranch}, but could not record it as the branch's upstream. Set the upstream, then try again.`,
        });
      }
      return yield* openPrFromBranch(
        input.cwd,
        null,
        () => Effect.void,
        push && "pushRemote" in push && push.pushRemote && push.upstreamBranch
          ? { remoteName: push.pushRemote, upstreamRef: push.upstreamBranch }
          : undefined,
        input.baseBranch,
        input.draft === true,
        () => Effect.succeed({ title: input.title, body: input.body }),
      );
    }).pipe(
      // A push changes the ahead count, and a new PR changes the branch's PR lookup, so
      // both leave cached status stale whatever the PR step does next.
      Effect.onExit((exit) =>
        push?.status === "pushed" || (Exit.isSuccess(exit) && exit.value.status === "created")
          ? invalidateStatus(input.cwd)
          : Effect.void,
      ),
    );
    return result;
  });

  /** A retry after a failed draft finds the PR it opened, so an open one is checked too. */
  const draftOpened = Effect.fn("GitManager.draftOpened")(
    function* (
      input: { readonly cwd: string; readonly projectId: ProjectId },
      result: GitCreatePullRequestResult,
    ) {
      const project = yield* projects.getShell(input.projectId).pipe(
        Effect.map(Option.getOrUndefined),
        Effect.orElseSucceed(() => undefined),
      );
      const key = createdPullRequestKey({ pr: result }, project?.repositoryIdentity);
      if (key === null) return false;
      const ref = { projectId: input.projectId, ...key };
      const isDraft =
        result.status === "opened_existing" &&
        (yield* pullRequests.summary({ ...ref, allowStale: false })).isDraft;
      if (!isDraft) yield* pullRequests.runAction({ ...ref, action: "draft" });
      return true;
    },
    (effect, input) =>
      effect.pipe(
        Effect.mapError(
          (cause) =>
            new GitManagerError({
              operation: "createPullRequest",
              cwd: input.cwd,
              detail: `Opened the pull request, but could not make it a draft: ${cause.message}`,
              cause,
            }),
        ),
      ),
  );

  const createPullRequest = Effect.fn("GitManager.createPullRequest")(function* (
    input: GitCreatePullRequestInput,
  ): Effect.fn.Return<GitCreatePullRequestResult, GitManagerServiceError> {
    const result =
      input.private === true
        ? yield* openPrivatePullRequest(input)
        : yield* pushAndOpenPullRequest(input);
    const openedAsDraft =
      result.status === "created" &&
      (yield* sourceControlProvider(input.cwd)).createsDraftChangeRequests === true;
    if (input.draft === true && !openedAsDraft && !(yield* draftOpened(input, result))) {
      // A retry finds the open PR and drafts it then.
      return yield* new GitManagerError({
        operation: "createPullRequest",
        cwd: input.cwd,
        detail: "Opened the pull request, but the host does not list it yet to make it a draft.",
      });
    }
    return result;
  });

  return {
    createPrNeedsPush,
    resolvePrBase,
    resolveBaseRangeRef,
    ensurePrHeadIsNotBase,
    openPrFromBranch,
    createPullRequest,
  };
}

export type PullRequestCreation = ReturnType<typeof makePullRequestCreation>;
