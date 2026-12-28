import {
  type ApplicationProjectEvent,
  type ApplicationWorkspaceEvent,
  IsoDateTime,
  type OrchestrationWorkspaceShell,
  primaryWorkspaceId,
  ProjectId,
  WorkspaceId,
  WorkspaceKind,
  WorkspaceSetupStatus,
} from "@prismux/core-contracts";
import * as NodeSqliteClient from "@prismux/core-shared/nodeSqliteClient";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import * as SqlSchema from "effect/sql/SqlSchema";
import { isChiefWorkspacePath } from "../chief/chiefWorkspace.ts";

export class WorkspaceStoreV2Error extends Schema.TaggedError<WorkspaceStoreV2Error>()(
  "WorkspaceStoreV2Error",
  {
    operation: Schema.String,
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return `Workspace store operation '${this.operation}' failed.`;
  }
}

export const WorkspaceRow = Schema.Struct({
  workspaceId: WorkspaceId,
  projectId: ProjectId,
  kind: WorkspaceKind,
  title: Schema.String,
  hasCustomTitle: Schema.Boolean,
  worktreePath: Schema.NullOr(Schema.String),
  branch: Schema.NullOr(Schema.String),
  baseRef: Schema.NullOr(Schema.String),
  setupStatus: WorkspaceSetupStatus,
  setupCompletedAt: Schema.NullOr(IsoDateTime),
  taskFolderRoot: Schema.NullOr(Schema.String),
  pinnedAt: Schema.NullOr(IsoDateTime),
  archivedAt: Schema.NullOr(IsoDateTime),
  createdAt: IsoDateTime,
  updatedAt: IsoDateTime,
  deletedAt: Schema.NullOr(IsoDateTime),
});
export type WorkspaceRow = typeof WorkspaceRow.Type;

const WorkspaceDbRow = Schema.Struct({
  ...WorkspaceRow.fields,
  hasCustomTitle: Schema.BooleanFromBit,
});

export function toWorkspaceShell(row: WorkspaceRow): OrchestrationWorkspaceShell {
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
  };
}

export function normalizeWorktreePathKey(worktreePath: string): string {
  return worktreePath.trim().replaceAll("\\", "/").replace(/\/+$/, "").toLowerCase();
}

export class WorkspaceStoreV2 extends Context.Service<
  WorkspaceStoreV2,
  {
    /** Call inside the commit transaction. */
    readonly apply: (
      event: ApplicationWorkspaceEvent,
    ) => Effect.Effect<void, WorkspaceStoreV2Error>;
    /** Keeps primary workspace lifecycle in sync with project creation/rename/deletion. */
    readonly applyProjectEvent: (
      event: ApplicationProjectEvent,
    ) => Effect.Effect<void, WorkspaceStoreV2Error>;
    readonly get: (
      workspaceId: WorkspaceId,
      options?: { readonly includeDeleted?: boolean },
    ) => Effect.Effect<Option.Option<WorkspaceRow>, WorkspaceStoreV2Error>;
    readonly list: (options?: {
      readonly projectId?: ProjectId;
      readonly projectIds?: ReadonlyArray<ProjectId>;
      readonly workspaceIds?: ReadonlyArray<WorkspaceId>;
      readonly includeDeleted?: boolean;
    }) => Effect.Effect<ReadonlyArray<WorkspaceRow>, WorkspaceStoreV2Error>;
    readonly findActiveByWorktreePath: (
      worktreePath: string,
      projectId?: ProjectId,
    ) => Effect.Effect<Option.Option<WorkspaceRow>, WorkspaceStoreV2Error>;
    readonly getShell: (
      workspaceId: WorkspaceId,
    ) => Effect.Effect<Option.Option<OrchestrationWorkspaceShell>, WorkspaceStoreV2Error>;
    readonly listShells: (options?: {
      readonly projectIds?: ReadonlyArray<ProjectId>;
      readonly workspaceIds?: ReadonlyArray<WorkspaceId>;
    }) => Effect.Effect<ReadonlyArray<OrchestrationWorkspaceShell>, WorkspaceStoreV2Error>;
    readonly markSetupCompleted: (input: {
      readonly workspaceId: WorkspaceId;
      readonly completedAt: IsoDateTime;
      readonly status?: WorkspaceSetupStatus;
    }) => Effect.Effect<void, WorkspaceStoreV2Error>;
    readonly listActiveWorktreePaths: Effect.Effect<
      ReadonlyArray<{
        readonly workspaceId: WorkspaceId;
        readonly projectId: ProjectId;
        readonly worktreePath: string;
      }>,
      WorkspaceStoreV2Error
    >;
  }
