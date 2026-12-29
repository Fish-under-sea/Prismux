import { isScopeAllowedForNamespace, type CallerScope } from "@prismux/protocol";
import { ForwardIdentityGuard, validateTrustedCallerScope } from "./CollectorAndGuard.js";
import type { SqliteMemoryStore } from "./SqliteMemoryStore.js";
import {
  buildInitialRevisions,
  cloneTrackedRevisions,
  computeRecallDeltas,
  parsePersistedSnapshotPayload,
  type TrackedEntryRevision,
} from "./recall/recallDeltaEngine.js";
import {
  DEFAULT_CONTENT_PREVIEW_CHARS,
  DEFAULT_MAX_DELTA_CONTENT_CHARS,
  formatFrozenMemoriesBlock,
  formatMemoryDeltaBlock,
  toFrozenMemoryItem,
  type FrozenMemoryItem,
  type PreparedSessionRecall,
  type SessionMemoryRecallCacheOptions,
  type SessionRecallRequest,
  type SessionRecallResult,
  type SessionRecallSnapshot,
} from "./recall/recallFormatting.js";

export {
  clipRecallPreview,
  formatFrozenMemoriesBlock,
  formatMemoryDeltaBlock,
  quoteMemoryText,
  type FrozenMemoryItem,
  type MemoryDeltaChangeType,
  type MemoryRecallDelta,
  type PreparedSessionRecall,
  type SessionMemoryRecallCacheOptions,
  type SessionRecallRequest,
  type SessionRecallResult,
  type SessionRecallSnapshot,
} from "./recall/recallFormatting.js";
export {
  ScopedMemoryQueryCache,
  type ScopedQueryCacheOptions,
  type ScopedQueryCacheStats,
} from "./recall/ScopedMemoryQueryCache.js";

interface InternalSnapshotState {
  sessionId: string;
  callerScope: CallerScope;
  /** 作用域与数据库路径指纹，避免不同库或不同作用域误恢复快照。 */
  scopeFingerprint: string;
  query: string;
  frozenBlock: string;
  entries: FrozenMemoryItem[];
  revisions: Record<string, TrackedEntryRevision>;
  createdAt: number;
  updatedAt: number;
}

const DEFAULT_MAX_IN_MEMORY_SNAPSHOTS = 128;
const MAX_TRACKED_GENERATIONS = 512;
const MAX_IN_FLIGHT_GENERATIONS = 4_096;
const MAX_TRACKED_INVALIDATIONS = 10_000;
const MAX_TRACKED_EXPIRATIONS = 10_000;

function makeCacheKey(sessionId: string, callerScope: CallerScope): string {
  return `${callerScope}\0${sessionId}`;
}

function clonePublicSnapshot(state: InternalSnapshotState): SessionRecallSnapshot {
  return {
    sessionId: state.sessionId,
    callerScope: state.callerScope,
    scopeFingerprint: state.scopeFingerprint,
    query: state.query,
    frozenBlock: state.frozenBlock,
    entries: state.entries.map((entry) => ({ ...entry })),
    createdAt: state.createdAt,
    updatedAt: state.updatedAt,
  };
}

/**
 * 面向 Prompt Cache 的会话级记忆召回缓存门面：冻结 Turn-1 `<memories>` 前缀，
 * 后续轮次仅输出尾部 `<memory-delta>`，并通过二阶段提交与在途代际保护防止误杀。
 */
export class SessionMemoryRecallCache {
  private readonly store: SqliteMemoryStore;
  private readonly identityGuard = new ForwardIdentityGuard();
  private readonly contentPreviewChars: number;
  private readonly maxDeltaContentChars: number;
  private defaultMaxBlockChars: number | undefined;
  private readonly maxInMemorySnapshots = DEFAULT_MAX_IN_MEMORY_SNAPSHOTS;
  private readonly cache = new Map<string, InternalSnapshotState>();
  private readonly generations = new Map<string, number>();
  /** 实例级全局单调递增代际序列号，根除 LRU 淘汰后 per-key 计数重置导致的 ABA 碰撞。 */
  private generationSeq = 0;
  /** 跟踪尚未 commit 且未被重置/覆盖的在途准备代际，裁剪 `generations` 时跳过保护。 */
  private readonly inFlightGenerations = new Map<string, number>();
  private readonly invalidatedMemoryIds = new Set<string>();
  private readonly expiredMemoryDeadlines = new Map<string, number>();

