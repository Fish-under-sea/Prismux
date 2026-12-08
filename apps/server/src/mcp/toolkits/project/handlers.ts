import {
  CommandId,
  MessageId,
  ThreadId,
  OrchestratorMcpFailure,
  type OrchestrationV2ThreadLaunchWorkspaceStrategy,
  ProjectId,
  ProviderDriverKind,
  type TaskFolderError,
  type Project as ProjectRecord,
  type ServerProvider,
  SourceControlCloneRepositoryInput,
  LEGACY_T3_PROJECT_FILE_NAME,
  PRISMUX_PROJECT_FILE_NAME,
} from "@prismux/core-contracts";
import * as Digest from "effect/crypto/Digest";
import * as Effect from "effect/Effect";
import * as Hex from "effect/encoding/Hex";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { OrchestratorRuntimeModeAboveCeilingError } from "../../../orchestration-v2/Orchestrator.ts";
import { outputRequestProblem } from "../../../orchestration-v2/runOutput.ts";
import * as ThreadLaunch from "../../../orchestration-v2/ThreadLaunchService.ts";
import * as ThreadMessageIntake from "../../../orchestration-v2/ThreadMessageIntake.ts";
import * as Claims from "../../../orchestration-v2/AttachmentClaims.ts";
import * as Project from "../../../project/ProjectService.ts";
import * as ProjectCloneTracker from "../../../project/ProjectCloneTracker.ts";
import { mutateProjectWithClone } from "../../../project/ProjectMutation.ts";
import * as ManagedProjectFolders from "../../../project/ManagedProjectFolders.ts";
import * as Repositories from "../../../sourceControl/SourceControlRepositoryService.ts";
import * as GitVcsDriver from "../../../vcs/GitVcsDriver.ts";
import * as ServerSettings from "../../../serverSettings.ts";
import * as ProviderRegistry from "../../../provider/ProviderRegistry.ts";
import * as DateTime from "effect/DateTime";
import { resolveNewThreadModelSelection } from "@prismux/core-shared/usageLimits";
import {
  resolveProjectFileBackedSetting,
  resolveProjectSettings,
} from "@prismux/core-shared/projectSettings";
import { resolveProjectScripts } from "@prismux/core-shared/projectScripts";
import { parsePrismuxProjectFile } from "@prismux/core-shared/prismuxProjectFile";
import { resolveRuntimeMode } from "../../delegatedTaskModes.ts";
import {
  canonicalizeProviderAlias,
  DelegationSubscriptionGuardConfig,
  evaluateDelegationSubscriptionGuard,
  isAntigravityTargetProvider,
  type DelegationGuardTargetProvider,
} from "../../DelegationSubscriptionGuard.ts";

const decodeCloneRepositoryInput = Schema.decodeUnknownEffect(SourceControlCloneRepositoryInput);
import * as ThreadManagement from "../../../orchestration-v2/ThreadManagementService.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import * as OrchestrationMcp from "../../OrchestratorMcpService.ts";
import { newCommandId, readCaller, resolveProjectId, unavailable } from "../../threadAccess.ts";
import { ProjectToolkit } from "./tools.ts";
import * as ChiefCompletionBridge from "../../../chief/ChiefCompletionBridge.ts";
import { isChiefWorkspacePath } from "../../../chief/chiefWorkspace.ts";

const isAboveCeilingError = Schema.is(OrchestratorRuntimeModeAboveCeilingError);

function projectFailure(error: Project.ProjectServiceError) {
  if (error._tag === "ProjectOperationError") return unavailable();
  const message =
    error._tag === "ProjectInvalidError"
      ? error.detail
      : error._tag === "ProjectNotFoundError"
        ? "The project was not found."
        : error._tag === "ProjectConflictError"
          ? "The workspace is already registered to a project."
          : "The project is not empty; force=true is required to delete it.";
  return new OrchestratorMcpFailure({ code: "invalid_request", message });
}

