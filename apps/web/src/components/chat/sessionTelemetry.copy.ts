import { useLocale } from "gt-react";

import { getActiveLocale } from "../../i18n/messages";
import type { TurnCacheMissDiagnosis } from "./sessionTelemetry.logic";

export type SessionTelemetryLocale = "zh" | "en";

export interface SessionTelemetryCopy {
  readonly locale: SessionTelemetryLocale;
  readonly statsTitle: string;
  readonly modelCallDuration: string;
  readonly toolCallDuration: string;
  readonly avgTtft: string;
  readonly sessionTps: string;
  readonly latestRequest: string;
  readonly textAndThinkingOutput: string;
  readonly tokensTitle: string;
  readonly cacheHit: string;
  readonly uncachedInput: string;
  readonly cacheRead: string;
  readonly output: string;
  readonly aggregatedTaskTokens: string;
  readonly modelDistribution: string;
  readonly noModelSamples: string;
  readonly todayUsage: string;
  readonly monthUsage: string;
  readonly tokenUnit: string;
  readonly viewUsageStats: string;
  readonly contextWindowTitle: string;
  readonly contextBreakdownTitle: string;
  readonly contextSummarySystem: string;
  readonly contextSummaryConversation: string;
  readonly contextSummaryTools: string;
  readonly contextSummaryUnaccounted: string;
  readonly contextWaitingData: string;
  readonly contextEstimatedFootnote: string;
  readonly contextFullHistoryFootnote: string;
  readonly contextHealthHealthy: string;
  readonly contextHealthElevated: string;
  readonly contextHealthCritical: string;
  readonly contextHealthUnknown: string;
  readonly contextModeTreemap: string;
  readonly contextModeVial: string;
  readonly contextModeBar: string;
  readonly contextFilterAll: string;
  readonly contextItemsHeading: string;
  readonly contextFreeSpaceLabel: string;
  readonly contextAutoCompactLabel: string;
  readonly formatContextRemainingInline: (tokensText: string) => string;
  readonly formatContextWindowTurnsBadge: (
    activeWindowTurns: number | null,
    fullHistoryTurns: number | null,
    compactionCount: number,
  ) => string;
  readonly formatContextExpandItems: (totalCount: number) => string;
  readonly contextCollapseItems: string;
  readonly sampledModel: string;
  readonly primaryEntrypoint: string;
  readonly multipleModelsSampled: string;
  readonly statsTriggerAria: (tpsText: string) => string;
  readonly tokensTriggerAria: (summaryText: string) => string;
  readonly contextTriggerAria: (contextText: string) => string;
  readonly formatCacheHitInline: (rateText: string) => string;
  readonly formatContextInline: (percentText: string) => string;
  readonly formatRoundsStepsSamples: (rounds: number, steps: number, samples: number) => string;
  readonly formatSubagentsLabel: (count: number) => string;
  readonly formatModelCount: (count: number) => string;
  readonly formatContextHeadline: (usedPercent: number, remainingPercent: number) => string;
  readonly formatContextCompactionBadge: (compactionCount: number, rounds: number) => string;
  readonly formatContextCategoryLabel: (key: string, rawLabel: string) => string;
  readonly formatDuration: (ms: number | null | undefined) => string;
  readonly formatTtft: (ms: number | null | undefined) => string;
  readonly formatCacheMissDiagnosis: (diagnosis: TurnCacheMissDiagnosis) => string;
}

function formatZhDuration(ms: number | null | undefined): string {
  if (typeof ms !== "number" || !Number.isFinite(ms) || ms <= 0) return "—";
  if (ms < 1_000) return `${Math.round(ms)}毫秒`;
  if (ms < 60_000) {
    const secs = ms / 1_000;
    return `${secs.toFixed(1).replace(/\.0$/, "")}秒`;
  }
  const totalSeconds = Math.round(ms / 1_000);
  const hours = Math.floor(totalSeconds / 3_600);
  const minutes = Math.floor((totalSeconds % 3_600) / 60);
  const seconds = totalSeconds % 60;
  if (hours > 0) {
    return `${hours}小时${minutes}分${seconds}秒`;
  }
  return `${minutes}分${seconds}秒`;
}

function formatEnDuration(ms: number | null | undefined): string {
  if (typeof ms !== "number" || !Number.isFinite(ms) || ms <= 0) return "—";
  if (ms < 1_000) return `${Math.round(ms)}ms`;
  if (ms < 60_000) {
    const secs = ms / 1_000;
    return `${secs.toFixed(1).replace(/\.0$/, "")}s`;
  }
  const totalSeconds = Math.round(ms / 1_000);
  const hours = Math.floor(totalSeconds / 3_600);
  const minutes = Math.floor((totalSeconds % 3_600) / 60);
  const seconds = totalSeconds % 60;
  if (hours > 0) {
    return `${hours}h ${minutes}m ${seconds}s`;
  }
  return `${minutes}m ${seconds}s`;
}

