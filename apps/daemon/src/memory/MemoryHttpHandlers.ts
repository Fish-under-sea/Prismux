import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import type * as NodeHttp from "node:http";
import * as NodePath from "node:path";
import {
  SessionMemoryRecallCache,
  type SessionRecallResult,
  type SqliteMemoryStore,
} from "@prismux/memory-core";
import {
  MEMORY_KINDS,
  MEMORY_LIMITS,
  isScopeAllowedForNamespace,
  isStrictQqGroupScope,
  isValidMemoryNamespace,
  type CallerScope,
  type MemoryKind,
  type MemoryNamespace,
  type MemoryQueryRequest,
} from "@prismux/protocol";
import type { PairingManager } from "../server/PairingManager.js";

export const MEMORY_RUNTIME_CONFIG_FILENAME = "memory-runtime-config.json";
export const MIN_MEMORY_RECALL_CHARS = MEMORY_LIMITS.minRecallChars;
export const MAX_MEMORY_RECALL_CHARS = MEMORY_LIMITS.maxRecallChars;
export const DEFAULT_MEMORY_RECALL_CHARS = MEMORY_LIMITS.defaultRecallChars;

export interface MemoryRuntimeConfig {
  mcpToolsEnabled: boolean;
  autoRecallEnabled: boolean;
  maxRecallChars: number;
}

export const DEFAULT_MEMORY_RUNTIME_CONFIG: Readonly<MemoryRuntimeConfig> = {
  mcpToolsEnabled: true,
  autoRecallEnabled: true,
  maxRecallChars: DEFAULT_MEMORY_RECALL_CHARS,
};

export interface MemoryRecallHitSummary {
  id: string;
  namespace: MemoryNamespace;
  kind: MemoryKind;
  title: string;
}

export interface MemoryRecallStatsSnapshot {
  totalRecalls: number;
  hitCount: number;
  lastRecallAt: number | null;
  lastSessionId: string | null;
  lastHitEntries: MemoryRecallHitSummary[];
}

export class MemoryRouteError extends Error {
  readonly statusCode: number;
  readonly code: string;

  constructor(statusCode: number, code: string, message: string) {
    super(message);
    this.name = "MemoryRouteError";
    this.statusCode = statusCode;
    this.code = code;
  }
}

export interface MemoryHttpServiceOptions {
  dataDir?: string;
  memoryStore: SqliteMemoryStore;
  recallCache?: SessionMemoryRecallCache;
  pairingManager?: PairingManager;
}

const MAX_LAST_HIT_SUMMARIES = 8;

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function clampRecallChars(value: unknown, fallback: number = DEFAULT_MEMORY_RECALL_CHARS): number {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    return fallback;
  }
  return Math.max(MIN_MEMORY_RECALL_CHARS, Math.min(MAX_MEMORY_RECALL_CHARS, Math.floor(value)));
}

export function normalizeMemoryRuntimeConfig(raw: unknown): MemoryRuntimeConfig {
  const record = isPlainRecord(raw) ? raw : {};
  return {
    mcpToolsEnabled:
      typeof record["mcpToolsEnabled"] === "boolean"
        ? record["mcpToolsEnabled"]
        : DEFAULT_MEMORY_RUNTIME_CONFIG.mcpToolsEnabled,
    autoRecallEnabled:
      typeof record["autoRecallEnabled"] === "boolean"
        ? record["autoRecallEnabled"]
        : DEFAULT_MEMORY_RUNTIME_CONFIG.autoRecallEnabled,
    maxRecallChars: clampRecallChars(
      record["maxRecallChars"],
      DEFAULT_MEMORY_RUNTIME_CONFIG.maxRecallChars,
    ),
  };
}

function emptyRecallStats(): MemoryRecallStatsSnapshot {
  return {
    totalRecalls: 0,
    hitCount: 0,
    lastRecallAt: null,
    lastSessionId: null,
    lastHitEntries: [],
  };
}

