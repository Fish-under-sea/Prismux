import * as NodeSqliteClient from "@prismux/core-shared/nodeSqliteClient";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

import {
  EVENT_LOG_PRUNE_MARK,
  EVENT_LOG_PRUNED_THROUGH,
} from "../persistence/OrchestrationEventStore.ts";
import * as ProjectionStore from "./ProjectionStore.ts";

export class ProjectionMaintenanceError extends Schema.TaggedError<ProjectionMaintenanceError>()(
  "ProjectionMaintenanceError",
  {
    operation: Schema.String,
    cause: Schema.optional(Schema.Defect()),
  },
) {}

export interface ProjectionMaintenanceV2Shape {
  /** Deletes events the projections already cover once they are older than the retained history. */
  readonly pruneEventStore: (betweenPages?: Effect.Effect<void>) => Effect.Effect<
    {
      readonly deletedEventCount: number;
      readonly deletedReceiptCount: number;
      readonly deletedAuthSessionCount?: number;
      readonly deletedReviewGuideCount?: number;
      readonly reclaimableBytes: number;
    },
    ProjectionMaintenanceError
  >;
}

export class ProjectionMaintenanceV2 extends Context.Service<
  ProjectionMaintenanceV2,
  ProjectionMaintenanceV2Shape
>()("@prismux/server/orchestration-v2/ProjectionMaintenance/ProjectionMaintenanceV2") {}

// Reconnect replay and command-id retries read this tail; older cursors resync from a snapshot.
const RETAINED_EVENT_HISTORY = Duration.days(1);
// Expired auth sessions, stale PR review guides, and old v2 command receipts prune after 30 days.
const RETAINED_METADATA_HISTORY = Duration.days(30);
// Small pages bound work on the reader worker and synchronous fallback.
const PAGE_SIZE = 50;
const REFERENCE_SCAN_WINDOW = 1000;

type MetadataRow = {
  readonly projection_name: string;
  readonly last_sequence: number;
  readonly updated_at: string;
};

