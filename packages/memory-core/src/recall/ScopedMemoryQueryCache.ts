import type { CallerScope } from "@prismux/protocol";
import { validateTrustedCallerScope } from "../CollectorAndGuard.js";

const DEFAULT_QUERY_CACHE_MAX_SIZE = 256;
const DEFAULT_QUERY_CACHE_TTL_SECONDS = 300;
const QUERY_CACHE_SCOPE_SEP = "\u0000";

export interface ScopedQueryCacheOptions {
  maxSize?: number;
  ttlSeconds?: number;
}

export interface ScopedQueryCacheStats {
  hits: number;
  misses: number;
  hitRate: number;
  tier1Hits: number;
  tier2Hits: number;
  tier3Hits: number;
  tier4Hits: number;
  size: number;
  maxSize: number;
  version: number;
}

interface TieredCacheEntry<T> {
  readonly scopeKey: string;
  readonly normalized: string;
  readonly words: ReadonlySet<string>;
  readonly results: readonly T[];
  readonly embedding: readonly number[] | null;
  readonly insertedAtMs: number;
}

function cosineSim(a: readonly number[], b: readonly number[]): number {
  if (a.length === 0 || a.length !== b.length) {
    return 0;
  }
  let dot = 0;
  let normA = 0;
  let normB = 0;
  for (let i = 0; i < a.length; i += 1) {
    const va = a[i]!;
    const vb = b[i]!;
    dot += va * vb;
    normA += va * va;
    normB += vb * vb;
  }
  const denom = Math.sqrt(normA) * Math.sqrt(normB);
  return denom > 0 ? dot / denom : 0;
}

/**
 * 作用域隔离的四层短 TTL 查询缓存（对齐 `oh-my-pi` `query-cache.ts`）：
 * 严格按传输层校验过的 `CallerScope` + `optionScope` 分桶，
 * 确保任意模糊/语义匹配绝不跨 `qq_group:<gid>` 或 `owner_chief` 边界泄漏。
 */
export class ScopedMemoryQueryCache<T = unknown> {
  readonly maxSize: number;
  readonly ttlMs: number;

  private version = 0;
  private readonly entries = new Map<string, TieredCacheEntry<T>>();
  private readonly keysByScope = new Map<string, Set<string>>();
  private lastPruneAtMs = 0;
  private hits = 0;
  private misses = 0;
  private tier1Hits = 0;
  private tier2Hits = 0;
  private tier3Hits = 0;
  private tier4Hits = 0;

  constructor(options: ScopedQueryCacheOptions = {}) {
    this.maxSize = Math.max(0, Math.trunc(options.maxSize ?? DEFAULT_QUERY_CACHE_MAX_SIZE));
    this.ttlMs = Math.max(0, options.ttlSeconds ?? DEFAULT_QUERY_CACHE_TTL_SECONDS) * 1000;
  }

  private deleteKey(key: string): void {
    const existing = this.entries.get(key);
    if (existing !== undefined) {
      this.entries.delete(key);
      const bucket = this.keysByScope.get(existing.scopeKey);
      if (bucket !== undefined) {
        bucket.delete(key);
        if (bucket.size === 0) {
          this.keysByScope.delete(existing.scopeKey);
        }
      }
    }
  }

  private setKey(key: string, entry: TieredCacheEntry<T>): void {
    this.deleteKey(key);
    this.entries.set(key, entry);
    let bucket = this.keysByScope.get(entry.scopeKey);
    if (bucket === undefined) {
      bucket = new Set<string>();
      this.keysByScope.set(entry.scopeKey, bucket);
    }
    bucket.add(key);
  }

  private buildFullScope(trustedCallerScope: CallerScope, optionScope = ""): string {
    const verified = validateTrustedCallerScope(trustedCallerScope);
    return `${verified}|${optionScope}`;
  }

  /**
   * 归一化查询文本为词序无关的稳定缓存键；
   * 若过滤长度 <= 1 的词项后为空但原始查询非空，保留归一化后的单字符 token，
   * 防止 `"A"`、`"C"`、`"我"` 等单字查询全部退化为 `""` 撞键串结果。
   */
  normalize(query: string): string {
    const longWords: string[] = [];
    const allWords: string[] = [];
    for (const rawWord of query.trim().split(/\s+/)) {
      if (rawWord.length === 0) continue;
      const lower = rawWord.toLowerCase();
      allWords.push(lower);
      if (lower.length > 1) {
        longWords.push(lower);
      }
    }
    const selected = longWords.length > 0 ? longWords : allWords;
    return selected.sort().join(" ");
  }

  private wordSet(text: string): Set<string> {
    const words = new Set<string>();
    for (const raw of text.toLowerCase().split(/\s+/)) {
      if (raw.length > 0) {
        words.add(raw);
      }
    }
    return words;
  }

  private jaccard(a: ReadonlySet<string>, b: ReadonlySet<string>): number {
    if (a.size === 0 || b.size === 0) return 0;
    let inter = 0;
    for (const w of a) {
      if (b.has(w)) inter += 1;
    }
    return inter / (a.size + b.size - inter);
  }

  private touch(key: string, entry: TieredCacheEntry<T>): void {
    this.entries.delete(key);
    this.entries.set(key, entry);
  }

