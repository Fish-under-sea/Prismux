import { CommandId, primaryWorkspaceId, ProjectId, WorkspaceId } from "@prismux/core-contracts";
import * as IdAllocator from "@prismux/provider-core/server/IdAllocator";
import { assert, it } from "@effect/vitest";
import * as NodeSqliteClient from "@prismux/core-shared/nodeSqliteClient";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as SqlClient from "effect/sql/SqlClient";

import * as GitWorkflowService from "../git/GitWorkflowService.ts";
import * as EventSink from "../orchestration-v2/EventSink.ts";
import * as EventStore from "../orchestration-v2/EventStore.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as WorkspaceStore from "../orchestration-v2/WorkspaceStore.ts";
import { runMigrations } from "../persistence/Migrations.ts";
import * as OrchestrationCommandReceipts from "../persistence/OrchestrationCommandReceipts.ts";
import * as OrchestrationEventStore from "../persistence/OrchestrationEventStore.ts";
import * as WorkspaceService from "./WorkspaceService.ts";

const makeTestLayer = () => {
  const layerDb = NodeSqliteClient.layer({ filename: ":memory:" });
  const layerInfra = Layer.mergeAll(
    OrchestrationEventStore.layer,
    OrchestrationCommandReceipts.layer,
  );
  const layerBaseStores = Layer.mergeAll(
    EventStore.layerFromOrchestrationEventStore,
    ProjectionStore.layer,
    ProjectStore.layer,
    WorkspaceStore.layer,
  ).pipe(Layer.provideMerge(layerInfra));
  const layerSink = EventSink.layer.pipe(Layer.provideMerge(layerBaseStores));
  const layerGitMock = Layer.mock(GitWorkflowService.GitWorkflowService)({
    repositoryRoot: (cwd) => Effect.succeed(cwd),
    currentBranch: () => Effect.succeed("main"),
    listLocalBranchNames: () => Effect.succeed(["main"]),
    createWorktree: (input) => {
      const refName = input.newRefName ?? "worktree-branch";
      return Effect.succeed({
        worktree: {
          path: `${input.cwd}/.worktrees/${refName.replaceAll("/", "-")}`,
          refName,
        },
      } as never);
    },
    removeWorktree: () => Effect.void,
  });
  const layerThreadsMock = Layer.mock(ThreadManagementService.ThreadManagementService)({
    dispatch: () => Effect.succeed({ storedEvents: [], receipt: {} } as never),
  });
  const layerWorkspaceSvc = WorkspaceService.layer.pipe(
    Layer.provideMerge(
      Layer.mergeAll(layerBaseStores, layerSink, IdAllocator.layer, layerGitMock, layerThreadsMock),
    ),
  );
  return layerWorkspaceSvc.pipe(Layer.provideMerge(layerDb));
};

it.effect(
  "Migration 109 creates one unique primary workspace per project and deduplicates worktrees",
  () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runMigrations({ toMigrationInclusive: 108 });

      const projectId = ProjectId.make("proj:legacy-1");
      yield* sql`
        INSERT INTO projection_projects (
          project_id, title, has_custom_title, workspace_root, default_model_selection_json,
          default_thread_env_mode, auto_pull, favicon_path, project_icon_json,
          scripts_json, tracked_folders_json, pinned_at, archived_at, created_at, updated_at, deleted_at
        ) VALUES (
          ${projectId}, 'dsh-wallpaper-engine', 0, '/repo/dsh', NULL,
          NULL, 0, NULL, NULL,
          '[]', '[]', NULL, NULL, '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z', NULL
        )
      `;

      // Two primary-directory threads on DIFFERENT branches must merge into ONE primary workspace.
      const insertThread = (id: string, branch: string | null, worktreePath: string | null) => sql`
        INSERT INTO orchestration_v2_projection_threads (
          thread_id, project_id, title, default_provider, provider_instance_id,
          runtime_mode, interaction_mode, active_provider_thread_id,
          created_at, updated_at, archived_at, deleted_at, payload_json
        ) VALUES (
          ${id}, ${projectId}, ${id}, 'antigravity', 'antigravity',
          'full-access', 'default', NULL,
          '2026-01-02T00:00:00.000Z', '2026-01-02T00:00:00.000Z', NULL, NULL,
          ${JSON.stringify({ id, projectId, branch, worktreePath })}
        )
      `;
      yield* insertThread("t-main-1", "main", null);
      yield* insertThread("t-main-2", "fix/500-506-batch-import-badges", null);
      yield* insertThread("t-wt-1", "feat/alpha", "/repo/.wt/alpha");
      yield* insertThread("t-wt-2", "feat/alpha", "/repo/.wt/alpha/");

      yield* runMigrations();

      const store = yield* WorkspaceStore.WorkspaceStoreV2;
      const list = yield* store.list({ projectId });
      assert.equal(list.length, 2);
      assert.equal(list[0]?.workspaceId, primaryWorkspaceId(projectId));
      assert.equal(list[0]?.kind, "primary");
      assert.equal(list[1]?.kind, "worktree");
      assert.equal(list[1]?.worktreePath, "/repo/.wt/alpha");

      const assigned = yield* sql<{
        readonly thread_id: string;
        readonly workspace_id: string | null;
        readonly json_ws: string | null;
      }>`
        SELECT thread_id, workspace_id, json_extract(payload_json, '$.workspaceId') AS json_ws
        FROM orchestration_v2_projection_threads
        ORDER BY thread_id ASC
      `;
      const byId = new Map(assigned.map((row) => [row.thread_id, row]));
      assert.equal(byId.get("t-main-1")?.workspace_id, primaryWorkspaceId(projectId));
      assert.equal(byId.get("t-main-2")?.workspace_id, primaryWorkspaceId(projectId));
      assert.equal(byId.get("t-main-2")?.json_ws, primaryWorkspaceId(projectId));
      assert.equal(byId.get("t-wt-1")?.workspace_id, list[1]?.workspaceId);
      assert.equal(byId.get("t-wt-2")?.workspace_id, list[1]?.workspaceId);
    }).pipe(Effect.provide(makeTestLayer())),
);

