import type {
  UsageCategoryCost,
  UsageCostSource,
  UsageModelPriceOverride,
  UsageTokenTotals,
} from "@prismux/core-contracts";

import type { UsageRecord, UsageSpeed } from "@prismux/provider-core/server/usage";
import {
  ANTIGRAVITY_MODEL_IDS,
  antigravityRateModel,
} from "../provider/Drivers/antigravityModelCatalog.ts";

export interface TokenRates {
  readonly inputCostPerToken: number;
  readonly outputCostPerToken: number;
  readonly cacheReadCostPerToken: number;
  readonly cacheCreationCostPerToken: number;
  /** Cache writes with a 1-hour TTL; the 5-minute rate when unpublished. */
  readonly cacheCreation1hCostPerToken: number;
}

interface SpeedRates extends TokenRates {
  readonly fast: TokenRates | null;
  readonly ultrafast: TokenRates | null;
}

/** A request whose prompt exceeds `thresholdTokens` bills every token at this tier. */
interface ContextTier {
  readonly thresholdTokens: number;
  readonly rate: SpeedRates;
}

/** Omits LiteLLM's flex and batches variants, which transcripts do not record. */
export interface ModelRate extends SpeedRates {
  /** Sorted by descending threshold. */
  readonly contextTiers: readonly ContextTier[];
  /** Optional off-peak token rates (e.g. DeepSeek V4 off-peak 50% discount); base rate is Peak. */
  readonly offPeak?: TokenRates | null;
  /** When true, unknown prompt lengths conservatively bill at the highest long-context tier. */
  readonly defaultLongContextWhenUnknown?: boolean;
}

export type RateTable = ReadonlyMap<string, ModelRate>;

export function createOverrideRateTable(
  overrides: Readonly<Record<string, UsageModelPriceOverride>>,
): RateTable {
  return new Map(
    Object.entries(overrides).map(([model, prices]) => {
      const cacheCreationCostPerToken =
        (prices.cacheWriteCostPerMillionTokens ?? prices.inputCostPerMillionTokens) / 1_000_000;
      return [
        model.trim(),
        {
          inputCostPerToken: prices.inputCostPerMillionTokens / 1_000_000,
          outputCostPerToken: prices.outputCostPerMillionTokens / 1_000_000,
          cacheReadCostPerToken:
            (prices.cacheReadCostPerMillionTokens ?? prices.inputCostPerMillionTokens) / 1_000_000,
          cacheCreationCostPerToken,
          cacheCreation1hCostPerToken: cacheCreationCostPerToken,
          fast: null,
          ultrafast: null,
          contextTiers: [],
        },
      ];
    }),
  );
}

type LiteLlmEntry = Readonly<Record<string, unknown>>;

