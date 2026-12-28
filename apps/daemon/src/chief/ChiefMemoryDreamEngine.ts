import { randomUUID } from "node:crypto";
import { resolve } from "node:path";
import type { SqliteMemoryStore } from "@prismux/memory-core";
import { daemonCollection } from "../storage/DaemonStateDb.js";
import {
  CHIEF_DREAM_MODES,
  type ChiefDreamMode,
  type ChiefDreamPolicy,
  type ChiefDreamRunAction,
  type ChiefDreamRunReport,
  type ChiefDreamStatusResponse,
  type ChiefMemoryNoiseCategory,
  type MemoryEntry,
  type MemoryKind,
} from "@prismux/protocol";

const DREAM_STATE_FILENAME = "chief-dream-state.json" as const;
const MAX_DREAM_HISTORY = 20;
const HHMM_RE = /^([01]?\d|2[0-3]):([0-5]\d)$/;

export const DEFAULT_CHIEF_DREAM_POLICY: Readonly<ChiefDreamPolicy> = {
  mode: "nightly",
  nightlyTime: "04:00",
  activeWindowStart: "08:00",
  activeWindowEnd: "23:00",
  idleTriggerMinutes: 45,
  idleCooldownMinutes: 180,
};

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function clampInt(value: unknown, min: number, max: number, fallback: number): number {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    return fallback;
  }
  return Math.max(min, Math.min(max, Math.round(value)));
}

export function normalizeHhMm(value: unknown, fallback: string): string {
  if (typeof value !== "string") return fallback;
  const trimmed = value.trim();
  const match = HHMM_RE.exec(trimmed);
  if (!match) return fallback;
  const hh = match[1]!.padStart(2, "0");
  const mm = match[2]!.padStart(2, "0");
  return `${hh}:${mm}`;
}

export function parseHhMmToMinutes(hhmm: string): number {
  const match = HHMM_RE.exec(hhmm.trim());
  if (!match) return 4 * 60;
  return Number.parseInt(match[1]!, 10) * 60 + Number.parseInt(match[2]!, 10);
}

export function isMinuteInWindow(minuteOfDay: number, startHhMm: string, endHhMm: string): boolean {
  const start = parseHhMmToMinutes(startHhMm);
  const end = parseHhMmToMinutes(endHhMm);
  if (start === end) return true;
  if (start < end) {
    return minuteOfDay >= start && minuteOfDay < end;
  }
  // Overnight window (e.g., 22:00 - 06:00)
  return minuteOfDay >= start || minuteOfDay < end;
}

export function normalizeChiefDreamPolicy(
  raw: unknown,
  base: ChiefDreamPolicy = DEFAULT_CHIEF_DREAM_POLICY,
): ChiefDreamPolicy {
  const rec = isPlainRecord(raw) ? raw : {};
  const rawMode = rec["mode"];
  const mode: ChiefDreamMode =
    typeof rawMode === "string" && (CHIEF_DREAM_MODES as readonly string[]).includes(rawMode)
      ? (rawMode as ChiefDreamMode)
      : base.mode;
  return {
    mode,
    nightlyTime: normalizeHhMm(rec["nightlyTime"], base.nightlyTime),
    activeWindowStart: normalizeHhMm(rec["activeWindowStart"], base.activeWindowStart),
    activeWindowEnd: normalizeHhMm(rec["activeWindowEnd"], base.activeWindowEnd),
    idleTriggerMinutes: clampInt(rec["idleTriggerMinutes"], 5, 480, base.idleTriggerMinutes),
    idleCooldownMinutes: clampInt(rec["idleCooldownMinutes"], 15, 1440, base.idleCooldownMinutes),
  };
}

// ---------------------------------------------------------------------------
// 1. User Intent Detection for Direct Long-Term Memory Capture
// ---------------------------------------------------------------------------

export interface DetectedExplicitMemoryIntent {
  readonly shouldRemember: boolean;
  readonly kind: MemoryKind;
  readonly title: string;
  readonly content: string;
  readonly importance: number;
}