export class MemoryHttpService {
  readonly memoryStore: SqliteMemoryStore;
  readonly recallCache: SessionMemoryRecallCache;
  private readonly pairingManager: PairingManager | undefined;
  private readonly configPath: string | undefined;
  private config: MemoryRuntimeConfig;
  private readonly scopedTokens = new Map<CallerScope, string>();
  private ownerRecallStats: MemoryRecallStatsSnapshot = emptyRecallStats();

  constructor(options: MemoryHttpServiceOptions) {
    this.memoryStore = options.memoryStore;
    this.pairingManager = options.pairingManager;
    this.configPath =
      options.dataDir !== undefined && options.dataDir.trim().length > 0
        ? NodePath.join(options.dataDir, MEMORY_RUNTIME_CONFIG_FILENAME)
        : undefined;
    this.config = this.loadPersistedConfig();
    this.recallCache =
      options.recallCache ??
      new SessionMemoryRecallCache(options.memoryStore, {
        maxBlockChars: this.config.maxRecallChars,
      });
  }

  private loadPersistedConfig(): MemoryRuntimeConfig {
    if (this.configPath === undefined || !NodeFS.existsSync(this.configPath)) {
      return { ...DEFAULT_MEMORY_RUNTIME_CONFIG };
    }
    try {
      const raw = NodeFS.readFileSync(this.configPath, "utf8");
      return normalizeMemoryRuntimeConfig(JSON.parse(raw));
    } catch {
      return { ...DEFAULT_MEMORY_RUNTIME_CONFIG };
    }
  }

  private persistConfig(next: MemoryRuntimeConfig): void {
    if (this.configPath === undefined) {
      return;
    }
    NodeFS.mkdirSync(NodePath.dirname(this.configPath), { recursive: true });
    const tempPath = `${this.configPath}.tmp-${process.pid}-${Date.now()}`;
    NodeFS.writeFileSync(tempPath, `${JSON.stringify(next, null, 2)}\n`, "utf8");
    NodeFS.renameSync(tempPath, this.configPath);
  }

  getConfig(): MemoryRuntimeConfig {
    return { ...this.config };
  }

  updateConfig(rawBody: unknown, trustedCallerScope: CallerScope): MemoryRuntimeConfig {
    if (trustedCallerScope !== "owner_chief") {
      throw new MemoryRouteError(
        403,
        "FORBIDDEN",
        `Scope "${trustedCallerScope}" is not permitted to modify /v1/memory/config.`,
      );
    }
    if (!isPlainRecord(rawBody)) {
      throw new MemoryRouteError(400, "INVALID_PARAMS", "Request body must be a JSON object.");
    }

    const next: MemoryRuntimeConfig = {
      mcpToolsEnabled:
        typeof rawBody["mcpToolsEnabled"] === "boolean"
          ? rawBody["mcpToolsEnabled"]
          : this.config.mcpToolsEnabled,
      autoRecallEnabled:
        typeof rawBody["autoRecallEnabled"] === "boolean"
          ? rawBody["autoRecallEnabled"]
          : this.config.autoRecallEnabled,
      maxRecallChars:
        rawBody["maxRecallChars"] !== undefined
          ? clampRecallChars(rawBody["maxRecallChars"], this.config.maxRecallChars)
          : this.config.maxRecallChars,
    };

    this.config = next;
    this.recallCache.setDefaultMaxBlockChars(next.maxRecallChars);
    this.persistConfig(next);
    return { ...next };
  }

  getRecallStats(trustedCallerScope: CallerScope): MemoryRecallStatsSnapshot {
    if (trustedCallerScope !== "owner_chief") {
      return emptyRecallStats();
    }
    return {
      totalRecalls: this.ownerRecallStats.totalRecalls,
      hitCount: this.ownerRecallStats.hitCount,
      lastRecallAt: this.ownerRecallStats.lastRecallAt,
      lastSessionId: this.ownerRecallStats.lastSessionId,
      lastHitEntries: this.ownerRecallStats.lastHitEntries.map((item) => ({ ...item })),
    };
  }

  enrichStatsPayload<T extends Record<string, unknown>>(
    stats: T,
    trustedCallerScope: CallerScope,
  ): T & {
    runtimeConfig: MemoryRuntimeConfig;
    recallStats: MemoryRecallStatsSnapshot;
  } {
    return {
      ...stats,
      runtimeConfig: this.getConfig(),
      recallStats: this.getRecallStats(trustedCallerScope),
    };
  }

