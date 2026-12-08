import { McpAttachmentInput } from "../attachment/input.ts";
import {
  clampedPositiveInt,
  NonNegativeInt,
  ModelSelection,
  TrimmedNonEmptyString,
  ThreadId,
  RunId,
  OrchestrationV2DelegatedFrom,
  OrchestrationV2RunStatus,
  OrchestrationV2ThreadLaunchWorkspaceStrategy,
  RuntimeMode,
  ProviderInteractionMode,
  Project,
  ProjectCreatePayload,
  ProjectUpdatePayload,
  ProjectId,
  WorkspaceId,
  OrchestratorMcpClientRequestId,
  OrchestratorMcpEnvironmentTarget,
  OrchestratorMcpFailure,
  SourceControlCloneRepositoryInput,
  SourceControlCloneRepositoryResult,
} from "@prismux/core-contracts";
import * as FileSystem from "effect/FileSystem";
import * as DocumentText from "../../../provider/DocumentText.ts";
import * as ServerConfig from "../../../config.ts";
import * as ProviderRegistry from "../../../provider/ProviderRegistry.ts";
import * as ServerSettings from "../../../serverSettings.ts";
import * as ThreadLaunchService from "../../../orchestration-v2/ThreadLaunchService.ts";
import * as Digest from "effect/crypto/Digest";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Schema from "effect/Schema";
import { McpSchema, Tool, Toolkit } from "effect/ai";
import * as ProjectService from "../../../project/ProjectService.ts";
import * as ProjectCloneTracker from "../../../project/ProjectCloneTracker.ts";
import * as ManagedProjectFolders from "../../../project/ManagedProjectFolders.ts";
import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import * as SourceControlRepositoryService from "../../../sourceControl/SourceControlRepositoryService.ts";
import * as GitVcsDriver from "../../../vcs/GitVcsDriver.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";

const shared = {
  success: Project,
  failure: OrchestratorMcpFailure,
  failureMode: "return" as const,
  dependencies: [
    McpInvocationContext.McpInvocationContext,
    ThreadManagementService.ThreadManagementService,
    ProjectService.ProjectService,
    ServerSettings.ServerSettingsService,
    SecureRandom.SecureRandom,
  ],
};
const ProjectTool = Tool.make("prismux_project", {
  ...shared,
  description:
    "Manage Prismux projects. `action:'list'` (`cursor`, `limit`), `'read'` (`projectId`), `'create'` (`title`, optional `workspaceRoot` + `createWorkspaceRootIfMissing`), `'update'` (`projectId`, settings fields), `'delete'` (`projectId`, optional `force`), `'clone'` (`url`/`destinationPath` repo clone fields).",
  parameters: Schema.Struct({
    action: Schema.Literals(["list", "read", "create", "update", "delete", "clone"]),
    environmentId: OrchestratorMcpEnvironmentTarget,
    projectId: Schema.optional(ProjectId),
    cursor: Schema.optional(NonNegativeInt),
    limit: Schema.optional(clampedPositiveInt(100)),
    title: Schema.optional(ProjectCreatePayload.fields.title),
    workspaceRoot: Schema.optional(ProjectCreatePayload.fields.workspaceRoot),
    createWorkspaceRootIfMissing: Schema.optional(
      ProjectCreatePayload.fields.createWorkspaceRootIfMissing,
    ),
    scripts: ProjectUpdatePayload.fields.scripts,
    trackedFolders: ProjectUpdatePayload.fields.trackedFolders,
    defaultModelSelection: ProjectUpdatePayload.fields.defaultModelSelection,
    projectIcon: ProjectUpdatePayload.fields.projectIcon,
    force: Schema.optionalKey(Schema.Boolean),
    ...Object.fromEntries(
      Object.entries(SourceControlCloneRepositoryInput.fields).map(([key, schema]) => [
        key,
        Schema.optional(schema as Schema.Top),
      ]),
    ),
  }),
  success: Schema.Union([
    Schema.Struct({
      projects: Schema.Array(Project),
      nextCursor: Schema.NullOr(NonNegativeInt),
    }),
    Schema.Struct({ ...Project.fields, commitError: Schema.optional(Schema.String) }),
    Project,
    SourceControlCloneRepositoryResult,
  ]),
  dependencies: [
    ...shared.dependencies,
    ManagedProjectFolders.ManagedProjectFolders,
    ProjectCloneTracker.ProjectCloneTracker,
    SourceControlRepositoryService.SourceControlRepositoryService,
  ],
})
  .annotate(Tool.Title, "Manage Prismux projects")
  .annotate(Tool.Destructive, true)
  .annotate(Tool.OpenWorld, true)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromSubagents);
