import * as Effect from "effect/Effect";
import type * as SqlClient from "effect/sql/SqlClient";
import { ProjectionStoreReadError } from "../ProjectionStoreErrors.ts";
import type { ProjectionRecords, ProjectionStoreV2Shape } from "./ProjectionContracts.ts";
import type { makeProjectionQueries } from "./ProjectionQueries.ts";
import {
  controlReadError,
  isProjectionStoreReadError,
  isProjectionStoreThreadNotFoundError,
} from "./ProjectionSchemaCodecs.ts";
import { makeForkProjectionReader } from "./canonical/forkProjectionReader.ts";

/** 规范投影仓储薄门面：封装线程投影、按需字段切片与运行级关联记录事务读。 */
export function makeCanonicalProjectionRepository(
  sql: SqlClient.SqlClient,
  projectionQueries: ReturnType<typeof makeProjectionQueries>,
) {
  const { readCanonicalProjection, readProjection } = makeForkProjectionReader(
    sql,
    projectionQueries,
  );

  const getThreadProjection: ProjectionStoreV2Shape["getThreadProjection"] = (threadId) =>
    sql
      .withTransaction(readProjection(threadId, new Set()))
      .pipe(
        Effect.mapError((cause) =>
          isProjectionStoreThreadNotFoundError(cause) || isProjectionStoreReadError(cause)
            ? cause
            : new ProjectionStoreReadError({ threadId, cause }),
        ),
      );

  const getThreadRecords: ProjectionStoreV2Shape["getThreadRecords"] = (threadId, fields, filter) =>
    sql.withTransaction(readCanonicalProjection(threadId, undefined, fields, filter)).pipe(
      Effect.map(
        (projection) =>
          Object.fromEntries([
            ["thread", projection.thread],
            ...fields.map((field) => [field, projection[field]]),
          ]) as ProjectionRecords<(typeof fields)[number]>,
      ),
      Effect.mapError(controlReadError(threadId)),
    );

  const getRunProviderRecords: ProjectionStoreV2Shape["getRunProviderRecords"] = Effect.fn(
    "ProjectionStore.getRunProviderRecords",
  )(
    function* (threadId, runId, nodeId) {
      const controls = yield* getThreadRecords(threadId, ["runs", "nodes"], {
        runIds: [runId],
        nodeIds: [nodeId],
      });
      const run = controls.runs[0];
      const attemptIds = run?.activeAttemptId == null ? [] : [run.activeAttemptId];
      const records = yield* getThreadRecords(
        threadId,
        ["providerThreads", "providerTurns", "attempts"],
        {
          providerThreadIds: run?.providerThreadId == null ? [] : [run.providerThreadId],
          providerTurnAttemptIds: attemptIds,
          attemptIds,
        },
      );
      const attemptTurnId = records.attempts[0]?.providerTurnId;
      if (records.providerTurns.length > 0 || attemptTurnId == null)
        return { ...controls, ...records };
      // 被引导接管的运行尝试可能指向另一个尝试开启的提供方轮次。
      const { providerTurns } = yield* getThreadRecords(threadId, ["providerTurns"], {
        providerTurnIds: [attemptTurnId],
      });
      return { ...controls, ...records, providerTurns };
    },
    (effect, threadId, _runId, _nodeId) =>
      sql.withTransaction(effect).pipe(Effect.mapError(controlReadError(threadId))),
  );

  const getRunCardRecords: ProjectionStoreV2Shape["getRunCardRecords"] = Effect.fn(
    "ProjectionStore.getRunCardRecords",
  )(
    function* (threadId, runId, nodeId, cardType) {
      const records = yield* getRunProviderRecords(threadId, runId, nodeId);
      const { turnItems } = yield* getThreadRecords(threadId, ["turnItems"], {
        turnItemTypes: [cardType],
      });
      return { ...records, turnItems };
    },
    (effect, threadId) =>
      sql.withTransaction(effect).pipe(Effect.mapError(controlReadError(threadId))),
  );

  return {
    getThreadProjection,
    getThreadRecords,
    getRunProviderRecords,
    getRunCardRecords,
    readProjection,
  };
}
