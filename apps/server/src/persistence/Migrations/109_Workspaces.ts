// @effect-diagnostics-next-line nodeBuiltinImport:off - deterministic workspace ID hashing during SQLite migration.
import * as NodeCrypto from "node:crypto";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

function normalizeWorktreeKey(worktreePath: string): string {
  return worktreePath.trim().replaceAll("\\", "/").replace(/\/+$/, "").toLowerCase();
}

function worktreeDisplayName(worktreePath: string, branch: string | null): string {
  if (branch !== null && branch.trim().length > 0) {
    const trimmedBranch = branch.trim();
    const lastSegment = trimmedBranch.split("/").filter(Boolean).at(-1);
    if (lastSegment && lastSegment.length > 0) {
      return lastSegment;
    }
  }
  const normalized = worktreePath.trim().replaceAll("\\", "/").replace(/\/+$/, "");
  const base = normalized.split("/").filter(Boolean).at(-1);
  return base && base.length > 0 ? base : "Worktree";
}

function deterministicWorktreeWorkspaceId(projectId: string, normalizedKey: string): string {
  const hash = NodeCrypto.createHash("sha256")
    .update(`${projectId}\0${normalizedKey}`)
    .digest("hex")
    .slice(0, 16);
  return `ws:wt:${hash}`;
}

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  yield* sql`
    CREATE TABLE IF NOT EXISTS projection_workspaces (
      workspace_id TEXT PRIMARY KEY,
      project_id TEXT NOT NULL,
      kind TEXT NOT NULL,
      title TEXT NOT NULL,
      has_custom_title INTEGER NOT NULL DEFAULT 0,
      worktree_path TEXT,
      branch TEXT,
      base_ref TEXT,
      setup_status TEXT NOT NULL DEFAULT 'idle',
      setup_completed_at TEXT,
      task_folder_root TEXT,
      pinned_at TEXT,
      archived_at TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      deleted_at TEXT
    )
  `;

  yield* sql`
    CREATE INDEX IF NOT EXISTS idx_projection_workspaces_project_id
    ON projection_workspaces(project_id, deleted_at, created_at)
  `;

  yield* sql`
    CREATE INDEX IF NOT EXISTS idx_projection_workspaces_worktree_path
    ON projection_workspaces(
      lower(rtrim(replace(trim(worktree_path), '\\', '/'), '/'))
    )
    WHERE worktree_path IS NOT NULL AND deleted_at IS NULL
  `;

  // Extend the application high-water partial index so workspace events participate in
  // the single monotonic application sequence alongside project and V2 thread events.
  yield* sql`DROP INDEX IF EXISTS idx_orchestration_events_application_high_water`;
  yield* sql`
    CREATE INDEX idx_orchestration_events_application_high_water
    ON orchestration_events(sequence)
    WHERE aggregate_kind = 'project'
      OR aggregate_kind = 'workspace'
      OR (application_event_version = 2 AND aggregate_kind = 'thread')
  `;

  const threadColumns = yield* sql<{ readonly name: string }>`
    PRAGMA table_info(orchestration_v2_projection_threads)
  `;
  if (!threadColumns.some((column) => column.name === "workspace_id")) {
    yield* sql`
      ALTER TABLE orchestration_v2_projection_threads
      ADD COLUMN workspace_id TEXT
    `;
  }
  yield* sql`
    CREATE INDEX IF NOT EXISTS orchestration_v2_projection_threads_workspace_idx
    ON orchestration_v2_projection_threads(workspace_id)
  `;

  // 1. Ensure every existing project has its unique primary workspace.
  yield* sql`
    INSERT OR IGNORE INTO projection_workspaces (
      workspace_id,
      project_id,
      kind,
      title,
      has_custom_title,
      worktree_path,
      branch,
      base_ref,
      setup_status,
      setup_completed_at,
      task_folder_root,
      pinned_at,
      archived_at,
      created_at,
      updated_at,
      deleted_at
    )
    SELECT
      'primary:' || project_id,
      project_id,
      'primary',
      title,
      0,
      NULL,
      NULL,
      NULL,
      'ready',
      created_at,
      NULL,
      NULL,
      archived_at,
      created_at,
      updated_at,
      deleted_at
    FROM projection_projects
  `;

  // 2. Discover existing worktree paths on threads and create deduplicated worktree workspaces.
  const taskFolderRows = yield* sql<{
    readonly root: string;
    readonly project_path: string;
  }>`SELECT root, project_path FROM task_folders`;
  const taskFolderByPathKey = new Map<string, string>();
  for (const row of taskFolderRows) {
    taskFolderByPathKey.set(normalizeWorktreeKey(row.project_path), row.root);
    taskFolderByPathKey.set(normalizeWorktreeKey(row.root), row.root);
  }

  const threadRows = yield* sql<{
    readonly thread_id: string;
    readonly project_id: string;
    readonly worktree_path: string | null;
    readonly branch: string | null;
    readonly created_at: string;
    readonly updated_at: string;
    readonly deleted_at: string | null;
  }>`
    SELECT
      thread_id,
      project_id,
      CASE
        WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.worktreePath')
        ELSE NULL
      END AS worktree_path,
      CASE
        WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.branch')
        ELSE NULL
      END AS branch,
      created_at,
      updated_at,
      deleted_at
    FROM orchestration_v2_projection_threads
  `;

  interface BackfillWorktreeEntry {
    readonly workspaceId: string;
    readonly projectId: string;
    readonly worktreePath: string;
    branch: string | null;
    createdAt: string;
    updatedAt: string;
    hasActiveThread: boolean;
    latestDeletedAt: string | null;
    readonly taskFolderRoot: string | null;
  }

  const worktrees = new Map<string, BackfillWorktreeEntry>();
  const threadWorkspaceAssignments: Array<{
    readonly threadId: string;
    readonly workspaceId: string;
  }> = [];

  for (const row of threadRows) {
    const trimmedWorktree = row.worktree_path?.trim() ?? "";
    if (trimmedWorktree.length === 0) {
      threadWorkspaceAssignments.push({
        threadId: row.thread_id,
        workspaceId: `primary:${row.project_id}`,
      });
      continue;
    }
    const normalizedKey = normalizeWorktreeKey(trimmedWorktree);
    const mapKey = `${row.project_id}\0${normalizedKey}`;
    const workspaceId = deterministicWorktreeWorkspaceId(row.project_id, normalizedKey);
    const existing = worktrees.get(mapKey);
    if (existing === undefined) {
      worktrees.set(mapKey, {
        workspaceId,
        projectId: row.project_id,
        worktreePath: trimmedWorktree,
        branch: row.branch,
        createdAt: row.created_at,
        updatedAt: row.updated_at,
        hasActiveThread: row.deleted_at === null,
        latestDeletedAt: row.deleted_at,
        taskFolderRoot: taskFolderByPathKey.get(normalizedKey) ?? null,
      });
    } else {
      if (row.created_at < existing.createdAt) {
        existing.createdAt = row.created_at;
      }
      if (row.updated_at >= existing.updatedAt) {
        existing.updatedAt = row.updated_at;
        if (row.branch !== null) {
          existing.branch = row.branch;
        }
      }
      if (row.deleted_at === null) {
        existing.hasActiveThread = true;
      } else if (existing.latestDeletedAt === null || row.deleted_at > existing.latestDeletedAt) {
        existing.latestDeletedAt = row.deleted_at;
      }
    }
    threadWorkspaceAssignments.push({
      threadId: row.thread_id,
      workspaceId,
    });
  }

  for (const entry of worktrees.values()) {
    const kind = entry.taskFolderRoot !== null ? "task_folder" : "worktree";
    const title = worktreeDisplayName(entry.worktreePath, entry.branch);
    const deletedAt = entry.hasActiveThread ? null : entry.latestDeletedAt;
    yield* sql`
      INSERT OR IGNORE INTO projection_workspaces (
        workspace_id,
        project_id,
        kind,
        title,
        has_custom_title,
        worktree_path,
        branch,
        base_ref,
        setup_status,
        setup_completed_at,
        task_folder_root,
        pinned_at,
        archived_at,
        created_at,
        updated_at,
        deleted_at
      )
      VALUES (
        ${entry.workspaceId},
        ${entry.projectId},
        ${kind},
        ${title},
        0,
        ${entry.worktreePath},
        ${entry.branch},
        NULL,
        'ready',
        ${entry.createdAt},
        ${entry.taskFolderRoot},
        NULL,
        NULL,
        ${entry.createdAt},
        ${entry.updatedAt},
        ${deletedAt}
      )
    `;
  }

  // 3. Backfill workspace_id and payload_json.workspaceId for all threads.
  for (const assignment of threadWorkspaceAssignments) {
    yield* sql`
      UPDATE orchestration_v2_projection_threads
      SET
        workspace_id = ${assignment.workspaceId},
        payload_json = CASE
          WHEN json_valid(payload_json)
            THEN json_set(payload_json, '$.workspaceId', ${assignment.workspaceId})
          ELSE payload_json
        END
      WHERE thread_id = ${assignment.threadId}
    `;
  }
});
