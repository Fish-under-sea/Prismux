import * as HostProcess from "@prismux/core-shared/HostProcess";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import type { MemoryCallerScope, MemoryKind, MemoryNamespace } from "./memoryScope.ts";

export const MEMORY_RECALL_TIMEOUT_MS = 800;
export const MEMORY_READ_TIMEOUT_MS = 2_000;
export const MEMORY_WRITE_TIMEOUT_MS = 3_000;
export const MEMORY_CONFIG_CACHE_TTL_MS = 10_000;
export const MEMORY_CONFIG_ERROR_TTL_MS = 5_000;
export const DEFAULT_MEMORY_RECALL_CHARS = 1000;
export const MAX_MEMORY_RECALL_CHARS = 2000;

export interface MemoryRuntimeConfig {
  readonly mcpToolsEnabled: boolean;
  readonly autoRecallEnabled: boolean;
  readonly maxRecallChars: number;
}

export const DEFAULT_MEMORY_RUNTIME_CONFIG: MemoryRuntimeConfig = {
  mcpToolsEnabled: true,
  autoRecallEnabled: true,
  maxRecallChars: DEFAULT_MEMORY_RECALL_CHARS,
};

export interface MemoryEntryView {
  readonly id: string;
  readonly namespace: MemoryNamespace;
  readonly kind: MemoryKind;
  readonly title: string;
  readonly content: string;
  readonly tags?: ReadonlyArray<string>;
  readonly sourceRef?: string | null;
  readonly importance?: number;
  readonly updatedAt: number;
}

export interface MemorySearchHitView {
  readonly entry: MemoryEntryView;
  readonly score: number;
  readonly matchSource: string;
}

export interface MemoryRecallEntrySummary {
  readonly id: string;
  readonly namespace: MemoryNamespace;
  readonly kind: MemoryKind;
  readonly title: string;
  readonly content: string;
  readonly updatedAt: number;
}

export interface MemoryRecallDeltaSummary {
  readonly id: string;
  readonly namespace: MemoryNamespace;
  readonly kind: MemoryKind;
  readonly title: string;
  readonly changeType: "updated" | "deleted" | "invalidated" | "expired";
  readonly updatedTitle?: string;
  readonly updatedContent?: string;
}

export interface MemoryRecallRequest {
  readonly sessionId: string;
  readonly query: string;
  readonly callerScope: MemoryCallerScope;
  readonly namespaces?: ReadonlyArray<MemoryNamespace> | undefined;
  readonly kinds?: ReadonlyArray<MemoryKind> | undefined;
  readonly maxBlockChars?: number | undefined;
  readonly limit?: number | undefined;
}

export interface MemoryRecallOutcome {
  readonly available: boolean;
  readonly fromCache: boolean;
  readonly memoriesBlock: string;
  readonly deltaBlock: string | null;
  readonly entries: ReadonlyArray<MemoryRecallEntrySummary>;
  readonly deltas: ReadonlyArray<MemoryRecallDeltaSummary>;
  readonly degradedToFtsOnly: boolean;
}

export interface MemorySearchRequest {
  readonly query: string;
  readonly callerScope: MemoryCallerScope;
  readonly namespaces?: ReadonlyArray<MemoryNamespace> | undefined;
  readonly kinds?: ReadonlyArray<MemoryKind> | undefined;
  readonly limit?: number | undefined;
}

export interface MemorySearchOutcome {
  readonly available: boolean;
  readonly hits: ReadonlyArray<MemorySearchHitView>;
  readonly totalCandidates: number;
  readonly degradedToFtsOnly: boolean;
}

export interface MemorySaveRequest {
  readonly id?: string | undefined;
  readonly callerScope: MemoryCallerScope;
  readonly namespace: MemoryNamespace;
  readonly kind: MemoryKind;
  readonly title: string;
  readonly content: string;
  readonly tags?: ReadonlyArray<string> | undefined;
  readonly sourceRef?: string | undefined;
  readonly importance?: number | undefined;
}

export interface MemoryGetRequest {
  readonly id: string;
  readonly callerScope: MemoryCallerScope;
}

export interface MemoryGetOutcome {
  readonly available: boolean;
  readonly found: boolean;
  readonly entry: MemoryEntryView | null;
}