function worktreeCheckHint(
  error:
    | ThreadLaunch.ThreadLaunchBaseRefError
    | ThreadLaunch.ThreadLaunchBranchExistsError
    | ThreadLaunch.ThreadLaunchBranchConflictError
    | ThreadLaunch.ThreadLaunchNotRepositoryError
    | TaskFolderError,
  strategy: { readonly startFromOrigin?: boolean | undefined },
) {
  if (error._tag === "TaskFolderError")
    return "Pass `repositories` paths from the project's tracked Git folders.";
  if (error._tag === "ThreadLaunchNotRepositoryError")
    return `Use workspaceStrategy: {type: "root"}, or pass the projectId of a Git repository.`;
  if (error._tag === "ThreadLaunchBranchExistsError")
    return "Pass a branch name that does not exist yet, or omit branch to get a generated name.";
  if (error._tag === "ThreadLaunchBranchConflictError") {
    const sibling = error.branch.replaceAll("/", "-");
    return `Use a name that does not nest under or contain an existing branch${
      sibling === error.branch ? "" : `, such as "${sibling}"`
    }.`;
  }
  return `Pass a branch, tag, or commit that exists there${
    strategy.startFromOrigin === true
      ? "; no remote of the project has it either."
      : ", or set startFromOrigin:true if it exists only on a remote."
  }`;
}

/** Require project worktrees so launches cannot target arbitrary host directories. */
const assertProjectWorktree = Effect.fn("mcp.assertProjectWorktree")(function* (
  workspaceRoot: string,
  worktreePath: string,
) {
  const git = yield* GitVcsDriver.GitVcsDriver;
  const fileSystem = yield* FileSystem.FileSystem;
  const real = (path: string) => fileSystem.realPath(path).pipe(Effect.orElseSucceed(() => path));
  const worktrees = yield* git.listWorktreePaths(workspaceRoot).pipe(
    Effect.flatMap((paths) => Effect.forEach(paths, real)),
    Effect.orElseSucceed((): ReadonlyArray<string> => []),
  );
  if (!worktrees.includes(yield* real(worktreePath)))
    return yield* new OrchestratorMcpFailure({
      code: "invalid_request",
      message:
        "worktreePath must be one of the project's git worktrees. prismux_worktree_list shows them.",
    });
});

/** The composer falls back to the project's prismux.json (or legacy t3.json read-only) when no setting picks the mode. */
const projectFileThreadEnvMode = Effect.fn("mcp.projectFileThreadEnvMode")(function* (
  workspaceRoot: string,
) {
  const fileSystem = yield* FileSystem.FileSystem;
  let contents = yield* fileSystem
    .readFileString(`${workspaceRoot}/${PRISMUX_PROJECT_FILE_NAME}`)
    .pipe(Effect.orElseSucceed(() => null));
  if (contents === null) {
    contents = yield* fileSystem
      .readFileString(`${workspaceRoot}/${LEGACY_T3_PROJECT_FILE_NAME}`)
      .pipe(Effect.orElseSucceed(() => null));
    if (contents !== null) {
      yield* Effect.logWarning(
        `Loaded legacy ${LEGACY_T3_PROJECT_FILE_NAME} read-only; migrate this file to ${PRISMUX_PROJECT_FILE_NAME}.`,
      ).pipe(Effect.annotateLogs({ workspaceRoot, migrationFallback: "read-only" }));
    }
  }
  return resolveProjectFileBackedSetting(
    "defaultThreadEnvMode",
    null,
    contents === null ? null : parsePrismuxProjectFile(contents),
  ).value;
});

// Anchored to the fatal line: other diagnostics, such as a dubious-ownership refusal, quote the path.
const NON_REPOSITORY_FATAL =
  /^fatal: (?:not a git repository|gitfile does not point to a valid repository)/im;

