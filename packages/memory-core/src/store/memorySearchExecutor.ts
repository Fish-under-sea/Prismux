import type * as NodeSqlite from "node:sqlite";
import {
  formatQqGroupNamespace,
  type CallerScope,
  type MemoryEntry,
  type MemoryQueryHit,
} from "@prismux/protocol";
import type { ListEntriesOptions } from "../types.js";
import { mapRowToMemoryEntry, type DbRow, type PrepareCachedFn } from "./memorySchema.js";
import {
  buildKindClause,
  buildScopeClause,
  type KindClause,
  type ScopeClause,
} from "./memoryScopeSql.js";
import {
  bm25ToPositiveScore,
  escapeLikePattern,
  extractPrecisionQueryTerms,
  quoteFts5Term,
  scorePrecisionHit,
} from "./memoryTextScoring.js";

export const SQLITE_VEC_MAX_K = 4096;
const SQLITE_IN_BATCH_SIZE = 900;

export function executeGetById(
  db: NodeSqlite.DatabaseSync,
  prepareCached: PrepareCachedFn,
  id: string,
  trustedCallerScope: CallerScope,
): MemoryEntry | null {
  const scopeClause = buildScopeClause(trustedCallerScope);
  if (scopeClause === null) return null;
  const row = prepareCached(
    db,
    `SELECT id, namespace, kind, title, content, tags_json, source_ref, importance, machine_id, created_at, updated_at, deleted_at
     FROM memory_entries m WHERE m.id = ? AND ${scopeClause.sql} LIMIT 1`,
  ).get(id, ...scopeClause.params);
  if (!row) return null;
  const entry = mapRowToMemoryEntry(row);
  if (
    scopeClause.kind === "qq_group" &&
    entry.namespace !== formatQqGroupNamespace(scopeClause.groupId)
  ) {
    return null;
  }
  return entry;
}

/** 按 900 条分批执行 IN 查询以避开 SQLite 32,766 绑定参数上限，并强制群聊物理隔离。 */
export function executeGetEntriesByIds(
  db: NodeSqlite.DatabaseSync,
  prepareCached: PrepareCachedFn,
  ids: readonly string[],
  trustedCallerScope: CallerScope,
): MemoryEntry[] {
  const uniqueIds = [...new Set(ids.filter((id) => typeof id === "string" && id.length > 0))];
  if (uniqueIds.length === 0) return [];
  const scopeClause = buildScopeClause(trustedCallerScope, undefined, false);
  if (scopeClause === null) return [];

  const entries: MemoryEntry[] = [];
  for (let offset = 0; offset < uniqueIds.length; offset += SQLITE_IN_BATCH_SIZE) {
    const batch = uniqueIds.slice(offset, offset + SQLITE_IN_BATCH_SIZE);
    const placeholders = batch.map(() => "?").join(", ");
    const sql = `SELECT id, namespace, kind, title, content, tags_json, source_ref, importance, machine_id, created_at, updated_at, deleted_at
       FROM memory_entries m WHERE m.id IN (${placeholders}) AND ${scopeClause.sql}`;
    const stmt =
      batch.length === SQLITE_IN_BATCH_SIZE || batch.length <= 16
        ? prepareCached(db, sql)
        : db.prepare(sql);
    for (const row of stmt.all(...batch, ...scopeClause.params)) {
      entries.push(mapRowToMemoryEntry(row));
    }
  }
  if (scopeClause.kind === "qq_group") {
    const expectedNamespace = formatQqGroupNamespace(scopeClause.groupId);
    return entries.filter((entry) => entry.namespace === expectedNamespace);
  }
  return entries;
}

export function executeListEntries(
  db: NodeSqlite.DatabaseSync,
  prepareCached: PrepareCachedFn,
  trustedCallerScope: CallerScope,
  options?: ListEntriesOptions,
): MemoryEntry[] {
  const scopeClause = buildScopeClause(
    trustedCallerScope,
    options?.namespaces,
    options?.includeDeleted ?? false,
  );
  if (scopeClause === null) return [];
  const kindClause = buildKindClause(options?.kinds);
  if (kindClause === null) return [];

  const limit = Math.max(1, Math.min(1000, Math.floor(options?.limit ?? 100)));
  const offset = Math.max(0, Math.floor(options?.offset ?? 0));
  const rows = prepareCached(
    db,
    `SELECT id, namespace, kind, title, content, tags_json, source_ref, importance, machine_id, created_at, updated_at, deleted_at
     FROM memory_entries m WHERE ${scopeClause.sql} ${kindClause.sql}
     ORDER BY m.updated_at DESC, m.id DESC LIMIT ? OFFSET ?`,
  ).all(...scopeClause.params, ...kindClause.params, limit, offset);
  const entries = rows.map(mapRowToMemoryEntry);
  if (scopeClause.kind === "qq_group") {
    const expectedNamespace = formatQqGroupNamespace(scopeClause.groupId);
    return entries.filter((entry) => entry.namespace === expectedNamespace);
  }
  return entries;
}

