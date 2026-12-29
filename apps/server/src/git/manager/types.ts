import * as Context from "effect/Context";
import type * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import type * as Effect from "effect/Effect";
import type * as FileSystem from "effect/FileSystem";
import type * as Option from "effect/Option";
import type * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import type * as SecureRandom from "effect/crypto/SecureRandom";
import {
  type GitActionProgressEvent,
  type ModelSelection,
  type ProjectId,
  SourceControlProviderError,
  type SourceControlWritingStyleSettings,
  type VcsStatusResult,
} from "@prismux/core-contracts";

import type * as ProjectionStore from "../../orchestration-v2/ProjectionStore.ts";
import type * as ProjectStore from "../../orchestration-v2/ProjectStore.ts";
import type * as ProjectSetupScriptRunner from "../../project/ProjectSetupScriptRunner.ts";
import type * as ProviderRegistry from "../../provider/ProviderRegistry.ts";
import type * as PullRequestService from "../../pullRequest/PullRequestService.ts";
import type * as ServerSettings from "../../serverSettings.ts";
import type * as SourceControlProviderRegistry from "../../sourceControl/SourceControlProviderRegistry.ts";
import type * as TextGeneration from "../../textGeneration/TextGeneration.ts";
import type * as GitVcsDriver from "../../vcs/GitVcsDriver.ts";

export interface GitActionProgressReporter {
  readonly publish: (event: GitActionProgressEvent) => Effect.Effect<void, never>;
}

export interface GitRunStackedActionOptions {
  readonly actionId?: string;
  readonly progressReporter?: GitActionProgressReporter;
}

export interface GitLocalStatusOptions {
  /** Defaults to true. The branch-wide totals cost about half of a local status read. */
  readonly includeBranchChanges?: boolean;
}

export interface GitRemoteStatusOptions extends GitVcsDriver.GitRemoteStatusOptions {
  readonly refreshMissingPullRequest?: boolean;
  /** Details the caller just read without fetching; used instead of reading them again. */
  readonly statusDetails?: GitVcsDriver.GitRemoteStatusDetails;
}

export type GitBranchPullRequest = NonNullable<VcsStatusResult["pr"]> & {
  readonly repositoryKey: string | null;
  readonly updatedAt: string | null;
  readonly closedAt?: string | null;
  readonly mergedAt?: string | null;
  readonly headSha?: string | null;
};

export interface SourceControlTextGenerationSettings {
  readonly modelSelection: ModelSelection | null;
  readonly projectId: ProjectId | null;
  readonly style: SourceControlWritingStyleSettings;
}

export interface ResolvedSourceControlTextGenerationSettings {
  readonly modelSelection: ModelSelection;
  readonly projectId: ProjectId | null;
  readonly style: SourceControlWritingStyleSettings;
}

export interface GitCreatePullRequestInput {
  readonly cwd: string;
  readonly projectId: ProjectId;
  readonly title: string;
  readonly body: string;
  readonly baseBranch?: string | undefined;
  readonly draft?: boolean | undefined;
  /**
   * Opens it where only people with write access see it. The branch goes to the host's
   * private companion repository and never to the repository itself. Fails on a host
   * without private pull requests.
   */
  readonly private?: boolean | undefined;
}

export interface GitCreatePullRequestResult {
  readonly status: "created" | "opened_existing";
  /** Absent when the host accepted the PR but did not list it back yet. */
  readonly url?: string;
  readonly number?: number;
  readonly baseBranch: string;
  readonly headBranch: string;
  readonly title: string;
}

export const COMMIT_TIMEOUT_MS = 10 * 60_000;
export const MAX_PROGRESS_TEXT_LENGTH = 500;
export const SHORT_SHA_LENGTH = 7;
export const TOAST_DESCRIPTION_MAX = 72;
export const STATUS_RESULT_CACHE_TTL = Duration.seconds(1);
export const STATUS_RESULT_CACHE_CAPACITY = 2_048;
export const PR_LOOKUP_CACHE_TTL = Duration.seconds(60);
export const PR_LOOKUP_NO_OPEN_PR_CACHE_TTL = Duration.minutes(5);
export const PR_LOOKUP_FAILURE_BASE_TTL = Duration.seconds(20);
export const PR_LOOKUP_FAILURE_MAX_TTL = Duration.minutes(15);
export const PR_LOOKUP_CACHE_CAPACITY = 2_048;
export const PR_LOOKUP_EPOCH_CAPACITY = 256;
export const PR_LOOKUP_GIT_STATE_TTL = Duration.minutes(5);
// Turn end looks up the PR ~0.5 s after local status; older reads are read again.
export const LOCAL_STATUS_GIT_READS_HANDOFF_TTL = Duration.seconds(5);
export const SETTLED_PR_LOOKUP_RECHECK_INTERVAL = Duration.minutes(15);
// Shared by every background caller (backfill, settlement, cleanup), so startup discovery
// cannot fill the git and forge process slots that foreground work also needs.
export const BRANCH_PR_LOOKUP_CONCURRENCY = 4;
export const PR_THREAD_CONTEXT_BYTES = 16_000;
export const PR_THREAD_COMMAND_OUTPUT_CHARS = 2_000;
export const isSourceControlProviderError = Schema.is(SourceControlProviderError);