function finiteNumber(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

// Missing cache rates fall back to input pricing, and a missing 1-hour write rate to the 5-minute one.
function readTokenRates(
  entry: LiteLlmEntry,
  suffix: string,
  standard?: TokenRates,
  outputFallback?: number,
): TokenRates | null {
  const input = finiteNumber(entry[`input_cost_per_token${suffix}`]);
  const output = finiteNumber(entry[`output_cost_per_token${suffix}`]) ?? outputFallback ?? null;
  if (input === null || output === null) return null;
  const cacheRate = (
    name: string,
    field: "cacheReadCostPerToken" | "cacheCreationCostPerToken" | "cacheCreation1hCostPerToken",
    fallback = input,
  ) =>
    finiteNumber(entry[`${name}${suffix}`]) ??
    (standard !== undefined && standard.inputCostPerToken > 0
      ? (standard[field] / standard.inputCostPerToken) * input
      : fallback);
  const cacheCreationCostPerToken = cacheRate(
    "cache_creation_input_token_cost",
    "cacheCreationCostPerToken",
  );
  return {
    inputCostPerToken: input,
    outputCostPerToken: output,
    cacheReadCostPerToken: cacheRate("cache_read_input_token_cost", "cacheReadCostPerToken"),
    cacheCreationCostPerToken,
    cacheCreation1hCostPerToken: cacheRate(
      "cache_creation_input_token_cost_above_1hr",
      "cacheCreation1hCostPerToken",
      cacheCreationCostPerToken,
    ),
  };
}

function scaleTokenRates(rates: TokenRates, multiple: number): TokenRates {
  return {
    inputCostPerToken: rates.inputCostPerToken * multiple,
    outputCostPerToken: rates.outputCostPerToken * multiple,
    cacheReadCostPerToken: rates.cacheReadCostPerToken * multiple,
    cacheCreationCostPerToken: rates.cacheCreationCostPerToken * multiple,
    cacheCreation1hCostPerToken: rates.cacheCreation1hCostPerToken * multiple,
  };
}

function fastMultiplier(entry: LiteLlmEntry): number | null {
  const specific = entry["provider_specific_entry"];
  if (typeof specific !== "object" || specific === null) return null;
  const fast = finiteNumber((specific as Record<string, unknown>)["fast"]);
  return fast !== null && fast > 0 ? fast : null;
}

function readSpeedRates(entry: LiteLlmEntry, standard: TokenRates, suffix = ""): SpeedRates {
  const multiple = fastMultiplier(entry);
  return {
    ...standard,
    fast:
      multiple === null
        ? readTokenRates(entry, `${suffix}_priority`, standard)
        : scaleTokenRates(standard, multiple),
    ultrafast: readTokenRates(entry, `${suffix}_ultrafast`, standard),
  };
}

const CONTEXT_TIER_INPUT_KEY =
  /^input_cost_per_token_above_(\d{1,7})k_tokens(?:_priority|_ultrafast)?$/;

// Fields a tier omits fall back to base rates, so a priority-only tier still prices standard requests at base.
function readContextTiers(entry: LiteLlmEntry, base: TokenRates): ContextTier[] {
  const thresholds = new Set<string>();
  for (const key of Object.keys(entry)) {
    const match = CONTEXT_TIER_INPUT_KEY.exec(key);
    if (match !== null) thresholds.add(match[1]!);
  }
  return [...thresholds]
    .map((threshold) => {
      const suffix = `_above_${threshold}k_tokens`;
      const standard = readTokenRates(entry, suffix, base, base.outputCostPerToken) ?? base;
      return {
        thresholdTokens: Number(threshold) * 1_000,
        rate: readSpeedRates(entry, standard, suffix),
      };
    })
    .toSorted((a, b) => b.thresholdTokens - a.thresholdTokens);
}

// LiteLLM prefixes for the model makers' own APIs; their price beats a cloud's or reseller's for a bare name.
const FIRST_PARTY_PROVIDERS = new Set([
  "anthropic",
  "deepseek",
  "gemini",
  "meta",
  "mistral",
  "openai",
  "xai",
]);

/** Drops models missing input or output rates to avoid understating cost. */
export function parseRateTable(document: unknown): RateTable {
  const table = new Map<string, ModelRate>();
  if (typeof document !== "object" || document === null) return table;

  for (const [name, raw] of Object.entries(document as Record<string, unknown>)) {
    if (typeof raw !== "object" || raw === null) continue;
    const entry = raw as LiteLlmEntry;
    const standard = readTokenRates(entry, "");
    if (standard === null) continue;

    const key = normalizeRateKey(name);
    if (key.length === 0) continue;
    const offPeak = readTokenRates(entry, "_off_peak", standard);
    const defaultLongContextWhenUnknown = entry["default_long_context_when_unknown"] === true;
    table.set(key, {
      ...readSpeedRates(entry, standard),
      contextTiers: readContextTiers(entry, standard),
      ...(offPeak !== null ? { offPeak } : {}),
      ...(defaultLongContextWhenUnknown ? { defaultLongContextWhenUnknown: true } : {}),
    });
  }

  const aliasCandidates = new Map<string, { rate: ModelRate | null; firstParty: boolean }>();
  for (const [key, rate] of table) {
    const slash = key.indexOf("/");
    const alias = slash === -1 ? bedrockBaseModelName(key) : bareModelName(key);
    if (alias.length === 0 || alias === key || table.has(alias)) continue;
    const firstParty = slash !== -1 && FIRST_PARTY_PROVIDERS.has(key.slice(0, slash));
    const held = aliasCandidates.get(alias);
    if (held === undefined || (firstParty && !held.firstParty)) {
      aliasCandidates.set(alias, { rate, firstParty });
    } else if (held.rate !== null && firstParty === held.firstParty) {
      aliasCandidates.set(alias, { rate: mergeAliasRate(held.rate, rate), firstParty });
    }
  }
  for (const [alias, { rate }] of aliasCandidates) {
    if (rate !== null) table.set(alias, rate);
  }

  return table;
}

function sameTokenRates(a: TokenRates | null, b: TokenRates | null): boolean {
  if (a === null || b === null) return a === b;
  return (
    a.inputCostPerToken === b.inputCostPerToken &&
    a.outputCostPerToken === b.outputCostPerToken &&
    a.cacheReadCostPerToken === b.cacheReadCostPerToken &&
    a.cacheCreationCostPerToken === b.cacheCreationCostPerToken &&
    a.cacheCreation1hCostPerToken === b.cacheCreation1hCostPerToken
  );
}

// Resellers often omit speed and context tiers, so a missing tier fills from the other entry instead of conflicting.
function mergeSpeedRates(a: SpeedRates, b: SpeedRates): SpeedRates | null {
  const fast = a.fast ?? b.fast;
  const ultrafast = a.ultrafast ?? b.ultrafast;
  if (
    !sameTokenRates(a, b) ||
    !sameTokenRates(fast, b.fast ?? fast) ||
    !sameTokenRates(ultrafast, b.ultrafast ?? ultrafast)
  ) {
    return null;
  }
  return { ...a, fast, ultrafast };
}

function mergeContextTiers(
  a: readonly ContextTier[],
  b: readonly ContextTier[],
): readonly ContextTier[] | null {
  if (a.length === 0) return b;
  if (b.length === 0) return a;
  if (a.length !== b.length) return null;
  const merged: ContextTier[] = [];
  for (const [index, tier] of a.entries()) {
    const other = b[index]!;
    const rate = mergeSpeedRates(tier.rate, other.rate);
    if (tier.thresholdTokens !== other.thresholdTokens || rate === null) return null;
    merged.push({ thresholdTokens: tier.thresholdTokens, rate });
  }
  return merged;
}

function mergeAliasRate(a: ModelRate, b: ModelRate): ModelRate | null {
  const speeds = mergeSpeedRates(a, b);
  const contextTiers = mergeContextTiers(a.contextTiers, b.contextTiers);
  if (speeds === null || contextTiers === null) return null;
  const offPeak = a.offPeak ?? b.offPeak ?? null;
  if (!sameTokenRates(offPeak, b.offPeak ?? offPeak)) return null;
  const defaultLongContextWhenUnknown =
    a.defaultLongContextWhenUnknown === true || b.defaultLongContextWhenUnknown === true;
  return {
    ...speeds,
    contextTiers,
    ...(offPeak !== null ? { offPeak } : {}),
    ...(defaultLongContextWhenUnknown ? { defaultLongContextWhenUnknown: true } : {}),
  };
}

/**
 * Merges a live/cached LiteLLM rate table on top of the bundled official benchmark table,
 * preserving bundled long-context / DeepSeek peak-vs-off-peak metadata when live LiteLLM
 * omits those fields for the same base rate.
 */
export function mergeRateTables(base: RateTable, incoming: RateTable): RateTable {
  const merged = new Map<string, ModelRate>(base);
  for (const [key, next] of incoming) {
    const prev = merged.get(key);
    if (prev === undefined) {
      merged.set(key, next);
      continue;
    }
    const sameBase =
      Math.abs(next.inputCostPerToken - prev.inputCostPerToken) <= 1e-12 &&
      Math.abs(next.outputCostPerToken - prev.outputCostPerToken) <= 1e-12;
    const preserveOffPeak = sameBase && next.offPeak == null ? prev.offPeak : next.offPeak;
    const contextTiers =
      next.contextTiers.length > 0 ? next.contextTiers : sameBase ? prev.contextTiers : [];
    const defaultLongContextWhenUnknown =
      next.defaultLongContextWhenUnknown === true ||
      (sameBase && prev.defaultLongContextWhenUnknown === true && contextTiers.length > 0);
    merged.set(key, {
      ...next,
      contextTiers,
      ...(preserveOffPeak != null ? { offPeak: preserveOffPeak } : {}),
      ...(defaultLongContextWhenUnknown ? { defaultLongContextWhenUnknown: true } : {}),
    });
  }
  return merged;
}

/**
 * DeepSeek V4 official Peak vs Off-Peak schedule (UTC):
 * - Peak: Monday–Friday, 01:00–04:00 UTC and 06:00–10:00 UTC (Beijing 09:00–12:00 & 14:00–18:00).
 * - Off-Peak: all other UTC hours + Saturday/Sunday (50% discount).
 * When the request timestamp cannot be determined, defaults conservatively to Peak.
 */
export function isDeepSeekPeakUtc(timestampMs: number | null | undefined): boolean {
  if (typeof timestampMs !== "number" || !Number.isFinite(timestampMs) || timestampMs <= 0) {
    return true;
  }
  const totalSeconds = Math.floor(timestampMs / 1_000);
  const totalDays = Math.floor(totalSeconds / 86_400);
  // 1970-01-01 was Thursday (4 where 0 = Sunday .. 6 = Saturday)
  const day = (((totalDays + 4) % 7) + 7) % 7;
  if (day === 0 || day === 6) return false;
  const secondsOfDay = ((totalSeconds % 86_400) + 86_400) % 86_400;
  const hour = Math.floor(secondsOfDay / 3_600);
  return (hour >= 1 && hour < 4) || (hour >= 6 && hour < 10);
}

function promptTokens(totals: UsageTokenTotals): number {
  return totals.uncachedInputTokens + totals.cachedInputTokens + totals.cacheCreationTokens;
}

// A tier without the requested speed keeps the base tier's rate for that speed.
function ratesAt(
  rate: ModelRate,
  speed: UsageSpeed,
  totals: UsageTokenTotals,
  timestampMs?: number,
  contextLengthUnknown?: boolean,
): TokenRates {
  if (rate.offPeak != null && !isDeepSeekPeakUtc(timestampMs)) {
    return rate.offPeak;
  }
  const prompt = promptTokens(totals);
  const promptUnavailable =
    contextLengthUnknown === true || (prompt === 0 && totals.outputTokens > 0);
  const tiers = rate.contextTiers;
  let tier: SpeedRates | undefined;
  if (tiers.length > 0) {
    if (promptUnavailable && rate.defaultLongContextWhenUnknown === true) {
      tier = tiers[0]?.rate;
    } else {
      for (let i = 0; i < tiers.length; i += 1) {
        const candidate = tiers[i]!;
        if (prompt > candidate.thresholdTokens) {
          tier = candidate.rate;
          break;
        }
      }
    }
  }
  if (speed === "standard") return tier ?? rate;
  return tier?.[speed] ?? rate[speed] ?? tier ?? rate;
}

function normalizeRateKey(model: string): string {
  return model.trim().toLowerCase();
}

function bareModelName(key: string): string {
  const slash = key.lastIndexOf("/");
  return slash === -1 ? key : key.slice(slash + 1);
}

// Only Bedrock's base ID gives a bare alias; its regional (us., eu.) and GovCloud IDs carry markups.
function bedrockBaseModelName(key: string): string {
  return key.startsWith("anthropic.") ? key.slice("anthropic.".length) : key;
}

// Price Claude's bracketed context variants at the base tier, the only name the rate table knows.
function stripVariantSuffix(key: string): string {
  const bracket = key.indexOf("[");
  return bracket === -1 ? key : key.slice(0, bracket);
}

// Synthetic messages are unbilled; bare family names are generation-ambiguous and remain unpriced.
const UNPRICEABLE_MODELS = new Set([
  "<synthetic>",
  "synthetic",
  "opus",
  "sonnet",
  "haiku",
  "fable",
]);

// Immutable tables permit caching rates across twice-per-record pricing lookups;
// bounded per table so long-running servers never leak memory on unbounded dynamic model IDs.
const MAX_RESOLVED_RATES_PER_TABLE = 2_048;
const resolvedRates = new WeakMap<RateTable, Map<string, ModelRate | null>>();
let lastLookupTable: RateTable | undefined;
let lastLookupCache: Map<string, ModelRate | null> | undefined;

export function lookupRate(table: RateTable, model: string): ModelRate | null {
  let resolved: Map<string, ModelRate | null> | undefined;
  if (table === lastLookupTable) {
    resolved = lastLookupCache;
  } else {
    resolved = resolvedRates.get(table);
    if (resolved === undefined) {
      resolved = new Map();
      resolvedRates.set(table, resolved);
    }
    lastLookupTable = table;
    lastLookupCache = resolved;
  }
  let rate = resolved!.get(model);
  if (rate === undefined) {
    rate = resolveRate(table, model);
    if (resolved!.size >= MAX_RESOLVED_RATES_PER_TABLE) {
      const oldestKey = resolved!.keys().next().value;
      if (oldestKey !== undefined) {
        resolved!.delete(oldestKey);
      }
    }
    resolved!.set(model, rate);
  }
  return rate;
}

/** A priceable model the table has no rate for; a newer table may list it. */
export function isUnlistedModel(table: RateTable, model: string): boolean {
  const bareName = bareModelName(stripVariantSuffix(normalizeRateKey(model)));
  return (
    bareName.length > 0 && !UNPRICEABLE_MODELS.has(bareName) && lookupRate(table, model) === null
  );
}

// Cloud/reseller prefixes that must NOT be stripped on direct `lookupRate` so marked-up
// cloud/reseller keys (e.g. `other/claude-fable-5`, `deepinfra/...`, `anthropic/...`,
// `bedrock/...`) never silently fall back to first-party base prices.
const PROTECTED_VENDOR_OR_RESELLER_PREFIXES = new Set([
  "other",
  "vendor",
  "reseller",
  "anthropic",
  "openai",
  "google",
  "gemini",
  "vertex",
  "vertex_ai",
  "bedrock",
  "azure",
  "azure_ai",
  "deepinfra",
  "together",
  "together_ai",
  "fireworks",
  "fireworks_ai",
  "groq",
  "openrouter",
  "perplexity",
  "mistral",
  "cohere",
  "xai",
  "deepseek",
  "kyma",
  "provider-a",
  "provider-b",
  "provider-c",
]);

const TRAILING_EFFORT_OR_CHANNEL_SUFFIX =
  /(?:-(?:extra-high|extra-low|xhigh|high|medium|med|low|minimal|none|tiered|control|thinking|reasoning|agent|orchestrator|trial|preview|latest|exp|experimental|online|search|beta|alpha|free|paid|v\d+(?:\.\d+)?|\d{8}|\d{4}-\d{2}-\d{2}|(?:0[1-9]|1[0-2])(?:0[1-9]|[12]\d|3[01])))$/;

function stripDisplayAnnotations(raw: string): string {
  // Strip Chinese / relay group suffixes like `GLM5.4-Max · 付费组`, `GPT-5 (免费)`, `model | 通道A`, `:free`, `@latest`.
  return raw
    .replace(/\s*[·•|｜]\s*.*$/u, "")
    .replace(/\s*[（(][^()（）]*[)）]\s*$/u, "")
    .replace(/:(?:free|beta|exacto|nitro|extended|thinking|floor|online)$/i, "")
    .replace(/@(?:latest|default|\d{6,8})$/i, "")
    .trim();
}

function normalizeWeirdBareModel(raw: string): ReadonlyArray<string> {
  const candidates: Array<string> = [];
  const add = (value: string) => {
    const trimmed = value.trim().toLowerCase().replace(/-+/g, "-").replace(/^-|-$/g, "");
    if (trimmed.length > 0 && !candidates.includes(trimmed)) {
      candidates.push(trimmed);
    }
  };

  let cleaned = stripDisplayAnnotations(raw);
  const slashIndex = cleaned.indexOf("/");
  if (slashIndex !== -1) {
    const firstPrefix = cleaned.slice(0, slashIndex).trim().toLowerCase();
    if (PROTECTED_VENDOR_OR_RESELLER_PREFIXES.has(firstPrefix)) {
      return [];
    }
    // Custom multi-segment relay/gateway paths (e.g. `dragonapi/gpt-promax/gpt-6.2-astra`,
    // `dragon-api-max/claude-fable-5-2[1m]`): peel segments left-to-right and also normalize
    // the leaf model slug.
    const segments = cleaned
      .split("/")
      .map((part) => part.trim())
      .filter((part) => part.length > 0);
    for (let start = 1; start < segments.length; start += 1) {
      const sliced = stripVariantSuffix(segments.slice(start).join("/"));
      if (sliced.length > 0 && !candidates.includes(sliced.toLowerCase())) {
        candidates.push(sliced.toLowerCase());
      }
    }
    cleaned = stripVariantSuffix(segments.at(-1) ?? "");
  } else {
    cleaned = stripVariantSuffix(cleaned);
  }
  if (cleaned.length === 0) return [];

  // Map Antigravity numeric IDs (e.g. `antigravity-model-1535` -> `gemini-4-neon`,
  // `antigravity-model-1525/1526/1528` -> `gemini-4-hydrogen`) from the shared catalog SSOT.
  const agyMatch = /^antigravity-model-(\d+)$/i.exec(cleaned);
  if (agyMatch?.[1]) {
    const numericId = Number.parseInt(agyMatch[1], 10);
    const mapped = ANTIGRAVITY_MODEL_IDS[numericId];
    if (mapped) {
      add(antigravityRateModel(mapped));
      add(mapped);
    }
    return candidates;
  }

  // Normalize spaces & underscores to hyphens (`GPT 6.2 Astra` -> `gpt-6.2-astra`).
  const hyphenated = cleaned
    .replace(/[\s_]+/g, "-")
    .replace(/-+/g, "-")
    .replace(/^-|-$/g, "");
  add(hyphenated);

  // Antigravity orchestrator & trial alias resolution (`gemini-pro-orchestrator` -> `gemini-4-carbon`, etc.)
  if (hyphenated.startsWith("gemini-")) {
    add(antigravityRateModel(hyphenated));
  }

  // Tencent Hunyuan 4 shorthand & display-name normalization (`hy4`, `hy4-f`, `Hunyuan4-Flash`)
  if (/^(?:hy4|hunyuan-?4)(?:$|[-_])/i.test(hyphenated)) {
    if (/(?:flash|-f)$/i.test(hyphenated)) {
      add("hunyuan-4-flash");
    }
    add("hunyuan-4");
    add("tencent/hy4");
  }

  // Insert hyphen between known model family word and version digits (`GLM5.4-Max` -> `glm-5.4-max`).
  const familySplit = hyphenated.replace(
    /^(gpt|glm|claude|gemini|deepseek|qwen|kimi|minimax|grok|llama|doubao|mistral|ministral|stepaudio|step|hunyuan)(?=\d|v\d|k\d|m\d)/i,
    "$1-",
  );
  add(familySplit);
  // Also preserve no-hyphen Qwen style (`qwen-3.7-plus` <-> `qwen3.7-plus`, `qwen-4-max` <-> `qwen4-max`).
  const qwenJoined = familySplit.replace(/^qwen-(\d)/i, "qwen$1");
  add(qwenJoined);

  // Normalize Claude version-first ordering (`claude-5-5-opus` / `claude-4.5-sonnet` -> `claude-opus-5-5`).
  const claudeSeedCount = candidates.length;
  for (let i = 0; i < claudeSeedCount; i += 1) {
    const seed = candidates[i]!;
    const claudeReordered = seed.replace(
      /^claude-(\d+(?:[.-]\d+)?)-(opus|sonnet|haiku|fable|mythos)(.*)$/i,
      (_m, ver: string, tier: string, rest: string) =>
        `claude-${tier}-${ver.replaceAll(".", "-")}${rest}`,
    );
    add(claudeReordered);
  }

  // Expand dot <-> hyphen version variants + iteratively strip multi-part effort/tier/date suffixes.
  const queue = [...candidates];
  for (let i = 0; i < queue.length; i += 1) {
    const current = queue[i]!;
    // Strip trailing effort/tier/date suffixes one layer at a time (e.g. `-tiered-high` -> `-tiered` -> base)
    let stripped = current;
    for (let step = 0; step < 5; step += 1) {
      const next = stripped.replace(TRAILING_EFFORT_OR_CHANNEL_SUFFIX, "");
      if (next === stripped || next.length === 0) break;
      stripped = next;
      if (!candidates.includes(stripped)) {
        candidates.push(stripped);
        queue.push(stripped);
      }
    }
    // Dot <-> hyphen numeric version toggle (`claude-opus-5.5` <-> `claude-opus-5-5`, `gpt-6-2-astra` <-> `gpt-6.2-astra`)
    const dotted = current.replace(/(\d)-(\d)/g, "$1.$2");
    if (dotted !== current && !candidates.includes(dotted)) {
      candidates.push(dotted);
      queue.push(dotted);
    }
    const dashed = current.replace(/(\d)\.(\d)/g, "$1-$2");
    if (dashed !== current && !candidates.includes(dashed)) {
      candidates.push(dashed);
      queue.push(dashed);
    }
  }

  // Soft family-tier fallback when a sub-qualifier (e.g. `-max`, `-pro`, `-codex`) isn't individually listed.
  const qualifierSeedCount = candidates.length;
  for (let i = 0; i < qualifierSeedCount; i += 1) {
    const candidate = candidates[i]!;
    const trimmedQualifier = candidate.replace(/-(?:max|pro|plus|codex|chat|instruct)$/i, "");
    if (trimmedQualifier !== candidate && /\d/.test(trimmedQualifier)) {
      add(trimmedQualifier);
    }
  }

  return candidates;
}

function resolveRate(table: RateTable, model: string): ModelRate | null {
  const key = stripVariantSuffix(normalizeRateKey(model));
  const bareName = bareModelName(key);
  if (bareName.length === 0 || UNPRICEABLE_MODELS.has(bareName)) return null;
  const exact = table.get(key);
  if (exact !== undefined) return exact;

  for (const candidate of normalizeWeirdBareModel(key)) {
    if (UNPRICEABLE_MODELS.has(candidate)) continue;
    const hit = table.get(candidate);
    if (hit !== undefined) return hit;
  }
  return null;
}

export type PricedRecord = Pick<
  UsageRecord,
  "model" | "rateModel" | "totals" | "cacheCreation1hTokens" | "speed" | "reportedCostUsd"
> & {
  /** Optional UTC epoch ms of the request (used for DeepSeek Peak vs Off-Peak pricing; defaults to Peak when omitted). */
  readonly timestampMs?: number;
  /** Optional flag marking that per-request prompt length could not be determined (defaults GPT to long-context tier). */
  readonly contextLengthUnknown?: boolean;
  /** Optional provider catalog display name used as secondary fallback for virtual relay slugs (e.g. `group/glm` -> `GLM5.4-Max · 付费组`). */
  readonly catalogDisplayName?: string;
};

function recordRate(
  table: RateTable,
  record: PricedRecord,
  fallbackCatalogDisplayName?: string,
): ModelRate | null {
  const rate = record.rateModel === undefined ? null : lookupRate(table, record.rateModel);
  if (rate !== null) return rate;
  const direct = lookupRate(table, record.model);
  if (direct !== null) return direct;
  const catalogDisplayName = record.catalogDisplayName ?? fallbackCatalogDisplayName;
  if (catalogDisplayName !== undefined && catalogDisplayName.trim().length > 0) {
    return lookupRate(table, catalogDisplayName);
  }
  return null;
}

export interface PricedUsage {
  readonly costUsd: number;
  readonly costSource: UsageCostSource;
  readonly categoryCostUsd: UsageCategoryCost | null;
  readonly speedPremiumUsd: number;
}

export interface PricedUsageWithSavings extends PricedUsage {
  readonly cacheSavingsUsd: number;
}

export interface MutablePricingOutput {
  costUsd: number;
  costSource: UsageCostSource;
  hasCategoryCost: boolean;
  inputCost: number;
  cacheReadCost: number;
  cacheWriteCost: number;
  outputCost: number;
  speedPremiumUsd: number;
  cacheSavingsUsd: number;
}

/** Zero-allocation pricing kernel for hot aggregators; writes directly into `out`. */
export function priceUsageInto(
  table: RateTable,
  record: PricedRecord,
  out: MutablePricingOutput,
  overrides?: RateTable,
  fallbackCatalogDisplayName?: string,
): void {
  const { model, totals, reportedCostUsd } = record;
  const override =
    overrides === undefined || overrides.size === 0 ? undefined : overrides.get(model.trim());
  const reported =
    override === undefined && reportedCostUsd !== null && Number.isFinite(reportedCostUsd)
      ? reportedCostUsd
      : null;
  const rate = override ?? recordRate(table, record, fallbackCatalogDisplayName);
  if (rate === null) {
    out.costUsd = reported ?? 0;
    out.costSource = reported === null ? "unpriced" : "providerReported";
    out.hasCategoryCost = false;
    out.speedPremiumUsd = 0;
    out.cacheSavingsUsd = 0;
    return;
  }

  const rates = ratesAt(
    rate,
    record.speed,
    totals,
    record.timestampMs,
    record.contextLengthUnknown,
  );
  const savings =
    totals.cachedInputTokens * (rates.inputCostPerToken - rates.cacheReadCostPerToken);
  const oneHour = Math.min(record.cacheCreation1hTokens ?? 0, totals.cacheCreationTokens);
  const inputCost = totals.uncachedInputTokens * rates.inputCostPerToken;
  const cacheReadCost = totals.cachedInputTokens * rates.cacheReadCostPerToken;
  const cacheWriteCost =
    (totals.cacheCreationTokens - oneHour) * rates.cacheCreationCostPerToken +
    oneHour * rates.cacheCreation1hCostPerToken;
  const outputCost = totals.outputTokens * rates.outputCostPerToken;
  const listCostUsd = inputCost + cacheReadCost + cacheWriteCost + outputCost;
  if (reported !== null && listCostUsd <= 0) {
    out.costUsd = reported;
    out.costSource = "providerReported";
    out.hasCategoryCost = false;
    out.speedPremiumUsd = 0;
    out.cacheSavingsUsd = savings;
    return;
  }
  let premiumUsd = 0;
  if (record.speed !== "standard") {
    const stdRates = ratesAt(
      rate,
      "standard",
      totals,
      record.timestampMs,
      record.contextLengthUnknown,
    );
    const stdCostUsd =
      totals.uncachedInputTokens * stdRates.inputCostPerToken +
      totals.cachedInputTokens * stdRates.cacheReadCostPerToken +
      (totals.cacheCreationTokens - oneHour) * stdRates.cacheCreationCostPerToken +
      oneHour * stdRates.cacheCreation1hCostPerToken +
      totals.outputTokens * stdRates.outputCostPerToken;
    premiumUsd = listCostUsd - stdCostUsd;
  }
  const scale = reported === null ? 1 : reported / listCostUsd;
  out.costUsd = reported ?? listCostUsd;
  out.costSource = reported === null ? "modelPriced" : "providerReported";
  out.hasCategoryCost = true;
  out.inputCost = inputCost * scale;
  out.cacheReadCost = cacheReadCost * scale;
  out.cacheWriteCost = cacheWriteCost * scale;
  out.outputCost = outputCost * scale;
  out.speedPremiumUsd = premiumUsd * scale;
  out.cacheSavingsUsd = savings;
}

/** Single-pass pricing + cache savings so hot aggregators resolve model rates once per record. */
export function priceUsageWithCacheSavings(
  table: RateTable,
  record: PricedRecord,
  overrides?: RateTable,
  fallbackCatalogDisplayName?: string,
): PricedUsageWithSavings {
  const out: MutablePricingOutput = {
    costUsd: 0,
    costSource: "unpriced",
    hasCategoryCost: false,
    inputCost: 0,
    cacheReadCost: 0,
    cacheWriteCost: 0,
    outputCost: 0,
    speedPremiumUsd: 0,
    cacheSavingsUsd: 0,
  };
  priceUsageInto(table, record, out, overrides, fallbackCatalogDisplayName);
  return {
    costUsd: out.costUsd,
    costSource: out.costSource,
    categoryCostUsd: out.hasCategoryCost
      ? {
          input: out.inputCost,
          cacheRead: out.cacheReadCost,
          cacheWrite: out.cacheWriteCost,
          output: out.outputCost,
        }
      : null,
    speedPremiumUsd: out.speedPremiumUsd,
    cacheSavingsUsd: out.cacheSavingsUsd,
  };
}

/** Reasoning tokens are already included in outputTokens; do not charge twice. */
export function priceUsage(
  table: RateTable,
  record: PricedRecord,
  overrides?: RateTable,
): PricedUsage {
  const { costUsd, costSource, categoryCostUsd, speedPremiumUsd } = priceUsageWithCacheSavings(
    table,
    record,
    overrides,
  );
  return { costUsd, costSource, categoryCostUsd, speedPremiumUsd };
}

export function cacheSavingsUsd(
  table: RateTable,
  record: PricedRecord,
  overrides?: RateTable,
): number {
  const rate = overrides?.get(record.model.trim()) ?? recordRate(table, record);
  if (rate === null) return 0;
  const rates = ratesAt(
    rate,
    record.speed,
    record.totals,
    record.timestampMs,
    record.contextLengthUnknown,
  );
  return record.totals.cachedInputTokens * (rates.inputCostPerToken - rates.cacheReadCostPerToken);
}
