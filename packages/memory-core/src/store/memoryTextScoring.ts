import type * as NodeSqlite from "node:sqlite";
import {
  MEMORY_KINDS,
  MEMORY_LIMITS,
  isValidMemoryNamespace,
  type MemoryEntry,
  type MemoryQueryHit,
  type MemoryUpsertInput,
} from "@prismux/protocol";

const RRF_K = 60;

const ENGLISH_STOP_WORDS = new Set([
  "a",
  "an",
  "the",
  "and",
  "or",
  "but",
  "for",
  "with",
  "from",
  "into",
  "about",
  "this",
  "that",
  "these",
  "those",
  "what",
  "which",
  "who",
  "whom",
  "where",
  "when",
  "why",
  "how",
  "is",
  "are",
  "was",
  "were",
  "be",
  "been",
  "being",
  "have",
  "has",
  "had",
  "do",
  "does",
  "did",
  "will",
  "would",
  "shall",
  "should",
  "can",
  "could",
  "may",
  "might",
  "must",
  "please",
  "help",
  "tell",
  "show",
  "give",
  "check",
  "our",
  "your",
  "their",
  "you",
  "we",
  "they",
  "it",
  "its",
  "of",
  "in",
  "on",
  "at",
  "to",
  "by",
  "as",
  "work",
  "works",
]);

const CJK_FILLER_SPLIT_RE =
  /(?:帮我|请问|请帮我|麻烦|一下|看看|查一下|看一下|怎么|怎么样|什么|为什么|为何|如何|能不能|可以吗|可以|现在|目前|当前|今天|昨天|明天|这个|那个|这些|那些|以及|并且|还有|而且|如果|因为|所以|需要|想要|我想|我要|告诉我|说一下|聊一下|[的了呢吗吧啊呀哦嗯把被在是有和与对给要也都就很太还再又才])/gu;

const QUERY_PUNCT_SPLIT_RE = /[\s,，。！？!?;；：:()（）【】[\]「」『』《》"“”'‘’|、\r\n\t]+/u;
const CJK_CHAR_RE = /[\u3400-\u9fff\uf900-\ufaff]/u;
const MAX_PRECISION_QUERY_TERMS = 8;

export interface PreparedUpsert {
  input: MemoryUpsertInput;
  cleanTitle: string;
  cleanContent: string;
  tags: string[] | undefined;
  importance: number;
  sourceRef: string | null;
  dedupeBySourceRef: boolean;
  normalizedEmbedding: Float32Array | undefined;
}

/** 清洗并去重记忆标签，约束单标签长度与条目上限。 */
export function normalizeMemoryTags(raw?: readonly string[] | null): string[] {
  if (!Array.isArray(raw) || raw.length === 0) {
    return [];
  }
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of raw) {
    if (typeof item !== "string") continue;
    const cleaned = item
      .replace(/[\r\n\t\u0000-\u001f\u007f]+/g, " ")
      .trim()
      .replace(/^#+/, "")
      .replace(/\s+/g, "-")
      .slice(0, MEMORY_LIMITS.maxTagChars);
    if (cleaned.length === 0) continue;
    const key = cleaned.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(cleaned);
    if (out.length >= MEMORY_LIMITS.maxTagsPerEntry) {
      break;
    }
  }
  return out;
}

export function parseTagsJson(raw: NodeSqlite.SQLOutputValue | undefined): string[] {
  if (typeof raw !== "string" || raw.length === 0) {
    return [];
  }
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) {
      return [];
    }
    const strings = parsed.filter((item): item is string => typeof item === "string");
    return normalizeMemoryTags(strings);
  } catch {
    return [];
  }
}

/** 将标签拼接到索引正文尾部以支持按标签检索，避免污染存储的原始内容。 */
export function buildFtsContent(content: string, tags: readonly string[]): string {
  if (tags.length === 0) {
    return content;
  }
  return `${content}\n${tags.join(" ")}`;
}

/** 校验向量维度与有限性，避免非法浮点破坏 vec0 距离计算。 */
export function toEmbeddingFloat32(
  embedding: Float32Array | number[],
  expectedDims: number,
): Float32Array {
  const vec =
    embedding instanceof Float32Array ? new Float32Array(embedding) : Float32Array.from(embedding);

  if (vec.length !== expectedDims) {
    throw new RangeError(
      `Embedding dimension mismatch: expected ${expectedDims}, received ${vec.length}.`,
    );
  }

  for (let i = 0; i < vec.length; i += 1) {
    if (!Number.isFinite(vec[i])) {
      throw new RangeError(`Embedding contains non-finite value at index ${i}.`);
    }
  }
  return vec;
}

