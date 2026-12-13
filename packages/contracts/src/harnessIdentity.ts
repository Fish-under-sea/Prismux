export const KNOWN_CANONICAL_HARNESS_IDS = [
  "claude-code",
  "codex",
  "antigravity",
  "dsh",
  "pi",
  "zcode",
  "qoder",
  "grokbuild",
  "minimax",
  "opencode",
] as const;

export type KnownCanonicalHarnessId = (typeof KNOWN_CANONICAL_HARNESS_IDS)[number];

export const CANONICAL_HARNESS_DISPLAY_NAMES: Readonly<Record<KnownCanonicalHarnessId, string>> = {
  "claude-code": "Claude Code",
  codex: "Codex",
  antigravity: "Antigravity",
  dsh: "DSH",
  pi: "Pi",
  zcode: "ZCode",
  qoder: "Qoder",
  grokbuild: "Grok Build",
  minimax: "MiniMax",
  opencode: "OpenCode",
};

const DRIVER_TO_CANONICAL_HARNESS: Readonly<Record<string, KnownCanonicalHarnessId>> = {
  claudeagent: "claude-code",
  "claude-agent": "claude-code",
  "claude-code": "claude-code",
  codex: "codex",
  antigravity: "antigravity",
  pi: "pi",
  opencode: "opencode",
};

/**
 * Exact Harness alias lookup table.
 *
 * Intentionally excludes model IDs (e.g. `claude-sonnet-4`, `gpt-5`, `deepseek-r1`,
 * `gemini-2.5-pro`, `glm-4.7`, `grok-4`, `minimax-m2.5`) so Harness identity can
 * never be confused with or hijacked by a selected model name.
 */
const HARNESS_ALIAS_MAP: Readonly<Record<string, KnownCanonicalHarnessId>> = {
  // Claude Code
  claude: "claude-code",
  claudeagent: "claude-code",
  "claude-agent": "claude-code",
  "claude-agent-acp": "claude-code",
  "claude-code": "claude-code",
  "claude-code-acp": "claude-code",
  "claude-code-cli": "claude-code",
  claudecode: "claude-code",
  "anthropic-claude-code": "claude-code",
  "@anthropic-ai/claude-code": "claude-code",
  "@zed-industries/claude-code-acp": "claude-code",

  codex: "codex",
  "codex-acp": "codex",
  "codex-cli": "codex",
  "openai-codex": "codex",
  "@openai/codex": "codex",
  "@zed-industries/codex-acp": "codex",

  // Antigravity (`agy` kept strictly as underlying alias; UI copy always renders "Antigravity")
  antigravity: "antigravity",
  "antigravity-acp": "antigravity",
  "antigravity-cli": "antigravity",
  "google-antigravity": "antigravity",
  agy: "antigravity",
  "agy-acp": "antigravity",
  "agy-cli": "antigravity",
  "@google/antigravity": "antigravity",

  // DeepSeek Harness (DSH)
  dsh: "dsh",
  "dsh-acp": "dsh",
  "dsh-cli": "dsh",
  "dsh-next": "dsh",
  "dsh-desktop": "dsh",
  "dsh-desktop-beta": "dsh",
  "dsh-desktop-next": "dsh",
  "dsh-desktop-host": "dsh",
  "deepseek-harness": "dsh",
  "deepseek-harness-acp": "dsh",
  "deepseek-harness-cli": "dsh",
  "@deepseek-ai/dsh": "dsh",
  "@deepseek-ai/dsh-desktop-host": "dsh",

  // Pi / Oh-My-Pi
  pi: "pi",
  "pi-acp": "pi",
  "pi-cli": "pi",
  "pi-agent": "pi",
  "pi-coding-agent": "pi",
  "pi-mono": "pi",
  omp: "pi",
  "omp-acp": "pi",
  "oh-my-pi": "pi",
  "@mariozechner/pi-coding-agent": "pi",
  "@oh-my-pi/pi-coding-agent": "pi",
  "@earendil-works/pi-coding-agent": "pi",

  zcode: "zcode",
  "z-code": "zcode",
  "zcode-acp": "zcode",
  "zcode-cli": "zcode",
  "zai-zcode": "zcode",
  "zhipu-zcode": "zcode",
  "@zhipu/zcode": "zcode",
  "@zai/zcode": "zcode",

  qoder: "qoder",
  "qoder-acp": "qoder",
  "qoder-cli": "qoder",
  qodercli: "qoder",
  "qoder-agent": "qoder",
  "@qoder/cli": "qoder",
  "@qoder-ai/qodercli": "qoder",

  // Grok Build
  grokbuild: "grokbuild",
  "grok-build": "grokbuild",
  "grok-build-acp": "grokbuild",
  "grok-build-cli": "grokbuild",
  "grokbuild-acp": "grokbuild",
  "grokbuild-cli": "grokbuild",
  "xai-grok-build": "grokbuild",
  "@xai/grok-build": "grokbuild",
  "@xai/grokbuild": "grokbuild",

  minimax: "minimax",
  "minimax-acp": "minimax",
  "minimax-cli": "minimax",
  "minimax-agent": "minimax",
  "minimax-code": "minimax",
  "minimax-coding-agent": "minimax",
  "@minimax/cli": "minimax",
  "@minimax/code": "minimax",

  opencode: "opencode",
  "open-code": "opencode",
  "opencode-acp": "opencode",
  "opencode-cli": "opencode",
  "opencode-ai": "opencode",
  "@opencode-ai/opencode": "opencode",
};

