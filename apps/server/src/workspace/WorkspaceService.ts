import {
  CommandId,
  EventId,
  type OrchestrationWorkspaceShell,
  primaryWorkspaceId,
  ProjectId,
  type Workspace,
  type WorkspaceCreatePayload,
  WorkspaceId,
  type WorkspaceMutation,
  WorkspaceMutationError,
  type WorkspaceUpdatePayload,
} from "@prismux/core-contracts";
import * as KeyedLock from "@prismux/core-shared/KeyedLock";
import * as IdAllocator from "@prismux/provider-core/server/IdAllocator";
import { randomUuidV4 } from "@prismux/provider-core/server/randomUuid";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

import { isChiefWorkspacePath } from "../chief/chiefWorkspace.ts";
import * as GitWorkflowService from "../git/GitWorkflowService.ts";
import * as EventSink from "../orchestration-v2/EventSink.ts";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as WorkspaceStore from "../orchestration-v2/WorkspaceStore.ts";

export interface WorkspaceCreateInput extends WorkspaceCreatePayload {
  readonly commandId: CommandId;
  readonly workspaceId: WorkspaceId;
}

export interface WorkspaceUpdateInput extends WorkspaceUpdatePayload {
  readonly commandId: CommandId;
  readonly workspaceId: WorkspaceId;
}

export interface WorkspaceDeleteInput {
  readonly commandId: CommandId;
  readonly workspaceId: WorkspaceId;
  readonly removeWorktree?: boolean | undefined;
  readonly force?: boolean | undefined;
}

export class WorkspaceNotFoundError extends Schema.TaggedError<WorkspaceNotFoundError>()(
  "WorkspaceNotFoundError",
  { workspaceId: WorkspaceId },
) {
  override get message(): string {
    return `Workspace ${this.workspaceId} was not found.`;
  }
}

export class WorkspaceInvalidError extends Schema.TaggedError<WorkspaceInvalidError>()(
  "WorkspaceInvalidError",
  { workspaceId: WorkspaceId, detail: Schema.String },
) {
  override get message(): string {
    return this.detail;
  }
}

export class WorkspaceOperationError extends Schema.TaggedError<WorkspaceOperationError>()(
  "WorkspaceOperationError",
  {
    operation: Schema.Literals([
      "read-workspace",
      "read-project",
      "provision-worktree",
      "remove-worktree",
      "delete-threads",
      "commit-workspace",
    ]),
    workspaceId: Schema.optional(WorkspaceId),
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return `Workspace operation '${this.operation}' failed${this.workspaceId === undefined ? "" : ` for ${this.workspaceId}`}.`;
  }
}

export type WorkspaceServiceError =
  | WorkspaceNotFoundError
  | WorkspaceInvalidError
  | WorkspaceOperationError;

function toWorkspace(row: WorkspaceStore.WorkspaceRow): Workspace {
  return {
    id: row.workspaceId,
    projectId: row.projectId,
    kind: row.kind,
    title: row.title,
    hasCustomTitle: row.hasCustomTitle,
    worktreePath: row.worktreePath,
    branch: row.branch,
    baseRef: row.baseRef,
    setupStatus: row.setupStatus,
    setupCompletedAt: row.setupCompletedAt,
    taskFolderRoot: row.taskFolderRoot,
    pinnedAt: row.pinnedAt,
    archivedAt: row.archivedAt,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
    deletedAt: row.deletedAt,
  };
}

function sanitizeBranchSlug(raw: string): string {
  const cleaned = raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9._/-]+/g, "-")
    .replace(/\/+/g, "/")
    .replace(/-+/g, "-")
    .replace(/^[-/.]+|[-/.]+$/g, "");
  return cleaned.length > 0 ? cleaned.slice(0, 60) : "";
}