export const NON_REPOSITORY_STATUS_DETAILS: GitVcsDriver.GitStatusDetails = {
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
};

export type StripProgressContext<T> = T extends unknown
  ? Omit<T, "actionId" | "cwd" | "action">
  : never;
export type GitActionProgressPayload = StripProgressContext<GitActionProgressEvent>;
export type GitActionProgressEmitter = (
  event: GitActionProgressPayload,
) => Effect.Effect<void, never>;

export interface PrLookupEpochTracker {
  get(cwd: string): number;
  bump(cwd: string): number;
  readonly size: number;
}

export interface RememberedPrLookupValue {
  readonly readAtMs: number;
  readonly value: string | null;
}

// Inherited by fibers forked inside one lookup (including prLookupCache loaders), so it is
// closed and cleared when the lookup ends and bypassed if invalidateStatus bumps the epoch.
export interface SharedPrLookupGitReads {
  open: boolean;
  queriedProvider: boolean;
  readonly cwd: string;
  readonly epoch: number;
  remotes: ReadonlyArray<string> | undefined;
  readonly configValues: Map<string, RememberedPrLookupValue>;
  readonly remoteUrls: Map<string, RememberedPrLookupValue>;
}

export const prLookupGitReads = Context.Reference<SharedPrLookupGitReads | null>(
  "prismux/GitManager/prLookupGitReads",
  { defaultValue: () => null },
);

export interface OpenPrInfo {
  number: number;
  title: string;
  url: string;
  baseRefName: string;
  headRefName: string;
}

export interface PullRequestHeadRemoteInfo {
  isCrossRepository?: boolean | undefined;
  headRepositoryNameWithOwner?: string | null | undefined;
  headRepositoryOwnerLogin?: string | null | undefined;
}

export interface PullRequestInfo extends OpenPrInfo, PullRequestHeadRemoteInfo {
  state: "open" | "closed" | "merged";
  isDraft?: boolean;
  closedAt?: string | null;
  mergedAt?: string | null;
  updatedAt: Option.Option<DateTime.Utc>;
  headSha?: string | undefined;
}

export interface ResolvedPullRequest {
  number: number;
  title: string;
  url: string;
  baseBranch: string;
  headBranch: string;
  state: "open" | "closed" | "merged";
}

export interface BranchHeadContext {
  localBranch: string;
  headBranch: string;
  headSelectors: ReadonlyArray<string>;
  preferredHeadSelector: string;
  remoteName: string | null;
  headRemoteUrlKey: string | null;
  targetRemoteUrlKey: string | null;
  headRepositoryNameWithOwner: string | null;
  headRepositoryOwnerLogin: string | null;
  isCrossRepository: boolean;
}

export interface PullRequestHeadIdentity {
  readonly repositoryNameWithOwner: string | null;
  readonly ownerLogin: string | null;
}

export interface CommitAndBranchSuggestion {
  subject: string;
  body: string;
  branch?: string | undefined;
  commitMessage: string;
}

export interface StatusPr {
  number: number;
  title: string;
  url: string;
  baseRef: string;
  headRef: string;
  state: "open" | "closed" | "merged";
  isDraft?: boolean;
  updatedAt: string | null;
}

export interface LastKnownPr {
  readonly pr: StatusPr | null;
  readonly headSha: string | null;
  readonly upstreamRef: string | null;
  readonly headBranch: string;
  readonly remoteName: string | null;
  readonly headRemoteUrlKey: string | null;
}

export interface GitManagerRuntimeDeps {
  readonly gitCore: GitVcsDriver.GitVcsDriver["Service"];
  readonly sourceControlProviders: SourceControlProviderRegistry.SourceControlProviderRegistry["Service"];
  readonly textGeneration: TextGeneration.TextGeneration["Service"];
  readonly providerRegistry: ProviderRegistry.ProviderRegistry["Service"];
  readonly projectSetupScriptRunner: ProjectSetupScriptRunner.ProjectSetupScriptRunner["Service"];
  readonly random: SecureRandom.SecureRandom["Service"];
  readonly fileSystem: FileSystem.FileSystem;
  readonly path: Path.Path;
  readonly serverSettingsService: ServerSettings.ServerSettingsService["Service"];
  readonly pullRequests: PullRequestService.PullRequestService["Service"];
  readonly threads: ProjectionStore.ProjectionStoreV2["Service"];
  readonly projects: ProjectStore.ProjectStoreV2["Service"];
  readonly tempDir: string;
}
