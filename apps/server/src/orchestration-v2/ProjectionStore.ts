import * as Context from "effect/Context";
import * as NodeSqliteClient from "@prismux/core-shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";
import {
  ProjectionStoreApplyEventError,
  ProjectionStoreReadError,
  ProjectionStoreSetupError,
  ProjectionStoreThreadNotFoundError,
  ProjectionStoreV2Error,
} from "./ProjectionStoreErrors.ts";
import { type ProjectionStoreV2Shape } from "./storage/ProjectionContracts.ts";
import { makeProjectionWriter } from "./storage/ProjectionWriter.ts";
import { makeCanonicalProjectionRepository } from "./storage/CanonicalProjectionRepository.ts";
import { makeThreadReadRepository } from "./storage/ThreadReadRepository.ts";
import { makeExecutionContextRepository } from "./storage/ExecutionContextRepository.ts";
import { makeShellReadRepository } from "./storage/ShellReadRepository.ts";
import { makeTimelinePagingRepository } from "./storage/TimelinePagingRepository.ts";
import { makeProjectionQueries } from "./storage/ProjectionQueries.ts";
export { threadShellFromProjection } from "./storage/ShellReadRepository.ts";
export {
  type ProviderBatchProjection,
  ProviderBatchProjectionState,
  writeThreadTouches,
} from "./storage/ProjectionWriter.ts";
export {
  ORCHESTRATION_V2_PROJECTION_SCHEMA_VERSION,
  emptyProjection,
  applyToProjection,
  forkInheritedRunOrdinals,
} from "./storage/ProjectionState.ts";
export {
  encodeSubagentPayload,
  encodeProviderThreadPayload,
  encodeTurnItemPayload,
} from "./storage/ProjectionSchemaCodecs.ts";
export {
  type ProjectionRecoveryKind,
  type ProjectionLimitRecoveryCandidate,
  type ProjectionThreadPullRequests,
  type ProjectionSettlementCandidate,
  type ProjectionCheckpointContext,
  type ProjectionCheckpointCaptureContext,
  type ProjectionCheckpointRollbackContext,
  type ProjectionProviderControlContext,
  type ProjectionProviderControlTarget,
  type ProjectionRuntimeRecoveryState,
  type ProjectionPendingUserInputs,
  type ProjectionThreadProviderContext,
  type ProjectionRuntimeResponseContext,
  type ProjectionRecordFilter,
  type ProjectionRecordField,
  type ProjectionRecords,
  type ProjectionTimelinePageOptions,
  type ProjectionTimelinePage,
  type ShellSnapshotOptions,
  type ActiveShellIndexEntry,
  type ActiveThreadListEntry,
  type OlderSettledThreadsQuery,
  type OlderSettledThreadsListing,
  type ProjectionStoreV2Shape,
  type AgentAwarenessThread,
} from "./storage/ProjectionContracts.ts";
export {
  ProjectionStoreApplyEventError,
  ProjectionStoreReadError,
  ProjectionStoreSetupError,
  ProjectionStoreThreadNotFoundError,
  ProjectionStoreV2Error,
};

export class ProjectionStoreV2 extends Context.Service<ProjectionStoreV2, ProjectionStoreV2Shape>()(
  "@prismux/server/orchestration-v2/ProjectionStore/ProjectionStoreV2",
) {}