/** 写入前校验命名空间、类型、权重、标题/正文空字节及向量维度。 */
export function validateAndNormalizeUpsert(
  input: MemoryUpsertInput,
  embedding: Float32Array | number[] | undefined,
  vecEnabled: boolean,
  embeddingDimensions: number,
): PreparedUpsert {
  if (!isValidMemoryNamespace(input.namespace)) {
    throw new Error(`Invalid memory namespace: "${input.namespace}"`);
  }
  if (!MEMORY_KINDS.includes(input.kind)) {
    throw new Error(`Invalid memory kind: "${input.kind}"`);
  }
  const rawImportance = input.importance ?? 0.5;
  if (!Number.isFinite(rawImportance)) {
    throw new RangeError(`Invalid memory importance: ${String(rawImportance)}`);
  }
  const cleanContent = input.content.replace(/\0/g, "").trim();
  const rawTitle = input.title.replace(/[\r\n\t\0]+/g, " ").trim();
  const cleanTitle =
    rawTitle.length > 0 ? rawTitle : cleanContent.replace(/\s+/g, " ").slice(0, 48) || "(无标题)";
  const sourceRef =
    input.sourceRef === undefined || input.sourceRef === null || input.sourceRef.trim().length === 0
      ? null
      : input.sourceRef.trim();

  return {
    input,
    cleanTitle,
    cleanContent,
    tags: input.tags !== undefined ? normalizeMemoryTags(input.tags) : undefined,
    importance: Math.max(0, Math.min(1, rawImportance)),
    sourceRef,
    dedupeBySourceRef: input.dedupeBySourceRef === true,
    normalizedEmbedding:
      vecEnabled && embedding !== undefined
        ? toEmbeddingFloat32(embedding, embeddingDimensions)
        : undefined,
  };
}

/** 转义 SQLite `LIKE ... ESCAPE '\'` 通配符，防止 `%` 与 `_` 放大匹配范围。 */
export function escapeLikePattern(term: string): string {
  return term.replaceAll("\\", "\\\\").replaceAll("%", "\\%").replaceAll("_", "\\_");
}

/** 用双引号包裹短语并转义内部引号，避免 `C++` 等标点触发语法错误。 */
export function quoteFts5Term(term: string): string {
  return `"${term.replaceAll('"', '""')}"`;
}

/** 将 SQLite 负向 `bm25()` 分值通过 Logistic 映射到 `(0, 1)` 正向区间。 */
export function bm25ToPositiveScore(bm25Rank: number): number {
  if (!Number.isFinite(bm25Rank)) {
    return 0.5;
  }
  const clamped = Math.max(-50, Math.min(50, bm25Rank));
  return 1 / (1 + Math.exp(clamped));
}

function splitMixedScriptSegment(segment: string): string[] {
  if (!CJK_CHAR_RE.test(segment)) {
    return [segment];
  }
  const pieces = segment.match(/[\u3400-\u9fff\uf900-\ufaff]+|[^\u3400-\u9fff\uf900-\ufaff]+/gu);
  return pieces ? pieces.filter((p) => p.length > 0) : [segment];
}

/** 从显式关键词或自然语言中英文提问中提取高信号检索词，过滤虚词噪声。 */
export function extractPrecisionQueryTerms(cleanedQuery: string): string[] {
  const rawSegments = cleanedQuery
    .split(QUERY_PUNCT_SPLIT_RE)
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
  if (rawSegments.length === 0) {
    return [];
  }

  const expanded: string[] = [];
  for (const segment of rawSegments) {
    for (const part of splitMixedScriptSegment(segment)) {
      if (CJK_CHAR_RE.test(part)) {
        if ([...part].length <= 4) {
          expanded.push(part);
        } else {
          const stripped = part
            .split(CJK_FILLER_SPLIT_RE)
            .map((s) => s.trim())
            .filter((s) => [...s].length >= 2);
          if (stripped.length > 0) {
            expanded.push(...stripped);
          } else {
            expanded.push(part);
          }
        }
      } else {
        expanded.push(part);
      }
    }
  }

  const filtered = expanded.filter((term) => {
    const lower = term.toLowerCase();
    if (ENGLISH_STOP_WORDS.has(lower)) {
      return false;
    }
    if (!CJK_CHAR_RE.test(term) && term.length === 1 && /^[a-z0-9]$/i.test(term)) {
      return false;
    }
    return true;
  });

  const pool = filtered.length > 0 ? filtered : rawSegments;
  const seen = new Set<string>();
  const unique: string[] = [];
  for (const term of pool) {
    const key = term.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    unique.push(term);
  }

  if (unique.length <= MAX_PRECISION_QUERY_TERMS) {
    return unique;
  }

  // 长对话查询保留信息量最高的最长词项并维持原出现顺序。
  const ranked = unique
    .map((term, index) => ({ term, index, len: [...term].length }))
    .sort((a, b) => b.len - a.len || a.index - b.index)
    .slice(0, MAX_PRECISION_QUERY_TERMS)
    .sort((a, b) => a.index - b.index);
  return ranked.map((item) => item.term);
}

