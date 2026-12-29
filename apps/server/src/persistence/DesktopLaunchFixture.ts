// @effect-diagnostics nodeBuiltinImport:off - standalone fixture generator invoked from smoke scripts.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeSqliteClient from "@prismux/core-shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

import { runMigrations } from "./Migrations.ts";

export const DESKTOP_LAUNCH_FIXTURE_CONSTANTS = {
  PROJECT_ID: "launch-check-project",
  PROJECT_TITLE: "Launch Check",
  WORKSPACE_ID: "primary:launch-check-project",
  WORKSPACE_ROOT: "/tmp/prismux-launch-check-workspace",
  THREAD_ID: "launch-check-thread",
  THREAD_TITLE: "Release launch check",
  THREAD_USER_MESSAGE: "Does the release open?",
  THREAD_MESSAGE: "The release opens and shows this thread.",
  OTHER_THREAD_ID: "launch-check-other",
  OTHER_THREAD_TITLE: "Second thread",
  OTHER_THREAD_MESSAGE: "A second thread so the sidebar has a list.",
} as const;

const T0 = "2026-10-27T10:00:00.000Z";
const T1 = "2026-10-27T10:01:00.000Z";
const IMPORT_SHELL_AT = "2026-10-27T11:05:09.961Z";
const IMPORT_OTHER_AT = "2026-10-27T11:05:10.000Z";
const IMPORT_MAIN_AT = "2026-10-27T11:05:10.039Z";
const META_UPDATED_AT = "2026-10-27T11:05:09.977Z";

const MODEL_SELECTION = { instanceId: "codex", model: "gpt-5.4" } as const;
const MODEL_SELECTION_JSON = JSON.stringify(MODEL_SELECTION);

function buildThreadPayload(input: {
  readonly id: string;
  readonly title: string;
  readonly updatedAt: string;
  readonly autoSettleDisabledAt: string | null;
}) {
  return JSON.stringify({
    createdBy: "system",
    creationSource: "server",
    id: input.id,
    projectId: DESKTOP_LAUNCH_FIXTURE_CONSTANTS.PROJECT_ID,
    workspaceId: DESKTOP_LAUNCH_FIXTURE_CONSTANTS.WORKSPACE_ID,
    title: input.title,
    providerInstanceId: "codex",
    modelSelection: MODEL_SELECTION,
    runtimeMode: "full-access",
    interactionMode: "default",
    branch: null,
    worktreePath: null,
    linkedPullRequest: null,
    pullRequests: [],
    branchPullRequest: null,
    activeProviderThreadId: null,
    historyOrigin: "v1_import",
    lineage: {
      parentThreadId: null,
      relationshipToParent: null,
      rootThreadId: input.id,
    },
    forkedFrom: null,
    createdAt: T0,
    updatedAt: input.updatedAt,
    archivedAt: null,
    settledOverride: null,
    settledAt: null,
    unsettledAt: null,
    snoozedUntil: null,
    snoozedAt: null,
    pinnedAt: null,
    autoSettleDisabledAt: input.autoSettleDisabledAt,
    pinOrderKey: null,
    activeOrderKey: null,
    lastVisitedAt: null,
    deletedAt: null,
  });
}

function buildMessagePayload(input: {
  readonly id: string;
  readonly threadId: string;
  readonly role: "user" | "assistant";
  readonly createdBy: "user" | "agent";
  readonly text: string;
  readonly timestamp: string;
}) {
  return JSON.stringify({
    createdBy: input.createdBy,
    creationSource: "server",
    id: input.id,
    threadId: input.threadId,
    runId: null,
    nodeId: null,
    role: input.role,
    text: input.text,
    attachments: [],
    streaming: false,
    createdAt: input.timestamp,
    updatedAt: input.timestamp,
  });
}

function buildTurnItemPayload(input: {
  readonly id: string;
  readonly threadId: string;
  readonly messageId: string;
  readonly ordinal: number;
  readonly type: "user_message" | "assistant_message";
  readonly text: string;
  readonly timestamp: string;
}) {
  const base = {
    id: input.id,
    threadId: input.threadId,
    runId: null,
    nodeId: null,
    providerThreadId: null,
    providerTurnId: null,
    nativeItemRef: null,
    parentItemId: null,
    ordinal: input.ordinal,
    status: "completed",
    title: null,
    startedAt: input.timestamp,
    completedAt: input.timestamp,
    updatedAt: input.timestamp,
  };
  if (input.type === "user_message") {
    return JSON.stringify({
      ...base,
      createdBy: "user",
      creationSource: "server",
      type: "user_message",
      messageId: input.messageId,
      inputIntent: "turn_start",
      text: input.text,
      attachments: [],
    });
  }
  return JSON.stringify({
    ...base,
    type: "assistant_message",
    messageId: input.messageId,
    text: input.text,
    streaming: false,
  });
}

