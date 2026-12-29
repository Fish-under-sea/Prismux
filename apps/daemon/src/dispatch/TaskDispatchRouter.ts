import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeProcess from "node:process";
import {
  isAntigravityProvider,
  type DispatchCallerKind,
  type DispatchReasoningEffort,
  type DispatchTaskCategory,
  type DispatchThreadRequest,
} from "@prismux/protocol";

export type DispatchTargetProvider =
  | "codex"
  | "claudeAgent"
  | "antigravity"
  | "opencode"
  | "dsh"
  | "gemini"
  | (string & {});

export interface ChiefSlotModelHint {
  readonly activeProvider?: string | null | undefined;
  readonly model?: string | null | undefined;
}

export interface ProviderProbeModelEntry {
  readonly slug: string;
  readonly isDefault?: boolean | undefined;
}

export interface ProviderProbeModelSource {
  getCachedProviderModels?: (providerId: string) => readonly string[] | undefined;
  getCachedProviderModelEntries?: (
    providerId: string,
  ) => readonly ProviderProbeModelEntry[] | undefined;
}

export interface DynamicDefaultModelResolverOptions {
  /**
   * Prismux daemon data directory (`~/.prismux`), used to synchronously read
   * `userdata/settings.json` (with `dev/settings.json` fallback), `chief-slot.json`,
   * and `caches/<instanceId>.json`.
   */
  dataDir?: string | undefined;
  /**
   * Optional user home directory override (defaults to `os.homedir()`), mainly for isolated tests.
   */
  homeDir?: string | undefined;
  /**
   * Optional environment variable map override (defaults to `process.env`), mainly for isolated tests.
   */
  env?: Record<string, string | undefined> | undefined;
  /**
   * Optional platform override (defaults to `process.platform`).
   */
  platform?: NodeJS.Platform | undefined;
  /**
   * Synchronous accessor for the active Chief Thread Slot state.
   */
  getChiefSlot?: (() => ChiefSlotModelHint | null | undefined) | undefined;
  /**
   * Alias for `getChiefSlot` (used by `PrismuxDaemon`).
   */
  chiefSlotProvider?: (() => ChiefSlotModelHint | null | undefined) | undefined;
  /**
   * Synchronous accessor returning registered/probed model slugs for a provider.
   */
  getProbeModels?: ((provider: string) => readonly string[] | undefined) | undefined;
  /**
   * Optional `PrismuxProviderProbeService` (or compatible source) exposing cached `listProviders()` models.
   */
  providerProbeService?: ProviderProbeModelSource | undefined;
  /**
   * Optional explicit fallback model for `antigravity` when neither user config nor registered catalog supplies one.
   */
  antigravityCommanderModelId?: string | undefined;
  /**
   * Explicit DI hook for tests or host overrides, evaluated right after explicit `request.modelId`.
   */
  resolveDefaultModel?:
    | ((provider: DispatchTargetProvider, taskCategory: DispatchTaskCategory) => string | undefined)
    | undefined;
}

export interface RoutedDispatchTarget {
  provider: string;
  modelId: string;
  reasoningEffort: DispatchReasoningEffort;
  taskCategory: DispatchTaskCategory;
  explicitAntigravityRequested: boolean;
  routeReason: string;
}

export interface TaskDispatchRouterOptions extends DynamicDefaultModelResolverOptions {
  /**
   * Default automated worker provider used when remote / unattended callers submit
   * `frontend` or `planning` tasks without explicitly requesting personal AGY.
   * Defaults to `"codex"`.
   */
  defaultRemoteAutomatedProvider?: "codex" | "claudeAgent" | "opencode";
}

const EXPLICIT_AGY_PATTERNS: readonly RegExp[] = [
  /(?:用|使用|调用|唤醒|交给|让|派给|指定)\s*(?:个人版\s*)?(?:antigravity|agy)\b/i,
  /\b(?:use|call|invoke|ask|dispatch\s+to|assign\s+to)\s+(?:personal\s+)?(?:antigravity|agy)\b/i,
  /\bprovider\s*[:=]\s*(?:antigravity|agy)\b/i,
  /#(?:antigravity|agy)\b/i,
];

const BACKEND_HARD_RE =
  /(?:并发|死锁|竞态|架构重构|底层重构|性能优化|内存泄漏|安全审计|分布式|数据库迁移|事务一致|race\s+condition|deadlock|concurrency|architecture\s+refactor|deep\s+debug|security\s+audit|migration|profiling|hard\s+bug)/i;

const PLANNING_RE =
  /(?:方案设计|架构设计|技术方案|拆解任务|需求评审|立项|规划|roadmap|rfc|spec\s+design|plan\s+this|system\s+design|implementation\s+plan)/i;

const FRONTEND_RE =
  /(?:前端|界面|页面|样式|动画|布局|组件|液态玻璃|壁纸|按钮|弹窗|配色|css|tailwind|react|tsx|jsx|ui\/ux|frontend|visual|glassmorphism)/i;

const HIGH_TIER_MODEL_TOKEN_RE =
  /(?:^|[-_./:])(?:opus|astra|max|pro|ultra|reasoner|reasoning|heavy|flagship)(?=$|[-_./:])/gi;

const LOW_TIER_MODEL_TOKEN_RE =
  /(?:^|[-_./:])(?:mini|nano|lite|haiku|flash|small|tiny|spark|fast)(?=$|[-_./:])/gi;

interface RegisteredCatalogModel {
  readonly slug: string;
  readonly isDefault?: boolean;
  readonly isLegacy?: boolean;
}

/**
 * Detects whether a free-form prompt explicitly requests personal Antigravity (AGY).
 */
export function detectExplicitAntigravityPrompt(prompt: string): boolean {
  const trimmed = prompt.trim();
  if (trimmed.length === 0) {
    return false;
  }
  return EXPLICIT_AGY_PATTERNS.some((pattern) => pattern.test(trimmed));
}