/** 结合词法基础分、词项覆盖率、标题/标签命中、重要度与新鲜度计算精排分。 */
export function scorePrecisionHit(
  entry: MemoryEntry,
  baseScore: number,
  terms: readonly string[],
  nowMs: number,
): { score: number; matchedCount: number; hasSpecificTitleHit: boolean } {
  const titleLower = entry.title.toLowerCase();
  const contentLower = entry.content.toLowerCase();
  const tagsLower = (entry.tags ?? []).join(" ").toLowerCase();
  let matchedCount = 0;
  let titleHits = 0;
  let hasSpecificTitleHit = false;

  for (const term of terms) {
    const needle = term.toLowerCase();
    const inTitle = titleLower.includes(needle);
    const inTags = tagsLower.length > 0 && tagsLower.includes(needle);
    const inContent = contentLower.includes(needle);
    if (inTitle || inTags || inContent) {
      matchedCount += 1;
      if (inTitle || inTags) {
        titleHits += 1;
        const codepoints = [...needle].length;
        if (codepoints >= 3 || (CJK_CHAR_RE.test(needle) && codepoints >= 2)) {
          hasSpecificTitleHit = true;
        }
      }
    }
  }

  const coverage = terms.length > 0 ? matchedCount / terms.length : 1;
  const titleBonus = terms.length > 0 ? (titleHits / terms.length) * 0.12 : 0;
  const importanceBoost = Math.max(0, Math.min(1, entry.importance)) * 0.12;
  const ageDays = Math.max(0, (nowMs - entry.updatedAt) / (24 * 60 * 60 * 1000));
  const recencyBoost = (1 / (1 + ageDays / 30)) * 0.06;
  const blended = Math.min(
    1,
    baseScore * 0.45 + coverage * 0.35 + titleBonus + importanceBoost + recencyBoost,
  );
  return { score: blended, matchedCount, hasSpecificTitleHit };
}

/** 使用 Reciprocal Rank Fusion 融合词法与向量召回，确定性打破并列。 */
export function fuseRrfHits(
  ftsHits: readonly MemoryQueryHit[],
  vecHits: readonly MemoryQueryHit[],
): MemoryQueryHit[] {
  const fused = new Map<string, { entry: MemoryEntry; score: number }>();

  for (let i = 0; i < ftsHits.length; i += 1) {
    const hit = ftsHits[i]!;
    const rrfDelta = 1 / (RRF_K + (i + 1));
    const prev = fused.get(hit.entry.id);
    if (prev) {
      prev.score += rrfDelta;
    } else {
      fused.set(hit.entry.id, { entry: hit.entry, score: rrfDelta });
    }
  }

  for (let i = 0; i < vecHits.length; i += 1) {
    const hit = vecHits[i]!;
    const rrfDelta = 1 / (RRF_K + (i + 1));
    const prev = fused.get(hit.entry.id);
    if (prev) {
      prev.score += rrfDelta;
    } else {
      fused.set(hit.entry.id, { entry: hit.entry, score: rrfDelta });
    }
  }

  return [...fused.values()]
    .sort((a, b) => {
      if (b.score !== a.score) {
        return b.score - a.score;
      }
      if (b.entry.importance !== a.entry.importance) {
        return b.entry.importance - a.entry.importance;
      }
      if (b.entry.updatedAt !== a.entry.updatedAt) {
        return b.entry.updatedAt - a.entry.updatedAt;
      }
      return a.entry.id.localeCompare(b.entry.id);
    })
    .map((item) => ({
      entry: item.entry,
      score: item.score,
      matchSource: "rrf",
    }));
}
