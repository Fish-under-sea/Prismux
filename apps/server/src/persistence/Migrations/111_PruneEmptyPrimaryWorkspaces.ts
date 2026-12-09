import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";
import { isChiefWorkspacePath } from "../../chief/chiefWorkspace.ts";

/**
 * 清理历史上由 109_Workspaces 或旧版 project.created 自动生成的普通项目空壳主工作区：
 * - 仅针对 `kind = 'primary'` 且尚未软删除的记录；
 * - 跳过主秘书工作区（永远保留单一受管工作区）；
 * - 跳过已自定义重命名或已置顶的主工作区；
 * - 跳过名下仍存在任意未删除会话的主工作区。
 */
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  const candidates = yield* sql<{
    readonly workspace_id: string;
    readonly project_id: string;
    readonly workspace_root: string | null;
    readonly updated_at: string;
  }>`
    SELECT
      w.workspace_id,
      w.project_id,
      p.workspace_root,
      w.updated_at
    FROM projection_workspaces w
    LEFT JOIN projection_projects p ON p.project_id = w.project_id
    WHERE w.kind = 'primary'
      AND w.deleted_at IS NULL
      AND w.has_custom_title = 0
      AND w.pinned_at IS NULL
      AND NOT EXISTS (
        SELECT 1
        FROM orchestration_v2_projection_threads t
        WHERE t.deleted_at IS NULL
          AND (
            t.workspace_id = w.workspace_id
            OR (
              json_valid(t.payload_json)
              AND json_extract(t.payload_json, '$.workspaceId') = w.workspace_id
            )
          )
      )
  `;

  for (const row of candidates) {
    if (row.workspace_root !== null && isChiefWorkspacePath(row.workspace_root)) {
      continue;
    }
    yield* sql`
      UPDATE projection_workspaces
      SET deleted_at = updated_at
      WHERE workspace_id = ${row.workspace_id}
        AND deleted_at IS NULL
    `;
  }
});
