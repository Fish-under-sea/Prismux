import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`DROP TABLE IF EXISTS orchestration_v2_events`;
  yield* sql`DROP TABLE IF EXISTS orchestration_v2_command_receipts`;
  yield* sql`DROP TABLE IF EXISTS orchestration_v2_thread_launch_workflows`;
  // 106 已覆盖规范化路径查询。运行状态覆盖索引仍受 ProjectionStore 强制引用。
  yield* sql`DROP INDEX IF EXISTS orchestration_v2_projection_threads_worktree_path_idx`;
});