it.effect(
  "WorkspaceService creates logical and worktree workspaces, blocks Chief workspace & primary deletion",
  () =>
    Effect.gen(function* () {
      yield* runMigrations();
      const sink = yield* EventSink.EventSinkV2;
      const store = yield* WorkspaceStore.WorkspaceStoreV2;
      const service = yield* WorkspaceService.WorkspaceService;
      const events = yield* OrchestrationEventStore.OrchestrationEventStore;

      const projectId = ProjectId.make("proj:app");
      const chiefProjectId = ProjectId.make("proj:chief");
      const now = "2026-06-01T00:00:00.000Z";

      yield* sink.commitProjectCommand({
        commandId: CommandId.make("cmd:p1"),
        projectId,
        commandType: "project.create",
        acceptedAt: DateTime.makeUnsafe(now),
        event: {
          eventId: "ev:p1" as never,
          aggregateKind: "project",
          aggregateId: projectId,
          type: "project.created",
          occurredAt: now,
          commandId: CommandId.make("cmd:p1"),
          causationEventId: null,
          correlationId: CommandId.make("cmd:p1"),
          metadata: {},
          payload: {
            projectId,
            title: "MyApp",
            workspaceRoot: "/work/myapp",
            defaultModelSelection: null,
            scripts: [],
            createdAt: now,
            updatedAt: now,
          },
        },
      });

      // Project creation automatically spawned its primary workspace & event.
      const primary = yield* store.get(primaryWorkspaceId(projectId));
      assert.isTrue(Option.isSome(primary));
      assert.equal(Option.getOrThrow(primary).kind, "primary");

      // Create a named worktree workspace.
      const wt = yield* service.create({
        commandId: CommandId.make("cmd:ws-wt"),
        workspaceId: WorkspaceId.make("ws:11"),
        projectId,
        kind: "worktree",
        title: "11",
      });
      assert.equal(wt.kind, "worktree");
      assert.equal(wt.title, "11");
      assert.isTrue(wt.worktreePath !== null && wt.worktreePath.includes("prismux-11"));
      assert.equal(wt.branch, "prismux/11");

      // Create a logical workspace sharing the project directory.
      const logical = yield* service.create({
        commandId: CommandId.make("cmd:ws-logical"),
        workspaceId: WorkspaceId.make("ws:design"),
        projectId,
        kind: "logical",
        title: "Design Exploration",
      });
      assert.equal(logical.kind, "logical");
      assert.equal(logical.worktreePath, null);
      assert.equal(logical.title, "Design Exploration");

      // Rename logical workspace.
      const renamed = yield* service.update({
        commandId: CommandId.make("cmd:ws-rename"),
        workspaceId: logical.id,
        title: "Architecture Specs",
      });
      assert.equal(renamed.title, "Architecture Specs");
      assert.isTrue(renamed.hasCustomTitle);

      // Primary workspace cannot be deleted.
      const deletePrimaryExit = yield* Effect.exit(
        service.delete({
          commandId: CommandId.make("cmd:ws-del-primary"),
          workspaceId: primaryWorkspaceId(projectId),
        }),
      );
      assert.equal(deletePrimaryExit._tag, "Failure");

      // Non-primary logical workspace can be deleted.
      yield* service.delete({
        commandId: CommandId.make("cmd:ws-del-logical"),
        workspaceId: logical.id,
      });
      const afterDelete = yield* store.get(logical.id);
      assert.isTrue(Option.isNone(afterDelete));

      // Chief Secretary workspace must reject creating extra workspaces.
      yield* sink.commitProjectCommand({
        commandId: CommandId.make("cmd:chief"),
        projectId: chiefProjectId,
        commandType: "project.create",
        acceptedAt: DateTime.makeUnsafe(now),
        event: {
          eventId: "ev:chief" as never,
          aggregateKind: "project",
          aggregateId: chiefProjectId,
          type: "project.created",
          occurredAt: now,
          commandId: CommandId.make("cmd:chief"),
          causationEventId: null,
          correlationId: CommandId.make("cmd:chief"),
          metadata: {},
          payload: {
            projectId: chiefProjectId,
            title: "Chief",
            workspaceRoot: "C:\\Users\\Fish\\.prismux\\chief-workspace",
            defaultModelSelection: null,
            scripts: [],
            createdAt: now,
            updatedAt: now,
          },
        },
      });
      const chiefCreateExit = yield* Effect.exit(
        service.create({
          commandId: CommandId.make("cmd:chief-ws"),
          workspaceId: WorkspaceId.make("ws:chief-illegal"),
          projectId: chiefProjectId,
          kind: "logical",
          title: "Illegal",
        }),
      );
      assert.equal(chiefCreateExit._tag, "Failure");

      // Application sequence advances across project + workspace events seamlessly.
      const latestSeq = yield* events.latestApplicationSequence;
      assert.isTrue(latestSeq >= 6);
    }).pipe(Effect.provide(makeTestLayer())),
);
