import * as ByteSize from "effect/ByteSize";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import {
  type GitActionProgressEvent,
  type GitActionProgressPhase,
  GitManagerError,
  type GitManagerServiceError,
  type GitRunStackedActionInput,
  type GitRunStackedActionResult,
  type ThreadId,
} from "@prismux/core-contracts";
import { resolveAutoFeatureBranchName, sanitizeFeatureBranchName } from "@prismux/core-shared/git";

import * as ServerSettings from "../../serverSettings.ts";
import { sourceControlDefinitions } from "../../sourceControl/sourceControlDefinitions.ts";
import {
  conventionalCommitsTextGenerationPolicy,
  customTextGenerationPolicy,
  repositoryConventionsTextGenerationPolicy,
} from "../../textGeneration/TextGenerationPresets.ts";
import {
  asUserAction,
  formatCommitMessage,
  isCommitAction,
  limitContext,
  parseCustomCommitMessage,
  sanitizeCommitMessage,
  sanitizeProgressText,
  summarizeGitActionResult,
} from "./helpers.ts";
import type { PrLookupContext } from "./prLookupContext.ts";
import type { PullRequestCreation } from "./pullRequestCreation.ts";
import type { SettingsAndEnv } from "./settingsAndEnv.ts";
import type { StatusAndPrLookup } from "./statusAndPrLookup.ts";
import {
  COMMIT_TIMEOUT_MS,
  type CommitAndBranchSuggestion,
  type GitActionProgressEmitter,
  type GitActionProgressPayload,
  type GitActionProgressReporter,
  type GitManagerRuntimeDeps,
  type GitRunStackedActionOptions,
  type PullRequestInfo,
  type ResolvedSourceControlTextGenerationSettings,
  type SourceControlTextGenerationSettings,
} from "./types.ts";

export type StackedActionsDeps = Pick<
  GitManagerRuntimeDeps,
  "gitCore" | "textGeneration" | "providerRegistry" | "fileSystem" | "path" | "threads"
>;

const isGitManagerError = Schema.is(GitManagerError);

