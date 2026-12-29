import { existsSync, readdirSync, readFileSync } from "node:fs";
import { readdir as readdirAsync, readFile as readFileAsync } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import process from "node:process";
import {
  CANONICAL_PROVIDER_DISPLAY_NAMES,
  type PrismuxProviderProbeResponse,
  type PrismuxProviderProbeSnapshot,
  type ProviderAuthMode,
  type ProviderAuthSource,
  type ProviderProbeStatus,
} from "@prismux/protocol";
import type { CoreRpcClient, CoreProviderSummary } from "../core/CoreRpcClient.js";
import {
  CLI_DISCOVERY_NEGATIVE_TTL_MS,
  CLI_DISCOVERY_POSITIVE_TTL_MS,
  DEFAULT_DIAGNOSTICS_CLI_TIMEOUT_MS,
  clearCliDiscoveryCaches,
  defaultCliProbe,
  findPackagedAntigravityCli,
  findPackagedAntigravityCliAsync,
  findPackagedDshDesktopCli,
  findPackagedDshDesktopCliAsync,
  getDefaultCliExtraDirs,
  isPlaceholderDshVersion,
  locateCliBinaryFastAsync,
  locateCliBinaryFastSync,
  resolveDshInstalledVersionFastAsync,
  resolveDshInstalledVersionFastSync,
  type CliProbeResult,
} from "./CliBinaryDiscovery.js";
import {
  findExecutableOnPath,
  refreshWindowsEnvironmentFromRegistry,
  type WindowsEnvRefreshResult,
} from "./WindowsEnvRefresh.js";

const SERVER_AUTH_RPC_TIMEOUT_MS = 350;
const SERVER_AUTH_SUCCESS_TTL_MS = 5_000;
const SERVER_AUTH_FAILURE_BACKOFF_MS = 60_000;
const PROBE_ALL_CONCURRENCY_LIMIT = 3;
const TIMED_OUT_INSTALLED_CACHE_TTL_MS = 30_000;

export const AUTH_LABEL_API_CUSTOM = "API / 自定义端点注入（已放行）" as const;
export const AUTH_LABEL_CCS_MAGPIE = AUTH_LABEL_API_CUSTOM;
export const AUTH_LABEL_API_KEY = "API Key（已放行）" as const;
export const AUTH_LABEL_CLOUD_IAM = "云厂商 API / IAM（已放行）" as const;
export const AUTH_LABEL_LOCAL_RUNTIME = "本地运行时（已放行）" as const;
export const AUTH_LABEL_AGY_OFFICIAL_CLI = "官方 agy CLI（Gemini 单人免签已放行）" as const;
export const AUTH_LABEL_CODEX_CHATGPT_OAUTH = "ChatGPT 订阅 OAuth（单人免签已放行）" as const;
export const AUTH_LABEL_GOOGLE_AI_ULTRA_OAUTH = "Google AI Ultra（单人协作已放行）" as const;
export const AUTH_LABEL_GOOGLE_PERSONAL_OAUTH = "Google 个人订阅 OAuth（单人协作已放行）" as const;
export const AUTH_LABEL_SUBSCRIPTION_OAUTH = "官方个人订阅 OAuth（默认锁定）" as const;
export const AUTH_LABEL_UNAUTHENTICATED = "未登录 / 未配置鉴权" as const;
export const AUTH_LABEL_NOT_INSTALLED = "未安装 CLI" as const;
export const AUTH_LABEL_UNKNOWN_ALLOWED = "未检测到个人订阅态（已放行）" as const;

export interface ProviderProbeSpec {
  readonly providerId: string;
  readonly displayName: string;
  readonly command: string;
  readonly args: readonly string[];
  readonly diagId: string;
  readonly diagName: string;
  readonly fixAction: string;
  readonly fixCommand: string;
}

export const PRISMUX_PROBE_PROVIDER_SPECS: readonly ProviderProbeSpec[] = [
  {
    providerId: "antigravity",
    displayName: `${CANONICAL_PROVIDER_DISPLAY_NAMES.antigravity} (agy)`,
    command: "agy",
    args: ["--version"],
    diagId: "provider.agy",
    diagName: `${CANONICAL_PROVIDER_DISPLAY_NAMES.antigravity} CLI (agy · 纯 ACP)`,
    fixAction: "安装本机 agy CLI 并运行 ACP 登录",
    fixCommand: "agy acp --login",
  },
  {
    providerId: "claudeAgent",
    displayName: `${CANONICAL_PROVIDER_DISPLAY_NAMES.claudeAgent} (claude)`,
    command: "claude",
    args: ["--version"],
    diagId: "provider.claude",
    diagName: `${CANONICAL_PROVIDER_DISPLAY_NAMES.claudeAgent} CLI (claude)`,
    fixAction: `安装官方 ${CANONICAL_PROVIDER_DISPLAY_NAMES.claudeAgent} CLI`,
    fixCommand: "npm install -g @anthropic-ai/claude-code",
  },
  {
    providerId: "codex",
    displayName: `${CANONICAL_PROVIDER_DISPLAY_NAMES.codex} (codex)`,
    command: "codex",
    args: ["--version"],
    diagId: "provider.codex",
    diagName: `${CANONICAL_PROVIDER_DISPLAY_NAMES.codex} CLI (codex)`,
    fixAction: `安装官方 ${CANONICAL_PROVIDER_DISPLAY_NAMES.codex} CLI`,
    fixCommand: "npm install -g @openai/codex",
  },
  {
    providerId: "dsh",
    displayName: `${CANONICAL_PROVIDER_DISPLAY_NAMES.dsh} (dsh)`,
    command: "dsh",
    args: ["--version"],
    diagId: "provider.dsh",
    diagName: `${CANONICAL_PROVIDER_DISPLAY_NAMES.dsh} CLI (dsh · ACP)`,
    fixAction: `检查本机 ${CANONICAL_PROVIDER_DISPLAY_NAMES.dsh}（官方 Desktop / DSH NEXT / DSH Desktop / dsh CLI）安装`,
    fixCommand: "dsh --version",
  },
  {
    providerId: "gemini",
    displayName: `${CANONICAL_PROVIDER_DISPLAY_NAMES.gemini} (gemini)`,
    command: "gemini",
    args: ["--version"],
    diagId: "provider.gemini",
    diagName: `${CANONICAL_PROVIDER_DISPLAY_NAMES.gemini} (gemini)`,
    fixAction: `安装官方 ${CANONICAL_PROVIDER_DISPLAY_NAMES.gemini}`,
    fixCommand: "npm install -g @google/gemini-cli",
  },
  {
    providerId: "opencode",
    displayName: `${CANONICAL_PROVIDER_DISPLAY_NAMES.opencode} (opencode)`,
    command: "opencode",
    args: ["--version"],
    diagId: "provider.opencode",
    diagName: `${CANONICAL_PROVIDER_DISPLAY_NAMES.opencode} CLI (opencode)`,
    fixAction: `安装 ${CANONICAL_PROVIDER_DISPLAY_NAMES.opencode} CLI`,
    fixCommand: "npm install -g opencode-ai",
  },
  {
    providerId: "pi",
    displayName: `${CANONICAL_PROVIDER_DISPLAY_NAMES.pi} (pi)`,
    command: "pi",
    args: ["--version"],
    diagId: "provider.pi",
    diagName: `${CANONICAL_PROVIDER_DISPLAY_NAMES.pi} CLI (pi)`,
    fixAction: `安装 ${CANONICAL_PROVIDER_DISPLAY_NAMES.pi} CLI`,
    fixCommand: "npm install -g @earendil-works/pi-coding-agent",
  },
] as const;

export interface CachedProviderModelEntry {
  readonly slug: string;
  readonly isDefault?: boolean;
}

export interface ServerProviderAuthMetadata {
  status?: "authenticated" | "unauthenticated" | "unknown" | string;
  type?: string | null;
  label?: string | null;
  endpoint?: string | null;
  subscriptionType?: string | null;
  apiProvider?: string | null;
  apiKeySource?: string | null;
  authMethod?: string | null;
  requiresOpenaiAuth?: boolean | null;
  accountType?: string | null;
  launchCommand?: string | null;
  models?: readonly (
    | string
    | {
        readonly slug?: string;
        readonly id?: string;
        readonly model?: string;
        readonly isDefault?: boolean;
      }
  )[];
}

export interface ProviderAuthClassificationInput {
  providerId: string;
  installed: boolean;
  binaryPath?: string | null;
  launchCommand?: string | null;
  env?: Record<string, string | undefined>;
  homeDir?: string;
  workspacePath?: string;
  platform?: NodeJS.Platform;
  serverAuth?: ServerProviderAuthMetadata | null;
}

export interface ProviderAuthClassificationResult {
  authMode: ProviderAuthMode;
  authSource: ProviderAuthSource;
  endpoint: string | null;
  authLabel: string;
  explicitlyUnauthenticated: boolean;
}

export interface PrismuxProviderProbeServiceOptions {
  coreRpcClient?: CoreRpcClient;
  /** Optional Prismux dataDir (e.g. `~/.prismux`) to read non-secret `<dataDir>/caches/*.json` server provider snapshots when Core RPC is on `effect_rpc`. */
  dataDir?: string;
  /** Optional uniform TTL override (used by tests); defaults to 10m positive / 5m negative. */
  cacheTtlMs?: number;
  positiveCacheTtlMs?: number;
  negativeCacheTtlMs?: number;
  cliTimeoutMs?: number;
  env?: Record<string, string | undefined>;
  homeDir?: string;
  workspacePath?: string;
  platform?: NodeJS.Platform;
  now?: () => number;
  /** Optional configured/enabled provider IDs to scope probes unless `includeAll: true`. */
  configuredProviders?: readonly string[] | (() => readonly string[] | null | undefined);
  refreshEnv?: () => Promise<WindowsEnvRefreshResult | void> | void;
  cliProbe?: (command: string, args: string[], timeoutMs: number) => Promise<CliProbeResult>;
  locateExecutable?: (
    command: string,
    env: Record<string, string | undefined>,
    platform: NodeJS.Platform,
  ) => string | null;
  serverAuthResolver?: () => Promise<Partial<Record<string, ServerProviderAuthMetadata>>>;
}

const PROVIDER_ALIAS_MAP: Readonly<Record<string, string>> = {
  antigravity: "antigravity",
  agy: "antigravity",
  "antigravity-cli": "antigravity",
  antigravity_cli: "antigravity",
  "google-antigravity": "antigravity",
  google_antigravity: "antigravity",
  "personal-antigravity": "antigravity",
  "personal-agy": "antigravity",
  claudeagent: "claudeAgent",
  "claude-agent": "claudeAgent",
  claude_agent: "claudeAgent",
  claude: "claudeAgent",
  cc: "claudeAgent",
  "claude-code": "claudeAgent",
  claudecode: "claudeAgent",
  claude_code: "claudeAgent",
  codex: "codex",
  "openai-codex": "codex",
  openai_codex: "codex",
  dsh: "dsh",
  "dsh-next": "dsh",
  dsh_next: "dsh",
  "deepseek-harness": "dsh",
  gemini: "gemini",
  "gemini-cli": "gemini",
  gemini_cli: "gemini",
  "gemini-api": "gemini",
  gemini_api: "gemini",
  opencode: "opencode",
  "open-code": "opencode",
  open_code: "opencode",
  pi: "pi",
  "pi-coding-agent": "pi",
  "pi-acp": "pi",
  omp: "pi",
  "@earendil-works/pi-coding-agent": "pi",
  "@mariozechner/pi-coding-agent": "pi",
  local: "local",
  ollama: "local",
  lmstudio: "local",
  "lm-studio": "local",
  vllm: "local",
  llamacpp: "local",
};

export function canonicalizeProbeProviderId(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed.length === 0) {
    return trimmed;
  }
  const lower = trimmed.toLowerCase();
  if (Object.hasOwn(PROVIDER_ALIAS_MAP, lower)) {
    return PROVIDER_ALIAS_MAP[lower]!;
  }
  if (/^(?:antigravity|agy)(?:[-_:\s].*)?$/i.test(lower)) {
    return "antigravity";
  }
  return trimmed;
}

function getEnvValue(
  env: Record<string, string | undefined>,
  key: string,
  platform: NodeJS.Platform = process.platform,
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

function hasEnvValue(
  env: Record<string, string | undefined>,
  key: string,
  platform: NodeJS.Platform = process.platform,
): boolean {
  return getEnvValue(env, key, platform) !== undefined;
}

function isTruthyEnvValue(
  env: Record<string, string | undefined>,
  key: string,
  platform: NodeJS.Platform = process.platform,
): boolean {
  const val = getEnvValue(env, key, platform)?.toLowerCase();
  return val === "1" || val === "true" || val === "yes" || val === "on";
}

function hasCcsOrMagpieEnvKeys(env: Record<string, string | undefined>): boolean {
  for (const [key, value] of Object.entries(env)) {
    if (typeof value !== "string" || value.trim().length === 0) {
      continue;
    }
    const upper = key.toUpperCase();
    if (
      upper.startsWith("CCS_") ||
      upper.startsWith("MAGPIE_") ||
      upper === "CLAUDE_CODE_SWITCHER"
    ) {
      return true;
    }
  }
  return false;
}

/**
 * Strips any embedded userinfo, query string, or fragment from an endpoint URL
 * so secrets in URLs can never leak into snapshots or logs.
 */
export function sanitizeEndpointUrl(raw: string | null | undefined): string | null {
  if (typeof raw !== "string") {
    return null;
  }
  const trimmed = raw.trim();
  if (trimmed.length === 0) {
    return null;
  }
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      return null;
    }
    const cleanPath = parsed.pathname.replace(/\/+$/, "");
    return cleanPath.length > 0 && cleanPath !== "/"
      ? `${parsed.origin}${cleanPath}`
      : parsed.origin;
  } catch {
    return null;
  }
}