  constructor(store: SqliteMemoryStore, options?: SessionMemoryRecallCacheOptions) {
    this.store = store;
    this.contentPreviewChars =
      options?.contentPreviewChars !== undefined
        ? Math.max(0, Math.floor(options.contentPreviewChars))
        : DEFAULT_CONTENT_PREVIEW_CHARS;
    this.maxDeltaContentChars = Math.max(
      32,
      Math.floor(options?.maxDeltaContentChars ?? DEFAULT_MAX_DELTA_CONTENT_CHARS),
    );
    this.defaultMaxBlockChars =
      options?.maxBlockChars !== undefined && options.maxBlockChars > 0
        ? Math.floor(options.maxBlockChars)
        : undefined;
  }

  setDefaultMaxBlockChars(maxBlockChars?: number): void {
    this.defaultMaxBlockChars =
      maxBlockChars !== undefined && Number.isFinite(maxBlockChars) && maxBlockChars > 0
        ? Math.floor(maxBlockChars)
        : undefined;
  }

  private putInMemoryCache(key: string, state: InternalSnapshotState): void {
    this.cache.delete(key);
    this.cache.set(key, state);
    while (this.cache.size > this.maxInMemorySnapshots) {
      const oldest = this.cache.keys().next();
      if (oldest.done) break;
      this.cache.delete(oldest.value);
    }
  }

  private buildScopeFingerprint(verifiedScope: CallerScope): string {
    return `${verifiedScope}::${this.store.config.dbPath}`;
  }

  private trackInFlightGeneration(key: string, generation: number): void {
    this.inFlightGenerations.delete(key);
    this.inFlightGenerations.set(key, generation);
    while (this.inFlightGenerations.size > MAX_IN_FLIGHT_GENERATIONS) {
      const oldest = this.inFlightGenerations.keys().next();
      if (oldest.done) break;
      this.inFlightGenerations.delete(oldest.value);
    }
  }

  private releaseInFlightGeneration(key: string, generation: number): void {
    if (this.inFlightGenerations.get(key) === generation) {
      this.inFlightGenerations.delete(key);
      this.pruneGenerations();
    }
  }

  private pruneGenerations(): void {
    if (this.generations.size <= MAX_TRACKED_GENERATIONS) return;
    for (const candidateKey of this.generations.keys()) {
      if (this.generations.size <= MAX_TRACKED_GENERATIONS) break;
      if (this.inFlightGenerations.has(candidateKey)) continue;
      this.generations.delete(candidateKey);
    }
  }

  private nextGeneration(key: string, pinInFlight: boolean): number {
    this.generationSeq += 1;
    const next = this.generationSeq;
    this.generations.delete(key);
    this.generations.set(key, next);
    if (pinInFlight) {
      this.trackInFlightGeneration(key, next);
    } else {
      this.inFlightGenerations.delete(key);
    }
    this.pruneGenerations();
    return next;
  }

  /** 显式标记记忆已失效，活跃会话下一轮将以 `<invalidated />` 通知模型（LRU 上限 10,000）。 */
  invalidateMemory(memoryId: string): void {
    const trimmed = memoryId.trim();
    if (trimmed.length === 0) return;
    this.invalidatedMemoryIds.delete(trimmed);
    this.invalidatedMemoryIds.add(trimmed);
    while (this.invalidatedMemoryIds.size > MAX_TRACKED_INVALIDATIONS) {
      const oldest = this.invalidatedMemoryIds.values().next();
      if (oldest.done) break;
      this.invalidatedMemoryIds.delete(oldest.value);
    }
  }

  /** 为记忆登记过期时间戳；超过后下一轮输出 `<expired />` 增量（LRU 上限 10,000）。 */
  setMemoryValidUntil(memoryId: string, validUntilMs: number): void {
    const trimmed = memoryId.trim();
    if (trimmed.length === 0 || !Number.isFinite(validUntilMs)) return;
    this.expiredMemoryDeadlines.delete(trimmed);
    this.expiredMemoryDeadlines.set(trimmed, validUntilMs);
    while (this.expiredMemoryDeadlines.size > MAX_TRACKED_EXPIRATIONS) {
      const oldest = this.expiredMemoryDeadlines.keys().next();
      if (oldest.done) break;
      this.expiredMemoryDeadlines.delete(oldest.value);
    }
  }

  getSnapshot(sessionId: string, trustedCallerScope: CallerScope): SessionRecallSnapshot | null {
    const verifiedScope = validateTrustedCallerScope(trustedCallerScope);
    const state = this.loadState(sessionId, verifiedScope);
    return state ? clonePublicSnapshot(state) : null;
  }

  /** 上下文重置边界：推进代际使在途未提交准备失效，并清空冻结快照以便下一轮重新召回。 */
  resetSessionRecall(sessionId: string, trustedCallerScope: CallerScope): boolean {
    const verifiedScope = validateTrustedCallerScope(trustedCallerScope);
    this.nextGeneration(makeCacheKey(sessionId, verifiedScope), false);
    return this.clearSession(sessionId, verifiedScope);
  }

