import * as Data from "effect/Data";
import type * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import type * as Fiber from "effect/Fiber";

import type { GitCommandError, VcsRef } from "@prismux/core-contracts";
import type * as GitVcsDriver from "../GitVcsDriver.ts";

export const DEFAULT_TIMEOUT_MS = 30_000;
/** Prismux's record of the branch, named as on the host, that a branch was cut from. */
export const branchBaseConfigKey = (branch: string) => `branch.${branch}.prismux-merge-base`;
/** Backward-compatible fallback keys written by earlier versions and the GitHub CLI. */
export const legacyT3BranchBaseConfigKey = (branch: string) => `branch.${branch}.t3-merge-base`;
export const legacyBranchBaseConfigKey = (branch: string) => `branch.${branch}.gh-merge-base`;

// Differently named upstreams are bases, not publish targets; pushing HEAD there would write features to shared branches.
export const isAliasOfUpstreamHead = (
  branch: string,
  upstreamBranch: string,
  upstreamRef: string,
) =>
  branch === upstreamBranch ||
  (branch.endsWith(`/${upstreamBranch}`) && upstreamRef.endsWith(`/${branch}`));

// The fetch before `git worktree add` downloads everything the remote gained since
// the last fetch; on busy repositories that alone outlasts the 30s default.
export const FETCH_REMOTE_TIMEOUT_MS = Duration.toMillis(Duration.minutes(5));
export const WORKTREE_INDEX_REFRESH_TIMEOUT_MS = Duration.toMillis(Duration.minutes(5));
export const WORKTREE_REMOVE_TIMEOUT_MS = Duration.toMillis(Duration.minutes(5));
export const DEFAULT_MAX_OUTPUT_BYTES = 1_000_000;
export const REF_SNAPSHOT_MAX_OUTPUT_BYTES = 16 * 1024 * 1024;
export const OUTPUT_TRUNCATED_MARKER = "\n\n[truncated]";
export const PREPARED_COMMIT_PATCH_MAX_OUTPUT_BYTES = 49_000;
export const RANGE_COMMIT_SUMMARY_MAX_OUTPUT_BYTES = 19_000;
export const RANGE_DIFF_SUMMARY_MAX_OUTPUT_BYTES = 19_000;
export const RANGE_DIFF_PATCH_MAX_OUTPUT_BYTES = 59_000;
export const REVIEW_DIFF_PATCH_MAX_OUTPUT_BYTES = 120_000;
export const REVIEW_METADATA_MAX_OUTPUT_BYTES = 16 * 1024 * 1024;
// Temporary-index git add scales poorly (50k files took ~30 s); report incomplete totals above this cap.
export const REVIEW_UNTRACKED_MAX_FILES = 5_000;
export const REVIEW_TRACKED_PREVIEW_CAPACITY = 16;
export const REVIEW_TRACKED_PREVIEW_TTL_MS = 30_000;
// git diff reads every untracked byte (~5 ms/MB), so larger untracked input stays out of the review index.
export const REVIEW_UNTRACKED_MAX_BYTES = 256 * 1024 * 1024;
// The listing walks the whole untracked tree before the cap applies, so a folder whose listing
// failed (too many files, output limit, timeout) is not listed again on every status poll.
export const UNTRACKED_TOTALS_RETRY_MIN_MS = 60_000;
export const UNTRACKED_TOTALS_RETRY_MAX_MS = 30 * 60_000;
export const REVIEW_DIFF_FILE_MAX_OUTPUT_BYTES = 1024 * 1024;
// Git's ident clean step (convert.c ident_to_git): `$Id:` up to the next `$` on the same line.
export const GIT_IDENT_KEYWORD = /\$Id:[^$\n]*\$/g;
export const REVIEW_BRANCH_COMMIT_LIMIT = 100;
export const REVIEW_BRANCH_SUBJECT_LIMIT = 300;
export const REVIEW_BRANCH_COMMIT_MAX_OUTPUT_BYTES = 128 * 1024;
// Client patch parsers require a/ and b/ prefixes; override user diff prefix settings.
export const PATCH_RENDER_PREFIX_ARGS = ["--src-prefix=a/", "--dst-prefix=b/"] as const;
// Client patch parsers drop blank context lines under diff.suppressBlankEmpty and summaries under diff.submodule.
export const REVIEW_DIFF_ARGS = [
  "-c",
  "diff.suppressBlankEmpty=false",
  "diff",
  "--find-renames",
  "--no-color",
  "--no-ext-diff",
  "--no-textconv",
  "--submodule=short",
  ...PATCH_RENDER_PREFIX_ARGS,
];
export const STATUS_UPSTREAM_REFRESH_INTERVAL = Duration.seconds(15);
export const STATUS_UPSTREAM_REFRESH_TIMEOUT = Duration.seconds(5);
export const STATUS_UPSTREAM_FETCH_TIMEOUT = Duration.minutes(5);