export interface MemorySaveOutcome {
  readonly ok: boolean;
  readonly id?: string;
  readonly namespace?: MemoryNamespace;
  readonly updatedAt?: number;
  readonly error?: string;
}

export interface MemoryForgetRequest {
  readonly id: string;
  readonly callerScope: MemoryCallerScope;
}

export interface MemoryForgetOutcome {
  readonly ok: boolean;
  readonly id: string;
  readonly deleted: boolean;
  readonly error?: string;
}

export interface MemoryContextRequest {
  readonly callerScope: MemoryCallerScope;
  readonly namespaces?: ReadonlyArray<MemoryNamespace> | undefined;
  readonly query?: string | undefined;
  readonly limit?: number | undefined;
}

export interface OwnerDaemonJsonResponse {
  readonly ok: boolean;
  readonly status: number;
  readonly data: unknown;
}

export interface MemoryForkRequest {
  readonly sourceSessionId: string;
  readonly targetSessionId: string;
  readonly callerScope: MemoryCallerScope;
}

export interface MemoryForkOutcome {
  readonly ok: boolean;
  readonly forked: boolean;
}

export interface MemoryDaemonClientService {
  readonly isConfigured: () => boolean;
  readonly getConfig: () => Effect.Effect<MemoryRuntimeConfig>;
  readonly isMcpToolsEnabled: () => Effect.Effect<boolean>;
  readonly recall: (request: MemoryRecallRequest) => Effect.Effect<MemoryRecallOutcome>;
  readonly forkRecall?: (request: MemoryForkRequest) => Effect.Effect<MemoryForkOutcome>;
  readonly search: (request: MemorySearchRequest) => Effect.Effect<MemorySearchOutcome>;
  readonly getById?: (request: MemoryGetRequest) => Effect.Effect<MemoryGetOutcome>;
  readonly save: (request: MemorySaveRequest) => Effect.Effect<MemorySaveOutcome>;
  readonly forget: (request: MemoryForgetRequest) => Effect.Effect<MemoryForgetOutcome>;
  readonly context: (request: MemoryContextRequest) => Effect.Effect<MemorySearchOutcome>;
  readonly getOwnerDaemonJson?: (
    path: string,
    options?: { readonly timeoutMs?: number | undefined },
  ) => Effect.Effect<OwnerDaemonJsonResponse>;
  readonly postOwnerDaemonJson?: (
    path: string,
    body: unknown,
    options?: { readonly timeoutMs?: number | undefined },
  ) => Effect.Effect<OwnerDaemonJsonResponse>;
}

export class MemoryDaemonClient extends Context.Service<
  MemoryDaemonClient,
  MemoryDaemonClientService
>()("@prismux/server/memory/MemoryDaemonClient") {}

/**
 * Strictly validates that a Prismux Daemon base URL uses IPv4 loopback (`http://127.0.0.1:<port>`).
 */
export function normalizeLoopbackDaemonUrl(rawUrl: string | undefined): string | null {
  if (typeof rawUrl !== "string") return null;
  const trimmed = rawUrl.trim();
  if (trimmed.length === 0) return null;
  try {
    const parsed = new URL(trimmed);
    if (
      parsed.protocol !== "http:" ||
      parsed.hostname !== "127.0.0.1" ||
      parsed.username.length > 0 ||
      parsed.password.length > 0 ||
      parsed.search.length > 0 ||
      parsed.hash.length > 0 ||
      (parsed.pathname !== "" && parsed.pathname !== "/")
    ) {
      return null;
    }
    const port = Number.parseInt(parsed.port, 10);
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
      return null;
    }
    return `http://127.0.0.1:${port}`;
  } catch {
    return null;
  }
}

export interface MemoryDaemonClientOptions {
  readonly baseUrl?: string | undefined;
  readonly token?: string | undefined;
  readonly fetchImpl?: typeof fetch | undefined;
  readonly recallTimeoutMs?: number | undefined;
  readonly readTimeoutMs?: number | undefined;
  readonly writeTimeoutMs?: number | undefined;
  readonly configCacheTtlMs?: number | undefined;
  readonly configErrorTtlMs?: number | undefined;
  readonly now?: (() => number) | undefined;
}

