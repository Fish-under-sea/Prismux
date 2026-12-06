/**
 * Pure host-layer playful thinking-state phrase catalog & deterministic non-repeating rotator.
 *
 * Strictly zero LLM token overhead: never injected into any model prompt or tool schema.
 */

export type ThinkingPhraseLocale = "zh" | "en";

export interface ThinkingPhraseEntry {
  readonly id: string;
  readonly zh: string;
  readonly en: string;
}

export interface ThinkingPhraseRotatorState {
  readonly index: number;
  readonly seed: number;
  readonly step: number;
}

export interface ThinkingPhraseRotator {
  readonly current: () => string;
  readonly currentIndex: () => number;
  readonly next: () => string;
  readonly reset: (seed?: number) => string;
}

export const THINKING_PHRASE_ROTATION_INTERVAL_MS = 4500;
export const DEFAULT_THINKING_PHRASE_ZH = "正在处理";
export const DEFAULT_THINKING_PHRASE_EN = "Working";

/**
 * Curated 30-entry bilingual thinking status phrase pool.
 * Index 0 is strictly guaranteed to be the canonical fallback ("正在处理" / "Working").
 */
export const THINKING_PHRASES: readonly ThinkingPhraseEntry[] = [
  { id: "default-working", zh: DEFAULT_THINKING_PHRASE_ZH, en: DEFAULT_THINKING_PHRASE_EN },
  { id: "code-grimoire", zh: "正在翻阅代码秘籍", en: "Flipping through the code grimoire" },
  { id: "brain-overclock", zh: "大脑超频运转中", en: "Overclocking neural cores" },
  { id: "bug-negotiation", zh: "正在和 Bug 友好协商", en: "Negotiating peacefully with bugs" },
  { id: "neuron-resonance", zh: "神经元全功率共振中", en: "Neurons resonating at full power" },
  { id: "ciallo-inspiration", zh: "Ciallo～灵感加载中", en: "Ciallo~ loading inspiration" },
  { id: "cache-hit-prayer", zh: "缓存命中祈祷中", en: "Praying for a cache hit" },
  { id: "smooth-logic-fur", zh: "正在给逻辑顺毛", en: "Brushing the logic smooth" },
  { id: "optimal-deduction", zh: "正在推演最优解法", en: "Deducing the optimal solution" },
  { id: "comb-ast-hair", zh: "正在给 AST 梳头发", en: "Combing the AST nicely" },
  { id: "quantum-entangled", zh: "量子纠缠思考中", en: "Quantum-entangled thinking" },
  { id: "memory-crystals", zh: "正在翻找记忆水晶", en: "Searching the memory crystals" },
  { id: "puzzle-alignment", zh: "思路拼图对齐中", en: "Aligning the thought puzzle" },
  { id: "turbo-inspiration", zh: "灵感涡轮增压中", en: "Turbocharging inspiration" },
  {
    id: "compiler-handshake",
    zh: "正在与编译器对暗号",
    en: "Exchanging handshakes with the compiler",
  },
  { id: "summon-architecture", zh: "正在召唤架构灵感", en: "Summoning architectural wisdom" },
  { id: "polish-code-sheen", zh: "正在打磨代码光泽", en: "Polishing the code sheen" },
  { id: "unravel-complexity", zh: "正在拆解复杂度结界", en: "Unraveling the complexity barrier" },
  { id: "branch-prediction", zh: "分支预测全速校准中", en: "Calibrating branch prediction" },
  { id: "wild-edge-cases", zh: "正在捕捉野生边界条件", en: "Catching wild edge cases" },
  {
    id: "feed-type-checker",
    zh: "正在给类型系统投喂糖果",
    en: "Feeding snacks to the type checker",
  },
  { id: "sync-multidim-ctx", zh: "正在同步多维上下文", en: "Syncing multi-dimensional context" },
  { id: "code-star-trails", zh: "代码星轨测绘中", en: "Charting the code star-trails" },
  { id: "refactor-wand", zh: "正在擦亮重构魔杖", en: "Polishing the refactoring wand" },
  { id: "log-whispers", zh: "正在聆听日志的悄悄话", en: "Listening to whispers in the logs" },
  { id: "water-dep-tree", zh: "正在给依赖树浇水", en: "Watering the dependency tree" },
  { id: "zero-regression", zh: "正在调制零回归配方", en: "Brewing a zero-regression elixir" },
  { id: "algorithm-oracle", zh: "正在向算法之神请教", en: "Consulting the algorithm oracle" },
  { id: "thread-ribbons", zh: "正在给线程编织蝴蝶结", en: "Tying neat ribbons on threads" },
  { id: "bake-clean-code", zh: "正在将点子烘焙成代码", en: "Baking ideas into clean code" },
] as const;

