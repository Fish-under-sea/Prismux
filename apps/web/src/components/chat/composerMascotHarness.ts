import {
  CANONICAL_HARNESS_DISPLAY_NAMES,
  normalizeKnownCanonicalHarnessId,
  resolveCanonicalHarnessIdFromDriver,
  resolveCanonicalHarnessIdFromInstanceId,
  type KnownCanonicalHarnessId,
  type ServerProvider,
} from "@prismux/core-contracts";

export interface ComposerMascotHarnessInput {
  /** Active model slug/name in the Composer; takes priority over Harness identity. */
  readonly selectedModel?: string | null | undefined;
  readonly providerStatus?:
    | Pick<ServerProvider, "canonicalHarnessId" | "driver" | "instanceId">
    | null
    | undefined;
  readonly driverKind?: string | null | undefined;
  readonly instanceId?: string | null | undefined;
}

export interface ComposerMascotHarnessResolution {
  readonly harnessId: string;
  readonly displayLabel: string;
  readonly source: "model" | "canonical" | "driver" | "instance" | "fallback";
}

export interface MascotCatalogEntry {
  readonly harnessId: string;
  readonly displayName: string;
  readonly status: "ready" | "pending";
  readonly hasAtlas: boolean;
  readonly accentColor?: string;
}

function formatFallbackHarnessLabel(harnessId: string): string {
  const known = normalizeKnownCanonicalHarnessId(harnessId);
  if (known) return CANONICAL_HARNESS_DISPLAY_NAMES[known];
  if (harnessId === "default") return "Prismux";
  return harnessId
    .split(/[-_]+/u)
    .filter((segment) => segment.length > 0)
    .map((segment) => segment.charAt(0).toUpperCase() + segment.slice(1))
    .join(" ");
}

const MODEL_MASCOT_DISPLAY_NAMES = {
  "claude-code": "Claude",
  antigravity: "Gemini",
  dsh: "DeepSeek",
  minimax: "MiniMax",
  grokbuild: "Grok",
  zcode: "GLM",
  qoder: "Qwen",
  codex: "Codex",
  pi: "Pi",
} as const;

/**
 * Maps an active Composer model slug/name (e.g. `claude-sonnet-4-6`, `gemini-2.5-pro`,
 * `gpt-5.4`, `deepseek-r1`, `minimax-m4`, `grok-4`, `glm-4.5`, `qwen3-coder`) to the
 * matching pixel mascot atlas ID. Returns `null` when the model family is unrecognized so
 * callers can cleanly fall back to Harness metadata.
 */
export function resolveMascotIdFromModel(
  selectedModel?: string | null | undefined,
): { readonly harnessId: string; readonly displayLabel: string } | null {
  const raw = selectedModel?.trim().toLowerCase();
  if (!raw || raw.length === 0) return null;

  const pick = (harnessId: keyof typeof MODEL_MASCOT_DISPLAY_NAMES) => ({
    harnessId,
    displayLabel: MODEL_MASCOT_DISPLAY_NAMES[harnessId],
  });

  // 1. Specific model family keywords (checked before vendor prefixes so routed
  //    models like `openrouter/anthropic/claude-opus-4` or `dsh/minimax-m4` match accurately).
  if (/(?:claude|sonnet|opus|haiku)/u.test(raw)) {
    return pick("claude-code");
  }
  if (/(?:gemini|gemma|antigravity)/u.test(raw)) {
    return pick("antigravity");
  }
  if (/(?:deepseek|\bdsh\b)/u.test(raw)) {
    return pick("dsh");
  }
  if (/(?:minimax|abab)/u.test(raw)) {
    return pick("minimax");
  }
  if (/grok/u.test(raw)) {
    return pick("grokbuild");
  }
  if (/(?:chatglm|glm|zhipu|bigmodel|zcode)/u.test(raw)) {
    return pick("zcode");
  }
  if (/(?:qwen|qwq|qoder|tongyi|dashscope)/u.test(raw)) {
    return pick("qoder");
  }
  if (/(?:gpt|codex|chatgpt|(?:^|[/:\s_-])o[134](?:$|[-._\s]))/u.test(raw)) {
    return pick("codex");
  }
  if (/(?:(?:^|[/:\s_-])pi(?:$|[-._\s/])|inflection)/u.test(raw)) {
    return pick("pi");
  }

  // 2. Vendor prefix fallbacks (e.g. `anthropic/...`, `google/...`, `openai/...`, `xai/...`).
  if (/(?:^|[/:\s_-])anthropic(?:$|[/:\s_-])/u.test(raw)) {
    return pick("claude-code");
  }
  if (/(?:^|[/:\s_-])google(?:$|[/:\s_-])/u.test(raw)) {
    return pick("antigravity");
  }
  if (/(?:^|[/:\s_-])openai(?:$|[/:\s_-])/u.test(raw)) {
    return pick("codex");
  }
  if (/(?:^|[/:\s_-])xai(?:$|[/:\s_-])/u.test(raw)) {
    return pick("grokbuild");
  }

  return null;
}

/**
 * Resolves the active Composer mascot identity by following the currently selected
 * **Model** first (`selectedModel`), and falling back gracefully to Harness metadata
 * (`canonicalHarnessId` -> built-in `driver` -> legacy `instanceId` stem) only when
 * no model is selected or the model family is unrecognized.
 */