  async recall(
    rawBody: unknown,
    trustedCallerScope: CallerScope,
  ): Promise<SessionRecallResult & { ok: true }> {
    if (!isPlainRecord(rawBody)) {
      throw new MemoryRouteError(400, "INVALID_PARAMS", "Request body must be a JSON object.");
    }

    const sessionId = typeof rawBody["sessionId"] === "string" ? rawBody["sessionId"].trim() : "";
    if (sessionId.length === 0) {
      throw new MemoryRouteError(
        400,
        "INVALID_PARAMS",
        'Parameter "sessionId" must be a non-empty string.',
      );
    }

    const query = typeof rawBody["query"] === "string" ? rawBody["query"].trim() : "";

    let namespaces: MemoryNamespace[] | undefined;
    if (Array.isArray(rawBody["namespaces"])) {
      const valid = rawBody["namespaces"].filter(
        (ns): ns is MemoryNamespace =>
          typeof ns === "string" &&
          isValidMemoryNamespace(ns) &&
          isScopeAllowedForNamespace(trustedCallerScope, ns),
      );
      if (valid.length === 0 && rawBody["namespaces"].length > 0) {
        return {
          ok: true,
          sessionId,
          callerScope: trustedCallerScope,
          fromCache: false,
          memoriesBlock: "",
          deltaBlock: null,
          entries: [],
          deltas: [],
          degradedToFtsOnly: !this.memoryStore.isVectorSearchEnabled(),
          snapshotCreatedAt: Date.now(),
        };
      }
      namespaces = valid;
    }

    let kinds: MemoryKind[] | undefined;
    if (Array.isArray(rawBody["kinds"])) {
      kinds = rawBody["kinds"].filter(
        (k): k is MemoryKind =>
          typeof k === "string" && (MEMORY_KINDS as readonly string[]).includes(k),
      );
    }

    const limit =
      typeof rawBody["limit"] === "number" && Number.isFinite(rawBody["limit"])
        ? Math.max(1, Math.min(20, Math.floor(rawBody["limit"])))
        : MEMORY_LIMITS.defaultRecallLimit;

    const maxBlockChars = clampRecallChars(rawBody["maxBlockChars"], this.config.maxRecallChars);

    const mode: MemoryQueryRequest["mode"] =
      rawBody["mode"] === "hybrid" || rawBody["mode"] === "fts" || rawBody["mode"] === "vector"
        ? rawBody["mode"]
        : undefined;

    // Transport-layer authority: unconditionally ignore body._callerScope / body.callerScope
    // and enforce authenticated `trustedCallerScope`.
    const result = await this.recallCache.recall(
      {
        sessionId,
        query,
        ...(namespaces !== undefined ? { namespaces } : {}),
        ...(kinds !== undefined ? { kinds } : {}),
        limit,
        maxBlockChars,
        ...(mode !== undefined ? { mode } : {}),
      },
      trustedCallerScope,
    );

    if (trustedCallerScope === "owner_chief") {
      this.ownerRecallStats.totalRecalls += 1;
      const deliveredEntries =
        result.entries.length > 0
          ? result.entries
          : result.deltas.map((delta) => ({
              id: delta.id,
              namespace: delta.namespace,
              kind: delta.kind,
              title: delta.updatedTitle ?? delta.title,
            }));
      if (
        deliveredEntries.length > 0 &&
        (result.memoriesBlock.length > 0 || result.deltaBlock !== null)
      ) {
        this.ownerRecallStats.hitCount += 1;
        this.ownerRecallStats.lastRecallAt = Date.now();
        this.ownerRecallStats.lastSessionId = sessionId;
        this.ownerRecallStats.lastHitEntries = deliveredEntries
          .slice(0, MAX_LAST_HIT_SUMMARIES)
          .map((item) => ({
            id: item.id,
            namespace: item.namespace,
            kind: item.kind,
            title: item.title,
          }));
      }
    }

    return {
      ok: true,
      ...result,
    };
  }