>()("@prismux/server/orchestration-v2/WorkspaceStore/WorkspaceStoreV2") {}

export const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const encodeRow = Schema.encodeEffect(WorkspaceDbRow);

  const selectRows = SqlSchema.findAll({
    Request: Schema.Struct({
      workspaceId: Schema.optional(WorkspaceId),
      workspaceIds: Schema.optional(Schema.Array(WorkspaceId)),
      projectId: Schema.optional(ProjectId),
      projectIds: Schema.optional(Schema.Array(ProjectId)),
      worktreePathKey: Schema.optional(Schema.String),
      includeDeleted: Schema.Boolean,
    }),
    Result: WorkspaceDbRow,
    execute: (request) => sql`
      SELECT
        workspace_id AS "workspaceId",
        project_id AS "projectId",
        kind,
        title,
        has_custom_title AS "hasCustomTitle",
        worktree_path AS "worktreePath",
        branch,
        base_ref AS "baseRef",
        setup_status AS "setupStatus",
        setup_completed_at AS "setupCompletedAt",
        task_folder_root AS "taskFolderRoot",
        pinned_at AS "pinnedAt",
        archived_at AS "archivedAt",
        created_at AS "createdAt",
        updated_at AS "updatedAt",
        deleted_at AS "deletedAt"
      FROM projection_workspaces
      WHERE ${sql.and([
        ...(request.includeDeleted ? [] : [sql`deleted_at IS NULL`]),
        ...(request.workspaceId === undefined ? [] : [sql`workspace_id = ${request.workspaceId}`]),
        ...(request.workspaceIds === undefined
          ? []
          : [sql.in("workspace_id", request.workspaceIds)]),
        ...(request.projectId === undefined ? [] : [sql`project_id = ${request.projectId}`]),
        ...(request.projectIds === undefined ? [] : [sql.in("project_id", request.projectIds)]),
        ...(request.worktreePathKey === undefined
          ? []
          : [
              sql`worktree_path IS NOT NULL AND lower(rtrim(replace(trim(worktree_path), '\\', '/'), '/')) = ${request.worktreePathKey}`,
            ]),
      ])}
      ORDER BY
        CASE WHEN kind = 'primary' THEN 0 ELSE 1 END ASC,
        created_at ASC,
        workspace_id ASC
    `,
  });

  const upsertRow = (row: WorkspaceRow) =>
    encodeRow(row).pipe(
      Effect.flatMap(
        (encoded) => sql`
          INSERT INTO projection_workspaces (
            workspace_id,
            project_id,
            kind,
            title,
            has_custom_title,
            worktree_path,
            branch,
            base_ref,
            setup_status,
            setup_completed_at,
            task_folder_root,
            pinned_at,
            archived_at,
            created_at,
            updated_at,
            deleted_at
          )
          VALUES (
            ${encoded.workspaceId},
            ${encoded.projectId},
            ${encoded.kind},
            ${encoded.title},
            ${encoded.hasCustomTitle},
            ${encoded.worktreePath},
            ${encoded.branch},
            ${encoded.baseRef},
            ${encoded.setupStatus},
            ${encoded.setupCompletedAt},
            ${encoded.taskFolderRoot},
            ${encoded.pinnedAt},
            ${encoded.archivedAt},
            ${encoded.createdAt},
            ${encoded.updatedAt},
            ${encoded.deletedAt}
          )
          ON CONFLICT (workspace_id)
          DO UPDATE SET
            project_id = excluded.project_id,
            kind = excluded.kind,
            title = excluded.title,
            has_custom_title = excluded.has_custom_title,
            worktree_path = excluded.worktree_path,
            branch = excluded.branch,
            base_ref = excluded.base_ref,
            setup_status = excluded.setup_status,
            setup_completed_at = excluded.setup_completed_at,
            task_folder_root = excluded.task_folder_root,
            pinned_at = excluded.pinned_at,
            archived_at = excluded.archived_at,
            created_at = excluded.created_at,
            updated_at = excluded.updated_at,
            deleted_at = excluded.deleted_at
        `,
      ),
    );

  const mapError =
    (operation: string) =>
    <A, E, R>(effect: Effect.Effect<A, E, R>) =>
      effect.pipe(Effect.mapError((cause) => new WorkspaceStoreV2Error({ operation, cause })));

  const get: WorkspaceStoreV2["Service"]["get"] = (workspaceId, options) =>
    selectRows({ workspaceId, includeDeleted: options?.includeDeleted === true }).pipe(
      NodeSqliteClient.readOnly,
      Effect.map((rows) => Option.fromUndefinedOr(rows[0])),
      mapError("get"),
    );

  const list: WorkspaceStoreV2["Service"]["list"] = (options) =>
    selectRows({
      ...(options?.projectId === undefined ? {} : { projectId: options.projectId }),
      ...(options?.projectIds === undefined ? {} : { projectIds: options.projectIds }),
      ...(options?.workspaceIds === undefined ? {} : { workspaceIds: options.workspaceIds }),
      includeDeleted: options?.includeDeleted === true,
    }).pipe(NodeSqliteClient.readOnly, mapError("list"));

  const findActiveByWorktreePath: WorkspaceStoreV2["Service"]["findActiveByWorktreePath"] = (
    worktreePath,
    projectId,
  ) =>
    selectRows({
      worktreePathKey: normalizeWorktreePathKey(worktreePath),
      ...(projectId === undefined ? {} : { projectId }),
      includeDeleted: false,
    }).pipe(
      NodeSqliteClient.readOnly,
      Effect.map((rows) => Option.fromUndefinedOr(rows[0])),
      mapError("findActiveByWorktreePath"),
    );

  const apply: WorkspaceStoreV2["Service"]["apply"] = Effect.fn("WorkspaceStoreV2.apply")(
    function* (event) {
      if (event.type === "workspace.created") {
        const payload = event.payload;
        return yield* upsertRow({
          workspaceId: payload.workspaceId,
          projectId: payload.projectId,
          kind: payload.kind,
          title: payload.title,
          hasCustomTitle: payload.hasCustomTitle ?? false,
          worktreePath: payload.worktreePath,
          branch: payload.branch,
          baseRef: payload.baseRef ?? null,
          setupStatus: payload.setupStatus ?? "idle",
          setupCompletedAt: payload.setupCompletedAt ?? null,
          taskFolderRoot: payload.taskFolderRoot ?? null,
          pinnedAt: null,
          archivedAt: null,
          createdAt: payload.createdAt,
          updatedAt: payload.updatedAt,
          deletedAt: null,
        }).pipe(mapError("apply:workspace.created"));
      }

      const existing = yield* selectRows({
        workspaceId: event.payload.workspaceId,
        includeDeleted: true,
      }).pipe(
        Effect.map((rows) => rows[0]),
        mapError(`apply:${event.type}:read`),
      );
      if (existing === undefined) {
        return;
      }

      if (event.type === "workspace.updated") {
        const payload = event.payload;
        return yield* upsertRow({
          ...existing,
          title: payload.title ?? existing.title,
          hasCustomTitle:
            payload.hasCustomTitle !== undefined
              ? payload.hasCustomTitle
              : payload.title !== undefined
                ? true
                : existing.hasCustomTitle,
          worktreePath:
            payload.worktreePath === undefined ? existing.worktreePath : payload.worktreePath,
          branch: payload.branch === undefined ? existing.branch : payload.branch,
          baseRef: payload.baseRef === undefined ? existing.baseRef : payload.baseRef,
          setupStatus: payload.setupStatus ?? existing.setupStatus,
          setupCompletedAt:
            payload.setupCompletedAt === undefined
              ? existing.setupCompletedAt
              : payload.setupCompletedAt,
          taskFolderRoot:
            payload.taskFolderRoot === undefined ? existing.taskFolderRoot : payload.taskFolderRoot,
          pinnedAt: payload.pinnedAt === undefined ? existing.pinnedAt : payload.pinnedAt,
          archivedAt: payload.archivedAt === undefined ? existing.archivedAt : payload.archivedAt,
          updatedAt: payload.updatedAt,
        }).pipe(mapError("apply:workspace.updated"));
      }

      return yield* upsertRow({
        ...existing,
        updatedAt: event.payload.deletedAt,
        deletedAt: event.payload.deletedAt,
      }).pipe(mapError("apply:workspace.deleted"));
    },
  );

  const applyProjectEvent: WorkspaceStoreV2["Service"]["applyProjectEvent"] = Effect.fn(
    "WorkspaceStoreV2.applyProjectEvent",
  )(function* (event) {
    const primaryId = primaryWorkspaceId(event.payload.projectId);
    if (event.type === "project.created") {
      const payload = event.payload;
      if (!isChiefWorkspacePath(payload.workspaceRoot)) {
        return;
      }
      return yield* upsertRow({
        workspaceId: primaryId,
        projectId: payload.projectId,
        kind: "primary",
        title: payload.title,
        hasCustomTitle: false,
        worktreePath: null,
        branch: null,
        baseRef: null,
        setupStatus: "ready",
        setupCompletedAt: payload.createdAt,
        taskFolderRoot: null,
        pinnedAt: null,
        archivedAt: null,
        createdAt: payload.createdAt,
        updatedAt: payload.updatedAt,
        deletedAt: null,
      }).pipe(mapError("applyProjectEvent:project.created"));
    }

    if (event.type === "project.meta-updated") {
      const payload = event.payload;
      if (payload.title !== undefined || payload.archivedAt !== undefined) {
        yield* sql`
          UPDATE projection_workspaces
          SET
            title = CASE
              WHEN has_custom_title = 0 AND ${payload.title ?? null} IS NOT NULL
                THEN ${payload.title ?? ""}
              ELSE title
            END,
            archived_at = CASE
              WHEN ${payload.archivedAt !== undefined ? 1 : 0} = 1
                THEN ${payload.archivedAt ?? null}
              ELSE archived_at
            END,
            updated_at = ${payload.updatedAt}
          WHERE workspace_id = ${primaryId} AND deleted_at IS NULL
        `.pipe(mapError("applyProjectEvent:project.meta-updated"));
      }
      return;
    }

    if (event.type === "project.deleted") {
      yield* sql`
        UPDATE projection_workspaces
        SET deleted_at = ${event.payload.deletedAt}, updated_at = ${event.payload.deletedAt}
        WHERE project_id = ${event.payload.projectId} AND deleted_at IS NULL
      `.pipe(mapError("applyProjectEvent:project.deleted"));
    }
  });

  const getShell: WorkspaceStoreV2["Service"]["getShell"] = (workspaceId) =>
    get(workspaceId).pipe(Effect.map(Option.map(toWorkspaceShell)));

  const listShells: WorkspaceStoreV2["Service"]["listShells"] = (options) =>
    list(options).pipe(Effect.map((rows) => rows.map(toWorkspaceShell)));

  // 启动流程直接记录本机工作区的安装结果，不追加线程事件。
  // 重试可更新状态，首次完成时间由 COALESCE 保留。
  const markSetupCompleted: WorkspaceStoreV2["Service"]["markSetupCompleted"] = (input) =>
    sql`
      UPDATE projection_workspaces
      SET
        setup_status = ${input.status ?? "ready"},
        setup_completed_at = COALESCE(setup_completed_at, ${input.completedAt}),
        updated_at = ${input.completedAt}
      WHERE workspace_id = ${input.workspaceId} AND deleted_at IS NULL
    `.pipe(Effect.asVoid, mapError("markSetupCompleted"));

  const listActiveWorktreePaths: WorkspaceStoreV2["Service"]["listActiveWorktreePaths"] = sql<{
    readonly workspaceId: string;
    readonly projectId: string;
    readonly worktreePath: string;
  }>`
    SELECT
      workspace_id AS "workspaceId",
      project_id AS "projectId",
      worktree_path AS "worktreePath"
    FROM projection_workspaces
    WHERE deleted_at IS NULL
      AND worktree_path IS NOT NULL
      AND trim(worktree_path) != ''
  `.pipe(
    NodeSqliteClient.readOnly,
    Effect.map((rows) =>
      rows.map((row) => ({
        workspaceId: WorkspaceId.make(row.workspaceId),
        projectId: ProjectId.make(row.projectId),
        worktreePath: row.worktreePath,
      })),
    ),
    mapError("listActiveWorktreePaths"),
  );

  return WorkspaceStoreV2.of({
    apply,
    applyProjectEvent,
    get,
    list,
    findActiveByWorktreePath,
    getShell,
    listShells,
    markSetupCompleted,
    listActiveWorktreePaths,
  });
});

export const layer = Layer.effect(WorkspaceStoreV2, make);