function deriveWorktreeBranchName(
  title: string | undefined,
  requestedBranch: string | undefined,
  existingBranches: ReadonlySet<string>,
  fallbackToken: string,
): string {
  const explicit = requestedBranch?.trim();
  if (explicit && explicit.length > 0) {
    if (!existingBranches.has(explicit)) return explicit;
    for (let suffix = 2; suffix < 100; suffix += 1) {
      const candidate = `${explicit}-${suffix}`;
      if (!existingBranches.has(candidate)) return candidate;
    }
  }
  const slug = title ? sanitizeBranchSlug(title) : "";
  const baseName = slug.length > 0 ? `prismux/${slug}` : `prismux/ws-${fallbackToken.slice(0, 8)}`;
  if (!existingBranches.has(baseName)) return baseName;
  for (let suffix = 2; suffix < 100; suffix += 1) {
    const candidate = `${baseName}-${suffix}`;
    if (!existingBranches.has(candidate)) return candidate;
  }
  return `${baseName}-${fallbackToken.slice(0, 8)}`;
}

function deriveWorktreeTitle(worktreePath: string, branch: string | null): string {
  if (branch !== null && branch.trim().length > 0) {
    const segment = branch.trim().split("/").filter(Boolean).at(-1);
    if (segment && segment.length > 0) return segment;
  }
  const base = worktreePath
    .trim()
    .replaceAll("\\", "/")
    .replace(/\/+$/, "")
    .split("/")
    .filter(Boolean)
    .at(-1);
  return base && base.length > 0 ? base : "Worktree";
}

export class WorkspaceService extends Context.Service<
  WorkspaceService,
  {
    readonly create: (
      input: WorkspaceCreateInput,
    ) => Effect.Effect<Workspace, WorkspaceServiceError>;
    readonly update: (
      input: WorkspaceUpdateInput,
    ) => Effect.Effect<Workspace, WorkspaceServiceError>;
    readonly delete: (
      input: WorkspaceDeleteInput,
    ) => Effect.Effect<Workspace, WorkspaceServiceError>;
    readonly mutate: (
      mutation: WorkspaceMutation,
    ) => Effect.Effect<Workspace, WorkspaceMutationError>;
    readonly ensureForWorktree: (input: {
      readonly projectId: ProjectId;
      readonly worktreePath: string;
      readonly branch: string | null;
      readonly title?: string;
      readonly baseRef?: string | null;
      readonly taskFolderRoot?: string | null;
      readonly setupCompletedAt?: string | null;
    }) => Effect.Effect<Workspace, WorkspaceServiceError>;
    readonly syncBranchByWorktreePath: (input: {
      readonly worktreePath: string;
      readonly branch: string;
    }) => Effect.Effect<void, WorkspaceOperationError>;
    readonly getShell: (
      workspaceId: WorkspaceId,
    ) => Effect.Effect<Option.Option<OrchestrationWorkspaceShell>, WorkspaceOperationError>;
    readonly listShells: (options?: {
      readonly projectIds?: ReadonlyArray<ProjectId>;
    }) => Effect.Effect<ReadonlyArray<OrchestrationWorkspaceShell>, WorkspaceOperationError>;
  }
>()("@prismux/server/workspace/WorkspaceService") {}