/** Branches from the checkout's current branch, as the composer does; a checkout with no commit or a detached HEAD stays shared. */
const defaultWorktreeStrategy = Effect.fn("mcp.defaultWorktreeStrategy")(function* (
  workspaceRoot: string,
): Effect.fn.Return<
  OrchestrationV2ThreadLaunchWorkspaceStrategy | undefined,
  OrchestratorMcpFailure,
  GitVcsDriver.GitVcsDriver
> {
  const git = yield* GitVcsDriver.GitVcsDriver;
  const unreadable = new OrchestratorMcpFailure({
    code: "orchestration_error",
    message:
      "Could not read the project's current branch for the new worktree. No thread was created. Retry, or pass workspaceStrategy.",
  });
  const commit = yield* git
    .execute({
      operation: "mcp.defaultWorktreeStrategy",
      cwd: workspaceRoot,
      // Not peeled: a branch whose tip object is missing still resolves, so only an unborn HEAD exits 1.
      args: ["rev-parse", "--verify", "--quiet", "HEAD"],
      allowNonZeroExit: true,
      timeoutMs: 5_000,
    })
    .pipe(Effect.orElseSucceed(() => null));
  // Only Git saying "no commit yet" (exit 1) or "not a repository" keeps the launch shared.
  if (commit?.exitCode === 1 || (commit !== null && NON_REPOSITORY_FATAL.test(commit.stderr)))
    return undefined;
  if (commit?.exitCode !== 0) return yield* unreadable;
  // symbolic-ref skips the index, so a held index lock cannot drop the launch into the shared checkout.
  const head = yield* git
    .execute({
      operation: "mcp.defaultWorktreeStrategy",
      cwd: workspaceRoot,
      args: ["symbolic-ref", "--quiet", "--short", "HEAD"],
      allowNonZeroExit: true,
      timeoutMs: 5_000,
    })
    .pipe(Effect.orElseSucceed(() => null));
  if (head?.exitCode === 1) return undefined;
  const branch = head?.exitCode === 0 ? head.stdout.trim() : "";
  if (branch.length === 0) return yield* unreadable;
  return { type: "worktree" as const, baseRef: branch };
});

/** A fixed-length id, so a long key fits in the scratch folder name derived from it. */
const launchCommandId = Effect.fn("mcp.launchCommandId")(function* (
  namespace: string,
  key: string,
) {
  const crypto = yield* Digest.Digest;
  // @effect-diagnostics-next-line globalJsonInEffect:off - a JSON pair keeps the caller apart from the key.
  const bytes = new TextEncoder().encode(JSON.stringify([namespace, key]));
  const digest = yield* crypto.digest(Digest.sha256, bytes).pipe(Effect.mapError(unavailable));
  return CommandId.make(`mcp:launch:${Hex.encode(digest)}`);
});

const access = Effect.gen(function* () {
  yield* readCaller();
  return yield* Project.ProjectService;
});

/** Settings, not the project record, hold the default model and actions that new threads use. */
const withSavedProjectSettings = Effect.gen(function* () {
  const settings = yield* ServerSettings.ServerSettingsService.pipe(
    Effect.flatMap((service) => service.getSettings),
    Effect.mapError(unavailable),
  );
  return (project: ProjectRecord) => {
    const resolved = resolveProjectSettings(settings, project.id, project);
    return {
      ...project,
      defaultModelSelection:
        resolved.sources.defaultModelSelection === "project"
          ? resolved.settings.defaultModelSelection
          : null,
      scripts: resolveProjectScripts(settings, project),
    };
  };
});

// The project is already committed, so a failed Settings read must not report the create as failed.
const withSavedProjectSettingsAfterCreate = withSavedProjectSettings.pipe(
  Effect.orElseSucceed(() => (project: ProjectRecord) => project),
);