/** 在 SQL 层用 GROUP BY 汇总命名空间与类型计数，避免全量拉取记录正文。 */
export function executeGetStats(
  db: NodeSqlite.DatabaseSync,
  prepareCached: PrepareCachedFn,
  trustedCallerScope: CallerScope,
): {
  totalEntries: number;
  byNamespace: Record<string, number>;
  byKind: Record<string, number>;
  latestUpdatedAt: number | null;
} {
  const scopeClause = buildScopeClause(trustedCallerScope, undefined, false);
  if (scopeClause === null) {
    return { totalEntries: 0, byNamespace: {}, byKind: {}, latestUpdatedAt: null };
  }

  const nsRows = prepareCached(
    db,
    `SELECT m.namespace AS namespace, COUNT(*) AS cnt, MAX(m.updated_at) AS latest_updated_at
     FROM memory_entries m WHERE ${scopeClause.sql} GROUP BY m.namespace`,
  ).all(...scopeClause.params) as Array<{
    namespace?: unknown;
    cnt?: unknown;
    latest_updated_at?: unknown;
  }>;
  const kindRows = prepareCached(
    db,
    `SELECT m.kind AS kind, COUNT(*) AS cnt FROM memory_entries m WHERE ${scopeClause.sql} GROUP BY m.kind`,
  ).all(...scopeClause.params) as Array<{ kind?: unknown; cnt?: unknown }>;

  const byNamespace: Record<string, number> = {};
  let totalEntries = 0;
  let latestUpdatedAt: number | null = null;
  const expectedQqNs =
    scopeClause.kind === "qq_group" ? formatQqGroupNamespace(scopeClause.groupId) : null;

  for (const row of nsRows) {
    if (typeof row.namespace !== "string") continue;
    if (expectedQqNs !== null && row.namespace !== expectedQqNs) continue;
    const count = Number(row.cnt ?? 0);
    if (count <= 0) continue;
    byNamespace[row.namespace] = count;
    totalEntries += count;
    const updated = Number(row.latest_updated_at ?? 0);
    if (Number.isFinite(updated) && (latestUpdatedAt === null || updated > latestUpdatedAt)) {
      latestUpdatedAt = updated;
    }
  }

  const byKind: Record<string, number> = {};
  for (const row of kindRows) {
    if (typeof row.kind !== "string") continue;
    const count = Number(row.cnt ?? 0);
    if (count > 0) byKind[row.kind] = count;
  }
  return { totalEntries, byNamespace, byKind, latestUpdatedAt };
}

