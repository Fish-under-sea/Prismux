import {
  deriveThreadArchiveCategory,
  RunId,
  ThreadId,
  type OrchestrationV2ThreadProjection,
  type OrchestrationV2TurnItem,
} from "@prismux/core-contracts";
import {
  deriveBlockedOnThreadWait,
  derivePendingBackgroundWork,
} from "@prismux/core-shared/orchestrationV2PendingBackgroundWork";
import { threadErrorSummary } from "@prismux/core-shared/orchestrationV2ThreadError";
import { normalizeProjectPathForComparison } from "@prismux/core-shared/path";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import type * as SqlClient from "effect/sql/SqlClient";
import { ProjectionStoreReadError } from "../../ProjectionStoreErrors.ts";
import type { ProjectionStoreV2Shape, ShellSnapshotOptions } from "../ProjectionContracts.ts";
import {
  decodeRuntimeRequestPayload,
  decodeThreadPayload,
  decodeTurnItemPayload,
  shellSnapshotReadError,
} from "../ProjectionSchemaCodecs.ts";
import { ORCHESTRATION_V2_PROJECTION_SCHEMA_VERSION } from "../ProjectionState.ts";
import {
  activeProviderGoalForShell,
  linkCardStillAsks,
  pendingRuntimeRequestSummary,
  providerInstanceHistoryForShell,
  secretRequestAsPendingInput,
  shellForkSourceIds,
  shellFromState,
  shellStatusFromStoredRunStatus,
  visibleItemCountForShell,
} from "./shellDerivation.ts";
import type { makeShellSqlQueries } from "./shellSqlQueries.ts";
import type {
  ShellRun,
  ShellRunItemCountRow,
  ShellRunRow,
  ShellThreadRow,
  ShellThreadState,
} from "./shellTypes.ts";

