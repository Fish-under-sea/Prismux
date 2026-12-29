import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";

import { GitCommandError } from "@prismux/core-contracts";
import { parseRemoteRefWithRemoteNames } from "../../git/remoteRefs.ts";
import { sourceControlDefinitions } from "../../sourceControl/sourceControlDefinitions.ts";
import type * as GitVcsDriver from "../GitVcsDriver.ts";
import type { GitBaseBranch } from "./baseBranch.ts";
import {
  FETCH_REMOTE_TIMEOUT_MS,
  STATUS_UPSTREAM_REFRESH_ENV,
  branchBaseConfigKey,
  isAliasOfUpstreamHead,
  type StatusFetchRegistry,
} from "./constants.ts";
import {
  classifyGitFailure,
  fetchFailureDetail,
  gitCommandContext,
  gitFailureDetail,
  isRefLockFailure,
  retryWhileConfigLocked,
} from "./errors.ts";
import type { GitCommandExecutor } from "./execution.ts";
import { branchNameFromHeadRef, parseRemoteFetchUrls, sanitizeRemoteName } from "./parsers.ts";
import type { GitRepositoryState } from "./repositoryState.ts";

export interface GitRemoteSyncOpsDeps {
  readonly exec: GitCommandExecutor;
  readonly repoState: GitRepositoryState;
  readonly baseBranch: GitBaseBranch;
  readonly statusFetches: StatusFetchRegistry;
  readonly refreshStatusUpstream: (cwd: string) => Effect.Effect<void>;
  readonly readStatusDetailsRemote: (
    cwd: string,
    refreshUpstream: boolean,
    includeAheadOfDefault?: boolean,
  ) => Effect.Effect<GitVcsDriver.GitRemoteStatusDetails, GitCommandError>;
}

