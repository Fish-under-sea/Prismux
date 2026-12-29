import type { ThreadId } from "@prismux/core-contracts";
import * as NodeSqliteClient from "@prismux/core-shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import type * as SqlClient from "effect/sql/SqlClient";
import {
  IMPORT_EVENT_PREFIX,
  importedTurnItemId,
  type LegacyMessageRow,
  type LegacyRepairRow,
  type LegacyThreadRow,
} from "./legacyRecords.ts";

interface LegacyImportRow {
  readonly thread_id: string;
  readonly transcript_imported_at: string | null;
}

/** 保留旧表读取与迁移进度写入，V2 业务事件仍统一由 EventSink 提交。 */
export function makeLegacyQueries(sql: SqlClient.SqlClient) {
  const threadColumns = sql`
    thread.thread_id,
    thread.project_id,
    thread.title,
    thread.model_selection_json,
    thread.runtime_mode,
    thread.interaction_mode,
    thread.branch,
    thread.worktree_path,
    thread.created_at,
    thread.updated_at,
    thread.archived_at,
    thread.settled_override,
    thread.settled_at,
    thread.unsettled_at,
    thread.snoozed_until,
    thread.snoozed_at,
    thread.pinned_at,
    thread.auto_settle_disabled_at,
    thread.pin_order_key,
    (
      SELECT json_group_array(json_object(
        'host', pr.host, 'repository', pr.repository, 'number', pr.number,
        'url', pr.url, 'source', pr.source, 'linkedAt', pr.linked_at,
        'snapshot', json(pr.snapshot_json), 'stack', json(pr.stack_json)
      ))
      FROM projection_thread_pull_requests pr
      WHERE pr.thread_id = thread.thread_id
    ) AS pull_requests_json,
    thread.linked_pull_request_json,
    thread.branch_pull_request_json,
    thread.active_order_key,
    thread.deleted_at
  `;

  const missingV2Thread = sql`NOT EXISTS (
    SELECT 1
    FROM orchestration_events AS event INDEXED BY orchestration_events_v2_created_threads_idx
    WHERE event.application_event_version = 2
      AND event.aggregate_kind = 'thread'
      AND event.stream_id = thread.thread_id
      AND event.event_type = 'thread.created'
  )`;

  const pendingThreadCount = sql<{ readonly count: number }>`
    SELECT COUNT(*) AS count
    FROM (
      SELECT thread.thread_id
      FROM projection_threads AS thread
      WHERE ${missingV2Thread}
      UNION
      SELECT legacy_import.thread_id
      FROM orchestration_v2_legacy_imports AS legacy_import
      WHERE legacy_import.transcript_imported_at IS NULL
    )
  `.pipe(
    NodeSqliteClient.readOnly,
    Effect.map((rows) => rows[0]?.count ?? 0),
  );

  const repairCandidates = sql<LegacyRepairRow>`
    SELECT ${threadColumns}, projection.payload_json
    FROM orchestration_v2_legacy_imports AS legacy_import
    INNER JOIN projection_threads AS thread
      ON thread.thread_id = legacy_import.thread_id
    INNER JOIN orchestration_v2_projection_threads AS projection
      ON projection.thread_id = legacy_import.thread_id
    WHERE json_type(projection.payload_json, '$.pinnedAt') IS NULL
       OR json_type(projection.payload_json, '$.pinOrderKey') IS NULL
       OR json_type(projection.payload_json, '$.snoozedUntil') IS NULL
       OR json_type(projection.payload_json, '$.snoozedAt') IS NULL
       OR json_type(projection.payload_json, '$.unsettledAt') IS NULL
       OR json_type(projection.payload_json, '$.linkedPullRequest') IS NULL
       OR json_type(projection.payload_json, '$.pullRequests') IS NULL
       OR json_type(projection.payload_json, '$.branchPullRequest') IS NULL
       OR json_type(projection.payload_json, '$.activeOrderKey') IS NULL
    ORDER BY thread.created_at ASC, thread.thread_id ASC
  `.pipe(NodeSqliteClient.readOnly);

  const missingShells = sql<LegacyThreadRow>`
    SELECT ${threadColumns}
    FROM projection_threads AS thread
    WHERE ${missingV2Thread}
    ORDER BY thread.created_at ASC, thread.thread_id ASC
  `.pipe(NodeSqliteClient.readOnly);

  const listMessages = (threadId: ThreadId) =>
    sql<LegacyMessageRow>`
      SELECT
        message_id,
        thread_id,
        role,
        text,
        attachments_json,
        context_json,
        is_streaming,
        created_at,
        updated_at,
        ROW_NUMBER() OVER (
          PARTITION BY thread_id
          ORDER BY created_at ASC, message_id ASC
        ) AS ordinal
      FROM projection_thread_messages
      WHERE thread_id = ${threadId}
        AND role IN ('user', 'assistant')
      ORDER BY created_at ASC, message_id ASC
    `.pipe(NodeSqliteClient.readOnly);

  const latestMessage = (threadId: ThreadId, source: "user" | "conversation") =>
    sql<LegacyMessageRow>`
      SELECT
        message.message_id,
        message.thread_id,
        message.role,
        message.text,
        message.attachments_json,
        message.context_json,
        message.is_streaming,
        message.created_at,
        message.updated_at,
        (
          SELECT COUNT(*)
          FROM projection_thread_messages AS earlier
          WHERE earlier.thread_id = message.thread_id
            AND earlier.role IN ('user', 'assistant')
            AND (
              earlier.created_at < message.created_at
              OR (
                earlier.created_at = message.created_at
                AND earlier.message_id <= message.message_id
              )
            )
        ) AS ordinal
      FROM projection_thread_messages AS message
      WHERE message.thread_id = ${threadId}
        AND ${source === "user" ? sql`message.role = 'user'` : sql`message.role IN ('user', 'assistant')`}
      ORDER BY message.created_at DESC, message.message_id DESC
      LIMIT 1
    `.pipe(NodeSqliteClient.readOnly);

  const listShellMessages = Effect.fn("LegacyV1ThreadImporter.listShellMessages")(function* (
    threadId: ThreadId,
  ) {
    const latest = yield* latestMessage(threadId, "conversation");
    const latestUser = yield* latestMessage(threadId, "user");
    return [latestUser[0], latest[0]].filter(
      (message, index, selected): message is LegacyMessageRow =>
        message !== undefined &&
        selected.findIndex((candidate) => candidate?.message_id === message.message_id) === index,
    );
  });

  // 预览消息先落位，补载时沿用源表的序号。不能用实时消息的追加分配策略。
  const reservePositions = (threadId: ThreadId, messages: ReadonlyArray<LegacyMessageRow>) =>
    Effect.forEach(
      messages,
      (message) => sql`
        INSERT INTO orchestration_v2_turn_item_positions (thread_id, turn_item_id, ordinal)
        VALUES (${threadId}, ${importedTurnItemId(message.message_id)}, ${message.ordinal})
        ON CONFLICT(thread_id, turn_item_id) DO NOTHING
      `,
      { discard: true },
    );

  const recordShell = (
    threadId: ThreadId,
    sourceUpdatedAt: string,
    importedAt: string,
    messageCount: number,
  ) => sql`
    INSERT INTO orchestration_v2_legacy_imports (
      thread_id,
      source_updated_at,
      shell_imported_at,
      transcript_imported_at,
      imported_message_count,
      last_error
    )
    VALUES (${threadId}, ${sourceUpdatedAt}, ${importedAt}, NULL, ${messageCount}, NULL)
    ON CONFLICT(thread_id) DO NOTHING
  `;

  const getTranscriptStatus = (threadId: ThreadId) =>
    sql<LegacyImportRow>`
      SELECT thread_id, transcript_imported_at
      FROM orchestration_v2_legacy_imports
      WHERE thread_id = ${threadId}
      LIMIT 1
    `.pipe(NodeSqliteClient.readOnly);

  // 走事件索引跳过旧版事件，无需扫描负载。
  const importedMessages = (threadId: ThreadId) =>
    sql<{ readonly event_id: string }>`
      SELECT event_id
      FROM orchestration_events INDEXED BY idx_orchestration_events_agent_stream_sequence
      WHERE application_event_version = 2
        AND aggregate_kind = 'thread'
        AND stream_id = ${threadId}
        AND event_id LIKE ${`${IMPORT_EVENT_PREFIX}:message:%`}
    `.pipe(NodeSqliteClient.readOnly);

  const recordTranscript = (threadId: ThreadId, now: string, messageCount: number) => sql`
    UPDATE orchestration_v2_legacy_imports
    SET
      transcript_imported_at = ${now},
      imported_message_count = ${messageCount},
      last_error = NULL
    WHERE thread_id = ${threadId}
  `;

  const pendingTranscripts = sql<LegacyImportRow>`
    SELECT thread_id, transcript_imported_at
    FROM orchestration_v2_legacy_imports
    WHERE transcript_imported_at IS NULL
    ORDER BY shell_imported_at ASC, thread_id ASC
  `.pipe(NodeSqliteClient.readOnly);

  const markFailed = (threadId: string) => sql`
    UPDATE orchestration_v2_legacy_imports
    SET last_error = 'Transcript hydration failed; retry on next open.'
    WHERE thread_id = ${threadId}
  `;

  return {
    pendingThreadCount,
    repairCandidates,
    missingShells,
    listMessages,
    listShellMessages,
    reservePositions,
    recordShell,
    getTranscriptStatus,
    importedMessages,
    recordTranscript,
    pendingTranscripts,
    markFailed,
  };
}
