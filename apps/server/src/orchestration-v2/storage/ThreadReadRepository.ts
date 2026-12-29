import { threadHtmlRenderAttachmentIds } from "../../attachmentStore.ts";
import type { OrchestrationV2ConversationMessage, GuestShareId } from "@prismux/core-contracts";
import { type RunId, type MessageId, ThreadId, type ProjectId } from "@prismux/core-contracts";
import * as Effect from "effect/Effect";
import type * as SqlClient from "effect/sql/SqlClient";
import { MCP_APP_LEGACY_OUTPUT_KEY, MCP_APP_OUTPUT_KEY } from "@prismux/core-shared/mcpApp";
import {
  ProjectionStoreReadError,
  ProjectionStoreSetupError,
  ProjectionStoreThreadNotFoundError,
} from "../ProjectionStoreErrors.ts";
import type { ProjectionStoreV2Shape } from "./ProjectionContracts.ts";
import {
  type PayloadRow,
  encodeIdList,
  encodeNodePayload,
  decodeThreadPayload,
  decodeRunPayload,
  decodeNodePayload,
  decodeRuntimeRequestPayload,
  decodeMessagePayload,
  decodePlanJson,
  decodeTurnItemPayload,
  parseEncodedPayload,
  decodeRows,
  controlReadError,
  shellSnapshotReadError,
} from "./ProjectionSchemaCodecs.ts";
import { ProviderBatchProjectionState } from "./ProjectionBatchState.ts";
import type { makeCanonicalProjectionRepository } from "./CanonicalProjectionRepository.ts";