const ThreadLaunchTool = Tool.make("prismux_thread_launch", {
  ...shared,
  description:
    "Create a top-level thread in its workspace before starting. Task in `message`. Omit `projectId`, model and modes to inherit yours (outside a thread, pass `projectId` or `scratch`); modes cannot exceed yours. On error or lost reply, reuse `clientRequestId`. Follow it with `prismux_thread_read` or `prismux_thread_wait`. Mention it with its `link`.",
  parameters: Schema.Struct({
    environmentId: OrchestratorMcpEnvironmentTarget,
    projectId: Schema.optional(ProjectId),
    workspaceId: Schema.optional(
      WorkspaceId.annotate({
        description:
          "Optional target workspace inside the project (primary, worktree, or logical workspace).",
      }),
    ),
    scratch: Schema.optional(
      Schema.Boolean.annotate({
        description:
          "No project: a new Scratch folder. Not with `projectId` or `workspaceStrategy`.",
      }),
    ),
    title: TrimmedNonEmptyString,
    generateTitle: Schema.optional(Schema.Boolean),
    modelSelection: Schema.optional(ModelSelection),
    runtimeMode: Schema.optional(RuntimeMode),
    interactionMode: Schema.optional(ProviderInteractionMode),
    workspaceStrategy: Schema.optional(
      OrchestrationV2ThreadLaunchWorkspaceStrategy.annotate({
        description:
          "'worktree': new checkout from `baseRef`. Honor a requested base. Otherwise, independent work uses the default branch as `remote/branch` (e.g. `origin/main`) with `startFromOrigin: true`; with no remote, use the local default branch. Required unpublished commits and dependent or stacked work use their local base with `startFromOrigin: false`. 'existing_worktree': bind `worktreePath`, a project worktree. 'root': project checkout, the default, not your worktree. Uncommitted edits are not copied.",
      }),
    ),
    message: Schema.optional(
      Schema.String.check(Schema.isMaxLength(120000)).annotate({
        description: "First prompt. Omit it and `attachments` for idle.",
      }),
    ),
    attachments: Schema.optional(Schema.Array(McpAttachmentInput).check(Schema.isMaxLength(8))),
    outputSchema: Schema.optional(
      Schema.Record(Schema.String, Schema.Json).annotate({
        description: "As in `prismux_thread_send`. Needs `message`.",
      }),
    ),
    clientRequestId: Schema.optional(OrchestratorMcpClientRequestId),
    /** Set by a linked environment launching its agent's delegated task here; ignored otherwise. */
    delegatedFrom: Schema.optional(OrchestrationV2DelegatedFrom),
  }),
  success: Schema.Struct({
    threadId: ThreadId,
    link: Schema.optional(Schema.String),
    projectId: ProjectId,
    workspaceId: Schema.optional(Schema.NullOr(WorkspaceId)),
    modelSelection: ModelSelection,
    runId: Schema.NullOr(RunId),
    status: Schema.NullOr(OrchestrationV2RunStatus),
  }),
  dependencies: [
    ...shared.dependencies,
    ThreadLaunchService.ThreadLaunchService,
    ManagedProjectFolders.ManagedProjectFolders,
    GitVcsDriver.GitVcsDriver,
    FileSystem.FileSystem,
    ServerConfig.ServerConfig,
    ServerSettings.ServerSettingsService,
    ProviderRegistry.ProviderRegistry,
    DocumentText.DocumentText,
    Digest.Digest,
  ],
})
  .annotate(Tool.Destructive, true)
  .annotate(Tool.OpenWorld, true)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromSubagents);

export const ProjectToolkit = Toolkit.make(ThreadLaunchTool, ProjectTool);