export function resolveThinkingPhraseLocale(locale?: string | null): ThinkingPhraseLocale {
  return (locale ?? "zh").trim().toLowerCase().startsWith("zh") ? "zh" : "en";
}

export function getDefaultThinkingPhrase(locale?: string | null): string {
  return resolveThinkingPhraseLocale(locale) === "zh"
    ? DEFAULT_THINKING_PHRASE_ZH
    : DEFAULT_THINKING_PHRASE_EN;
}

export function getThinkingPhraseText(
  index: number,
  locale?: string | null,
  pool: readonly ThinkingPhraseEntry[] = THINKING_PHRASES,
): string {
  const resolvedLocale = resolveThinkingPhraseLocale(locale);
  if (pool.length === 0) {
    return getDefaultThinkingPhrase(resolvedLocale);
  }
  const safeIndex = Number.isFinite(index) && index >= 0 ? Math.trunc(index) % pool.length : 0;
  const entry = pool[safeIndex] ?? pool[0];
  if (!entry) {
    return getDefaultThinkingPhrase(resolvedLocale);
  }
  return resolvedLocale === "zh" ? entry.zh : entry.en;
}

function normalizePrngSeed(seed?: number): number {
  const raw =
    typeof seed === "number" && Number.isFinite(seed)
      ? Math.trunc(seed) >>> 0
      : (Date.now() ^ Math.floor(Math.random() * 0xffffffff)) >>> 0;
  // Avoid all-zero absorbing state for xorshift32
  return raw === 0 ? 0x9e3779b9 : raw;
}

/**
 * Pure deterministic 32-bit xorshift step for reproducible pseudo-random phrase rotation.
 */
export function stepThinkingPhrasePrng(seed: number): number {
  let x = normalizePrngSeed(seed);
  x ^= (x << 13) >>> 0;
  x ^= x >>> 17;
  x ^= (x << 5) >>> 0;
  return x >>> 0 || 0x9e3779b9;
}

/**
 * Pure pseudo-random index selector that strictly guarantees `nextIndex !== currentIndex`
 * whenever `poolLength > 1`.
 */
export function pickNextThinkingPhraseIndex(
  currentIndex: number,
  seed: number,
  poolLength: number = THINKING_PHRASES.length,
): { readonly index: number; readonly seed: number } {
  const nextSeed = stepThinkingPhrasePrng(seed);
  if (!Number.isFinite(poolLength) || poolLength <= 1) {
    return { index: 0, seed: nextSeed };
  }
  const count = Math.trunc(poolLength);
  const safeCurrent =
    Number.isFinite(currentIndex) && currentIndex >= 0 ? Math.trunc(currentIndex) % count : 0;
  const offset = nextSeed % (count - 1);
  const nextIndex = offset >= safeCurrent ? offset + 1 : offset;
  return { index: nextIndex, seed: nextSeed };
}

/**
 * Creates the initial rotator state anchored at index 0 ("正在处理" / "Working").
 */
export function createThinkingPhraseRotatorState(seed?: number): ThinkingPhraseRotatorState {
  return {
    index: 0,
    seed: normalizePrngSeed(seed),
    step: 0,
  };
}

/**
 * Pure transition advancing a rotator state to a non-repeating pseudo-random next phrase.
 */
export function advanceThinkingPhraseRotator(
  state: ThinkingPhraseRotatorState,
  poolLength: number = THINKING_PHRASES.length,
): ThinkingPhraseRotatorState {
  const picked = pickNextThinkingPhraseIndex(state.index, state.seed, poolLength);
  return {
    index: picked.index,
    seed: picked.seed,
    step: state.step + 1,
  };
}

/**
 * Creates a lightweight stateful rotator backed by the pure deterministic transition functions.
 */
export function createThinkingPhraseRotator(options?: {
  readonly seed?: number;
  readonly locale?: string | null;
  readonly pool?: readonly ThinkingPhraseEntry[];
}): ThinkingPhraseRotator {
  const pool = options?.pool ?? THINKING_PHRASES;
  const locale = options?.locale;
  let state = createThinkingPhraseRotatorState(options?.seed);
  return {
    current: () => getThinkingPhraseText(state.index, locale, pool),
    currentIndex: () => state.index,
    next: () => {
      state = advanceThinkingPhraseRotator(state, pool.length);
      return getThinkingPhraseText(state.index, locale, pool);
    },
    reset: (nextSeed?: number) => {
      state = createThinkingPhraseRotatorState(nextSeed ?? options?.seed);
      return getThinkingPhraseText(state.index, locale, pool);
    },
  };
}