export function canonicalizeProviderId(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed.length === 0) {
    return trimmed;
  }
  if (isAntigravityProvider(trimmed)) {
    return "antigravity";
  }
  const lower = trimmed.toLowerCase();
  if (lower === "codex" || lower === "openai-codex" || lower === "openai_codex") {
    return "codex";
  }
  if (
    lower === "claudeagent" ||
    lower === "claude-agent" ||
    lower === "claude_agent" ||
    lower === "claude-code" ||
    lower === "claudecode" ||
    lower === "claude_code" ||
    lower === "claude" ||
    lower === "cc"
  ) {
    return "claudeAgent";
  }
  if (lower === "opencode" || lower === "open-code" || lower === "open_code") {
    return "opencode";
  }
  if (
    lower === "dsh" ||
    lower === "dsh-next" ||
    lower === "dsh_next" ||
    lower === "dsh-acp" ||
    lower === "dsh_acp" ||
    lower === "deepseek-harness" ||
    lower === "deepseek_harness" ||
    lower === "deepseek harness" ||
    lower === "acpregistry_dsh"
  ) {
    return "dsh";
  }
  if (
    lower === "gemini" ||
    lower === "gemini-cli" ||
    lower === "gemini_cli" ||
    lower === "gemini-api" ||
    lower === "gemini_api"
  ) {
    return "gemini";
  }
  return trimmed;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isSyntheticPlaceholderModel(modelId: string): boolean {
  const lower = modelId.trim().toLowerCase();
  return (
    lower.length === 0 ||
    lower === "default" ||
    lower.endsWith("-default") ||
    lower.endsWith("_default")
  );
}

function getEnvValue(
  env: Record<string, string | undefined>,
  key: string,
  platform: NodeJS.Platform,
): string | undefined {
  const direct = env[key];
  if (typeof direct === "string" && direct.trim().length > 0) {
    return direct.trim();
  }
  if (platform === "win32") {
    const upper = key.toUpperCase();
    for (const [k, v] of Object.entries(env)) {
      if (k.toUpperCase() === upper && typeof v === "string" && v.trim().length > 0) {
        return v.trim();
      }
    }
  }
  return undefined;
}

