/**
 * SSOT for Antigravity numeric `modelId` mappings, suffix canonicalization, majority voting,
 * and rate-model normalization shared by reader, worker, pricing, and usage ledger.
 */

// Offline fallback & verified numeric model ID map for records without inline names.
// Cross-checked against real Antigravity conversation DBs (`gen_metadata` / `steps`),
// ccusage's Antigravity parser, and mrexodia/agent-cost-dashboard.
export const ANTIGRAVITY_MODEL_IDS: Readonly<Record<number, string>> = {
  246: "gemini-2.5-pro",
  312: "gemini-2.5-flash",
  313: "gemini-2.5-flash-thinking",
  329: "gemini-2.5-flash-thinking",
  330: "gemini-2.5-flash-lite",
  281: "claude-sonnet-4",
  282: "claude-sonnet-4",
  290: "claude-opus-4",
  291: "claude-opus-4",
  333: "claude-sonnet-4-5",
  334: "claude-sonnet-4-5",
  340: "claude-haiku-4-5",
  341: "claude-haiku-4-5",
  342: "gpt-oss-120b-medium",
  1026: "claude-opus-4-6",
  1035: "claude-sonnet-4-6",
  1016: "gemini-3.1-pro",
  1036: "gemini-3.1-pro",
  1037: "gemini-3.1-pro",
  1018: "gemini-3-flash-preview",
  1084: "gemini-3-flash-preview",
  1047: "gemini-3-flash-preview",
  1020: "gemini-3.5-flash-medium",
  1021: "gemini-3.1-flash-image",
  1050: "gemini-3.1-flash-lite",
  1071: "gemini-3.6-flash-high",
  1072: "gemini-3.6-flash-medium",
  1073: "gemini-3.6-flash-low",
  1132: "gemini-3.5-flash-high",
  1133: "gemini-3.5-flash-high",
  1187: "gemini-3.5-flash-extra-low",
  1196: "gemini-3.6-flash",
  1198: "gemini-3.5-flash-lite",
  1266: "gemini-3.6-flash",
  1298: "gemini-3.7-flash-high",
  1299: "gemini-3.7-flash-medium",
  1300: "gemini-3.7-flash-low",
  1301: "gemini-3.7-flash-tiered",
  1318: "gemini-3.8-flash-high",
  1319: "gemini-3.8-flash-medium",
  1320: "gemini-3.8-flash-low",
  1322: "gemini-3.8-flash-tiered",
  1337: "claude-opus-5-5",
  1339: "gpt-6.2-astra",
  1401: "claude-opus-5-5",
  1402: "claude-opus-5-5",
  1403: "claude-sonnet-5-5",
  1404: "claude-sonnet-5-5",
  1417: "gemini-4-argon",
  1418: "gemini-4-argon",
  1419: "gemini-4-argon",
  1525: "gemini-4-hydrogen",
  1526: "gemini-4-hydrogen",
  1528: "gemini-4-hydrogen",
  1530: "gemini-4-hydrogen",
  1532: "gemini-4-neon",
  1533: "gemini-4-neon",
  1535: "gemini-4-neon",
  1537: "gemini-pro-orchestrator-neon",
  1668: "gemini-4-argon",
  1669: "gemini-4-hydrogen",
};

export const ANTIGRAVITY_VARIANT_SUFFIX_RE =
  /-(?:extra-high|extra-low|xhigh|low|medium|high|minimal|tiered|control|thinking|agent|orchestrator|trial|preview)$/;

export const ANTIGRAVITY_EFFORT_LEARN_SUFFIX_RE =
  /-(?:extra-high|extra-low|xhigh|low|medium|high|minimal|tiered|trial)$/;

const MAX_MODEL_MEMO_ENTRIES = 512;
const rateModelMemo = new Map<string, string>();
const canonicalLearnedModelMemo = new Map<string, string>();
const ANTIGRAVITY_PLACEHOLDER_PREFIX_RE = /^antigravity-model-(\d+)$/i;