export function resolveComposerMascotHarness(
  input: ComposerMascotHarnessInput,
): ComposerMascotHarnessResolution {
  const fromModel = resolveMascotIdFromModel(input.selectedModel);
  if (fromModel) {
    return {
      harnessId: fromModel.harnessId,
      displayLabel: fromModel.displayLabel,
      source: "model",
    };
  }

  const rawCanonical = input.providerStatus?.canonicalHarnessId?.trim();
  if (rawCanonical && rawCanonical.length > 0) {
    const known = normalizeKnownCanonicalHarnessId(rawCanonical);
    if (known) {
      return {
        harnessId: known,
        displayLabel: CANONICAL_HARNESS_DISPLAY_NAMES[known],
        source: "canonical",
      };
    }
    const normalizedSlug = rawCanonical.toLowerCase();
    return {
      harnessId: normalizedSlug,
      displayLabel: formatFallbackHarnessLabel(normalizedSlug),
      source: "canonical",
    };
  }

  const rawDriver = input.providerStatus?.driver ?? input.driverKind;
  const fromDriver = resolveCanonicalHarnessIdFromDriver(rawDriver);
  if (fromDriver) {
    return {
      harnessId: fromDriver,
      displayLabel: CANONICAL_HARNESS_DISPLAY_NAMES[fromDriver],
      source: "driver",
    };
  }

  const rawInstanceId = input.providerStatus?.instanceId ?? input.instanceId;
  const fromInstance = resolveCanonicalHarnessIdFromInstanceId(rawInstanceId);
  if (fromInstance) {
    return {
      harnessId: fromInstance,
      displayLabel: CANONICAL_HARNESS_DISPLAY_NAMES[fromInstance],
      source: "instance",
    };
  }

  return {
    harnessId: "default",
    displayLabel: "Prismux",
    source: "fallback",
  };
}

export function resolveMascotDisplayLabel(
  harnessId: string,
  catalogEntries?: ReadonlyArray<MascotCatalogEntry>,
): string {
  const known = normalizeKnownCanonicalHarnessId(harnessId);
  if (known) {
    return CANONICAL_HARNESS_DISPLAY_NAMES[known];
  }
  const matched = catalogEntries?.find((entry) => entry.harnessId === harnessId);
  if (matched?.displayName.trim()) {
    return matched.displayName.trim();
  }
  return formatFallbackHarnessLabel(harnessId);
}

/**
 * Picks which atlas Harness ID to draw from the installed mascot plugin catalog.
 * Returns the exact Harness atlas when ready, or smoothly degrades to the plugin's
 * default ready atlas when a Harness is pending or unknown.
 */
export function resolveMascotAtlasTarget(
  harnessId: string,
  catalogEntries: ReadonlyArray<MascotCatalogEntry>,
  defaultHarnessId = "claude-code",
): MascotCatalogEntry | null {
  const exactReady = catalogEntries.find(
    (entry) => entry.harnessId === harnessId && entry.hasAtlas,
  );
  if (exactReady) return exactReady;

  const fallbackDefault = catalogEntries.find(
    (entry) => entry.harnessId === defaultHarnessId && entry.hasAtlas,
  );
  if (fallbackDefault) return fallbackDefault;

  return catalogEntries.find((entry) => entry.hasAtlas) ?? null;
}

export interface EffectiveMascotSelection {
  readonly detectedHarnessId: string;
  readonly effectiveHarnessId: string;
  readonly isOverridden: boolean;
}

const OVERRIDE_HARNESS_ID_PATTERN = /^[a-z0-9][a-z0-9_-]{0,48}$/;

export function normalizeMascotOverrideHarnessId(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim().toLowerCase();
  if (trimmed.length === 0 || trimmed === "auto") return null;
  if (!OVERRIDE_HARNESS_ID_PATTERN.test(trimmed)) return null;
  return normalizeKnownCanonicalHarnessId(trimmed) ?? trimmed;
}

/**
 * Applies an optional user-pinned mascot override on top of the detected Harness.
 * Defaults to following the active Harness (`overrideHarnessId === null`) and
 * falls back automatically to the detected Harness if the pinned entry is missing or pending.
 */
export function resolveEffectiveMascotSelection(input: {
  readonly detectedHarnessId: string;
  readonly overrideHarnessId?: string | null | undefined;
  readonly catalogEntries: ReadonlyArray<MascotCatalogEntry>;
}): EffectiveMascotSelection {
  const normalizedOverride = normalizeMascotOverrideHarnessId(input.overrideHarnessId);
  if (normalizedOverride !== null) {
    const readyMatch = input.catalogEntries.find(
      (entry) => entry.harnessId === normalizedOverride && entry.hasAtlas,
    );
    if (readyMatch) {
      return {
        detectedHarnessId: input.detectedHarnessId,
        effectiveHarnessId: readyMatch.harnessId,
        isOverridden: true,
      };
    }
  }

  return {
    detectedHarnessId: input.detectedHarnessId,
    effectiveHarnessId: input.detectedHarnessId,
    isOverridden: false,
  };
}

export function isKnownCanonicalHarnessId(value: string): value is KnownCanonicalHarnessId {
  return normalizeKnownCanonicalHarnessId(value) === value;
}