export const STATUS_UPSTREAM_REFRESH_FAILURE_BASE_COOLDOWN = Duration.seconds(30);
export const STATUS_UPSTREAM_REFRESH_FAILURE_MAX_COOLDOWN = Duration.minutes(15);
export const STATUS_UPSTREAM_REFRESH_CACHE_CAPACITY = 2_048;
export const REPOSITORY_PATHS_CACHE_CAPACITY = 2_048;
export const REPOSITORY_PATHS_CACHE_TTL = Duration.minutes(10);
export const REPOSITORY_PATHS_REFRESH_COALESCE_TTL = Duration.seconds(5);
export const NON_REPOSITORY_PATHS_CACHE_TTL = Duration.seconds(1);
export const LIST_REFS_SNAPSHOT_CACHE_CAPACITY = 64;
export const LIST_REFS_SNAPSHOT_CACHE_TTL = Duration.minutes(2);
export const LIST_REFS_REFRESH_COALESCE_TTL = Duration.seconds(5);
export const LIST_REFS_REFRESH_FAILURE_COOLDOWN = Duration.seconds(30);
export const STATUS_DEFAULT_BRANCH_CACHE_TTL = Duration.minutes(5);
export const STATUS_ORIGIN_EXISTS_CACHE_TTL = Duration.minutes(5);
export const BASE_BRANCH_CACHE_TTL = Duration.minutes(5);
export const STATUS_UPSTREAM_REFRESH_ENV = Object.freeze({
  GCM_INTERACTIVE: "never",
  GIT_ASKPASS: "",
  GIT_TERMINAL_PROMPT: "0",
  SSH_ASKPASS: "",
  SSH_ASKPASS_REQUIRE: "never",
} satisfies NodeJS.ProcessEnv);
export const NON_INTERACTIVE_GIT_ENV = Object.freeze({
  GCM_INTERACTIVE: "never",
  GIT_TERMINAL_PROMPT: "0",
} satisfies NodeJS.ProcessEnv);
export const DEFAULT_BASE_BRANCH_CANDIDATES = ["main", "master"] as const;
export const GIT_LIST_BRANCHES_DEFAULT_LIMIT = 100;
export const NON_REPOSITORY_STATUS_DETAILS = Object.freeze<GitVcsDriver.GitStatusDetails>({
  isRepo: false,
  hasOriginRemote: false,
  isDefaultBranch: false,
  branch: null,
  upstreamRef: null,
  hasWorkingTreeChanges: false,
  workingTree: { files: [], insertions: 0, deletions: 0 },
  hasUpstream: false,
  aheadCount: 0,
  behindCount: 0,
  aheadOfDefaultCount: 0,
});
export const NON_REPOSITORY_REMOTE_STATUS_DETAILS =
  Object.freeze<GitVcsDriver.GitRemoteStatusDetails>({
    isRepo: false,
    hasPrimaryRemote: false,
    defaultBranch: null,
    isDefaultBranch: false,
    branch: null,
    upstreamRef: null,
    hasUpstream: false,
    aheadCount: 0,
    behindCount: 0,
    aheadOfDefaultCount: 0,
  });

export class StatusRemoteRefreshCacheKey extends Data.Class<{
  gitCommonDir: string;
  remoteName: string;
}> {}

export function statusUpstreamRefreshFailureCooldown(
  consecutiveFailures: number,
): Duration.Duration {
  const exponent = Math.max(0, consecutiveFailures - 1);
  const cooldownMs =
    Duration.toMillis(STATUS_UPSTREAM_REFRESH_FAILURE_BASE_COOLDOWN) * Math.pow(2, exponent);
  return Duration.min(Duration.millis(cooldownMs), STATUS_UPSTREAM_REFRESH_FAILURE_MAX_COOLDOWN);
}

export class BaseBranchCacheKey extends Data.Class<{
  cwd: string;
  refName: string;
  allowRemoteOfCurrent: boolean;
  inputsStamp: string;
}> {}

export class GitRefsSnapshotCacheKey extends Data.Class<{
  gitCommonDir: string;
  epoch: number;
}> {}

export class GitRefsRefreshCacheKey extends Data.Class<{
  gitCommonDir: string;
  generation: number;
}> {}

export interface GitRepositoryPaths {
  readonly gitCommonDir: string;
  readonly worktreeRoot: string | null;
  readonly isAtRepositoryRoot: boolean | undefined;
}

export interface GitRefsSnapshot {
  readonly defaultBranch: string | null;
  readonly localBranches: ReadonlyArray<VcsRef>;
  readonly remoteBranches: ReadonlyArray<VcsRef>;
  readonly hasPrimaryRemote: boolean;
  readonly worktreeStamp: string | null;
}

export interface ExecuteGitOptions {
  stdin?: string | undefined;
  timeoutMs?: number | null | undefined;
  allowNonZeroExit?: boolean | undefined;
  fallbackErrorDetail?: string | undefined;
  env?: NodeJS.ProcessEnv | undefined;
  maxOutputBytes?: number | undefined;
  appendTruncationMarker?: boolean | undefined;
  keepLineCallbacksAfterTruncation?: boolean | undefined;
  progress?: GitVcsDriver.ExecuteGitProgress | undefined;
  writesSharedConfig?: boolean | undefined;
}

export interface StatusFetchState {
  phase: "queued" | "running" | "claimed";
  readonly claimed: Deferred.Deferred<void>;
  readonly finished: Deferred.Deferred<boolean>;
}

export type StatusFetchRegistry = Map<
  string,
  {
    readonly state: StatusFetchState;
    readonly fiber: Fiber.Fiber<void, GitCommandError>;
  }
>;