export const layer: Layer.Layer<ProjectionStoreV2, never, SqlClient.SqlClient> = Layer.effect(
  ProjectionStoreV2,
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const projectionQueries = makeProjectionQueries(sql);
    const canonicalProjectionRepository = makeCanonicalProjectionRepository(sql, projectionQueries);
    const { getThreadProjection, getThreadRecords, getRunProviderRecords, getRunCardRecords } =
      canonicalProjectionRepository;
    const threadReadRepository = makeThreadReadRepository(sql, canonicalProjectionRepository);
    const {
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
    } = threadReadRepository;
    const executionContextRepository = makeExecutionContextRepository(
      sql,
      projectionQueries,
      threadReadRepository,
    );
    const {
      getLimitRecoveryCandidates,
      getLimitRecoveryWakeAt,
      getRecoveryThreadIds,
      getUnreadableThreadIds,
      getTurnStartContext,
      getTurnStartHistory,
      getRuntimeRecoveryProjection,
      getProviderControlContext,
      getRunningTurnContext,
      getThreadProviderContext,
      getRuntimeResponseContext,
      getCheckpointContext,
      getCheckpointCaptureContext,
      getCheckpointRollbackContext,
    } = executionContextRepository;
    const shellReadRepository = makeShellReadRepository(sql, projectionQueries);
    const {
      getSettlementCandidates,
      getOpenRemoteDelegatedTasks,
      getThreadsWithPullRequests,
      readShellSnapshot,
      getPullRequestSnapshot,
      getAgentAwarenessSnapshot,
      getShellSnapshot,
      listActiveSubagentThreadIds,
      countThreads,
      listActiveShellIndex,
      listActiveThreads,
      listOlderSettledThreads,
      getThreadShell,
    } = shellReadRepository;
    const timelinePagingRepository = yield* makeTimelinePagingRepository(
      sql,
      canonicalProjectionRepository,
      projectionQueries,
    );
    const {
      getThreadSnapshot,
      getThreadHistoryPage,
      getTimelinePage,
      getThreadSnapshotWindow,
      searchThread,
      searchThreadStream,
    } = timelinePagingRepository;
    const projectionWriter = makeProjectionWriter(
      sql,
      threadReadRepository,
      timelinePagingRepository.invalidate,
    );
    const { apply } = projectionWriter;
    const readOnReader =
      <Args extends ReadonlyArray<unknown>, A, E, R>(
        method: (...args: Args) => Effect.Effect<A, E, R>,
      ) =>
      (...args: Args): Effect.Effect<A, E, R> =>
        method(...args).pipe(NodeSqliteClient.readOnly);

    return {
      apply,
      getAgentAwarenessSnapshot: readOnReader(getAgentAwarenessSnapshot),
      getShellSnapshot: readOnReader(getShellSnapshot),
      getPullRequestSnapshot: readOnReader(getPullRequestSnapshot),
      listActiveSubagentThreadIds: readOnReader(listActiveSubagentThreadIds),
      countThreads: readOnReader(countThreads),
      listActiveShellIndex: readOnReader(listActiveShellIndex),
      listActiveThreads: readOnReader(listActiveThreads),
      readShellSnapshot: readOnReader(readShellSnapshot),
      listOlderSettledThreads: readOnReader(listOlderSettledThreads),
      getThreadShell: readOnReader(getThreadShell),
      findGuestShareThreadId: readOnReader(findGuestShareThreadId),
      getThread: readOnReader(getThread),
      findThread: readOnReader(findThread),
      getSettlementCandidates: readOnReader(getSettlementCandidates),
      getThreadsWithPullRequests: readOnReader(getThreadsWithPullRequests),
      getThreadTitles: readOnReader(getThreadTitles),
      getThreadLinkMetadata: readOnReader(getThreadLinkMetadata),
      getThreadWorktreePaths: readOnReader(getThreadWorktreePaths),
      getOpenRemoteDelegatedTasks: getOpenRemoteDelegatedTasks.pipe(NodeSqliteClient.readOnly),
      getThreadProjection: readOnReader(getThreadProjection),
      getTurnStartContext: readOnReader(getTurnStartContext),
      getTurnStartHistory: readOnReader(getTurnStartHistory),
      getRuntimeRecoveryProjection: readOnReader(getRuntimeRecoveryProjection),
      getRunningTurnContext: readOnReader(getRunningTurnContext),
      getThreadProviderContext: readOnReader(getThreadProviderContext),
      getRuntimeResponseContext: readOnReader(getRuntimeResponseContext),
      getCheckpointContext: readOnReader(getCheckpointContext),
      getCheckpointCaptureContext: readOnReader(getCheckpointCaptureContext),
      getCheckpointRollbackContext: readOnReader(getCheckpointRollbackContext),
      getRunMessage: readOnReader(getRunMessage),
      getDelegatedChildControls: readOnReader(getDelegatedChildControls),
      getRun: readOnReader(getRun),
      canStartQueuedRun: readOnReader(canStartQueuedRun),
      getHeldQueuedRuns: readOnReader(getHeldQueuedRuns),
      getPendingNativeUserInputs: readOnReader(getPendingNativeUserInputs),
      hasUnpairedRunInterruptRequest: readOnReader(hasUnpairedRunInterruptRequest),
      hasRunInterruptRequest: readOnReader(hasRunInterruptRequest),
      getRunProviderRecords: readOnReader(getRunProviderRecords),
      getRunCardRecords: readOnReader(getRunCardRecords),
      isNodeStored: readOnReader(isNodeStored),
      getMessageCount: readOnReader(getMessageCount),
      getTranscriptByteFloor: readOnReader(getTranscriptByteFloor),
      getSubagentCount: readOnReader(getSubagentCount),
      getRunCount: readOnReader(getRunCount),
      listAppOwnedChildThreadIds: readOnReader(listAppOwnedChildThreadIds),
      hasPendingDelegatedCompletion: readOnReader(hasPendingDelegatedCompletion),
      getNextTurnItemOrdinal: readOnReader(getNextTurnItemOrdinal),
      getTurnItem: readOnReader(getTurnItem),
      getMessagesById: readOnReader(getMessagesById),
      getThreadRecords: (threadId, fields, filter) =>
        getThreadRecords(threadId, fields, filter).pipe(NodeSqliteClient.readOnly),
      getRuntimeRequest: readOnReader(getRuntimeRequest),
      getPlan: readOnReader(getPlan),
      getProviderControlContext: readOnReader(getProviderControlContext),
      getLimitRecoveryCandidates: readOnReader(getLimitRecoveryCandidates),
      getLimitRecoveryWakeAt: readOnReader(getLimitRecoveryWakeAt),
      getRecoveryThreadIds: readOnReader(getRecoveryThreadIds),
      getUnreadableThreadIds: readOnReader(getUnreadableThreadIds),
      getThreadSnapshot: readOnReader(getThreadSnapshot),
      getThreadSnapshotWindow: readOnReader(getThreadSnapshotWindow),
      getTimelinePage: readOnReader(getTimelinePage),
      getThreadHistoryPage: readOnReader(getThreadHistoryPage),
      searchThread: readOnReader(searchThread),
      searchThreadStream,
      getThreadAttachmentIds: readOnReader(getThreadAttachmentIds),
    } satisfies ProjectionStoreV2Shape;
  }),
);
