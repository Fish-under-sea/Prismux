import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import {
  type GitActionProgressEvent,
  GitManagerError,
  type GitStackedAction,
  type ProjectId,
  type ThreadId,
} from "@prismux/core-contracts";
import {
  hasProjectSettingsOverrides,
  resolveProjectSettings,
} from "@prismux/core-shared/projectSettings";
import {
  historicalMessage,
  renderHistory,
  selectHistory,
} from "@prismux/provider-core/server/handoffBudget";
import { UNKNOWN_SOURCE_CONTROL_CLIENT } from "@prismux/source-control-core/shared/definition";

import { sourceControlDefinitions } from "../../sourceControl/sourceControlDefinitions.ts";
import { limitCommandOutput } from "./helpers.ts";
import {
  PR_THREAD_CONTEXT_BYTES,
  type GitActionProgressPayload,
  type GitManagerRuntimeDeps,
  type GitRunStackedActionOptions,
} from "./types.ts";

export type SettingsAndEnvDeps = Pick<
  GitManagerRuntimeDeps,
  | "gitCore"
  | "sourceControlProviders"
  | "random"
  | "fileSystem"
  | "serverSettingsService"
  | "threads"
  | "projects"
>;

export function makeSettingsAndEnv(deps: SettingsAndEnvDeps) {
  const {
    gitCore,
    sourceControlProviders,
    random,
    fileSystem,
    serverSettingsService,
    threads,
    projects,
  } = deps;

  const sourceControlProvider = (cwd: string) => sourceControlProviders.resolve({ cwd });

  // Git fetches from a remote's first URL; `config --get` returns the last of several.
  const readRemoteUrl = (cwd: string, remoteName: string) =>
    gitCore
      .execute({
        operation: "GitManager.readRemoteUrl",
        cwd,
        args: ["config", "--get-all", `remote.${remoteName}.url`],
        allowNonZeroExit: true,
      })
      .pipe(Effect.map((result) => result.stdout.split("\n", 1)[0]?.trim() || null));

  const changeRequestTermsFor = Effect.fn("GitManager.changeRequestTermsFor")(function* (
    cwd: string,
  ) {
    return yield* sourceControlProvider(cwd).pipe(
      Effect.map((provider) => sourceControlDefinitions.get(provider.kind).changeRequest),
      Effect.orElseSucceed(() => UNKNOWN_SOURCE_CONTROL_CLIENT.changeRequest),
    );
  });

  const projectSettingsFor = Effect.fnUntraced(function* (input: {
    readonly cwd: string;
    readonly threadId?: ThreadId | undefined;
    readonly projectId?: ProjectId | undefined;
  }) {
    const settings = yield* serverSettingsService.getSettings;
    if (!hasProjectSettingsOverrides(settings))
      return { settings, projectId: null as ProjectId | null };
    const threadProjectId =
      input.threadId === undefined
        ? null
        : yield* threads.getThreadShell(input.threadId).pipe(
            Effect.map((thread) => thread?.projectId ?? null),
            Effect.orElseSucceed(() => null),
          );
    const projectId =
      threadProjectId ??
      input.projectId ??
      (yield* projects.findActiveByWorkspaceRoot(input.cwd).pipe(
        Effect.map((project) => Option.getOrNull(project)?.projectId ?? null),
        Effect.orElseSucceed(() => null),
      ));
    return { settings: resolveProjectSettings(settings, projectId).settings, projectId };
  });

  const readThreadContext = Effect.fnUntraced(
    function* (threadId: ThreadId | undefined) {
      if (threadId === undefined) return undefined;
      const { visibleTurnItems } = yield* threads.getThreadProjection(threadId);
      const selected = selectHistory({
        messages: visibleTurnItems.flatMap(
          ({ item }) => historicalMessage(limitCommandOutput(item)) ?? [],
        ),
        coverage: "Digest of the thread that made this change, oldest first.",
        budget: PR_THREAD_CONTEXT_BYTES,
      });
      return selected.messages.length === 0
        ? undefined
        : renderHistory(selected.messages, selected.context);
    },
    (effect, threadId) =>
      effect.pipe(
        Effect.catch((error) =>
          Effect.logWarning("GitManager.readThreadContext failed", {
            threadId,
            errorTag: error._tag,
          }).pipe(Effect.as(undefined)),
        ),
      ),
  );

  // Hands the base T3 recorded for a branch to the host, whose own tools may keep it elsewhere.
  // Best-effort: nothing T3 does reads it back from there.
  const shareBranchBase = Effect.fn("GitManager.shareBranchBase")(function* (
    cwd: string,
    branch: string,
  ) {
    const baseBranch = yield* gitCore
      .readBranchBase(cwd, branch)
      .pipe(Effect.orElseSucceed(() => null));
    if (baseBranch === null) return;
    const provider = yield* sourceControlProvider(cwd).pipe(Effect.orElseSucceed(() => null));
    yield* provider?.recordBranchBase?.({ cwd, branch, baseBranch }) ?? Effect.void;
  });

  // Publishing a branch that tracks its base records that base first, even when the push then
  // fails, so the host hears of it after every successful push rather than the first attempt.
  const pushCurrentBranch = Effect.fn("GitManager.pushCurrentBranch")(function* (
    cwd: string,
    branch: string | null,
  ) {
    const result = yield* gitCore.pushCurrentBranch(cwd, branch);
    if (result.status === "pushed" && result.branch) {
      yield* shareBranchBase(cwd, result.branch);
    }
    return result;
  });

  const readWorktreeCreationSettings = serverSettingsService.getSettings.pipe(
    Effect.map((settings) => ({
      worktreeLocationMode: settings.worktreeLocationMode,
      worktreesDirectory: settings.worktreesDirectory,
      fastCheckout: settings.fastWorktreeCheckout,
    })),
    Effect.orElseSucceed(() => ({ worktreeLocationMode: null, worktreesDirectory: "" })),
  );

  const randomUUIDv4 = (cwd: string) =>
    random.uuidV4().pipe(
      Effect.mapError(
        (cause) =>
          new GitManagerError({
            operation: "randomUUIDv4",
            cwd,
            detail: "Failed to generate Git operation identifier.",
            cause,
          }),
      ),
    );

  const createProgressEmitter = (
    input: { cwd: string; action: GitStackedAction },
    options?: GitRunStackedActionOptions,
  ) =>
    (options?.actionId === undefined
      ? randomUUIDv4(input.cwd)
      : Effect.succeed(options.actionId)
    ).pipe(
      Effect.map((actionId) => {
        const reporter = options?.progressReporter;
        const emit = (event: GitActionProgressPayload) =>
          reporter
            ? reporter.publish({
                actionId,
                cwd: input.cwd,
                action: input.action,
                ...event,
              } as GitActionProgressEvent)
            : Effect.void;

        return {
          actionId,
          emit,
        };
      }),
    );

  const canonicalizeExistingPath = (value: string) =>
    fileSystem.realPath(value).pipe(Effect.orElseSucceed(() => value));

  const normalizeStatusCacheKey = canonicalizeExistingPath;

  return {
    sourceControlProvider,
    readRemoteUrl,
    changeRequestTermsFor,
    projectSettingsFor,
    readThreadContext,
    readWorktreeCreationSettings,
    shareBranchBase,
    pushCurrentBranch,
    randomUUIDv4,
    createProgressEmitter,
    canonicalizeExistingPath,
    normalizeStatusCacheKey,
  };
}

export type SettingsAndEnv = ReturnType<typeof makeSettingsAndEnv>;