function formatZhTtft(ms: number | null | undefined): string {
  if (typeof ms !== "number" || !Number.isFinite(ms) || ms < 0) return "—";
  if (ms < 1_000) return `${Math.round(ms)} ms`;
  return `${(ms / 1_000).toFixed(2)} 秒`;
}

function formatEnTtft(ms: number | null | undefined): string {
  if (typeof ms !== "number" || !Number.isFinite(ms) || ms < 0) return "—";
  if (ms < 1_000) return `${Math.round(ms)} ms`;
  return `${(ms / 1_000).toFixed(2)} s`;
}

const ZH_CONTEXT_CATEGORY_LABELS: Readonly<Record<string, string>> = {
  system: "系统提示词",
  system_prompt: "系统提示词",
  "system-prompt": "系统提示",
  "System Prompt": "系统提示",
  mcp: "MCP 工具",
  "Mcp Tools": "MCP 工具",
  MCP: "MCP 工具",
  subagents: "子智能体",
  Subagents: "子智能体",
  skills: "技能定义",
  Skills: "技能定义",
  plugins: "插件",
  Plugins: "插件",
  rules: "规则",
  Rules: "规则",
  tools: "工具调用与结果",
  Tools: "工具声明",
  "Tool Outputs": "工具输出",
  reasoning: "思考过程",
  Thinking: "思考过程",
  messages: "会话内容",
  "Chat Messages": "对话消息",
  Messages: "会话内容",
  cached_context: "缓存上下文",
  uncached_input: "新增输入",
  output: "模型输出",
  used: "已用上下文",
  memory: "记忆上下文",
  unaccounted: "未归类 / 系统与协议开销",
  Media: "图像媒体",
  Files: "引用文件",
  Other: "其他上下文",
  free: "剩余空间",
  Free: "剩余空间",
};

const EN_CONTEXT_CATEGORY_LABELS: Readonly<Record<string, string>> = {
  system: "System prompt",
  system_prompt: "System prompt",
  "system-prompt": "System prompt",
  mcp: "MCP tools",
  subagents: "Subagents",
  skills: "Skills",
  plugins: "Plugins",
  rules: "Rules",
  tools: "Tool calls & outputs",
  reasoning: "Reasoning",
  messages: "Messages",
  cached_context: "Cached context",
  uncached_input: "Uncached input",
  output: "Model output",
  used: "Used context",
  memory: "Memory context",
  unaccounted: "Unattributed / system & protocol",
  free: "Remaining",
};

function formatZhContextCategoryLabel(key: string, rawLabel: string): string {
  return (
    ZH_CONTEXT_CATEGORY_LABELS[rawLabel] ?? ZH_CONTEXT_CATEGORY_LABELS[key] ?? (rawLabel || "其他")
  );
}

function formatEnContextCategoryLabel(key: string, rawLabel: string): string {
  return EN_CONTEXT_CATEGORY_LABELS[key] ?? (rawLabel || "Other");
}

function formatZhCacheMissDiagnosis(diagnosis: TurnCacheMissDiagnosis): string {
  switch (diagnosis.kind) {
    case "initial_warmup":
      return "首轮建立缓存";
    case "model_or_tier_switched":
      return "本轮切换了模型或档位";
    case "ttl_expired":
      return `距上轮 ${diagnosis.gapMinutes ?? 10} 分钟（上游缓存已自然过期）`;
    case "ttl_possible_expiry":
      return `距上轮 ${diagnosis.gapMinutes ?? 5} 分钟（隐式缓存可能已过期）`;
    case "short_gap_miss":
      return "短间隔未命中（疑似前缀漂移）";
  }
}

function formatEnCacheMissDiagnosis(diagnosis: TurnCacheMissDiagnosis): string {
  switch (diagnosis.kind) {
    case "initial_warmup":
      return "Initial cache warm-up";
    case "model_or_tier_switched":
      return "Model or tier switched";
    case "ttl_expired":
      return `${diagnosis.gapMinutes ?? 10}m since last turn (cache TTL expired)`;
    case "ttl_possible_expiry":
      return `${diagnosis.gapMinutes ?? 5}m since last turn (implicit cache may have expired)`;
    case "short_gap_miss":
      return "Short-gap miss (possible prefix drift)";
  }
}