/** 执行 FTS5 trigram、长短词混合过滤及短词参数化 LIKE 降级检索并精排。 */
export function executeLexicalQuery(
  db: NodeSqlite.DatabaseSync,
  prepareCached: PrepareCachedFn,
  cleanedQuery: string,
  scopeClause: ScopeClause,
  kindClause: KindClause,
  candidateLimit: number,
): MemoryQueryHit[] {
  const terms = extractPrecisionQueryTerms(cleanedQuery);
  if (terms.length === 0) {
    return [];
  }

  const nowMs = Date.now();
  const trigramTerms: string[] = [];
  const shortTerms: string[] = [];
  for (const term of terms) {
    if ([...term].length >= 3) {
      trigramTerms.push(term);
    } else {
      shortTerms.push(term);
    }
  }

  const rankAndFilterFallback = (
    rawHits: Array<{ entry: MemoryEntry; baseScore: number }>,
    usedOrFallback: boolean,
  ): MemoryQueryHit[] => {
    const scored: MemoryQueryHit[] = [];
    for (const item of rawHits) {
      const res = scorePrecisionHit(item.entry, item.baseScore, terms, nowMs);
      // 多词 OR 降级相关性门禁：丢弃仅命中单个非标题/标签词项的噪声条目。
      if (usedOrFallback && terms.length >= 3 && res.matchedCount < 2 && !res.hasSpecificTitleHit) {
        continue;
      }
      scored.push({
        entry: item.entry,
        score: res.score,
        matchSource: "fts",
      });
    }
    scored.sort((a, b) => {
      if (b.score !== a.score) return b.score - a.score;
      if (b.entry.importance !== a.entry.importance) {
        return b.entry.importance - a.entry.importance;
      }
      return b.entry.updatedAt - a.entry.updatedAt;
    });
    return scored;
  };

  if (shortTerms.length === 0) {
    const quoted = trigramTerms.map(quoteFts5Term);
    const ftsSql = `SELECT
       m.id, m.namespace, m.kind, m.title, m.content, m.tags_json, m.source_ref,
       m.importance, m.machine_id, m.created_at, m.updated_at, m.deleted_at,
       bm25(memory_fts) AS bm25_rank
     FROM memory_fts
     INNER JOIN memory_entries m ON m.id = memory_fts.id
     WHERE memory_fts MATCH ?
       AND ${scopeClause.sql}
       ${kindClause.sql}
     ORDER BY bm25_rank ASC, m.importance DESC, m.updated_at DESC
     LIMIT ?`;
    const ftsStmt = prepareCached(db, ftsSql);
    const runFts = (matchExpr: string): DbRow[] =>
      ftsStmt.all(matchExpr, ...scopeClause.params, ...kindClause.params, candidateLimit);

    let usedOrFallback = false;
    let rows = runFts(quoted.join(" AND "));
    if (rows.length === 0 && quoted.length > 1) {
      usedOrFallback = true;
      rows = runFts(quoted.join(" OR "));
    }

    return rankAndFilterFallback(
      rows.map((row) => ({
        entry: mapRowToMemoryEntry(row),
        baseScore: bm25ToPositiveScore(Number(row.bm25_rank)),
      })),
      usedOrFallback,
    );
  }

  // 长短词混合查询（如 "AI 记忆检索"）：先用 >=3 码点词项走 FTS5 缩小候选集，再对短词做 LIKE 过滤。
  if (trigramTerms.length > 0) {
    const quotedLong = trigramTerms.map(quoteFts5Term);
    const shortPredicates = shortTerms.map(
      () =>
        "(m.title LIKE ? ESCAPE '\\' OR m.content LIKE ? ESCAPE '\\' OR m.tags_json LIKE ? ESCAPE '\\')",
    );
    const shortParams: NodeSqlite.SQLInputValue[] = [];
    for (const shortTerm of shortTerms) {
      const pattern = `%${escapeLikePattern(shortTerm)}%`;
      shortParams.push(pattern, pattern, pattern);
    }

    const mixedRows = prepareCached(
      db,
      `SELECT
         m.id, m.namespace, m.kind, m.title, m.content, m.tags_json, m.source_ref,
         m.importance, m.machine_id, m.created_at, m.updated_at, m.deleted_at,
         bm25(memory_fts) AS bm25_rank
       FROM memory_fts
       INNER JOIN memory_entries m ON m.id = memory_fts.id
       WHERE memory_fts MATCH ?
         AND (${shortPredicates.join(" AND ")})
         AND ${scopeClause.sql}
         ${kindClause.sql}
       ORDER BY bm25_rank ASC, m.importance DESC, m.updated_at DESC
       LIMIT ?`,
    ).all(
      quotedLong.join(" AND "),
      ...shortParams,
      ...scopeClause.params,
      ...kindClause.params,
      candidateLimit,
    );

    if (mixedRows.length > 0) {
      return rankAndFilterFallback(
        mixedRows.map((row) => ({
          entry: mapRowToMemoryEntry(row),
          baseScore: bm25ToPositiveScore(Number(row.bm25_rank)),
        })),
        false,
      );
    }
  }

  // 纯短词（< 3 Unicode 码点）降级路径：使用参数化 LIKE + ESCAPE '\'。
  const termPredicates = terms.map(
    () =>
      "(m.title LIKE ? ESCAPE '\\' OR m.content LIKE ? ESCAPE '\\' OR m.tags_json LIKE ? ESCAPE '\\')",
  );
  const termParams: NodeSqlite.SQLInputValue[] = [];
  for (const term of terms) {
    const pattern = `%${escapeLikePattern(term)}%`;
    termParams.push(pattern, pattern, pattern);
  }

  const runLike = (joiner: "AND" | "OR"): DbRow[] => {
    if (joiner === "OR") {
      // 在 CTE 内仅计算一次 LIKE 命中数，避免 SELECT 与 WHERE 重复求值。
      const matchCountExpr = `(${termPredicates.map((p) => `CASE WHEN ${p} THEN 1 ELSE 0 END`).join(" + ")})`;
      return prepareCached(
        db,
        `WITH scored AS (
           SELECT
             m.id, m.namespace, m.kind, m.title, m.content, m.tags_json, m.source_ref,
             m.importance, m.machine_id, m.created_at, m.updated_at, m.deleted_at,
             ${matchCountExpr} AS matched_terms
           FROM memory_entries m
           WHERE ${scopeClause.sql}
             ${kindClause.sql}
         )
         SELECT *
         FROM scored
         WHERE matched_terms > 0
         ORDER BY matched_terms DESC, importance DESC, updated_at DESC
         LIMIT ?`,
      ).all(...termParams, ...scopeClause.params, ...kindClause.params, candidateLimit);
    }

    return prepareCached(
      db,
      `SELECT
         m.id, m.namespace, m.kind, m.title, m.content, m.tags_json, m.source_ref,
         m.importance, m.machine_id, m.created_at, m.updated_at, m.deleted_at,
         ${terms.length} AS matched_terms
       FROM memory_entries m
       WHERE (${termPredicates.join(" AND ")})
         AND ${scopeClause.sql}
         ${kindClause.sql}
       ORDER BY m.importance DESC, m.updated_at DESC
       LIMIT ?`,
    ).all(...termParams, ...scopeClause.params, ...kindClause.params, candidateLimit);
  };

  let usedOrFallback = false;
  let rows = runLike("AND");
  if (rows.length === 0 && terms.length > 1) {
    usedOrFallback = true;
    rows = runLike("OR");
  }

  return rankAndFilterFallback(
    rows.map((row) => {
      const entry = mapRowToMemoryEntry(row);
      const matched = Number(row.matched_terms ?? 1);
      return {
        entry,
        baseScore: matched / terms.length,
      };
    }),
    usedOrFallback,
  );
}