export const layer = McpToolAccess.toLayer(ProjectToolkit, {
  prismux_thread_launch: McpToolAccess.startsThreads(
    (input) => input,
    (input, { runtimeMode, interactionMode, linkOrigin }) =>
      Effect.gen(function* () {
        const scope = yield* McpInvocationContext.McpInvocationContext;
        const context = yield* readCaller();
        const { caller } = context;
        // A retry with the same key replays the first launch: the ids derive
        // from the caller and the key, and the launch service replays a
        // command it already accepted.
        const commandId =
          input.clientRequestId === undefined
            ? yield* newCommandId()
            : yield* launchCommandId(scope.requestNamespace, input.clientRequestId);
        const threadId = ThreadId.make(commandId);
        const messageId = MessageId.make(commandId);
        const attachments = input.attachments ?? [];
        if (input.generateTitle === true && !input.message?.trim() && attachments.length === 0)
          return yield* new OrchestratorMcpFailure({
            code: "invalid_request",
            message: "Title generation requires a message or attachments. No thread was created.",
          });
        const schemaProblem =
          input.outputSchema === undefined
            ? null
            : outputRequestProblem(input.outputSchema, {
                text: input.message ?? "",
                attachments: input.attachments,
              });
        if (schemaProblem !== null || (input.outputSchema !== undefined && !input.message))
          return yield* new OrchestratorMcpFailure({
            code: "invalid_request",
            message: schemaProblem ?? "outputSchema needs a message that asks for the result.",
          });
        if (attachments.some((attachment) => !Claims.attachmentIsPendingUpload(attachment)))
          return yield* new OrchestratorMcpFailure({
            code: "invalid_request",
            message: "A new thread accepts only pending attachment uploads.",
          });
        if (
          input.scratch === true &&
          (input.projectId !== undefined || input.workspaceStrategy !== undefined)
        )
          return yield* new OrchestratorMcpFailure({
            code: "invalid_request",
            message:
              "scratch:true picks its own project and folder; omit projectId and workspaceStrategy.",
          });
        const projectId =
          input.scratch === true
            ? (yield* ManagedProjectFolders.ManagedProjectFolders.pipe(
                Effect.flatMap((folders) => folders.ensureScratchProject),
                Effect.mapError(
                  (error) =>
                    new OrchestratorMcpFailure({
                      code: "orchestration_error",
                      message: error.message,
                    }),
                ),
              )).projectId
            : yield* resolveProjectId(context, input.projectId);
        // A retry of an accepted launch replays it: it keeps the model it started
        // with and skips the checks only a new launch needs, which the project
        // may no longer pass, such as a base branch deleted since.
        const launched =
          input.clientRequestId === undefined
            ? null
            : yield* context.threads.getThreadShell(threadId).pipe(Effect.mapError(unavailable));
        const launchedModel =
          launched === null || launched.deletedAt !== null ? undefined : launched.modelSelection;
        const replaying = launchedModel !== undefined;
        if (launched !== null && replaying && launched.projectId !== projectId)
          return yield* new OrchestratorMcpFailure({
            code: "invalid_request",
            message: "A launch retry must use the original project.",
          });
        const project =
          replaying && input.workspaceStrategy?.type !== "existing_worktree"
            ? undefined
            : yield* Project.ProjectService.pipe(
                Effect.flatMap((projects) => projects.getById(projectId)),
                Effect.mapError(unavailable),
                Effect.flatMap(
                  Option.match({
                    onNone: () =>
                      Effect.fail(
                        new OrchestratorMcpFailure({
                          code: "invalid_request",
                          message: "The project was not found.",
                        }),
                      ),
                    onSome: Effect.succeed,
                  }),
                ),
              );
        if (project !== undefined && input.workspaceStrategy?.type === "existing_worktree")
          yield* assertProjectWorktree(project.workspaceRoot, input.workspaceStrategy.worktreePath);
        if (!replaying && input.modelSelection !== undefined) {
          const { instanceId, model } = input.modelSelection;
          const registry = yield* ProviderRegistry.ProviderRegistry;
          // The thread runs in this folder, whose own provider config can add models.
          const cwd =
            input.workspaceStrategy?.type === "existing_worktree"
              ? input.workspaceStrategy.worktreePath
              : project?.workspaceRoot;
          const requireModel = (
            providers: ReadonlyArray<ServerProvider>,
          ): Effect.Effect<void, OrchestratorMcpFailure> => {
            const provider = OrchestrationMcp.withWorkspaceModels(providers, cwd).find(
              (candidate) => candidate.instanceId === instanceId,
            );
            return provider === undefined
              ? Effect.void
              : OrchestrationMcp.requireAdvertisedModel(provider, model);
          };
          const checked = requireModel(yield* registry.getProviders);
          yield* cwd === undefined
            ? checked
            : checked.pipe(
                Effect.catchIf(
                  (error) => error.code === "model_unavailable",
                  () =>
                    Project.ProjectService.pipe(
                      Effect.flatMap((projects) => projects.workspaceScanDirectory(cwd)),
                      Effect.flatMap((scanCwd) =>
                        registry.refreshWorkspaceSnapshot({ instanceId, cwd, scanCwd }),
                      ),
                      Effect.flatMap(requireModel),
                    ),
                ),
              );
        }
        const projectSettings =
          replaying || project === undefined
            ? undefined
            : yield* ServerSettings.ServerSettingsService.pipe(
                Effect.flatMap((settings) => settings.getSettings),
                Effect.mapError(unavailable),
                Effect.map(
                  (settings) => resolveProjectSettings(settings, projectId, project).settings,
                ),
              );
        // An outside caller that names no workspace follows the new-threads-in-a-worktree
        // default, as the composer does.
        const requestedStrategy =
          input.workspaceStrategy === undefined &&
          caller === undefined &&
          project !== undefined &&
          projectSettings !== undefined &&
          (projectSettings.defaultThreadEnvMode ??
            (yield* projectFileThreadEnvMode(project.workspaceRoot))) === "worktree"
            ? yield* defaultWorktreeStrategy(project.workspaceRoot)
            : input.workspaceStrategy;
        // An omitted startFromOrigin follows the new-worktree setting, as the composer and
        // prismux_worktree_handoff do. Otherwise a stale local branch silently becomes the base.
        const strategy =
          projectSettings !== undefined &&
          requestedStrategy?.type === "worktree" &&
          requestedStrategy.startFromOrigin === undefined
            ? {
                ...requestedStrategy,
                startFromOrigin: projectSettings.newWorktreesStartFromOrigin,
              }
            : requestedStrategy;
        // Reject unresolved base refs and blocked branch names before accepting a launch; worktree provisioning happens later.
        if (!replaying && strategy?.type === "worktree")
          yield* ThreadLaunch.ThreadLaunchService.pipe(
            Effect.flatMap((launches) =>
              launches.checkWorktreeBase({ projectId, workspaceStrategy: strategy }),
            ),
            Effect.mapError(
              (error) =>
                new OrchestratorMcpFailure({
                  code: "invalid_request",
                  message: `${error.message} No thread was created. ${worktreeCheckHint(error, strategy)}`,
                }),
            ),
          );
        // A caller outside a thread has nothing to inherit, so it starts with the
        // project's effective defaults, as the composer does. Its mode stays
        // within the ceiling it was approved with.
        const projectDefaults = caller === undefined ? projectSettings : undefined;
        const modelSelection =
          input.modelSelection ??
          launchedModel ??
          caller?.modelSelection ??
          (projectDefaults
            ? resolveNewThreadModelSelection({
                defaultSelection: projectDefaults.defaultModelSelection,
                fallbackSelection: projectDefaults.fallbackModelSelection,
                providers: yield* ProviderRegistry.ProviderRegistry.pipe(
                  Effect.flatMap((registry) => registry.getProviders),
                ),
                settings: projectDefaults,
                projectId,
                now: DateTime.toEpochMillis(yield* DateTime.now),
              }).selection
            : null) ??
          undefined;
        if (modelSelection === undefined)
          return yield* new OrchestratorMcpFailure({
            code: "invalid_request",
            message:
              "Pass modelSelection: the project has no default model. orchestrator_capabilities lists providers and models.",
          });
        let startedRuntimeMode =
          projectDefaults !== undefined && input.runtimeMode === undefined
            ? yield* resolveRuntimeMode(runtimeMode, projectDefaults.defaultRuntimeMode).pipe(
                Effect.orElseSucceed(() => runtimeMode),
              )
            : runtimeMode;
        if (!replaying) {
          const providers = yield* (yield* ProviderRegistry.ProviderRegistry).getProviders;
          const matchedProvider = providers.find(
            (provider) => provider.instanceId === modelSelection.instanceId,
          );
          if (scope.thread !== undefined || scope.client !== undefined) {
            const guardConfig = yield* DelegationSubscriptionGuardConfig;
            const rawSettings = yield* ServerSettings.ServerSettingsService.pipe(
              Effect.flatMap((service) => service.getSettings),
              Effect.orElseSucceed(() => undefined),
            );
            const instanceConfig = rawSettings?.providerInstances?.[modelSelection.instanceId];
            const targetProvider: DelegationGuardTargetProvider = matchedProvider ?? {
              instanceId: modelSelection.instanceId,
              driver: ProviderDriverKind.make(
                canonicalizeProviderAlias(modelSelection.instanceId) === "antigravity"
                  ? "acpRegistry"
                  : String(modelSelection.instanceId),
              ),
              displayName: String(modelSelection.instanceId),
              auth: { status: "authenticated" },
            };
            const launchCwd =
              strategy?.type === "existing_worktree"
                ? strategy.worktreePath
                : project?.workspaceRoot;
            let userMessageId: MessageId | undefined;
            let scheduledTaskId: string | undefined;
            if (
              caller !== undefined &&
              isAntigravityTargetProvider(targetProvider, instanceConfig)
            ) {
              const callerRuns = yield* context.threads
                .getThreadRecords(caller.id, ["runs"])
                .pipe(Effect.orElseSucceed(() => undefined));
              const activeRun =
                callerRuns === undefined ? undefined : ThreadManagement.latestActiveRun(callerRuns);
              userMessageId = activeRun?.userMessageId;
              if (
                userMessageId !== undefined &&
                !String(userMessageId).startsWith("scheduled-task-message:")
              ) {
                const msgRecords = yield* context.threads
                  .getThreadRecords(caller.id, ["messages"], { messageIds: [userMessageId] })
                  .pipe(Effect.orElseSucceed(() => ({ messages: [] })));
                const originMsg = msgRecords.messages.find(
                  (candidate) => candidate.id === userMessageId,
                );
                if (originMsg?.scheduledTaskId !== undefined) {
                  scheduledTaskId = originMsg.scheduledTaskId;
                }
              }
            }
            const decision = evaluateDelegationSubscriptionGuard({
              provider: targetProvider,
              instanceConfig,
              workspacePath: launchCwd,
              targetModel: modelSelection.model,
              caller: {
                createdBy: caller?.createdBy,
                creationSource: caller?.creationSource,
                threadTags: caller?.tags,
                userMessageId,
                scheduledTaskId,
                requestNamespace: scope.requestNamespace,
                clientLabel: scope.client?.label,
              },
              config: guardConfig,
            });
            if (!decision.allowed) {
              return yield* new OrchestratorMcpFailure({
                code: decision.code,
                message: decision.message,
                reasonCode: decision.reasonCode,
                settingsRoute: decision.settingsRoute,
                providerId: decision.providerId,
              });
            }
          }
          startedRuntimeMode = yield* resolveRuntimeMode(startedRuntimeMode, input.runtimeMode, {
            modelSelection,
            supportedRuntimeModes: matchedProvider?.supportedRuntimeModes,
          });
        }
        const result = yield* ThreadMessageIntake.launchThread({
          commandId,
          threadId,
          projectId,
          ...(input.workspaceId === undefined ? {} : { workspaceId: input.workspaceId }),
          title: input.title,
          ...(input.generateTitle === undefined ? {} : { generateTitle: input.generateTitle }),
          ...(input.generateTitle === true ? {} : { titleRenamed: true }),
          modelSelection,
          runtimeMode: startedRuntimeMode,
          interactionMode,
          workspaceStrategy: strategy ?? { type: "root" },
          ...(input.message === undefined && attachments.length === 0
            ? {}
            : {
                initialMessage: {
                  messageId,
                  ...(caller === undefined ? {} : { senderThreadId: caller.id }),
                  text: input.message ?? "",
                  attachments,
                  ...(input.outputSchema === undefined ? {} : { outputSchema: input.outputSchema }),
                },
              }),
          createdBy: "agent",
          creationSource: "mcp",
          ...(linkOrigin === undefined ? {} : { linkOrigin }),
          // Kept only alongside linkOrigin: thread.create drops it otherwise.
          ...(input.delegatedFrom === undefined ? {} : { delegatedFrom: input.delegatedFrom }),
        }).pipe(
          Effect.mapError((error) => {
            if (error._tag === "AttachmentClaimError") {
              return new OrchestratorMcpFailure({
                code: "orchestration_error",
                message: error.message,
              });
            }
            if (error._tag === "ThreadManagementProviderInstanceDisabledError") {
              return new OrchestratorMcpFailure({
                code: "invalid_request",
                message: error.message,
              });
            }
            // The administrator's ceiling refuses the mode; say so rather than "unavailable".
            if (error._tag === "ThreadLaunchError" && isAboveCeilingError(error.cause)) {
              return new OrchestratorMcpFailure({
                code: "invalid_request",
                message: error.cause.message,
              });
            }
            return unavailable();
          }),
        );
        const thread = result.projection.thread;
        const run = result.projection.runs.find((run) => run.userMessageId === messageId);
        // 若由主秘书工作区跨项目新建线程（含主秘书新起项目/工作区），将该线程永久纳入主秘书管辖（打 chief-managed 标签），
        // 并在启动了 run 时自动登记完成追踪，确保任务完成后全渠道回执给主秘书。
        if (caller !== undefined && thread.projectId !== caller.projectId) {
          const bridgeOpt = yield* Effect.serviceOption(
            ChiefCompletionBridge.ChiefCompletionBridge,
          );
          if (Option.isSome(bridgeOpt)) {
            const callerProjectOpt = yield* Project.ProjectService.pipe(
              Effect.flatMap((projects) =>
                projects.getById(caller.projectId, { includeDeleted: true }),
              ),
              Effect.orElseSucceed(() => Option.none<ProjectRecord>()),
            );
            if (
              Option.isSome(callerProjectOpt) &&
              isChiefWorkspacePath(callerProjectOpt.value.workspaceRoot)
            ) {
              const targetProjectTitle =
                project?.title ??
                (yield* Project.ProjectService.pipe(
                  Effect.flatMap((projects) =>
                    projects.getById(thread.projectId, { includeDeleted: true }),
                  ),
                  Effect.orElseSucceed(() => Option.none<ProjectRecord>()),
                  Effect.map((opt) => (Option.isSome(opt) ? opt.value.title : undefined)),
                ));
              yield* bridgeOpt.value
                .registerManagedThread({
                  threadId: thread.id,
                  projectId: thread.projectId,
                  ...(targetProjectTitle ? { projectTitle: targetProjectTitle } : {}),
                  ...(thread.title ? { threadTitle: thread.title } : {}),
                  parentThreadId: caller.id,
                })
                .pipe(Effect.ignore);
              if (run !== undefined) {
                yield* bridgeOpt.value
                  .registerDelegatedRun({
                    runId: run.id,
                    threadId: thread.id,
                    projectId: thread.projectId,
                    ...(targetProjectTitle ? { projectTitle: targetProjectTitle } : {}),
                    ...(thread.title ? { threadTitle: thread.title } : {}),
                    parentThreadId: caller.id,
                  })
                  .pipe(Effect.ignore);
              }
            }
          }
        }
        return {
          threadId: thread.id,
          link: McpInvocationContext.threadLinkFor(scope, thread.id, thread.title),
          projectId: thread.projectId,
          workspaceId: thread.workspaceId ?? null,
          modelSelection: thread.modelSelection,
          runId: run?.id ?? null,
          status: run?.status ?? null,
        };
      }),
    // The launched thread carries the caller's link, if it has one.
    "stamped",
  ),
  prismux_project: McpToolAccess.either(
    (input) => input.action === "list" || input.action === "read",
    McpToolAccess.reads((input) =>
      Effect.gen(function* () {
        const projects = yield* access;
        if (input.action === "list") {
          const page = yield* projects
            .listPage({ cursor: input.cursor ?? 0, limit: input.limit ?? 20 })
            .pipe(Effect.mapError(unavailable));
          return { ...page, projects: page.projects.map(yield* withSavedProjectSettings) };
        }
        if (input.projectId === undefined) {
          return yield* new OrchestratorMcpFailure({
            code: "invalid_request",
            message: "action:'read' requires `projectId`.",
          });
        }
        const result = yield* projects.getById(input.projectId).pipe(Effect.mapError(unavailable));
        if (Option.isNone(result)) {
          return yield* new OrchestratorMcpFailure({
            code: "invalid_request",
            message: "The project was not found.",
          });
        }
        return (yield* withSavedProjectSettings)(result.value);
      }),
    ),
    McpToolAccess.either(
      (input) => input.action === "create" || input.action === "clone",
      McpToolAccess.writesEnvironment(
        (input) =>
          Effect.gen(function* () {
            if (input.action === "clone") {
              const repositories = yield* Repositories.SourceControlRepositoryService;
              const cloneInput = yield* decodeCloneRepositoryInput(input).pipe(
                Effect.mapError(
                  (err) =>
                    new OrchestratorMcpFailure({
                      code: "invalid_request",
                      message: `Invalid clone parameters: ${err.message}`,
                    }),
                ),
              );
              return yield* repositories.cloneRepository(cloneInput, { timeoutMs: null }).pipe(
                Effect.mapError(
                  (error) =>
                    new OrchestratorMcpFailure({
                      code: "orchestration_error",
                      message: error.detail,
                    }),
                ),
              );
            }
            if (input.title === undefined) {
              return yield* new OrchestratorMcpFailure({
                code: "invalid_request",
                message: "action:'create' requires `title`.",
              });
            }
            const projects = yield* Project.ProjectService;
            if (input.workspaceRoot === undefined) {
              if (
                input.scripts !== undefined ||
                input.trackedFolders !== undefined ||
                input.createWorkspaceRootIfMissing !== undefined ||
                input.defaultModelSelection !== undefined
              ) {
                return yield* new OrchestratorMcpFailure({
                  code: "invalid_request",
                  message:
                    "A project started from its title takes only a title; set scripts or defaultModelSelection afterwards with prismux_project action:'update'.",
                });
              }
              const folders = yield* ManagedProjectFolders.ManagedProjectFolders;
              const created = yield* folders.createNamedProject({ name: input.title }).pipe(
                Effect.mapError(
                  (error) =>
                    new OrchestratorMcpFailure({
                      code: "orchestration_error",
                      message: error.message,
                    }),
                ),
              );
              const project = yield* projects.getById(created.projectId).pipe(
                Effect.mapError(unavailable),
                Effect.flatMap(
                  Option.match({
                    onNone: () => Effect.fail(unavailable()),
                    onSome: Effect.succeed,
                  }),
                ),
              );
              return {
                ...(yield* withSavedProjectSettingsAfterCreate)(project),
                ...(created.commitError === undefined ? {} : { commitError: created.commitError }),
              };
            }
            if (input.defaultModelSelection !== undefined && input.defaultModelSelection !== null) {
              return yield* new OrchestratorMcpFailure({
                code: "invalid_request",
                message:
                  "Creating a project does not set its default model; set defaultModelSelection afterwards with prismux_project action:'update'.",
              });
            }
            const commandId = yield* newCommandId();
            const created = yield* projects
              .create({
                title: input.title,
                workspaceRoot: input.workspaceRoot,
                ...(input.createWorkspaceRootIfMissing !== undefined
                  ? { createWorkspaceRootIfMissing: input.createWorkspaceRootIfMissing }
                  : {}),
                ...(input.scripts !== undefined ? { scripts: input.scripts } : {}),
                ...(input.trackedFolders !== undefined
                  ? { trackedFolders: input.trackedFolders }
                  : {}),
                commandId,
                projectId: ProjectId.make(commandId),
              })
              .pipe(Effect.mapError(projectFailure));
            return (yield* withSavedProjectSettingsAfterCreate)(created);
          }),
        { linkedCallers: "allowed" },
      ),
      McpToolAccess.writesEnvironment((input) =>
        Effect.gen(function* () {
          if (input.projectId === undefined) {
            return yield* new OrchestratorMcpFailure({
              code: "invalid_request",
              message: `action:'${input.action}' requires \`projectId\`.`,
            });
          }
          const projects = yield* Project.ProjectService;
          if (input.action === "delete") {
            const folders = yield* ManagedProjectFolders.ManagedProjectFolders;
            if (yield* folders.isScratchProject(input.projectId)) {
              return yield* new OrchestratorMcpFailure({
                code: "invalid_request",
                message:
                  '"No project" is the built-in scratch project and cannot be deleted through MCP. The user can remove it in Settings.',
              });
            }
            const existingProject = yield* projects
              .getById(input.projectId)
              .pipe(Effect.orElseSucceed(() => Option.none()));
            if (
              String(input.projectId).startsWith("chief-ws-") ||
              (Option.isSome(existingProject) &&
                isChiefWorkspacePath(existingProject.value.workspaceRoot))
            ) {
              return yield* new OrchestratorMcpFailure({
                code: "invalid_request",
                message: "秘书专属工作区受系统保护，禁止通过 MCP 删除。",
              });
            }
            const clones = yield* ProjectCloneTracker.ProjectCloneTracker;
            return yield* mutateProjectWithClone(projects, clones, {
              projectId: input.projectId,
              ...(input.force !== undefined ? { force: input.force } : {}),
              type: "project.delete",
              commandId: yield* newCommandId(),
            }).pipe(Effect.mapError(projectFailure));
          }
          const updated = yield* projects
            .update({
              projectId: input.projectId,
              ...(input.title !== undefined ? { title: input.title } : {}),
              ...(input.workspaceRoot !== undefined ? { workspaceRoot: input.workspaceRoot } : {}),
              ...(input.scripts !== undefined ? { scripts: input.scripts } : {}),
              ...(input.trackedFolders !== undefined
                ? { trackedFolders: input.trackedFolders }
                : {}),
              ...(input.defaultModelSelection !== undefined
                ? { defaultModelSelection: input.defaultModelSelection }
                : {}),
              ...(input.projectIcon !== undefined ? { projectIcon: input.projectIcon } : {}),
              commandId: yield* newCommandId(),
            })
            .pipe(Effect.mapError(projectFailure));
          return (yield* withSavedProjectSettings)(updated);
        }),
      ),
    ),
  ),
});