  clearSession(sessionId: string, trustedCallerScope: CallerScope): boolean {
    const verifiedScope = validateTrustedCallerScope(trustedCallerScope);
    const removedMem = this.cache.delete(makeCacheKey(sessionId, verifiedScope));
    const removedDb = this.store.deleteRecallSnapshotRecord(sessionId, verifiedScope);
    return removedMem || removedDb;
  }

  /** 在同一已校验作用域内分叉会话快照，字节级保留 `frozenBlock` 并隔离各自增量游标。 */
  forkSessionRecall(
    fromSessionId: string,
    toSessionId: string,
    trustedCallerScope: CallerScope,
  ): SessionRecallSnapshot | null {
    const cleanFrom = fromSessionId.trim();
    const cleanTo = toSessionId.trim();
    if (cleanFrom.length === 0 || cleanTo.length === 0) {
      throw new Error("fromSessionId and toSessionId must be non-empty strings.");
    }
    const verifiedScope = validateTrustedCallerScope(trustedCallerScope);
    const source = this.loadState(cleanFrom, verifiedScope);
    if (!source || !this.verifyEntriesBelongToScope(source.entries, verifiedScope)) {
      return null;
    }

    const forked: InternalSnapshotState = {
      sessionId: cleanTo,
      callerScope: verifiedScope,
      scopeFingerprint: this.buildScopeFingerprint(verifiedScope),
      query: source.query,
      frozenBlock: source.frozenBlock,
      entries: source.entries.map((entry) => ({ ...entry })),
      revisions: cloneTrackedRevisions(source.revisions),
      createdAt: source.createdAt,
      updatedAt: Date.now(),
    };
    this.persistState(forked);
    return clonePublicSnapshot(forked);
  }

  private createCommitHandler(
    key: string,
    generation: number,
    signal: AbortSignal | undefined,
    onCommit: () => void,
  ): () => boolean {
    let committed = false;
    let abortCleanup: (() => void) | undefined;
    if (signal !== undefined) {
      if (signal.aborted) {
        this.releaseInFlightGeneration(key, generation);
      } else {
        const onAbort = (): void => {
          this.releaseInFlightGeneration(key, generation);
        };
        signal.addEventListener("abort", onAbort, { once: true });
        abortCleanup = () => {
          signal.removeEventListener("abort", onAbort);
        };
      }
    }

    return (): boolean => {
      abortCleanup?.();
      abortCleanup = undefined;
      if (committed || signal?.aborted || this.generations.get(key) !== generation) {
        this.releaseInFlightGeneration(key, generation);
        return false;
      }
      committed = true;
      this.releaseInFlightGeneration(key, generation);
      onCommit();
      return true;
    };
  }