function isOfficialAnthropicHost(endpoint: string): boolean {
  try {
    const host = new URL(endpoint).hostname.toLowerCase();
    return host === "api.anthropic.com" || host === "anthropic.com";
  } catch {
    return false;
  }
}

function isOfficialOpenAiHost(endpoint: string): boolean {
  try {
    const host = new URL(endpoint).hostname.toLowerCase();
    return host === "api.openai.com" || host === "chatgpt.com";
  } catch {
    return false;
  }
}

function isOfficialGoogleGeminiHost(endpoint: string): boolean {
  try {
    const host = new URL(endpoint).hostname.toLowerCase();
    return host === "generativelanguage.googleapis.com" || host === "aiplatform.googleapis.com";
  } catch {
    return false;
  }
}

function isLocalRuntimeEndpoint(endpoint: string | null): boolean {
  if (!endpoint) {
    return false;
  }
  try {
    const parsed = new URL(endpoint);
    const host = parsed.hostname.toLowerCase();
    const port = parsed.port;
    if (host === "127.0.0.1" || host === "localhost" || host === "::1" || host === "[::1]") {
      return port === "11434" || port === "1234" || port === "8080" || port === "11435";
    }
    return false;
  } catch {
    return false;
  }
}

const CCS_MAGPIE_TOKEN_RE = /(?:^|[\s\\/:._-])(?:ccs|magpie)(?:[\s\\/:._-]|$)/i;

function mentionsCcsOrMagpie(raw: string | null | undefined): boolean {
  if (typeof raw !== "string" || raw.trim().length === 0) {
    return false;
  }
  return CCS_MAGPIE_TOKEN_RE.test(raw);
}

function isLocalhostEndpoint(endpoint: string | null): boolean {
  if (!endpoint) {
    return false;
  }
  try {
    const host = new URL(endpoint).hostname.toLowerCase();
    return host === "127.0.0.1" || host === "localhost" || host === "::1" || host === "[::1]";
  } catch {
    return false;
  }
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

interface ClaudeSettingsSignals {
  baseUrl: string | null;
  hasApiKey: boolean;
  hasAuthToken: boolean;
  hasApiKeyHelper: boolean;
  usesCloudIam: boolean;
  hasCcsOrMagpieMarker: boolean;
}

function applyClaudeSettingsRecord(
  parsed: unknown,
  acc: {
    baseUrl: string | null;
    hasApiKey: boolean;
    hasAuthToken: boolean;
    hasApiKeyHelper: boolean;
    usesCloudIam: boolean;
    hasCcsOrMagpieMarker: boolean;
  },
): void {
  if (!isPlainRecord(parsed)) {
    return;
  }
  if (typeof parsed["apiKeyHelper"] === "string" && parsed["apiKeyHelper"].trim().length > 0) {
    acc.hasApiKeyHelper = true;
    if (mentionsCcsOrMagpie(parsed["apiKeyHelper"])) {
      acc.hasCcsOrMagpieMarker = true;
    }
  }
  const settingsEnv = isPlainRecord(parsed["env"]) ? parsed["env"] : null;
  if (settingsEnv) {
    const rawUrl =
      typeof settingsEnv["ANTHROPIC_BASE_URL"] === "string"
        ? settingsEnv["ANTHROPIC_BASE_URL"]
        : typeof settingsEnv["ANTHROPIC_API_URL"] === "string"
          ? settingsEnv["ANTHROPIC_API_URL"]
          : undefined;
    const sanitized = sanitizeEndpointUrl(rawUrl);
    if (sanitized !== null) {
      acc.baseUrl = sanitized;
      if (mentionsCcsOrMagpie(sanitized)) {
        acc.hasCcsOrMagpieMarker = true;
      }
    }
    if (
      typeof settingsEnv["ANTHROPIC_API_KEY"] === "string" &&
      settingsEnv["ANTHROPIC_API_KEY"].trim().length > 0
    ) {
      acc.hasApiKey = true;
    }
    if (
      typeof settingsEnv["ANTHROPIC_AUTH_TOKEN"] === "string" &&
      settingsEnv["ANTHROPIC_AUTH_TOKEN"].trim().length > 0
    ) {
      acc.hasAuthToken = true;
    }
    for (const cloudKey of [
      "CLAUDE_CODE_USE_BEDROCK",
      "CLAUDE_CODE_USE_VERTEX",
      "CLAUDE_CODE_USE_FOUNDRY",
    ]) {
      const val = String(settingsEnv[cloudKey] ?? "")
        .trim()
        .toLowerCase();
      if (val === "1" || val === "true" || val === "yes") {
        acc.usesCloudIam = true;
      }
    }
    for (const [k, v] of Object.entries(settingsEnv)) {
      if (
        typeof v === "string" &&
        v.trim().length > 0 &&
        (k.toUpperCase().startsWith("CCS_") || k.toUpperCase().startsWith("MAGPIE_"))
      ) {
        acc.hasCcsOrMagpieMarker = true;
      }
    }
  }
}

function getClaudeSettingsCandidateFiles(options: {
  homeDir: string;
  env: Record<string, string | undefined>;
  workspacePath?: string;
  platform: NodeJS.Platform;
}): string[] {
  const claudeConfigDir =
    getEnvValue(options.env, "CLAUDE_CONFIG_DIR", options.platform) ??
    join(options.homeDir, ".claude");
  return [
    join(claudeConfigDir, "settings.json"),
    ...(options.workspacePath
      ? [
          join(options.workspacePath, ".claude", "settings.json"),
          join(options.workspacePath, ".claude", "settings.local.json"),
        ]
      : []),
  ];
}

/**
 * Reads ONLY non-secret routing & presence signals from Claude Code settings.json files.
 * Security floor: NEVER reads `.credentials.json`, keyrings, or cookies; NEVER returns token values.
 */
function readClaudeSettingsSignals(options: {
  homeDir: string;
  env: Record<string, string | undefined>;
  workspacePath?: string;
  platform: NodeJS.Platform;
}): ClaudeSettingsSignals {
  const candidateFiles = getClaudeSettingsCandidateFiles(options);
  const acc: ClaudeSettingsSignals = {
    baseUrl: null,
    hasApiKey: false,
    hasAuthToken: false,
    hasApiKeyHelper: false,
    usesCloudIam: false,
    hasCcsOrMagpieMarker: false,
  };

  for (const filePath of candidateFiles) {
    if (!existsSync(filePath)) {
      continue;
    }
    try {
      const parsed = JSON.parse(readFileSync(filePath, "utf8")) as unknown;
      applyClaudeSettingsRecord(parsed, acc);
    } catch {
      // Ignore unreadable or invalid settings JSON cleanly.
    }
  }

  return acc;
}

/**
 * Asynchronous non-blocking counterpart to `readClaudeSettingsSignals` using `fs/promises.readFile`.
 */
async function readClaudeSettingsSignalsAsync(options: {
  homeDir: string;
  env: Record<string, string | undefined>;
  workspacePath?: string;
  platform: NodeJS.Platform;
}): Promise<ClaudeSettingsSignals> {
  const candidateFiles = getClaudeSettingsCandidateFiles(options);
  const rawContents = await Promise.all(
    candidateFiles.map(async (filePath) => {
      try {
        return await readFileAsync(filePath, "utf8");
      } catch {
        return null;
      }
    }),
  );
  const acc: ClaudeSettingsSignals = {
    baseUrl: null,
    hasApiKey: false,
    hasAuthToken: false,
    hasApiKeyHelper: false,
    usesCloudIam: false,
    hasCcsOrMagpieMarker: false,
  };

  for (const raw of rawContents) {
    if (raw === null) {
      continue;
    }
    try {
      const parsed = JSON.parse(raw) as unknown;
      applyClaudeSettingsRecord(parsed, acc);
    } catch {
      // Ignore invalid settings JSON cleanly.
    }
  }

  return acc;
}

interface CodexConfigTomlSignals {
  modelProvider: string | null;
  openaiBaseUrl: string | null;
  providerBaseUrl: string | null;
  requiresOpenaiAuth: boolean | null;
  hasCustomProvider: boolean;
  hasCcsOrMagpieMarker: boolean;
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
    return cleaned.slice(1, -1).trim();
  }
  return cleaned.length > 0 ? cleaned : null;
}

function parseTomlScalarBoolean(raw: string): boolean | null {
  const cleaned = stripTomlInlineComment(raw).toLowerCase();
  if (cleaned === "true") return true;
  if (cleaned === "false") return false;
  return null;
}

/**
 * Reads ONLY non-secret routing fields (`model_provider`, `openai_base_url`,
 * `[model_providers.<id>].base_url`, `requires_openai_auth`) from `~/.codex/config.toml`.
 * Security floor: NEVER reads `auth.json` or any OAuth/token/API-key secrets.
 */
export function parseCodexRoutingConfigToml(content: string): CodexConfigTomlSignals {
  let currentSection = "";
  let modelProvider: string | null = null;
  let openaiBaseUrl: string | null = null;
  let rootRequiresOpenaiAuth: boolean | null = null;
  const providerTables = new Map<
    string,
    { baseUrl: string | null; requiresOpenaiAuth: boolean | null }
  >();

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
    const eqIdx = trimmed.indexOf("=");
    if (eqIdx <= 0) {
      continue;
    }
    const key = trimmed
      .slice(0, eqIdx)
      .trim()
      .replace(/^['"]|['"]$/g, "");
    const rawVal = trimmed.slice(eqIdx + 1).trim();

    if (currentSection === "") {
      if (key === "model_provider") {
        const val = parseTomlScalarString(rawVal);
        if (val) modelProvider = val;
      } else if (key === "openai_base_url") {
        const val = parseTomlScalarString(rawVal);
        openaiBaseUrl = sanitizeEndpointUrl(val);
      } else if (key === "requires_openai_auth") {
        rootRequiresOpenaiAuth = parseTomlScalarBoolean(rawVal);
      }
      continue;
    }

    const mpMatch = /^model_providers\.(?:"([^"]+)"|'([^']+)'|([A-Za-z0-9_-]+))$/.exec(
      currentSection,
    );
    if (mpMatch !== null) {
      const providerKey = mpMatch[1] ?? mpMatch[2] ?? mpMatch[3] ?? "";
      if (!providerKey) continue;
      const entry = providerTables.get(providerKey) ?? {
        baseUrl: null,
        requiresOpenaiAuth: null,
      };
      if (key === "base_url") {
        const val = parseTomlScalarString(rawVal);
        entry.baseUrl = sanitizeEndpointUrl(val);
      } else if (key === "requires_openai_auth") {
        entry.requiresOpenaiAuth = parseTomlScalarBoolean(rawVal);
      }
      providerTables.set(providerKey, entry);
    }
  }

  const normalizedProvider = modelProvider?.trim() || null;
  const selectedTable = normalizedProvider ? providerTables.get(normalizedProvider) : undefined;
  const hasCustomProvider =
    normalizedProvider !== null && normalizedProvider.toLowerCase() !== "openai";
  const providerBaseUrl = selectedTable?.baseUrl ?? null;
  const requiresOpenaiAuth = selectedTable?.requiresOpenaiAuth ?? rootRequiresOpenaiAuth;

  const hasCcsOrMagpieMarker =
    mentionsCcsOrMagpie(normalizedProvider) ||
    mentionsCcsOrMagpie(providerBaseUrl) ||
    mentionsCcsOrMagpie(openaiBaseUrl);

  return {
    modelProvider: normalizedProvider,
    openaiBaseUrl,
    providerBaseUrl,
    requiresOpenaiAuth,
    hasCustomProvider,
    hasCcsOrMagpieMarker,
  };
}

const EMPTY_CODEX_CONFIG_SIGNALS: CodexConfigTomlSignals = {
  modelProvider: null,
  openaiBaseUrl: null,
  providerBaseUrl: null,
  requiresOpenaiAuth: null,
  hasCustomProvider: false,
  hasCcsOrMagpieMarker: false,
};

function readCodexConfigSignals(options: {
  homeDir: string;
  env: Record<string, string | undefined>;
  platform: NodeJS.Platform;
}): CodexConfigTomlSignals {
  const codexHome =
    getEnvValue(options.env, "CODEX_HOME", options.platform) ?? join(options.homeDir, ".codex");
  const configPath = join(codexHome, "config.toml");
  if (!existsSync(configPath)) {
    return { ...EMPTY_CODEX_CONFIG_SIGNALS };
  }
  try {
    return parseCodexRoutingConfigToml(readFileSync(configPath, "utf8"));
  } catch {
    return { ...EMPTY_CODEX_CONFIG_SIGNALS };
  }
}

async function readCodexConfigSignalsAsync(options: {
  homeDir: string;
  env: Record<string, string | undefined>;
  platform: NodeJS.Platform;
}): Promise<CodexConfigTomlSignals> {
  const codexHome =
    getEnvValue(options.env, "CODEX_HOME", options.platform) ?? join(options.homeDir, ".codex");
  const configPath = join(codexHome, "config.toml");
  try {
    const content = await readFileAsync(configPath, "utf8");
    return parseCodexRoutingConfigToml(content);
  } catch {
    return { ...EMPTY_CODEX_CONFIG_SIGNALS };
  }
}

function normalizeToken(value: string | null | undefined): string {
  return (value ?? "").toLowerCase().replace(/[\s_-]+/g, "");
}

export type SubscriptionOAuthVendorKind =
  | "codex_chatgpt"
  | "google_personal"
  | "anthropic_claude"
  | "unknown_oauth";

const GOOGLE_PERSONAL_SUB_PROVIDERS = new Set([
  "google-ai-ultra",
  "google-gemini-cli",
  "antigravity",
  "google-antigravity",
  "google-oauth",
]);

const CODEX_CHATGPT_SUB_PROVIDERS = new Set([
  "openai-codex",
  "chatgpt",
  "codex-oauth",
  "openai-oauth",
]);