/**
 * 执行 `sqlite-vec` 向量近邻检索；当全局向量超 4096 且作用域过滤导致候选不足时，
 * 仅在当前物理作用域子集内回退余弦距离计算，保证零跨作用域泄漏。
 */
export function executeVectorQuery(
  db: NodeSqlite.DatabaseSync,
  prepareCached: PrepareCachedFn,
  getVecRowCount: (db: NodeSqlite.DatabaseSync) => number,
  queryVec: Float32Array,
  scopeClause: ScopeClause,
  kindClause: KindClause,
  candidateLimit: number,
): MemoryQueryHit[] {
  const totalVecRows = getVecRowCount(db);
  if (totalVecRows === 0) {
    return [];
  }

  const maxKnnK = Math.min(SQLITE_VEC_MAX_K, totalVecRows);
  const isUnfilteredOwner =
    scopeClause.kind === "owner_chief" &&
    scopeClause.params.length === 0 &&
    kindClause.params.length === 0;
  const initialKnnK = isUnfilteredOwner
    ? Math.min(maxKnnK, candidateLimit)
    : Math.min(maxKnnK, Math.max(candidateLimit * 4, 256));

  const knnStmt = prepareCached(
    db,
    `SELECT
       m.id, m.namespace, m.kind, m.title, m.content, m.tags_json, m.source_ref,
       m.importance, m.machine_id, m.created_at, m.updated_at, m.deleted_at,
       v.distance AS vec_distance
     FROM memory_vec v
     INNER JOIN memory_entries m ON m.id = v.id
     WHERE v.embedding MATCH ? AND v.k = ?
       AND ${scopeClause.sql}
       ${kindClause.sql}
     ORDER BY COALESCE(v.distance, 2.0) ASC, m.importance DESC, m.updated_at DESC
     LIMIT ?`,
  );

  let rows = knnStmt.all(
    queryVec,
    initialKnnK,
    ...scopeClause.params,
    ...kindClause.params,
    candidateLimit,
  );

  if (rows.length < candidateLimit && initialKnnK < maxKnnK) {
    rows = knnStmt.all(
      queryVec,
      maxKnnK,
      ...scopeClause.params,
      ...kindClause.params,
      candidateLimit,
    );
  }

  if (totalVecRows > SQLITE_VEC_MAX_K && rows.length < candidateLimit) {
    const scopedCountRow = prepareCached(
      db,
      `SELECT COUNT(*) AS cnt FROM memory_entries m WHERE ${scopeClause.sql} ${kindClause.sql}`,
    ).get(...scopeClause.params, ...kindClause.params);
    const scopedActiveCount = Number(scopedCountRow?.cnt ?? 0);

    if (rows.length < Math.min(candidateLimit, scopedActiveCount)) {
      rows = prepareCached(
        db,
        `SELECT
           m.id, m.namespace, m.kind, m.title, m.content, m.tags_json, m.source_ref,
           m.importance, m.machine_id, m.created_at, m.updated_at, m.deleted_at,
           vec_distance_cosine(v.embedding, ?) AS vec_distance
         FROM memory_vec v
         INNER JOIN memory_entries m ON m.id = v.id
         WHERE ${scopeClause.sql}
           ${kindClause.sql}
         ORDER BY COALESCE(vec_distance, 2.0) ASC, m.importance DESC, m.updated_at DESC
         LIMIT ?`,
      ).all(queryVec, ...scopeClause.params, ...kindClause.params, candidateLimit);
    }
  }

  return rows.map((row) => {
    const distance =
      row.vec_distance === null || row.vec_distance === undefined ? 2.0 : Number(row.vec_distance);
    return {
      entry: mapRowToMemoryEntry(row),
      score: 1 / (1 + Math.max(0, distance)),
      matchSource: "vector",
    };
  });
}