  /** 二阶段准备会话召回：在 `commit()` 调用前不修改持久化快照与游标。 */
  async prepareSessionRecall(
    request: SessionRecallRequest,
    trustedCallerScope: CallerScope,
  ): Promise<PreparedSessionRecall> {
    const sessionId = request.sessionId.trim();
    if (sessionId.length === 0) {
      throw new Error("sessionId must be a non-empty string.");
    }

    const verifiedScope = validateTrustedCallerScope(trustedCallerScope);
    const key = makeCacheKey(sessionId, verifiedScope);
    const generation = this.nextGeneration(key, true);

    try {
      const existing = this.loadState(sessionId, verifiedScope);
      if (
        existing &&
        existing.scopeFingerprint === this.buildScopeFingerprint(verifiedScope) &&
        this.verifyEntriesBelongToScope(existing.entries, verifiedScope)
      ) {
        const liveEntries =
          existing.entries.length > 0
            ? await this.store.getEntriesByIds(
                existing.entries.map((item) => item.id),
                verifiedScope,
              )
            : [];
        const { deltas, nextRevisions } = computeRecallDeltas({
          entries: existing.entries,
          previousRevisions: existing.revisions,
          liveEntries,
          verifiedScope,
          contentPreviewChars: this.contentPreviewChars,
          invalidatedMemoryIds: this.invalidatedMemoryIds,
          expiredMemoryDeadlines: this.expiredMemoryDeadlines,
          nowMs: Date.now(),
        });

        return {
          sessionId,
          callerScope: verifiedScope,
          fromCache: true,
          memoriesBlock: existing.frozenBlock,
          deltaBlock: formatMemoryDeltaBlock(deltas, this.maxDeltaContentChars),
          entries: existing.entries.map((entry) => ({ ...entry })),
          deltas,
          degradedToFtsOnly: !this.store.isVectorSearchEnabled(),
          snapshotCreatedAt: existing.createdAt,
          commit: this.createCommitHandler(key, generation, request.signal, () => {
            if (deltas.length > 0) {
              this.persistState({ ...existing, revisions: nextRevisions, updatedAt: Date.now() });
            }
          }),
        };
      }

      // Turn-1 召回：经 ForwardIdentityGuard 强制绑定传输层可信作用域后查询存储。
      const boundRequest = this.identityGuard.bindCallerScope(verifiedScope, {
        query: request.query,
        ...(request.namespaces !== undefined ? { namespaces: request.namespaces } : {}),
        ...(request.kinds !== undefined ? { kinds: request.kinds } : {}),
        ...(request.limit !== undefined ? { limit: request.limit } : {}),
        ...(request.mode !== undefined ? { mode: request.mode } : {}),
      });
      const queryRes = await this.store.query(boundRequest, verifiedScope, request.queryEmbedding);
      const clippedEntries = queryRes.hits
        .filter((hit) => isScopeAllowedForNamespace(verifiedScope, hit.entry.namespace))
        .map((hit) => toFrozenMemoryItem(hit.entry, this.contentPreviewChars));
      const { block: frozenBlock, visibleEntries } = formatFrozenMemoriesBlock(
        clippedEntries,
        request.maxBlockChars ?? this.defaultMaxBlockChars,
      );

      const now = Date.now();
      const stagedState: InternalSnapshotState = {
        sessionId,
        callerScope: verifiedScope,
        scopeFingerprint: this.buildScopeFingerprint(verifiedScope),
        query: request.query,
        frozenBlock,
        entries: visibleEntries,
        revisions: buildInitialRevisions(visibleEntries),
        createdAt: now,
        updatedAt: now,
      };

      return {
        sessionId,
        callerScope: verifiedScope,
        fromCache: false,
        memoriesBlock: stagedState.frozenBlock,
        deltaBlock: null,
        entries: stagedState.entries.map((entry) => ({ ...entry })),
        deltas: [],
        degradedToFtsOnly: queryRes.degradedToFtsOnly,
        snapshotCreatedAt: stagedState.createdAt,
        commit: this.createCommitHandler(key, generation, request.signal, () => {
          this.persistState(stagedState);
        }),
      };
    } catch (error) {
      this.releaseInFlightGeneration(key, generation);
      throw error;
    }
  }

  /** 执行会话召回并立即提交快照/增量游标。 */
  async recall(
    request: SessionRecallRequest,
    trustedCallerScope: CallerScope,
  ): Promise<SessionRecallResult> {
    const prepared = await this.prepareSessionRecall(request, trustedCallerScope);
    prepared.commit();
    const { commit: _commit, ...result } = prepared;
    return result;
  }

  private verifyEntriesBelongToScope(
    entries: readonly FrozenMemoryItem[],
    verifiedScope: CallerScope,
  ): boolean {
    return entries.every((item) => isScopeAllowedForNamespace(verifiedScope, item.namespace));
  }

  private loadState(sessionId: string, verifiedScope: CallerScope): InternalSnapshotState | null {
    const expectedFingerprint = this.buildScopeFingerprint(verifiedScope);
    const key = makeCacheKey(sessionId, verifiedScope);
    const cached = this.cache.get(key);
    if (cached !== undefined && cached.scopeFingerprint === expectedFingerprint) {
      this.putInMemoryCache(key, cached);
      return cached;
    }

    const row = this.store.loadRecallSnapshotRecord(sessionId, verifiedScope);
    if (!row || row.callerScope !== verifiedScope) return null;

    const parsed = parsePersistedSnapshotPayload(row.entriesJson, row.revisionsJson, verifiedScope);
    if (parsed === null) return null;

    const hydrated: InternalSnapshotState = {
      sessionId: row.sessionId,
      callerScope: verifiedScope,
      scopeFingerprint: expectedFingerprint,
      query: row.queryText,
      frozenBlock: row.frozenBlock,
      entries: parsed.entries,
      revisions: parsed.revisions,
      createdAt: row.createdAt,
      updatedAt: row.updatedAt,
    };
    this.putInMemoryCache(key, hydrated);
    return hydrated;
  }

  private persistState(state: InternalSnapshotState): void {
    const key = makeCacheKey(state.sessionId, state.callerScope);
    this.putInMemoryCache(key, state);
    this.store.saveRecallSnapshotRecord({
      sessionId: state.sessionId,
      callerScope: state.callerScope,
      queryText: state.query,
      frozenBlock: state.frozenBlock,
      entriesJson: JSON.stringify(state.entries),
      revisionsJson: JSON.stringify(state.revisions),
      createdAt: state.createdAt,
      updatedAt: state.updatedAt,
    });
  }
}