export const layer: Layer.Layer<ProjectionMaintenanceV2, never, SqlClient.SqlClient> = Layer.effect(
  ProjectionMaintenanceV2,
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;

    const writeMetadata = (name: string, sequence: number, at: DateTime.Utc) => sql`
      INSERT INTO orchestration_v2_projection_metadata (
        projection_name, schema_version, last_sequence, updated_at
      )
      VALUES (
        ${name},
        ${ProjectionStore.ORCHESTRATION_V2_PROJECTION_SCHEMA_VERSION},
        ${sequence},
        ${DateTime.formatIso(at)}
      )
      ON CONFLICT(projection_name) DO UPDATE SET
        last_sequence = excluded.last_sequence,
        updated_at = excluded.updated_at
    `;

    // Collects anchors whose prompt later rows borrow through promptSequence.
    const readPromptReferences = Effect.fnUntraced(function* (
      afterSequence: number,
      throughSequence: number,
      betweenPages: Effect.Effect<void>,
    ) {
      const referenced = new Set<number>();
      for (let cursor = afterSequence; cursor < throughSequence;) {
        const windowEnd = Math.min(cursor + REFERENCE_SCAN_WINDOW, throughSequence);
        const rows = yield* sql<{ readonly prompt_sequence: number }>`
          SELECT json_extract(payload_json, '$.promptSequence') AS prompt_sequence
          FROM orchestration_events
          WHERE sequence > ${cursor}
            AND sequence <= ${windowEnd}
            AND event_type IN ('subagent.updated', 'turn-item.updated')
            AND json_type(payload_json, '$.promptSequence') = 'integer'
        `.pipe(NodeSqliteClient.readOnly);
        for (const row of rows) referenced.add(row.prompt_sequence);
        cursor = windowEnd;
        yield* betweenPages;
      }
      return referenced;
    });

    const pruneEvents = Effect.fnUntraced(function* (
      throughSequence: number,
      head: number,
      betweenPages: Effect.Effect<void>,
    ) {
      const referenced = yield* readPromptReferences(throughSequence, head, betweenPages);
      // Stream heads at or below the boundary are kept, so the anchors they borrow must stay too.
      const keptHeadReferences = yield* sql<{ readonly prompt_sequence: number }>`
        SELECT json_extract(event.payload_json, '$.promptSequence') AS prompt_sequence
        FROM (
          SELECT MAX(sequence) AS sequence FROM orchestration_events
          GROUP BY aggregate_kind, stream_id
        ) AS heads
        JOIN orchestration_events AS event ON event.sequence = heads.sequence
        WHERE heads.sequence <= ${throughSequence}
          AND event.event_type IN ('subagent.updated', 'turn-item.updated')
          AND json_type(event.payload_json, '$.promptSequence') = 'integer'
      `.pipe(NodeSqliteClient.readOnly);
      for (const row of keptHeadReferences) referenced.add(row.prompt_sequence);
      yield* betweenPages;
      let referencesThrough = head;
      let deleted = 0;
      let cursor = 0;
      while (cursor < throughSequence) {
        const rows = yield* sql<{ readonly sequence: number; readonly prunable: number }>`
          SELECT
            event.sequence,
            CASE
              WHEN event.application_event_version = 1 THEN 0
              -- The legacy importer treats a thread without thread.created as not yet imported.
              WHEN event.event_type = 'thread.created' THEN 0
              -- Codex usage history reads the selection a run attempt started with.
              WHEN event.event_type = 'run.updated'
                AND json_extract(event.payload_json, '$.status') = 'running' THEN 0
              -- The newest row keeps each stream's high water, stream_version, and snapshot sequence.
              WHEN event.sequence = (
                SELECT MAX(newer.sequence) FROM orchestration_events AS newer
                WHERE newer.aggregate_kind = event.aggregate_kind
                  AND newer.stream_id = event.stream_id
              ) THEN 0
              ELSE 1
            END AS prunable
          FROM orchestration_events AS event
          WHERE event.sequence > ${cursor}
            AND event.sequence <= ${throughSequence}
          ORDER BY event.sequence ASC
          LIMIT ${PAGE_SIZE}
        `.pipe(NodeSqliteClient.readOnly);
        const candidates = rows.filter((row) => row.prunable === 1).map((row) => row.sequence);
        // Never hold a transaction or the reader lock across a yield or a rest.
        yield* Effect.yieldNow;
        if (candidates.length > 0) {
          deleted += yield* sql.withTransaction(
            Effect.gen(function* () {
              // Rows appended since the reference scan may borrow a prompt from a candidate.
              const appended = yield* sql<{
                readonly sequence: number;
                readonly prompt_sequence: number | null;
              }>`
                SELECT
                  sequence,
                  CASE
                    WHEN event_type IN ('subagent.updated', 'turn-item.updated')
                      AND json_type(payload_json, '$.promptSequence') = 'integer'
                    THEN json_extract(payload_json, '$.promptSequence')
                  END AS prompt_sequence
                FROM orchestration_events
                WHERE sequence > ${referencesThrough}
              `;
              for (const row of appended) {
                if (row.prompt_sequence !== null) referenced.add(row.prompt_sequence);
                referencesThrough = Math.max(referencesThrough, row.sequence);
              }
              const obsolete = candidates.filter((sequence) => !referenced.has(sequence));
              if (obsolete.length === 0) return 0;
              yield* sql`DELETE FROM orchestration_events WHERE sequence IN ${sql.in(obsolete)}`;
              return obsolete.length;
            }),
          );
          yield* Effect.yieldNow;
        }
        // Rest after every page, including the last, so the next loop starts a fresh slice.
        yield* betweenPages;
        if (rows.length < PAGE_SIZE) break;
        cursor = rows.at(-1)?.sequence ?? throughSequence;
      }
      return deleted;
    });

    // Imported legacy threads are served from v2 rows; their v1 events and receipts have no reader.
    // Old v2 receipts (>30d) are pruned in the same paginated sweep to avoid unbounded receipt growth.
    const pruneImportedLegacyHistory = Effect.fnUntraced(function* (
      throughSequence: number,
      throughReceiptRowId: number,
      receiptCutoffIso: string,
      betweenPages: Effect.Effect<void>,
    ) {
      let deletedEventCount = 0;
      let deletedReceiptCount = 0;
      for (let cursor = 0; ;) {
        const rows = yield* sql<{ readonly sequence: number; readonly imported: number }>`
          SELECT
            event.sequence,
            event.aggregate_kind = 'thread' AND EXISTS (
              SELECT 1 FROM orchestration_v2_legacy_imports AS legacy_import
              WHERE legacy_import.thread_id = event.stream_id
                AND legacy_import.transcript_imported_at IS NOT NULL
            ) AS imported
          FROM orchestration_events AS event
            INDEXED BY idx_orchestration_events_application_sequence
          WHERE event.application_event_version = 1
            AND event.sequence > ${cursor}
            AND event.sequence <= ${throughSequence}
          ORDER BY event.sequence ASC
          LIMIT ${PAGE_SIZE}
        `.pipe(NodeSqliteClient.readOnly);
        const obsolete = rows.filter((row) => row.imported === 1).map((row) => row.sequence);
        yield* Effect.yieldNow;
        if (obsolete.length > 0) {
          yield* sql`DELETE FROM orchestration_events WHERE sequence IN ${sql.in(obsolete)}`;
          deletedEventCount += obsolete.length;
          yield* Effect.yieldNow;
        }
        yield* betweenPages;
        if (rows.length < PAGE_SIZE) break;
        cursor = rows.at(-1)?.sequence ?? cursor;
      }
      for (let cursor = 0; ;) {
        const rows = yield* sql<{
          readonly row_id: number;
          readonly command_id: string;
          readonly prunable: number;
        }>`
          SELECT
            receipt.rowid AS row_id,
            receipt.command_id,
            (
              (
                receipt.command_type = 'legacy' AND receipt.aggregate_kind = 'thread' AND EXISTS (
                  SELECT 1 FROM orchestration_v2_legacy_imports AS legacy_import
                  WHERE legacy_import.thread_id = receipt.aggregate_id
                    AND legacy_import.transcript_imported_at IS NOT NULL
                )
              )
              OR (
                receipt.command_type != 'legacy' AND receipt.accepted_at < ${receiptCutoffIso}
              )
            ) AS prunable
          FROM orchestration_command_receipts AS receipt
          WHERE receipt.rowid > ${cursor} AND receipt.rowid <= ${throughReceiptRowId}
          ORDER BY receipt.rowid ASC
          LIMIT ${PAGE_SIZE}
        `.pipe(NodeSqliteClient.readOnly);
        const obsolete = rows.filter((row) => row.prunable === 1).map((row) => row.command_id);
        yield* Effect.yieldNow;
        if (obsolete.length > 0) {
          yield* sql`DELETE FROM orchestration_command_receipts WHERE command_id IN ${sql.in(obsolete)}`;
          deletedReceiptCount += obsolete.length;
          yield* Effect.yieldNow;
        }
        yield* betweenPages;
        if (rows.length < PAGE_SIZE) break;
        cursor = rows.at(-1)?.row_id ?? cursor;
      }
      return { deletedEventCount, deletedReceiptCount };
    });

    const pruneExpiredMetadata = Effect.fnUntraced(function* (
      cutoff: string,
      betweenPages: Effect.Effect<void>,
    ) {
      for (const removePage of [
        sql`DELETE FROM auth_pairing_links WHERE rowid IN (
          SELECT rowid FROM auth_pairing_links WHERE expires_at < ${cutoff}
          OR consumed_at < ${cutoff} OR revoked_at < ${cutoff} LIMIT ${PAGE_SIZE}
        ) RETURNING rowid`,
        sql`DELETE FROM orchestration_v2_effect_outbox WHERE rowid IN (
          SELECT rowid FROM orchestration_v2_effect_outbox
          WHERE status IN ('failed','completed','succeeded')
          AND COALESCE(completed_at,updated_at) < ${cutoff} LIMIT ${PAGE_SIZE}
        ) RETURNING rowid`,
      ]) {
        for (;;) {
          const rows = yield* removePage;
          if (!rows.length) break;
          yield* betweenPages;
          if (rows.length < PAGE_SIZE) break;
        }
      }
    });

    const pruneDeletedThreads = Effect.fnUntraced(function* (
      cutoff: string,
      betweenPages: Effect.Effect<void>,
    ) {
      for (;;) {
        const count = yield* sql.withTransaction(
          Effect.gen(function* () {
            // 选择和删除共享写事务，防止选中之后线程被还原或新增分叉。
            const rows = yield* sql<{ thread_id: string }>`
            WITH RECURSIVE retained(thread_id) AS (
              SELECT thread_id FROM orchestration_v2_projection_threads WHERE deleted_at IS NULL
              UNION
              SELECT json_extract(t.payload_json,'$.forkedFrom.threadId')
              FROM orchestration_v2_projection_threads t JOIN retained r ON r.thread_id=t.thread_id
              WHERE json_extract(t.payload_json,'$.forkedFrom.threadId') IS NOT NULL
            )
            DELETE FROM orchestration_v2_projection_threads WHERE thread_id IN (
              SELECT t.thread_id FROM orchestration_v2_projection_threads t
              WHERE t.deleted_at IS NOT NULL AND t.deleted_at < ${cutoff}
              AND NOT EXISTS (SELECT 1 FROM retained r WHERE r.thread_id=t.thread_id)
              AND NOT EXISTS (SELECT 1 FROM orchestration_v2_effect_outbox e
                WHERE e.thread_id=t.thread_id AND e.status IN ('pending','running'))
              LIMIT ${PAGE_SIZE}
            ) RETURNING thread_id`;
            if (!rows.length) return 0;
            const ids = sql.in(rows.map((r) => r.thread_id));
            // 共享会话仍有其他线程绑定时保留会话实体。
            yield* sql`DELETE FROM orchestration_v2_projection_provider_sessions AS s
            WHERE (s.thread_id IN ${ids} OR EXISTS (
              SELECT 1 FROM orchestration_v2_projection_provider_session_bindings b
              WHERE b.provider_session_id=s.provider_session_id AND b.thread_id IN ${ids}))
            AND NOT EXISTS (SELECT 1 FROM orchestration_v2_projection_provider_session_bindings b
              WHERE b.provider_session_id=s.provider_session_id AND b.thread_id NOT IN ${ids})
            AND (s.thread_id IS NULL OR s.thread_id IN ${ids} OR NOT EXISTS (
              SELECT 1 FROM orchestration_v2_projection_threads t WHERE t.thread_id=s.thread_id))`;
            yield* sql`DELETE FROM orchestration_v2_projection_context_transfers
            WHERE source_thread_id IN ${ids} OR target_thread_id IN ${ids}`;
            for (const name of [
              "messages",
              "turn_items",
              "turn_item_counts",
              "thread_item_counts",
              "plans",
              "runtime_requests",
              "provider_turns",
              "provider_threads",
              "provider_session_bindings",
              "nodes",
              "run_attempts",
              "runs",
              "checkpoints",
              "checkpoint_scopes",
              "context_handoffs",
              "subagents",
            ]) {
              yield* sql`DELETE FROM ${sql("orchestration_v2_projection_" + name)} WHERE thread_id IN ${ids}`;
            }
            yield* sql`DELETE FROM provider_session_runtime WHERE thread_id IN ${ids}`;
            return rows.length;
          }),
        );
        if (!count) break;
        yield* betweenPages;
        if (count < PAGE_SIZE) break;
      }
    });

    const pruneExpiredAuthSessions = Effect.fnUntraced(function* (
      cutoffIso: string,
      betweenPages: Effect.Effect<void>,
    ) {
      let deleted = 0;
      for (let cursor = 0; ;) {
        const rows = yield* sql<{ readonly row_id: number; readonly session_id: string }>`
          SELECT rowid AS row_id, session_id
          FROM auth_sessions
          WHERE rowid > ${cursor}
            AND (
              expires_at < ${cutoffIso}
              OR (revoked_at IS NOT NULL AND revoked_at < ${cutoffIso})
            )
          ORDER BY rowid ASC
          LIMIT ${PAGE_SIZE}
        `.pipe(NodeSqliteClient.readOnly);
        if (rows.length === 0) break;
        const ids = rows.map((row) => row.session_id);
        yield* Effect.yieldNow;
        yield* sql`DELETE FROM auth_sessions WHERE session_id IN ${sql.in(ids)}`;
        deleted += ids.length;
        yield* Effect.yieldNow;
        yield* betweenPages;
        if (rows.length < PAGE_SIZE) break;
        cursor = rows.at(-1)?.row_id ?? cursor;
      }
      return deleted;
    });

    const pruneStaleReviewGuides = Effect.fnUntraced(function* (
      cutoffIso: string,
      betweenPages: Effect.Effect<void>,
    ) {
      let deleted = 0;
      for (;;) {
        const rows = yield* sql<{
          readonly host: string;
          readonly repository: string;
          readonly number: number;
        }>`
          SELECT host, repository, number
          FROM pull_request_review_guides
          WHERE json_type(guide_json, '$.generatedAt') = 'text'
            AND json_extract(guide_json, '$.generatedAt') < ${cutoffIso}
          LIMIT ${PAGE_SIZE}
        `.pipe(NodeSqliteClient.readOnly);
        if (rows.length === 0) break;
        yield* Effect.yieldNow;
        yield* sql.withTransaction(
          Effect.forEach(
            rows,
            (row) => sql`
              DELETE FROM pull_request_review_guides
              WHERE host = ${row.host}
                AND repository = ${row.repository}
                AND number = ${row.number}
            `,
            { discard: true },
          ),
        );
        deleted += rows.length;
        yield* Effect.yieldNow;
        yield* betweenPages;
        if (rows.length < PAGE_SIZE) break;
      }
      return deleted;
    });

    // A pass prunes through the mark the previous pass left once that mark is a day old, so
    // at least RETAINED_EVENT_HISTORY of events always remains. Receipts stay 30 days for idempotency.
    const pruneEventStore = Effect.fn("ProjectionMaintenance.pruneEventStore")(
      function* (betweenPages: Effect.Effect<void> = Effect.void) {
        const now = yield* DateTime.now;
        const metadataCutoffIso = DateTime.formatIso(
          DateTime.subtractDuration(now, RETAINED_METADATA_HISTORY),
        );
        const metadata = yield* sql<MetadataRow>`
          SELECT projection_name, last_sequence, updated_at
          FROM orchestration_v2_projection_metadata
          WHERE projection_name IN (
            'thread-projections', ${EVENT_LOG_PRUNE_MARK}, ${EVENT_LOG_PRUNED_THROUGH}
          )
        `.pipe(NodeSqliteClient.readOnly);
        const read = (name: string) => metadata.find((row) => row.projection_name === name);
        const projected = read("thread-projections")?.last_sequence ?? 0;
        const mark = read(EVENT_LOG_PRUNE_MARK);
        const prunedThrough = read(EVENT_LOG_PRUNED_THROUGH)?.last_sequence ?? 0;
        // Fixed bounds: foreground commits during the pass wait for the next one.
        const bounds = yield* sql<{ readonly sequence: number; readonly receipt_row_id: number }>`
          SELECT
            COALESCE((SELECT MAX(sequence) FROM orchestration_events), 0) AS sequence,
            COALESCE((SELECT MAX(rowid) FROM orchestration_command_receipts), 0) AS receipt_row_id
        `.pipe(NodeSqliteClient.readOnly);
        const head = bounds[0]?.sequence ?? 0;

        let deletedEventCount = 0;
        const markIsDue =
          mark !== undefined &&
          DateTime.toEpochMillis(now) - Date.parse(mark.updated_at) >=
            Duration.toMillis(RETAINED_EVENT_HISTORY);
        if (mark !== undefined && markIsDue) {
          const throughSequence = Math.max(Math.min(mark.last_sequence, projected), prunedThrough);
          if (throughSequence > prunedThrough) {
            // Publish the boundary first so resuming clients take a snapshot, never a partial replay.
            yield* writeMetadata(EVENT_LOG_PRUNED_THROUGH, throughSequence, now);
          }
          deletedEventCount += yield* pruneEvents(throughSequence, head, betweenPages);
        }
        if (mark === undefined || markIsDue) yield* writeMetadata(EVENT_LOG_PRUNE_MARK, head, now);

        const legacy = yield* pruneImportedLegacyHistory(
          head,
          bounds[0]?.receipt_row_id ?? 0,
          metadataCutoffIso,
          betweenPages,
        );
        deletedEventCount += legacy.deletedEventCount;
        yield* pruneExpiredMetadata(metadataCutoffIso, betweenPages);
        yield* pruneDeletedThreads(metadataCutoffIso, betweenPages);
        const deletedAuthSessionCount = yield* pruneExpiredAuthSessions(
          metadataCutoffIso,
          betweenPages,
        );
        const deletedReviewGuideCount = yield* pruneStaleReviewGuides(
          metadataCutoffIso,
          betweenPages,
        );

        const freelistRows = yield* sql<{ readonly freelist_count: number }>`PRAGMA freelist_count`;
        const pageSizeRows = yield* sql<{ readonly page_size: number }>`PRAGMA page_size`;
        const reclaimableBytes =
          (freelistRows[0]?.freelist_count ?? 0) * (pageSizeRows[0]?.page_size ?? 0);

        return {
          deletedEventCount,
          deletedReceiptCount: legacy.deletedReceiptCount,
          deletedAuthSessionCount,
          deletedReviewGuideCount,
          reclaimableBytes,
        };
      },
      Effect.mapError(
        (cause) => new ProjectionMaintenanceError({ operation: "prune event store", cause }),
      ),
    );

    return ProjectionMaintenanceV2.of({ pruneEventStore });
  }),
);