  /**
   * Mints (or reuses) a narrowed `qq_group:<gid>` bearer token so a trusted `owner_chief`
   * bridge (e.g. `apps/server`) can invoke Daemon memory endpoints strictly bound to that
   * group's physical SQLite namespace isolation at the transport layer.
   */
  issueScopedToken(
    rawBody: unknown,
    trustedCallerScope: CallerScope,
  ): { ok: true; token: string; callerScope: CallerScope } {
    if (trustedCallerScope !== "owner_chief") {
      throw new MemoryRouteError(
        403,
        "FORBIDDEN",
        `Scope "${trustedCallerScope}" is not permitted to mint scoped memory tokens.`,
      );
    }
    if (!this.pairingManager) {
      throw new MemoryRouteError(
        503,
        "SERVICE_UNAVAILABLE",
        "PairingManager is not configured for scoped token issuance.",
      );
    }
    if (!isPlainRecord(rawBody)) {
      throw new MemoryRouteError(400, "INVALID_PARAMS", "Request body must be a JSON object.");
    }
    const requestedScope =
      typeof rawBody["callerScope"] === "string" ? rawBody["callerScope"].trim() : "";
    if (!isStrictQqGroupScope(requestedScope)) {
      throw new MemoryRouteError(
        400,
        "INVALID_PARAMS",
        'Parameter "callerScope" must be a narrowed "qq_group:<gid>" scope.',
      );
    }
    const targetScope = requestedScope as CallerScope;
    const cached = this.scopedTokens.get(targetScope);
    if (cached !== undefined && this.pairingManager.resolveTokenScope(cached) === targetScope) {
      return { ok: true, token: cached, callerScope: targetScope };
    }
    const token = `pmx_scope_${NodeCrypto.randomBytes(24).toString("hex")}`;
    this.pairingManager.registerScopedToken(token, targetScope, `memory-bridge:${targetScope}`);
    this.scopedTokens.set(targetScope, token);
    return { ok: true, token, callerScope: targetScope };
  }

  /**
   * Scoped soft-delete allowing `owner_chief` to forget any entry and `qq_group:<gid>`
   * to forget strictly entries within `social/qq-group-<gid>`.
   */
  async forgetEntry(
    rawBody: unknown,
    trustedCallerScope: CallerScope,
  ): Promise<{ ok: true; id: string; deleted: boolean; deletedAt: number | null }> {
    if (!isPlainRecord(rawBody)) {
      throw new MemoryRouteError(400, "INVALID_PARAMS", "Request body must be a JSON object.");
    }
    const id = typeof rawBody["id"] === "string" ? rawBody["id"].trim() : "";
    if (id.length === 0) {
      throw new MemoryRouteError(
        400,
        "INVALID_PARAMS",
        'Parameter "id" must be a non-empty string.',
      );
    }
    const existing = await this.memoryStore.getById(id, trustedCallerScope);
    if (
      existing === null ||
      existing.deletedAt != null ||
      !isScopeAllowedForNamespace(trustedCallerScope, existing.namespace)
    ) {
      throw new MemoryRouteError(
        404,
        "MEMORY_NOT_FOUND",
        `Memory entry "${id}" was not found in caller scope "${trustedCallerScope}".`,
      );
    }
    const deletedAt = Date.now();
    const deleted = await this.memoryStore.softDelete(id, deletedAt);
    return {
      ok: true,
      id,
      deleted,
      deletedAt: deleted ? deletedAt : null,
    };
  }
  /**
   * Clones the frozen session recall cache from a source session to a forked target session
   * within the same trusted caller scope so forked threads inherit recalled memory without
   * triggering a fresh recall block that breaks prompt cache prefixes.
   */
  forkRecall(
    rawBody: unknown,
    trustedCallerScope: CallerScope,
  ): {
    ok: true;
    forked: boolean;
    sourceSessionId: string;
    targetSessionId: string;
    entryCount: number;
  } {
    if (!isPlainRecord(rawBody)) {
      throw new MemoryRouteError(400, "INVALID_PARAMS", "Request body must be a JSON object.");
    }
    const sourceSessionId =
      typeof rawBody["sourceSessionId"] === "string" ? rawBody["sourceSessionId"].trim() : "";
    const targetSessionId =
      typeof rawBody["targetSessionId"] === "string" ? rawBody["targetSessionId"].trim() : "";
    if (sourceSessionId.length === 0 || targetSessionId.length === 0) {
      throw new MemoryRouteError(
        400,
        "INVALID_PARAMS",
        'Parameters "sourceSessionId" and "targetSessionId" must be non-empty strings.',
      );
    }
    const snapshot = this.recallCache.forkSessionRecall(
      sourceSessionId,
      targetSessionId,
      trustedCallerScope,
    );
    return {
      ok: true,
      forked: snapshot !== null,
      sourceSessionId,
      targetSessionId,
      entryCount: snapshot?.entries.length ?? 0,
    };
  }
}