export function makeStackedActions(
  deps: StackedActionsDeps,
  env: SettingsAndEnv,
  lookupCtx: PrLookupContext,
  statusLookup: Pick<StatusAndPrLookup, "invalidateStatus">,
  prCreation: PullRequestCreation,
) {
  const { gitCore, textGeneration, providerRegistry, fileSystem, path, threads } = deps;
  const {
    changeRequestTermsFor,
    createProgressEmitter,
    projectSettingsFor,
    pushCurrentBranch,
    readThreadContext,
  } = env;
  const { findOpenPr, resolveBranchHeadContext } = lookupCtx;
  const { invalidateStatus } = statusLookup;
  const { createPrNeedsPush, ensurePrHeadIsNotBase, openPrFromBranch, resolveBaseRangeRef } =
    prCreation;

  const readRepositoryInstructions = Effect.fn("GitManager.readRepositoryInstructions")(
    function* (cwd: string, fileName: string) {
      const root = yield* fileSystem.realPath(cwd);
      const instructionPath = yield* fileSystem.realPath(path.join(root, fileName));
      const relative = path.relative(root, instructionPath);
      if (relative === "" || relative.startsWith("..") || path.isAbsolute(relative)) {
        return "";
      }
      const info = yield* fileSystem.stat(instructionPath);
      if (info.type !== "File" || info.size > ByteSize.bytes(20_000)) {
        return "";
      }
      return (yield* fileSystem.readFileString(instructionPath)).trim();
    },
    Effect.orElseSucceed(() => ""),
  );

  const readRecentCommitSubjects = (cwd: string) =>
    gitCore
      .execute({
        operation: "GitManager.readRecentCommitSubjects",
        cwd,
        args: ["log", "-n", "20", "--no-merges", "--no-show-signature", "--pretty=format:%s"],
      })
      .pipe(
        Effect.map((result) =>
          result.stdout
            .split("\n")
            .map((line) => line.trim())
            .filter((line) => line.length > 0),
        ),
        Effect.orElseSucceed(() => []),
      );

  const requireSourceControlModelSelection = Effect.fn(
    "GitManager.requireSourceControlModelSelection",
  )(function* (
    cwd: string,
    settings: SourceControlTextGenerationSettings,
  ): Effect.fn.Return<ResolvedSourceControlTextGenerationSettings, GitManagerError> {
    if (settings.modelSelection === null) {
      return yield* new GitManagerError({
        operation: "runStackedAction",
        cwd,
        detail:
          "No active session model or default chat model is configured to generate commit/PR text. Choose a default model in Settings → Agents.",
      });
    }
    return {
      modelSelection: settings.modelSelection,
      projectId: settings.projectId,
      style: settings.style,
    };
  });

  const resolveStylePolicy = Effect.fn("GitManager.resolveStylePolicy")(function* (
    cwd: string,
    settings: ResolvedSourceControlTextGenerationSettings,
  ) {
    switch (settings.style.mode) {
      case "conventional_commits":
        return conventionalCommitsTextGenerationPolicy;
      case "custom":
        return customTextGenerationPolicy(
          settings.style.customInstructions
            ? {
                commitInstructions: settings.style.customInstructions,
                changeRequestInstructions: settings.style.customInstructions,
              }
            : {},
        );
      case "repo_conventions": {
        const subjects = yield* readRecentCommitSubjects(cwd);
        const agentInstructions = yield* readRepositoryInstructions(cwd, "AGENTS.md");
        const isClaudeWriter =
          settings.modelSelection.instanceId === "claudeAgent" ||
          (yield* providerRegistry.getProviders).some(
            (provider) =>
              provider.instanceId === settings.modelSelection.instanceId &&
              provider.driver === "claudeAgent",
          );
        const claudeInstructions = isClaudeWriter
          ? yield* readRepositoryInstructions(cwd, "CLAUDE.md")
          : "";
        const examples = [
          ...(subjects.length > 0
            ? [["Recent commit subjects from this repository:", ...subjects].join("\n")]
            : []),
          ...(agentInstructions ? [`Local AGENTS.md:\n${agentInstructions}`] : []),
          // CLAUDE.md is often a symlink or copy of AGENTS.md; skip the duplicate.
          ...(claudeInstructions && claudeInstructions !== agentInstructions
            ? [`Local CLAUDE.md:\n${claudeInstructions}`]
            : []),
        ].join("\n\n");
        if (!examples) {
          return repositoryConventionsTextGenerationPolicy;
        }
        return {
          ...repositoryConventionsTextGenerationPolicy,
          commitInstructions: `${repositoryConventionsTextGenerationPolicy.commitInstructions}\n\n${examples}`,
          changeRequestInstructions: `${repositoryConventionsTextGenerationPolicy.changeRequestInstructions}\n\n${examples}`,
        };
      }
    }
  });

  const resolveCommitAndBranchSuggestion = Effect.fn("resolveCommitAndBranchSuggestion")(
    function* (input: {
      cwd: string;
      branch: string | null;
      commitMessage?: string;
      includeBranch?: boolean;
      filePaths?: readonly string[];
      settings: SourceControlTextGenerationSettings;
    }) {
      const customCommit = parseCustomCommitMessage(input.commitMessage ?? "");
      const context = yield* gitCore.prepareCommitContext(input.cwd, input.filePaths, {
        includePatch: customCommit === null,
      });
      if (!context) {
        return null;
      }

      if (customCommit) {
        return {
          subject: customCommit.subject,
          body: customCommit.body,
          ...(input.includeBranch
            ? { branch: sanitizeFeatureBranchName(customCommit.subject) }
            : {}),
          commitMessage: formatCommitMessage(customCommit.subject, customCommit.body),
        };
      }

      const resolvedSettings = yield* requireSourceControlModelSelection(input.cwd, input.settings);
      const policy = yield* resolveStylePolicy(input.cwd, resolvedSettings);

      const generated = yield* textGeneration
        .generateCommitMessage({
          cwd: input.cwd,
          branch: input.branch,
          stagedSummary: limitContext(context.stagedSummary, 8_000),
          stagedPatch: limitContext(context.stagedPatch, 50_000),
          ...(input.includeBranch ? { includeBranch: true } : {}),
          ...(policy ? { policy } : {}),
          modelSelection: resolvedSettings.modelSelection,
          projectId: resolvedSettings.projectId,
        })
        .pipe(
          Effect.map((result) =>
            sanitizeCommitMessage(result, policy?.kind === "conventional_commits"),
          ),
        );

      return {
        subject: generated.subject,
        body: generated.body,
        ...(generated.branch !== undefined ? { branch: generated.branch } : {}),
        commitMessage: formatCommitMessage(generated.subject, generated.body),
      };
    },
  );

  const runCommitStep = Effect.fn("runCommitStep")(function* (
    settings: SourceControlTextGenerationSettings,
    cwd: string,
    action: "commit" | "commit_push" | "commit_push_pr",
    branch: string | null,
    commitMessage?: string,
    preResolvedSuggestion?: CommitAndBranchSuggestion,
    filePaths?: readonly string[],
    progressReporter?: GitActionProgressReporter,
    actionId?: string,
  ) {
    const emit = (event: GitActionProgressPayload) =>
      progressReporter && actionId
        ? progressReporter.publish({
            actionId,
            cwd,
            action,
            ...event,
          } as GitActionProgressEvent)
        : Effect.void;

    const customCommit = parseCustomCommitMessage(commitMessage ?? "");
    let suggestion: CommitAndBranchSuggestion | null | undefined =
      preResolvedSuggestion ??
      (customCommit && {
        ...customCommit,
        commitMessage: formatCommitMessage(customCommit.subject, customCommit.body),
      });
    if (!suggestion) {
      const needsGeneration = !commitMessage?.trim();
      if (needsGeneration) {
        yield* emit({
          kind: "phase_started",
          phase: "commit",
          label: "Generating commit message...",
        });
      }
      suggestion = yield* resolveCommitAndBranchSuggestion({
        cwd,
        branch,
        ...(commitMessage ? { commitMessage } : {}),
        ...(filePaths ? { filePaths } : {}),
        settings,
      });
    }
    if (!suggestion) {
      return { status: "skipped_no_changes" as const };
    }

    yield* emit({
      kind: "phase_started",
      phase: "commit",
      label: "Committing...",
    });

    let currentHookName: string | null = null;
    const commitProgress =
      progressReporter && actionId
        ? {
            onOutputLine: ({ stream, text }: { stream: "stdout" | "stderr"; text: string }) => {
              const sanitized = sanitizeProgressText(text);
              if (!sanitized) {
                return Effect.void;
              }
              return emit({
                kind: "hook_output",
                hookName: currentHookName,
                stream,
                text: sanitized,
              });
            },
            onHookStarted: (hookName: string) => {
              currentHookName = hookName;
              return emit({
                kind: "hook_started",
                hookName,
              });
            },
            onHookFinished: ({
              hookName,
              exitCode,
              durationMs,
            }: {
              hookName: string;
              exitCode: number | null;
              durationMs: number | null;
            }) => {
              if (currentHookName === hookName) {
                currentHookName = null;
              }
              return emit({
                kind: "hook_finished",
                hookName,
                exitCode,
                durationMs,
              });
            },
          }
        : null;
    const committed = yield* gitCore
      .commit(cwd, suggestion.subject, suggestion.body, {
        timeoutMs: COMMIT_TIMEOUT_MS,
        stage: {
          ...(filePaths ? { filePaths } : {}),
          ...(!preResolvedSuggestion && customCommit ? { unverified: true } : {}),
        },
        ...(commitProgress ? { progress: commitProgress } : {}),
      })
      .pipe(Effect.catchTags({ GitNothingToCommitError: () => Effect.succeed(null) }));
    if (!committed) {
      return { status: "skipped_no_changes" as const };
    }
    const { commitSha } = committed;
    if (currentHookName !== null) {
      yield* emit({
        kind: "hook_finished",
        hookName: currentHookName,
        exitCode: 0,
        durationMs: null,
      });
      currentHookName = null;
    }
    return {
      status: "created" as const,
      commitSha,
      subject: suggestion.subject,
    };
  });

  const runPrStep = (
    settings: SourceControlTextGenerationSettings,
    cwd: string,
    fallbackBranch: string | null,
    threadId: ThreadId | undefined,
    emit: GitActionProgressEmitter,
    pushRemoteRef?: { readonly remoteName: string; readonly upstreamRef: string },
  ) =>
    openPrFromBranch(
      cwd,
      fallbackBranch,
      emit,
      pushRemoteRef,
      undefined,
      false,
      ({ provider, baseBranch, baseRef, headBranch }) =>
        Effect.gen(function* () {
          const terms = sourceControlDefinitions.get(provider.kind).changeRequest;
          yield* emit({
            kind: "phase_started",
            phase: "pr",
            label: `Generating ${terms.shortLabel} content...`,
          });
          const resolvedSettings = yield* requireSourceControlModelSelection(cwd, settings);
          const baseRangeRef = yield* resolveBaseRangeRef(cwd, baseRef);
          const rangeContext = yield* gitCore.readRangeContext(cwd, baseRangeRef);
          const policy = yield* resolveStylePolicy(cwd, resolvedSettings);
          const changeRequestTemplate =
            resolvedSettings.style.followChangeRequestTemplates &&
            provider.readChangeRequestTemplate
              ? Option.getOrUndefined(
                  yield* provider.readChangeRequestTemplate({ cwd, treeish: baseRangeRef }),
                )
              : undefined;
          const threadContext = yield* readThreadContext(threadId);

          return yield* textGeneration.generatePrContent({
            cwd,
            baseBranch,
            headBranch,
            commitSummary: limitContext(rangeContext.commitSummary, 20_000),
            diffSummary: limitContext(rangeContext.diffSummary, 20_000),
            diffPatch: limitContext(rangeContext.diffPatch, 60_000),
            ...(changeRequestTemplate ? { changeRequestTemplate } : {}),
            ...(threadContext ? { threadContext } : {}),
            ...(policy ? { policy } : {}),
            modelSelection: resolvedSettings.modelSelection,
            projectId: resolvedSettings.projectId,
          });
        }),
    );

  const runFeatureBranchStep = Effect.fn("runFeatureBranchStep")(function* (
    settings: SourceControlTextGenerationSettings,
    cwd: string,
    branch: string | null,
    commitMessage?: string,
    filePaths?: readonly string[],
  ) {
    const suggestion = yield* resolveCommitAndBranchSuggestion({
      cwd,
      branch,
      ...(commitMessage ? { commitMessage } : {}),
      ...(filePaths ? { filePaths } : {}),
      includeBranch: true,
      settings,
    });
    if (!suggestion) {
      return yield* new GitManagerError({
        operation: "runFeatureBranchStep",
        cwd,
        detail: "Cannot create a feature branch because there are no changes to commit.",
      });
    }

    const preferredBranch = suggestion.branch ?? sanitizeFeatureBranchName(suggestion.subject);
    const existingBranchNames = yield* gitCore.listLocalBranchNames(cwd);
    const resolvedBranch = resolveAutoFeatureBranchName(existingBranchNames, preferredBranch);

    yield* gitCore.createRef({ cwd, refName: resolvedBranch });
    yield* Effect.scoped(gitCore.switchRef({ cwd, refName: resolvedBranch }));

    return {
      branchStep: { status: "created" as const, name: resolvedBranch },
      resolvedCommitMessage: suggestion.commitMessage,
      resolvedCommitSuggestion: suggestion,
    };
  });

  const buildCompletionToast = Effect.fn("buildCompletionToast")(function* (
    cwd: string,
    result: Pick<GitRunStackedActionResult, "action" | "branch" | "commit" | "push" | "pr">,
  ) {
    const terms = yield* changeRequestTermsFor(cwd);
    const summary = summarizeGitActionResult(result, terms);
    let latestOpenPr: PullRequestInfo | null = null;
    let currentBranchIsDefault = false;
    let finalBranchContext: {
      branch: string;
      upstreamRef: string | null;
      hasUpstream: boolean;
    } | null = null;

    const finalStatus =
      result.action === "commit"
        ? null
        : yield* gitCore
            .statusDetailsRemote(cwd, { refreshUpstream: false, includeAheadOfDefault: false })
            .pipe(Effect.orElseSucceed(() => null));
    if (finalStatus?.branch) {
      finalBranchContext = {
        branch: finalStatus.branch,
        upstreamRef: finalStatus.upstreamRef,
        hasUpstream: finalStatus.hasUpstream,
      };
      currentBranchIsDefault = finalStatus.isDefaultBranch;
    }

    const explicitResultPr =
      (result.pr.status === "created" || result.pr.status === "opened_existing") && result.pr.url
        ? {
            url: result.pr.url,
            state: "open" as const,
          }
        : null;
    const shouldLookupExistingOpenPr =
      (result.action === "commit_push" || result.action === "push") &&
      result.push.status === "pushed" &&
      result.branch.status !== "created" &&
      !currentBranchIsDefault &&
      explicitResultPr === null &&
      finalBranchContext?.hasUpstream === true;

    if (shouldLookupExistingOpenPr && finalBranchContext) {
      latestOpenPr = yield* resolveBranchHeadContext(cwd, {
        branch: finalBranchContext.branch,
        upstreamRef: finalBranchContext.upstreamRef,
      }).pipe(
        Effect.flatMap((headContext) => findOpenPr(cwd, headContext)),
        Effect.orElseSucceed(() => null),
      );
    }

    const openPr = latestOpenPr ?? explicitResultPr;

    const cta =
      result.action === "commit" && result.commit.status === "created"
        ? {
            kind: "run_action" as const,
            label: "Push",
            action: { kind: "push" as const },
          }
        : (result.action === "push" ||
              result.action === "create_pr" ||
              result.action === "commit_push" ||
              result.action === "commit_push_pr") &&
            openPr?.url &&
            (!currentBranchIsDefault ||
              result.pr.status === "created" ||
              result.pr.status === "opened_existing")
          ? {
              kind: "open_pr" as const,
              label: `View ${terms.shortLabel}`,
              url: openPr.url,
            }
          : (result.action === "push" || result.action === "commit_push") &&
              result.push.status === "pushed" &&
              finalStatus !== null &&
              !currentBranchIsDefault
            ? {
                kind: "run_action" as const,
                label: `Create ${terms.shortLabel}`,
                action: { kind: "create_pr" as const },
              }
            : {
                kind: "none" as const,
              };

    return {
      ...summary,
      cta,
    };
  });

  const runStackedAction = Effect.fn("runStackedAction")(function* (
    input: GitRunStackedActionInput,
    options?: GitRunStackedActionOptions,
  ): Effect.fn.Return<GitRunStackedActionResult, GitManagerServiceError> {
    const progress = yield* createProgressEmitter(input, options);
    const currentPhase = yield* Ref.make<Option.Option<GitActionProgressPhase>>(Option.none());

    const runAction = Effect.fn("runStackedAction.runAction")(function* (): Effect.fn.Return<
      GitRunStackedActionResult,
      GitManagerServiceError
    > {
      const initialStatus = yield* gitCore.statusDetails(input.cwd);
      const wantsCommit = isCommitAction(input.action);
      const wantsPush =
        input.action === "push" ||
        input.action === "commit_push" ||
        input.action === "commit_push_pr" ||
        (input.action === "create_pr" &&
          (!initialStatus.hasUpstream || (yield* createPrNeedsPush(input.cwd, initialStatus))));
      const wantsPr = input.action === "create_pr" || input.action === "commit_push_pr";

      if (input.featureBranch && !wantsCommit) {
        return yield* new GitManagerError({
          operation: "runStackedAction",
          cwd: input.cwd,
          detail: "Feature-branch checkout is only supported for commit actions.",
        });
      }
      const phases: GitActionProgressPhase[] = [
        ...(input.featureBranch ? (["branch"] as const) : []),
        ...(wantsCommit ? (["commit"] as const) : []),
        ...(wantsPush ? (["push"] as const) : []),
        ...(wantsPr ? (["pr"] as const) : []),
      ];

      yield* progress.emit({
        kind: "action_started",
        phases,
      });

      if (!input.featureBranch && wantsPush && !initialStatus.branch) {
        return yield* new GitManagerError({
          operation: "runStackedAction",
          cwd: input.cwd,
          detail: "Cannot push from detached HEAD.",
        });
      }
      if (!input.featureBranch && wantsPr && !initialStatus.branch) {
        return yield* new GitManagerError({
          operation: "runStackedAction",
          cwd: input.cwd,
          detail: "Cannot create a pull request from detached HEAD.",
        });
      }

      let branchStep: { status: "created" | "skipped_not_requested"; name?: string };
      let commitMessageForStep = input.commitMessage;
      let preResolvedCommitSuggestion: CommitAndBranchSuggestion | undefined = undefined;

      const textGenerationSettings = yield* Effect.gen(function* () {
        const { settings, projectId } = yield* projectSettingsFor(input);
        const threadModelSelection =
          input.threadId === undefined
            ? null
            : yield* threads.getThreadShell(input.threadId).pipe(
                Effect.map((thread) => thread?.modelSelection ?? null),
                Effect.orElseSucceed(() => null),
              );
        const providers =
          threadModelSelection === null && input.modelSelection === undefined
            ? yield* providerRegistry.getProviders
            : undefined;
        // Git 提交信息与 PR 标题/描述统一交由当前会话模型处理，不再回退至独立文本生成模型。
        // modelSelection 可为 null（如纯 push 或手写 commitMessage 时不阻断），仅在实际需要 AI 生成时校验。
        const modelSelection = ServerSettings.resolveSourceControlWriterModelSelection(
          settings,
          providers,
          projectId,
          {
            threadModelSelection: threadModelSelection ?? input.modelSelection ?? null,
          },
        );
        return {
          modelSelection,
          projectId,
          style: settings.sourceControlWritingStyle,
        };
      }).pipe(
        Effect.mapError((cause) =>
          isGitManagerError(cause)
            ? cause
            : new GitManagerError({
                operation: "runStackedAction",
                cwd: input.cwd,
                detail: "Failed to resolve session model settings.",
                cause,
              }),
        ),
      );

      if (input.featureBranch) {
        yield* Ref.set(currentPhase, Option.some("branch"));
        yield* progress.emit({
          kind: "phase_started",
          phase: "branch",
          label: "Preparing feature branch...",
        });
        const result = yield* runFeatureBranchStep(
          textGenerationSettings,
          input.cwd,
          initialStatus.branch,
          input.commitMessage,
          input.filePaths,
        );
        branchStep = result.branchStep;
        commitMessageForStep = result.resolvedCommitMessage;
        preResolvedCommitSuggestion = result.resolvedCommitSuggestion;
      } else {
        branchStep = { status: "skipped_not_requested" as const };
      }

      const currentBranch = branchStep.name ?? initialStatus.branch;
      const commitAction = isCommitAction(input.action) ? input.action : null;
      const changeRequestTerms = wantsPr ? yield* changeRequestTermsFor(input.cwd) : null;
      // A stale or missing origin/HEAD hides the default branch from status, so check here
      // before anything is committed or pushed to it.
      if (changeRequestTerms && !input.featureBranch && initialStatus.branch) {
        yield* ensurePrHeadIsNotBase(
          input.cwd,
          { ...initialStatus, branch: initialStatus.branch },
          changeRequestTerms.shortLabelWithArticle,
        );
      }

      const commit = commitAction
        ? yield* Ref.set(currentPhase, Option.some("commit")).pipe(
            Effect.flatMap(() =>
              runCommitStep(
                textGenerationSettings,
                input.cwd,
                commitAction,
                currentBranch,
                commitMessageForStep,
                preResolvedCommitSuggestion,
                input.filePaths,
                options?.progressReporter,
                progress.actionId,
              ),
            ),
          )
        : { status: "skipped_not_requested" as const };

      const push = wantsPush
        ? yield* progress
            .emit({
              kind: "phase_started",
              phase: "push",
              label: "Pushing...",
            })
            .pipe(
              Effect.tap(() => Ref.set(currentPhase, Option.some("push"))),
              Effect.flatMap(() => pushCurrentBranch(input.cwd, currentBranch)),
            )
        : { status: "skipped_not_requested" as const };

      const pr = wantsPr
        ? yield* progress
            .emit({
              kind: "phase_started",
              phase: "pr",
              label: `Preparing ${changeRequestTerms?.shortLabel ?? "PR"}...`,
            })
            .pipe(
              Effect.tap(() => Ref.set(currentPhase, Option.some("pr"))),
              Effect.flatMap(() =>
                runPrStep(
                  textGenerationSettings,
                  input.cwd,
                  currentBranch,
                  input.threadId,
                  progress.emit,
                  "pushRemote" in push && push.pushRemote && push.upstreamBranch
                    ? { remoteName: push.pushRemote, upstreamRef: push.upstreamBranch }
                    : undefined,
                ),
              ),
            )
        : { status: "skipped_not_requested" as const };

      const toast = yield* buildCompletionToast(input.cwd, {
        action: input.action,
        branch: branchStep,
        commit,
        push,
        pr,
      });

      const result = {
        action: input.action,
        branch: branchStep,
        commit,
        push,
        pr,
        toast,
      };
      yield* progress.emit({
        kind: "action_finished",
        result,
      });
      return result;
    });

    return yield* runAction().pipe(
      Effect.ensuring(invalidateStatus(input.cwd)),
      Effect.tapError((error) =>
        Effect.flatMap(Ref.get(currentPhase), (phase) =>
          progress.emit({
            kind: "action_failed",
            phase: Option.getOrNull(phase),
            message: error.message,
          }),
        ),
      ),
    );
  }, asUserAction);

  return {
    runStackedAction,
  };
}

export type StackedActions = ReturnType<typeof makeStackedActions>;