/**
 * 向已完成当前最新 Schema 迁移的 SQLite 数据库写入桌面启动冒烟夹具数据：
 * 1 个项目、1 个主工作区、2 个会话与 3 条消息（FTS5 与计数表由真实触发器自动维护）。
 */
export const seedDesktopLaunchFixture = Effect.fn("DesktopLaunchFixture.seed")(function* (
  sql: SqlClient.SqlClient,
) {
  const c = DESKTOP_LAUNCH_FIXTURE_CONSTANTS;
  const otherThreadCreatedPayload = buildThreadPayload({
    id: c.OTHER_THREAD_ID,
    title: c.OTHER_THREAD_TITLE,
    updatedAt: T0,
    autoSettleDisabledAt: T0,
  });
  const otherThreadShellPayload = buildThreadPayload({
    id: c.OTHER_THREAD_ID,
    title: c.OTHER_THREAD_TITLE,
    updatedAt: T0,
    autoSettleDisabledAt: null,
  });
  const mainThreadCreatedPayload = buildThreadPayload({
    id: c.THREAD_ID,
    title: c.THREAD_TITLE,
    updatedAt: T1,
    autoSettleDisabledAt: T0,
  });
  const mainThreadShellPayload = buildThreadPayload({
    id: c.THREAD_ID,
    title: c.THREAD_TITLE,
    updatedAt: T1,
    autoSettleDisabledAt: null,
  });

  const otherUserMsgPayload = buildMessagePayload({
    id: "launch-check-other-user",
    threadId: c.OTHER_THREAD_ID,
    role: "user",
    createdBy: "user",
    text: c.OTHER_THREAD_MESSAGE,
    timestamp: T0,
  });
  const mainUserMsgPayload = buildMessagePayload({
    id: "launch-check-user",
    threadId: c.THREAD_ID,
    role: "user",
    createdBy: "user",
    text: c.THREAD_USER_MESSAGE,
    timestamp: T0,
  });
  const mainAssistantMsgPayload = buildMessagePayload({
    id: "launch-check-assistant",
    threadId: c.THREAD_ID,
    role: "assistant",
    createdBy: "agent",
    text: c.THREAD_MESSAGE,
    timestamp: T1,
  });

  const otherUserItemId = "migration:v1:turn-item:launch-check-other-user";
  const mainUserItemId = "migration:v1:turn-item:launch-check-user";
  const mainAssistantItemId = "migration:v1:turn-item:launch-check-assistant";

  const otherUserItemPayload = buildTurnItemPayload({
    id: otherUserItemId,
    threadId: c.OTHER_THREAD_ID,
    messageId: "launch-check-other-user",
    ordinal: 1,
    type: "user_message",
    text: c.OTHER_THREAD_MESSAGE,
    timestamp: T0,
  });
  const mainUserItemPayload = buildTurnItemPayload({
    id: mainUserItemId,
    threadId: c.THREAD_ID,
    messageId: "launch-check-user",
    ordinal: 1,
    type: "user_message",
    text: c.THREAD_USER_MESSAGE,
    timestamp: T0,
  });
  const mainAssistantItemPayload = buildTurnItemPayload({
    id: mainAssistantItemId,
    threadId: c.THREAD_ID,
    messageId: "launch-check-assistant",
    ordinal: 2,
    type: "assistant_message",
    text: c.THREAD_MESSAGE,
    timestamp: T1,
  });

  yield* sql.withTransaction(
    Effect.gen(function* () {
      yield* sql`
        INSERT INTO projection_projects (
          project_id, title, workspace_root, scripts_json, created_at, updated_at,
          default_model_selection_json, auto_pull, has_custom_title, tracked_folders_json
        )
        VALUES (
          ${c.PROJECT_ID}, ${c.PROJECT_TITLE}, ${c.WORKSPACE_ROOT}, '[]', ${T0}, ${T1},
          ${MODEL_SELECTION_JSON}, 0, 0, '[]'
        )
      `;

      yield* sql`
        INSERT INTO projection_workspaces (
          workspace_id, project_id, kind, title, has_custom_title,
          setup_status, setup_completed_at, created_at, updated_at
        )
        VALUES (
          ${c.WORKSPACE_ID}, ${c.PROJECT_ID}, 'primary', ${c.PROJECT_TITLE}, 0,
          'ready', ${T0}, ${T0}, ${T1}
        )
      `;

      const events: ReadonlyArray<{
        readonly eventId: string;
        readonly streamId: string;
        readonly streamVersion: number;
        readonly eventType: string;
        readonly occurredAt: string;
        readonly payloadJson: string;
        readonly metadataJson: string;
      }> = [
        {
          eventId: "migration:v1:thread:launch-check-other:created",
          streamId: c.OTHER_THREAD_ID,
          streamVersion: 0,
          eventType: "thread.created",
          occurredAt: T0,
          payloadJson: otherThreadCreatedPayload,
          metadataJson: '{"providerInstanceId":"codex"}',
        },
        {
          eventId: "migration:v1:message:launch-check-other-user",
          streamId: c.OTHER_THREAD_ID,
          streamVersion: 1,
          eventType: "message.updated",
          occurredAt: T0,
          payloadJson: otherUserMsgPayload,
          metadataJson: "{}",
        },
        {
          eventId: otherUserItemId,
          streamId: c.OTHER_THREAD_ID,
          streamVersion: 2,
          eventType: "turn-item.updated",
          occurredAt: T0,
          payloadJson: otherUserItemPayload,
          metadataJson: "{}",
        },
        {
          eventId: "migration:v1:thread:launch-check-other:shell",
          streamId: c.OTHER_THREAD_ID,
          streamVersion: 3,
          eventType: "thread.metadata-updated",
          occurredAt: T0,
          payloadJson: otherThreadShellPayload,
          metadataJson: '{"providerInstanceId":"codex"}',
        },
        {
          eventId: "migration:v1:thread:launch-check-thread:created",
          streamId: c.THREAD_ID,
          streamVersion: 0,
          eventType: "thread.created",
          occurredAt: T0,
          payloadJson: mainThreadCreatedPayload,
          metadataJson: '{"providerInstanceId":"codex"}',
        },
        {
          eventId: "migration:v1:message:launch-check-user",
          streamId: c.THREAD_ID,
          streamVersion: 1,
          eventType: "message.updated",
          occurredAt: T0,
          payloadJson: mainUserMsgPayload,
          metadataJson: "{}",
        },
        {
          eventId: mainUserItemId,
          streamId: c.THREAD_ID,
          streamVersion: 2,
          eventType: "turn-item.updated",
          occurredAt: T0,
          payloadJson: mainUserItemPayload,
          metadataJson: "{}",
        },
        {
          eventId: "migration:v1:message:launch-check-assistant",
          streamId: c.THREAD_ID,
          streamVersion: 3,
          eventType: "message.updated",
          occurredAt: T1,
          payloadJson: mainAssistantMsgPayload,
          metadataJson: "{}",
        },
        {
          eventId: mainAssistantItemId,
          streamId: c.THREAD_ID,
          streamVersion: 4,
          eventType: "turn-item.updated",
          occurredAt: T1,
          payloadJson: mainAssistantItemPayload,
          metadataJson: "{}",
        },
        {
          eventId: "migration:v1:thread:launch-check-thread:shell",
          streamId: c.THREAD_ID,
          streamVersion: 5,
          eventType: "thread.metadata-updated",
          occurredAt: T1,
          payloadJson: mainThreadShellPayload,
          metadataJson: '{"providerInstanceId":"codex"}',
        },
      ];

      for (const event of events) {
        yield* sql`
          INSERT INTO orchestration_events (
            event_id, aggregate_kind, stream_id, stream_version, event_type,
            occurred_at, actor_kind, payload_json, metadata_json, application_event_version
          )
          VALUES (
            ${event.eventId}, 'thread', ${event.streamId}, ${event.streamVersion}, ${event.eventType},
            ${event.occurredAt}, 'server', ${event.payloadJson}, ${event.metadataJson}, 2
          )
        `;
      }

      yield* sql`
        INSERT INTO orchestration_v2_projection_metadata (
          projection_name, schema_version, last_sequence, updated_at
        )
        VALUES ('thread-projections', 2, 10, ${META_UPDATED_AT})
        ON CONFLICT (projection_name) DO UPDATE SET
          schema_version = excluded.schema_version,
          last_sequence = excluded.last_sequence,
          updated_at = excluded.updated_at
      `;

      yield* sql`
        INSERT INTO orchestration_v2_projection_threads (
          thread_id, project_id, title, default_provider, runtime_mode, interaction_mode,
          created_at, updated_at, payload_json, provider_instance_id, workspace_id
        )
        VALUES
          (${c.OTHER_THREAD_ID}, ${c.PROJECT_ID}, ${c.OTHER_THREAD_TITLE}, 'codex', 'full-access', 'default',
            ${T0}, ${T0}, ${otherThreadShellPayload}, 'codex', ${c.WORKSPACE_ID}),
          (${c.THREAD_ID}, ${c.PROJECT_ID}, ${c.THREAD_TITLE}, 'codex', 'full-access', 'default',
            ${T0}, ${T1}, ${mainThreadShellPayload}, 'codex', ${c.WORKSPACE_ID})
      `;

      yield* sql`
        INSERT INTO orchestration_v2_projection_messages (
          message_id, thread_id, role, streaming, created_at, updated_at, payload_json
        )
        VALUES
          ('launch-check-other-user', ${c.OTHER_THREAD_ID}, 'user', 0, ${T0}, ${T0}, ${otherUserMsgPayload}),
          ('launch-check-user', ${c.THREAD_ID}, 'user', 0, ${T0}, ${T0}, ${mainUserMsgPayload}),
          ('launch-check-assistant', ${c.THREAD_ID}, 'assistant', 0, ${T1}, ${T1}, ${mainAssistantMsgPayload})
      `;

      yield* sql`
        INSERT INTO orchestration_v2_projection_turn_items (
          turn_item_id, thread_id, ordinal, type, status, updated_at, payload_json
        )
        VALUES
          (${otherUserItemId}, ${c.OTHER_THREAD_ID}, 1, 'user_message', 'completed', ${T0}, ${otherUserItemPayload}),
          (${mainUserItemId}, ${c.THREAD_ID}, 1, 'user_message', 'completed', ${T0}, ${mainUserItemPayload}),
          (${mainAssistantItemId}, ${c.THREAD_ID}, 2, 'assistant_message', 'completed', ${T1}, ${mainAssistantItemPayload})
      `;

      yield* sql`
        INSERT INTO orchestration_v2_turn_item_positions (thread_id, turn_item_id, ordinal)
        VALUES
          (${c.OTHER_THREAD_ID}, ${otherUserItemId}, 1),
          (${c.THREAD_ID}, ${mainUserItemId}, 1),
          (${c.THREAD_ID}, ${mainAssistantItemId}, 2)
      `;

      yield* sql`
        INSERT INTO orchestration_v2_legacy_imports (
          thread_id, source_updated_at, shell_imported_at, transcript_imported_at, imported_message_count
        )
        VALUES
          (${c.OTHER_THREAD_ID}, ${T0}, ${IMPORT_SHELL_AT}, ${IMPORT_OTHER_AT}, 1),
          (${c.THREAD_ID}, ${T1}, ${IMPORT_SHELL_AT}, ${IMPORT_MAIN_AT}, 2)
      `;

      yield* sql`
        INSERT INTO projection_threads (
          thread_id, project_id, title, latest_turn_id, created_at, updated_at,
          runtime_mode, interaction_mode, model_selection_json,
          latest_user_message_at, auto_settle_disabled_at
        )
        VALUES
          (${c.THREAD_ID}, ${c.PROJECT_ID}, ${c.THREAD_TITLE}, 'launch-check-turn', ${T0}, ${T1},
            'full-access', 'default', ${MODEL_SELECTION_JSON}, ${T0}, ${T0}),
          (${c.OTHER_THREAD_ID}, ${c.PROJECT_ID}, ${c.OTHER_THREAD_TITLE}, 'launch-check-other-turn', ${T0}, ${T0},
            'full-access', 'default', ${MODEL_SELECTION_JSON}, ${T0}, ${T0})
      `;

      yield* sql`
        INSERT INTO projection_thread_messages (
          message_id, thread_id, turn_id, role, text, is_streaming, created_at, updated_at
        )
        VALUES
          ('launch-check-user', ${c.THREAD_ID}, 'launch-check-turn', 'user', ${c.THREAD_USER_MESSAGE}, 0, ${T0}, ${T0}),
          ('launch-check-assistant', ${c.THREAD_ID}, 'launch-check-turn', 'assistant', ${c.THREAD_MESSAGE}, 0, ${T1}, ${T1}),
          ('launch-check-other-user', ${c.OTHER_THREAD_ID}, 'launch-check-other-turn', 'user', ${c.OTHER_THREAD_MESSAGE}, 0, ${T0}, ${T0})
      `;
    }),
  );
});

/**
 * 在目标路径动态创建并灌入基于当前最新 Schema 的桌面启动冒烟夹具 SQLite 数据库。
 */
export async function createDesktopLaunchFixtureDatabase(targetPath: string): Promise<void> {
  const resolved = NodePath.resolve(targetPath);
  NodeFS.mkdirSync(NodePath.dirname(resolved), { recursive: true });
  for (const suffix of ["", "-wal", "-shm"]) {
    NodeFS.rmSync(`${resolved}${suffix}`, { force: true });
  }

  const program = Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`PRAGMA busy_timeout = 5000;`;
    yield* sql`PRAGMA foreign_keys = ON;`;
    yield* sql`PRAGMA auto_vacuum = INCREMENTAL;`;
    yield* sql`PRAGMA journal_mode = WAL;`;
    yield* sql`PRAGMA synchronous = NORMAL;`;
    yield* runMigrations();
    yield* seedDesktopLaunchFixture(sql);
    yield* sql`PRAGMA wal_checkpoint(TRUNCATE);`;
  }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: resolved })));

  await Effect.runPromise(program);
}