export const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const projects = yield* ProjectStore.ProjectStoreV2;
  const workspaces = yield* WorkspaceStore.WorkspaceStoreV2;
  const eventSink = yield* EventSink.EventSinkV2;
  const idAllocator = yield* IdAllocator.IdAllocatorV2;
  const git = yield* GitWorkflowService.GitWorkflowService;
  const threads = yield* ThreadManagementService.ThreadManagementService;
  const locks = yield* KeyedLock.make<string>();
  // 按主仓库根路径分桶串行化物理 worktree 删除，避免竞技场等批量删分支时并发争抢 Git 锁
  const worktreeRemovalLocks = yield* KeyedLock.make<string>();

  const readWorkspace = (
    workspaceId: WorkspaceId,
    options?: { readonly includeDeleted?: boolean },
  ) =>
    workspaces.get(workspaceId, options).pipe(
      Effect.mapError(
        (cause) =>
          new WorkspaceOperationError({
            operation: "read-workspace",
            workspaceId,
            cause,
          }),
      ),
    );

  const create: WorkspaceService["Service"]["create"] = Effect.fn("WorkspaceService.create")(
    function* (input) {
      const targetWorkspaceId =
        input.kind === "primary" ? primaryWorkspaceId(input.projectId) : input.workspaceId;
      return yield* locks.withLock(
        targetWorkspaceId,
        Effect.gen(function* () {
          const existing = yield* readWorkspace(targetWorkspaceId, { includeDeleted: true });
          if (Option.isSome(existing) && existing.value.deletedAt === null) {
            return toWorkspace(existing.value);
          }

          const projectOpt = yield* projects.get(input.projectId).pipe(
            Effect.mapError(
              (cause) =>
                new WorkspaceOperationError({
                  operation: "read-project",
                  workspaceId: targetWorkspaceId,
                  cause,
                }),
            ),
          );
          if (Option.isNone(projectOpt)) {
            return yield* new WorkspaceInvalidError({
              workspaceId: targetWorkspaceId,
              detail: `Project ${input.projectId} was not found.`,
            });
          }
          const project = projectOpt.value;

          if (isChiefWorkspacePath(project.workspaceRoot)) {
            return yield* new WorkspaceInvalidError({
              workspaceId: targetWorkspaceId,
              detail:
                "Chief Secretary workspace is managed as a single rotating workspace; creating extra workspaces here is disabled.",
            });
          }

          const now = yield* DateTime.now;
          const nowIso = DateTime.formatIso(now);
          const trimmedTitle = input.title?.trim() ?? "";

          let resolvedWorktreePath: string | null = null;
          let resolvedBranch: string | null = input.branch?.trim() || null;
          let resolvedBaseRef: string | null = input.baseRef?.trim() || null;
          let setupStatus: "idle" | "ready" = "ready";
          let setupCompletedAt: string | null = nowIso;
          let resolvedTitle = trimmedTitle;

          if (input.kind === "worktree") {
            const explicitPath = input.worktreePath?.trim() ?? "";
            if (explicitPath.length > 0) {
              const existingByPath = yield* workspaces
                .findActiveByWorktreePath(explicitPath, project.projectId)
                .pipe(
                  Effect.mapError(
                    (cause) =>
                      new WorkspaceOperationError({
                        operation: "read-workspace",
                        workspaceId: targetWorkspaceId,
                        cause,
                      }),
                  ),
                );
              if (Option.isSome(existingByPath)) {
                return toWorkspace(existingByPath.value);
              }
              resolvedWorktreePath = explicitPath;
              if (resolvedTitle.length === 0) {
                resolvedTitle = deriveWorktreeTitle(explicitPath, resolvedBranch);
              }
            } else {
              const repoRoot = yield* git.repositoryRoot(project.workspaceRoot).pipe(
                Effect.mapError(
                  (cause) =>
                    new WorkspaceOperationError({
                      operation: "provision-worktree",
                      workspaceId: targetWorkspaceId,
                      cause,
                    }),
                ),
              );
              if (repoRoot === null) {
                return yield* new WorkspaceInvalidError({
                  workspaceId: targetWorkspaceId,
                  detail: `Project '${project.title}' is not a Git repository; choose a logical workspace instead.`,
                });
              }
              const currentBranch = yield* git
                .currentBranch(project.workspaceRoot)
                .pipe(Effect.orElseSucceed(() => null));
              const startRef = resolvedBaseRef ?? currentBranch ?? "HEAD";
              resolvedBaseRef = startRef;
              const localBranches = yield* git
                .listLocalBranchNames(project.workspaceRoot)
                .pipe(Effect.orElseSucceed(() => [] as string[]));
              const targetBranch = deriveWorktreeBranchName(
                trimmedTitle.length > 0 ? trimmedTitle : undefined,
                resolvedBranch ?? undefined,
                new Set(localBranches),
                targetWorkspaceId,
              );
              const created = yield* git
                .createWorktree({
                  cwd: project.workspaceRoot,
                  refName: startRef,
                  newRefName: targetBranch,
                  baseRefName: startRef,
                  path: null,
                })
                .pipe(
                  Effect.mapError(
                    (cause) =>
                      new WorkspaceOperationError({
                        operation: "provision-worktree",
                        workspaceId: targetWorkspaceId,
                        cause,
                      }),
                  ),
                );
              resolvedWorktreePath = created.worktree.path;
              resolvedBranch = created.worktree.refName;
              const hasSetupScript = project.scripts.some((script) => script.runOnWorktreeCreate);
              if (hasSetupScript) {
                setupStatus = "idle";
                setupCompletedAt = null;
              }
              if (resolvedTitle.length === 0) {
                resolvedTitle = deriveWorktreeTitle(resolvedWorktreePath, resolvedBranch);
              }
            }
          } else if (input.kind === "primary") {
            if (resolvedTitle.length === 0) {
              resolvedTitle = project.title;
            }
            if (resolvedBranch === null) {
              resolvedBranch = yield* git
                .currentBranch(project.workspaceRoot)
                .pipe(Effect.orElseSucceed(() => null));
            }
          } else {
            if (resolvedTitle.length === 0) {
              resolvedTitle = `${project.title} workspace`;
            }
          }

          const eventId = yield* idAllocator.allocate.event({ commandId: input.commandId }).pipe(
            Effect.mapError(
              (cause) =>
                new WorkspaceOperationError({
                  operation: "commit-workspace",
                  workspaceId: targetWorkspaceId,
                  cause,
                }),
            ),
          );

          const { receipt } = yield* eventSink
            .commitWorkspaceCommand({
              commandId: input.commandId,
              workspaceId: targetWorkspaceId,
              commandType: "workspace.create",
              acceptedAt: now,
              event: {
                eventId,
                aggregateKind: "workspace",
                aggregateId: targetWorkspaceId,
                type: "workspace.created",
                occurredAt: nowIso,
                commandId: input.commandId,
                causationEventId: null,
                correlationId: input.commandId,
                metadata: {},
                payload: {
                  workspaceId: targetWorkspaceId,
                  projectId: project.projectId,
                  kind: input.kind,
                  title: resolvedTitle,
                  hasCustomTitle: trimmedTitle.length > 0,
                  worktreePath: resolvedWorktreePath,
                  branch: resolvedBranch,
                  baseRef: resolvedBaseRef,
                  setupStatus,
                  setupCompletedAt,
                  taskFolderRoot: null,
                  createdAt: nowIso,
                  updatedAt: nowIso,
                },
              },
            })
            .pipe(
              Effect.mapError(
                (cause) =>
                  new WorkspaceOperationError({
                    operation: "commit-workspace",
                    workspaceId: targetWorkspaceId,
                    cause,
                  }),
              ),
            );

          if (receipt.status === "rejected") {
            return yield* new WorkspaceInvalidError({
              workspaceId: targetWorkspaceId,
              detail: receipt.error ?? "Workspace creation was rejected.",
            });
          }

          const stored = yield* readWorkspace(targetWorkspaceId);
          if (Option.isNone(stored)) {
            return yield* new WorkspaceNotFoundError({ workspaceId: targetWorkspaceId });
          }
          return toWorkspace(stored.value);
        }),
      );
    },
  );

  const update: WorkspaceService["Service"]["update"] = Effect.fn("WorkspaceService.update")(
    function* (input) {
      return yield* locks.withLock(
        input.workspaceId,
        Effect.gen(function* () {
          const existingOpt = yield* readWorkspace(input.workspaceId);
          if (Option.isNone(existingOpt)) {
            return yield* new WorkspaceNotFoundError({ workspaceId: input.workspaceId });
          }
          const existing = existingOpt.value;
          const now = yield* DateTime.now;
          const nowIso = DateTime.formatIso(now);
          const eventId = yield* idAllocator.allocate.event({ commandId: input.commandId }).pipe(
            Effect.mapError(
              (cause) =>
                new WorkspaceOperationError({
                  operation: "commit-workspace",
                  workspaceId: input.workspaceId,
                  cause,
                }),
            ),
          );

          const pinnedAt = input.pinned === undefined ? undefined : input.pinned ? nowIso : null;
          const archivedAt =
            input.archived === undefined ? undefined : input.archived ? nowIso : null;

          yield* eventSink
            .commitWorkspaceCommand({
              commandId: input.commandId,
              workspaceId: input.workspaceId,
              commandType: "workspace.update",
              acceptedAt: now,
              event: {
                eventId,
                aggregateKind: "workspace",
                aggregateId: input.workspaceId,
                type: "workspace.updated",
                occurredAt: nowIso,
                commandId: input.commandId,
                causationEventId: null,
                correlationId: input.commandId,
                metadata: {},
                payload: {
                  workspaceId: existing.workspaceId,
                  projectId: existing.projectId,
                  ...(input.title === undefined
                    ? {}
                    : { title: input.title, hasCustomTitle: true }),
                  ...(input.branch === undefined ? {} : { branch: input.branch }),
                  ...(pinnedAt === undefined ? {} : { pinnedAt }),
                  ...(archivedAt === undefined ? {} : { archivedAt }),
                  updatedAt: nowIso,
                },
              },
            })
            .pipe(
              Effect.mapError(
                (cause) =>
                  new WorkspaceOperationError({
                    operation: "commit-workspace",
                    workspaceId: input.workspaceId,
                    cause,
                  }),
              ),
            );

          const updated = yield* readWorkspace(input.workspaceId);
          if (Option.isNone(updated)) {
            return yield* new WorkspaceNotFoundError({ workspaceId: input.workspaceId });
          }
          return toWorkspace(updated.value);
        }),
      );
    },
  );

  const remove: WorkspaceService["Service"]["delete"] = Effect.fn("WorkspaceService.delete")(
    function* (input) {
      return yield* locks.withLock(
        input.workspaceId,
        Effect.gen(function* () {
          const existingOpt = yield* readWorkspace(input.workspaceId, { includeDeleted: true });
          if (Option.isNone(existingOpt)) {
            return yield* new WorkspaceNotFoundError({ workspaceId: input.workspaceId });
          }
          const existing = existingOpt.value;
          if (existing.deletedAt !== null) {
            return toWorkspace(existing);
          }

          const projectOpt = yield* projects.get(existing.projectId, { includeDeleted: true }).pipe(
            Effect.mapError(
              (cause) =>
                new WorkspaceOperationError({
                  operation: "read-project",
                  workspaceId: input.workspaceId,
                  cause,
                }),
            ),
          );
          if (Option.isSome(projectOpt) && isChiefWorkspacePath(projectOpt.value.workspaceRoot)) {
            return yield* new WorkspaceInvalidError({
              workspaceId: input.workspaceId,
              detail: "Chief Secretary workspace cannot be deleted.",
            });
          }

          // Delete non-deleted threads inside this workspace first.
          const memberThreadRows = yield* sql<{ readonly thread_id: string }>`
            SELECT thread_id
            FROM orchestration_v2_projection_threads
            WHERE deleted_at IS NULL
              AND (
                workspace_id = ${existing.workspaceId}
                OR (
                  json_valid(payload_json)
                  AND json_extract(payload_json, '$.workspaceId') = ${existing.workspaceId}
                )
              )
          `.pipe(
            Effect.mapError(
              (cause) =>
                new WorkspaceOperationError({
                  operation: "delete-threads",
                  workspaceId: input.workspaceId,
                  cause,
                }),
            ),
          );

          yield* Effect.forEach(
            memberThreadRows,
            (row) =>
              threads
                .dispatch({
                  type: "thread.delete",
                  commandId: CommandId.make(`${input.commandId}:thread:${row.thread_id}`),
                  threadId: row.thread_id as never,
                })
                .pipe(
                  Effect.catchCause((cause) =>
                    Effect.logWarning("Failed to delete thread during workspace deletion", {
                      workspaceId: existing.workspaceId,
                      threadId: row.thread_id,
                      cause,
                    }),
                  ),
                ),
            { concurrency: 4 },
          );

          const shouldRemovePhysicalWorktree =
            existing.worktreePath !== null &&
            input.removeWorktree !== false &&
            Option.isSome(projectOpt);
          const repoRootForRemoval = Option.isSome(projectOpt)
            ? projectOpt.value.workspaceRoot
            : null;
          const worktreePathForRemoval = existing.worktreePath;
          const repoLockKey = (repoRootForRemoval ?? "")
            .trim()
            .replaceAll("\\", "/")
            .replace(/\/+$/, "")
            .toLowerCase();

          // 非强制删除需先校验并移除物理 worktree（有未提交变更时拒绝删除工作区）
          if (
            shouldRemovePhysicalWorktree &&
            input.force !== true &&
            repoRootForRemoval !== null &&
            worktreePathForRemoval !== null
          ) {
            yield* worktreeRemovalLocks
              .withLock(
                repoLockKey,
                git.removeWorktree({
                  cwd: repoRootForRemoval,
                  path: worktreePathForRemoval,
                  force: false,
                }),
              )
              .pipe(
                Effect.catchCause((cause) =>
                  Effect.fail(
                    new WorkspaceOperationError({
                      operation: "remove-worktree",
                      workspaceId: existing.workspaceId,
                      cause,
                    }),
                  ),
                ),
              );
          }

          const now = yield* DateTime.now;
          const nowIso = DateTime.formatIso(now);
          const eventId = yield* idAllocator.allocate.event({ commandId: input.commandId }).pipe(
            Effect.mapError(
              (cause) =>
                new WorkspaceOperationError({
                  operation: "commit-workspace",
                  workspaceId: input.workspaceId,
                  cause,
                }),
            ),
          );

          yield* eventSink
            .commitWorkspaceCommand({
              commandId: input.commandId,
              workspaceId: existing.workspaceId,
              commandType: "workspace.delete",
              acceptedAt: now,
              event: {
                eventId,
                aggregateKind: "workspace",
                aggregateId: existing.workspaceId,
                type: "workspace.deleted",
                occurredAt: nowIso,
                commandId: input.commandId,
                causationEventId: null,
                correlationId: input.commandId,
                metadata: {},
                payload: {
                  workspaceId: existing.workspaceId,
                  projectId: existing.projectId,
                  deletedAt: nowIso,
                },
              },
            })
            .pipe(
              Effect.mapError(
                (cause) =>
                  new WorkspaceOperationError({
                    operation: "commit-workspace",
                    workspaceId: input.workspaceId,
                    cause,
                  }),
              ),
            );

          // 强制删除先提交逻辑删除事件立即响应 UI，物理 worktree 交由后台按仓库串行排队清理并退避重试
          if (
            shouldRemovePhysicalWorktree &&
            input.force === true &&
            repoRootForRemoval !== null &&
            worktreePathForRemoval !== null
          ) {
            const removePhysicalWorktree = git.removeWorktree({
              cwd: repoRootForRemoval,
              path: worktreePathForRemoval,
              force: true,
            });
            yield* Effect.forkDetach(
              worktreeRemovalLocks
                .withLock(
                  repoLockKey,
                  Effect.gen(function* () {
                    let lastCause: unknown = null;
                    for (const delayMs of [0, 180, 500]) {
                      if (delayMs > 0) {
                        yield* Effect.sleep(`${delayMs} millis`);
                      }
                      const attempt = yield* Effect.exit(removePhysicalWorktree);
                      if (attempt._tag === "Success") {
                        return;
                      }
                      lastCause = attempt.cause;
                    }
                    yield* Effect.logWarning(
                      "Failed to remove git worktree during forced workspace deletion",
                      {
                        workspaceId: existing.workspaceId,
                        worktreePath: worktreePathForRemoval,
                        cause: lastCause,
                      },
                    );
                  }),
                )
                .pipe(Effect.ignore),
            );
          }

          const deleted = yield* readWorkspace(input.workspaceId, { includeDeleted: true });
          return toWorkspace(Option.getOrElse(deleted, () => ({ ...existing, deletedAt: nowIso })));
        }),
      );
    },
  );

  const ensureForWorktree: WorkspaceService["Service"]["ensureForWorktree"] = Effect.fn(
    "WorkspaceService.ensureForWorktree",
  )(function* (input) {
    const existing = yield* workspaces
      .findActiveByWorktreePath(input.worktreePath, input.projectId)
      .pipe(
        Effect.mapError(
          (cause) => new WorkspaceOperationError({ operation: "read-workspace", cause }),
        ),
      );
    if (Option.isSome(existing)) {
      return toWorkspace(existing.value);
    }

    const now = yield* DateTime.now;
    const nowIso = DateTime.formatIso(now);
    const workspaceId = WorkspaceId.make(`ws:${yield* randomUuidV4}`);
    const eventId = EventId.make(`workspace:ensure:${workspaceId}`);
    const title = input.title?.trim() || deriveWorktreeTitle(input.worktreePath, input.branch);
    const kind = input.taskFolderRoot ? "task_folder" : "worktree";

    yield* eventSink
      .appendWorkspaceEvent({
        eventId,
        aggregateKind: "workspace",
        aggregateId: workspaceId,
        type: "workspace.created",
        occurredAt: nowIso,
        commandId: null,
        causationEventId: null,
        correlationId: null,
        metadata: {},
        payload: {
          workspaceId,
          projectId: input.projectId,
          kind,
          title,
          hasCustomTitle: Boolean(input.title?.trim()),
          worktreePath: input.worktreePath,
          branch: input.branch,
          baseRef: input.baseRef ?? null,
          setupStatus: input.setupCompletedAt ? "ready" : "idle",
          setupCompletedAt: input.setupCompletedAt ?? null,
          taskFolderRoot: input.taskFolderRoot ?? null,
          createdAt: nowIso,
          updatedAt: nowIso,
        },
      })
      .pipe(
        Effect.mapError(
          (cause) =>
            new WorkspaceOperationError({
              operation: "commit-workspace",
              workspaceId,
              cause,
            }),
        ),
      );

    const created = yield* readWorkspace(workspaceId);
    if (Option.isNone(created)) {
      return yield* new WorkspaceNotFoundError({ workspaceId });
    }
    return toWorkspace(created.value);
  });

  const syncBranchByWorktreePath: WorkspaceService["Service"]["syncBranchByWorktreePath"] =
    Effect.fn("WorkspaceService.syncBranchByWorktreePath")(function* (input) {
      const existing = yield* workspaces
        .findActiveByWorktreePath(input.worktreePath)
        .pipe(
          Effect.mapError(
            (cause) => new WorkspaceOperationError({ operation: "read-workspace", cause }),
          ),
        );
      if (Option.isNone(existing) || existing.value.branch === input.branch) {
        return;
      }
      const nowIso = DateTime.formatIso(yield* DateTime.now);
      const suffix = yield* randomUuidV4;
      yield* eventSink
        .appendWorkspaceEvent({
          eventId: EventId.make(`workspace:branch:${existing.value.workspaceId}:${suffix}`),
          aggregateKind: "workspace",
          aggregateId: existing.value.workspaceId,
          type: "workspace.updated",
          occurredAt: nowIso,
          commandId: null,
          causationEventId: null,
          correlationId: null,
          metadata: {},
          payload: {
            workspaceId: existing.value.workspaceId,
            projectId: existing.value.projectId,
            branch: input.branch,
            updatedAt: nowIso,
          },
        })
        .pipe(
          Effect.mapError(
            (cause) =>
              new WorkspaceOperationError({
                operation: "commit-workspace",
                workspaceId: existing.value.workspaceId,
                cause,
              }),
          ),
        );
    });

  const mutate: WorkspaceService["Service"]["mutate"] = (mutation) => {
    const effect =
      mutation.type === "workspace.create"
        ? create(mutation)
        : mutation.type === "workspace.update"
          ? update(mutation)
          : remove(mutation);
    return effect.pipe(
      Effect.mapError(
        (cause) =>
          new WorkspaceMutationError({
            commandId: mutation.commandId,
            message: cause.message,
            cause,
          }),
      ),
    );
  };

  const getShell: WorkspaceService["Service"]["getShell"] = (workspaceId) =>
    workspaces.getShell(workspaceId).pipe(
      Effect.mapError(
        (cause) =>
          new WorkspaceOperationError({
            operation: "read-workspace",
            workspaceId,
            cause,
          }),
      ),
    );

  const listShells: WorkspaceService["Service"]["listShells"] = (options) =>
    workspaces
      .listShells(options)
      .pipe(
        Effect.mapError(
          (cause) => new WorkspaceOperationError({ operation: "read-workspace", cause }),
        ),
      );

  return WorkspaceService.of({
    create,
    update,
    delete: remove,
    mutate,
    ensureForWorktree,
    syncBranchByWorktreePath,
    getShell,
    listShells,
  });
});

export const layer = Layer.effect(WorkspaceService, make);

export { primaryWorkspaceId };