const ANTHROPIC_CLAUDE_SUB_PROVIDERS = new Set([
  "anthropic-oauth",
  "claude-oauth",
  "claude-pro",
  "claude-max",
]);

function extractSubProviderFromSlug(raw: string | null | undefined): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim().toLowerCase();
  const slash = trimmed.indexOf("/");
  return slash > 0 ? trimmed.slice(0, slash) : null;
}

/**
 * Classifies which upstream vendor backs a `subscription_oauth` provider/model
 * so Daemon guards and Web UI apply identical 2026 official ToS rules.
 */
export function classifySubscriptionOAuthVendor(input: {
  readonly providerId: string;
  readonly targetModelId?: string | null | undefined;
  readonly authLabel?: string | null | undefined;
  readonly subscriptionType?: string | null | undefined;
  readonly catalogModels?: readonly string[] | undefined;
}): SubscriptionOAuthVendorKind {
  const canonical = canonicalizeProbeProviderId(input.providerId);
  if (canonical === "codex") {
    return "codex_chatgpt";
  }
  if (canonical === "claudeAgent") {
    return "anthropic_claude";
  }
  if (canonical === "gemini") {
    return "google_personal";
  }

  const targetSub = extractSubProviderFromSlug(input.targetModelId);
  if (targetSub !== null) {
    if (
      ANTHROPIC_CLAUDE_SUB_PROVIDERS.has(targetSub) ||
      targetSub === "anthropic" ||
      targetSub === "claude"
    ) {
      return "anthropic_claude";
    }
    if (CODEX_CHATGPT_SUB_PROVIDERS.has(targetSub) || targetSub === "openai") {
      return "codex_chatgpt";
    }
    if (
      GOOGLE_PERSONAL_SUB_PROVIDERS.has(targetSub) ||
      targetSub === "google" ||
      targetSub === "gemini"
    ) {
      return "google_personal";
    }
  }

  const catalogSubs = (input.catalogModels ?? [])
    .map(extractSubProviderFromSlug)
    .filter((sub): sub is string => sub !== null);
  const subTypeNorm = normalizeToken(input.subscriptionType);
  const labelLower = (input.authLabel ?? "").toLowerCase();

  if (
    catalogSubs.some((sub) => ANTHROPIC_CLAUDE_SUB_PROVIDERS.has(sub)) ||
    subTypeNorm.includes("claude") ||
    subTypeNorm.includes("anthropic")
  ) {
    return "anthropic_claude";
  }
  if (
    catalogSubs.some((sub) => GOOGLE_PERSONAL_SUB_PROVIDERS.has(sub)) ||
    subTypeNorm.startsWith("google") ||
    subTypeNorm.includes("antigravity") ||
    labelLower.includes("google ai ultra") ||
    labelLower.includes("google 个人订阅")
  ) {
    return "google_personal";
  }
  if (
    catalogSubs.some((sub) => CODEX_CHATGPT_SUB_PROVIDERS.has(sub)) ||
    subTypeNorm.includes("chatgpt") ||
    subTypeNorm.includes("codex") ||
    labelLower.includes("chatgpt")
  ) {
    return "codex_chatgpt";
  }
  if (catalogSubs.some((sub) => sub === "anthropic" || sub === "claude")) {
    return "anthropic_claude";
  }
  if (catalogSubs.some((sub) => sub === "google" || sub === "gemini")) {
    return "google_personal";
  }
  if (catalogSubs.some((sub) => sub === "openai")) {
    return "codex_chatgpt";
  }

  return "unknown_oauth";
}

function resolveMultiUpstreamOAuthLabel(input: {
  readonly catalogSubs: readonly string[];
  readonly hasUnbackedAnthropic: boolean;
  readonly hasUnbackedGoogle: boolean;
  readonly hasUnbackedOpenAi: boolean;
  readonly subscriptionType?: string | null | undefined;
}): string {
  const subTypeNorm = normalizeToken(input.subscriptionType);
  if (
    input.catalogSubs.some((sub) => ANTHROPIC_CLAUDE_SUB_PROVIDERS.has(sub)) ||
    input.hasUnbackedAnthropic ||
    subTypeNorm.includes("claude") ||
    subTypeNorm.includes("anthropic")
  ) {
    return AUTH_LABEL_SUBSCRIPTION_OAUTH;
  }
  if (input.catalogSubs.includes("google-ai-ultra") || subTypeNorm === "googleaiultra") {
    return AUTH_LABEL_GOOGLE_AI_ULTRA_OAUTH;
  }
  if (
    input.catalogSubs.some((sub) => GOOGLE_PERSONAL_SUB_PROVIDERS.has(sub)) ||
    input.hasUnbackedGoogle ||
    subTypeNorm.startsWith("google") ||
    subTypeNorm.includes("antigravity")
  ) {
    return AUTH_LABEL_GOOGLE_PERSONAL_OAUTH;
  }
  if (
    input.catalogSubs.some((sub) => CODEX_CHATGPT_SUB_PROVIDERS.has(sub)) ||
    input.hasUnbackedOpenAi ||
    subTypeNorm.includes("chatgpt") ||
    subTypeNorm.includes("codex")
  ) {
    return AUTH_LABEL_CODEX_CHATGPT_OAUTH;
  }
  return AUTH_LABEL_SUBSCRIPTION_OAUTH;
}

function isClaudeApiOrCloudServerAuth(serverAuth: ServerProviderAuthMetadata | null | undefined): {
  kind: "cloud_iam" | "custom_endpoint" | "api_key" | null;
  endpoint: string | null;
} {
  if (!serverAuth) {
    return { kind: null, endpoint: null };
  }
  const typeNorm = normalizeToken(serverAuth.type);
  const apiProviderNorm = normalizeToken(serverAuth.apiProvider);
  const authMethodNorm = normalizeToken(serverAuth.authMethod);
  const cleanEndpoint = sanitizeEndpointUrl(serverAuth.endpoint);

  if (
    typeNorm === "bedrock" ||
    typeNorm === "vertex" ||
    typeNorm === "foundry" ||
    typeNorm === "cloudiam" ||
    apiProviderNorm === "bedrock" ||
    apiProviderNorm === "vertex" ||
    apiProviderNorm === "foundry"
  ) {
    return { kind: "cloud_iam", endpoint: cleanEndpoint };
  }

  if (
    typeNorm === "customendpoint" ||
    (cleanEndpoint !== null && !isOfficialAnthropicHost(cleanEndpoint))
  ) {
    return { kind: "custom_endpoint", endpoint: cleanEndpoint };
  }

  if (
    typeNorm === "apikey" ||
    typeNorm === "anthropicapikey" ||
    typeNorm === "anthropicauthtoken" ||
    authMethodNorm === "apikey" ||
    authMethodNorm === "anthropicapikey" ||
    authMethodNorm === "anthropicauthtoken" ||
    (typeof serverAuth.apiKeySource === "string" &&
      serverAuth.apiKeySource.trim().length > 0 &&
      serverAuth.apiKeySource.trim().toLowerCase() !== "none")
  ) {
    return { kind: "api_key", endpoint: cleanEndpoint };
  }

  return { kind: null, endpoint: cleanEndpoint };
}

function isClaudeExplicitSubscription(
  serverAuth: ServerProviderAuthMetadata | null | undefined,
): boolean {
  if (!serverAuth) {
    return false;
  }
  if (
    typeof serverAuth.subscriptionType === "string" &&
    serverAuth.subscriptionType.trim().length > 0
  ) {
    return true;
  }
  const typeNorm = normalizeToken(serverAuth.type);
  if (typeNorm.length === 0 || typeNorm === "unknown" || typeNorm === "none") {
    return false;
  }
  return (
    typeNorm === "oauth" ||
    typeNorm === "claudeoauth" ||
    typeNorm === "firstpartyoauth" ||
    typeNorm === "subscription" ||
    typeNorm === "subscriptionoauth" ||
    typeNorm === "free" ||
    typeNorm === "pro" ||
    typeNorm === "max" ||
    typeNorm === "max5" ||
    typeNorm === "max5x" ||
    typeNorm === "max20" ||
    typeNorm === "max20x" ||
    typeNorm === "ultra" ||
    typeNorm === "team" ||
    typeNorm === "enterprise" ||
    typeNorm.includes("subscription")
  );
}

function isCodexExplicitChatGptSubscription(
  serverAuth: ServerProviderAuthMetadata | null | undefined,
): boolean {
  if (!serverAuth) {
    return false;
  }
  const acctNorm = normalizeToken(serverAuth.accountType);
  if (acctNorm === "chatgpt" || acctNorm === "codexchatgpt") {
    return true;
  }
  const typeNorm = normalizeToken(serverAuth.type);
  if (
    typeNorm === "chatgpt" ||
    typeNorm === "codexchatgpt" ||
    typeNorm === "chatgptoauth" ||
    typeNorm === "officialoauth" ||
    typeNorm === "subscriptionoauth" ||
    typeNorm === "oauth" ||
    typeNorm.includes("chatgpt")
  ) {
    return true;
  }
  if (
    typeof serverAuth.subscriptionType === "string" &&
    serverAuth.subscriptionType.trim().length > 0
  ) {
    return true;
  }
  return false;
}

/**
 * Pure deterministic auth classifier with ZERO false positives on CCS / Magpie API injection.
 *
 * Security floor:
 * - Never reads plaintext OAuth token files, OS keyrings, or cookies.
 * - Never maps `auth.status === "unknown"` to `subscription_oauth`.
 */
export function classifyProviderAuth(
  input: ProviderAuthClassificationInput,
): ProviderAuthClassificationResult {
  const providerId = canonicalizeProbeProviderId(input.providerId);
  const env = input.env ?? process.env;
  const homeDir = input.homeDir ?? homedir();
  const platform = input.platform ?? process.platform;
  return classifyProviderAuthWithSignals(input, {
    providerId,
    env,
    platform,
    ...(providerId === "claudeAgent"
      ? {
          claudeSettings: readClaudeSettingsSignals({
            homeDir,
            env,
            workspacePath: input.workspacePath,
            platform,
          }),
        }
      : {}),
    ...(providerId === "codex"
      ? {
          codexConfig: readCodexConfigSignals({ homeDir, env, platform }),
        }
      : {}),
  });
}

/**
 * Asynchronous non-blocking counterpart to `classifyProviderAuth` using `fs/promises.readFile`.
 */
export async function classifyProviderAuthAsync(
  input: ProviderAuthClassificationInput,
): Promise<ProviderAuthClassificationResult> {
  const providerId = canonicalizeProbeProviderId(input.providerId);
  const env = input.env ?? process.env;
  const homeDir = input.homeDir ?? homedir();
  const platform = input.platform ?? process.platform;
  return classifyProviderAuthWithSignals(input, {
    providerId,
    env,
    platform,
    ...(providerId === "claudeAgent"
      ? {
          claudeSettings: await readClaudeSettingsSignalsAsync({
            homeDir,
            env,
            workspacePath: input.workspacePath,
            platform,
          }),
        }
      : {}),
    ...(providerId === "codex"
      ? {
          codexConfig: await readCodexConfigSignalsAsync({ homeDir, env, platform }),
        }
      : {}),
  });
}