const ZH_COPY: SessionTelemetryCopy = {
  locale: "zh",
  statsTitle: "会话统计",
  modelCallDuration: "模型调用用时",
  toolCallDuration: "工具调用用时",
  avgTtft: "首 token 平均（TTFT）",
  sessionTps: "会话输出速率（TPS）",
  latestRequest: "最近一次请求",
  textAndThinkingOutput: "正文 / 思考输出",
  tokensTitle: "Token 用量",
  cacheHit: "缓存命中",
  uncachedInput: "未缓存输入",
  cacheRead: "缓存读取",
  output: "输出",
  aggregatedTaskTokens: "任务总 Token（聚合）",
  modelDistribution: "多模型分布",
  noModelSamples: "当前会话暂无模型采样",
  todayUsage: "今日用量",
  monthUsage: "本月用量",
  tokenUnit: "Token",
  viewUsageStats: "查看用量统计",
  contextWindowTitle: "上下文窗口",
  contextBreakdownTitle: "上下文拆解",
  contextSummarySystem: "系统",
  contextSummaryConversation: "对话",
  contextSummaryTools: "工具",
  contextSummaryUnaccounted: "未归类",
  contextWaitingData: "等待会话上下文数据…",
  contextEstimatedFootnote: "拆解按当前活跃上下文内容估算",
  contextFullHistoryFootnote: "已基于完整会话历史与未裁剪负载汇总",
  contextHealthHealthy: "健康",
  contextHealthElevated: "偏高",
  contextHealthCritical: "临界",
  contextHealthUnknown: "待测量",
  contextModeTreemap: "树图",
  contextModeVial: "试管",
  contextModeBar: "极简",
  contextFilterAll: "全部",
  contextItemsHeading: "上下文明细",
  contextFreeSpaceLabel: "剩余空间",
  contextAutoCompactLabel: "自动压缩线",
  formatContextRemainingInline: (tokensText) => `剩余 ${tokensText}`,
  formatContextWindowTurnsBadge: (activeWindowTurns, fullHistoryTurns, compactionCount) => {
    const parts: string[] = [];
    if (activeWindowTurns !== null && activeWindowTurns > 0) {
      parts.push(`当前窗口 ${activeWindowTurns} 轮`);
    }
    if (compactionCount > 0) {
      parts.push(`已压缩 ${compactionCount} 次`);
    }
    if (
      fullHistoryTurns !== null &&
      activeWindowTurns !== null &&
      fullHistoryTurns > activeWindowTurns
    ) {
      parts.push(`共 ${fullHistoryTurns} 轮`);
    }
    return parts.join(" · ");
  },
  formatContextExpandItems: (totalCount) => `展开全部 ${totalCount} 项`,
  contextCollapseItems: "收起明细",
  sampledModel: "采样模型",
  primaryEntrypoint: "主控入口",
  multipleModelsSampled: "当前会话采样了多个模型",
  statsTriggerAria: (tpsText) => `会话统计（${tpsText}）`,
  tokensTriggerAria: (summaryText) => `Token 用量（${summaryText}）`,
  contextTriggerAria: (contextText) => `上下文窗口（${contextText}）`,
  formatCacheHitInline: (rateText) => `缓存命中 ${rateText}`,
  formatContextInline: (percentText) => `上下文 ${percentText}`,
  formatRoundsStepsSamples: (rounds, steps, samples) =>
    `${rounds}轮 ${steps}步 · ${samples} 次采样`,
  formatSubagentsLabel: (count) => `子代理（${count} 个）`,
  formatModelCount: (count) => `${count} 个模型`,
  formatContextHeadline: (usedPercent, remainingPercent) =>
    `${usedPercent}% 已用（剩余 ${remainingPercent}%）`,
  formatContextCompactionBadge: (compactionCount, rounds) =>
    compactionCount > 0 ? `已压缩 ${compactionCount} 次` : rounds > 0 ? `${rounds} 轮` : "未压缩",
  formatContextCategoryLabel: formatZhContextCategoryLabel,
  formatDuration: formatZhDuration,
  formatTtft: formatZhTtft,
  formatCacheMissDiagnosis: formatZhCacheMissDiagnosis,
};