/** Effort, trial, and routing variants share the base model's price. */
export function antigravityRateModel(model: string): string {
  const cached = rateModelMemo.get(model);
  if (cached !== undefined) return cached;
  let result: string;
  if (
    model === "gemini-pro-orchestrator" ||
    model === "gemini-pro-orchestrator-carbon" ||
    model === "gemini-carbon"
  ) {
    result = "gemini-4-carbon";
  } else if (model === "gemini-pro-orchestrator-neon" || model === "gemini-neon") {
    result = "gemini-4-neon";
  } else if (
    model === "gemini-pro-orchestrator-argon" ||
    model === "gemini-pro-orchestrator-g1-pro"
  ) {
    result = "gemini-4-argon";
  } else if (
    model === "gemini-4-helium-orchestrator" ||
    model === "gemini-pro-orchestrator-helium" ||
    model === "gemini-helium-orchestrator" ||
    model === "gemini-helium"
  ) {
    result = "gemini-4-helium";
  } else if (
    model === "gemini-4-hydrogen-orchestrator" ||
    model === "gemini-pro-orchestrator-hydrogen" ||
    model === "gemini-hydrogen-orchestrator" ||
    model === "gemini-hydrogen"
  ) {
    result = "gemini-4-hydrogen";
  } else if (/^gemini-3-flash-(?:agent(?:-[ab])?|[ab])$/.test(model)) {
    result = "gemini-3.5-flash";
  } else if (model === "gemini-3.7-flash-safety-le") {
    result = "gemini-3.7-flash";
  } else {
    let base = model;
    for (let i = 0; i < 4; i += 1) {
      const next = base.replace(ANTIGRAVITY_VARIANT_SUFFIX_RE, "");
      if (next === base) break;
      base = next;
    }
    result = base === "gemini-3-flash" ? "gemini-3-flash-preview" : base;
  }
  if (rateModelMemo.size >= MAX_MODEL_MEMO_ENTRIES) {
    rateModelMemo.clear();
  }
  rateModelMemo.set(model, result);
  return result;
}

export function normalizeAntigravityModelName(name: string): string {
  if (name) {
    const normalized = name
      .toLowerCase()
      .replace(/\s*\(([^)]*)\)\s*$/, "-$1")
      .replace(/\s+/g, "-");
    if (normalized.startsWith("claude-")) {
      return normalized
        .replace(/^claude-(\d+(?:\.\d+)?)-(sonnet|opus|haiku)/, "claude-$2-$1")
        .replaceAll(".", "-");
    }
    return normalized;
  }
  return "";
}

export function isConcreteAntigravityModel(model: string): boolean {
  return (
    /^(?:gemini-(?:\d|helium|neon|carbon|hydrogen|argon)|claude-(?:sonnet|opus|haiku|fable|mythos)-\d|gpt-)/.test(
      model,
    ) && !/^gemini-3-flash-(?:agent(?:-[ab])?|[ab])$/.test(model)
  );
}

/**
 * Normalizes effort/tier/trial suffixes before learning a `modelId -> model` mapping
 * so a single row with empty `f19` falling back to `f21` (`Gemini 4 Neon (XHigh)`)
 * agrees with `gemini-4-neon` instead of poisoning `modelId` to `null`.
 */
export function canonicalizeAntigravityLearnedModel(model: string): string {
  const cached = canonicalLearnedModelMemo.get(model);
  if (cached !== undefined) return cached;
  let canonical = model;
  for (let i = 0; i < 4; i += 1) {
    const next = canonical.replace(ANTIGRAVITY_EFFORT_LEARN_SUFFIX_RE, "");
    if (next === canonical || next.length === 0) break;
    canonical = next;
  }
  if (canonicalLearnedModelMemo.size >= MAX_MODEL_MEMO_ENTRIES) {
    canonicalLearnedModelMemo.clear();
  }
  canonicalLearnedModelMemo.set(model, canonical);
  return canonical;
}

export interface AntigravityModelVoteBucket {
  count: number;
  rawVariants: Set<string>;
}

export function recordAntigravityModelVote(
  votes: Map<number, Map<string, AntigravityModelVoteBucket>>,
  id: number,
  model: string | null,
  weight = 1,
): void {
  if (id <= 0 || model === null || model.length === 0) return;
  const canonical = canonicalizeAntigravityLearnedModel(model);
  if (canonical.length === 0) return;
  let counts = votes.get(id);
  if (counts === undefined) {
    counts = new Map<string, AntigravityModelVoteBucket>();
    votes.set(id, counts);
  }
  const existing = counts.get(canonical);
  if (existing === undefined) {
    counts.set(canonical, { count: weight, rawVariants: new Set([model]) });
  } else {
    existing.count += weight;
    existing.rawVariants.add(model);
  }
}

/**
 * Picks the strict majority-voted model for `id`, or `null` on a tie across distinct families.
 * Keeps a single observed variant; collapses multiple effort variants to their canonical base.
 */
