import { NodeId, pendingGuestMessageCount, RunId, ThreadId } from "@prismux/core-contracts";
import { derivePendingBackgroundWork } from "@prismux/core-shared/orchestrationV2PendingBackgroundWork";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import type * as SqlClient from "effect/sql/SqlClient";
import { threadPullRequestsOf } from "../../../sourceControl/threadPullRequests.ts";
import { ProjectionStoreSetupError } from "../../ProjectionStoreErrors.ts";
import type {
  AgentAwarenessThread,
  ProjectionSettlementCandidate,
  ProjectionStoreV2Shape,
  ProjectionThreadPullRequests,
} from "../ProjectionContracts.ts";
import type { makeProjectionQueries } from "../ProjectionQueries.ts";
import {
  type PayloadRow,
  decodePullRequestThread,
  decodeThreadPayload,
  shellSnapshotReadError,
} from "../ProjectionSchemaCodecs.ts";
import { shellStatusFromStoredRunStatus } from "./shellDerivation.ts";
import type { makeShellSnapshotAssembler } from "./shellSnapshotAssembler.ts";
import type { makeShellSqlQueries } from "./shellSqlQueries.ts";
import type { SettlementThreadRow } from "./shellTypes.ts";

/** 构建自动结项候选、远端委派任务、Pull Request 快照与 Agent 感知快照查询。 */
export function makeShellAuxiliarySnapshots(
  sql: SqlClient.SqlClient,
  projectionQueries: ReturnType<typeof makeProjectionQueries>,
  shellQueries: ReturnType<typeof makeShellSqlQueries>,
  shellThreadStateFromRow: ReturnType<typeof makeShellSnapshotAssembler>["shellThreadStateFromRow"],
) {
  const { isIdleCompactionMessage, isSilentShellRun } = projectionQueries;
  const {
    selectShellThreadRows,
    selectShellProviderThreadRows,
    selectShellPendingTurnItemRows,
    pendingBackgroundDataByThreadId,
  } = shellQueries;

  const getSettlementCandidates: ProjectionStoreV2Shape["getSettlementCandidates"] = (threadId) =>
    sql
      .withTransaction(
        Effect.gen(function* () {
          const rows = yield* sql<SettlementThreadRow>`
            SELECT t.thread_id, t.payload_json,
              r.run_id AS latest_run_id,
              r.status AS latest_run_status,
              r.requested_at AS latest_run_requested_at,
              json_extract(r.payload_json, '$.startedAt') AS latest_run_started_at,
              r.completed_at AS latest_run_completed_at,
              (
                SELECT message.updated_at
                FROM orchestration_v2_projection_messages message
                WHERE message.thread_id = t.thread_id AND message.role = 'user'
                  AND NOT ${isIdleCompactionMessage("message")}
                ORDER BY message.updated_at DESC, message.message_id DESC
                LIMIT 1
              ) AS latest_user_message_at,
              (
                SELECT message.updated_at
                FROM orchestration_v2_projection_messages message
                WHERE message.thread_id = t.thread_id AND message.role = 'user'
                  AND json_extract(message.payload_json, '$.createdBy') = 'user'
                  AND NOT ${isIdleCompactionMessage("message")}
                ORDER BY message.updated_at DESC, message.message_id DESC
                LIMIT 1
              ) AS latest_user_authored_message_at
            FROM orchestration_v2_projection_threads t
            LEFT JOIN orchestration_v2_projection_runs r ON r.run_id = (
              SELECT latest.run_id FROM orchestration_v2_projection_runs latest
              WHERE latest.thread_id = t.thread_id
                AND NOT ${isSilentShellRun("latest")}
              ORDER BY latest.ordinal DESC, latest.run_id DESC
              LIMIT 1
            )
            WHERE t.deleted_at IS NULL${threadId === undefined ? sql`` : sql` AND t.thread_id = ${threadId}`}
              AND json_extract(t.payload_json, '$.archivedAt') IS NULL
              AND json_extract(t.payload_json, '$.settledOverride') IS NULL
              AND json_extract(t.payload_json, '$.pinnedAt') IS NULL
              AND json_extract(t.payload_json, '$.autoSettleDisabledAt') IS NULL
              AND (
                json_extract(t.payload_json, '$.lineage.relationshipToParent') IS NOT 'subagent'
                OR NOT EXISTS (
                  SELECT 1 FROM orchestration_v2_projection_threads parent
                  WHERE parent.thread_id = json_extract(t.payload_json, '$.lineage.parentThreadId')
                    AND parent.deleted_at IS NULL
                    AND json_extract(parent.payload_json, '$.archivedAt') IS NULL
                    AND json_extract(parent.payload_json, '$.settledOverride') IS NOT 'settled'
                )
              )
              AND NOT EXISTS (
                SELECT 1 FROM orchestration_v2_projection_runs active
                WHERE active.thread_id = t.thread_id
                  AND active.status IN ('preparing', 'starting', 'running', 'waiting')
              )
              AND NOT EXISTS (
                SELECT 1 FROM orchestration_v2_projection_runtime_requests request
                WHERE request.thread_id = t.thread_id AND request.status = 'pending'
              )
              AND NOT EXISTS (
                SELECT 1 FROM orchestration_v2_projection_turn_items link
                  INDEXED BY orchestration_v2_projection_turn_items_waiting_link_idx
                WHERE link.thread_id = t.thread_id
                  AND link.type = 'link_request' AND link.status = 'waiting'
                  AND NOT EXISTS (
                    SELECT 1 FROM orchestration_v2_projection_messages message
                    WHERE message.thread_id = t.thread_id AND message.role = 'user'
                      AND json_extract(message.payload_json, '$.createdBy') = 'user'
                      AND NOT ${isIdleCompactionMessage("message")}
                      AND message.updated_at > COALESCE(
                        json_extract(link.payload_json, '$.startedAt'), link.updated_at
                      )
                  )
              )
            ORDER BY t.updated_at ASC, t.thread_id ASC
          `;
          if (rows.length === 0) return [];
          const threadIds = rows.map((row) => ThreadId.make(row.thread_id));
          const { providerThreadsByThreadId, pendingTurnItemsByThreadId } =
            yield* pendingBackgroundDataByThreadId({
              providerThreadRows: yield* selectShellProviderThreadRows(threadIds),
              pendingTurnItemRows: yield* selectShellPendingTurnItemRows(threadIds),
            });
          return yield* Effect.forEach(rows, (row) =>
            Effect.gen(function* () {
              const thread = yield* decodeThreadPayload(row.payload_json);
              const status = shellStatusFromStoredRunStatus(row.latest_run_status);
              const latestRunId = row.latest_run_id === null ? null : RunId.make(row.latest_run_id);
              return {
                ...thread,
                pinnedAt: thread.pinnedAt ?? null,
                autoSettleDisabledAt: thread.autoSettleDisabledAt ?? null,
                snoozedUntil: thread.snoozedUntil ?? null,
                snoozedAt: thread.snoozedAt ?? null,
                status,
                latestRunId,
                latestRunRequestedAt:
                  row.latest_run_requested_at === null
                    ? null
                    : DateTime.makeUnsafe(row.latest_run_requested_at),
                latestRunStartedAt:
                  row.latest_run_started_at === null
                    ? null
                    : DateTime.makeUnsafe(row.latest_run_started_at),
                latestRunCompletedAt:
                  row.latest_run_completed_at === null
                    ? null
                    : DateTime.makeUnsafe(row.latest_run_completed_at),
                latestUserMessageAt:
                  row.latest_user_message_at === null
                    ? null
                    : DateTime.makeUnsafe(row.latest_user_message_at),
                latestUserAuthoredMessageAt:
                  row.latest_user_authored_message_at === null
                    ? null
                    : DateTime.makeUnsafe(row.latest_user_authored_message_at),
                activityRunStatus: null,
                activityRunStartedAt: null,
                pendingRuntimeRequest: null,
                pendingGuestMessageCount: pendingGuestMessageCount(thread.guestShare),
                pendingBackgroundTasks: derivePendingBackgroundWork({
                  latestRun:
                    latestRunId === null || status === "idle"
                      ? null
                      : { id: latestRunId, ordinal: 0, status },
                  providerThreads: providerThreadsByThreadId.get(thread.id) ?? [],
                  turnItems: pendingTurnItemsByThreadId.get(thread.id) ?? [],
                  activeProviderThreadId: thread.activeProviderThreadId,
                  hasActiveRun: false,
                  pullRequests: thread.pullRequests,
                }),
              } satisfies ProjectionSettlementCandidate;
            }),
          );
        }),
      )
      .pipe(Effect.mapError((cause) => new ProjectionStoreSetupError({ cause })));

  const getOpenRemoteDelegatedTasks: ProjectionStoreV2Shape["getOpenRemoteDelegatedTasks"] = sql<{
    readonly thread_id: string;
    readonly subagent_id: string;
  }>`
    SELECT thread_id, subagent_id FROM orchestration_v2_projection_subagents
    WHERE origin = 'app_owned'
      AND child_thread_id IS NULL
      AND json_type(payload_json, '$.remoteChild') = 'object'
      AND (
        json_type(payload_json, '$.result') = 'null'
        OR (
          json_extract(payload_json, '$.status') IN ('cancelled', 'interrupted')
          AND json_type(payload_json, '$.remoteChild.stoppedThere') IS NOT 'true'
        )
        OR json_type(payload_json, '$.remoteChild.stoppedThere') = 'false'
      )
  `.pipe(
    Effect.map((rows) =>
      rows.map((row) => ({
        parentThreadId: ThreadId.make(row.thread_id),
        taskId: NodeId.make(row.subagent_id),
      })),
    ),
    Effect.mapError((cause) => new ProjectionStoreSetupError({ cause })),
  );

  const getThreadsWithPullRequests: ProjectionStoreV2Shape["getThreadsWithPullRequests"] =
    Effect.fn("ProjectionStore.getThreadsWithPullRequests")(
      function* (threadId, options) {
        const rows = yield* sql<PayloadRow>`
          SELECT payload_json
          FROM orchestration_v2_projection_threads
          WHERE deleted_at IS NULL${threadId === undefined ? sql`` : sql` AND thread_id = ${threadId}`}
            ${options?.includeArchived === true ? sql`` : sql`AND json_extract(payload_json, '$.archivedAt') IS NULL`}
            AND json_array_length(payload_json, '$.pullRequests') > 0
          ORDER BY updated_at ASC, thread_id ASC
        `;
        return yield* Effect.forEach(rows, (row) =>
          decodeThreadPayload(row.payload_json).pipe(
            Effect.map((thread): ProjectionThreadPullRequests => ({
              id: thread.id,
              projectId: thread.projectId,
              lineage: thread.lineage,
              settledOverride: thread.settledOverride,
              settledAt: thread.settledAt,
              pullRequests: thread.pullRequests ?? [],
            })),
          ),
        );
      },
      Effect.mapError((cause) => new ProjectionStoreSetupError({ cause })),
    );

  const getPullRequestSnapshot: ProjectionStoreV2Shape["getPullRequestSnapshot"] = Effect.fn(
    "ProjectionStore.getPullRequestSnapshot",
  )(function* ({ threadId, unsettledOnly = false }) {
    const { rows, sequenceRows } = yield* sql.withTransaction(
      Effect.gen(function* () {
        const rows = yield* sql<PayloadRow>`
          SELECT t.payload_json FROM orchestration_v2_projection_threads t
          WHERE t.deleted_at IS NULL${
            threadId === undefined
              ? sql` AND t.archived_at IS NULL`
              : sql` AND t.thread_id = ${threadId}`
          }${
            unsettledOnly
              ? sql` AND json_extract(t.payload_json, '$.settledAt') IS NULL
                AND json_extract(t.payload_json, '$.settledOverride') IS NOT 'settled'`
              : sql``
          }
          ORDER BY t.updated_at ASC, t.thread_id ASC
        `;
        const sequenceRows = yield* sql<{ readonly snapshot_sequence: number | null }>`
          SELECT MAX(sequence) AS snapshot_sequence FROM orchestration_events
          WHERE application_event_version = 2 AND aggregate_kind = 'thread'
        `;
        return { rows, sequenceRows };
      }),
    );
    // 释放读事务后再执行反序列化，保证行集与事件序号来自同一事务快照。
    const threads = yield* Effect.forEach(rows, (row) =>
      decodePullRequestThread(row.payload_json).pipe(
        Effect.map((thread) => ({ ...thread, pullRequests: threadPullRequestsOf(thread) })),
      ),
    );
    return { snapshotSequence: sequenceRows[0]?.snapshot_sequence ?? 0, threads };
  }, Effect.mapError(shellSnapshotReadError));

  const getAgentAwarenessSnapshot = Effect.fn("ProjectionStore.getAgentAwarenessSnapshot")(
    function* (threadId?: ThreadId) {
      const { threadRows, providerThreadRows, pendingTurnItemRows, sequenceRows } =
        yield* sql.withTransaction(
          Effect.gen(function* () {
            const threadRows = yield* selectShellThreadRows(
              threadId,
              threadId === undefined ? { location: "active", listedOnly: true } : {},
            );
            const ids = threadRows.map((row) => ThreadId.make(row.thread_id));
            const providerThreadRows =
              ids.length === 0 ? [] : yield* selectShellProviderThreadRows(ids);
            const pendingTurnItemRows =
              ids.length === 0
                ? []
                : yield* selectShellPendingTurnItemRows(
                    ids,
                    threadRows.flatMap((row) =>
                      row.active_run_id !== null && row.active_run_status === "running"
                        ? [row.active_run_id]
                        : [],
                    ),
                  );
            const sequenceRows = yield* sql<{ readonly snapshot_sequence: number | null }>`
              SELECT MAX(sequence) AS snapshot_sequence FROM orchestration_events
              WHERE application_event_version = 2 AND aggregate_kind = 'thread'
            `;
            return { threadRows, providerThreadRows, pendingTurnItemRows, sequenceRows };
          }),
        );
      const { providerThreadsByThreadId, pendingTurnItemsByThreadId } =
        yield* pendingBackgroundDataByThreadId({ providerThreadRows, pendingTurnItemRows });
      const threads = yield* Effect.forEach(threadRows, (row) =>
        shellThreadStateFromRow({
          row,
          // 感知视图不消费时间线条目计数或 Fork 继承历史。
          runsByThreadId: new Map(),
          itemCountsByThreadId: new Map(),
          shellItemCountsByThreadId: new Map(),
          providerThreadsByThreadId,
          pendingTurnItemsByThreadId,
        }).pipe(
          Effect.map((state): AgentAwarenessThread => ({
            id: state.thread.id,
            projectId: state.thread.projectId,
            creationSource: state.thread.creationSource,
            archivedAt: state.thread.archivedAt,
            snoozedUntil: state.thread.snoozedUntil ?? null,
            snoozedAt: state.thread.snoozedAt ?? null,
            pendingGuestMessageCount: pendingGuestMessageCount(state.thread.guestShare),
            activeRunId: state.activeRunId,
            latestRunId: state.latestRunId,
            hasActionableProposedPlan: state.hasActionableProposedPlan,
            title: state.thread.title,
            lineage: state.thread.lineage,
            modelSelection: state.thread.modelSelection,
            settledOverride: state.thread.settledOverride,
            updatedAt: state.updatedAt,
            status: state.latestRunStatus,
            activityRunStatus: state.activityRunStatus,
            latestRunCompletedAt: state.latestRunCompletedAt,
            latestRunStopRequested: state.latestRunStopRequested,
            latestRunBackgroundWake: state.latestRunBackgroundWake,
            pendingRuntimeRequest: state.pendingRuntimeRequest,
            pendingBackgroundTasks: state.pendingBackgroundTasks,
          })),
        ),
      );
      return { snapshotSequence: sequenceRows[0]?.snapshot_sequence ?? 0, threads };
    },
    Effect.mapError(shellSnapshotReadError),
  );

  return {
    getSettlementCandidates,
    getOpenRemoteDelegatedTasks,
    getThreadsWithPullRequests,
    getPullRequestSnapshot,
    getAgentAwarenessSnapshot,
  };
}