function classifyProviderAuthWithSignals(
  input: ProviderAuthClassificationInput,
  ctx: {
    providerId: string;
    env: Record<string, string | undefined>;
    platform: NodeJS.Platform;
    claudeSettings?: ClaudeSettingsSignals;
    codexConfig?: CodexConfigTomlSignals;
  },
): ProviderAuthClassificationResult {
  const { providerId, env, platform } = ctx;
  const serverAuth = input.serverAuth ?? null;
  const explicitlyUnauthenticated = normalizeToken(serverAuth?.status) === "unauthenticated";

  const wrapperIsCcsOrMagpie =
    mentionsCcsOrMagpie(input.launchCommand) ||
    mentionsCcsOrMagpie(serverAuth?.launchCommand) ||
    mentionsCcsOrMagpie(input.binaryPath);
  const envHasCcsOrMagpie = hasCcsOrMagpieEnvKeys(env);

  // ── 1. Claude Code (`claudeAgent` / `cc`) ─────────────────────────────────
  if (providerId === "claudeAgent") {
    const settings = ctx.claudeSettings ?? {
      baseUrl: null,
      hasApiKey: false,
      hasAuthToken: false,
      hasApiKeyHelper: false,
      usesCloudIam: false,
      hasCcsOrMagpieMarker: false,
    };
    const envBaseUrl = sanitizeEndpointUrl(
      getEnvValue(env, "ANTHROPIC_BASE_URL", platform) ??
        getEnvValue(env, "ANTHROPIC_API_URL", platform),
    );
    const serverSignal = isClaudeApiOrCloudServerAuth(serverAuth);
    const effectiveEndpoint = envBaseUrl ?? settings.baseUrl ?? serverSignal.endpoint ?? null;

    const envCloudIam =
      isTruthyEnvValue(env, "CLAUDE_CODE_USE_BEDROCK", platform) ||
      isTruthyEnvValue(env, "CLAUDE_CODE_USE_VERTEX", platform) ||
      isTruthyEnvValue(env, "CLAUDE_CODE_USE_FOUNDRY", platform) ||
      hasEnvValue(env, "AWS_BEARER_TOKEN_BEDROCK", platform);

    if (serverSignal.kind === "cloud_iam" || envCloudIam || settings.usesCloudIam) {
      return {
        authMode: "api_or_custom",
        authSource: "cloud_iam",
        endpoint: effectiveEndpoint,
        authLabel: AUTH_LABEL_CLOUD_IAM,
        explicitlyUnauthenticated: false,
      };
    }

    const hasCustomEndpoint =
      (effectiveEndpoint !== null && !isOfficialAnthropicHost(effectiveEndpoint)) ||
      serverSignal.kind === "custom_endpoint";

    const isCcsOrMagpie =
      wrapperIsCcsOrMagpie ||
      settings.hasCcsOrMagpieMarker ||
      mentionsCcsOrMagpie(effectiveEndpoint) ||
      (envHasCcsOrMagpie &&
        (hasCustomEndpoint ||
          hasEnvValue(env, "ANTHROPIC_API_KEY", platform) ||
          hasEnvValue(env, "ANTHROPIC_AUTH_TOKEN", platform) ||
          settings.hasApiKey ||
          settings.hasAuthToken ||
          settings.hasApiKeyHelper));

    if (isCcsOrMagpie) {
      return {
        authMode: "api_or_custom",
        authSource: "ccs_or_magpie",
        endpoint: effectiveEndpoint,
        authLabel: AUTH_LABEL_CCS_MAGPIE,
        explicitlyUnauthenticated: false,
      };
    }

    if (hasCustomEndpoint) {
      return {
        authMode: "api_or_custom",
        authSource: "custom_endpoint",
        endpoint: effectiveEndpoint,
        authLabel: AUTH_LABEL_API_CUSTOM,
        explicitlyUnauthenticated: false,
      };
    }

    const envHasApiKey =
      hasEnvValue(env, "ANTHROPIC_API_KEY", platform) ||
      hasEnvValue(env, "ANTHROPIC_AUTH_TOKEN", platform);

    if (
      envHasApiKey ||
      settings.hasApiKey ||
      settings.hasAuthToken ||
      settings.hasApiKeyHelper ||
      serverSignal.kind === "api_key"
    ) {
      return {
        authMode: "api_or_custom",
        authSource: envHasApiKey ? "env" : "cli_config",
        endpoint: effectiveEndpoint,
        authLabel: settings.hasApiKeyHelper ? AUTH_LABEL_API_CUSTOM : AUTH_LABEL_API_KEY,
        explicitlyUnauthenticated: false,
      };
    }

    // ONLY classify as subscription_oauth if NONE of the API/custom overrides exist
    // AND an explicit official first-party subscription is confirmed.
    if (isClaudeExplicitSubscription(serverAuth)) {
      return {
        authMode: "subscription_oauth",
        authSource: "official_oauth",
        endpoint: null,
        authLabel: AUTH_LABEL_SUBSCRIPTION_OAUTH,
        explicitlyUnauthenticated: false,
      };
    }

    if (!input.installed) {
      return {
        authMode: "unauthenticated",
        authSource: "none",
        endpoint: null,
        authLabel: AUTH_LABEL_NOT_INSTALLED,
        explicitlyUnauthenticated: false,
      };
    }

    return {
      authMode: "unauthenticated",
      authSource: "none",
      endpoint: null,
      authLabel: explicitlyUnauthenticated
        ? AUTH_LABEL_UNAUTHENTICATED
        : AUTH_LABEL_UNKNOWN_ALLOWED,
      explicitlyUnauthenticated,
    };
  }

  // ── 2. Codex (`codex`) ────────────────────────────────────────────────────
  if (providerId === "codex") {
    const toml = ctx.codexConfig ?? { ...EMPTY_CODEX_CONFIG_SIGNALS };
    const envBaseUrl = sanitizeEndpointUrl(
      getEnvValue(env, "OPENAI_BASE_URL", platform) ??
        getEnvValue(env, "OPENAI_API_BASE", platform),
    );
    const serverEndpoint = sanitizeEndpointUrl(serverAuth?.endpoint);
    const effectiveEndpoint =
      envBaseUrl ?? toml.providerBaseUrl ?? toml.openaiBaseUrl ?? serverEndpoint ?? null;

    const serverTypeNorm = normalizeToken(serverAuth?.type);
    const serverAccountNorm = normalizeToken(serverAuth?.accountType);
    const hasCustomEndpoint =
      (effectiveEndpoint !== null && !isOfficialOpenAiHost(effectiveEndpoint)) ||
      toml.hasCustomProvider ||
      serverTypeNorm === "customendpoint";
    const requiresOpenaiAuthFalse =
      serverAuth?.requiresOpenaiAuth === false || toml.requiresOpenaiAuth === false;
    const envHasOpenAiKey = hasEnvValue(env, "OPENAI_API_KEY", platform);
    const serverIsApiKey = serverTypeNorm === "apikey" || serverAccountNorm === "apikey";

    const isCcsOrMagpie =
      wrapperIsCcsOrMagpie ||
      toml.hasCcsOrMagpieMarker ||
      mentionsCcsOrMagpie(effectiveEndpoint) ||
      (envHasCcsOrMagpie && (hasCustomEndpoint || envHasOpenAiKey || requiresOpenaiAuthFalse));

    if (isCcsOrMagpie) {
      return {
        authMode: "api_or_custom",
        authSource: "ccs_or_magpie",
        endpoint: effectiveEndpoint,
        authLabel: AUTH_LABEL_CCS_MAGPIE,
        explicitlyUnauthenticated: false,
      };
    }

    if (hasCustomEndpoint) {
      return {
        authMode: "api_or_custom",
        authSource: isLocalhostEndpoint(effectiveEndpoint) ? "ccs_or_magpie" : "custom_endpoint",
        endpoint: effectiveEndpoint,
        authLabel: isLocalhostEndpoint(effectiveEndpoint)
          ? AUTH_LABEL_CCS_MAGPIE
          : AUTH_LABEL_API_CUSTOM,
        explicitlyUnauthenticated: false,
      };
    }

    // Even when `auth.status === "unknown"`, `requiresOpenaiAuth === false` MUST classify as `api_or_custom`!
    if (requiresOpenaiAuthFalse) {
      return {
        authMode: "api_or_custom",
        authSource: "custom_endpoint",
        endpoint: effectiveEndpoint,
        authLabel: AUTH_LABEL_API_CUSTOM,
        explicitlyUnauthenticated: false,
      };
    }

    if (serverIsApiKey || envHasOpenAiKey) {
      return {
        authMode: "api_or_custom",
        authSource: envHasOpenAiKey ? "env" : "cli_config",
        endpoint: effectiveEndpoint,
        authLabel: AUTH_LABEL_API_KEY,
        explicitlyUnauthenticated: false,
      };
    }

    // ONLY classify as subscription_oauth if NONE of the API/custom overrides exist
    // AND explicit ChatGPT personal subscription is confirmed.
    if (isCodexExplicitChatGptSubscription(serverAuth)) {
      return {
        authMode: "subscription_oauth",
        authSource: "official_oauth",
        endpoint: null,
        authLabel: AUTH_LABEL_CODEX_CHATGPT_OAUTH,
        explicitlyUnauthenticated: false,
      };
    }

    if (!input.installed) {
      return {
        authMode: "unauthenticated",
        authSource: "none",
        endpoint: null,
        authLabel: AUTH_LABEL_NOT_INSTALLED,
        explicitlyUnauthenticated: false,
      };
    }

    return {
      authMode: "unauthenticated",
      authSource: "none",
      endpoint: null,
      authLabel: explicitlyUnauthenticated
        ? AUTH_LABEL_UNAUTHENTICATED
        : AUTH_LABEL_UNKNOWN_ALLOWED,
      explicitlyUnauthenticated,
    };
  }

  // ── 3. Antigravity (`antigravity` / `agy`) ────────────────────────────────
  if (providerId === "antigravity") {
    const serverTypeNorm = normalizeToken(serverAuth?.type);
    const serverApiProviderNorm = normalizeToken(serverAuth?.apiProvider);
    const explicitLocalOauth =
      serverTypeNorm === "localcli" ||
      serverTypeNorm === "officialoauth" ||
      serverTypeNorm === "subscriptionoauth" ||
      serverTypeNorm === "agycli" ||
      serverTypeNorm === "oauth" ||
      serverTypeNorm === "subscription";

    if (!explicitLocalOauth) {
      const hasVertex =
        serverTypeNorm === "vertex" ||
        serverApiProviderNorm === "vertex" ||
        hasEnvValue(env, "VERTEX_API_KEY", platform) ||
        isTruthyEnvValue(env, "GOOGLE_GENAI_USE_VERTEXAI", platform);
      const hasGeminiApiKey =
        serverTypeNorm === "apikey" || hasEnvValue(env, "GEMINI_API_KEY", platform);

      if (hasVertex) {
        return {
          authMode: "api_or_custom",
          authSource: "cloud_iam",
          endpoint: sanitizeEndpointUrl(serverAuth?.endpoint),
          authLabel: AUTH_LABEL_CLOUD_IAM,
          explicitlyUnauthenticated: false,
        };
      }
      if (hasGeminiApiKey) {
        return {
          authMode: "api_or_custom",
          authSource: "env",
          endpoint: sanitizeEndpointUrl(serverAuth?.endpoint),
          authLabel: AUTH_LABEL_API_KEY,
          explicitlyUnauthenticated: false,
        };
      }
    }

    if (!input.installed) {
      return {
        authMode: "unauthenticated",
        authSource: "none",
        endpoint: null,
        authLabel: AUTH_LABEL_NOT_INSTALLED,
        explicitlyUnauthenticated: false,
      };
    }

    if (explicitlyUnauthenticated) {
      return {
        authMode: "unauthenticated",
        authSource: "none",
        endpoint: null,
        authLabel: AUTH_LABEL_UNAUTHENTICATED,
        explicitlyUnauthenticated: true,
      };
    }

    // Local `agy` CLI personal login = `subscription_oauth` (Gemini single-user paths exempt under 2026-12-01 Section 6).
    return {
      authMode: "subscription_oauth",
      authSource: "official_oauth",
      endpoint: null,
      authLabel: AUTH_LABEL_AGY_OFFICIAL_CLI,
      explicitlyUnauthenticated: false,
    };
  }

  // ── 4. Local runtimes (`local` / Ollama / LM Studio) ──────────────────────
  if (providerId === "local") {
    return {
      authMode: "local",
      authSource: "local_runtime",
      endpoint: sanitizeEndpointUrl(serverAuth?.endpoint),
      authLabel: AUTH_LABEL_LOCAL_RUNTIME,
      explicitlyUnauthenticated: false,
    };
  }

  // ── 5. DSH (`dsh`) ────────────────────────────────────────────────────────
  if (providerId === "dsh") {
    const endpoint = sanitizeEndpointUrl(
      serverAuth?.endpoint ?? getEnvValue(env, "DEEPSEEK_BASE_URL", platform),
    );
    if (!input.installed) {
      return {
        authMode: "unauthenticated",
        authSource: "none",
        endpoint,
        authLabel: AUTH_LABEL_NOT_INSTALLED,
        explicitlyUnauthenticated: false,
      };
    }
    if (isLocalRuntimeEndpoint(endpoint)) {
      return {
        authMode: "local",
        authSource: "local_runtime",
        endpoint,
        authLabel: AUTH_LABEL_LOCAL_RUNTIME,
        explicitlyUnauthenticated: false,
      };
    }
    if (wrapperIsCcsOrMagpie || mentionsCcsOrMagpie(endpoint)) {
      return {
        authMode: "api_or_custom",
        authSource: "ccs_or_magpie",
        endpoint,
        authLabel: AUTH_LABEL_CCS_MAGPIE,
        explicitlyUnauthenticated: false,
      };
    }
    const hasKey = hasEnvValue(env, "DEEPSEEK_API_KEY", platform);
    return {
      authMode: "api_or_custom",
      authSource: endpoint ? "custom_endpoint" : hasKey ? "env" : "cli_config",
      endpoint,
      authLabel: AUTH_LABEL_API_CUSTOM,
      explicitlyUnauthenticated: false,
    };
  }

  // ── 6. Gemini CLI (`gemini`) ──────────────────────────────────────────────
  if (providerId === "gemini") {
    const endpoint = sanitizeEndpointUrl(
      getEnvValue(env, "GEMINI_BASE_URL", platform) ?? serverAuth?.endpoint,
    );
    const hasVertex =
      normalizeToken(serverAuth?.type) === "vertex" ||
      normalizeToken(serverAuth?.apiProvider) === "vertex" ||
      hasEnvValue(env, "VERTEX_API_KEY", platform) ||
      isTruthyEnvValue(env, "GOOGLE_GENAI_USE_VERTEXAI", platform);
    const hasGeminiKey =
      normalizeToken(serverAuth?.type) === "apikey" ||
      hasEnvValue(env, "GEMINI_API_KEY", platform) ||
      hasEnvValue(env, "GOOGLE_API_KEY", platform);

    if (hasVertex) {
      return {
        authMode: "api_or_custom",
        authSource: "cloud_iam",
        endpoint,
        authLabel: AUTH_LABEL_CLOUD_IAM,
        explicitlyUnauthenticated: false,
      };
    }
    if (endpoint !== null && !isOfficialGoogleGeminiHost(endpoint)) {
      return {
        authMode: "api_or_custom",
        authSource: mentionsCcsOrMagpie(endpoint) ? "ccs_or_magpie" : "custom_endpoint",
        endpoint,
        authLabel: mentionsCcsOrMagpie(endpoint) ? AUTH_LABEL_CCS_MAGPIE : AUTH_LABEL_API_CUSTOM,
        explicitlyUnauthenticated: false,
      };
    }
    if (hasGeminiKey) {
      return {
        authMode: "api_or_custom",
        authSource: "env",
        endpoint,
        authLabel: AUTH_LABEL_API_KEY,
        explicitlyUnauthenticated: false,
      };
    }
    const typeNorm = normalizeToken(serverAuth?.type);
    if (
      typeNorm === "oauth" ||
      typeNorm === "googleoauth" ||
      typeNorm === "officialoauth" ||
      typeNorm === "subscription" ||
      typeNorm === "subscriptionoauth"
    ) {
      return {
        authMode: "subscription_oauth",
        authSource: "official_oauth",
        endpoint: null,
        authLabel: AUTH_LABEL_GOOGLE_PERSONAL_OAUTH,
        explicitlyUnauthenticated: false,
      };
    }
    if (!input.installed) {
      return {
        authMode: "unauthenticated",
        authSource: "none",
        endpoint: null,
        authLabel: AUTH_LABEL_NOT_INSTALLED,
        explicitlyUnauthenticated: false,
      };
    }
    return {
      authMode: "unauthenticated",
      authSource: "none",
      endpoint: null,
      authLabel: explicitlyUnauthenticated
        ? AUTH_LABEL_UNAUTHENTICATED
        : AUTH_LABEL_UNKNOWN_ALLOWED,
      explicitlyUnauthenticated,
    };
  }

  // ── 6b. Multi-upstream CLIs (`pi` & `opencode`): zero-credential per-vendor OAuth guard ──
  if (providerId === "pi" || providerId === "opencode") {
    const extractSubProvider = (
      entry: string | { readonly slug?: string; readonly id?: string; readonly model?: string },
    ): string | null => {
      const slug =
        typeof entry === "string"
          ? entry.trim().toLowerCase()
          : (entry.slug ?? entry.id ?? entry.model ?? "").trim().toLowerCase();
      const slash = slug.indexOf("/");
      return slash > 0 ? slug.slice(0, slash) : null;
    };
    const isStrongPersonalOAuthSub = (sub: string): boolean =>
      sub === "google-ai-ultra" ||
      sub === "google-gemini-cli" ||
      sub === "antigravity" ||
      sub === "google-antigravity" ||
      sub === "google-oauth" ||
      sub === "openai-codex" ||
      sub === "chatgpt" ||
      sub === "codex-oauth" ||
      sub === "openai-oauth" ||
      sub === "anthropic-oauth" ||
      sub === "claude-oauth" ||
      sub === "claude-pro" ||
      sub === "claude-max";
    const isLocalSub = (sub: string): boolean =>
      sub === "ollama" ||
      sub === "lmstudio" ||
      sub === "vllm" ||
      sub === "llamacpp" ||
      sub === "local";

    const typeNorm = normalizeToken(serverAuth?.type);
    const geminiEp = sanitizeEndpointUrl(getEnvValue(env, "GEMINI_BASE_URL", platform));
    const openAiEp = sanitizeEndpointUrl(
      getEnvValue(env, "OPENAI_BASE_URL", platform) ??
        getEnvValue(env, "OPENAI_API_BASE", platform),
    );
    const anthEp = sanitizeEndpointUrl(
      getEnvValue(env, "ANTHROPIC_BASE_URL", platform) ??
        getEnvValue(env, "ANTHROPIC_API_URL", platform),
    );
    const hasGoogleApiBacking =
      typeNorm === "apikey" ||
      typeNorm === "vertex" ||
      hasEnvValue(env, "GEMINI_API_KEY", platform) ||
      hasEnvValue(env, "GOOGLE_API_KEY", platform) ||
      hasEnvValue(env, "VERTEX_API_KEY", platform) ||
      isTruthyEnvValue(env, "GOOGLE_GENAI_USE_VERTEXAI", platform) ||
      (geminiEp !== null && !isOfficialGoogleGeminiHost(geminiEp));
    const hasOpenAiApiBacking =
      typeNorm === "apikey" ||
      hasEnvValue(env, "OPENAI_API_KEY", platform) ||
      (openAiEp !== null && !isOfficialOpenAiHost(openAiEp));
    const hasAnthropicApiBacking =
      typeNorm === "apikey" ||
      typeNorm === "bedrock" ||
      typeNorm === "vertex" ||
      typeNorm === "foundry" ||
      hasEnvValue(env, "ANTHROPIC_API_KEY", platform) ||
      hasEnvValue(env, "ANTHROPIC_AUTH_TOKEN", platform) ||
      isTruthyEnvValue(env, "CLAUDE_CODE_USE_BEDROCK", platform) ||
      isTruthyEnvValue(env, "CLAUDE_CODE_USE_VERTEX", platform) ||
      isTruthyEnvValue(env, "CLAUDE_CODE_USE_FOUNDRY", platform) ||
      hasEnvValue(env, "AWS_BEARER_TOKEN_BEDROCK", platform) ||
      (anthEp !== null && !isOfficialAnthropicHost(anthEp));

    const isUnbackedBigThreeSub = (sub: string): boolean => {
      if (sub === "google" || sub === "gemini") return !hasGoogleApiBacking;
      if (sub === "openai") return !hasOpenAiApiBacking;
      if (sub === "anthropic" || sub === "claude") return !hasAnthropicApiBacking;
      return false;
    };

    const customEndpoint = sanitizeEndpointUrl(
      serverAuth?.endpoint ??
        (providerId === "opencode" ? getEnvValue(env, "OPENCODE_BASE_URL", platform) : null),
    );

    if (!input.installed) {
      return {
        authMode: "unauthenticated",
        authSource: "none",
        endpoint: customEndpoint,
        authLabel: AUTH_LABEL_NOT_INSTALLED,
        explicitlyUnauthenticated: false,
      };
    }

    const catalogSubs = (serverAuth?.models ?? [])
      .map(extractSubProvider)
      .filter((sub): sub is string => sub !== null);
    const hasStrongOAuthModel = catalogSubs.some(isStrongPersonalOAuthSub);
    const hasUnbackedBigThreeModel = catalogSubs.some(isUnbackedBigThreeSub);
    const hasUnbackedAnthropic =
      !hasAnthropicApiBacking && catalogSubs.some((sub) => sub === "anthropic" || sub === "claude");
    const hasUnbackedGoogle =
      !hasGoogleApiBacking && catalogSubs.some((sub) => sub === "google" || sub === "gemini");
    const hasUnbackedOpenAi = !hasOpenAiApiBacking && catalogSubs.includes("openai");
    const explicitPersonalOAuth =
      typeNorm === "oauth" ||
      typeNorm === "googleoauth" ||
      typeNorm === "officialoauth" ||
      typeNorm === "subscription" ||
      typeNorm === "subscriptionoauth" ||
      (providerId === "pi" && typeNorm === "pi");
    const resolvedOAuthLabel = resolveMultiUpstreamOAuthLabel({
      catalogSubs,
      hasUnbackedAnthropic,
      hasUnbackedGoogle,
      hasUnbackedOpenAi,
      subscriptionType: serverAuth?.subscriptionType,
    });

    if (hasStrongOAuthModel || hasUnbackedBigThreeModel) {
      return {
        authMode: "subscription_oauth",
        authSource: "official_oauth",
        endpoint: null,
        authLabel: resolvedOAuthLabel,
        explicitlyUnauthenticated: false,
      };
    }

    if (customEndpoint !== null) {
      return {
        authMode: isLocalRuntimeEndpoint(customEndpoint) ? "local" : "api_or_custom",
        authSource: isLocalRuntimeEndpoint(customEndpoint)
          ? "local_runtime"
          : mentionsCcsOrMagpie(customEndpoint)
            ? "ccs_or_magpie"
            : "custom_endpoint",
        endpoint: customEndpoint,
        authLabel: isLocalRuntimeEndpoint(customEndpoint)
          ? AUTH_LABEL_LOCAL_RUNTIME
          : AUTH_LABEL_API_CUSTOM,
        explicitlyUnauthenticated: false,
      };
    }

    if (providerId === "opencode") {
      if (explicitPersonalOAuth) {
        return {
          authMode: "subscription_oauth",
          authSource: "official_oauth",
          endpoint: null,
          authLabel: resolvedOAuthLabel,
          explicitlyUnauthenticated: false,
        };
      }
      if (catalogSubs.length > 0 && catalogSubs.every(isLocalSub)) {
        return {
          authMode: "local",
          authSource: "local_runtime",
          endpoint: null,
          authLabel: AUTH_LABEL_LOCAL_RUNTIME,
          explicitlyUnauthenticated: false,
        };
      }
      if (wrapperIsCcsOrMagpie) {
        return {
          authMode: "api_or_custom",
          authSource: "ccs_or_magpie",
          endpoint: null,
          authLabel: AUTH_LABEL_CCS_MAGPIE,
          explicitlyUnauthenticated: false,
        };
      }
      const hasOpenCodeKey =
        hasEnvValue(env, "OPENCODE_API_KEY", platform) ||
        hasGoogleApiBacking ||
        hasOpenAiApiBacking ||
        hasAnthropicApiBacking;
      return {
        authMode: "api_or_custom",
        authSource: hasOpenCodeKey ? "env" : "cli_config",
        endpoint: null,
        authLabel: AUTH_LABEL_API_CUSTOM,
        explicitlyUnauthenticated: false,
      };
    }

    // Pi without catalog OAuth/unbacked models
    const anyExplicitApiOrCloudEnv =
      hasGoogleApiBacking ||
      hasOpenAiApiBacking ||
      hasAnthropicApiBacking ||
      hasEnvValue(env, "OPENROUTER_API_KEY", platform) ||
      hasEnvValue(env, "DEEPSEEK_API_KEY", platform) ||
      hasEnvValue(env, "XAI_API_KEY", platform) ||
      sanitizeEndpointUrl(
        getEnvValue(env, "OPENROUTER_BASE_URL", platform) ??
          getEnvValue(env, "DEEPSEEK_BASE_URL", platform),
      ) !== null;

    if (anyExplicitApiOrCloudEnv) {
      return {
        authMode: "api_or_custom",
        authSource: "env",
        endpoint: geminiEp ?? openAiEp ?? anthEp,
        authLabel: AUTH_LABEL_API_KEY,
        explicitlyUnauthenticated: false,
      };
    }

    if (explicitPersonalOAuth || normalizeToken(serverAuth?.status) === "authenticated") {
      return {
        authMode: "subscription_oauth",
        authSource: "official_oauth",
        endpoint: null,
        authLabel: resolvedOAuthLabel,
        explicitlyUnauthenticated: false,
      };
    }

    return {
      authMode: "unauthenticated",
      authSource: "none",
      endpoint: null,
      authLabel: explicitlyUnauthenticated
        ? AUTH_LABEL_UNAUTHENTICATED
        : AUTH_LABEL_UNKNOWN_ALLOWED,
      explicitlyUnauthenticated,
    };
  }

  // ── 7. Generic / unknown third-party provider defaults to non-blocking ────
  return {
    authMode: input.installed ? "api_or_custom" : "unauthenticated",
    authSource: input.installed ? "cli_config" : "none",
    endpoint: sanitizeEndpointUrl(serverAuth?.endpoint),
    authLabel: input.installed ? AUTH_LABEL_API_CUSTOM : AUTH_LABEL_NOT_INSTALLED,
    explicitlyUnauthenticated: false,
  };
}