export function pickAntigravityMajorityModel(
  counts: ReadonlyMap<string, AntigravityModelVoteBucket> | undefined,
): string | null {
  if (counts === undefined || counts.size === 0) return null;
  let winner: string | null = null;
  let winnerBucket: AntigravityModelVoteBucket | null = null;
  let winnerVotes = 0;
  let tied = false;
  for (const [model, bucket] of counts) {
    if (bucket.count > winnerVotes) {
      winner = model;
      winnerBucket = bucket;
      winnerVotes = bucket.count;
      tied = false;
    } else if (bucket.count === winnerVotes) {
      tied = true;
    }
  }
  if (tied || winner === null || winnerBucket === null) return null;
  if (winnerBucket.rawVariants.size === 1) {
    for (const variant of winnerBucket.rawVariants) {
      return variant;
    }
  }
  return winner;
}

/**
 * Resolves a legacy placeholder model name like `antigravity-model-1535` to its verified
 * canonical model name when present in `ANTIGRAVITY_MODEL_IDS`, or returns `null`.
 */
export function resolveAntigravityPlaceholderModel(model: string): string | null {
  if (model.length < 19) return null;
  const trimmed = model.trim();
  if (trimmed.length < 19) return null;
  const firstChar = trimmed.charCodeAt(0);
  if (firstChar !== 97 && firstChar !== 65) return null;
  const match = ANTIGRAVITY_PLACEHOLDER_PREFIX_RE.exec(trimmed);
  if (!match?.[1]) return null;
  const id = Number.parseInt(match[1], 10);
  if (!Number.isSafeInteger(id) || id <= 0) return null;
  const mapped = ANTIGRAVITY_MODEL_IDS[id];
  return mapped === undefined ? null : canonicalizeAntigravityLearnedModel(mapped);
}

/**
 * Inline JS source shared with `antigravityUsageWorker.ts` (`new Worker(..., { eval: true })`)
 * so worker threads and direct reads run the exact same model-name canonicalization and voting.
 */
export const ANTIGRAVITY_WORKER_MODEL_HELPERS_SOURCE = `
const ANTIGRAVITY_EFFORT_LEARN_SUFFIX_RE = ${ANTIGRAVITY_EFFORT_LEARN_SUFFIX_RE.toString()};

function modelName(name) {
  if (name) {
    const normalized = name
      .toLowerCase()
      .replace(/\\s*\\(([^)]*)\\)\\s*$/, "-$1")
      .replace(/\\s+/g, "-");
    if (normalized.startsWith("claude-")) {
      return normalized
        .replace(/^claude-(\\d+(?:\\.\\d+)?)-(sonnet|opus|haiku)/, "claude-$2-$1")
        .replaceAll(".", "-");
    }
    return normalized;
  }
  return "";
}

function isConcreteModel(model) {
  return (
    /^(?:gemini-(?:\\d|helium|neon|carbon|hydrogen|argon)|claude-(?:sonnet|opus|haiku|fable|mythos)-\\d|gpt-)/.test(model) &&
    !/^gemini-3-flash-(?:agent(?:-[ab])?|[ab])$/.test(model)
  );
}

function canonicalizeLearnedModel(model) {
  let canonical = model;
  for (let i = 0; i < 4; i += 1) {
    const next = canonical.replace(ANTIGRAVITY_EFFORT_LEARN_SUFFIX_RE, "");
    if (next === canonical || next.length === 0) break;
    canonical = next;
  }
  return canonical;
}

function recordModelVote(votes, id, model) {
  if (id <= 0 || !model) return;
  const canonical = canonicalizeLearnedModel(model);
  if (!canonical) return;
  let counts = votes.get(id);
  if (counts === undefined) {
    counts = new Map();
    votes.set(id, counts);
  }
  const existing = counts.get(canonical);
  if (existing === undefined) {
    counts.set(canonical, { count: 1, rawVariants: new Set([model]) });
  } else {
    existing.count += 1;
    existing.rawVariants.add(model);
  }
}

function finalizeModelVotes(votes) {
  const resolved = [];
  for (const [id, counts] of votes) {
    let winner = null;
    let winnerBucket = null;
    let winnerVotes = 0;
    let tied = false;
    for (const [model, bucket] of counts) {
      if (bucket.count > winnerVotes) {
        winner = model;
        winnerBucket = bucket;
        winnerVotes = bucket.count;
        tied = false;
      } else if (bucket.count === winnerVotes) {
        tied = true;
      }
    }
    if (tied || winner === null || winnerBucket === null) {
      resolved.push([id, null]);
    } else if (winnerBucket.rawVariants.size === 1) {
      let onlyVariant = winner;
      for (const variant of winnerBucket.rawVariants) {
        onlyVariant = variant;
        break;
      }
      resolved.push([id, onlyVariant]);
    } else {
      resolved.push([id, winner]);
    }
  }
  return resolved;
}
`;