const EMPTY_RECALL_OUTCOME: MemoryRecallOutcome = {
  available: false,
  fromCache: false,
  memoriesBlock: "",
  deltaBlock: null,
  entries: [],
  deltas: [],
  degradedToFtsOnly: false,
};

const EMPTY_SEARCH_OUTCOME: MemorySearchOutcome = {
  available: false,
  hits: [],
  totalCandidates: 0,
  degradedToFtsOnly: false,
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parseRuntimeConfig(raw: unknown): MemoryRuntimeConfig {
  const root = isRecord(raw) && isRecord(raw.config) ? raw.config : isRecord(raw) ? raw : {};
  const maxRecallChars =
    typeof root.maxRecallChars === "number" && Number.isFinite(root.maxRecallChars)
      ? Math.max(400, Math.min(MAX_MEMORY_RECALL_CHARS, Math.floor(root.maxRecallChars)))
      : DEFAULT_MEMORY_RUNTIME_CONFIG.maxRecallChars;
  return {
    mcpToolsEnabled:
      typeof root.mcpToolsEnabled === "boolean"
        ? root.mcpToolsEnabled
        : DEFAULT_MEMORY_RUNTIME_CONFIG.mcpToolsEnabled,
    autoRecallEnabled:
      typeof root.autoRecallEnabled === "boolean"
        ? root.autoRecallEnabled
        : DEFAULT_MEMORY_RUNTIME_CONFIG.autoRecallEnabled,
    maxRecallChars,
  };
}

function parseEntryView(raw: unknown): MemoryEntryView | null {
  if (!isRecord(raw)) return null;
  if (
    typeof raw.id !== "string" ||
    typeof raw.namespace !== "string" ||
    typeof raw.kind !== "string" ||
    typeof raw.title !== "string" ||
    typeof raw.content !== "string"
  ) {
    return null;
  }
  const tags = Array.isArray(raw.tags)
    ? raw.tags.filter((t): t is string => typeof t === "string" && t.trim().length > 0)
    : undefined;
  return {
    id: raw.id,
    namespace: raw.namespace as MemoryNamespace,
    kind: raw.kind as MemoryKind,
    title: raw.title,
    content: raw.content,
    ...(tags !== undefined ? { tags } : {}),
    ...(typeof raw.sourceRef === "string" || raw.sourceRef === null
      ? { sourceRef: raw.sourceRef }
      : {}),
    ...(typeof raw.importance === "number" ? { importance: raw.importance } : {}),
    updatedAt: typeof raw.updatedAt === "number" ? raw.updatedAt : 0,
  };
}

function parseSearchOutcome(raw: unknown): MemorySearchOutcome {
  if (!isRecord(raw)) return EMPTY_SEARCH_OUTCOME;
  const rawHits = Array.isArray(raw.hits) ? raw.hits : [];
  const hits: Array<MemorySearchHitView> = [];
  for (const item of rawHits) {
    if (!isRecord(item)) continue;
    const parsedEntry = parseEntryView(item.entry);
    if (parsedEntry === null) continue;
    hits.push({
      entry: parsedEntry,
      score: typeof item.score === "number" ? item.score : 0,
      matchSource: typeof item.matchSource === "string" ? item.matchSource : "fts",
    });
  }
  return {
    available: true,
    hits,
    totalCandidates: typeof raw.totalCandidates === "number" ? raw.totalCandidates : hits.length,
    degradedToFtsOnly: raw.degradedToFtsOnly === true,
  };
}

function parseRecallOutcome(raw: unknown): MemoryRecallOutcome {
  if (!isRecord(raw)) return EMPTY_RECALL_OUTCOME;
  const entries: Array<MemoryRecallEntrySummary> = [];
  if (Array.isArray(raw.entries)) {
    for (const item of raw.entries) {
      if (!isRecord(item)) continue;
      if (
        typeof item.id !== "string" ||
        typeof item.namespace !== "string" ||
        typeof item.kind !== "string" ||
        typeof item.title !== "string" ||
        typeof item.content !== "string"
      ) {
        continue;
      }
      entries.push({
        id: item.id,
        namespace: item.namespace as MemoryNamespace,
        kind: item.kind as MemoryKind,
        title: item.title,
        content: item.content,
        updatedAt: typeof item.updatedAt === "number" ? item.updatedAt : 0,
      });
    }
  }
  const deltas: Array<MemoryRecallDeltaSummary> = [];
  if (Array.isArray(raw.deltas)) {
    for (const item of raw.deltas) {
      if (!isRecord(item)) continue;
      if (
        typeof item.id !== "string" ||
        typeof item.namespace !== "string" ||
        typeof item.kind !== "string" ||
        typeof item.title !== "string" ||
        (item.changeType !== "updated" &&
          item.changeType !== "deleted" &&
          item.changeType !== "invalidated" &&
          item.changeType !== "expired")
      ) {
        continue;
      }
      deltas.push({
        id: item.id,
        namespace: item.namespace as MemoryNamespace,
        kind: item.kind as MemoryKind,
        title: item.title,
        changeType: item.changeType,
        ...(typeof item.updatedTitle === "string" ? { updatedTitle: item.updatedTitle } : {}),
        ...(typeof item.updatedContent === "string" ? { updatedContent: item.updatedContent } : {}),
      });
    }
  }
  return {
    available: true,
    fromCache: raw.fromCache === true,
    memoriesBlock: typeof raw.memoriesBlock === "string" ? raw.memoriesBlock : "",
    deltaBlock: typeof raw.deltaBlock === "string" ? raw.deltaBlock : null,
    entries,
    deltas,
    degradedToFtsOnly: raw.degradedToFtsOnly === true,
  };
}

export function make(options: MemoryDaemonClientOptions): MemoryDaemonClientService {
  const baseUrl = normalizeLoopbackDaemonUrl(options.baseUrl);
  const ownerToken = typeof options.token === "string" ? options.token.trim() : "";
  const fetchFn = options.fetchImpl ?? globalThis.fetch;
  const recallTimeoutMs = Math.max(50, options.recallTimeoutMs ?? MEMORY_RECALL_TIMEOUT_MS);
  const readTimeoutMs = Math.max(100, options.readTimeoutMs ?? MEMORY_READ_TIMEOUT_MS);
  const writeTimeoutMs = Math.max(100, options.writeTimeoutMs ?? MEMORY_WRITE_TIMEOUT_MS);
  const configCacheTtlMs = Math.max(100, options.configCacheTtlMs ?? MEMORY_CONFIG_CACHE_TTL_MS);
  const configErrorTtlMs = Math.max(100, options.configErrorTtlMs ?? MEMORY_CONFIG_ERROR_TTL_MS);
  const readNowMs: Effect.Effect<number> =
    options.now !== undefined ? Effect.sync(options.now) : Clock.currentTimeMillis;

  const configured = baseUrl !== null && ownerToken.length > 0;
  const scopedTokenCache = new Map<MemoryCallerScope, string>();
  const inflightScopeTokenRequests = new Map<MemoryCallerScope, Promise<string | null>>();
  let cachedConfig: { readonly value: MemoryRuntimeConfig; readonly expiresAt: number } | null =
    null;
  let inflightConfigPromise: Promise<MemoryRuntimeConfig> | null = null;

  async function requestJson(
    path: string,
    init: {
      readonly method: "GET" | "POST" | "PUT" | "DELETE";
      readonly token: string;
      readonly body?: unknown;
      readonly timeoutMs: number;
      readonly signal?: AbortSignal;
    },
  ): Promise<{ readonly ok: boolean; readonly status: number; readonly data: unknown }> {
    if (baseUrl === null) {
      return { ok: false, status: 0, data: null };
    }
    try {
      const headers: Record<string, string> = {
        Accept: "application/json",
        Authorization: `Bearer ${init.token}`,
      };
      let bodyText: string | undefined;
      if (init.body !== undefined) {
        headers["Content-Type"] = "application/json";
        bodyText = JSON.stringify(init.body);
      }
      const response = await fetchFn(`${baseUrl}${path}`, {
        method: init.method,
        headers,
        ...(bodyText !== undefined ? { body: bodyText } : {}),
        redirect: "error",
        signal: init.signal
          ? AbortSignal.any([init.signal, AbortSignal.timeout(init.timeoutMs)])
          : AbortSignal.timeout(init.timeoutMs),
      });
      const text = await response.text();
      let data: unknown = null;
      if (text.length > 0) {
        try {
          data = JSON.parse(text);
        } catch {
          data = null;
        }
      }
      return { ok: response.ok, status: response.status, data };
    } catch {
      return { ok: false, status: 0, data: null };
    }
  }

  /**
   * Resolves a transport-layer Bearer token strictly matching `callerScope`.
   * For `qq_group:<gid>`, mints a narrowed token from Daemon and FAILS CLOSED (returns null)
   * on any error — NEVER falling back to the `owner_chief` token!
   */
  async function resolveTokenForScope(
    callerScope: MemoryCallerScope,
    timeoutMs: number,
  ): Promise<string | null> {
    if (!configured) return null;
    if (callerScope === "owner_chief") {
      return ownerToken;
    }
    const cached = scopedTokenCache.get(callerScope);
    if (cached !== undefined) {
      return cached;
    }
    const existing = inflightScopeTokenRequests.get(callerScope);
    if (existing !== undefined) {
      return existing;
    }
    const mintPromise = (async () => {
      const res = await requestJson("/v1/memory/scope-token", {
        method: "POST",
        token: ownerToken,
        body: { callerScope },
        timeoutMs: Math.min(timeoutMs, writeTimeoutMs),
      });
      if (
        res.ok &&
        isRecord(res.data) &&
        typeof res.data.token === "string" &&
        res.data.token.length > 0
      ) {
        scopedTokenCache.set(callerScope, res.data.token);
        return res.data.token;
      }
      return null;
    })().finally(() => {
      inflightScopeTokenRequests.delete(callerScope);
    });
    inflightScopeTokenRequests.set(callerScope, mintPromise);
    return mintPromise;
  }

  async function fetchConfigWithCache(now: number): Promise<MemoryRuntimeConfig> {
    if (!configured) {
      return DEFAULT_MEMORY_RUNTIME_CONFIG;
    }
    if (cachedConfig !== null && now < cachedConfig.expiresAt) {
      return cachedConfig.value;
    }
    if (inflightConfigPromise !== null) {
      return inflightConfigPromise;
    }
    const nextPromise = (async () => {
      const res = await requestJson("/v1/memory/config", {
        method: "GET",
        token: ownerToken,
        timeoutMs: readTimeoutMs,
      });
      if (res.ok) {
        const parsed = parseRuntimeConfig(res.data);
        cachedConfig = { value: parsed, expiresAt: now + configCacheTtlMs };
        return parsed;
      }
      const fallback = cachedConfig?.value ?? DEFAULT_MEMORY_RUNTIME_CONFIG;
      cachedConfig = { value: fallback, expiresAt: now + configErrorTtlMs };
      return fallback;
    })().finally(() => {
      inflightConfigPromise = null;
    });
    inflightConfigPromise = nextPromise;
    return nextPromise;
  }

  return MemoryDaemonClient.of({
    isConfigured: () => configured,
    getConfig: Effect.fn("MemoryDaemonClient.getConfig")(function* () {
      const now = yield* readNowMs;
      return yield* Effect.promise(() => fetchConfigWithCache(now));
    }),
    isMcpToolsEnabled: Effect.fn("MemoryDaemonClient.isMcpToolsEnabled")(function* () {
      const now = yield* readNowMs;
      const cfg = yield* Effect.promise(() => fetchConfigWithCache(now));
      return cfg.mcpToolsEnabled;
    }),
    recall: Effect.fn("MemoryDaemonClient.recall")(function* (request) {
      return yield* Effect.promise(async () => {
        if (!configured) return EMPTY_RECALL_OUTCOME;
        const token = await resolveTokenForScope(request.callerScope, recallTimeoutMs);
        if (token === null) return EMPTY_RECALL_OUTCOME;
        const res = await requestJson("/v1/memory/recall", {
          method: "POST",
          token,
          body: {
            sessionId: request.sessionId,
            query: request.query,
            ...(request.namespaces !== undefined ? { namespaces: request.namespaces } : {}),
            ...(request.kinds !== undefined ? { kinds: request.kinds } : {}),
            ...(request.maxBlockChars !== undefined
              ? { maxBlockChars: Math.min(MAX_MEMORY_RECALL_CHARS, request.maxBlockChars) }
              : {}),
            ...(request.limit !== undefined ? { limit: request.limit } : {}),
          },
          timeoutMs: recallTimeoutMs,
        });
        return res.ok ? parseRecallOutcome(res.data) : EMPTY_RECALL_OUTCOME;
      });
    }),
    search: Effect.fn("MemoryDaemonClient.search")(function* (request) {
      return yield* Effect.promise(async () => {
        if (!configured) return EMPTY_SEARCH_OUTCOME;
        const token = await resolveTokenForScope(request.callerScope, readTimeoutMs);
        if (token === null) return EMPTY_SEARCH_OUTCOME;
        const res = await requestJson("/v1/memory/search", {
          method: "POST",
          token,
          body: {
            query: request.query,
            ...(request.namespaces !== undefined ? { namespaces: request.namespaces } : {}),
            ...(request.kinds !== undefined ? { kinds: request.kinds } : {}),
            ...(request.limit !== undefined ? { limit: request.limit } : {}),
          },
          timeoutMs: readTimeoutMs,
        });
        return res.ok ? parseSearchOutcome(res.data) : EMPTY_SEARCH_OUTCOME;
      });
    }),
    getById: Effect.fn("MemoryDaemonClient.getById")(function* (request) {
      return yield* Effect.promise(async () => {
        if (!configured) {
          return { available: false, found: false, entry: null };
        }
        const token = await resolveTokenForScope(request.callerScope, readTimeoutMs);
        if (token === null) {
          return { available: false, found: false, entry: null };
        }
        const res = await requestJson(
          `/v1/memory/entries/${encodeURIComponent(request.id.trim())}`,
          {
            method: "GET",
            token,
            timeoutMs: readTimeoutMs,
          },
        );
        if (res.status === 404) {
          return { available: true, found: false, entry: null };
        }
        if (!res.ok || !isRecord(res.data)) {
          return { available: false, found: false, entry: null };
        }
        const entry = parseEntryView(res.data.entry);
        return {
          available: true,
          found: entry !== null,
          entry,
        };
      });
    }),
    save: Effect.fn("MemoryDaemonClient.save")(function* (request) {
      const nowMs = yield* readNowMs;
      return yield* Effect.promise(async () => {
        if (!configured) {
          return { ok: false, error: "Prismux memory daemon is not configured." };
        }
        const token = await resolveTokenForScope(request.callerScope, writeTimeoutMs);
        if (token === null) {
          return {
            ok: false,
            error: "Unable to acquire scoped credential for Prismux memory daemon.",
          };
        }
        const res = await requestJson("/v1/memory/upsert", {
          method: "POST",
          token,
          body: {
            ...(request.id !== undefined ? { id: request.id } : {}),
            namespace: request.namespace,
            kind: request.kind,
            title: request.title,
            content: request.content,
            ...(request.tags !== undefined ? { tags: request.tags } : {}),
            ...(request.sourceRef !== undefined ? { sourceRef: request.sourceRef } : {}),
            ...(request.importance !== undefined ? { importance: request.importance } : {}),
          },
          timeoutMs: writeTimeoutMs,
        });
        if (!res.ok || !isRecord(res.data) || typeof res.data.id !== "string") {
          const errObj = isRecord(res.data) && isRecord(res.data.error) ? res.data.error : null;
          const message =
            typeof errObj?.message === "string"
              ? errObj.message
              : `Memory daemon write failed (HTTP ${res.status || "unreachable"}).`;
          return { ok: false, error: message };
        }
        return {
          ok: true,
          id: res.data.id,
          namespace: request.namespace,
          updatedAt: typeof res.data.updatedAt === "number" ? res.data.updatedAt : nowMs,
        };
      });
    }),
    forget: Effect.fn("MemoryDaemonClient.forget")(function* (request) {
      return yield* Effect.promise(async () => {
        if (!configured) {
          return {
            ok: false,
            id: request.id,
            deleted: false,
            error: "Prismux memory daemon is not configured.",
          };
        }
        const token = await resolveTokenForScope(request.callerScope, writeTimeoutMs);
        if (token === null) {
          return {
            ok: false,
            id: request.id,
            deleted: false,
            error: "Unable to acquire scoped credential for Prismux memory daemon.",
          };
        }
        const res = await requestJson("/v1/memory/forget", {
          method: "POST",
          token,
          body: { id: request.id },
          timeoutMs: writeTimeoutMs,
        });
        if (!res.ok) {
          const errObj = isRecord(res.data) && isRecord(res.data.error) ? res.data.error : null;
          return {
            ok: false,
            id: request.id,
            deleted: false,
            error:
              typeof errObj?.message === "string"
                ? errObj.message
                : `Memory daemon forget failed (HTTP ${res.status || "unreachable"}).`,
          };
        }
        return {
          ok: true,
          id: request.id,
          deleted: isRecord(res.data) ? res.data.deleted !== false : true,
        };
      });
    }),
    context: Effect.fn("MemoryDaemonClient.context")(function* (request) {
      return yield* Effect.promise(async () => {
        if (!configured) return EMPTY_SEARCH_OUTCOME;
        const token = await resolveTokenForScope(request.callerScope, readTimeoutMs);
        if (token === null) return EMPTY_SEARCH_OUTCOME;
        const res = await requestJson("/v1/memory/search", {
          method: "POST",
          token,
          body: {
            query: request.query?.trim() ?? "",
            ...(request.namespaces !== undefined ? { namespaces: request.namespaces } : {}),
            limit: request.limit ?? 10,
          },
          timeoutMs: readTimeoutMs,
        });
        return res.ok ? parseSearchOutcome(res.data) : EMPTY_SEARCH_OUTCOME;
      });
    }),
    forkRecall: Effect.fn("MemoryDaemonClient.forkRecall")(function* (request) {
      return yield* Effect.promise(async () => {
        if (!configured) return { ok: false, forked: false };
        const token = await resolveTokenForScope(request.callerScope, recallTimeoutMs);
        if (token === null) return { ok: false, forked: false };
        const res = await requestJson("/v1/memory/fork", {
          method: "POST",
          token,
          body: {
            sourceSessionId: request.sourceSessionId,
            targetSessionId: request.targetSessionId,
          },
          timeoutMs: recallTimeoutMs,
        });
        return {
          ok: res.ok,
          forked: res.ok && isRecord(res.data) && res.data.forked === true,
        };
      });
    }),
    getOwnerDaemonJson: Effect.fn("MemoryDaemonClient.getOwnerDaemonJson")(function* (
      path: string,
      opts?: { readonly timeoutMs?: number | undefined },
    ) {
      return yield* Effect.promise(async () => {
        if (!configured || !path.startsWith("/v1/")) {
          return { ok: false, status: 0, data: null };
        }
        return await requestJson(path, {
          method: "GET",
          token: ownerToken,
          timeoutMs: Math.max(200, opts?.timeoutMs ?? readTimeoutMs),
        });
      });
    }),
    postOwnerDaemonJson: Effect.fn("MemoryDaemonClient.postOwnerDaemonJson")(function* (
      path: string,
      body: unknown,
      opts?: { readonly timeoutMs?: number | undefined },
    ) {
      return yield* Effect.promise(async (signal) => {
        if (!configured || !path.startsWith("/v1/")) {
          return { ok: false, status: 0, data: null };
        }
        return await requestJson(path, {
          method: "POST",
          token: ownerToken,
          body,
          signal,
          timeoutMs: Math.max(200, opts?.timeoutMs ?? writeTimeoutMs),
        });
      });
    }),
  });
}

/**
 * Live layer that captures `PRISMUX_DAEMON_URL` & `PRISMUX_DAEMON_TOKEN` into private in-memory
 * closure state and immediately scrubs `PRISMUX_DAEMON_TOKEN` from the host environment so external
 * Coding Agents and terminal PTYs spawned by `apps/server` can never inherit it.
 */
export const layer = Layer.effect(
  MemoryDaemonClient,
  Effect.gen(function* () {
    const hostEnv = yield* HostProcess.Environment;
    const baseUrl = hostEnv.PRISMUX_DAEMON_URL;
    const token = hostEnv.PRISMUX_DAEMON_TOKEN;

    if (token !== undefined && hostEnv.PRISMUX_DAEMON_TOKEN === token) {
      delete (hostEnv as Record<string, string | undefined>).PRISMUX_DAEMON_TOKEN;
    }

    return make({ baseUrl, token });
  }),
);