function readJsonRecordSafe(filePath: string): Record<string, unknown> | null {
  if (!NodeFS.existsSync(filePath)) {
    return null;
  }
  try {
    const parsed = JSON.parse(NodeFS.readFileSync(filePath, "utf8")) as unknown;
    return isPlainRecord(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

async function readJsonRecordSafeAsync(filePath: string): Promise<Record<string, unknown> | null> {
  try {
    const raw = await NodeFSP.readFile(filePath, "utf8");
    const parsed = JSON.parse(raw) as unknown;
    return isPlainRecord(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function stripTomlInlineComment(raw: string): string {
  let inSingle = false;
  let inDouble = false;
  let escaped = false;
  for (let i = 0; i < raw.length; i += 1) {
    const ch = raw[i]!;
    if (escaped) {
      escaped = false;
      continue;
    }
    if (ch === "\\" && inDouble) {
      escaped = true;
      continue;
    }
    if (ch === "'" && !inDouble) {
      inSingle = !inSingle;
      continue;
    }
    if (ch === '"' && !inSingle) {
      inDouble = !inDouble;
      continue;
    }
    if (ch === "#" && !inSingle && !inDouble) {
      return raw.slice(0, i).trim();
    }
  }
  return raw.trim();
}

function parseTomlScalarString(raw: string): string | null {
  const cleaned = stripTomlInlineComment(raw);
  if (
    (cleaned.startsWith('"') && cleaned.endsWith('"') && cleaned.length >= 2) ||
    (cleaned.startsWith("'") && cleaned.endsWith("'") && cleaned.length >= 2)
  ) {
    const inner = cleaned.slice(1, -1).trim();
    return inner.length > 0 ? inner : null;
  }
  return cleaned.length > 0 ? cleaned : null;
}

/**
 * Reads ONLY the non-secret top-level `model = "..."` field from Codex `config.toml`.
 * Never reads `auth.json` or secret keys.
 */
export function parseCodexDefaultModelFromToml(content: string): string | undefined {
  let currentSection = "";
  for (const rawLine of content.split(/\r?\n/)) {
    const trimmed = rawLine.trim();
    if (trimmed.length === 0 || trimmed.startsWith("#")) {
      continue;
    }
    const sectionMatch = /^\[([^\]]+)\]$/.exec(trimmed);
    if (sectionMatch !== null) {
      currentSection = sectionMatch[1]!.trim();
      continue;
    }
    if (currentSection !== "") {
      continue;
    }
    const eqIdx = trimmed.indexOf("=");
    if (eqIdx <= 0) {
      continue;
    }
    const key = trimmed
      .slice(0, eqIdx)
      .trim()
      .replace(/^['"]|['"]$/g, "");
    if (key !== "model") {
      continue;
    }
    const val = parseTomlScalarString(trimmed.slice(eqIdx + 1));
    if (val && !isSyntheticPlaceholderModel(val)) {
      return val;
    }
    return undefined;
  }
  return undefined;
}

function readCodexCliDefaultModel(options: {
  homeDir: string;
  env: Record<string, string | undefined>;
  platform: NodeJS.Platform;
}): string | undefined {
  const codexHome =
    getEnvValue(options.env, "CODEX_HOME", options.platform) ??
    NodePath.join(options.homeDir, ".codex");
  const configPath = NodePath.join(codexHome, "config.toml");
  if (!NodeFS.existsSync(configPath)) {
    return undefined;
  }
  try {
    return parseCodexDefaultModelFromToml(NodeFS.readFileSync(configPath, "utf8"));
  } catch {
    return undefined;
  }
}

async function readCodexCliDefaultModelAsync(options: {
  homeDir: string;
  env: Record<string, string | undefined>;
  platform: NodeJS.Platform;
}): Promise<string | undefined> {
  const codexHome =
    getEnvValue(options.env, "CODEX_HOME", options.platform) ??
    NodePath.join(options.homeDir, ".codex");
  const configPath = NodePath.join(codexHome, "config.toml");
  try {
    return parseCodexDefaultModelFromToml(await NodeFSP.readFile(configPath, "utf8"));
  } catch {
    return undefined;
  }
}

function extractClaudeDefaultModelFromSettings(
  settings: Record<string, unknown> | null,
  taskCategory: DispatchTaskCategory,
): string | undefined {
  if (!settings) {
    return undefined;
  }

  const settingsEnv = isPlainRecord(settings["env"]) ? settings["env"] : null;
  const readSettingModel = (key: string): string | undefined => {
    const val = settingsEnv?.[key];
    if (typeof val !== "string") {
      return undefined;
    }
    const trimmed = val.trim();
    return trimmed.length > 0 && !isSyntheticPlaceholderModel(trimmed) ? trimmed : undefined;
  };

  if (typeof settings["model"] === "string" && settings["model"].trim().length > 0) {
    const rawModel = settings["model"].trim();
    const lower = rawModel.toLowerCase();
    if (lower === "opus") {
      return (
        readSettingModel("ANTHROPIC_DEFAULT_OPUS_MODEL") ??
        readSettingModel("ANTHROPIC_MODEL") ??
        rawModel
      );
    }
    if (lower === "sonnet") {
      return (
        readSettingModel("ANTHROPIC_DEFAULT_SONNET_MODEL") ??
        readSettingModel("ANTHROPIC_MODEL") ??
        rawModel
      );
    }
    if (lower === "haiku") {
      return (
        readSettingModel("ANTHROPIC_DEFAULT_HAIKU_MODEL") ??
        readSettingModel("ANTHROPIC_MODEL") ??
        rawModel
      );
    }
    if (!isSyntheticPlaceholderModel(rawModel)) {
      return rawModel;
    }
  }

  if (taskCategory === "backend_hard" || taskCategory === "planning") {
    return (
      readSettingModel("ANTHROPIC_DEFAULT_OPUS_MODEL") ??
      readSettingModel("ANTHROPIC_MODEL") ??
      readSettingModel("ANTHROPIC_DEFAULT_SONNET_MODEL")
    );
  }

  return (
    readSettingModel("ANTHROPIC_DEFAULT_SONNET_MODEL") ??
    readSettingModel("ANTHROPIC_MODEL") ??
    readSettingModel("ANTHROPIC_DEFAULT_OPUS_MODEL")
  );
}

/**
 * Reads ONLY non-secret default model fields (`model`, `env.ANTHROPIC_DEFAULT_*_MODEL`,
 * `env.ANTHROPIC_MODEL`) from Claude Code `settings.json`. Never reads `.credentials.json` or keys.
 */
function readClaudeCliDefaultModel(options: {
  homeDir: string;
  env: Record<string, string | undefined>;
  platform: NodeJS.Platform;
  taskCategory: DispatchTaskCategory;
}): string | undefined {
  const claudeConfigDir =
    getEnvValue(options.env, "CLAUDE_CONFIG_DIR", options.platform) ??
    NodePath.join(options.homeDir, ".claude");
  const settings = readJsonRecordSafe(NodePath.join(claudeConfigDir, "settings.json"));
  return extractClaudeDefaultModelFromSettings(settings, options.taskCategory);
}

async function readClaudeCliDefaultModelAsync(options: {
  homeDir: string;
  env: Record<string, string | undefined>;
  platform: NodeJS.Platform;
  taskCategory: DispatchTaskCategory;
}): Promise<string | undefined> {
  const claudeConfigDir =
    getEnvValue(options.env, "CLAUDE_CONFIG_DIR", options.platform) ??
    NodePath.join(options.homeDir, ".claude");
  const settings = await readJsonRecordSafeAsync(NodePath.join(claudeConfigDir, "settings.json"));
  return extractClaudeDefaultModelFromSettings(settings, options.taskCategory);
}

function doesInstanceMatchCanonicalProvider(
  instanceId: string,
  instanceConfig: Record<string, unknown> | null,
  canonicalProvider: string,
): boolean {
  if (instanceConfig && instanceConfig["enabled"] === false) {
    return false;
  }
  if (canonicalizeProviderId(instanceId) === canonicalProvider) {
    return true;
  }
  if (instanceConfig) {
    const driver =
      typeof instanceConfig["driver"] === "string" ? instanceConfig["driver"].trim() : "";
    if (driver.length > 0 && canonicalizeProviderId(driver) === canonicalProvider) {
      return true;
    }
    const configRec = isPlainRecord(instanceConfig["config"]) ? instanceConfig["config"] : null;
    const agentId = typeof configRec?.["agentId"] === "string" ? configRec["agentId"].trim() : "";
    if (agentId.length > 0 && canonicalizeProviderId(agentId) === canonicalProvider) {
      return true;
    }
    const displayName =
      typeof instanceConfig["displayName"] === "string" ? instanceConfig["displayName"].trim() : "";
    if (displayName.length > 0 && canonicalizeProviderId(displayName) === canonicalProvider) {
      return true;
    }
  }
  if (/^acpRegistry[_:-]/i.test(instanceId)) {
    const suffix = instanceId.replace(/^acpRegistry[_:-]+/i, "");
    if (canonicalizeProviderId(suffix) === canonicalProvider) {
      return true;
    }
  }
  return false;
}

function findProviderInstanceConfig(
  providerInstances: Record<string, unknown> | null,
  instanceId: string,
): Record<string, unknown> | null {
  if (!providerInstances) {
    return null;
  }
  if (Object.hasOwn(providerInstances, instanceId)) {
    const direct = providerInstances[instanceId];
    return isPlainRecord(direct) ? direct : null;
  }
  const lower = instanceId.toLowerCase();
  for (const [key, value] of Object.entries(providerInstances)) {
    if (key.toLowerCase() === lower && isPlainRecord(value)) {
      return value;
    }
  }
  return null;
}

function extractModelFromServerSettingsRecord(
  parsed: Record<string, unknown> | null,
  canonicalProvider: string,
): string | undefined {
  if (!parsed) {
    return undefined;
  }
  const providerInstances = isPlainRecord(parsed["providerInstances"])
    ? parsed["providerInstances"]
    : null;

  for (const field of ["defaultModelSelection", "fallbackModelSelection"] as const) {
    const selection = isPlainRecord(parsed[field]) ? parsed[field] : null;
    if (!selection) {
      continue;
    }
    const rawInstance =
      typeof selection["instanceId"] === "string"
        ? selection["instanceId"].trim()
        : typeof selection["provider"] === "string"
          ? selection["provider"].trim()
          : "";
    const rawModel = typeof selection["model"] === "string" ? selection["model"].trim() : "";
    if (!rawInstance || !rawModel || isSyntheticPlaceholderModel(rawModel)) {
      continue;
    }
    const instanceConfig = findProviderInstanceConfig(providerInstances, rawInstance);
    if (doesInstanceMatchCanonicalProvider(rawInstance, instanceConfig, canonicalProvider)) {
      return rawModel;
    }
  }

  return undefined;
}

function extractModelFromServerSettingsFile(
  filePath: string,
  canonicalProvider: string,
): string | undefined {
  return extractModelFromServerSettingsRecord(readJsonRecordSafe(filePath), canonicalProvider);
}

async function extractModelFromServerSettingsFileAsync(
  filePath: string,
  canonicalProvider: string,
): Promise<string | undefined> {
  return extractModelFromServerSettingsRecord(
    await readJsonRecordSafeAsync(filePath),
    canonicalProvider,
  );
}

function resolveFromPrismuxSettings(
  dataDir: string | undefined,
  canonicalProvider: string,
): string | undefined {
  if (!dataDir) {
    return undefined;
  }
  return (
    extractModelFromServerSettingsFile(
      NodePath.join(dataDir, "userdata", "settings.json"),
      canonicalProvider,
    ) ??
    extractModelFromServerSettingsFile(
      NodePath.join(dataDir, "dev", "settings.json"),
      canonicalProvider,
    )
  );
}

async function resolveFromPrismuxSettingsAsync(
  dataDir: string | undefined,
  canonicalProvider: string,
): Promise<string | undefined> {
  if (!dataDir) {
    return undefined;
  }
  const [userdataModel, devModel] = await Promise.all([
    extractModelFromServerSettingsFileAsync(
      NodePath.join(dataDir, "userdata", "settings.json"),
      canonicalProvider,
    ),
    extractModelFromServerSettingsFileAsync(
      NodePath.join(dataDir, "dev", "settings.json"),
      canonicalProvider,
    ),
  ]);
  return userdataModel ?? devModel;
}

function resolveFromChiefSlotHint(
  slot: ChiefSlotModelHint | null | undefined,
  canonicalProvider: string,
): string | undefined {
  if (!slot?.activeProvider || !slot.model) {
    return undefined;
  }
  const slotProvider = canonicalizeProviderId(slot.activeProvider);
  const slotModel = slot.model.trim();
  if (
    slotProvider === canonicalProvider &&
    slotModel.length > 0 &&
    !isSyntheticPlaceholderModel(slotModel)
  ) {
    return slotModel;
  }
  return undefined;
}

function resolveFromChiefSlot(
  options: DynamicDefaultModelResolverOptions,
  canonicalProvider: string,
): string | undefined {
  const slotAccessor = options.getChiefSlot ?? options.chiefSlotProvider;
  let slot: ChiefSlotModelHint | null | undefined;
  if (slotAccessor) {
    try {
      slot = slotAccessor();
    } catch {
      slot = undefined;
    }
  }
  if (!slot && options.dataDir) {
    const diskSlot = readJsonRecordSafe(NodePath.join(options.dataDir, "chief-slot.json"));
    if (diskSlot) {
      slot = {
        activeProvider:
          typeof diskSlot["activeProvider"] === "string" ? diskSlot["activeProvider"] : undefined,
        model: typeof diskSlot["model"] === "string" ? diskSlot["model"] : undefined,
      };
    }
  }
  return resolveFromChiefSlotHint(slot, canonicalProvider);
}

async function resolveFromChiefSlotAsync(
  options: DynamicDefaultModelResolverOptions,
  canonicalProvider: string,
): Promise<string | undefined> {
  const slotAccessor = options.getChiefSlot ?? options.chiefSlotProvider;
  let slot: ChiefSlotModelHint | null | undefined;
  if (slotAccessor) {
    try {
      slot = slotAccessor();
    } catch {
      slot = undefined;
    }
  }
  if (!slot && options.dataDir) {
    const diskSlot = await readJsonRecordSafeAsync(
      NodePath.join(options.dataDir, "chief-slot.json"),
    );
    if (diskSlot) {
      slot = {
        activeProvider:
          typeof diskSlot["activeProvider"] === "string" ? diskSlot["activeProvider"] : undefined,
        model: typeof diskSlot["model"] === "string" ? diskSlot["model"] : undefined,
      };
    }
  }
  return resolveFromChiefSlotHint(slot, canonicalProvider);
}

function scoreModelTier(slug: string): number {
  const highCount = slug.match(HIGH_TIER_MODEL_TOKEN_RE)?.length ?? 0;
  const lowCount = slug.match(LOW_TIER_MODEL_TOKEN_RE)?.length ?? 0;
  return highCount * 2 - lowCount * 2;
}

function selectBestCatalogModel(
  models: readonly RegisteredCatalogModel[],
  taskCategory: DispatchTaskCategory,
): string | undefined {
  const cleanModels: RegisteredCatalogModel[] = [];
  const seen = new Set<string>();
  for (const item of models) {
    const slug = item.slug.trim();
    if (!slug || isSyntheticPlaceholderModel(slug) || seen.has(slug)) {
      continue;
    }
    seen.add(slug);
    cleanModels.push({
      slug,
      ...(item.isDefault === true ? { isDefault: true } : {}),
      ...(item.isLegacy === true ? { isLegacy: true } : {}),
    });
  }

  if (cleanModels.length === 0) {
    return undefined;
  }
  const nonLegacy = cleanModels.filter((item) => item.isLegacy !== true);
  const candidates = nonLegacy.length > 0 ? nonLegacy : cleanModels;

  if (candidates.length === 1) {
    return candidates[0]!.slug;
  }

  if (taskCategory === "backend_hard") {
    const scored = candidates.map((candidate) => ({
      candidate,
      score: scoreModelTier(candidate.slug),
    }));
    const maxScore = Math.max(...scored.map((entry) => entry.score));
    const minScore = Math.min(...scored.map((entry) => entry.score));
    if (maxScore > minScore) {
      const topTier = scored
        .filter((entry) => entry.score === maxScore)
        .map((entry) => entry.candidate);
      return (topTier.find((item) => item.isDefault === true) ?? topTier[0])?.slug;
    }
  }

  return (candidates.find((item) => item.isDefault === true) ?? candidates[0])?.slug;
}

function matchProviderCacheRank(
  parsed: Record<string, unknown>,
  fileStem: string,
  canonicalProvider: string,
): number | null {
  if (parsed["enabled"] === false) {
    return null;
  }
  const status = typeof parsed["status"] === "string" ? parsed["status"].trim().toLowerCase() : "";
  if (status === "disabled" || status === "error") {
    return null;
  }

  const instanceId =
    typeof parsed["instanceId"] === "string" && parsed["instanceId"].trim().length > 0
      ? parsed["instanceId"].trim()
      : fileStem;
  if (canonicalizeProviderId(instanceId) === canonicalProvider) {
    return 0;
  }

  const acpAgentId =
    typeof parsed["acpRegistryAgentId"] === "string" &&
    parsed["acpRegistryAgentId"].trim().length > 0
      ? parsed["acpRegistryAgentId"].trim()
      : isPlainRecord(parsed["config"]) && typeof parsed["config"]["agentId"] === "string"
        ? parsed["config"]["agentId"].trim()
        : "";
  if (acpAgentId.length > 0 && canonicalizeProviderId(acpAgentId) === canonicalProvider) {
    return 1;
  }
  if (/^acpRegistry[_:-]/i.test(instanceId)) {
    const suffix = instanceId.replace(/^acpRegistry[_:-]+/i, "");
    if (canonicalizeProviderId(suffix) === canonicalProvider) {
      return 1;
    }
  }

  const driver = typeof parsed["driver"] === "string" ? parsed["driver"].trim() : "";
  if (driver.length > 0 && canonicalizeProviderId(driver) === canonicalProvider) {
    return 2;
  }

  const displayName = typeof parsed["displayName"] === "string" ? parsed["displayName"].trim() : "";
  if (displayName.length > 0 && canonicalizeProviderId(displayName) === canonicalProvider) {
    return 3;
  }

  return null;
}

function extractModelsFromProviderCacheRecord(
  parsed: Record<string, unknown>,
): RegisteredCatalogModel[] {
  const rawModels = parsed["models"];
  if (!Array.isArray(rawModels)) {
    return [];
  }
  const out: RegisteredCatalogModel[] = [];
  for (const item of rawModels) {
    if (typeof item === "string") {
      const slug = item.trim();
      if (slug.length > 0) {
        out.push({ slug });
      }
      continue;
    }
    if (isPlainRecord(item)) {
      const rawSlug =
        typeof item["slug"] === "string"
          ? item["slug"]
          : typeof item["id"] === "string"
            ? item["id"]
            : typeof item["model"] === "string"
              ? item["model"]
              : undefined;
      if (rawSlug && rawSlug.trim().length > 0) {
        out.push({
          slug: rawSlug.trim(),
          ...(item["isDefault"] === true ? { isDefault: true } : {}),
          ...(item["isLegacy"] === true ? { isLegacy: true } : {}),
        });
      }
    }
  }
  return out;
}

function resolveFromDiskProviderCaches(
  dataDir: string | undefined,
  canonicalProvider: string,
  taskCategory: DispatchTaskCategory,
): string | undefined {
  if (!dataDir) {
    return undefined;
  }
  const cachesDir = NodePath.join(dataDir, "caches");
  if (!NodeFS.existsSync(cachesDir)) {
    return undefined;
  }

  let entries;
  try {
    entries = NodeFS.readdirSync(cachesDir, { withFileTypes: true });
  } catch {
    return undefined;
  }

  const matches: Array<{
    readonly rank: number;
    readonly fileName: string;
    readonly models: readonly RegisteredCatalogModel[];
  }> = [];

  for (const entry of entries) {
    if (!entry.isFile() || !entry.name.endsWith(".json")) {
      continue;
    }
    const parsed = readJsonRecordSafe(NodePath.join(cachesDir, entry.name));
    if (!parsed || !Array.isArray(parsed["models"])) {
      continue;
    }
    const fileStem = entry.name.slice(0, -".json".length);
    const rank = matchProviderCacheRank(parsed, fileStem, canonicalProvider);
    if (rank === null) {
      continue;
    }
    const models = extractModelsFromProviderCacheRecord(parsed);
    if (models.length === 0) {
      continue;
    }
    matches.push({ rank, fileName: entry.name, models });
  }

  matches.sort((a, b) => a.rank - b.rank || a.fileName.localeCompare(b.fileName));
  for (const match of matches) {
    const selected = selectBestCatalogModel(match.models, taskCategory);
    if (selected) {
      return selected;
    }
  }
  return undefined;
}

async function resolveFromDiskProviderCachesAsync(
  dataDir: string | undefined,
  canonicalProvider: string,
  taskCategory: DispatchTaskCategory,
): Promise<string | undefined> {
  if (!dataDir) {
    return undefined;
  }
  const cachesDir = NodePath.join(dataDir, "caches");

  let entries;
  try {
    entries = await NodeFSP.readdir(cachesDir, { withFileTypes: true });
  } catch {
    return undefined;
  }

  const jsonFileNames = entries
    .filter((entry) => entry.isFile() && entry.name.endsWith(".json"))
    .map((entry) => entry.name);

  const loaded = await Promise.all(
    jsonFileNames.map(async (fileName) => {
      const parsed = await readJsonRecordSafeAsync(NodePath.join(cachesDir, fileName));
      return { fileName, parsed };
    }),
  );

  const matches: Array<{
    readonly rank: number;
    readonly fileName: string;
    readonly models: readonly RegisteredCatalogModel[];
  }> = [];

  for (const { fileName, parsed } of loaded) {
    if (!parsed || !Array.isArray(parsed["models"])) {
      continue;
    }
    const fileStem = fileName.slice(0, -".json".length);
    const rank = matchProviderCacheRank(parsed, fileStem, canonicalProvider);
    if (rank === null) {
      continue;
    }
    const models = extractModelsFromProviderCacheRecord(parsed);
    if (models.length === 0) {
      continue;
    }
    matches.push({ rank, fileName, models });
  }

  matches.sort((a, b) => a.rank - b.rank || a.fileName.localeCompare(b.fileName));
  for (const match of matches) {
    const selected = selectBestCatalogModel(match.models, taskCategory);
    if (selected) {
      return selected;
    }
  }
  return undefined;
}

function resolveFromGetProbeModelsHook(
  options: DynamicDefaultModelResolverOptions,
  canonicalProvider: string,
  taskCategory: DispatchTaskCategory,
): string | undefined {
  if (!options.getProbeModels) {
    return undefined;
  }
  try {
    const probeSlugs = options.getProbeModels(canonicalProvider);
    if (Array.isArray(probeSlugs) && probeSlugs.length > 0) {
      return selectBestCatalogModel(
        probeSlugs.map((slug) => ({ slug })),
        taskCategory,
      );
    }
  } catch {
    // Ignore user-provided hook errors cleanly and continue fallback chain.
  }
  return undefined;
}

function resolveFromProbeServiceCache(
  options: DynamicDefaultModelResolverOptions,
  canonicalProvider: string,
  taskCategory: DispatchTaskCategory,
): string | undefined {
  const probeSource = options.providerProbeService;
  if (!probeSource) {
    return undefined;
  }

  if (typeof probeSource.getCachedProviderModelEntries === "function") {
    const entries = probeSource.getCachedProviderModelEntries(canonicalProvider);
    if (entries && entries.length > 0) {
      const selected = selectBestCatalogModel(entries, taskCategory);
      if (selected) {
        return selected;
      }
    }
  }

  if (typeof probeSource.getCachedProviderModels === "function") {
    const slugs = probeSource.getCachedProviderModels(canonicalProvider);
    if (slugs && slugs.length > 0) {
      const selected = selectBestCatalogModel(
        slugs.map((slug) => ({ slug })),
        taskCategory,
      );
      if (selected) {
        return selected;
      }
    }
  }

  return undefined;
}

function defaultReasoningEffortFor(
  provider: string,
  taskCategory: DispatchTaskCategory,
): DispatchReasoningEffort {
  if (provider === "antigravity") {
    return "high";
  }
  if (
    taskCategory === "backend_hard" &&
    (provider === "codex" ||
      provider === "claudeAgent" ||
      provider === "opencode" ||
      provider === "dsh")
  ) {
    return "high";
  }
  return "medium";
}

/**
 * Synchronously resolves a provider's default model ID without touching secrets.
 * Priority: explicit `explicitModelId` > `resolveDefaultModel` DI hook >
 * user config (`settings.json`, Chief Slot, CLI config) > registered catalog > sentinel.
 */
export function resolveDefaultModelForProvider(
  input: {
    readonly provider: DispatchTargetProvider;
    readonly taskCategory?: DispatchTaskCategory;
    readonly explicitModelId?: string | null | undefined;
  },
  options: DynamicDefaultModelResolverOptions = {},
): string {
  const canonicalProvider = canonicalizeProviderId(input.provider);
  const taskCategory: DispatchTaskCategory = input.taskCategory ?? "backend_standard";

  // (1) Explicit `request.modelId` when non-empty and not synthetic `"default"`
  const explicitTrimmed =
    typeof input.explicitModelId === "string" ? input.explicitModelId.trim() : "";
  if (explicitTrimmed.length > 0 && explicitTrimmed.toLowerCase() !== "default") {
    return explicitTrimmed;
  }

  // (2) Injected DI resolver hook
  if (options.resolveDefaultModel) {
    const resolvedByHook = options.resolveDefaultModel(canonicalProvider, taskCategory)?.trim();
    if (resolvedByHook && resolvedByHook.length > 0 && resolvedByHook.toLowerCase() !== "default") {
      return resolvedByHook;
    }
  }

  // (3) User-configured default model for that provider
  const fromSettings = resolveFromPrismuxSettings(options.dataDir, canonicalProvider);
  if (fromSettings) {
    return fromSettings;
  }

  const fromChiefSlot = resolveFromChiefSlot(options, canonicalProvider);
  if (fromChiefSlot) {
    return fromChiefSlot;
  }

  const env = options.env ?? NodeProcess.env;
  const homeDir = options.homeDir ?? NodeOS.homedir();
  const platform = options.platform ?? NodeProcess.platform;

  if (canonicalProvider === "codex") {
    const codexCliModel = readCodexCliDefaultModel({ homeDir, env, platform });
    if (codexCliModel) {
      return codexCliModel;
    }
  } else if (canonicalProvider === "claudeAgent") {
    const claudeCliModel = readClaudeCliDefaultModel({
      homeDir,
      env,
      platform,
      taskCategory,
    });
    if (claudeCliModel) {
      return claudeCliModel;
    }
  }

  // (4) Live registered provider catalog models (`getProbeModels`, disk `caches/`, probe service)
  const fromProbeHook = resolveFromGetProbeModelsHook(options, canonicalProvider, taskCategory);
  if (fromProbeHook) {
    return fromProbeHook;
  }

  const fromDiskCache = resolveFromDiskProviderCaches(
    options.dataDir,
    canonicalProvider,
    taskCategory,
  );
  if (fromDiskCache) {
    return fromDiskCache;
  }

  const fromProbeService = resolveFromProbeServiceCache(options, canonicalProvider, taskCategory);
  if (fromProbeService) {
    return fromProbeService;
  }

  // (5) Clean dynamic fallback sentinel (zero fabricated version-pinned IDs)
  if (canonicalProvider === "antigravity") {
    const customCommander = options.antigravityCommanderModelId?.trim();
    if (customCommander && customCommander.length > 0) {
      return customCommander;
    }
    return "antigravity-default";
  }
  return "default";
}

/**
 * Asynchronously resolves a provider's default model ID without touching secrets or blocking the event loop.
 * Mirrors `resolveDefaultModelForProvider` priority identically using `node:fs/promises` + `Promise.all`.
 */
export async function resolveDefaultModelForProviderAsync(
  input: {
    readonly provider: DispatchTargetProvider;
    readonly taskCategory?: DispatchTaskCategory;
    readonly explicitModelId?: string | null | undefined;
  },
  options: DynamicDefaultModelResolverOptions = {},
): Promise<string> {
  const canonicalProvider = canonicalizeProviderId(input.provider);
  const taskCategory: DispatchTaskCategory = input.taskCategory ?? "backend_standard";

  // (1) Explicit `request.modelId` when non-empty and not synthetic `"default"`
  const explicitTrimmed =
    typeof input.explicitModelId === "string" ? input.explicitModelId.trim() : "";
  if (explicitTrimmed.length > 0 && explicitTrimmed.toLowerCase() !== "default") {
    return explicitTrimmed;
  }

  // (2) Injected DI resolver hook
  if (options.resolveDefaultModel) {
    const resolvedByHook = options.resolveDefaultModel(canonicalProvider, taskCategory)?.trim();
    if (resolvedByHook && resolvedByHook.length > 0 && resolvedByHook.toLowerCase() !== "default") {
      return resolvedByHook;
    }
  }

  // (3) User-configured default model for that provider (read in parallel, prioritized strictly)
  const env = options.env ?? NodeProcess.env;
  const homeDir = options.homeDir ?? NodeOS.homedir();
  const platform = options.platform ?? NodeProcess.platform;

  const [fromSettings, fromChiefSlot, fromCliConfig] = await Promise.all([
    resolveFromPrismuxSettingsAsync(options.dataDir, canonicalProvider),
    resolveFromChiefSlotAsync(options, canonicalProvider),
    canonicalProvider === "codex"
      ? readCodexCliDefaultModelAsync({ homeDir, env, platform })
      : canonicalProvider === "claudeAgent"
        ? readClaudeCliDefaultModelAsync({ homeDir, env, platform, taskCategory })
        : Promise.resolve(undefined),
  ]);

  if (fromSettings) {
    return fromSettings;
  }
  if (fromChiefSlot) {
    return fromChiefSlot;
  }
  if (fromCliConfig) {
    return fromCliConfig;
  }

  // (4) Live registered provider catalog models (`getProbeModels`, disk `caches/`, probe service)
  const fromProbeHook = resolveFromGetProbeModelsHook(options, canonicalProvider, taskCategory);
  if (fromProbeHook) {
    return fromProbeHook;
  }

  const fromDiskCache = await resolveFromDiskProviderCachesAsync(
    options.dataDir,
    canonicalProvider,
    taskCategory,
  );
  if (fromDiskCache) {
    return fromDiskCache;
  }

  const fromProbeService = resolveFromProbeServiceCache(options, canonicalProvider, taskCategory);
  if (fromProbeService) {
    return fromProbeService;
  }

  // (5) Clean dynamic fallback sentinel (zero fabricated version-pinned IDs)
  if (canonicalProvider === "antigravity") {
    const customCommander = options.antigravityCommanderModelId?.trim();
    if (customCommander && customCommander.length > 0) {
      return customCommander;
    }
    return "antigravity-default";
  }
  return "default";
}

/**
 * Creates a reusable synchronous default-model resolver bound to the given options.
 */
export function createDynamicDefaultModelResolver(
  options: DynamicDefaultModelResolverOptions = {},
): (
  provider: DispatchTargetProvider,
  taskCategory?: DispatchTaskCategory,
  explicitModelId?: string | null,
) => string {
  return (provider, taskCategory = "backend_standard", explicitModelId) =>
    resolveDefaultModelForProvider({ provider, taskCategory, explicitModelId }, options);
}

/**
 * Creates a reusable asynchronous default-model resolver bound to the given options.
 */
export function createDynamicDefaultModelResolverAsync(
  options: DynamicDefaultModelResolverOptions = {},
): (
  provider: DispatchTargetProvider,
  taskCategory?: DispatchTaskCategory,
  explicitModelId?: string | null,
) => Promise<string> {
  return (provider, taskCategory = "backend_standard", explicitModelId) =>
    resolveDefaultModelForProviderAsync({ provider, taskCategory, explicitModelId }, options);
}

type RouteRequestSubset = Pick<
  DispatchThreadRequest,
  | "prompt"
  | "callerKind"
  | "taskCategory"
  | "provider"
  | "modelId"
  | "reasoningEffort"
  | "explicitAntigravityRequested"
>;

/**
 * Parameter Backdoor & Difficulty Router:
 * Emits structured `{ provider, modelId, reasoningEffort }` bypassing GUI dropdown manipulation.
 */
export class TaskDispatchRouter {
  private readonly defaultRemoteAutomatedProvider: "codex" | "claudeAgent" | "opencode";
  private readonly resolverOptions: DynamicDefaultModelResolverOptions;
  private readonly resolveModelDynamic: ReturnType<typeof createDynamicDefaultModelResolver>;
  private readonly resolveModelDynamicAsync: ReturnType<
    typeof createDynamicDefaultModelResolverAsync
  >;

  constructor(options: TaskDispatchRouterOptions = {}) {
    this.defaultRemoteAutomatedProvider = options.defaultRemoteAutomatedProvider ?? "codex";
    this.resolverOptions = options;
    this.resolveModelDynamic = createDynamicDefaultModelResolver(this.resolverOptions);
    this.resolveModelDynamicAsync = createDynamicDefaultModelResolverAsync(this.resolverOptions);
  }

  inferCategory(prompt: string): DispatchTaskCategory {
    if (BACKEND_HARD_RE.test(prompt)) {
      return "backend_hard";
    }
    if (PLANNING_RE.test(prompt)) {
      return "planning";
    }
    if (FRONTEND_RE.test(prompt)) {
      return "frontend";
    }
    return "backend_standard";
  }

  resolveDefaultModelFor(
    provider: DispatchTargetProvider,
    taskCategory: DispatchTaskCategory = "backend_standard",
    explicitModelId?: string | null,
  ): string {
    return this.resolveModelDynamic(provider, taskCategory, explicitModelId);
  }

  resolveDefaultModelForAsync(
    provider: DispatchTargetProvider,
    taskCategory: DispatchTaskCategory = "backend_standard",
    explicitModelId?: string | null,
  ): Promise<string> {
    return this.resolveModelDynamicAsync(provider, taskCategory, explicitModelId);
  }

  private resolveRoutePlan(request: RouteRequestSubset): {
    readonly provider: string;
    readonly taskCategory: DispatchTaskCategory;
    readonly explicitAntigravityRequested: boolean;
    readonly routeKind: "explicit" | "explicit_agy" | "difficulty" | "human_agy" | "automated";
  } {
    const taskCategory: DispatchTaskCategory =
      request.taskCategory && request.taskCategory !== "general"
        ? request.taskCategory
        : this.inferCategory(request.prompt);

    const explicitProviderRaw =
      typeof request.provider === "string" && request.provider.trim().length > 0
        ? canonicalizeProviderId(request.provider)
        : undefined;

    const explicitAntigravityRequested =
      request.explicitAntigravityRequested === true ||
      (explicitProviderRaw !== undefined && isAntigravityProvider(explicitProviderRaw)) ||
      (explicitProviderRaw === undefined && detectExplicitAntigravityPrompt(request.prompt));

    let provider: string;
    let routeKind: "explicit" | "explicit_agy" | "difficulty" | "human_agy" | "automated";

    if (explicitProviderRaw !== undefined) {
      provider = explicitProviderRaw;
      routeKind = "explicit";
    } else if (explicitAntigravityRequested) {
      provider = "antigravity";
      routeKind = "explicit_agy";
    } else if (taskCategory === "backend_hard" || taskCategory === "backend_standard") {
      provider = "codex";
      routeKind = "difficulty";
    } else if (request.callerKind === "human_desktop") {
      provider = "antigravity";
      routeKind = "human_agy";
    } else {
      provider = this.resolveAutomatedFallbackProvider(request.callerKind);
      routeKind = "automated";
    }

    return { provider, taskCategory, explicitAntigravityRequested, routeKind };
  }

  private buildRoutedTarget(
    plan: ReturnType<TaskDispatchRouter["resolveRoutePlan"]>,
    modelId: string,
    request: RouteRequestSubset,
  ): RoutedDispatchTarget {
    const reasoningEffort =
      request.reasoningEffort ?? defaultReasoningEffortFor(plan.provider, plan.taskCategory);

    let routeReason: string;
    if (plan.routeKind === "explicit") {
      routeReason = `Explicit provider override (${plan.provider}/${modelId}, effort=${reasoningEffort}).`;
    } else if (plan.routeKind === "explicit_agy") {
      routeReason = `Caller explicitly requested personal Antigravity (${modelId}); forwarded to AntigravityPolicyGuard.`;
    } else if (plan.routeKind === "difficulty") {
      routeReason = `Difficulty router: ${plan.taskCategory} -> ${plan.provider} / ${modelId} / ${reasoningEffort}.`;
    } else if (plan.routeKind === "human_agy") {
      routeReason = `Difficulty router: ${plan.taskCategory} from human_desktop -> antigravity / ${modelId}.`;
    } else {
      routeReason = `Difficulty router: ${plan.taskCategory} from non-desktop caller "${request.callerKind}" routed cleanly to automated worker ${plan.provider}/${modelId} without touching personal AGY.`;
    }

    return {
      provider: plan.provider,
      modelId,
      reasoningEffort,
      taskCategory: plan.taskCategory,
      explicitAntigravityRequested: plan.explicitAntigravityRequested,
      routeReason,
    };
  }

  route(request: RouteRequestSubset): RoutedDispatchTarget {
    const plan = this.resolveRoutePlan(request);
    const modelId = this.resolveModelDynamic(plan.provider, plan.taskCategory, request.modelId);
    return this.buildRoutedTarget(plan, modelId, request);
  }

  async routeAsync(request: RouteRequestSubset): Promise<RoutedDispatchTarget> {
    const plan = this.resolveRoutePlan(request);
    const modelId = await this.resolveModelDynamicAsync(
      plan.provider,
      plan.taskCategory,
      request.modelId,
    );
    return this.buildRoutedTarget(plan, modelId, request);
  }

  private resolveAutomatedFallbackProvider(
    _callerKind: DispatchCallerKind,
  ): "codex" | "claudeAgent" | "opencode" {
    return this.defaultRemoteAutomatedProvider;
  }
}
