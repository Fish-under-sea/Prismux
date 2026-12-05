import {
  CANONICAL_HARNESS_DISPLAY_NAMES,
  normalizeKnownCanonicalHarnessId,
  resolveCanonicalHarnessIdFromDriver,
  resolveCanonicalHarnessIdFromInstanceId,
  type KnownCanonicalHarnessId,
  type ServerProvider,
} from "@prismux/core-contracts";

export interface ComposerMascotHarnessInput {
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
  readonly source: "canonical" | "driver" | "instance" | "fallback";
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

/**
 * Resolves the active Composer Harness identity strictly from Harness metadata
 * (`canonicalHarnessId` -> built-in `driver` -> legacy `instanceId` stem).
 *
 * Intentionally accepts NO `selectedModel` or `modelSelection` parameter so
 * changing models under the same Harness can never switch the mascot.
 */
export function resolveComposerMascotHarness(
  input: ComposerMascotHarnessInput,
): ComposerMascotHarnessResolution {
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
