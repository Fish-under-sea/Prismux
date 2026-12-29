import type * as NodeSqlite from "node:sqlite";
import {
  MEMORY_KINDS,
  formatQqGroupNamespace,
  isValidMemoryNamespace,
  parseQqGroupScope,
  type CallerScope,
  type MemoryKind,
  type MemoryNamespace,
  type MemoryQueryHit,
} from "@prismux/protocol";
import { validateTrustedCallerScope } from "../CollectorAndGuard.js";

/** 物理 SQL 作用域过滤条件（硬锁群聊命名空间，杜绝越权读取）。 */
export type ScopeClause =
  | {
      kind: "qq_group";
      groupId: string;
      sql: string;
      params: NodeSqlite.SQLInputValue[];
    }
  | {
      kind: "owner_chief";
      sql: string;
      params: NodeSqlite.SQLInputValue[];
    };

export interface KindClause {
  sql: string;
  params: NodeSqlite.SQLInputValue[];
}

/**
 * 对 `qq_group:<gid>` 物理硬锁 `m.namespace = 'social/qq-group-' || ?`，
 * 无视请求体传入的 `requestedNamespaces`。
 */
export function buildScopeClause(
  callerScope: CallerScope,
  requestedNamespaces?: MemoryNamespace[],
  includeDeleted = false,
): ScopeClause | null {
  const verifiedScope = validateTrustedCallerScope(callerScope);
  const deletedFilter = includeDeleted ? "" : " AND m.deleted_at IS NULL";

  const groupId = parseQqGroupScope(verifiedScope);
  if (groupId !== null) {
    return {
      kind: "qq_group",
      groupId,
      sql: `m.namespace = 'social/qq-group-' || ?${deletedFilter}`,
      params: [groupId],
    };
  }

  if (requestedNamespaces !== undefined && requestedNamespaces.length > 0) {
    const validNamespaces = [
      ...new Set(requestedNamespaces.filter((ns) => isValidMemoryNamespace(ns))),
    ];
    if (validNamespaces.length === 0) {
      return null;
    }
    const placeholders = validNamespaces.map(() => "?").join(", ");
    return {
      kind: "owner_chief",
      sql: `m.namespace IN (${placeholders})${deletedFilter}`,
      params: validNamespaces,
    };
  }

  return {
    kind: "owner_chief",
    sql: includeDeleted ? "1 = 1" : "m.deleted_at IS NULL",
    params: [],
  };
}

export function buildKindClause(kinds?: MemoryKind[]): KindClause | null {
  if (kinds === undefined || kinds.length === 0) {
    return { sql: "", params: [] };
  }
  const validKinds = [...new Set(kinds.filter((k) => MEMORY_KINDS.includes(k)))];
  if (validKinds.length === 0) {
    return null;
  }
  const placeholders = validKinds.map(() => "?").join(", ");
  return {
    sql: `AND m.kind IN (${placeholders})`,
    params: validKinds,
  };
}

/** 查询结果纵深防御过滤：确保 `qq_group` 仅返回自身群命名空间条目。 */
export function enforceScopeFilter(
  hits: MemoryQueryHit[],
  scopeClause: ScopeClause,
): MemoryQueryHit[] {
  if (scopeClause.kind === "qq_group") {
    const expectedNamespace = formatQqGroupNamespace(scopeClause.groupId);
    return hits.filter((hit) => hit.entry.namespace === expectedNamespace);
  }
  return hits;
}