  get(
    query: string,
    trustedCallerScope: CallerScope,
    options?: {
      optionScope?: string;
      embedding?: readonly number[] | null;
    },
  ): readonly T[] | null {
    if (this.maxSize === 0) {
      this.misses += 1;
      return null;
    }
    const scopeKey = this.buildFullScope(trustedCallerScope, options?.optionScope ?? "");
    const normalized = this.normalize(query);
    const exactKey = `${scopeKey}${QUERY_CACHE_SCOPE_SEP}${normalized}`;
    const now = Date.now();

    // Tier 1：同作用域精确归一化命中
    const exact = this.entries.get(exactKey);
    if (exact !== undefined) {
      if (now - exact.insertedAtMs > this.ttlMs) {
        this.deleteKey(exactKey);
      } else {
        this.touch(exactKey, exact);
        this.hits += 1;
        this.tier1Hits += 1;
        return exact.results;
      }
    }

    const scopeBucket = this.keysByScope.get(scopeKey);
    if (scopeBucket === undefined || scopeBucket.size === 0) {
      this.misses += 1;
      return null;
    }

    const queryWords = this.wordSet(normalized);
    const queryEmb = options?.embedding && options.embedding.length > 0 ? options.embedding : null;

    // Tier 2 & 3：仅在同一已校验作用域桶内执行向量余弦相似度匹配
    if (queryEmb !== null) {
      let bestKey: string | null = null;
      let bestEntry: TieredCacheEntry<T> | null = null;
      let bestSim = -1;
      let bestTier: 2 | 3 = 3;

      for (const key of scopeBucket) {
        const entry = this.entries.get(key);
        if (entry === undefined) continue;
        if (now - entry.insertedAtMs > this.ttlMs) {
          this.deleteKey(key);
          continue;
        }
        if (entry.embedding === null) continue;
        const sim = cosineSim(queryEmb, entry.embedding);
        if (sim >= 0.88 && sim > bestSim) {
          bestKey = key;
          bestEntry = entry;
          bestSim = sim;
          bestTier = 2;
        } else if (sim >= 0.78 && sim > bestSim && this.jaccard(queryWords, entry.words) >= 0.3) {
          bestKey = key;
          bestEntry = entry;
          bestSim = sim;
          bestTier = 3;
        }
      }

      if (bestKey !== null && bestEntry !== null) {
        this.touch(bestKey, bestEntry);
        this.hits += 1;
        if (bestTier === 2) this.tier2Hits += 1;
        else this.tier3Hits += 1;
        return bestEntry.results;
      }
    }

    // Tier 4：去重词项覆盖度匹配（>=70% 新查询词且 >=50% 缓存查询词，共享词 >=2）
    if (queryWords.size >= 2) {
      for (const key of scopeBucket) {
        const entry = this.entries.get(key);
        if (entry === undefined) continue;
        if (now - entry.insertedAtMs > this.ttlMs) {
          this.deleteKey(key);
          continue;
        }
        let shared = 0;
        for (const w of queryWords) {
          if (entry.words.has(w)) shared += 1;
        }
        if (shared >= 2 && shared >= queryWords.size * 0.7 && shared >= entry.words.size * 0.5) {
          this.touch(key, entry);
          this.hits += 1;
          this.tier4Hits += 1;
          return entry.results;
        }
      }
    }

    this.misses += 1;
    return null;
  }

  put(
    query: string,
    results: readonly T[],
    trustedCallerScope: CallerScope,
    options?: {
      optionScope?: string;
      embedding?: readonly number[] | null;
    },
  ): void {
    if (this.maxSize === 0) return;
    const scopeKey = this.buildFullScope(trustedCallerScope, options?.optionScope ?? "");
    const normalized = this.normalize(query);
    const key = `${scopeKey}${QUERY_CACHE_SCOPE_SEP}${normalized}`;
    const now = Date.now();
    this.setKey(key, {
      scopeKey,
      normalized,
      words: this.wordSet(normalized),
      results: [...results],
      embedding: options?.embedding && options.embedding.length > 0 ? [...options.embedding] : null,
      insertedAtMs: now,
    });

    // 仅在临近容量上限或距上次清理满 30s 时扫描过期项，保持 put() 均摊 O(1)。
    if (this.entries.size >= this.maxSize || now - this.lastPruneAtMs >= 30_000) {
      this.lastPruneAtMs = now;
      for (const [k, v] of this.entries) {
        if (now - v.insertedAtMs > this.ttlMs) {
          this.deleteKey(k);
        }
      }
    }
    while (this.entries.size > this.maxSize) {
      const oldest = this.entries.keys().next();
      if (oldest.done) break;
      this.deleteKey(oldest.value);
    }
  }

  invalidateAll(): void {
    this.version += 1;
    this.entries.clear();
    this.keysByScope.clear();
  }

  stats(): ScopedQueryCacheStats {
    const total = this.hits + this.misses;
    return {
      hits: this.hits,
      misses: this.misses,
      hitRate: total > 0 ? Math.round((this.hits / total) * 1000) / 1000 : 0,
      tier1Hits: this.tier1Hits,
      tier2Hits: this.tier2Hits,
      tier3Hits: this.tier3Hits,
      tier4Hits: this.tier4Hits,
      size: this.entries.size,
      maxSize: this.maxSize,
      version: this.version,
    };
  }
}