export interface HandleMemoryRouteContext {
  readonly method: string;
  readonly pathname: string;
  readonly req: NodeHttp.IncomingMessage;
  readonly res: NodeHttp.ServerResponse;
  readonly memoryHttpService: MemoryHttpService | undefined;
  readonly authenticate: () => CallerScope | null;
  readonly readJsonBody: () => Promise<unknown>;
  readonly writeJson: (statusCode: number, payload: unknown) => void;
  readonly onMutated?: () => void;
}

export async function handleMemoryExtraRoute(ctx: HandleMemoryRouteContext): Promise<boolean> {
  const { method, pathname } = ctx;
  const isMemoryExtraPath =
    (method === "POST" && pathname === "/v1/memory/recall") ||
    (method === "POST" && pathname === "/v1/memory/fork") ||
    (method === "GET" && pathname === "/v1/memory/config") ||
    ((method === "PUT" || method === "POST") && pathname === "/v1/memory/config") ||
    (method === "POST" && pathname === "/v1/memory/scope-token") ||
    (method === "POST" && pathname === "/v1/memory/forget");

  if (!isMemoryExtraPath) {
    return false;
  }

  const trustedCallerScope = ctx.authenticate();
  if (trustedCallerScope === null) {
    return true;
  }

  if (!ctx.memoryHttpService) {
    ctx.writeJson(503, {
      ok: false,
      error: {
        code: "MEMORY_UNAVAILABLE",
        message: "MemoryHttpService is not configured.",
      },
    });
    return true;
  }

  try {
    if (method === "GET" && pathname === "/v1/memory/config") {
      ctx.writeJson(200, {
        ok: true,
        config: ctx.memoryHttpService.getConfig(),
      });
      return true;
    }

    if ((method === "PUT" || method === "POST") && pathname === "/v1/memory/config") {
      const body = await ctx.readJsonBody();
      const config = ctx.memoryHttpService.updateConfig(body, trustedCallerScope);
      ctx.writeJson(200, { ok: true, config });
      return true;
    }

    if (method === "POST" && pathname === "/v1/memory/recall") {
      const body = await ctx.readJsonBody();
      const result = await ctx.memoryHttpService.recall(body, trustedCallerScope);
      ctx.writeJson(200, result);
      return true;
    }

    if (method === "POST" && pathname === "/v1/memory/fork") {
      const body = await ctx.readJsonBody();
      const result = ctx.memoryHttpService.forkRecall(body, trustedCallerScope);
      ctx.writeJson(200, result);
      return true;
    }

    if (method === "POST" && pathname === "/v1/memory/scope-token") {
      const body = await ctx.readJsonBody();
      const issued = ctx.memoryHttpService.issueScopedToken(body, trustedCallerScope);
      ctx.writeJson(200, issued);
      return true;
    }

    if (method === "POST" && pathname === "/v1/memory/forget") {
      const body = await ctx.readJsonBody();
      const result = await ctx.memoryHttpService.forgetEntry(body, trustedCallerScope);
      ctx.onMutated?.();
      ctx.writeJson(200, result);
      return true;
    }
  } catch (error) {
    if (error instanceof MemoryRouteError) {
      ctx.writeJson(error.statusCode, {
        ok: false,
        error: {
          code: error.code,
          message: error.message,
        },
      });
      return true;
    }
    throw error;
  }

  return false;
}