const EN_COPY: SessionTelemetryCopy = {
  locale: "en",
  statsTitle: "Session stats",
  modelCallDuration: "Model call time",
  toolCallDuration: "Tool call time",
  avgTtft: "Avg first token (TTFT)",
  sessionTps: "Session output rate (TPS)",
  latestRequest: "Latest request",
  textAndThinkingOutput: "Text / thinking output",
  tokensTitle: "Token usage",
  cacheHit: "Cache hit",
  uncachedInput: "Uncached input",
  cacheRead: "Cache read",
  output: "Output",
  aggregatedTaskTokens: "Task total tokens (agg.)",
  modelDistribution: "Model distribution",
  noModelSamples: "No model samples in this session yet",
  todayUsage: "Today",
  monthUsage: "This month",
  tokenUnit: "Token",
  viewUsageStats: "View usage statistics",
  contextWindowTitle: "Context window",
  contextBreakdownTitle: "Context breakdown",
  contextSummarySystem: "System",
  contextSummaryConversation: "Chat",
  contextSummaryTools: "Tools",
  contextSummaryUnaccounted: "Unattributed",
  contextWaitingData: "Waiting for context data…",
  contextEstimatedFootnote: "Breakdown estimated from active transcript",
  contextFullHistoryFootnote: "Aggregated from full thread history & unstripped payloads",
  contextHealthHealthy: "Healthy",
  contextHealthElevated: "Elevated",
  contextHealthCritical: "Critical",
  contextHealthUnknown: "Pending",
  contextModeTreemap: "Treemap",
  contextModeVial: "Vial",
  contextModeBar: "Bar",
  contextFilterAll: "All",
  contextItemsHeading: "Breakdown items",
  contextFreeSpaceLabel: "Remaining",
  contextAutoCompactLabel: "Auto-compact",
  formatContextRemainingInline: (tokensText) => `${tokensText} left`,
  formatContextWindowTurnsBadge: (activeWindowTurns, fullHistoryTurns, compactionCount) => {
    const parts: string[] = [];
    if (activeWindowTurns !== null && activeWindowTurns > 0) {
      parts.push(`${activeWindowTurns} ${activeWindowTurns === 1 ? "turn" : "turns"} in window`);
    }
    if (compactionCount > 0) {
      parts.push(`Compacted ${compactionCount}×`);
    }
    if (
      fullHistoryTurns !== null &&
      activeWindowTurns !== null &&
      fullHistoryTurns > activeWindowTurns
    ) {
      parts.push(`${fullHistoryTurns} total`);
    }
    return parts.join(" · ");
  },
  formatContextExpandItems: (totalCount) => `Show all ${totalCount} items`,
  contextCollapseItems: "Show fewer",
  sampledModel: "Sampled model",
  primaryEntrypoint: "Primary entrypoint",
  multipleModelsSampled: "Multiple models sampled in this session",
  statsTriggerAria: (tpsText) => `Session stats (${tpsText})`,
  tokensTriggerAria: (summaryText) => `Token usage (${summaryText})`,
  contextTriggerAria: (contextText) => `Context window (${contextText})`,
  formatCacheHitInline: (rateText) => `Cache hit ${rateText}`,
  formatContextInline: (percentText) => `Context ${percentText}`,
  formatRoundsStepsSamples: (rounds, steps, samples) =>
    `${rounds} ${rounds === 1 ? "turn" : "turns"} ${steps} ${steps === 1 ? "step" : "steps"} · ${samples} ${samples === 1 ? "sample" : "samples"}`,
  formatSubagentsLabel: (count) => `Subagents (${count})`,
  formatModelCount: (count) => `${count} ${count === 1 ? "model" : "models"}`,
  formatContextHeadline: (usedPercent, remainingPercent) =>
    `${usedPercent}% used (${remainingPercent}% left)`,
  formatContextCompactionBadge: (compactionCount, rounds) =>
    compactionCount > 0
      ? `Compacted ${compactionCount}×`
      : rounds > 0
        ? `${rounds} ${rounds === 1 ? "turn" : "turns"}`
        : "Not compacted",
  formatContextCategoryLabel: formatEnContextCategoryLabel,
  formatDuration: formatEnDuration,
  formatTtft: formatEnTtft,
  formatCacheMissDiagnosis: formatEnCacheMissDiagnosis,
};

export function resolveSessionTelemetryLocale(locale?: string | null): SessionTelemetryLocale {
  const normalized = (locale ?? getActiveLocale() ?? "en").toLowerCase();
  return normalized.startsWith("zh") ? "zh" : "en";
}

export function getSessionTelemetryCopy(locale?: string | null): SessionTelemetryCopy {
  return resolveSessionTelemetryLocale(locale) === "zh" ? ZH_COPY : EN_COPY;
}

export function useSessionTelemetryCopy(): SessionTelemetryCopy {
  const locale = useLocale();
  return getSessionTelemetryCopy(locale);
}