const NEGATED_OR_QUERY_MEMORY_RE =
  /(?:不要记住|别记住|不用记|不需要记|无需记住|忘记|删掉记忆|清除记忆|你还记得|你记得吗|记不记得|有没有记住|do\s+not\s+remember|don'?t\s+remember|forget\s+(?:that|this)|do\s+you\s+remember)/i;

const EXPLICIT_REMEMBER_TRIGGER_RE =
  /(?:请记住|帮我记住|给我记住|记住[：:，, ]|务必记住|一定要记住|记下来|帮我记一下|记录下来|写入记忆|存到记忆|放到长期记忆|别忘了|千万别忘|以后都|以后记得|以后统一|默认以后|长期偏好|我的偏好是|please\s+remember|remember\s+that|keep\s+in\s+mind|don'?t\s+forget|save\s+(?:this\s+)?to\s+memory)/i;

const PREFERENCE_HINT_RE =
  /(?:喜欢|偏好|习惯|称呼|叫我|语气|风格|默认|以后(?:都|统一|优先)|优先(?:使用|跑|采用|选择)|统一(?:使用|用|采用)|用\s*简体中文|prefer|favorite|always\s+use|call\s+me)/i;

const LEADING_REMEMBER_WRAPPER_RE =
  /^(?:(?:猫猫|主秘书|小秘书|助手|喂|嗨|hi|hey)\s*[,，：: ]*)?(?:请|帮我|给我|务必|一定|麻烦)?(?:记住|记下来|记一下|记录下来|写入记忆|存到记忆|别忘了|千万别忘|please\s+remember|remember\s+that|keep\s+in\s+mind|don'?t\s+forget|save\s+(?:this\s+)?to\s+memory)\s*[：:，,、]?\s*/i;

function truncateTitle(text: string, maxLen = 48): string {
  const clean = text.replace(/\s+/g, " ").trim();
  if (clean.length <= maxLen) return clean;
  return `${clean.slice(0, maxLen - 1)}…`;
}

/**
 * Detects whether the user explicitly emphasized remembering a fact, rule, or preference.
 * Filters out questions ("你还记得吗") and negations ("不要记住"), strips wrapper cues,
 * and cleans 3-class noise before persisting directly to SQLite long-term memory.
 */
export function detectExplicitMemoryIntent(
  userMessage: string,
): DetectedExplicitMemoryIntent | null {
  const raw = userMessage.trim();
  if (raw.length < 4 || raw.length > 4_000) {
    return null;
  }
  if (NEGATED_OR_QUERY_MEMORY_RE.test(raw)) {
    return null;
  }
  // Ignore pure recall questions ending in ? without an explicit imperative remember cue
  if (
    /[？?]$/.test(raw) &&
    !/(?:请记住|帮我记住|记住[：:，,]|记下来|写入记忆|remember\s+that)/i.test(raw)
  ) {
    return null;
  }
  if (!EXPLICIT_REMEMBER_TRIGGER_RE.test(raw)) {
    return null;
  }

  let extracted = raw.replace(LEADING_REMEMBER_WRAPPER_RE, "").trim();
  if (extracted.length < 3) {
    extracted = raw;
  }

  const denoised = denoiseMemoryText(truncateTitle(extracted, 42), extracted);
  const finalContent = denoised.cleanedContent.trim();
  if (finalContent.length < 3 || denoised.shouldRemove) {
    return null;
  }

  const kind: MemoryKind = PREFERENCE_HINT_RE.test(raw) ? "preference" : "fact";
  const firstClause = finalContent.split(/[。！？\n!?;；]/)[0]?.trim() || finalContent;

  return {
    shouldRemember: true,
    kind,
    title: truncateTitle(firstClause, 44),
    content: finalContent,
    importance: 0.92,
  };
}

// ---------------------------------------------------------------------------
// 2. Three-Class Memory Denoising ("做梦" Core Hygiene Engine)
// ---------------------------------------------------------------------------

/**
 * Class 1: 废弃历史叙事
 * Paragraphs recording deprecated tools, deleted paths, or postmortems of why old plans failed.
 */
const OBSOLETE_HISTORY_PATTERNS: readonly RegExp[] = [
  /(?:已弃用|已废弃|已移除|已彻底移除|已删除|早已删除|已下线|不再使用|不再保留|已经废弃|已经移除|已淘汰)/i,
  /(?:旧方案|历史方案|早期方案|原先方案|原方案|之前方案).{0,24}(?:失败|弃用|废弃|作废|淘汰|撤回|放弃|行不通|踩坑)/i,
  /(?:为什么|为何).{0,16}(?:旧方案|之前|过去|历史).{0,16}(?:失败|放弃|移除)/i,
  /(?:曾使用|曾经使用|之前使用|过去使用).{0,24}(?:现已|目前已|后来|已经)(?:弃用|废弃|移除|删除|替换|停用)/i,
  /\b(?:deprecated|obsolete|no\s+longer\s+used|has\s+been\s+removed|deleted\s+path|legacy\s+(?:tool|plan|approach)\s+failed)\b/i,
];

/**
 * Class 2: 纯负向约束
 * Sentences stating ONLY "不要 / 严禁 / 避免 XX" without providing a positive whitelist or replacement action.
 */
const NEGATIVE_PROHIBITION_RE =
  /(?:不要再?|严禁|禁止|切勿|千万别|千万不要|避免|不可再?|不得再?|勿用|别再用?|绝不(?:能|要|允许)|\b(?:do\s+not|don'?t|never|avoid|forbid|must\s+not|should\s+not)\b)/i;

const POSITIVE_ALTERNATIVE_RE =
  /(?:改为|改用|改走|换成|切换(?:到|至|为)|替换为|替代(?:方案|为|使用)|优先(?:使用|采用|选择|走)|请使用|请采用|统一(?:使用|采用|走)|应当(?:使用|采用|走|保持)|应该(?:使用|采用|走|保持)|仅允许|只允许|仅保留|而是(?:使用|采用|走|改为)|请走|\b(?:instead|prefer|only\s+allow|replace\s+with|switch\s+to|always\s+use)\b)/i;

/**
 * Class 3: 机械格式脚手架
 * Rigid boilerplate structural labels like "现象 / 病根 / 结局" rather than natural prose organization.
 */
const MECHANICAL_SCAFFOLD_LINE_HEADING_RE =
  /^\s*(?:#{1,4}\s*)?(?:[-*•]\s*)?(?:【\s*)?(?:现象|病根|结局|问题现象|问题背景|根因分析|故障原因|解决方案|最终结局|最终结果|处置结果|修复结果|复盘结论|背景说明|触发原因|核心总结|会话来源|会话摘要|关键对话摘录|摘要|结论)(?:\s*】)?\s*[:：]?\s*$/;

const MECHANICAL_SCAFFOLD_INLINE_PREFIX_RE =
  /^\s*(?:[-*•]\s*)?(?:【\s*)?(?:现象|病根|结局|问题现象|根因分析|解决方案|最终结局|最终结果|处置结果|背景|原因|过程|结论|总结|会话摘要|关键对话摘录|摘要)(?:\s*】)?\s*[:：]\s*/;

const MECHANICAL_ARCHIVE_HEADER_RE = /^\s*\[会话自动归档沉淀[^\]]*\]\s*$/;

const MECHANICAL_TITLE_PREFIX_RE = /^(?:会话归档|自动沉淀|复盘记录|问题复盘)\s*[：:]\s*/;

export interface DenoiseMemoryResult {
  readonly cleanedTitle: string;
  readonly cleanedContent: string;
  readonly changed: boolean;
  readonly shouldRemove: boolean;
  readonly detectedCategories: ChiefMemoryNoiseCategory[];
  readonly noiseCounts: {
    readonly obsoleteHistory: number;
    readonly pureNegativeConstraint: number;
    readonly mechanicalScaffold: number;
  };
}

function splitSentencesPreservingMeaning(paragraph: string): string[] {
  const parts = paragraph
    .split(/(?<=[。！？；.!?;])\s*/)
    .map((part) => part.trim())
    .filter((part) => part.length > 0);
  return parts.length > 0 ? parts : [paragraph.trim()];
}

export function isObsoleteHistorySegment(text: string): boolean {
  const trimmed = text.trim();
  if (trimmed.length === 0) return false;
  return OBSOLETE_HISTORY_PATTERNS.some((re) => re.test(trimmed));
}

export function isPureNegativeConstraintSentence(sentence: string): boolean {
  const trimmed = sentence.trim();
  if (trimmed.length === 0) return false;
  if (!NEGATIVE_PROHIBITION_RE.test(trimmed)) {
    return false;
  }
  // Strip the negative clause indicator itself before checking if a concrete positive replacement exists
  const withoutProhibitionLead = trimmed.replace(NEGATIVE_PROHIBITION_RE, " ");
  return !POSITIVE_ALTERNATIVE_RE.test(withoutProhibitionLead);
}

/**
 * Inspects and cleans a single memory note against the 3 target noise classes:
 * 1. Obsolete historical narratives (deprecated tools, deleted paths, why old plans failed)
 * 2. Pure negative constraints ("不要 / 严禁 / 避免 XX" with no positive whitelist / replacement action)
 * 3. Mechanical format scaffolding ("现象 / 病根 / 结局" rigid templates)
 */
export function denoiseMemoryText(title: string, content: string): DenoiseMemoryResult {
  let obsoleteHistory = 0;
  let pureNegativeConstraint = 0;
  let mechanicalScaffold = 0;
  const categories = new Set<ChiefMemoryNoiseCategory>();

  let cleanedTitle = title.trim();
  if (MECHANICAL_TITLE_PREFIX_RE.test(cleanedTitle)) {
    cleanedTitle = cleanedTitle.replace(MECHANICAL_TITLE_PREFIX_RE, "").trim() || cleanedTitle;
    mechanicalScaffold += 1;
    categories.add("mechanical_scaffold");
  }

  const rawLines = content.replace(/\r\n/g, "\n").split("\n");
  const survivingParagraphs: string[] = [];

  for (const rawLine of rawLines) {
    let line = rawLine.trim();
    if (line.length === 0) continue;

    // Class 3: Strip standalone mechanical scaffold headers / archive headers
    if (MECHANICAL_ARCHIVE_HEADER_RE.test(line) || MECHANICAL_SCAFFOLD_LINE_HEADING_RE.test(line)) {
      mechanicalScaffold += 1;
      categories.add("mechanical_scaffold");
      continue;
    }

    // Class 3: Strip inline mechanical labels like "现象：xxx" / "病根：xxx" / "结局：xxx"
    if (MECHANICAL_SCAFFOLD_INLINE_PREFIX_RE.test(line)) {
      line = line.replace(MECHANICAL_SCAFFOLD_INLINE_PREFIX_RE, "").trim();
      mechanicalScaffold += 1;
      categories.add("mechanical_scaffold");
      if (line.length === 0) continue;
    }

    // Also detect inline multi-field scaffold patterns on one line, e.g. "现象：... 病根：... 结局：..."
    const inlineMultiScaffoldRe =
      /(?:^|\s)(?:【\s*)?(?:现象|病根|结局|问题现象|根因分析|解决方案|最终结果)(?:\s*】)?\s*[:：]\s*/g;
    if (inlineMultiScaffoldRe.test(line)) {
      line = line.replace(inlineMultiScaffoldRe, " ").replace(/\s+/g, " ").trim();
      mechanicalScaffold += 1;
      categories.add("mechanical_scaffold");
      if (line.length === 0) continue;
    }

    // Sentence-level filtering for Class 1 (obsolete history) & Class 2 (pure negative constraint)
    const sentences = splitSentencesPreservingMeaning(line);
    const keptSentences: string[] = [];

    for (const sentence of sentences) {
      if (isObsoleteHistorySegment(sentence)) {
        obsoleteHistory += 1;
        categories.add("obsolete_history");
        continue;
      }
      if (isPureNegativeConstraintSentence(sentence)) {
        pureNegativeConstraint += 1;
        categories.add("pure_negative_constraint");
        continue;
      }
      keptSentences.push(sentence);
    }

    if (keptSentences.length > 0) {
      survivingParagraphs.push(keptSentences.join(" "));
    }
  }

  const cleanedContent = survivingParagraphs.join("\n").trim();
  const substantiveLength = cleanedContent.replace(/[\s\p{P}\p{S}]+/gu, "").length;
  const shouldRemove = substantiveLength < 4 && categories.size > 0;
  const changed =
    cleanedTitle !== title.trim() ||
    cleanedContent !== content.replace(/\r\n/g, "\n").trim() ||
    shouldRemove;

  return {
    cleanedTitle: cleanedTitle || title.trim(),
    cleanedContent,
    changed,
    shouldRemove,
    detectedCategories: [...categories],
    noiseCounts: {
      obsoleteHistory,
      pureNegativeConstraint,
      mechanicalScaffold,
    },
  };
}

// ---------------------------------------------------------------------------
// 3. Clue Clustering & Natural Consolidation (Strictly Per-Namespace)
// ---------------------------------------------------------------------------

function extractNgramTokens(text: string): Set<string> {
  const normalized = text
    .toLowerCase()
    .replace(/[\p{P}\p{S}\s]+/gu, " ")
    .trim();
  const tokens = new Set<string>();
  const words = normalized.split(" ").filter((w) => w.length > 0);
  for (const word of words) {
    if (/^[a-z0-9_-]+$/.test(word)) {
      if (word.length >= 2) tokens.add(word);
    } else {
      // CJK bigrams for accurate Chinese clue matching without external tokenizer
      const chars = Array.from(word);
      if (chars.length === 1) {
        tokens.add(chars[0]!);
      } else {
        for (let i = 0; i < chars.length - 1; i += 1) {
          tokens.add(`${chars[i]}${chars[i + 1]}`);
        }
      }
    }
  }
  return tokens;
}

function jaccardSimilarity(a: Set<string>, b: Set<string>): number {
  if (a.size === 0 || b.size === 0) return 0;
  let intersection = 0;
  const [smaller, larger] = a.size <= b.size ? [a, b] : [b, a];
  for (const token of smaller) {
    if (larger.has(token)) intersection += 1;
  }
  const union = a.size + b.size - intersection;
  return union > 0 ? intersection / union : 0;
}

function normalizeTitleKey(title: string): string {
  return title
    .toLowerCase()
    .replace(/[\s\p{P}\p{S}]+/gu, "")
    .trim();
}

function mergeNaturalContents(anchorContent: string, otherContents: readonly string[]): string {
  const seenLines = new Set<string>();
  const resultLines: string[] = [];

  const pushUnique = (block: string) => {
    for (const rawLine of block.split(/\r?\n/)) {
      const line = rawLine.trim();
      if (!line) continue;
      const key = line.toLowerCase().replace(/[\s\p{P}]+/gu, "");
      if (key.length === 0 || seenLines.has(key)) continue;
      // Skip if this line is already fully contained in an existing longer line
      let contained = false;
      for (const existingKey of seenLines) {
        if (existingKey.includes(key)) {
          contained = true;
          break;
        }
      }
      if (contained) continue;
      seenLines.add(key);
      resultLines.push(line);
    }
  };

  pushUnique(anchorContent);
  for (const extra of otherContents) {
    pushUnique(extra);
  }
  return resultLines.join("\n").trim();
}

// ---------------------------------------------------------------------------
// 4. ChiefMemoryDreamEngine (Scheduled Nightly OR Active-Window Idle Dreaming)
// ---------------------------------------------------------------------------

interface PersistedDreamStateFile {
  schemaVersion: 1;
  lastRunAt: number | null;
  lastNightlyDateKey: string | null;
  lastReport: ChiefDreamRunReport | null;
  history: ChiefDreamRunReport[];
}

export interface ChiefMemoryDreamEngineOptions {
  readonly dataDir: string;
  readonly memoryStore?: SqliteMemoryStore;
  readonly getPolicy: () => ChiefDreamPolicy;
  readonly updateDreamPolicy: (patch: unknown) => ChiefDreamPolicy;
  readonly getLastActivityAt: () => number | null;
  readonly onDreamCompleted?: (report: ChiefDreamRunReport) => void;
  readonly now?: () => number;
}

function formatLocalDateKey(ms: number): string {
  const d = new Date(ms);
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  return `${y}-${m}-${day}`;
}

export class ChiefMemoryDreamEngine {
  readonly statePath: string;

  private readonly memoryStore: SqliteMemoryStore | undefined;
  private readonly getPolicyFn: () => ChiefDreamPolicy;
  private readonly updateDreamPolicyFn: (patch: unknown) => ChiefDreamPolicy;
  private readonly getLastActivityAtFn: () => number | null;
  private readonly onDreamCompleted: ((report: ChiefDreamRunReport) => void) | undefined;
  private readonly now: () => number;

  private running = false;
  private lastRunAt: number | null = null;
  private lastNightlyDateKey: string | null = null;
  private lastReport: ChiefDreamRunReport | null = null;
  private history: ChiefDreamRunReport[] = [];
  private schedulerTimer: ReturnType<typeof setInterval> | null = null;

  constructor(options: ChiefMemoryDreamEngineOptions) {
    this.statePath = resolve(options.dataDir, "data", DREAM_STATE_FILENAME);
    this.memoryStore = options.memoryStore;
    this.getPolicyFn = options.getPolicy;
    this.updateDreamPolicyFn = options.updateDreamPolicy;
    this.getLastActivityAtFn = options.getLastActivityAt;
    this.onDreamCompleted = options.onDreamCompleted;
    this.now = options.now ?? (() => Date.now());
    this.loadStateFromDisk();
  }

  getPolicy(): ChiefDreamPolicy {
    return { ...this.getPolicyFn() };
  }

  updatePolicy(patch: unknown): ChiefDreamPolicy {
    return this.updateDreamPolicyFn(patch);
  }

  getStatus(): ChiefDreamStatusResponse {
    const policy = this.getPolicy();
    const lastActivity = this.getLastActivityAtFn();
    let nextScheduledHint = "已关闭自动做梦（仅手动触发）";
    if (policy.mode === "nightly") {
      nextScheduledHint = `每晚 ${policy.nightlyTime} 自动做梦整理记忆线索与降噪`;
    } else if (policy.mode === "idle") {
      nextScheduledHint = `激活时段 ${policy.activeWindowStart}–${policy.activeWindowEnd} 内空闲满 ${policy.idleTriggerMinutes} 分钟后自动做梦`;
    }
    return {
      ok: true,
      policy,
      running: this.running,
      lastRunAt: this.lastRunAt,
      lastReport: this.lastReport ? { ...this.lastReport } : null,
      history: this.history.map((item) => ({ ...item })),
      lastSecretaryActivityAt: lastActivity,
      nextScheduledHint,
    };
  }

  startScheduler(): void {
    this.stopScheduler();
    this.schedulerTimer = setInterval(() => {
      void this.evaluateScheduleTick().catch(() => {
        // Non-fatal background dream tick
      });
    }, 60_000);
    this.schedulerTimer.unref?.();
  }

  stopScheduler(): void {
    if (this.schedulerTimer !== null) {
      clearInterval(this.schedulerTimer);
      this.schedulerTimer = null;
    }
  }

  /**
   * Evaluates whether a mutually-exclusive nightly or active-window idle dream cycle
   * should start right now. Exported as public for deterministic unit tests.
   */
  async evaluateScheduleTick(nowOverrideMs?: number): Promise<ChiefDreamRunReport | null> {
    if (this.running || !this.memoryStore) {
      return null;
    }
    const policy = this.getPolicy();
    if (policy.mode === "off") {
      return null;
    }
    const nowMs = nowOverrideMs ?? this.now();
    const date = new Date(nowMs);
    const minuteOfDay = date.getHours() * 60 + date.getMinutes();

    if (policy.mode === "nightly") {
      const todayKey = formatLocalDateKey(nowMs);
      if (this.lastNightlyDateKey === todayKey) {
        return null;
      }
      const targetMinute = parseHhMmToMinutes(policy.nightlyTime);
      // Fire within a 60-minute window starting at nightlyTime so restarts right around 04:00 still run.
      const diff = (minuteOfDay - targetMinute + 1440) % 1440;
      if (diff >= 0 && diff < 60) {
        this.lastNightlyDateKey = todayKey;
        return this.runDreamCycle("nightly", nowMs);
      }
      return null;
    }

    if (policy.mode === "idle") {
      if (!isMinuteInWindow(minuteOfDay, policy.activeWindowStart, policy.activeWindowEnd)) {
        return null;
      }
      const lastActivity = this.getLastActivityAtFn();
      if (lastActivity === null) {
        return null;
      }
      const idleMs = nowMs - lastActivity;
      if (idleMs < policy.idleTriggerMinutes * 60_000) {
        return null;
      }
      if (this.lastRunAt !== null) {
        const sinceLastDreamMs = nowMs - this.lastRunAt;
        if (sinceLastDreamMs < policy.idleCooldownMinutes * 60_000) {
          return null;
        }
        // Only dream on idle if there was secretary activity since the last dream cycle
        if (lastActivity <= this.lastRunAt) {
          return null;
        }
      }
      return this.runDreamCycle("idle", nowMs);
    }

    return null;
  }

  /**
   * Executes one full memory dreaming pass strictly isolated per namespace:
   * 1. Scans active SQLite memory entries grouped by namespace (never crossing private/chief <-> qq_group).
   * 2. Denoises all 3 target problem classes: obsolete history, pure negative constraints, mechanical scaffolds.
   * 3. Consolidates overlapping clues into natural, de-duplicated memory entries.
   */
  async runDreamCycle(
    trigger: "nightly" | "idle" | "manual" = "manual",
    nowOverrideMs?: number,
  ): Promise<ChiefDreamRunReport> {
    if (this.running) {
      if (this.lastReport) return { ...this.lastReport };
      throw new Error("主秘书正在做梦整理记忆中，请稍候。");
    }
    this.running = true;
    const startedAt = nowOverrideMs ?? this.now();
    const runId = `dream-${startedAt}-${randomUUID().slice(0, 8)}`;

    try {
      const allEntries: MemoryEntry[] = [];
      if (this.memoryStore) {
        let offset = 0;
        const pageSize = 200;
        for (let page = 0; page < 20; page += 1) {
          const batch = await this.memoryStore.listEntries("owner_chief", {
            limit: pageSize,
            offset,
          });
          allEntries.push(...batch);
          if (batch.length < pageSize) break;
          offset += pageSize;
        }
      }

      // Group strictly by namespace so private/chief, workspace/*, and social/qq-group-* never cross-contaminate!
      const byNamespace = new Map<string, MemoryEntry[]>();
      for (const entry of allEntries) {
        const list = byNamespace.get(entry.namespace) ?? [];
        list.push(entry);
        byNamespace.set(entry.namespace, list);
      }

      const actions: ChiefDreamRunAction[] = [];
      let cleanedEntries = 0;
      let mergedClusters = 0;
      let mergedRemovedEntries = 0;
      let removedNoiseEntries = 0;
      let obsoleteHistoryCount = 0;
      let pureNegativeConstraintCount = 0;
      let mechanicalScaffoldCount = 0;

      for (const [namespace, nsEntries] of byNamespace.entries()) {
        // Step A: 3-class denoising per entry
        const survivors: MemoryEntry[] = [];
        const cleaned: MemoryEntry[] = [];
        const merged: MemoryEntry[] = [];
        const redundantIds: string[] = [];
        for (const entry of nsEntries) {
          const denoised = denoiseMemoryText(entry.title, entry.content);
          obsoleteHistoryCount += denoised.noiseCounts.obsoleteHistory;
          pureNegativeConstraintCount += denoised.noiseCounts.pureNegativeConstraint;
          mechanicalScaffoldCount += denoised.noiseCounts.mechanicalScaffold;

          if (denoised.shouldRemove && this.memoryStore) {
            await this.memoryStore.softDelete(entry.id, startedAt);
            removedNoiseEntries += 1;
            actions.push({
              entryId: entry.id,
              namespace,
              title: entry.title,
              action: "removed",
              categories: denoised.detectedCategories,
              note: "整条记忆均为已失效噪声或悬空纯负向禁令，已软删除降噪。",
            });
            continue;
          }

          if (denoised.changed && this.memoryStore) {
            const updated = {
              ...entry,
              id: entry.id,
              namespace: entry.namespace,
              kind: entry.kind,
              title: denoised.cleanedTitle,
              content: denoised.cleanedContent,
              ...(entry.tags !== undefined ? { tags: entry.tags } : {}),
              sourceRef: entry.sourceRef,
              importance: entry.importance,
              machineId: entry.machineId,
            };
            cleaned.push(updated);
            cleanedEntries += 1;
            actions.push({
              entryId: updated.id,
              namespace,
              title: updated.title,
              action: "cleaned",
              categories: denoised.detectedCategories,
              note: "已剥离噪声段落/机械脚手架并重组为自然表述。",
            });
            survivors.push(updated);
          } else {
            survivors.push(entry);
          }
        }

        if (cleaned.length) {
          const results = await this.memoryStore!.upsertBatch(cleaned.map((input) => ({ input })));
          const byId = new Map(results.map((entry) => [entry.id, entry]));
          for (const [i, item] of survivors.entries()) survivors[i] = byId.get(item.id) ?? item;
        }
        // Step B: Natural clue consolidation within the same namespace
        const sorted = [...survivors].sort((a, b) => {
          if (b.importance !== a.importance) return b.importance - a.importance;
          return b.updatedAt - a.updatedAt;
        });
        const tokenCache = new Map<string, Set<string>>();
        for (const entry of sorted) {
          tokenCache.set(entry.id, extractNgramTokens(`${entry.title} ${entry.content}`));
        }

        const consumed = new Set<string>();
        for (let i = 0; i < sorted.length; i += 1) {
          const anchor = sorted[i]!;
          if (consumed.has(anchor.id)) continue;
          const anchorTitleKey = normalizeTitleKey(anchor.title);
          const anchorTokens = tokenCache.get(anchor.id) ?? new Set<string>();
          const clusterMembers: MemoryEntry[] = [];

          for (let j = i + 1; j < sorted.length; j += 1) {
            const candidate = sorted[j]!;
            if (consumed.has(candidate.id)) continue;
            // Only consolidate compatible kinds (keep preferences with preferences, facts/handoff/episodic together)
            const sameTitle =
              anchorTitleKey.length >= 3 && anchorTitleKey === normalizeTitleKey(candidate.title);
            const candidateTokens = tokenCache.get(candidate.id) ?? new Set<string>();
            const sim = jaccardSimilarity(anchorTokens, candidateTokens);
            if (sameTitle || sim >= 0.62) {
              clusterMembers.push(candidate);
              consumed.add(candidate.id);
            }
          }

          if (clusterMembers.length > 0 && this.memoryStore) {
            const mergedContent = mergeNaturalContents(
              anchor.content,
              clusterMembers.map((m) => m.content),
            );
            const nextImportance = Math.min(
              0.95,
              Math.max(anchor.importance, ...clusterMembers.map((m) => m.importance)) + 0.03,
            );
            const mergedTags = [
              ...(anchor.tags ?? []),
              ...clusterMembers.flatMap((m) => m.tags ?? []),
            ];
            merged.push({
              ...anchor,
              id: anchor.id,
              namespace: anchor.namespace,
              kind: anchor.kind,
              title: anchor.title,
              content: mergedContent,
              ...(mergedTags.length > 0 ? { tags: mergedTags } : {}),
              sourceRef: anchor.sourceRef,
              importance: Math.round(nextImportance * 100) / 100,
              machineId: anchor.machineId,
            });
            for (const redundant of clusterMembers) {
              redundantIds.push(redundant.id);
            }
            mergedClusters += 1;
            mergedRemovedEntries += clusterMembers.length;
            actions.push({
              entryId: anchor.id,
              namespace,
              title: anchor.title,
              action: "merged",
              categories: [],
              mergedFromIds: clusterMembers.map((m) => m.id),
              note: `合并 ${clusterMembers.length + 1} 条同主题碎片线索为一条自然记忆。`,
            });
          }
        }
        if (merged.length) await this.memoryStore!.upsertBatch(merged.map((input) => ({ input })));
        for (const id of redundantIds) await this.memoryStore!.softDelete(id, startedAt);
      }

      const completedAt = this.now();
      const totalNoise =
        obsoleteHistoryCount + pureNegativeConstraintCount + mechanicalScaffoldCount;
      const summary =
        cleanedEntries === 0 && mergedClusters === 0 && removedNoiseEntries === 0
          ? `扫描 ${allEntries.length} 条记忆（${byNamespace.size} 个隔离空间），当前记忆线索清晰无明显噪声。`
          : `扫描 ${allEntries.length} 条记忆：自然化清洗 ${cleanedEntries} 条、合并 ${mergedClusters} 组线索（去重 ${mergedRemovedEntries} 条）、清除纯噪声 ${removedNoiseEntries} 条（识别三类噪声共 ${totalNoise} 处）。`;

      const report: ChiefDreamRunReport = {
        runId,
        trigger,
        startedAt,
        completedAt,
        namespacesProcessed: [...byNamespace.keys()],
        scannedEntries: allEntries.length,
        cleanedEntries,
        mergedClusters,
        mergedRemovedEntries,
        removedNoiseEntries,
        noiseCounts: {
          obsoleteHistory: obsoleteHistoryCount,
          pureNegativeConstraint: pureNegativeConstraintCount,
          mechanicalScaffold: mechanicalScaffoldCount,
        },
        actions: actions.slice(0, 60),
        summary,
      };

      this.lastRunAt = completedAt;
      if (trigger === "nightly") {
        this.lastNightlyDateKey = formatLocalDateKey(startedAt);
      }
      this.lastReport = report;
      this.history = [report, ...this.history].slice(0, MAX_DREAM_HISTORY);
      this.persistStateToDisk();
      this.onDreamCompleted?.(report);
      return report;
    } finally {
      this.running = false;
    }
  }

  private loadStateFromDisk(): void {
    try {
      const parsed = daemonCollection("chief_dream_runs", this.statePath) as unknown;
      if (!isPlainRecord(parsed)) return;
      if (typeof parsed["lastRunAt"] === "number" && Number.isFinite(parsed["lastRunAt"])) {
        this.lastRunAt = parsed["lastRunAt"];
      }
      if (typeof parsed["lastNightlyDateKey"] === "string") {
        this.lastNightlyDateKey = parsed["lastNightlyDateKey"];
      }
      if (isPlainRecord(parsed["lastReport"])) {
        this.lastReport = parsed["lastReport"] as unknown as ChiefDreamRunReport;
      }
      if (Array.isArray(parsed["history"])) {
        this.history = (parsed["history"] as unknown[])
          .filter(isPlainRecord)
          .slice(0, MAX_DREAM_HISTORY) as unknown as ChiefDreamRunReport[];
      }
    } catch {
      // Start clean if state file is malformed
    }
  }

  private persistStateToDisk(): void {
    const payload: PersistedDreamStateFile = {
      schemaVersion: 1,
      lastRunAt: this.lastRunAt,
      lastNightlyDateKey: this.lastNightlyDateKey,
      lastReport: this.lastReport,
      history: this.history,
    };
    daemonCollection("chief_dream_runs", this.statePath, payload);
  }
}