/** 负责将 SQL 查询结果解码并组装为完整的 Shell 快照与单线程 Shell 视图。 */
export function makeShellSnapshotAssembler(
  sql: SqlClient.SqlClient,
  shellQueries: ReturnType<typeof makeShellSqlQueries>,
) {
  const {
    selectShellThreadRows,
    loadMissingForkAncestorRows,
    selectShellRunRows,
    selectShellRunItemCounts,
    selectShellItemCounts,
    selectShellProviderThreadRows,
    selectShellPendingTurnItemRows,
    runMapsByThreadId,
    shellItemCountMap,
    pendingBackgroundDataByThreadId,
  } = shellQueries;

  const shellThreadStateFromRow =
    /* 逐行解码由外层快照或单线程读取持有追踪 Span。 */
    Effect.fnUntraced(function* (input: {
      readonly row: ShellThreadRow;
      readonly runsByThreadId: ReadonlyMap<ThreadId, Map<RunId, ShellRun>>;
      readonly itemCountsByThreadId: ReadonlyMap<ThreadId, Map<RunId, number>>;
      readonly shellItemCountsByThreadId: ReadonlyMap<
        ThreadId,
        { readonly itemCount: number; readonly runlessItemCount: number }
      >;
      readonly providerThreadsByThreadId: ReadonlyMap<
        ThreadId,
        ReadonlyArray<OrchestrationV2ThreadProjection["providerThreads"][number]>
      >;
      readonly pendingTurnItemsByThreadId: ReadonlyMap<
        ThreadId,
        ReadonlyArray<OrchestrationV2TurnItem>
      >;
    }) {
      const {
        row,
        runsByThreadId,
        itemCountsByThreadId,
        shellItemCountsByThreadId,
        providerThreadsByThreadId,
        pendingTurnItemsByThreadId,
      } = input;
      const thread = yield* decodeThreadPayload(row.payload_json);
      const latestUserAuthoredMessageAt =
        row.latest_user_authored_message_at === null
          ? null
          : DateTime.makeUnsafe(row.latest_user_authored_message_at);
      const waitingCards = [
        row.pending_secret_request_payload_json === null
          ? null
          : yield* decodeTurnItemPayload(row.pending_secret_request_payload_json),
        row.pending_link_request_payload_json === null
          ? null
          : yield* decodeTurnItemPayload(row.pending_link_request_payload_json),
      ]
        .filter((item) => item !== null)
        .filter(
          (item) =>
            item.type !== "link_request" || linkCardStillAsks(item, latestUserAuthoredMessageAt),
        );
      let pendingRuntimeRequest =
        row.pending_request_payload_json !== null
          ? pendingRuntimeRequestSummary(
              yield* decodeRuntimeRequestPayload(row.pending_request_payload_json),
            )
          : null;
      if (
        (pendingRuntimeRequest === null || pendingRuntimeRequest.kind === "user_input") &&
        waitingCards.length > 0
      ) {
        const waitingCard = secretRequestAsPendingInput(
          waitingCards.toSorted(
            (left, right) =>
              DateTime.toEpochMillis(right.updatedAt) - DateTime.toEpochMillis(left.updatedAt),
          )[0] ?? null,
        );
        if (
          waitingCard !== null &&
          (pendingRuntimeRequest === null ||
            DateTime.toEpochMillis(waitingCard.createdAt) >=
              DateTime.toEpochMillis(pendingRuntimeRequest.createdAt))
        ) {
          pendingRuntimeRequest = waitingCard;
        }
      }
      let terminalFailureItem =
        row.terminal_failure_payload_json === null
          ? null
          : yield* decodeTurnItemPayload(row.terminal_failure_payload_json);
      let latestRunId = row.latest_run_id === null ? null : RunId.make(row.latest_run_id);
      let latestRunStatus = shellStatusFromStoredRunStatus(row.latest_run_status);
      let latestRunRequestedAt =
        row.latest_run_requested_at === null
          ? null
          : DateTime.makeUnsafe(row.latest_run_requested_at);
      let latestRunStartedAt =
        row.latest_run_started_at === null ? null : DateTime.makeUnsafe(row.latest_run_started_at);
      let latestRunCompletedAt =
        row.latest_run_completed_at === null
          ? null
          : DateTime.makeUnsafe(row.latest_run_completed_at);
      let latestRunStopRequested = row.latest_run_stop_requested === 1;
      let latestRunBackgroundWake = row.latest_run_background_wake === 1;
      if (row.blocking_run_id !== null && row.blocking_failure_payload_json !== null) {
        const blockingFailure = yield* decodeTurnItemPayload(
          row.blocking_failure_payload_json,
        ).pipe(Effect.orElseSucceed(() => null));
        const blocksQueue =
          threadErrorSummary(
            blockingFailure?.type === "error" ? blockingFailure.failure : null,
            row.last_error,
          ).lastErrorClass === "usage_limit";
        if (blocksQueue && blockingFailure !== null) {
          terminalFailureItem = blockingFailure;
          latestRunId = RunId.make(row.blocking_run_id);
          latestRunStopRequested = row.blocking_run_stop_requested === 1;
          latestRunBackgroundWake = row.blocking_run_background_wake === 1;
          latestRunStatus = "failed";
          latestRunRequestedAt =
            row.blocking_run_requested_at === null
              ? null
              : DateTime.makeUnsafe(row.blocking_run_requested_at);
          latestRunStartedAt =
            row.blocking_run_started_at === null
              ? null
              : DateTime.makeUnsafe(row.blocking_run_started_at);
          latestRunCompletedAt =
            row.blocking_run_completed_at === null
              ? null
              : DateTime.makeUnsafe(row.blocking_run_completed_at);
        }
      }
      const pendingBackgroundTasks = [
        ...derivePendingBackgroundWork({
          latestRun:
            latestRunId === null || latestRunStatus === "idle"
              ? null
              : {
                  id: latestRunId,
                  ordinal: 0,
                  status: latestRunStatus,
                },
          providerThreads: providerThreadsByThreadId.get(thread.id) ?? [],
          turnItems: pendingTurnItemsByThreadId.get(thread.id) ?? [],
          activeProviderThreadId: thread.activeProviderThreadId,
          hasActiveRun: row.active_run_id !== null,
          pullRequests: thread.pullRequests,
        }),
      ];
      return {
        thread,
        latestRunId,
        latestRunStatus,
        latestRunRequestedAt,
        latestRunStartedAt,
        latestRunCompletedAt,
        latestRunStopRequested,
        latestRunBackgroundWake,
        activeRunId: row.active_run_id === null ? null : RunId.make(row.active_run_id),
        blockedOnThreadWait: deriveBlockedOnThreadWait({
          activeRun:
            row.active_run_id === null || row.active_run_status !== "running"
              ? null
              : { id: RunId.make(row.active_run_id), status: "running" },
          turnItems: pendingTurnItemsByThreadId.get(thread.id) ?? [],
        }),
        activityRunStartedAt:
          row.activity_run_started_at === null
            ? null
            : DateTime.makeUnsafe(row.activity_run_started_at),
        activityRunStatus:
          row.activity_run_status === "preparing" ||
          row.activity_run_status === "starting" ||
          row.activity_run_status === "running" ||
          row.activity_run_status === "waiting"
            ? row.activity_run_status
            : null,
        ...threadErrorSummary(
          terminalFailureItem?.type === "error" ? terminalFailureItem.failure : null,
          row.last_error,
          { latestRunStatus },
        ),
        pendingRuntimeRequest,
        latestUserMessageAt:
          row.latest_user_message_at === null
            ? null
            : DateTime.makeUnsafe(row.latest_user_message_at),
        latestUserAuthoredMessageAt,
        hasActionableProposedPlan: row.has_actionable_proposed_plan === 1,
        archiveCategory: deriveThreadArchiveCategory({
          lineage: thread.lineage,
          delegatedFrom: thread.delegatedFrom,
          creationSource: thread.creationSource,
          scheduledTaskId: row.has_scheduled_task === 1 ? "scheduled" : null,
        }),
        pendingBackgroundTasks,
        providerInstanceHistory: providerInstanceHistoryForShell({
          threadId: thread.id,
          providerThreads: providerThreadsByThreadId.get(thread.id) ?? [],
        }),
        goal: activeProviderGoalForShell(
          providerThreadsByThreadId.get(thread.id) ?? [],
          thread.activeProviderThreadId,
        ),
        itemCount: shellItemCountsByThreadId.get(thread.id)?.itemCount ?? 0,
        runlessItemCount: shellItemCountsByThreadId.get(thread.id)?.runlessItemCount ?? 0,
        updatedAt: thread.updatedAt,
        runsById: runsByThreadId.get(ThreadId.make(row.thread_id)) ?? new Map(),
        itemCountByRunId: itemCountsByThreadId.get(ThreadId.make(row.thread_id)) ?? new Map(),
      } satisfies ShellThreadState;
    });

  const readShellSnapshotRows = Effect.fn("ProjectionStore.readShellSnapshotRows")(function* (
    options: ShellSnapshotOptions | undefined,
  ) {
    const worktreeKey =
      options?.worktreePath === undefined
        ? undefined
        : normalizeProjectPathForComparison(options.worktreePath);
    const targetThreadRows = (yield* selectShellThreadRows(undefined, options)).filter(
      (row) =>
        worktreeKey === undefined ||
        (row.worktree_path !== null &&
          normalizeProjectPathForComparison(row.worktree_path) === worktreeKey),
    );
    const targetThreadIds = new Set(targetThreadRows.map((row) => ThreadId.make(row.thread_id)));
    const rowsByThreadId = new Map(
      targetThreadRows.map((row) => [ThreadId.make(row.thread_id), row] as const),
    );
    yield* loadMissingForkAncestorRows(rowsByThreadId);

    const threadRows = [...rowsByThreadId.values()];
    const threadIds = [...rowsByThreadId.keys()];
    const forkSourceIds = shellForkSourceIds(threadRows);
    const readForThreadIds = <A, E>(
      read: (ids: ReadonlyArray<ThreadId>) => Effect.Effect<ReadonlyArray<A>, E>,
      ids: ReadonlyArray<ThreadId> = threadIds,
    ) => (ids.length === 0 ? Effect.succeed([] as ReadonlyArray<A>) : read(ids));
    const [
      runRows,
      itemCountRows,
      shellItemCountRows,
      sequenceRows,
      providerThreadRows,
      pendingTurnItemRows,
    ] = yield* Effect.all([
      readForThreadIds(selectShellRunRows, forkSourceIds),
      readForThreadIds(selectShellRunItemCounts, forkSourceIds),
      readForThreadIds(selectShellItemCounts),
      sql<{ readonly snapshot_sequence: number | null }>`
        SELECT MAX(sequence) AS snapshot_sequence
        FROM orchestration_events
        WHERE application_event_version = 2
          AND aggregate_kind = 'thread'
      `,
      readForThreadIds(selectShellProviderThreadRows),
      readForThreadIds((ids) =>
        selectShellPendingTurnItemRows(
          ids,
          threadRows.flatMap((row) =>
            row.active_run_id !== null && row.active_run_status === "running"
              ? [row.active_run_id]
              : [],
          ),
        ),
      ),
    ]);
    return {
      targetThreadIds,
      threadRows,
      runRows,
      itemCountRows,
      shellItemCountRows,
      sequenceRows,
      providerThreadRows,
      pendingTurnItemRows,
    };
  });

  const decodeShellSnapshot = Effect.fn("ProjectionStore.decodeShellSnapshot")(function* ({
    targetThreadIds,
    threadRows,
    runRows,
    itemCountRows,
    shellItemCountRows,
    sequenceRows,
    providerThreadRows,
    pendingTurnItemRows,
  }: Effect.Success<ReturnType<typeof readShellSnapshotRows>>) {
    const { runsByThreadId, itemCountsByThreadId } = runMapsByThreadId({
      runRows,
      itemCountRows,
    });
    const shellItemCountsByThreadId = shellItemCountMap(shellItemCountRows);
    const { providerThreadsByThreadId, pendingTurnItemsByThreadId } =
      yield* pendingBackgroundDataByThreadId({ providerThreadRows, pendingTurnItemRows });
    const states = yield* Effect.forEach(threadRows, (row) =>
      shellThreadStateFromRow({
        row,
        runsByThreadId,
        itemCountsByThreadId,
        shellItemCountsByThreadId,
        providerThreadsByThreadId,
        pendingTurnItemsByThreadId,
      }),
    );
    const statesByThreadId = new Map(states.map((state) => [state.thread.id, state]));

    const shells = states
      .filter((state) => targetThreadIds.has(state.thread.id))
      .map((state) =>
        shellFromState({
          state,
          visibleItemCount: visibleItemCountForShell({
            threadId: state.thread.id,
            statesByThreadId,
          }),
        }),
      );

    return {
      schemaVersion: ORCHESTRATION_V2_PROJECTION_SCHEMA_VERSION,
      snapshotSequence: sequenceRows[0]?.snapshot_sequence ?? 0,
      threads: shells.filter((thread) => thread.archivedAt === null),
      archivedThreads: shells.filter((thread) => thread.archivedAt !== null),
    };
  }, Effect.mapError(shellSnapshotReadError));

  const readShellSnapshot: ProjectionStoreV2Shape["readShellSnapshot"] = (options) =>
    readShellSnapshotRows(options).pipe(
      Effect.mapError(shellSnapshotReadError),
      Effect.map(decodeShellSnapshot),
    );

  const getShellSnapshot: ProjectionStoreV2Shape["getShellSnapshot"] = (options) =>
    sql
      .withTransaction(readShellSnapshotRows(options))
      .pipe(Effect.mapError(shellSnapshotReadError), Effect.flatMap(decodeShellSnapshot));

  const getThreadShell: ProjectionStoreV2Shape["getThreadShell"] = (threadId) =>
    sql
      .withTransaction(
        Effect.gen(function* () {
          const targetRow = (yield* selectShellThreadRows(threadId, { includeDeleted: false }))[0];
          if (targetRow === undefined) {
            return null;
          }
          const rowsByThreadId = new Map<ThreadId, ShellThreadRow>([[threadId, targetRow]]);
          yield* loadMissingForkAncestorRows(rowsByThreadId);

          const threadIds = [...rowsByThreadId.keys()];
          const forkSourceIds = shellForkSourceIds([...rowsByThreadId.values()]);
          const [
            runRows,
            itemCountRows,
            shellItemCountRows,
            providerThreadRows,
            pendingTurnItemRows,
          ] = yield* Effect.all([
            forkSourceIds.length === 0
              ? Effect.succeed([] as ReadonlyArray<ShellRunRow>)
              : selectShellRunRows(forkSourceIds),
            forkSourceIds.length === 0
              ? Effect.succeed([] as ReadonlyArray<ShellRunItemCountRow>)
              : selectShellRunItemCounts(forkSourceIds),
            selectShellItemCounts(threadIds),
            selectShellProviderThreadRows(threadIds),
            selectShellPendingTurnItemRows(
              threadIds,
              [...rowsByThreadId.values()].flatMap((row) =>
                row.active_run_id !== null && row.active_run_status === "running"
                  ? [row.active_run_id]
                  : [],
              ),
            ),
          ]);
          const { runsByThreadId, itemCountsByThreadId } = runMapsByThreadId({
            runRows,
            itemCountRows,
          });
          const shellItemCountsByThreadId = shellItemCountMap(shellItemCountRows);
          const { providerThreadsByThreadId, pendingTurnItemsByThreadId } =
            yield* pendingBackgroundDataByThreadId({ providerThreadRows, pendingTurnItemRows });

          const states = yield* Effect.forEach([...rowsByThreadId.values()], (row) =>
            shellThreadStateFromRow({
              row,
              runsByThreadId,
              itemCountsByThreadId,
              shellItemCountsByThreadId,
              providerThreadsByThreadId,
              pendingTurnItemsByThreadId,
            }),
          );
          const statesByThreadId = new Map(states.map((state) => [state.thread.id, state]));
          const state = statesByThreadId.get(threadId);
          if (state === undefined) {
            return null;
          }
          return shellFromState({
            state,
            visibleItemCount: visibleItemCountForShell({ threadId, statesByThreadId }),
          });
        }),
      )
      .pipe(Effect.mapError((cause) => new ProjectionStoreReadError({ threadId, cause })));

  return {
    shellThreadStateFromRow,
    readShellSnapshot,
    getShellSnapshot,
    getThreadShell,
  };
}