const EXECUTABLE_EXTENSION_PATTERN = /\.(?:exe|cmd|bat|ps1|sh|mjs|cjs|js)$/iu;
const PACKAGE_VERSION_SUFFIX_PATTERN = /@[^/]+$/u;

function normalizeAliasCandidate(raw: string): string {
  const trimmed = raw.trim().toLowerCase();
  if (trimmed.length === 0) return "";
  if (trimmed.startsWith("@")) {
    const slashIndex = trimmed.indexOf("/");
    if (slashIndex > 0) {
      const scope = trimmed.slice(0, slashIndex);
      const pkg = trimmed
        .slice(slashIndex + 1)
        .replace(PACKAGE_VERSION_SUFFIX_PATTERN, "")
        .replace(EXECUTABLE_EXTENSION_PATTERN, "")
        .replace(/[\s_]+/gu, "-");
      return `${scope}/${pkg}`;
    }
  }
  return trimmed
    .replace(EXECUTABLE_EXTENSION_PATTERN, "")
    .replace(/[\s_]+/gu, "-")
    .replace(/-+/gu, "-")
    .replace(/^-+|-+$/gu, "");
}

/**
 * Resolves a canonical Harness ID from a built-in Prismux `ProviderDriverKind`.
 * Returns `undefined` for multi-harness drivers such as `acpRegistry`.
 */
export function resolveCanonicalHarnessIdFromDriver(
  driverKind: string | null | undefined,
): KnownCanonicalHarnessId | undefined {
  if (!driverKind) return undefined;
  const key = driverKind.trim().toLowerCase();
  return DRIVER_TO_CANONICAL_HARNESS[key];
}

/**
 * Normalizes a raw Harness identifier (driver kind, ACP registry `agentId`,
 * ACP `initializeResult.agentInfo.name`, or CLI executable/package token) into a
 * known canonical Harness ID. Returns `undefined` if unrecognized.
 */
export function normalizeKnownCanonicalHarnessId(
  raw: string | null | undefined,
): KnownCanonicalHarnessId | undefined {
  if (!raw) return undefined;
  const candidate = normalizeAliasCandidate(raw);
  if (candidate.length === 0) return undefined;
  const direct = HARNESS_ALIAS_MAP[candidate];
  if (direct) return direct;

  // Also check un-scoped package name when a scoped package uses a known harness pkg name
  if (candidate.startsWith("@")) {
    const slashIndex = candidate.indexOf("/");
    if (slashIndex > 0) {
      const pkgName = candidate.slice(slashIndex + 1);
      const byPkg = HARNESS_ALIAS_MAP[pkgName];
      if (byPkg) return byPkg;
    }
  }

  return undefined;
}

/**
 * Last-resort fallback for legacy provider snapshots lacking `canonicalHarnessId`:
 * extracts a known canonical Harness ID from an `instanceId` prefix or stem
 * (e.g. `claudeAgent-2`, `codex_work`, `acp-dsh-1`, `zcode-default`).
 */
export function resolveCanonicalHarnessIdFromInstanceId(
  instanceId: string | null | undefined,
): KnownCanonicalHarnessId | undefined {
  if (!instanceId) return undefined;
  const direct = normalizeKnownCanonicalHarnessId(instanceId);
  if (direct) return direct;

  const normalized = normalizeAliasCandidate(instanceId);
  if (normalized.length === 0) return undefined;

  const parts = normalized.split("-").filter((part) => part.length > 0);
  if (parts.length < 2) return undefined;

  // Try progressively shorter prefixes and two-token combinations (e.g. `claude-code`, `grok-build`, `deepseek-harness`).
  for (let start = 0; start < parts.length; start += 1) {
    const first = parts[start];
    if (
      !first ||
      first === "acp" ||
      first === "acpregistry" ||
      first === "registry" ||
      first === "local"
    ) {
      continue;
    }
    if (start + 2 < parts.length) {
      const three = normalizeKnownCanonicalHarnessId(
        `${first}-${parts[start + 1]}-${parts[start + 2]}`,
      );
      if (three) return three;
    }
    if (start + 1 < parts.length) {
      const two = normalizeKnownCanonicalHarnessId(`${first}-${parts[start + 1]}`);
      if (two) return two;
    }
    const one = normalizeKnownCanonicalHarnessId(first);
    if (one) return one;
  }

  return undefined;
}