export function makeGitRemoteSyncOps(deps: GitRemoteSyncOpsDeps) {
  const {
    exec,
    repoState,
    baseBranch,
    statusFetches,
    refreshStatusUpstream,
    readStatusDetailsRemote,
  } = deps;
  const {
    withSharedConfigLock,
    executeGit,
    executeGitWithStableDiagnostics,
    runGit,
    runGitStdout,
    readConfigValue,
    writeConfigValue,
  } = exec;
  const {
    resolveGitCommonDir,
    readCurrentBranch,
    listRemoteNames,
    resolvePublishBranchName,
    resolvePrimaryRemoteName,
    branchExists,
    createBranchAt,
    readBranchBase,
    readCurrentUpstreamRef,
    resolveCurrentUpstream,
  } = repoState;
  const { resolveBaseBranchForNoUpstream } = baseBranch;

  const resolveConfiguredPushRemoteName = Effect.fn("resolveConfiguredPushRemoteName")(function* (
    cwd: string,
    refName: string,
  ) {
    const branchPushRemote = yield* runGitStdout(
      "GitVcsDriver.resolvePushRemoteName.branchPushRemote",
      cwd,
      ["config", "--get", `branch.${refName}.pushRemote`],
      true,
    ).pipe(Effect.map((stdout) => stdout.trim()));
    if (branchPushRemote.length > 0) {
      return branchPushRemote;
    }

    const pushDefaultRemote = yield* runGitStdout(
      "GitVcsDriver.resolvePushRemoteName.remotePushDefault",
      cwd,
      ["config", "--get", "remote.pushDefault"],
      true,
    ).pipe(Effect.map((stdout) => stdout.trim()));
    return pushDefaultRemote.length > 0 ? pushDefaultRemote : null;
  });

  const resolvePushRemoteName = Effect.fn("resolvePushRemoteName")(function* (
    cwd: string,
    refName: string,
    fallbackRemoteName: string | null = null,
  ) {
    const configuredRemote = yield* resolveConfiguredPushRemoteName(cwd, refName);
    if (configuredRemote) {
      return configuredRemote;
    }

    if (fallbackRemoteName) {
      return fallbackRemoteName;
    }

    return yield* resolvePrimaryRemoteName(cwd).pipe(Effect.orElseSucceed(() => null));
  });

  const remoteRefContainsHead = (cwd: string, remoteRef: string) =>
    executeGit(
      "GitVcsDriver.pushCurrentBranch.publishContainsHead",
      cwd,
      ["merge-base", "--is-ancestor", "HEAD", `refs/remotes/${remoteRef}`],
      { allowNonZeroExit: true },
    ).pipe(
      Effect.map((result) => result.exitCode === 0),
      Effect.orElseSucceed(() => false),
    );

  // A fetch reads only the remote's first url, while a push writes every push URL (pushurl, else
  // each url). A fetched ref is evidence of the push destination only when those are the same one.
  const pushesOnlyToFetchUrl = Effect.fn("GitVcsDriver.pushesOnlyToFetchUrl")(
    function* (cwd: string, remoteName: string) {
      const [fetchUrl, pushUrls] = yield* Effect.all([
        runGitStdout("GitVcsDriver.pushesOnlyToFetchUrl.fetchUrl", cwd, [
          "remote",
          "get-url",
          "--",
          remoteName,
        ]),
        runGitStdout("GitVcsDriver.pushesOnlyToFetchUrl.pushUrls", cwd, [
          "remote",
          "get-url",
          "--push",
          "--all",
          "--",
          remoteName,
        ]),
      ]);
      // Preserve whitespace in URLs and reject ambiguous multiline fetch URLs.
      return (
        fetchUrl.endsWith("\n") && !fetchUrl.slice(0, -1).includes("\n") && pushUrls === fetchUrl
      );
    },
    Effect.orElseSucceed(() => false),
  );

  const ensureRemote: GitVcsDriver.GitVcsDriver["Service"]["ensureRemote"] = Effect.fn(
    "ensureRemote",
  )(function* (input) {
    const preferredName = sanitizeRemoteName(input.preferredName);
    const normalizedTargetUrl = sourceControlDefinitions.repositoryKeyFromRemote(input.url);
    const listRemoteFetchUrls = runGitStdout(
      "GitVcsDriver.ensureRemote.listRemoteUrls",
      input.cwd,
      ["remote", "-v"],
    ).pipe(Effect.map((stdout) => parseRemoteFetchUrls(stdout)));
    const findMatchingRemote = (remoteFetchUrls: Map<string, string>) =>
      Array.from(remoteFetchUrls.entries()).find(
        ([, remoteUrl]) =>
          sourceControlDefinitions.repositoryKeyFromRemote(remoteUrl) === normalizedTargetUrl,
      )?.[0];

    const remoteFetchUrls = yield* listRemoteFetchUrls;
    const existing = findMatchingRemote(remoteFetchUrls);
    if (existing !== undefined) return existing;

    let remoteName = preferredName;
    let suffix = 1;
    while (remoteFetchUrls.has(remoteName)) {
      remoteName = `${preferredName}-${suffix}`;
      suffix += 1;
    }

    return yield* executeGitWithStableDiagnostics(
      "GitVcsDriver.ensureRemote.add",
      input.cwd,
      ["remote", "add", "--", remoteName, input.url],
      { writesSharedConfig: true },
    ).pipe(
      retryWhileConfigLocked,
      Effect.as(remoteName),
      // A parallel launch for the same fork may have added it since the listing above.
      Effect.catch((error) =>
        listRemoteFetchUrls.pipe(
          Effect.flatMap((current) => {
            const added = findMatchingRemote(current);
            return added === undefined ? Effect.fail(error) : Effect.succeed(added);
          }),
        ),
      ),
    );
  });

  const fetchRemoteTrackingBranch: GitVcsDriver.GitVcsDriver["Service"]["fetchRemoteTrackingBranch"] =
    Effect.fn("fetchRemoteTrackingBranch")(function* (input) {
      // Storage cleanup runs this every sweep: like the status fetch, a killed fetch strands a
      // `tmp_pack_*` and a failing `gc --auto` repeats each time, so allow time and skip gc.
      const args = [
        "fetch",
        "--quiet",
        "--no-tags",
        "--no-auto-gc",
        "--",
        input.remoteName,
        `+refs/heads/${input.remoteBranch}:refs/remotes/${input.remoteName}/${input.remoteBranch}`,
      ];
      const result = yield* executeGitWithStableDiagnostics(
        "GitVcsDriver.fetchRemoteTrackingBranch",
        input.cwd,
        args,
        { timeoutMs: FETCH_REMOTE_TIMEOUT_MS, allowNonZeroExit: true },
      );
      if (result.exitCode === 0) return;
      const reason = classifyGitFailure(result.stderr);
      return yield* new GitCommandError({
        ...gitCommandContext({
          operation: "GitVcsDriver.fetchRemoteTrackingBranch",
          cwd: input.cwd,
          args,
        }),
        ...(reason === null ? {} : { reason }),
        detail: fetchFailureDetail(result.stderr) ?? gitFailureDetail(reason),
        ...(result.exitCode === null ? {} : { exitCode: result.exitCode }),
        stdoutLength: result.stdout.length,
        stderrLength: result.stderr.length,
      });
    });

  // `push -u` exits 0 without the upstream when another writer holds the config lock.
  const recordPushedUpstream = Effect.fn("recordPushedUpstream")(
    function* (cwd: string, branch: string, remoteName: string, publishBranch: string) {
      // Without a prior upstream, Git ignores a merge ref with no remote, so losing the second
      // write leaves none rather than a wrong one.
      yield* writeConfigValue({
        cwd,
        key: `branch.${branch}.merge`,
        value: `refs/heads/${publishBranch}`,
      });
      yield* writeConfigValue({ cwd, key: `branch.${branch}.remote`, value: remoteName });
      // Matches what `push -u` sets for a remote upstream.
      const autoSetupRebase = yield* readConfigValue(cwd, "branch.autoSetupRebase");
      if (autoSetupRebase === "always" || autoSetupRebase === "remote") {
        yield* writeConfigValue({ cwd, key: `branch.${branch}.rebase`, value: "true" });
      }
      return true;
    },
    Effect.catch((cause) =>
      Effect.logWarning("pushed, but could not record the branch upstream", { cause }).pipe(
        Effect.as(false),
      ),
    ),
  );

  // `publishes` is false only when HEAD goes to the head of its current `upstream`.
  const resolvePushDestination = Effect.fn("resolvePushDestination")(function* (
    cwd: string,
    branch: string,
    hasUpstream: boolean,
  ) {
    if (!hasUpstream) {
      // A deleted upstream keeps its config: republish to it when it was this branch's own,
      // otherwise it was the base, so keep that before publishing.
      let goneUpstream: { remoteName: string; branchName: string } | null = null;
      let goneBaseUpstream: { remoteName: string; branchName: string; upstreamRef: string } | null =
        null;
      const mergeRef = yield* readConfigValue(cwd, `branch.${branch}.merge`);
      const mergeBranch = mergeRef?.startsWith("refs/heads/")
        ? mergeRef.slice("refs/heads/".length)
        : null;
      const configuredRemoteName = yield* readConfigValue(cwd, `branch.${branch}.remote`);
      if (mergeBranch && configuredRemoteName && configuredRemoteName !== ".") {
        if (isAliasOfUpstreamHead(branch, mergeBranch, `${configuredRemoteName}/${mergeBranch}`)) {
          goneUpstream = { remoteName: configuredRemoteName, branchName: mergeBranch };
        } else {
          goneBaseUpstream = {
            remoteName: configuredRemoteName,
            branchName: mergeBranch,
            upstreamRef: `${configuredRemoteName}/${mergeBranch}`,
          };
        }
      }
      const remoteName = yield* resolvePushRemoteName(cwd, branch, goneUpstream?.remoteName);
      if (!remoteName) return null;
      // A gone local upstream still gets the full local name, as below.
      const branchName =
        goneUpstream?.branchName ??
        (configuredRemoteName === "." ? branch : yield* resolvePublishBranchName(cwd, branch));
      return {
        remoteName,
        branchName,
        publishes: true,
        upstream: goneBaseUpstream,
        pushRemote: null,
      };
    }

    if ((yield* readConfigValue(cwd, `branch.${branch}.remote`)) === ".") {
      const localUpstream = yield* readCurrentUpstreamRef(cwd).pipe(
        Effect.orElseSucceed(() => null),
      );
      if (localUpstream === null) return null;
      // A local upstream is a base; publish under the full local name so `origin/main` never lands on remote `main`.
      const remoteName = yield* resolvePushRemoteName(cwd, branch).pipe(
        Effect.orElseSucceed(() => null),
      );
      if (!remoteName) return null;
      return {
        remoteName,
        branchName: branch,
        publishes: true,
        upstream: { remoteName: ".", branchName: localUpstream, upstreamRef: localUpstream },
        pushRemote: null,
      };
    }

    const upstream = yield* resolveCurrentUpstream(cwd).pipe(Effect.orElseSucceed(() => null));
    if (!upstream) return null;
    if (isAliasOfUpstreamHead(branch, upstream.branchName, upstream.upstreamRef)) {
      // A fork workflow pushes to the configured push remote and keeps the upstream for pulls, as plain `git push` does.
      const configuredPushRemote = yield* resolveConfiguredPushRemoteName(cwd, branch).pipe(
        Effect.orElseSucceed(() => null),
      );
      const pushRemote =
        configuredPushRemote && configuredPushRemote !== upstream.remoteName
          ? configuredPushRemote
          : null;
      return {
        remoteName: pushRemote ?? upstream.remoteName,
        branchName: upstream.branchName,
        publishes: false,
        upstream,
        pushRemote,
      };
    }
    const publishRemoteName = yield* resolvePushRemoteName(cwd, branch).pipe(
      Effect.orElseSucceed(() => null),
    );
    const branchName = yield* resolvePublishBranchName(cwd, branch);
    return {
      remoteName: publishRemoteName ?? upstream.remoteName,
      branchName,
      publishes: true,
      upstream,
      pushRemote: null,
    };
  });

  const resolvePushTarget: GitVcsDriver.GitVcsDriver["Service"]["resolvePushTarget"] = Effect.fn(
    "resolvePushTarget",
  )(function* (cwd, current) {
    const destination = yield* resolvePushDestination(cwd, current.branch, current.hasUpstream);
    return destination
      ? {
          remoteName: destination.remoteName,
          branchName: destination.branchName,
          viaPushRemote: destination.pushRemote !== null,
        }
      : null;
  });

  const pushCurrentBranch: GitVcsDriver.GitVcsDriver["Service"]["pushCurrentBranch"] = Effect.fn(
    "pushCurrentBranch",
  )(function* (cwd, fallbackBranch, options) {
    // Refresh first so the branch, upstream and divergence reads below stay close together.
    yield* refreshStatusUpstream(cwd);
    const details = yield* readStatusDetailsRemote(cwd, false, false);
    const branch = details.branch ?? fallbackBranch;
    if (!branch) {
      return yield* new GitCommandError({
        ...gitCommandContext({
          operation: "GitVcsDriver.pushCurrentBranch",
          cwd,
          args: ["push"],
        }),
        detail: "Cannot push from detached HEAD.",
      });
    }

    const requestedRemoteName = options?.remoteName?.trim() || null;
    if (requestedRemoteName) {
      const publishBranch = yield* resolvePublishBranchName(cwd, branch);
      yield* executeGitWithStableDiagnostics(
        "GitVcsDriver.pushCurrentBranch.pushWithRequestedRemote",
        cwd,
        ["push", "--", requestedRemoteName, `HEAD:refs/heads/${publishBranch}`],
        { timeoutMs: null },
      );
      return {
        status: "pushed" as const,
        branch,
        upstreamBranch: `${requestedRemoteName}/${publishBranch}`,
        setUpstream: yield* recordPushedUpstream(cwd, branch, requestedRemoteName, publishBranch),
      };
    }

    const hasNoLocalDelta = details.aheadCount === 0 && details.behindCount === 0;
    const destination = yield* resolvePushDestination(cwd, branch, details.hasUpstream);
    if (hasNoLocalDelta && details.hasUpstream) {
      if (!destination?.pushRemote) {
        // A local upstream and a separate push URL both leave the publish destination unchecked.
        if (
          !destination ||
          (destination.upstream?.remoteName !== "." &&
            (yield* pushesOnlyToFetchUrl(cwd, destination.remoteName)))
        ) {
          return {
            status: "skipped_up_to_date" as const,
            branch,
            ...(details.upstreamRef ? { upstreamBranch: details.upstreamRef } : {}),
          };
        }
      } else {
        const { pushRemote, branchName } = destination;
        const pushRemoteRef = `${pushRemote}/${branchName}`;
        // The local ref can be stale when the branch was deleted or rewound elsewhere.
        const pushRemoteHasHead =
          (yield* pushesOnlyToFetchUrl(cwd, pushRemote)) &&
          (yield* fetchRemoteTrackingBranch({
            cwd,
            remoteName: pushRemote,
            remoteBranch: branchName,
          }).pipe(
            Effect.andThen(remoteRefContainsHead(cwd, pushRemoteRef)),
            Effect.orElseSucceed(() => false),
          ));
        if (pushRemoteHasHead) {
          return {
            status: "skipped_up_to_date" as const,
            branch,
            upstreamBranch: pushRemoteRef,
            pushRemote,
          };
        }
      }
    } else if (hasNoLocalDelta) {
      const comparableBaseBranch = yield* resolveBaseBranchForNoUpstream(cwd, branch).pipe(
        Effect.orElseSucceed(() => null),
      );
      if (comparableBaseBranch) {
        if (!destination) {
          return {
            status: "skipped_up_to_date" as const,
            branch,
          };
        }

        // The configured diff base can contain HEAD while the publish branch is still behind.
        if (
          (yield* remoteRefContainsHead(
            cwd,
            `${destination.remoteName}/${destination.branchName}`,
          )) &&
          (yield* pushesOnlyToFetchUrl(cwd, destination.remoteName))
        ) {
          return {
            status: "skipped_up_to_date" as const,
            branch,
          };
        }
      }
    }

    if (
      !destination &&
      (!details.hasUpstream || (yield* readConfigValue(cwd, `branch.${branch}.remote`)) === ".")
    ) {
      return yield* new GitCommandError({
        ...gitCommandContext({
          operation: "GitVcsDriver.pushCurrentBranch",
          cwd,
          args: ["push"],
        }),
        detail: "Cannot push because no git remote is configured for this repository.",
      });
    }

    if (destination?.publishes) {
      const { remoteName, branchName: publishBranch, upstream } = destination;
      // Publishing retargets the upstream, so preserve its comparison base first.
      if (upstream && (yield* readBranchBase(cwd, branch)) === null) {
        yield* writeConfigValue({
          cwd,
          key: branchBaseConfigKey(branch),
          value: upstream.branchName,
        });
        if (!(yield* readConfigValue(cwd, `branch.${branch}.prismux-merge-base-ref`))) {
          yield* writeConfigValue({
            cwd,
            key: `branch.${branch}.prismux-merge-base-ref`,
            value:
              upstream.remoteName === "."
                ? `refs/heads/${upstream.branchName}`
                : `refs/remotes/${upstream.upstreamRef}`,
          });
        }
      }
      yield* executeGitWithStableDiagnostics(
        upstream
          ? "GitVcsDriver.pushCurrentBranch.pushOwnBranch"
          : "GitVcsDriver.pushCurrentBranch.pushWithUpstream",
        cwd,
        ["push", "--", remoteName, `HEAD:refs/heads/${publishBranch}`],
        { timeoutMs: null },
      );
      return {
        status: "pushed" as const,
        branch,
        upstreamBranch: `${remoteName}/${publishBranch}`,
        setUpstream: yield* recordPushedUpstream(cwd, branch, remoteName, publishBranch),
      };
    }

    if (destination?.upstream) {
      yield* executeGitWithStableDiagnostics(
        "GitVcsDriver.pushCurrentBranch.pushUpstream",
        cwd,
        ["push", "--", destination.remoteName, `HEAD:refs/heads/${destination.branchName}`],
        { timeoutMs: null },
      );
      return {
        status: "pushed" as const,
        branch,
        ...(destination.pushRemote
          ? {
              upstreamBranch: `${destination.remoteName}/${destination.branchName}`,
              pushRemote: destination.pushRemote,
            }
          : { upstreamBranch: destination.upstream.upstreamRef }),
        setUpstream: false,
      };
    }

    yield* executeGitWithStableDiagnostics("GitVcsDriver.pushCurrentBranch.push", cwd, ["push"], {
      timeoutMs: null,
    });
    return {
      status: "pushed" as const,
      branch,
      ...(details.upstreamRef ? { upstreamBranch: details.upstreamRef } : {}),
      setUpstream: false,
    };
  });

  const pullCurrentBranch: GitVcsDriver.GitVcsDriver["Service"]["pullCurrentBranch"] = Effect.fn(
    "pullCurrentBranch",
  )(function* (cwd) {
    const [refName, currentUpstreamRef] = yield* Effect.all(
      [
        readCurrentBranch("GitVcsDriver.pullCurrentBranch.branch", cwd),
        readCurrentUpstreamRef(cwd),
      ],
      { concurrency: 2 },
    );
    let upstreamRef = currentUpstreamRef;
    // `@{upstream}` needs the tracking ref, which an unborn branch's first pull has not fetched.
    if (upstreamRef === null && refName) {
      const head = yield* executeGit(
        "GitVcsDriver.pullCurrentBranch.head",
        cwd,
        ["rev-parse", "--verify", "--quiet", "HEAD"],
        { allowNonZeroExit: true },
      );
      if (head.exitCode !== 0) {
        const [configuredRemote, mergeRef] = yield* Effect.all([
          readConfigValue(cwd, `branch.${refName}.remote`),
          readConfigValue(cwd, `branch.${refName}.merge`),
        ]);
        const mergeBranch = mergeRef?.replace(/^refs\/heads\//, "");
        if (configuredRemote && mergeBranch) {
          upstreamRef =
            configuredRemote === "." ? mergeBranch : `${configuredRemote}/${mergeBranch}`;
        }
      }
    }
    if (!refName) {
      return yield* new GitCommandError({
        ...gitCommandContext({
          operation: "GitVcsDriver.pullCurrentBranch",
          cwd,
          args: ["pull", "--ff-only"],
        }),
        detail: "Cannot pull from detached HEAD.",
      });
    }
    if (upstreamRef === null) {
      return yield* new GitCommandError({
        ...gitCommandContext({
          operation: "GitVcsDriver.pullCurrentBranch",
          cwd,
          args: ["pull", "--ff-only"],
        }),
        detail: "Current branch has no upstream configured. Push with upstream first.",
      });
    }
    const remote = yield* readConfigValue(cwd, `branch.${refName}.remote`);
    // The upstream-only retry leaves other remote-tracking refs stale, so a claimed status
    // fetch must still run after it.
    let fetchedUpstreamOnly = false;
    if (remote) {
      const gitCommonDir = yield* resolveGitCommonDir(cwd);
      const pending = statusFetches.get(`${gitCommonDir}\0${remote}`);
      // The status wait can finish while its fetch still owns reference locks.
      // Let our existing writer finish before starting the pull's fetch.
      if (pending) {
        const claimed = yield* Effect.uninterruptible(
          Effect.gen(function* () {
            if (pending.state.phase !== "queued") return false;
            pending.state.phase = "claimed";
            yield* Effect.addFinalizer((exit) =>
              Deferred.succeed(
                pending.state.finished,
                Exit.isSuccess(exit) && !fetchedUpstreamOnly,
              ),
            );
            yield* Deferred.succeed(pending.state.claimed, undefined);
            return true;
          }),
        );
        if (!claimed) yield* Fiber.await(pending.fiber);
      }
    }
    const beforeSha = yield* runGitStdout(
      "GitVcsDriver.pullCurrentBranch.beforeSha",
      cwd,
      ["rev-parse", "HEAD"],
      true,
    ).pipe(Effect.map((stdout) => stdout.trim()));
    // After a successful pull, HEAD before and after decides the result, so its output is not
    // needed. A large fast-forward's diffstat can exceed the output cap, which must not fail a
    // pull Git applied.
    // A deadline would kill git mid-checkout (e.g. a slow LFS smudge) and strand a half-updated tree.
    const options = {
      timeoutMs: null,
      appendTruncationMarker: true,
      allowNonZeroExit: true,
    };
    let args = ["pull", "--ff-only"];
    let result = yield* executeGitWithStableDiagnostics(
      "GitVcsDriver.pullCurrentBranch.pull",
      cwd,
      args,
      options,
    );
    if (result.exitCode !== 0 && isRefLockFailure(result.stderr)) {
      const [configuredRemote, mergeRefs, currentBranch, currentSha] = yield* Effect.all([
        readConfigValue(cwd, `branch.${refName}.remote`),
        runGitStdout(
          "GitVcsDriver.pullCurrentBranch.mergeRefs",
          cwd,
          ["config", "--get-all", `branch.${refName}.merge`],
          true,
        ).pipe(Effect.map((stdout) => stdout.trim().split("\n").filter(Boolean))),
        runGitStdout(
          "GitVcsDriver.pullCurrentBranch.currentBranch",
          cwd,
          ["symbolic-ref", "--quiet", "HEAD"],
          true,
        ).pipe(Effect.map(branchNameFromHeadRef)),
        runGitStdout("GitVcsDriver.pullCurrentBranch.currentSha", cwd, ["rev-parse", "HEAD"]).pipe(
          Effect.map((stdout) => stdout.trim()),
        ),
      ]);
      // A full fetch can fail on an unrelated branch's lock. Keep that fetch as the
      // default, but retry only the configured upstream before any checkout movement.
      const [mergeRef] = mergeRefs;
      if (
        configuredRemote &&
        mergeRef &&
        mergeRefs.length === 1 &&
        currentBranch === refName &&
        currentSha === beforeSha
      ) {
        args = ["pull", "--ff-only", "--", configuredRemote, mergeRef];
        fetchedUpstreamOnly = true;
        result = yield* executeGitWithStableDiagnostics(
          "GitVcsDriver.pullCurrentBranch.pull",
          cwd,
          args,
          options,
        );
      }
    }
    if (result.exitCode !== 0) {
      const reason = classifyGitFailure(result.stderr);
      return yield* new GitCommandError({
        ...gitCommandContext({ operation: "GitVcsDriver.pullCurrentBranch.pull", cwd, args }),
        ...(reason === null ? {} : { reason }),
        detail: fetchFailureDetail(result.stderr) ?? "git pull failed",
        exitCode: result.exitCode,
        stdoutLength: result.stdout.length,
        stderrLength: result.stderr.length,
      });
    }
    const afterSha = yield* runGitStdout(
      "GitVcsDriver.pullCurrentBranch.afterSha",
      cwd,
      ["rev-parse", "HEAD"],
      true,
    ).pipe(Effect.map((stdout) => stdout.trim()));

    return {
      status:
        beforeSha.length > 0 && beforeSha === afterSha
          ? ("skipped_up_to_date" as const)
          : ("pulled" as const),
      refName,
      upstreamRef,
    };
  }, Effect.scoped);

  const fetchRefIntoBranch: GitVcsDriver.GitVcsDriver["Service"]["fetchRefIntoBranch"] = Effect.fn(
    "GitVcsDriver.fetchRefIntoBranch",
  )(function* (input) {
    const remoteName = yield* resolvePrimaryRemoteName(input.cwd);
    yield* executeGit(
      "GitVcsDriver.fetchRefIntoBranch",
      input.cwd,
      [
        "fetch",
        "--quiet",
        "--no-tags",
        "--",
        remoteName,
        `+${input.ref}:refs/heads/${input.branch}`,
      ],
      {
        fallbackErrorDetail: "git fetch ref into branch failed",
      },
    );
  });

  const resolveCommit: GitVcsDriver.GitVcsDriver["Service"]["resolveCommit"] = Effect.fn(
    "resolveCommit",
  )(function* (input) {
    const commitSha = yield* runGitStdout("GitVcsDriver.resolveCommit", input.cwd, [
      "rev-parse",
      "--verify",
      `${input.revision}^{commit}`,
    ]).pipe(Effect.map((stdout) => stdout.trim()));

    return { commitSha };
  });

  const fetchRefCommit: GitVcsDriver.GitVcsDriver["Service"]["fetchRefCommit"] = Effect.fn(
    "GitVcsDriver.fetchRefCommit",
  )(function* (input) {
    const remoteName = yield* resolvePrimaryRemoteName(input.cwd);
    // No refspec destination: the ref lands in FETCH_HEAD (per worktree) instead of a branch,
    // which is the only way to read it while that branch is checked out somewhere.
    yield* executeGit(
      "GitVcsDriver.fetchRefCommit",
      input.cwd,
      ["fetch", "--quiet", "--no-tags", "--", remoteName, input.ref],
      {
        fallbackErrorDetail: "git fetch ref failed",
      },
    );

    return yield* resolveCommit({ cwd: input.cwd, revision: "FETCH_HEAD" });
  });

  const refreshCheckedOutBranch: GitVcsDriver.GitVcsDriver["Service"]["refreshCheckedOutBranch"] =
    Effect.fn("refreshCheckedOutBranch")(function* (input) {
      const { commitSha: headCommit } = yield* resolveCommit({ cwd: input.cwd, revision: "HEAD" });
      if (headCommit === input.targetCommit) {
        return { headCommit, moved: false, onTarget: true };
      }

      const worktreeChanges = yield* runGitStdout(
        "GitVcsDriver.refreshCheckedOutBranch.status",
        input.cwd,
        ["status", "--porcelain"],
      );
      if (worktreeChanges.trim().length > 0) {
        return { headCommit, moved: false, onTarget: false };
      }

      const isAncestor = yield* executeGit(
        "GitVcsDriver.refreshCheckedOutBranch.isAncestor",
        input.cwd,
        ["merge-base", "--is-ancestor", headCommit, input.targetCommit],
        { allowNonZeroExit: true },
      ).pipe(Effect.map((result) => result.exitCode === 0));
      // Rewritten heads require reset; allow only clean checkouts still at the pre-fetch upstream commit.
      if (!isAncestor && headCommit !== input.resetWhenHeadCommit) {
        return { headCommit, moved: false, onTarget: false };
      }

      if (!isAncestor) {
        // Retain the reset-away commit; rewritten remote heads no longer provide a path back.
        yield* executeGit(
          "GitVcsDriver.refreshCheckedOutBranch.keepPrevious",
          input.cwd,
          ["update-ref", "refs/prismux/pre-refresh", headCommit],
          { fallbackErrorDetail: "git failed to record the previous checkout commit" },
        );
      }

      yield* executeGit(
        "GitVcsDriver.refreshCheckedOutBranch.move",
        input.cwd,
        // reset --merge refuses tracked edits racing our cleanliness check, preserving work like --ff-only does.
        isAncestor
          ? ["merge", "--ff-only", input.targetCommit]
          : ["reset", "--merge", input.targetCommit],
        {
          // Killing a slow checkout partway through strands a half-updated working tree.
          timeoutMs: null,
          fallbackErrorDetail: "git failed to move the checkout onto the pull request head",
        },
      );

      return { headCommit: input.targetCommit, moved: true, onTarget: true };
    });

  const fetchRemote = Effect.fn("fetchRemote")(function* (input: GitVcsDriver.GitFetchRemoteInput) {
    const args = ["fetch", "--quiet", "--", input.remoteName];
    const options = {
      env: STATUS_UPSTREAM_REFRESH_ENV,
      fallbackErrorDetail: `git fetch ${input.remoteName} failed`,
      timeoutMs: FETCH_REMOTE_TIMEOUT_MS,
    };
    // Another fetch in the same repository, such as the background status
    // poll, can win the race for a remote-tracking ref. The loser fails, but
    // the ref is free again by the time a rerun needs it, so retry once.
    const runFetch = (fetchArgs: readonly string[]) => {
      const run = executeGitWithStableDiagnostics(
        "GitVcsDriver.fetchRemote",
        input.cwd,
        fetchArgs,
        {
          ...options,
          allowNonZeroExit: true,
        },
      );
      return run.pipe(
        Effect.filterOrElse(
          (result) => !(result.exitCode !== 0 && isRefLockFailure(result.stderr)),
          (_result) => run,
        ),
      );
    };
    const fetchAll = runFetch(args).pipe(
      Effect.flatMap((result) =>
        result.exitCode === 0
          ? Effect.void
          : Effect.fail(
              new GitCommandError({
                ...gitCommandContext({
                  operation: "GitVcsDriver.fetchRemote",
                  cwd: input.cwd,
                  args,
                }),
                detail: fetchFailureDetail(result.stderr) ?? options.fallbackErrorDetail,
                ...(result.exitCode === null ? {} : { exitCode: result.exitCode }),
                stdoutLength: result.stdout.length,
                stderrLength: result.stderr.length,
              }),
            ),
      ),
    );
    if (input.refName === undefined) {
      return yield* fetchAll.pipe(Effect.as(true));
    }
    const branch =
      parseRemoteRefWithRemoteNames(input.refName, [input.remoteName])?.branchName ?? input.refName;
    const scopedArgs = [
      "fetch",
      "--quiet",
      "--no-tags",
      "--",
      input.remoteName,
      `+refs/heads/${branch}:refs/remotes/${input.remoteName}/${branch}`,
    ];
    const result = yield* runFetch(scopedArgs);
    if (result.exitCode === 0) return true;
    if (
      result.stderr.split(/\r?\n/).includes(`fatal: couldn't find remote ref refs/heads/${branch}`)
    ) {
      return false;
    }
    return yield* new GitCommandError({
      ...gitCommandContext({
        operation: "GitVcsDriver.fetchRemote",
        cwd: input.cwd,
        args: scopedArgs,
      }),
      detail: fetchFailureDetail(result.stderr) ?? options.fallbackErrorDetail,
      ...(result.exitCode === null ? {} : { exitCode: result.exitCode }),
      stdoutLength: result.stdout.length,
      stderrLength: result.stderr.length,
    });
  });

  const resolveRemoteTrackingCommit: GitVcsDriver.GitVcsDriver["Service"]["resolveRemoteTrackingCommit"] =
    Effect.fn("resolveRemoteTrackingCommit")(function* (input) {
      const remoteNames = yield* listRemoteNames(input.cwd);
      const parsedRemoteRef = parseRemoteRefWithRemoteNames(
        input.refName,
        remoteNames.toSorted((left, right) => right.length - left.length),
      );
      const remoteRefName =
        parsedRemoteRef?.remoteRef ?? `${input.fallbackRemoteName}/${input.refName}`;
      const commitSha = yield* runGitStdout("GitVcsDriver.resolveRemoteTrackingCommit", input.cwd, [
        "rev-parse",
        "--verify",
        `refs/remotes/${remoteRefName}^{commit}`,
      ]).pipe(Effect.map((stdout) => stdout.trim()));

      return { commitSha, remoteRefName };
    });

  const resolveWorktreeBaseRemote: GitVcsDriver.GitVcsDriver["Service"]["resolveWorktreeBaseRemote"] =
    Effect.fn("resolveWorktreeBaseRemote")(function* (input) {
      const remoteNames = (yield* listRemoteNames(input.cwd)).toSorted(
        (left, right) => right.length - left.length,
      );
      // Upstream atoms read config even before the tracking ref has been fetched.
      // Match the exact local ref: for-each-ref also returns its descendants.
      const localBranch = yield* runGitStdout("GitVcsDriver.resolveWorktreeBaseRemote", input.cwd, [
        "for-each-ref",
        "--format=%(refname)\t%(upstream:remotename)\t%(upstream:remoteref)",
        `refs/heads/${input.refName}`,
      ]).pipe(
        Effect.map((stdout) =>
          stdout
            .split("\n")
            .map((line) => line.split("\t"))
            .find(([refName]) => refName === `refs/heads/${input.refName}`),
        ),
      );
      let target: { remoteName: string; branchName: string } | null;
      if (localBranch) {
        // A remote of "." tracks another local branch; it is not a remote name.
        const [, remoteName = "", merge = ""] = localBranch;
        target =
          remoteNames.includes(remoteName) && merge.startsWith("refs/heads/")
            ? { remoteName, branchName: merge.slice("refs/heads/".length) }
            : null;
      } else {
        target = parseRemoteRefWithRemoteNames(input.refName, remoteNames);
      }
      const { remoteName, branchName } = target ?? {
        remoteName: "origin",
        branchName: input.refName,
      };
      // `<remote>/HEAD` is the remote's default-branch pointer, not a branch it can serve, and
      // a revision expression such as `HEAD~1`, `@{-1}` or `:/text` is no branch name at all.
      return remoteNames.includes(remoteName) &&
        branchName !== "HEAD" &&
        !branchName.startsWith("-") &&
        !/[\x00-\x20\x7f~^:?*[\\]|\.\.|@\{/.test(branchName)
        ? { remoteName, branchName }
        : null;
    });

  const fetchWorktreeBaseCommit: GitVcsDriver.GitVcsDriver["Service"]["fetchWorktreeBaseCommit"] =
    Effect.fn("fetchWorktreeBaseCommit")(function* (input) {
      const target = input.remote ?? (yield* resolveWorktreeBaseRemote(input));
      if (target === null) return null;
      const { remoteName, branchName } = target;
      const remoteRefName = `${remoteName}/${branchName}`;
      // A missing remote branch can leave a stale tracking ref; never resolve it.
      if (!(yield* fetchRemote({ cwd: input.cwd, remoteName, refName: remoteRefName }))) {
        return null;
      }
      const resolved = yield* executeGit(
        "GitVcsDriver.fetchWorktreeBaseCommit",
        input.cwd,
        ["rev-parse", "--verify", "--quiet", `refs/remotes/${remoteRefName}^{commit}`],
        { allowNonZeroExit: true },
      );
      return resolved.exitCode === 0 ? { commitSha: resolved.stdout.trim(), remoteRefName } : null;
    });

  const fetchRemoteBranch: GitVcsDriver.GitVcsDriver["Service"]["fetchRemoteBranch"] = Effect.fn(
    "fetchRemoteBranch",
  )(function* (input) {
    yield* runGit("GitVcsDriver.fetchRemoteBranch.fetch", input.cwd, [
      "fetch",
      "--quiet",
      "--no-tags",
      "--",
      input.remoteName,
      `+refs/heads/${input.remoteBranch}:refs/remotes/${input.remoteName}/${input.remoteBranch}`,
    ]);

    const localBranchAlreadyExists = yield* branchExists(input.cwd, input.localBranch);
    const targetRef = `${input.remoteName}/${input.remoteBranch}`;
    if (!localBranchAlreadyExists) {
      return yield* createBranchAt(
        "GitVcsDriver.fetchRemoteBranch.materialize",
        { cwd: input.cwd, branch: input.localBranch, startPoint: targetRef },
        "git branch create failed",
      );
    }
    yield* runGit(
      "GitVcsDriver.fetchRemoteBranch.materialize",
      input.cwd,
      ["branch", "--force", "--", input.localBranch, targetRef],
      { writesSharedConfig: true },
    );
  });

  const setBranchUpstream: GitVcsDriver.GitVcsDriver["Service"]["setBranchUpstream"] = Effect.fn(
    "setBranchUpstream",
  )(
    function* (input) {
      const args = [
        "branch",
        "--set-upstream-to",
        `refs/remotes/${input.remoteName}/${input.remoteBranch}`,
        "--",
        input.branch,
      ];
      const result = yield* executeGitWithStableDiagnostics(
        "GitVcsDriver.setBranchUpstream",
        input.cwd,
        args,
        { allowNonZeroExit: true },
      );
      if (result.exitCode === 0) return;
      // Git requires a configured fetch mapping even when the tracking ref already exists. The
      // mapping is a glob because an exact source fails every later fetch once the branch is deleted.
      if (
        /^fatal: cannot set up tracking information; starting point '.+' is not a branch$/m.test(
          result.stderr,
        )
      ) {
        yield* executeGitWithStableDiagnostics(
          "GitVcsDriver.setBranchUpstream.addFetchMapping",
          input.cwd,
          [
            "config",
            "--add",
            `remote.${input.remoteName}.fetch`,
            `+refs/heads/${input.remoteBranch}*:refs/remotes/${input.remoteName}/${input.remoteBranch}*`,
          ],
        ).pipe(retryWhileConfigLocked);
      }
      yield* executeGitWithStableDiagnostics(
        "GitVcsDriver.setBranchUpstream",
        input.cwd,
        args,
      ).pipe(retryWhileConfigLocked);
    },
    // Keep mapping detection and both writes under the same lock across sibling worktrees.
    (effect, input) => withSharedConfigLock(input.cwd, effect),
  );

  return {
    ensureRemote,
    resolvePushTarget,
    pushCurrentBranch,
    pullCurrentBranch,
    fetchRefIntoBranch,
    resolveCommit,
    fetchRefCommit,
    refreshCheckedOutBranch,
    fetchRemote,
    resolveRemoteTrackingCommit,
    resolveWorktreeBaseRemote,
    fetchWorktreeBaseCommit,
    fetchRemoteBranch,
    fetchRemoteTrackingBranch,
    setBranchUpstream,
  };
}