function extractProviderModelEntriesFromSummary(
  summary: CoreProviderSummary,
): CachedProviderModelEntry[] {
  return normalizeCachedModelEntries(summary["models"]);
}

function normalizeCachedModelEntries(rawModels: unknown): CachedProviderModelEntry[] {
  if (!Array.isArray(rawModels)) {
    return [];
  }
  const seen = new Set<string>();
  const out: CachedProviderModelEntry[] = [];
  for (const item of rawModels) {
    if (typeof item === "string") {
      const slug = item.trim();
      if (slug.length > 0 && !seen.has(slug)) {
        seen.add(slug);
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
      if (rawSlug !== undefined) {
        const slug = rawSlug.trim();
        if (slug.length > 0 && !seen.has(slug)) {
          seen.add(slug);
          out.push({
            slug,
            ...(item["isDefault"] === true ? { isDefault: true } : {}),
          });
        }
      }
    }
  }
  return out;
}

function extractServerAuthFromSummary(
  summary: CoreProviderSummary,
): ServerProviderAuthMetadata | null {
  const auth = isPlainRecord(summary["auth"]) ? summary["auth"] : null;
  const account = isPlainRecord(summary["account"]) ? summary["account"] : null;
  const endpointRaw =
    typeof auth?.["endpoint"] === "string"
      ? auth["endpoint"]
      : typeof summary["endpoint"] === "string"
        ? summary["endpoint"]
        : null;
  const requiresOpenaiAuth =
    typeof auth?.["requiresOpenaiAuth"] === "boolean"
      ? auth["requiresOpenaiAuth"]
      : typeof account?.["requiresOpenaiAuth"] === "boolean"
        ? account["requiresOpenaiAuth"]
        : typeof summary["requiresOpenaiAuth"] === "boolean"
          ? summary["requiresOpenaiAuth"]
          : null;

  const meta: ServerProviderAuthMetadata = {
    ...(typeof auth?.["status"] === "string" ? { status: auth["status"] } : {}),
    ...(typeof auth?.["type"] === "string" ? { type: auth["type"] } : {}),
    ...(typeof auth?.["label"] === "string" ? { label: auth["label"] } : {}),
    ...(endpointRaw !== null ? { endpoint: endpointRaw } : {}),
    ...(typeof auth?.["subscriptionType"] === "string"
      ? { subscriptionType: auth["subscriptionType"] }
      : typeof summary["subscriptionType"] === "string"
        ? { subscriptionType: summary["subscriptionType"] }
        : {}),
    ...(typeof auth?.["apiProvider"] === "string" ? { apiProvider: auth["apiProvider"] } : {}),
    ...(typeof auth?.["apiKeySource"] === "string" ? { apiKeySource: auth["apiKeySource"] } : {}),
    ...(typeof auth?.["authMethod"] === "string" ? { authMethod: auth["authMethod"] } : {}),
    ...(requiresOpenaiAuth !== null ? { requiresOpenaiAuth } : {}),
    ...(typeof account?.["type"] === "string"
      ? { accountType: account["type"] }
      : typeof auth?.["accountType"] === "string"
        ? { accountType: auth["accountType"] }
        : {}),
    ...(typeof summary["launchCommand"] === "string"
      ? { launchCommand: summary["launchCommand"] }
      : {}),
    ...(Array.isArray(summary["models"])
      ? { models: extractProviderModelEntriesFromSummary(summary) }
      : {}),
  };

  return Object.keys(meta).length > 0 ? meta : null;
}

/**
 * Unified single-source-of-truth provider probe serving:
 * - `GET /v1/providers/probe`
 * - `ServiceDiagnosticsService` (`ai_providers`)
 * - `OfficialQuotaService` (AGY executable lookup)
 * - `SubscriptionOrchestrationGuard` (Swarm & cross-agent auth classification)
 */
export class PrismuxProviderProbeService {
  private readonly coreRpcClient: CoreRpcClient | undefined;
  private readonly dataDir: string | undefined;
  private readonly positiveCacheTtlMs: number;
  private readonly negativeCacheTtlMs: number;
  private readonly cliTimeoutMs: number;
  private readonly env: Record<string, string | undefined>;
  private readonly homeDir: string;
  private readonly workspacePath: string | undefined;
  private readonly platform: NodeJS.Platform;
  private readonly now: () => number;
  private readonly customCliProbe: boolean;
  private readonly customLocateExecutable: boolean;
  private readonly refreshEnvFn: () => Promise<WindowsEnvRefreshResult | void> | void;
  private readonly cliProbeFn: (
    command: string,
    args: string[],
    timeoutMs: number,
    options?: { refresh?: boolean; deepScan?: boolean },
  ) => Promise<CliProbeResult>;
  private readonly locateExecutableFn: (
    command: string,
    env: Record<string, string | undefined>,
    platform: NodeJS.Platform,
  ) => string | null;
  private readonly serverAuthResolver:
    | (() => Promise<Partial<Record<string, ServerProviderAuthMetadata>>>)
    | undefined;
  private configuredProvidersSource:
    | readonly string[]
    | (() => readonly string[] | null | undefined)
    | undefined;

  private readonly cache = new Map<
    string,
    { snapshot: PrismuxProviderProbeSnapshot; expiresAt: number }
  >();
  private lastServerAuthByProvider = new Map<string, ServerProviderAuthMetadata>();
  private lastProviderModelsByProvider = new Map<string, readonly CachedProviderModelEntry[]>();
  private inflightServerAuthFetch: Promise<Map<string, ServerProviderAuthMetadata>> | null = null;
  private serverAuthFetchedAt = 0;
  private serverAuthBackoffUntil = 0;
  private diskCacheHydratedAt = 0;

  constructor(options: PrismuxProviderProbeServiceOptions = {}) {
    this.coreRpcClient = options.coreRpcClient;
    this.dataDir =
      typeof options.dataDir === "string" && options.dataDir.trim().length > 0
        ? options.dataDir.trim()
        : undefined;
    if (options.cacheTtlMs !== undefined) {
      const uniform = Math.max(0, options.cacheTtlMs);
      this.positiveCacheTtlMs = Math.max(0, options.positiveCacheTtlMs ?? uniform);
      this.negativeCacheTtlMs = Math.max(0, options.negativeCacheTtlMs ?? uniform);
    } else {
      this.positiveCacheTtlMs = Math.max(
        0,
        options.positiveCacheTtlMs ?? CLI_DISCOVERY_POSITIVE_TTL_MS,
      );
      this.negativeCacheTtlMs = Math.max(
        0,
        options.negativeCacheTtlMs ?? CLI_DISCOVERY_NEGATIVE_TTL_MS,
      );
    }
    this.cliTimeoutMs = Math.max(200, options.cliTimeoutMs ?? DEFAULT_DIAGNOSTICS_CLI_TIMEOUT_MS);
    this.env = options.env ?? process.env;
    this.homeDir = options.homeDir ?? homedir();
    this.workspacePath = options.workspacePath;
    this.platform = options.platform ?? process.platform;
    this.now = options.now ?? (() => Date.now());
    this.configuredProvidersSource = options.configuredProviders;
    this.customCliProbe = options.cliProbe !== undefined;
    this.customLocateExecutable = options.locateExecutable !== undefined;
    this.refreshEnvFn =
      options.refreshEnv ??
      (() =>
        refreshWindowsEnvironmentFromRegistry({
          targetEnv: this.env,
          platform: this.platform,
        }));
    this.cliProbeFn = options.cliProbe
      ? (command, args, timeoutMs) => options.cliProbe!(command, args, timeoutMs)
      : (command, args, timeoutMs, probeOpts) =>
          defaultCliProbe(command, args, timeoutMs, {
            env: this.env,
            platform: this.platform,
            refresh: probeOpts?.refresh === true,
            deepScan: probeOpts?.deepScan === true,
          });
    this.locateExecutableFn =
      options.locateExecutable ??
      ((command, env, platform) => {
        const direct = findExecutableOnPath([command], {
          env,
          platform,
          extraDirs: getDefaultCliExtraDirs(env, platform, this.homeDir),
        });
        if (direct) {
          return direct;
        }
        const normalizedCommand = command.trim().toLowerCase();
        if (normalizedCommand === "dsh") {
          return findPackagedDshDesktopCli(env, platform, this.homeDir)?.executablePath ?? null;
        }
        if (normalizedCommand === "agy") {
          return findPackagedAntigravityCli(env, platform, this.homeDir);
        }
        return null;
      });
    this.serverAuthResolver = options.serverAuthResolver;
  }

  setConfiguredProviders(providers: readonly string[] | null): void {
    this.configuredProvidersSource = providers ?? undefined;
  }

  private resolveConfiguredProviderIds(): string[] | null {
    const raw =
      typeof this.configuredProvidersSource === "function"
        ? this.configuredProvidersSource()
        : this.configuredProvidersSource;
    if (raw === undefined || raw === null) {
      return null;
    }
    const seen = new Set<string>();
    const out: string[] = [];
    for (const item of raw) {
      const canonical = canonicalizeProbeProviderId(item);
      if (!canonical || seen.has(canonical)) continue;
      seen.add(canonical);
      out.push(canonical);
    }
    return out;
  }

  hasCustomCliProbe(): boolean {
    return this.customCliProbe;
  }

  clearCache(): void {
    this.cache.clear();
    this.serverAuthFetchedAt = 0;
    this.serverAuthBackoffUntil = 0;
    this.diskCacheHydratedAt = 0;
    if (!this.customCliProbe) {
      clearCliDiscoveryCaches();
    }
  }

  getProviderSpec(providerId: string): ProviderProbeSpec | undefined {
    const canonical = canonicalizeProbeProviderId(providerId);
    return PRISMUX_PROBE_PROVIDER_SPECS.find((s) => s.providerId === canonical);
  }

  /**
   * Non-destructive read of cached registered model slugs from the latest `listProviders()` RPC summary.
   */
  getCachedProviderModels(providerId: string): readonly string[] {
    return this.getCachedProviderModelEntries(providerId).map((entry) => entry.slug);
  }

  /**
   * Non-destructive read of cached registered model entries (preserving `isDefault` when available)
   * from the latest `listProviders()` RPC summary.
   */
  getCachedProviderModelEntries(providerId: string): readonly CachedProviderModelEntry[] {
    const canonical = canonicalizeProbeProviderId(providerId);
    if (!canonical) {
      return [];
    }
    if (!this.serverAuthResolver && !this.lastProviderModelsByProvider.has(canonical)) {
      this.hydrateFromServerCacheDir(false);
    }
    return this.lastProviderModelsByProvider.get(canonical) ?? [];
  }

  /**
   * Non-destructive read of cached non-secret server auth metadata (`type`, `label`,
   * `subscriptionType`, `models`, etc.) from RPC or `<dataDir>/caches/*.json`.
   */
  getCachedServerAuth(providerId: string): ServerProviderAuthMetadata | null {
    const canonical = canonicalizeProbeProviderId(providerId);
    if (!canonical) {
      return null;
    }
    if (!this.serverAuthResolver && !this.lastServerAuthByProvider.has(canonical)) {
      this.hydrateFromServerCacheDir(false);
    }
    return this.lastServerAuthByProvider.get(canonical) ?? null;
  }

  getCachedSnapshot(providerId: string): PrismuxProviderProbeSnapshot | null {
    const canonical = canonicalizeProbeProviderId(providerId);
    const entry = this.cache.get(canonical);
    if (!entry) {
      return null;
    }
    if (this.now() >= entry.expiresAt) {
      this.cache.delete(canonical);
      return null;
    }
    return entry.snapshot;
  }

  /**
   * Pure-FS zero-subprocess executable locator (<10ms; never runs `reg.exe` or CLI processes).
   */
  locateProviderExecutableFast(
    providerId: string,
    overrideEnv?: Record<string, string | undefined>,
    overridePlatform?: NodeJS.Platform,
  ): string | null {
    const spec = this.getProviderSpec(providerId);
    if (!spec) {
      return null;
    }
    if (this.customLocateExecutable) {
      return this.locateExecutableFn(
        spec.command,
        overrideEnv ?? this.env,
        overridePlatform ?? this.platform,
      );
    }
    return locateCliBinaryFastSync(spec.command, {
      env: overrideEnv ?? this.env,
      platform: overridePlatform ?? this.platform,
      homeDir: this.homeDir,
    });
  }

  /**
   * Async zero-subprocess snapshot fallback used when diagnostics safety timers trigger.
   * Keeps the event loop 100% non-blocking while resolving binary presence and auth mode.
   */
  async getFastFallbackSnapshotAsync(providerId: string): Promise<PrismuxProviderProbeSnapshot> {
    const canonical = canonicalizeProbeProviderId(providerId);
    const cached = this.getCachedSnapshot(canonical);
    if (cached) {
      return cached;
    }
    const spec = this.getProviderSpec(canonical);
    const binaryPath = spec ? await this.locateBinaryBeforeProbeAsync(spec, {}) : null;
    const installed = canonical === "local" ? true : binaryPath !== null;
    const version =
      canonical === "dsh" && installed
        ? await resolveDshInstalledVersionFastAsync({
            binaryPath,
            env: this.env,
            platform: this.platform,
            homeDir: this.homeDir,
          })
        : null;
    let serverAuth = this.lastServerAuthByProvider.get(canonical) ?? null;
    if (!serverAuth && !this.serverAuthResolver) {
      const diskSnapshots = await this.readServerCacheDirSnapshotsAsync();
      serverAuth = diskSnapshots.authMap.get(canonical) ?? null;
    }
    const classification = await classifyProviderAuthAsync({
      providerId: canonical,
      installed,
      binaryPath,
      env: this.env,
      homeDir: this.homeDir,
      workspacePath: this.workspacePath,
      platform: this.platform,
      serverAuth,
    });
    const status: ProviderProbeStatus = !installed
      ? "not_installed"
      : classification.explicitlyUnauthenticated
        ? "unauthenticated"
        : "ready";

    return {
      providerId: canonical,
      displayName: spec?.displayName ?? canonical,
      installed,
      version,
      binaryPath,
      status,
      authMode: classification.authMode,
      authSource: classification.authSource,
      endpoint: classification.endpoint,
      authLabel: classification.authLabel,
      checkedAt: new Date(this.now()).toISOString(),
    };
  }

  /**
   * Pure-FS zero-subprocess snapshot fallback used when diagnostics safety timers trigger.
   * Never spawns `reg.exe` or any CLI subprocess.
   */
  getFastFallbackSnapshotSync(providerId: string): PrismuxProviderProbeSnapshot {
    const canonical = canonicalizeProbeProviderId(providerId);
    const cached = this.getCachedSnapshot(canonical);
    if (cached) {
      return cached;
    }
    const spec = this.getProviderSpec(canonical);
    const binaryPath = spec ? this.locateProviderExecutableFast(canonical) : null;
    const installed = canonical === "local" ? true : binaryPath !== null;
    const version =
      canonical === "dsh" && installed
        ? resolveDshInstalledVersionFastSync({
            binaryPath,
            env: this.env,
            platform: this.platform,
            homeDir: this.homeDir,
          })
        : null;
    const serverAuth =
      this.lastServerAuthByProvider.get(canonical) ??
      (!this.serverAuthResolver ? this.getCachedServerAuth(canonical) : null);
    const classification = classifyProviderAuth({
      providerId: canonical,
      installed,
      binaryPath,
      env: this.env,
      homeDir: this.homeDir,
      workspacePath: this.workspacePath,
      platform: this.platform,
      serverAuth,
    });
    const status: ProviderProbeStatus = !installed
      ? "not_installed"
      : classification.explicitlyUnauthenticated
        ? "unauthenticated"
        : "ready";

    return {
      providerId: canonical,
      displayName: spec?.displayName ?? canonical,
      installed,
      version,
      binaryPath,
      status,
      authMode: classification.authMode,
      authSource: classification.authSource,
      endpoint: classification.endpoint,
      authLabel: classification.authLabel,
      checkedAt: new Date(this.now()).toISOString(),
    };
  }

  /**
   * Synchronous zero-subprocess executable locator (used by OfficialQuotaService and sync guards).
   */
  locateProviderExecutable(
    providerId: string,
    overrideEnv?: Record<string, string | undefined>,
    overridePlatform?: NodeJS.Platform,
  ): string | null {
    const spec = this.getProviderSpec(providerId);
    if (!spec) {
      return null;
    }
    return this.locateExecutableFn(
      spec.command,
      overrideEnv ?? this.env,
      overridePlatform ?? this.platform,
    );
  }

  /**
   * Fast synchronous classification using cache + env + non-secret config files + cached server metadata.
   */
  getCachedOrClassifySync(
    providerId: string,
    overrides?: {
      serverAuth?: ServerProviderAuthMetadata | null;
      launchCommand?: string | null;
    },
  ): PrismuxProviderProbeSnapshot {
    const canonical = canonicalizeProbeProviderId(providerId);
    if (!overrides) {
      const cached = this.getCachedSnapshot(canonical);
      if (cached) {
        return cached;
      }
    }
    const spec = this.getProviderSpec(canonical);
    const binaryPath = spec ? this.locateProviderExecutable(canonical) : null;
    const installed = canonical === "local" ? true : binaryPath !== null;
    const serverAuth =
      overrides?.serverAuth !== undefined
        ? overrides.serverAuth
        : (this.lastServerAuthByProvider.get(canonical) ??
          (!this.serverAuthResolver ? this.getCachedServerAuth(canonical) : null));
    const classification = classifyProviderAuth({
      providerId: canonical,
      installed,
      binaryPath,
      launchCommand: overrides?.launchCommand,
      env: this.env,
      homeDir: this.homeDir,
      workspacePath: this.workspacePath,
      platform: this.platform,
      serverAuth,
    });
    const status: ProviderProbeStatus = !installed
      ? "not_installed"
      : classification.explicitlyUnauthenticated
        ? "unauthenticated"
        : "ready";

    return {
      providerId: canonical,
      displayName: spec?.displayName ?? canonical,
      installed,
      version: null,
      binaryPath,
      status,
      authMode: classification.authMode,
      authSource: classification.authSource,
      endpoint: classification.endpoint,
      authLabel: classification.authLabel,
      checkedAt: new Date(this.now()).toISOString(),
    };
  }

  async probeProvider(
    providerId: string,
    options: {
      refresh?: boolean;
      timeoutMs?: number;
      serverAuth?: ServerProviderAuthMetadata | null;
      skipEnvRefresh?: boolean;
      deepScan?: boolean;
    } = {},
  ): Promise<PrismuxProviderProbeSnapshot> {
    const canonical = canonicalizeProbeProviderId(providerId);
    if (!options.refresh && !options.deepScan && options.serverAuth === undefined) {
      const cached = this.getCachedSnapshot(canonical);
      if (cached) {
        return cached;
      }
    }

    if (options.refresh && !options.skipEnvRefresh) {
      if (!this.customCliProbe) {
        clearCliDiscoveryCaches();
      }
      try {
        await this.refreshEnvFn();
      } catch {
        // Environment refresh failures are non-fatal.
      }
    }

    const effectiveTimeoutMs = options.timeoutMs ?? this.cliTimeoutMs;
    const spec = this.getProviderSpec(canonical);

    // Rule A: Pure-FS binary presence check BEFORE any Core RPC or subprocess spawn.
    // Uninstalled CLIs immediately return `not_installed` (<10ms, 0 spawns) without
    // ever blocking on `fetchServerAuthMap()` or spawning a `--version` process.
    if (!this.customCliProbe && spec !== undefined) {
      const precheckStarted = performance.now();
      const installedPath = await this.locateBinaryBeforeProbeAsync(spec, {
        refresh: options.refresh === true,
        deepScan: options.deepScan === true,
      });
      if (installedPath === null) {
        const latencyMs = Math.max(0, Math.round(performance.now() - precheckStarted));
        const serverAuth =
          options.serverAuth !== undefined
            ? options.serverAuth
            : this.serverAuthResolver
              ? ((await this.fetchServerAuthMap(effectiveTimeoutMs)).get(canonical) ?? null)
              : null;
        return await this.finalizeProbeSnapshot(
          spec,
          {
            found: false,
            path: null,
            version: null,
            latencyMs,
            error: `PATH 中未找到 ${spec.command}`,
          },
          serverAuth,
        );
      }
    }

    const serverAuthMap =
      options.serverAuth !== undefined
        ? new Map<string, ServerProviderAuthMetadata>(
            options.serverAuth ? [[canonical, options.serverAuth]] : [],
          )
        : await this.fetchServerAuthMap(effectiveTimeoutMs, options.refresh === true);

    return this.probeSingleWithServerAuth(
      canonical,
      serverAuthMap.get(canonical) ?? null,
      effectiveTimeoutMs,
      {
        refresh: options.refresh === true,
        deepScan: options.deepScan === true,
      },
    );
  }

  async probeAll(
    options: {
      provider?: string | null;
      providers?: readonly string[] | null;
      includeAll?: boolean;
      refresh?: boolean;
      deepScan?: boolean;
      timeoutMs?: number;
    } = {},
  ): Promise<PrismuxProviderProbeResponse> {
    const refresh = options.refresh === true;
    const deepScan = options.deepScan === true;
    const providerFilter = options.provider?.trim();
    const targetSpecs: readonly ProviderProbeSpec[] = providerFilter
      ? (() => {
          const canonical = canonicalizeProbeProviderId(providerFilter);
          const matched = PRISMUX_PROBE_PROVIDER_SPECS.find((s) => s.providerId === canonical);
          return matched ? [matched] : [];
        })()
      : options.includeAll === true
        ? PRISMUX_PROBE_PROVIDER_SPECS
        : (() => {
            const scoped =
              options.providers !== undefined && options.providers !== null
                ? options.providers.map(canonicalizeProbeProviderId).filter(Boolean)
                : this.resolveConfiguredProviderIds();
            if (scoped === null) {
              return PRISMUX_PROBE_PROVIDER_SPECS;
            }
            const allowed = new Set(scoped);
            return PRISMUX_PROBE_PROVIDER_SPECS.filter((s) => allowed.has(s.providerId));
          })();

    if (targetSpecs.length === 0) {
      const canonical = providerFilter ? canonicalizeProbeProviderId(providerFilter) : "";
      if (canonical === "local") {
        const localSnap = this.getCachedOrClassifySync("local");
        return {
          ok: true,
          generatedAt: new Date(this.now()).toISOString(),
          providers: [localSnap],
        };
      }
      return {
        ok: true,
        generatedAt: new Date(this.now()).toISOString(),
        providers: [],
      };
    }

    if (refresh) {
      if (!this.customCliProbe) {
        clearCliDiscoveryCaches();
      }
      try {
        await this.refreshEnvFn();
      } catch {
        // Environment refresh failures are non-fatal.
      }
    }

    const timeoutMs = options.timeoutMs ?? this.cliTimeoutMs;

    // Rule A: Pre-filter presence in pure FS before fetching server auth or spawning CLIs.
    const precheckedBinaryById = new Map<string, string | null>();
    if (!this.customCliProbe) {
      await Promise.all(
        targetSpecs.map(async (spec) => {
          if (!refresh && !deepScan && this.getCachedSnapshot(spec.providerId) !== null) {
            return;
          }
          const foundPath = await this.locateBinaryBeforeProbeAsync(spec, {
            refresh,
            deepScan,
          });
          precheckedBinaryById.set(spec.providerId, foundPath);
        }),
      );
    }

    const needServerAuth = targetSpecs.some((spec) => {
      if (!refresh && !deepScan && this.getCachedSnapshot(spec.providerId) !== null) {
        return false;
      }
      if (this.customCliProbe || this.serverAuthResolver) {
        return true;
      }
      return precheckedBinaryById.get(spec.providerId) !== null;
    });
    const serverAuthMap = needServerAuth
      ? await this.fetchServerAuthMap(timeoutMs, refresh)
      : this.lastServerAuthByProvider;

    const results = new Array<PrismuxProviderProbeSnapshot>(targetSpecs.length);
    let nextIndex = 0;
    const workerCount = Math.min(PROBE_ALL_CONCURRENCY_LIMIT, targetSpecs.length);
    const workers = Array.from({ length: workerCount }, async () => {
      while (true) {
        const current = nextIndex;
        nextIndex += 1;
        if (current >= targetSpecs.length) break;
        const spec = targetSpecs[current]!;
        if (!refresh && !deepScan) {
          const cached = this.getCachedSnapshot(spec.providerId);
          if (cached) {
            results[current] = cached;
            continue;
          }
        }
        if (
          !this.customCliProbe &&
          precheckedBinaryById.has(spec.providerId) &&
          precheckedBinaryById.get(spec.providerId) === null
        ) {
          results[current] = await this.finalizeProbeSnapshot(
            spec,
            {
              found: false,
              path: null,
              version: null,
              latencyMs: 0,
              error: `PATH 中未找到 ${spec.command}`,
            },
            serverAuthMap.get(spec.providerId) ?? null,
          );
          continue;
        }
        results[current] = await this.probeSingleWithServerAuth(
          spec.providerId,
          serverAuthMap.get(spec.providerId) ?? null,
          timeoutMs,
          { refresh, deepScan },
        );
      }
    });
    await Promise.all(workers);

    return {
      ok: true,
      generatedAt: new Date(this.now()).toISOString(),
      providers: results,
    };
  }

  private async locateBinaryBeforeProbeAsync(
    spec: ProviderProbeSpec,
    options: { refresh?: boolean; deepScan?: boolean },
  ): Promise<string | null> {
    if (this.customLocateExecutable) {
      return this.locateExecutableFn(spec.command, this.env, this.platform);
    }
    const fast = await locateCliBinaryFastAsync(spec.command, {
      env: this.env,
      platform: this.platform,
      homeDir: this.homeDir,
    });
    if (fast !== null) {
      return fast;
    }
    if (spec.providerId === "antigravity") {
      return findPackagedAntigravityCliAsync(this.env, this.platform, this.homeDir, {
        deepScan: options.deepScan === true,
        bypassCache: options.refresh === true,
      });
    }
    if (spec.providerId === "dsh") {
      const packaged = await findPackagedDshDesktopCliAsync(this.env, this.platform, this.homeDir, {
        deepScan: options.deepScan === true,
        bypassCache: options.refresh === true,
      });
      return packaged?.executablePath ?? null;
    }
    return null;
  }

  private parseServerCacheDirFileEntries(
    rawFiles: ReadonlyArray<{ readonly fileName: string; readonly rawText: string }>,
  ): {
    authMap: Map<string, ServerProviderAuthMetadata>;
    modelsMap: Map<string, readonly CachedProviderModelEntry[]>;
  } {
    const authMap = new Map<string, ServerProviderAuthMetadata>();
    const modelsMap = new Map<string, readonly CachedProviderModelEntry[]>();

    type RankedCandidate = {
      readonly score: number;
      readonly checkedAtMs: number;
      readonly meta: ServerProviderAuthMetadata;
      readonly models: readonly CachedProviderModelEntry[];
      readonly enabled: boolean;
    };
    const bestByCanonical = new Map<string, RankedCandidate>();

    for (const { fileName, rawText } of rawFiles) {
      if (fileName === "codex-local-probe.json") {
        continue;
      }
      try {
        const parsed = JSON.parse(rawText) as unknown;
        if (!isPlainRecord(parsed) || !isPlainRecord(parsed["auth"])) {
          continue;
        }
        const rawInstanceId =
          typeof parsed["instanceId"] === "string" ? parsed["instanceId"].trim() : "";
        const rawDriver = typeof parsed["driver"] === "string" ? parsed["driver"].trim() : "";
        const rawAcpId =
          typeof parsed["acpRegistryAgentId"] === "string"
            ? parsed["acpRegistryAgentId"].trim()
            : "";
        const canonicalCandidate =
          (rawAcpId ? canonicalizeProbeProviderId(rawAcpId) : "") ||
          (rawInstanceId ? canonicalizeProbeProviderId(rawInstanceId) : "") ||
          (rawDriver && rawDriver !== "acpRegistry" ? canonicalizeProbeProviderId(rawDriver) : "");
        const canonical =
          canonicalCandidate &&
          PRISMUX_PROBE_PROVIDER_SPECS.some((spec) => spec.providerId === canonicalCandidate)
            ? canonicalCandidate
            : rawDriver && rawDriver !== "acpRegistry"
              ? canonicalizeProbeProviderId(rawDriver)
              : "";
        if (
          !canonical ||
          !PRISMUX_PROBE_PROVIDER_SPECS.some((spec) => spec.providerId === canonical)
        ) {
          continue;
        }

        const meta = extractServerAuthFromSummary(parsed as CoreProviderSummary);
        if (!meta) {
          continue;
        }
        const enabled = parsed["enabled"] !== false && parsed["status"] !== "disabled";
        const isPrimaryInstance =
          rawInstanceId.toLowerCase() === canonical.toLowerCase() ||
          fileName.toLowerCase() === `${canonical.toLowerCase()}.json`;
        const checkedAtRaw = typeof parsed["checkedAt"] === "string" ? parsed["checkedAt"] : "";
        const checkedAtMs = checkedAtRaw ? Date.parse(checkedAtRaw) || 0 : 0;
        const score = (enabled ? 100 : 0) + (isPrimaryInstance ? 50 : 0);
        const models = extractProviderModelEntriesFromSummary(parsed as CoreProviderSummary);

        const existing = bestByCanonical.get(canonical);
        if (
          !existing ||
          score > existing.score ||
          (score === existing.score && checkedAtMs > existing.checkedAtMs)
        ) {
          bestByCanonical.set(canonical, { score, checkedAtMs, meta, models, enabled });
        }
      } catch {
        // Ignore unreadable or malformed cache files cleanly.
      }
    }

    for (const [canonical, candidate] of bestByCanonical.entries()) {
      authMap.set(canonical, candidate.meta);
      if (candidate.enabled && candidate.models.length > 0) {
        modelsMap.set(canonical, candidate.models);
      }
    }
    return { authMap, modelsMap };
  }

  /**
   * Reads Prismux's own non-secret server provider status cache files under `<dataDir>/caches/*.json`.
   * Security floor: ONLY reads Prismux's own non-secret `ServerProvider` snapshots and extracts
   * strictly whitelisted metadata (`status`, `type`, `label`, `endpoint`, `subscriptionType`,
   * `requiresOpenaiAuth`, `models`); NEVER reads any OAuth credential files, emails, or tokens.
   */
  private readServerCacheDirSnapshots(): {
    authMap: Map<string, ServerProviderAuthMetadata>;
    modelsMap: Map<string, readonly CachedProviderModelEntry[]>;
  } {
    if (!this.dataDir) {
      return { authMap: new Map(), modelsMap: new Map() };
    }
    const cacheDir = join(this.dataDir, "caches");
    if (!existsSync(cacheDir)) {
      return { authMap: new Map(), modelsMap: new Map() };
    }

    let entries: string[];
    try {
      entries = readdirSync(cacheDir, { withFileTypes: true })
        .filter((entry) => entry.isFile() && entry.name.endsWith(".json"))
        .map((entry) => entry.name);
    } catch {
      return { authMap: new Map(), modelsMap: new Map() };
    }

    const rawFiles: Array<{ fileName: string; rawText: string }> = [];
    for (const fileName of entries) {
      if (fileName === "codex-local-probe.json") {
        continue;
      }
      try {
        rawFiles.push({ fileName, rawText: readFileSync(join(cacheDir, fileName), "utf8") });
      } catch {
        // Ignore unreadable cache files cleanly.
      }
    }
    return this.parseServerCacheDirFileEntries(rawFiles);
  }

  /**
   * Asynchronous non-blocking counterpart to `readServerCacheDirSnapshots` using `fs/promises`.
   */
  private async readServerCacheDirSnapshotsAsync(): Promise<{
    authMap: Map<string, ServerProviderAuthMetadata>;
    modelsMap: Map<string, readonly CachedProviderModelEntry[]>;
  }> {
    if (!this.dataDir) {
      return { authMap: new Map(), modelsMap: new Map() };
    }
    const cacheDir = join(this.dataDir, "caches");

    let entries: string[];
    try {
      entries = (await readdirAsync(cacheDir, { withFileTypes: true }))
        .filter(
          (entry) =>
            entry.isFile() &&
            entry.name.endsWith(".json") &&
            entry.name !== "codex-local-probe.json",
        )
        .map((entry) => entry.name);
    } catch {
      return { authMap: new Map(), modelsMap: new Map() };
    }

    const loaded = await Promise.all(
      entries.map(async (fileName) => {
        try {
          const rawText = await readFileAsync(join(cacheDir, fileName), "utf8");
          return { fileName, rawText };
        } catch {
          return null;
        }
      }),
    );
    const rawFiles = loaded.filter(
      (item): item is { fileName: string; rawText: string } => item !== null,
    );
    return this.parseServerCacheDirFileEntries(rawFiles);
  }

  private hydrateFromServerCacheDir(forceRefresh: boolean): {
    authMap: Map<string, ServerProviderAuthMetadata>;
    modelsMap: Map<string, readonly CachedProviderModelEntry[]>;
  } {
    const nowMs = this.now();
    if (
      !forceRefresh &&
      this.diskCacheHydratedAt > 0 &&
      nowMs - this.diskCacheHydratedAt < SERVER_AUTH_SUCCESS_TTL_MS
    ) {
      return {
        authMap: this.lastServerAuthByProvider,
        modelsMap: this.lastProviderModelsByProvider,
      };
    }
    const { authMap, modelsMap } = this.readServerCacheDirSnapshots();
    if (authMap.size > 0 || forceRefresh) {
      for (const [providerId, meta] of authMap.entries()) {
        if (forceRefresh || !this.lastServerAuthByProvider.has(providerId)) {
          this.lastServerAuthByProvider.set(providerId, meta);
        }
      }
    }
    if (modelsMap.size > 0 || forceRefresh) {
      for (const [providerId, models] of modelsMap.entries()) {
        if (forceRefresh || !this.lastProviderModelsByProvider.has(providerId)) {
          this.lastProviderModelsByProvider.set(providerId, models);
        }
      }
    }
    this.diskCacheHydratedAt = nowMs;
    return { authMap, modelsMap };
  }

  private async fetchServerAuthMap(
    timeoutMs: number = this.cliTimeoutMs,
    forceRefresh = false,
  ): Promise<Map<string, ServerProviderAuthMetadata>> {
    if (this.serverAuthResolver) {
      const map = new Map<string, ServerProviderAuthMetadata>();
      const modelsMap = new Map<string, readonly CachedProviderModelEntry[]>();
      try {
        const resolved = await this.serverAuthResolver();
        for (const [rawId, meta] of Object.entries(resolved)) {
          if (meta) {
            const canonical = canonicalizeProbeProviderId(rawId);
            map.set(canonical, meta);
            const models = normalizeCachedModelEntries(meta.models);
            if (models.length > 0 && !modelsMap.has(canonical)) {
              modelsMap.set(canonical, models);
            }
          }
        }
        this.lastServerAuthByProvider = map;
        if (modelsMap.size > 0) {
          this.lastProviderModelsByProvider = modelsMap;
        }
        return map;
      } catch {
        return this.lastServerAuthByProvider;
      }
    }

    const diskSnapshots = await this.readServerCacheDirSnapshotsAsync();
    const applyDiskSnapshotsToCache = (): Map<string, ServerProviderAuthMetadata> => {
      if (diskSnapshots.authMap.size > 0) {
        const merged = new Map<string, ServerProviderAuthMetadata>(
          forceRefresh ? [] : this.lastServerAuthByProvider,
        );
        for (const [canonical, meta] of diskSnapshots.authMap.entries()) {
          merged.set(canonical, meta);
        }
        this.lastServerAuthByProvider = merged;
      }
      if (diskSnapshots.modelsMap.size > 0) {
        const mergedModels = new Map<string, readonly CachedProviderModelEntry[]>(
          forceRefresh ? [] : this.lastProviderModelsByProvider,
        );
        for (const [canonical, models] of diskSnapshots.modelsMap.entries()) {
          mergedModels.set(canonical, models);
        }
        this.lastProviderModelsByProvider = mergedModels;
      }
      this.diskCacheHydratedAt = this.now();
      return this.lastServerAuthByProvider;
    };

    const coreRpc = this.coreRpcClient;
    if (!coreRpc?.isConnected()) {
      return diskSnapshots.authMap.size > 0
        ? applyDiskSnapshotsToCache()
        : new Map<string, ServerProviderAuthMetadata>();
    }
    if (
      typeof coreRpc.isLegacyMethodAvailable === "function" &&
      !coreRpc.isLegacyMethodAvailable("provider.list")
    ) {
      return applyDiskSnapshotsToCache();
    }

    const nowMs = this.now();
    if (nowMs < this.serverAuthBackoffUntil) {
      return applyDiskSnapshotsToCache();
    }
    if (
      !forceRefresh &&
      this.serverAuthFetchedAt > 0 &&
      nowMs - this.serverAuthFetchedAt < SERVER_AUTH_SUCCESS_TTL_MS
    ) {
      return this.lastServerAuthByProvider;
    }
    if (this.inflightServerAuthFetch !== null) {
      return this.inflightServerAuthFetch;
    }

    const rpcTimeoutMs = Math.min(
      SERVER_AUTH_RPC_TIMEOUT_MS,
      Math.max(150, Math.floor(timeoutMs / 4)),
    );

    const run = (async (): Promise<Map<string, ServerProviderAuthMetadata>> => {
      const map = new Map<string, ServerProviderAuthMetadata>(diskSnapshots.authMap);
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        const listPromise = coreRpc.listProviders(rpcTimeoutMs);
        // Prevent late timeouts from custom mock clients from triggering UnhandledPromiseRejection.
        listPromise.catch(() => undefined);
        const list = await Promise.race<CoreProviderSummary[] | null>([
          listPromise,
          new Promise<null>((resolveTimeout) => {
            timer = setTimeout(() => resolveTimeout(null), rpcTimeoutMs + 50);
          }),
        ]);
        if (list === null) {
          this.serverAuthBackoffUntil = this.now() + SERVER_AUTH_FAILURE_BACKOFF_MS;
          return applyDiskSnapshotsToCache();
        }
        const modelsMap = new Map<string, readonly CachedProviderModelEntry[]>(
          diskSnapshots.modelsMap,
        );
        const driverFallbacks: Array<{
          readonly keys: readonly string[];
          readonly models: readonly CachedProviderModelEntry[];
        }> = [];
        for (const item of list) {
          const canonical = canonicalizeProbeProviderId(item.id);
          const meta = extractServerAuthFromSummary(item);
          if (meta) {
            map.set(canonical, meta);
          }
          const isDisabled =
            item["enabled"] === false || item.state === "disabled" || item["status"] === "disabled";
          if (!isDisabled) {
            const models = extractProviderModelEntriesFromSummary(item);
            if (models.length > 0) {
              if (canonical && !modelsMap.has(canonical)) {
                modelsMap.set(canonical, models);
              }
              const fallbackKeys: string[] = [];
              if (typeof item["instanceId"] === "string" && item["instanceId"].trim().length > 0) {
                fallbackKeys.push(canonicalizeProbeProviderId(item["instanceId"]));
              }
              if (typeof item["driver"] === "string" && item["driver"].trim().length > 0) {
                fallbackKeys.push(canonicalizeProbeProviderId(item["driver"]));
              }
              if (
                typeof item["acpRegistryAgentId"] === "string" &&
                item["acpRegistryAgentId"].trim().length > 0
              ) {
                fallbackKeys.push(canonicalizeProbeProviderId(item["acpRegistryAgentId"]));
              }
              const configRec = isPlainRecord(item["config"]) ? item["config"] : null;
              if (
                typeof configRec?.["agentId"] === "string" &&
                configRec["agentId"].trim().length > 0
              ) {
                fallbackKeys.push(canonicalizeProbeProviderId(configRec["agentId"]));
              }
              if (fallbackKeys.length > 0) {
                driverFallbacks.push({ keys: fallbackKeys, models });
              }
            }
          }
        }
        for (const fallback of driverFallbacks) {
          for (const key of fallback.keys) {
            if (key && !modelsMap.has(key)) {
              modelsMap.set(key, fallback.models);
            }
          }
        }
        this.lastServerAuthByProvider = map;
        this.lastProviderModelsByProvider = modelsMap;
        this.serverAuthFetchedAt = this.now();
        this.serverAuthBackoffUntil = 0;
        return map;
      } catch {
        this.serverAuthBackoffUntil = this.now() + SERVER_AUTH_FAILURE_BACKOFF_MS;
        return applyDiskSnapshotsToCache();
      } finally {
        if (timer !== undefined) {
          clearTimeout(timer);
        }
      }
    })().finally(() => {
      if (this.inflightServerAuthFetch === run) {
        this.inflightServerAuthFetch = null;
      }
    });

    this.inflightServerAuthFetch = run;
    return run;
  }

  private async probeSingleWithServerAuth(
    canonicalProviderId: string,
    serverAuth: ServerProviderAuthMetadata | null,
    timeoutMs: number,
    probeOpts?: { refresh?: boolean; deepScan?: boolean },
  ): Promise<PrismuxProviderProbeSnapshot> {
    const spec = this.getProviderSpec(canonicalProviderId);
    if (!spec) {
      return this.getCachedOrClassifySync(canonicalProviderId, { serverAuth });
    }

    const cliResult = await this.cliProbeFn(spec.command, [...spec.args], timeoutMs, probeOpts);
    return this.finalizeProbeSnapshot(spec, cliResult, serverAuth);
  }

  private async finalizeProbeSnapshot(
    spec: ProviderProbeSpec,
    cliResult: CliProbeResult,
    serverAuth: ServerProviderAuthMetadata | null,
  ): Promise<PrismuxProviderProbeSnapshot> {
    const installed = cliResult.found;
    const binaryPath = cliResult.path ?? null;
    let version = cliResult.version ?? null;
    let cliError = cliResult.error ?? null;
    if (spec.providerId === "dsh" && installed && (!version || isPlaceholderDshVersion(version))) {
      const resolvedDshVersion = await resolveDshInstalledVersionFastAsync({
        binaryPath,
        env: this.env,
        platform: this.platform,
        homeDir: this.homeDir,
      });
      if (resolvedDshVersion) {
        version = resolvedDshVersion;
        if (!cliResult.version && cliError) {
          cliError = null;
        }
      }
    }

    const classification = await classifyProviderAuthAsync({
      providerId: spec.providerId,
      installed,
      binaryPath,
      env: this.env,
      homeDir: this.homeDir,
      workspacePath: this.workspacePath,
      platform: this.platform,
      serverAuth,
    });

    // Rule B: If the CLI binary is confirmed present on disk and auth mode is resolved,
    // a slow `--version` timeout degrades gracefully to `ready` (instead of false degraded
    // failure), while genuine non-timeout launch/exit crashes remain `degraded`.
    const gracefulSlowVersion =
      installed && binaryPath !== null && cliResult.timedOut === true && !version;
    if (gracefulSlowVersion) {
      cliError = null;
    }

    let status: ProviderProbeStatus;
    if (!installed) {
      status = "not_installed";
    } else if (!gracefulSlowVersion && (!version || cliError)) {
      status = "degraded";
    } else if (classification.explicitlyUnauthenticated) {
      status = "unauthenticated";
    } else {
      status = "ready";
    }

    const checkedAtMs = this.now();
    const snapshot: PrismuxProviderProbeSnapshot = {
      providerId: spec.providerId,
      displayName: spec.displayName,
      installed,
      version,
      binaryPath,
      status,
      authMode: classification.authMode,
      authSource: classification.authSource,
      endpoint: classification.endpoint,
      authLabel: classification.authLabel,
      checkedAt: new Date(checkedAtMs).toISOString(),
      ...(cliError ? { error: cliError } : {}),
      latencyMs: cliResult.latencyMs,
    };

    const ttlMs = gracefulSlowVersion
      ? Math.min(this.negativeCacheTtlMs, TIMED_OUT_INSTALLED_CACHE_TTL_MS)
      : installed && !cliError
        ? this.positiveCacheTtlMs
        : this.negativeCacheTtlMs;
    if (ttlMs > 0) {
      this.cache.set(spec.providerId, {
        snapshot,
        expiresAt: checkedAtMs + ttlMs,
      });
    }

    return snapshot;
  }
}
