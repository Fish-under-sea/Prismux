import type { NodeId, ThreadId } from "@prismux/core-contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import type * as SqlClient from "effect/sql/SqlClient";

/** 批次投影共享态，用于在单次事件批处理内缓存节点读取并合并线程时间戳触碰。 */
export interface ProviderBatchProjection {
  readonly nodeReads: Map<NodeId, string | undefined>;
  /** 线程 `updated_at` 延后更新队列，在批次提交前由 `writeThreadTouches` 一次性落库。 */
  readonly threadTouches: Map<ThreadId, string>;
}

export class ProviderBatchProjectionState extends Context.Reference<
  ProviderBatchProjection | undefined
>("prismux/orchestration-v2/ProjectionStore/ProviderBatchProjectionState", {
  defaultValue: () => undefined,
}) {}

/** 将批次内累计的线程 `updated_at` 触碰一次性写回投影线程表。 */
export const writeThreadTouches = Effect.fnUntraced(function* (
  sql: SqlClient.SqlClient,
  touches: ReadonlyMap<ThreadId, string>,
) {
  for (const [threadId, updatedAt] of touches) {
    yield* sql`
      UPDATE orchestration_v2_projection_threads
      SET
        updated_at = ${updatedAt},
        payload_json = json_set(payload_json, '$.updatedAt', ${updatedAt})
      WHERE thread_id = ${threadId}
    `;
  }
});
