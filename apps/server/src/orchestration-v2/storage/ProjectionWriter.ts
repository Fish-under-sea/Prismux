import type { ThreadId } from "@prismux/core-contracts";
import * as Effect from "effect/Effect";
import type * as SqlClient from "effect/sql/SqlClient";
import { ProjectionStoreApplyEventError } from "../ProjectionStoreErrors.ts";
import {
  ProviderBatchProjectionState,
  writeThreadTouches,
  type ProviderBatchProjection,
} from "./ProjectionBatchState.ts";
import type { ProjectionStoreV2Shape } from "./ProjectionContracts.ts";
import { encodeThreadUpdatedAt } from "./ProjectionSchemaCodecs.ts";
import { applyContentAndCheckpointEvent } from "./writer/applyContentAndCheckpoint.ts";
import { applyExecutionEvent } from "./writer/applyExecutionEvents.ts";
import { applyThreadAndRunEvent } from "./writer/applyThreadAndRunEvents.ts";
import { THREAD_NON_TOUCH_EVENT_TYPES } from "./writer/writerHelpers.ts";

export { type ProviderBatchProjection, ProviderBatchProjectionState, writeThreadTouches };

/** 投影写入薄门面：负责批处理触碰调度并分派至各领域写入器。 */
export function makeProjectionWriter(
  sql: SqlClient.SqlClient,
  threadReadRepository: Pick<ProjectionStoreV2Shape, "getThread">,
  invalidate: (threadId: ThreadId) => void,
) {
  const { getThread } = threadReadRepository;

  const apply: ProjectionStoreV2Shape["apply"] =
    /* 逐条事件写入由外层编排操作持有 Span，避免为每条事件制造冗余追踪节点。 */
    Effect.fnUntraced(
      function* (event) {
        // 已读回执只更新访问时间与打开次数。读端仍用事件序号核验缓存版本。
        if (event.type !== "thread.visit-recorded") invalidate(event.threadId);
        let updatedCurrentThread = false;
        const batch = yield* ProviderBatchProjectionState;
        // 重写线程行的事件依赖读取到的最新状态，因此须先把延后的时间戳触碰落库。
        const rewrittenThreadId = THREAD_NON_TOUCH_EVENT_TYPES.has(event.type)
          ? event.threadId
          : null;
        const deferredUpdatedAt =
          rewrittenThreadId === null ? undefined : batch?.threadTouches.get(rewrittenThreadId);
        if (batch !== undefined && rewrittenThreadId !== null && deferredUpdatedAt !== undefined) {
          batch.threadTouches.delete(rewrittenThreadId);
          yield* writeThreadTouches(sql, new Map([[rewrittenThreadId, deferredUpdatedAt]]));
        }

        switch (event.type) {
          case "thread.pull-request-link-updated":
          case "thread.visit-recorded":
          case "thread.created":
          case "thread.archived":
          case "thread.unarchived":
          case "thread.deleted":
          case "thread.settled":
          case "thread.unsettled":
          case "thread.snoozed":
          case "thread.unsnoozed":
          case "thread.auto-settle-set":
          case "thread.pinned":
          case "thread.unpinned":
          case "thread.pin-reordered":
          case "thread.active-reordered":
          case "thread.tags-updated":
          case "thread.visited":
          case "thread.marked-unread":
          case "thread.metadata-updated":
          case "thread.pull-request-synced":
          case "thread.issue-synced":
          case "thread.runtime-mode-updated":
          case "thread.interaction-mode-updated":
          case "thread.model-selection-updated":
          case "thread.provider-switched":
          case "thread.guest-share-updated":
          case "run.created":
          case "run.updated":
          case "run.background-work-cancelled":
          case "run.output-submitted": {
            yield* applyThreadAndRunEvent(sql, getThread, event);
            break;
          }
          case "run-attempt.created":
          case "run-attempt.updated":
          case "node.updated":
          case "subagent.updated":
          case "provider-session.attached":
          case "provider-session.updated":
          case "provider-session.detached":
          case "provider-thread.updated":
          case "provider-turn.updated":
          case "runtime-request.updated": {
            updatedCurrentThread = yield* applyExecutionEvent({ sql, batch, invalidate }, event);
            break;
          }
          case "message.updated":
          case "plan.updated":
          case "turn-item.updated":
          case "checkpoint-scope.created":
          case "checkpoint.captured":
          case "checkpoint.rollback-requested":
          case "context-handoff.updated":
          case "context-transfer.created":
          case "context-transfer.updated": {
            yield* applyContentAndCheckpointEvent(sql, event);
            break;
          }
        }

        if (!THREAD_NON_TOUCH_EVENT_TYPES.has(event.type) && !updatedCurrentThread) {
          const updatedAt = yield* encodeThreadUpdatedAt(event.occurredAt);
          if (batch !== undefined) batch.threadTouches.set(event.threadId, updatedAt);
          else yield* writeThreadTouches(sql, new Map([[event.threadId, updatedAt]]));
        }
      },
      (effect, event) =>
        effect.pipe(
          Effect.mapError(
            (cause) =>
              new ProjectionStoreApplyEventError({
                eventType: event.type,
                cause,
              }),
          ),
        ),
    );

  return { apply };
}