export function makeThreadReadRepository(
  sql: SqlClient.SqlClient,
  canonicalProjectionRepository: ReturnType<typeof makeCanonicalProjectionRepository>,
) {
  const { getThreadRecords } = canonicalProjectionRepository;
  const selectThread = (threadId: ThreadId) =>
    sql<PayloadRow>`
        SELECT payload_json FROM orchestration_v2_projection_threads
        WHERE thread_id = ${threadId}
      `.pipe(
      Effect.flatMap((rows) =>
        rows[0] === undefined ? Effect.succeed(null) : decodeThreadPayload(rows[0].payload_json),
      ),
      Effect.mapError((cause) => new ProjectionStoreReadError({ threadId, cause })),
    );

  const getThread: ProjectionStoreV2Shape["getThread"] = Effect.fn("ProjectionStore.getThread")(
    function* (threadId) {
      const thread = yield* selectThread(threadId);
      if (thread === null) return yield* new ProjectionStoreThreadNotFoundError({ threadId });
      return thread;
    },
  );

  const findThread: ProjectionStoreV2Shape["findThread"] = Effect.fn("ProjectionStore.findThread")(
    selectThread,
  );

  const requireThread = Effect.fn("ProjectionStore.requireThread")(function* (threadId: ThreadId) {
    const rows = yield* sql<{ readonly thread_id: string }>`
        SELECT thread_id FROM orchestration_v2_projection_threads WHERE thread_id = ${threadId} LIMIT 1
      `;
    if (rows.length === 0) return yield* new ProjectionStoreThreadNotFoundError({ threadId });
  });
  const getPendingNativeUserInputs: ProjectionStoreV2Shape["getPendingNativeUserInputs"] = (
    threadId,
    providerTurnId,
  ) =>
    sql
      .withTransaction(
        Effect.gen(function* () {
          const rows = yield* sql<PayloadRow>`
          SELECT payload_json FROM orchestration_v2_projection_runtime_requests
          WHERE thread_id = ${threadId} AND provider_turn_id = ${providerTurnId}
            AND kind = 'user_input' AND status = 'pending'
        `;
          const runtimeRequests = (yield* decodeRows(
            decodeRuntimeRequestPayload,
            threadId,
          )(rows)).filter((request) => request.responseCapability.type !== "message");
          if (runtimeRequests.length === 0) return { runtimeRequests, nodes: [], turnItems: [] };
          const nodeRows = yield* sql<PayloadRow>`
          SELECT payload_json FROM orchestration_v2_projection_nodes
          WHERE thread_id = ${threadId} AND ${sql.in(
            "node_id",
            runtimeRequests.map((request) => request.nodeId),
          )}
        `;
          const itemRows = yield* sql<PayloadRow>`
          SELECT payload_json FROM orchestration_v2_projection_turn_items
          WHERE thread_id = ${threadId} AND provider_turn_id = ${providerTurnId}
            AND type = 'user_input_request'
        `;
          const requestIds = new Set(runtimeRequests.map((request) => request.id));
          return {
            runtimeRequests,
            nodes: yield* decodeRows(decodeNodePayload, threadId)(nodeRows),
            turnItems: (yield* decodeRows(decodeTurnItemPayload, threadId)(itemRows)).filter(
              (item) => item.type === "user_input_request" && requestIds.has(item.requestId),
            ),
          };
        }),
      )
      .pipe(Effect.mapError(controlReadError(threadId)));

  const getPlan: ProjectionStoreV2Shape["getPlan"] = (threadId, planId) =>
    sql
      .withTransaction(
        Effect.gen(function* () {
          yield* requireThread(threadId);
          const rows =
            yield* sql<PayloadRow>`SELECT payload_json FROM orchestration_v2_projection_plans
          WHERE thread_id = ${threadId} AND plan_id = ${planId}`;
          return rows[0] === undefined ? undefined : yield* decodePlanJson(rows[0].payload_json);
        }),
      )
      .pipe(Effect.mapError(controlReadError(threadId)));

  const hasUnpairedRunInterruptRequest: ProjectionStoreV2Shape["hasUnpairedRunInterruptRequest"] =
    Effect.fn("ProjectionStore.hasUnpairedRunInterruptRequest")(
      function* (threadId, requestId, resultId) {
        const rows = yield* sql<{ pending: number }>`
        SELECT EXISTS (
          SELECT 1 FROM orchestration_v2_projection_turn_items
          WHERE thread_id = ${threadId} AND turn_item_id = ${requestId}
        ) AND NOT EXISTS (
          SELECT 1 FROM orchestration_v2_projection_turn_items
          WHERE thread_id = ${threadId} AND turn_item_id = ${resultId}
        ) AS pending
      `;
        return rows[0]?.pending === 1;
      },
      (effect, threadId, _requestId, _resultId) =>
        effect.pipe(Effect.mapError(controlReadError(threadId))),
    );

  const hasRunInterruptRequest: ProjectionStoreV2Shape["hasRunInterruptRequest"] = Effect.fn(
    "ProjectionStore.hasRunInterruptRequest",
  )(
    function* (threadId, runId) {
      yield* requireThread(threadId);
      // The literal type lets SQLite use the partial stop-request index.
      const rows = yield* sql<{ readonly found: number }>`
          SELECT 1 AS found FROM orchestration_v2_projection_turn_items
          WHERE thread_id = ${threadId} AND run_id = ${runId} AND type = 'run_interrupt_request'
          LIMIT 1`;
      return rows.length > 0;
    },
    (effect, threadId, _runId) =>
      sql.withTransaction(effect).pipe(Effect.mapError(controlReadError(threadId))),
  );

  const isNodeStored: ProjectionStoreV2Shape["isNodeStored"] = Effect.fn(
    "ProjectionStore.isNodeStored",
  )(
    function* (node) {
      const payloadJson = yield* encodeNodePayload(node);
      const cache = (yield* ProviderBatchProjectionState)?.nodeReads;
      if (cache?.has(node.id)) return cache.get(node.id) === payloadJson;
      const rows = yield* sql<PayloadRow>`
          SELECT payload_json FROM orchestration_v2_projection_nodes WHERE node_id = ${node.id}
        `;
      cache?.set(node.id, rows[0]?.payload_json);
      return rows[0]?.payload_json === payloadJson;
    },
    (effect, node) => effect.pipe(Effect.mapError(controlReadError(node.threadId))),
  );

  const getRuntimeRequest: ProjectionStoreV2Shape["getRuntimeRequest"] = (threadId, requestId) =>
    sql
      .withTransaction(
        Effect.gen(function* () {
          yield* requireThread(threadId);
          const rows = yield* sql<PayloadRow>`
          SELECT payload_json FROM orchestration_v2_projection_runtime_requests
          WHERE thread_id = ${threadId} AND runtime_request_id = ${requestId}
        `;
          return rows[0] === undefined
            ? undefined
            : yield* decodeRuntimeRequestPayload(rows[0].payload_json);
        }),
      )
      .pipe(Effect.mapError(controlReadError(threadId)));

  const getRunMessage: ProjectionStoreV2Shape["getRunMessage"] = (threadId, runId) =>
    sql
      .withTransaction(
        Effect.gen(function* () {
          yield* requireThread(threadId);
          const rows = yield* sql<PayloadRow>`
          SELECT message.payload_json FROM orchestration_v2_projection_messages AS message
          JOIN orchestration_v2_projection_runs AS run
            ON message.message_id = json_extract(run.payload_json, '$.userMessageId')
          WHERE run.thread_id = ${threadId} AND run.run_id = ${runId}
            AND message.thread_id = ${threadId}`;
          return rows[0] === undefined
            ? undefined
            : yield* decodeMessagePayload(rows[0].payload_json);
        }),
      )
      .pipe(Effect.mapError(controlReadError(threadId)));

  const getDelegatedChildControls: ProjectionStoreV2Shape["getDelegatedChildControls"] = (
    threadId,
    { taskIds, windowSize },
  ) =>
    sql
      .withTransaction(
        Effect.gen(function* () {
          const records = yield* getThreadRecords(
            threadId,
            ["messages", "subagents", "providerThreads"],
            { messageRoles: ["user"], delegatedTaskMessagesOnly: true },
          );
          // Spells migration 84's order and predicate so the window walks that index.
          const windowRows = yield* sql<PayloadRow & { readonly completed_at: string | null }>`
              SELECT payload_json, completed_at FROM orchestration_v2_projection_runs
              WHERE thread_id = ${threadId}
                AND status <> 'queued'
                AND NOT (status = 'cancelled' AND json_extract(payload_json, '$.startedAt') IS NULL)
              ORDER BY (completed_at IS NULL) DESC, completed_at DESC, ordinal DESC, run_id DESC
              LIMIT ${windowSize}
            `;
          const window = yield* decodeRows(decodeRunPayload, threadId)(windowRows);
          const last = window.length < windowSize ? undefined : window.at(-1);
          const floorCompletedAt = windowRows.at(-1)?.completed_at ?? null;
          // A window ending in unfinished runs bounds nothing, so read the whole thread.
          const floor = floorCompletedAt === null ? undefined : last;
          const rest = yield* (
            last !== undefined && floor === undefined
              ? sql<PayloadRow>`
              SELECT payload_json FROM orchestration_v2_projection_runs
              WHERE thread_id = ${threadId}`
              : sql<PayloadRow>`
              SELECT payload_json FROM orchestration_v2_projection_runs
              WHERE thread_id = ${threadId}
                AND status IN ('preparing', 'queued', 'starting', 'running', 'waiting')
              UNION
              SELECT payload_json FROM orchestration_v2_projection_runs
              WHERE thread_id = ${threadId} AND json_valid(payload_json)
                AND json_extract(payload_json, '$.delegatedTaskId') IS NOT NULL
                AND json_extract(payload_json, '$.delegatedTaskId')
                  IN (SELECT value FROM json_each(${encodeIdList(taskIds)}))
              UNION
              -- Unstarted cancelled runs are outside the window's index.
              SELECT payload_json FROM orchestration_v2_projection_runs
              WHERE thread_id = ${threadId} AND status = 'cancelled'
                ${floor === undefined ? sql`` : sql`AND (completed_at IS NULL OR completed_at >= ${floorCompletedAt})`}`
          ).pipe(Effect.flatMap(decodeRows(decodeRunPayload, threadId)));
          const runs = new Map([...window, ...rest].map((run) => [run.id, run]));
          const requested = new Set<RunId>();
          for (;;) {
            const wakeRunIds = [
              ...new Set(
                records.messages.flatMap((message) =>
                  message.runId !== null &&
                  message.delegatedCompletion !== undefined &&
                  runs.has(message.delegatedCompletion.parentRunId) &&
                  !runs.has(message.runId) &&
                  !requested.has(message.runId)
                    ? [message.runId]
                    : [],
                ),
              ),
            ];
            if (wakeRunIds.length === 0) break;
            for (const id of wakeRunIds) requested.add(id);
            const wakes = yield* getThreadRecords(threadId, ["runs"], { runIds: wakeRunIds });
            for (const run of wakes.runs) runs.set(run.id, run);
          }
          return {
            ...records,
            runs: [...runs.values()].toSorted((a, b) => a.ordinal - b.ordinal),
            runsFloor: floor,
          };
        }),
      )
      .pipe(Effect.mapError(controlReadError(threadId)));

  const getRun: ProjectionStoreV2Shape["getRun"] = (threadId, runId) =>
    sql
      .withTransaction(
        Effect.gen(function* () {
          yield* requireThread(threadId);
          const rows = yield* sql<PayloadRow>`
          SELECT payload_json FROM orchestration_v2_projection_runs
          WHERE run_id = ${runId} AND thread_id = ${threadId}`;
          return rows[0] === undefined ? undefined : yield* decodeRunPayload(rows[0].payload_json);
        }),
      )
      .pipe(Effect.mapError(controlReadError(threadId)));

  const canStartQueuedRun: ProjectionStoreV2Shape["canStartQueuedRun"] = (threadId) =>
    sql
      .withTransaction(
        Effect.gen(function* () {
          yield* requireThread(threadId);
          const rows = yield* sql<{ readonly ready: number }>`
          SELECT 1 AS ready FROM orchestration_v2_projection_threads AS thread
          WHERE thread.thread_id = ${threadId} AND thread.archived_at IS NULL AND thread.deleted_at IS NULL
            AND EXISTS (SELECT 1 FROM orchestration_v2_projection_runs
              WHERE thread_id = ${threadId} AND status = 'queued'
                AND json_extract(payload_json, '$.queueHeld') IS NOT 1)
            AND NOT EXISTS (SELECT 1 FROM orchestration_v2_projection_runs
              WHERE thread_id = ${threadId}
                AND status IN ('preparing', 'starting', 'running', 'waiting'))`;
          return rows.length > 0;
        }),
      )
      .pipe(Effect.mapError(controlReadError(threadId)));

  const getHeldQueuedRuns: ProjectionStoreV2Shape["getHeldQueuedRuns"] = (threadId) =>
    sql<PayloadRow>`
        SELECT payload_json FROM orchestration_v2_projection_runs
        WHERE thread_id = ${threadId} AND status = 'queued'
          AND json_extract(payload_json, '$.queueHeld') IS 1
        ORDER BY ordinal ASC
      `.pipe(
      Effect.flatMap(decodeRows(decodeRunPayload, threadId)),
      Effect.mapError(controlReadError(threadId)),
    );

  const getMessageCount: ProjectionStoreV2Shape["getMessageCount"] = (threadId) =>
    sql<{
      count: number;
    }>`SELECT COUNT(*) AS count FROM orchestration_v2_projection_messages WHERE thread_id = ${threadId}`.pipe(
      Effect.map((rows) => rows[0]?.count ?? 0),
      Effect.mapError(controlReadError(threadId)),
    );
  // Tool output reaches the export unchanged, so the bytes of its text, also inside a structured
  // result, are a floor for the export. Other stored bytes are not: decoding drops fields. A
  // rolled back run is the only way the export hides a tool row, and rows a fork inherits only
  // add to it. The output sum parses payloads, so it runs only when the tool rows exceed `limit`.
  const getTranscriptByteFloor: ProjectionStoreV2Shape["getTranscriptByteFloor"] = (
    threadId,
    limit,
  ) =>
    sql<{ bytes: number }>`
        WITH tool_rows AS (
          SELECT payload_json FROM orchestration_v2_projection_turn_items
          WHERE thread_id = ${threadId}
            AND type IN ('command_execution', 'dynamic_tool')
            AND (run_id IS NULL OR run_id NOT IN (
              SELECT run_id FROM orchestration_v2_projection_runs
              WHERE thread_id = ${threadId} AND status = 'rolled_back'
            ))
        )
        SELECT CASE
          WHEN (SELECT COALESCE(SUM(octet_length(payload_json)), 0) FROM tool_rows) <= ${limit}
            THEN 0
          ELSE (
            -- json_valid is false past SQLite's nesting limit, where json_tree would fail.
            SELECT COALESCE(SUM(CASE WHEN json_valid(payload_json) THEN (
              SELECT COALESCE(SUM(octet_length(leaf.value)), 0)
              FROM json_tree(tool_rows.payload_json, '$.output') AS leaf
              WHERE leaf.type = 'text'
            ) ELSE 0 END), 0)
            FROM tool_rows
          )
        END AS bytes
      `.pipe(
      Effect.map((rows) => rows[0]?.bytes ?? 0),
      Effect.mapError(controlReadError(threadId)),
    );
  const getRunCount: ProjectionStoreV2Shape["getRunCount"] = (threadId) =>
    sql<{
      count: number;
    }>`SELECT COUNT(*) AS count FROM orchestration_v2_projection_runs WHERE thread_id = ${threadId}`.pipe(
      Effect.map((rows) => rows[0]?.count ?? 0),
      Effect.mapError(controlReadError(threadId)),
    );
  const getSubagentCount: ProjectionStoreV2Shape["getSubagentCount"] = (threadId) =>
    sql<{
      count: number;
    }>`SELECT COUNT(*) AS count FROM orchestration_v2_projection_subagents WHERE thread_id = ${threadId}`.pipe(
      Effect.map((rows) => rows[0]?.count ?? 0),
      Effect.mapError(controlReadError(threadId)),
    );
  const listAppOwnedChildThreadIds: ProjectionStoreV2Shape["listAppOwnedChildThreadIds"] = (
    threadId,
  ) =>
    sql<{ readonly child_thread_id: string }>`SELECT child_thread_id
        FROM orchestration_v2_projection_subagents
        WHERE thread_id = ${threadId} AND origin = 'app_owned' AND child_thread_id IS NOT NULL
        ORDER BY COALESCE(started_at, ''), subagent_id ASC`.pipe(
      Effect.map((rows) => [...new Set(rows.map((row) => ThreadId.make(row.child_thread_id)))]),
      Effect.mapError(controlReadError(threadId)),
    );
  const hasPendingDelegatedCompletion: ProjectionStoreV2Shape["hasPendingDelegatedCompletion"] =
    Effect.fn("ProjectionStore.hasPendingDelegatedCompletion")((childThreadId) =>
      sql`SELECT 1 FROM orchestration_v2_projection_subagents AS task
        LEFT JOIN orchestration_v2_projection_runs AS owner ON owner.run_id = task.run_id
        WHERE task.child_thread_id = ${childThreadId} AND task.origin = 'app_owned'
          AND (json_extract(task.payload_json, '$.result') IS NULL
            OR (task.completion_delivery_state = 'claimed'
              AND json_extract(owner.payload_json, '$.delegatedCompletion.disposition') = 'open'
              AND json_type(owner.payload_json, '$.delegatedCompletion.delivery') = 'object'))
        LIMIT 1`.pipe(
        Effect.map((rows) => rows.length > 0),
        Effect.mapError(controlReadError(childThreadId)),
      ),
    );
  const getNextTurnItemOrdinal: ProjectionStoreV2Shape["getNextTurnItemOrdinal"] = (threadId) =>
    sql<{ ordinal: number | null }>`SELECT MAX(ordinal) AS ordinal
        FROM orchestration_v2_projection_turn_items WHERE thread_id = ${threadId}`.pipe(
      Effect.map((rows) => (rows[0]?.ordinal ?? 0) + 1),
      Effect.mapError(controlReadError(threadId)),
    );

  const getTurnItem: ProjectionStoreV2Shape["getTurnItem"] = ({ threadId, itemId }) =>
    sql<{ payload_json: string }>`SELECT payload_json
        FROM orchestration_v2_projection_turn_items
        WHERE turn_item_id = ${itemId} AND thread_id = ${threadId}`.pipe(
      Effect.flatMap((rows) =>
        rows[0] === undefined ? Effect.succeed(null) : decodeTurnItemPayload(rows[0].payload_json),
      ),
      Effect.mapError(controlReadError(threadId)),
    );

  // A run fork shows its source's history through the fork run without copying it, and every
  // run fork below it shows that history too. Returns the last source run live forks show, with
  // and without `leavingForkId`.
  const lastRunsShownByLiveForks = (threadId: ThreadId, leavingForkId: ThreadId) =>
    sql<{ with_fork: number | null; without_fork: number | null }>`
        WITH RECURSIVE showing(thread_id, deleted_at, through) AS (
          SELECT fork.thread_id, fork.deleted_at, fork_run.ordinal
          FROM orchestration_v2_projection_context_transfers AS transfer
          JOIN orchestration_v2_projection_threads AS fork
            ON fork.thread_id = transfer.target_thread_id
          JOIN orchestration_v2_projection_runs AS fork_run
            ON fork_run.run_id = json_extract(fork.payload_json, '$.forkedFrom.runId')
          WHERE transfer.source_thread_id = ${threadId}
            AND transfer.type = 'fork'
            AND fork_run.thread_id = ${threadId}
            AND json_extract(fork.payload_json, '$.forkedFrom.type') = 'run'
            AND json_extract(fork.payload_json, '$.forkedFrom.threadId') = ${threadId}
            AND json_extract(fork.payload_json, '$.lineage.sideChat') IS NOT 1
          UNION
          SELECT child.thread_id, child.deleted_at, showing.through
          FROM showing
          JOIN orchestration_v2_projection_context_transfers AS transfer
            ON transfer.source_thread_id = showing.thread_id AND transfer.type = 'fork'
          JOIN orchestration_v2_projection_threads AS child
            ON child.thread_id = transfer.target_thread_id
          WHERE json_extract(child.payload_json, '$.forkedFrom.type') = 'run'
            AND json_extract(child.payload_json, '$.forkedFrom.threadId') = showing.thread_id
            AND json_extract(child.payload_json, '$.lineage.sideChat') IS NOT 1
        )
        SELECT
          MAX(through) AS with_fork,
          MAX(CASE WHEN thread_id <> ${leavingForkId} THEN through END) AS without_fork
        FROM showing
        WHERE deleted_at IS NULL
      `.pipe(Effect.map((rows) => rows[0] ?? { with_fork: null, without_fork: null }));

  // A row with no run predates every run (-1), so any live fork shows it.
  const runOrdinalBetween = (runIdColumn: string, from: number, through: number) => sql`
      COALESCE((
        SELECT run.ordinal FROM orchestration_v2_projection_runs AS run
        WHERE run.run_id = ${sql.literal(runIdColumn)}
      ), -1) BETWEEN ${from} AND ${through}
    `;

  const runAttachmentIds = Effect.fn("ProjectionStore.runAttachmentIds")(function* (
    threadId: ThreadId,
    from: number,
    through: number,
  ) {
    const [messages, renders, answerFiles] = yield* Effect.all([
      sql<{ id: string }>`
      SELECT DISTINCT json_extract(attachment.value, '$.id') AS id
      FROM orchestration_v2_projection_messages AS message,
        json_each(message.payload_json, '$.attachments') AS attachment
      WHERE message.thread_id = ${threadId}
        AND ${runOrdinalBetween("message.run_id", from, through)}
    `,
      sql<{ payload_json: string }>`
      SELECT item.payload_json
      FROM orchestration_v2_projection_turn_items AS item
      WHERE item.thread_id = ${threadId}
        AND item.type = 'dynamic_tool'
        AND (item.payload_json LIKE '%htmlRender%'
          OR item.payload_json LIKE ${`%${MCP_APP_OUTPUT_KEY}%`}
          OR item.payload_json LIKE ${`%${MCP_APP_LEGACY_OUTPUT_KEY}%`}
          OR item.payload_json LIKE '%preview_recording_stop%')
        AND ${runOrdinalBetween("item.run_id", from, through)}
    `,
      sql<{ id: string }>`
      SELECT DISTINCT json_extract(attachment.value, '$.id') AS id
      FROM orchestration_v2_projection_turn_items AS item,
        json_each(item.payload_json, '$.questionAnswer.attachmentsByQuestionId') AS question,
        json_each(question.value) AS attachment
      WHERE item.thread_id = ${threadId}
        AND item.type = 'user_input_request'
        AND ${runOrdinalBetween("item.run_id", from, through)}
    `,
    ]);
    return [
      ...messages.map((row) => row.id),
      ...answerFiles.map((row) => row.id),
      ...threadHtmlRenderAttachmentIds(
        threadId,
        renders.map((row) => {
          const item = parseEncodedPayload(row.payload_json);
          return {
            toolName: typeof item.toolName === "string" ? item.toolName : null,
            output: item.output,
          };
        }),
      ),
    ];
  });

  const unshownRunAttachmentIds = Effect.fn("ProjectionStore.unshownRunAttachmentIds")(function* (
    threadId: ThreadId,
    from: number,
    through: number,
  ) {
    const candidates = yield* runAttachmentIds(threadId, from, through);
    if (from <= -1 || candidates.length === 0) return candidates;
    const retained = new Set(yield* runAttachmentIds(threadId, -1, from - 1));
    return candidates.filter((id) => !retained.has(id));
  });

  // Deleting a fork also frees what its deleted sources kept only for it.
  const getThreadAttachmentIds: ProjectionStoreV2Shape["getThreadAttachmentIds"] = Effect.fn(
    "ProjectionStore.getThreadAttachmentIds",
  )(
    function* (threadId, options) {
      const deletedSources = yield* sql<{ thread_id: ThreadId }>`
          WITH RECURSIVE source(thread_id) AS (
            SELECT json_extract(thread.payload_json, '$.forkedFrom.threadId')
            FROM orchestration_v2_projection_threads AS thread
            WHERE thread.thread_id = ${threadId}
              AND json_extract(thread.payload_json, '$.forkedFrom.type') = 'run'
              AND json_extract(thread.payload_json, '$.lineage.sideChat') IS NOT 1
            UNION
            SELECT json_extract(thread.payload_json, '$.forkedFrom.threadId')
            FROM orchestration_v2_projection_threads AS thread
            JOIN source USING (thread_id)
            WHERE thread.deleted_at IS NOT NULL
              AND json_extract(thread.payload_json, '$.forkedFrom.type') = 'run'
              AND json_extract(thread.payload_json, '$.lineage.sideChat') IS NOT 1
          )
          SELECT thread.thread_id
          FROM source
          JOIN orchestration_v2_projection_threads AS thread USING (thread_id)
          WHERE thread.deleted_at IS NOT NULL
        `;
      const afterRun = (ordinal: number | null) => (ordinal === null ? -1 : ordinal + 1);
      const own = yield* lastRunsShownByLiveForks(threadId, threadId);
      const released = yield* Effect.forEach(
        options?.includeShownByLiveFork ? [] : deletedSources,
        ({ thread_id: source }) =>
          lastRunsShownByLiveForks(source, threadId).pipe(
            Effect.flatMap((shown) =>
              shown.with_fork === null
                ? Effect.succeed([])
                : unshownRunAttachmentIds(source, afterRun(shown.without_fork), shown.with_fork),
            ),
          ),
      );
      // A guest's waiting files are pending uploads that no message row holds yet.
      const guestFiles = yield* sql<{ id: string }>`
          SELECT DISTINCT json_extract(attachment.value, '$.id') AS id
          FROM orchestration_v2_projection_threads AS thread,
            json_each(thread.payload_json, '$.guestShare.messages') AS message,
            json_each(message.value, '$.attachments') AS attachment
          WHERE thread.thread_id = ${threadId}
            AND json_extract(message.value, '$.status') = 'pending'
        `;
      return [
        ...new Set([
          ...(yield* unshownRunAttachmentIds(
            threadId,
            options?.includeShownByLiveFork ? -1 : afterRun(own.with_fork),
            Number.MAX_SAFE_INTEGER,
          )),
          ...guestFiles.map((row) => row.id),
          ...released.flat(),
        ]),
      ];
    },
    (effect, threadId) =>
      sql
        .withTransaction(effect)
        .pipe(Effect.mapError((cause) => new ProjectionStoreReadError({ threadId, cause }))),
  );

  const getMessagesById = Effect.fn("ProjectionStore.getMessagesById")(
    function* (threadId: ThreadId, messageIds: ReadonlyArray<MessageId>) {
      if (messageIds.length === 0) return new Map<MessageId, OrchestrationV2ConversationMessage>();
      const rows = yield* sql<PayloadRow>`
          SELECT message.payload_json
          FROM json_each(${encodeIdList([...new Set(messageIds)])}) AS requested
          CROSS JOIN orchestration_v2_projection_messages AS message
            ON message.message_id = requested.value
          WHERE message.thread_id = ${threadId}
        `;
      const messages = yield* decodeRows(decodeMessagePayload, threadId)(rows);
      return new Map(messages.map((message) => [message.id, message]));
    },
    (effect, threadId) => effect.pipe(Effect.mapError(controlReadError(threadId))),
  );

  const getThreadWorktreePaths: ProjectionStoreV2Shape["getThreadWorktreePaths"] = (options) =>
    sql<{ readonly thread_id: string; readonly worktree_path: string }>`
        SELECT thread_id, json_extract(payload_json, '$.worktreePath') AS worktree_path
        FROM orchestration_v2_projection_threads
        WHERE deleted_at IS NULL
          ${options?.includeArchived === true ? sql`` : sql`AND archived_at IS NULL`}
          AND json_extract(payload_json, '$.worktreePath') IS NOT NULL
      `.pipe(
      Effect.map((rows) =>
        rows.map((row) => ({
          threadId: ThreadId.make(row.thread_id),
          worktreePath: row.worktree_path,
        })),
      ),
      Effect.mapError((cause) => new ProjectionStoreSetupError({ cause })),
    );

  const getThreadLinkMetadata = Effect.fn("ProjectionStore.getThreadLinkMetadata")(function* (
    threadIds: ReadonlyArray<ThreadId>,
  ) {
    if (threadIds.length === 0) return {};
    const rows = yield* sql<{
      readonly thread_id: ThreadId;
      readonly title: string;
      readonly project_id: ProjectId;
    }>`
        SELECT thread_id, title, project_id
        FROM orchestration_v2_projection_threads
        WHERE deleted_at IS NULL AND thread_id IN ${sql.in(threadIds)}
      `;
    return Object.fromEntries(
      rows.map((row) => [row.thread_id, { title: row.title, projectId: row.project_id }]),
    );
  }, Effect.mapError(shellSnapshotReadError));

  const getThreadTitles = Effect.fn("ProjectionStore.getThreadTitles")(function* (
    threadIds: ReadonlyArray<ThreadId>,
  ) {
    if (threadIds.length === 0) return {};
    const rows = yield* sql<{ readonly thread_id: ThreadId; readonly title: string }>`
        SELECT thread_id, title
        FROM orchestration_v2_projection_threads
        WHERE deleted_at IS NULL AND thread_id IN ${sql.in(threadIds)}
      `;
    return Object.fromEntries(rows.map((row) => [row.thread_id, row.title]));
  }, Effect.mapError(shellSnapshotReadError));

  const findGuestShareThreadId = Effect.fn("ProjectionStore.findGuestShareThreadId")(function* (
    shareId: GuestShareId,
  ) {
    const rows = yield* sql<{ readonly thread_id: string }>`
        SELECT thread_id
        FROM orchestration_v2_projection_threads
        WHERE json_extract(payload_json, '$.guestShare.id') = ${shareId}
        LIMIT 1
      `;
    return rows[0] === undefined ? null : ThreadId.make(rows[0].thread_id);
  }, Effect.mapError(shellSnapshotReadError));

  return {
    getThread,
    findThread,
    getPendingNativeUserInputs,
    getPlan,
    hasUnpairedRunInterruptRequest,
    hasRunInterruptRequest,
    isNodeStored,
    getRuntimeRequest,
    getRunMessage,
    getDelegatedChildControls,
    getRun,
    canStartQueuedRun,
    getHeldQueuedRuns,
    getMessageCount,
    getTranscriptByteFloor,
    getRunCount,
    getSubagentCount,
    listAppOwnedChildThreadIds,
    hasPendingDelegatedCompletion,
    getNextTurnItemOrdinal,
    getTurnItem,
    getThreadAttachmentIds,
    getMessagesById,
    getThreadWorktreePaths,
    getThreadLinkMetadata,
    getThreadTitles,
    findGuestShareThreadId,
    requireThread,
  };
}
