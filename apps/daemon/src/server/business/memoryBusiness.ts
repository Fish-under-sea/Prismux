import * as NodeFSP from "node:fs/promises";
import {
  MEMORY_KINDS,
  isValidMemoryNamespace,
  type CallerScope,
  type MemoryKind,
  type MemoryNamespace,
  type MemoryQueryRequest,
  type MemoryQueryResponse,
} from "@prismux/protocol";
import { BusinessRouteError, assertOwnerChief, isPlainRecord } from "./errors.js";
import type { DaemonBusinessContext } from "./types.js";

export async function getMemoryStats(
  ctx: DaemonBusinessContext,
  trustedCallerScope: CallerScope,
): Promise<Record<string, unknown>> {
  if (!ctx.memoryStore) {
    throw new BusinessRouteError(503, "MEMORY_UNAVAILABLE", "SqliteMemoryStore is not configured.");
  }

  const { totalEntries, byNamespace, byKind, latestUpdatedAt } =
    await ctx.memoryStore.getStats(trustedCallerScope);

  let dbSizeBytes: number | undefined;
  if (ctx.memoryDbPath !== undefined && ctx.memoryDbPath.length > 0) {
    const candidateSizes = await Promise.all(
      [ctx.memoryDbPath, `${ctx.memoryDbPath}-wal`, `${ctx.memoryDbPath}-shm`].map(
        async (candidatePath) => {
          try {
            return (await NodeFSP.stat(candidatePath)).size;
          } catch {
            // Ignore missing files or transient stat races on SQLite WAL/SHM sidecars.
            return null;
          }
        },
      ),
    );
    let totalBytes = 0;
    let foundAny = false;
    for (const size of candidateSizes) {
      if (size !== null) {
        totalBytes += size;
        foundAny = true;
      }
    }
    if (foundAny) {
      dbSizeBytes = totalBytes;
    }
  }

  const sqliteVecLoaded = ctx.memoryStore.isVectorSearchEnabled();
  const retrievalMode = ctx.memoryStore.getRetrievalMode();
  return {
    ok: true,
    callerScope: trustedCallerScope,
    totalEntries,
    vectorSearchEnabled: sqliteVecLoaded,
    sqliteVecLoaded,
    retrievalMode,
    byNamespace,
    byKind,
    latestUpdatedAt,
    ...(ctx.memoryDbPath !== undefined ? { dbPath: ctx.memoryDbPath } : {}),
    ...(dbSizeBytes !== undefined ? { dbSizeBytes } : {}),
  };
}

export async function searchMemory(
  ctx: DaemonBusinessContext,
  rawBody: unknown,
  trustedCallerScope: CallerScope,
): Promise<MemoryQueryResponse> {
  if (!ctx.memoryStore) {
    throw new BusinessRouteError(503, "MEMORY_UNAVAILABLE", "SqliteMemoryStore is not configured.");
  }
  if (!isPlainRecord(rawBody)) {
    throw new BusinessRouteError(400, "INVALID_PARAMS", "Request body must be a JSON object.");
  }

  const queryText = typeof rawBody["query"] === "string" ? rawBody["query"].trim() : "";

  let namespaces: MemoryNamespace[] | undefined;
  if (Array.isArray(rawBody["namespaces"])) {
    const valid = rawBody["namespaces"].filter(
      (ns): ns is MemoryNamespace => typeof ns === "string" && isValidMemoryNamespace(ns),
    );
    if (valid.length === 0 && rawBody["namespaces"].length > 0) {
      return {
        hits: [],
        totalCandidates: 0,
        degradedToFtsOnly: !ctx.memoryStore.isVectorSearchEnabled(),
      };
    }
    namespaces = valid;
  } else if (typeof rawBody["namespace"] === "string" && rawBody["namespace"].trim().length > 0) {
    const singleNamespace = rawBody["namespace"].trim();
    if (!isValidMemoryNamespace(singleNamespace)) {
      return {
        hits: [],
        totalCandidates: 0,
        degradedToFtsOnly: !ctx.memoryStore.isVectorSearchEnabled(),
      };
    }
    namespaces = [singleNamespace];
  }

  let kinds: MemoryKind[] | undefined;
  if (Array.isArray(rawBody["kinds"])) {
    const validKinds = rawBody["kinds"].filter(
      (k): k is MemoryKind =>
        typeof k === "string" && (MEMORY_KINDS as readonly string[]).includes(k),
    );
    kinds = validKinds;
  }

  const limit =
    typeof rawBody["limit"] === "number" && Number.isFinite(rawBody["limit"])
      ? Math.max(1, Math.min(200, Math.floor(rawBody["limit"])))
      : 20;

  if (queryText.length === 0) {
    const entries = await ctx.memoryStore.listEntries(trustedCallerScope, {
      ...(namespaces !== undefined ? { namespaces } : {}),
      ...(kinds !== undefined ? { kinds } : {}),
      limit,
    });
    return {
      hits: entries.map((entry) => ({
        entry,
        score: 1,
        matchSource: "fts" as const,
      })),
      totalCandidates: entries.length,
      degradedToFtsOnly: !ctx.memoryStore.isVectorSearchEnabled(),
    };
  }

  const mode: MemoryQueryRequest["mode"] =
    rawBody["mode"] === "hybrid" || rawBody["mode"] === "fts" || rawBody["mode"] === "vector"
      ? rawBody["mode"]
      : undefined;

  const queryEmbedding = Array.isArray(rawBody["queryEmbedding"])
    ? rawBody["queryEmbedding"].filter(
        (n): n is number => typeof n === "number" && Number.isFinite(n),
      )
    : undefined;

  return ctx.memoryStore.query(
    {
      callerScope: trustedCallerScope,
      query: queryText,
      ...(namespaces !== undefined ? { namespaces } : {}),
      ...(kinds !== undefined ? { kinds } : {}),
      limit,
      ...(mode !== undefined ? { mode } : {}),
    },
    trustedCallerScope,
    queryEmbedding,
  );
}

export async function deleteMemoryEntry(
  ctx: DaemonBusinessContext,
  rawId: unknown,
  trustedCallerScope: CallerScope,
): Promise<{ ok: true; id: string; deleted: true; deletedAt: number }> {
  assertOwnerChief(trustedCallerScope, "/v1/memory/entries");
  if (!ctx.memoryStore) {
    throw new BusinessRouteError(503, "MEMORY_UNAVAILABLE", "SqliteMemoryStore is not configured.");
  }
  const id = typeof rawId === "string" ? rawId.trim() : "";
  if (id.length === 0) {
    throw new BusinessRouteError(
      400,
      "INVALID_PARAMS",
      "Memory entry id must be a non-empty string.",
    );
  }
  const existing = await ctx.memoryStore.getById(id, trustedCallerScope);
  if (existing === null || existing.deletedAt != null) {
    throw new BusinessRouteError(
      404,
      "MEMORY_NOT_FOUND",
      `Memory entry "${id}" was not found or has already been deleted.`,
    );
  }
  const deletedAt = Date.now();
  const deleted = await ctx.memoryStore.softDelete(id, deletedAt, trustedCallerScope);
  if (!deleted) {
    throw new BusinessRouteError(
      404,
      "MEMORY_NOT_FOUND",
      `Memory entry "${id}" was not found or has already been deleted.`,
    );
  }
  return {
    ok: true,
    id,
    deleted: true,
    deletedAt,
  };
}
