import { useAtomValue } from "@effect/atom-react";
import {
  ProviderDriverKind,
  type ProviderInstanceId,
  type UsageProviderKind,
} from "@prismux/core-contracts";

import {
  CANONICAL_PROVIDER_DISPLAY_NAMES,
  formatAgentBrandName,
  resolveAgentBrandId,
  resolveProviderEntryDisplayName,
} from "../../prismux/agentBrand";
import { resolveConfiguredProviderDisplayName } from "../../prismux/providerDisplayName";
import {
  brandProviderInstanceEntries,
  deriveProviderInstanceEntries,
  disambiguateProviderInstanceDisplayNames,
  orderItemsByConfiguredProviderOrder,
  orderProviderInstanceEntries,
  type ProviderInstanceEntry,
} from "../../providerInstances";
import { primaryServerProvidersAtom, primaryServerSettingsAtom } from "../../state/server";
import { formatUsageModelDisplayName, unwrapUsageModelSlug } from "./usageCallTelemetryStore";
import type { UsageMetric } from "./usageShortcuts";

export { formatUsageModelDisplayName, unwrapUsageModelSlug };

type UsageProviderPresentation = {
  readonly label: string;
  readonly color: string;
  readonly driverKind: ProviderDriverKind;
  readonly acpRegistryAgentId?: string | undefined;
};

export interface UsageProviderDisplayInfo {
  readonly label: string;
  readonly driverKind: ProviderDriverKind | null;
  readonly acpRegistryAgentId?: string | undefined;
  readonly acpRegistryIconUrl?: string | undefined;
  readonly instanceId?: ProviderInstanceId | undefined;
}

export const PROVIDER_PRESENTATION: Readonly<Record<UsageProviderKind, UsageProviderPresentation>> =
  {
    codex: {
      label: CANONICAL_PROVIDER_DISPLAY_NAMES.codex,
      color: "var(--contrast-foreground)",
      driverKind: ProviderDriverKind.make("codex"),
    },
    claude: {
      label: CANONICAL_PROVIDER_DISPLAY_NAMES.claude,
      color: "#d97757",
      driverKind: ProviderDriverKind.make("claudeAgent"),
    },
    grok: {
      label: CANONICAL_PROVIDER_DISPLAY_NAMES.grok,
      color: "color-mix(in oklab, var(--contrast-foreground) 72%, var(--background))",
      driverKind: ProviderDriverKind.make("grok"),
    },
    cursor: {
      label: CANONICAL_PROVIDER_DISPLAY_NAMES.cursor,
      color: "#8b8b8b",
      driverKind: ProviderDriverKind.make("cursor"),
    },
    opencode: {
      label: CANONICAL_PROVIDER_DISPLAY_NAMES.opencode,
      color: "#5b9bbd",
      driverKind: ProviderDriverKind.make("opencode"),
    },
    antigravity: {
      label: CANONICAL_PROVIDER_DISPLAY_NAMES.antigravity,
      color: "#8c7bd1",
      driverKind: ProviderDriverKind.make("antigravity"),
    },
    pi: {
      label: CANONICAL_PROVIDER_DISPLAY_NAMES.pi,
      color: "#4d9f8a",
      driverKind: ProviderDriverKind.make("pi"),
    },
    muse: {
      label: CANONICAL_PROVIDER_DISPLAY_NAMES.muse,
      color: "#0866ff",
      driverKind: ProviderDriverKind.make("muse"),
    },
    dsh: {
      label: CANONICAL_PROVIDER_DISPLAY_NAMES.dsh,
      color: "#4d6bfe",
      driverKind: ProviderDriverKind.make("acpRegistry"),
      acpRegistryAgentId: "dsh",
    },
    acp: {
      label: CANONICAL_PROVIDER_DISPLAY_NAMES.acp,
      color: "#14b8a6",
      driverKind: ProviderDriverKind.make("acpRegistry"),
    },
  };

export const PROVIDER_ORDER = Object.keys(PROVIDER_PRESENTATION) as UsageProviderKind[];

/** Built-in active drivers shown by default when no explicit configuration or history exists. */
export const ACTIVE_USAGE_PROVIDER_ORDER: readonly UsageProviderKind[] = [
  "codex",
  "claude",
  "antigravity",
  "opencode",
  "pi",
  "dsh",
];

/** Retired legacy providers kept solely for rendering existing historical usage/limit records. */
export const LEGACY_USAGE_PROVIDER_KINDS: ReadonlySet<UsageProviderKind> = new Set([
  "grok",
  "cursor",
  "muse",
]);

function isAntigravityProviderEntry(entry: ProviderInstanceEntry): boolean {
  return (
    resolveAgentBrandId(entry.driverKind) === "antigravity" ||
    resolveAgentBrandId(entry.acpRegistryAgentId) === "antigravity" ||
    resolveAgentBrandId(entry.instanceId) === "antigravity" ||
    resolveAgentBrandId(entry.displayName) === "antigravity"
  );
}

function mapConfiguredEntryToUsageProviderKind(
  entry: ProviderInstanceEntry,
): UsageProviderKind | null {
  if (isDshProviderEntry(entry)) return "dsh";
  if (isAntigravityProviderEntry(entry)) return "antigravity";
  switch (entry.driverKind) {
    case "codex":
      return "codex";
    case "claudeAgent":
      return "claude";
    case "antigravity":
      return "antigravity";
    case "opencode":
      return "opencode";
    case "pi":
      return "pi";
    case "acpRegistry":
      return "acp";
    default:
      return null;
  }
}

function mapDriverKindToUsageProviderKind(driver: ProviderDriverKind): UsageProviderKind | null {
  for (const kind of PROVIDER_ORDER) {
    if (PROVIDER_PRESENTATION[kind].driverKind === driver) {
      return kind;
    }
  }
  return null;
}

/**
 * Computes the dynamic provider filter list for UsagePage:
 *   (configured/enabled active providers) ∪ (providers with non-zero usage) ∪ (providers with limits).
 * Retired legacy providers (`grok`, `cursor`, `muse`) are excluded unless backed by real usage/limit data.
 */
export function resolveVisibleUsageProviders(input: {
  readonly configuredEntries?: ReadonlyArray<ProviderInstanceEntry> | undefined;
  readonly providerOrder?: ReadonlyArray<ProviderInstanceId> | null | undefined;
  readonly usageTotals?:
    | ReadonlyArray<{
        readonly provider: UsageProviderKind;
        readonly costUsd: number;
        readonly totalTokens: number;
      }>
    | undefined;
  readonly limitDrivers?: ReadonlyArray<ProviderDriverKind> | undefined;
}): readonly UsageProviderKind[] {
  const visible = new Set<UsageProviderKind>();

  const entries = input.configuredEntries ?? [];
  const enabledEntries = entries.filter((entry) => entry.enabled);
  const enabledInstalledEntries = enabledEntries.filter((entry) => entry.installed);
  const configuredPool =
    enabledInstalledEntries.length > 0
      ? enabledInstalledEntries
      : enabledEntries.length > 0
        ? enabledEntries
        : entries;
  for (const entry of configuredPool) {
    const kind = mapConfiguredEntryToUsageProviderKind(entry);
    if (kind && !LEGACY_USAGE_PROVIDER_KINDS.has(kind)) {
      visible.add(kind);
    }
  }

  for (const total of input.usageTotals ?? []) {
    if (total.totalTokens > 0 || total.costUsd > 0) {
      visible.add(total.provider);
    }
  }

  for (const driver of input.limitDrivers ?? []) {
    const kind = mapDriverKindToUsageProviderKind(driver);
    if (kind) {
      visible.add(kind);
    }
  }

  const baseList =
    visible.size > 0
      ? PROVIDER_ORDER.filter((provider) => visible.has(provider))
      : [...ACTIVE_USAGE_PROVIDER_ORDER];

  return orderUsageProviders(baseList, input.configuredEntries, input.providerOrder);
}

function isDshProviderEntry(entry: ProviderInstanceEntry): boolean {
  return (
    resolveAgentBrandId(entry.driverKind) === "dsh" ||
    resolveAgentBrandId(entry.acpRegistryAgentId) === "dsh" ||
    resolveAgentBrandId(entry.instanceId) === "dsh" ||
    resolveAgentBrandId(entry.displayName) === "dsh"
  );
}

function pickPreferredEntry(
  matches: ReadonlyArray<ProviderInstanceEntry>,
): ProviderInstanceEntry | undefined {
  if (matches.length === 0) return undefined;
  const enabled = matches.filter((entry) => entry.enabled);
  const pool = enabled.length > 0 ? enabled : matches;
  return (
    pool.find((entry) => entry.hasCustomDisplayName === true) ??
    pool.find(isDshProviderEntry) ??
    pool[0]
  );
}

function findConfiguredDshEntry(
  entries?: ReadonlyArray<ProviderInstanceEntry>,
): ProviderInstanceEntry | undefined {
  if (!entries || entries.length === 0) return undefined;
  return pickPreferredEntry(entries.filter(isDshProviderEntry));
}

function findConfiguredAcpRegistryEntries(
  entries?: ReadonlyArray<ProviderInstanceEntry>,
): ReadonlyArray<ProviderInstanceEntry> {
  if (!entries || entries.length === 0) return [];
  return entries.filter(
    (entry) =>
      entry.driverKind === "acpRegistry" &&
      !isDshProviderEntry(entry) &&
      !isAntigravityProviderEntry(entry),
  );
}

function findConfiguredAcpRegistryEntry(
  entries?: ReadonlyArray<ProviderInstanceEntry>,
): ProviderInstanceEntry | undefined {
  return pickPreferredEntry(findConfiguredAcpRegistryEntries(entries));
}

export function resolveUsageProviderDisplay(
  provider: UsageProviderKind | string,
  entries?: ReadonlyArray<ProviderInstanceEntry>,
  fallbackAcpLabel?: string,
): UsageProviderDisplayInfo {
  const trimmed = (provider ?? "").trim();
  const lowered = trimmed.toLowerCase();

  if (lowered === "dsh" || resolveAgentBrandId(trimmed) === "dsh") {
    const dshEntry = findConfiguredDshEntry(entries);
    return {
      label: dshEntry ? resolveProviderEntryDisplayName(dshEntry) : PROVIDER_PRESENTATION.dsh.label,
      driverKind: dshEntry?.driverKind ?? PROVIDER_PRESENTATION.dsh.driverKind,
      acpRegistryAgentId: "dsh",
      ...(dshEntry ? { instanceId: dshEntry.instanceId } : {}),
    };
  }

  if (
    lowered === "acp" ||
    lowered === "acpregistry" ||
    lowered === "acp-registry" ||
    lowered === "acp_registry"
  ) {
    const nonDshAcpEntries = findConfiguredAcpRegistryEntries(entries);
    const enabledNonDshAcp = nonDshAcpEntries.filter((entry) => entry.enabled);
    const pool = enabledNonDshAcp.length > 0 ? enabledNonDshAcp : nonDshAcpEntries;
    const acpEntry = pool.length === 1 ? pool[0] : findConfiguredAcpRegistryEntry(entries);
    if (acpEntry && (lowered !== "acp" || pool.length === 1)) {
      return {
        label: resolveProviderEntryDisplayName(acpEntry),
        driverKind: ProviderDriverKind.make("acpRegistry"),
        ...(acpEntry.acpRegistryAgentId ? { acpRegistryAgentId: acpEntry.acpRegistryAgentId } : {}),
        ...(acpEntry.acpRegistryIconUrl ? { acpRegistryIconUrl: acpEntry.acpRegistryIconUrl } : {}),
        instanceId: acpEntry.instanceId,
      };
    }
    return {
      label: fallbackAcpLabel?.trim() || PROVIDER_PRESENTATION.acp.label,
      driverKind: ProviderDriverKind.make("acpRegistry"),
    };
  }

  if (trimmed in PROVIDER_PRESENTATION) {
    const info = PROVIDER_PRESENTATION[trimmed as UsageProviderKind];
    const lookupKey = info.acpRegistryAgentId ?? info.driverKind;
    const label = resolveConfiguredProviderDisplayName({
      provider: lookupKey,
      driverKind: info.driverKind,
      acpRegistryAgentId: info.acpRegistryAgentId,
      providerInstances: entries,
      fallbackDisplayName: info.label,
    });
    return {
      label,
      driverKind: info.driverKind,
      ...(info.acpRegistryAgentId ? { acpRegistryAgentId: info.acpRegistryAgentId } : {}),
    };
  }

  if (entries && entries.length > 0) {
    const exact = entries.find(
      (entry) =>
        entry.instanceId === trimmed ||
        entry.instanceId.toLowerCase() === lowered ||
        entry.acpRegistryAgentId?.toLowerCase() === lowered,
    );
    if (exact) {
      return {
        label: resolveProviderEntryDisplayName(exact),
        driverKind: exact.driverKind,
        ...(exact.acpRegistryAgentId
          ? { acpRegistryAgentId: exact.acpRegistryAgentId }
          : isDshProviderEntry(exact)
            ? { acpRegistryAgentId: "dsh" }
            : {}),
        ...(exact.acpRegistryIconUrl ? { acpRegistryIconUrl: exact.acpRegistryIconUrl } : {}),
        instanceId: exact.instanceId,
      };
    }
    return {
      label: resolveConfiguredProviderDisplayName({
        provider: trimmed,
        providerInstances: entries,
      }),
      driverKind: null,
    };
  }

  return {
    label: trimmed ? formatAgentBrandName(trimmed) : trimmed,
    driverKind: null,
  };
}

export function resolveUsageProviderLabel(
  provider: UsageProviderKind | string,
  entries?: ReadonlyArray<ProviderInstanceEntry>,
  fallbackAcpLabel?: string,
): string {
  return resolveUsageProviderDisplay(provider, entries, fallbackAcpLabel).label;
}

export function orderUsageProviders<T extends string>(
  providers: readonly T[],
  entries?: ReadonlyArray<ProviderInstanceEntry>,
  providerOrder?: ReadonlyArray<ProviderInstanceId> | null,
): readonly T[] {
  if (providers.length <= 1 || (!providerOrder?.length && (!entries || entries.length === 0))) {
    return providers;
  }
  return orderItemsByConfiguredProviderOrder(
    providers,
    (provider) => {
      if (provider in PROVIDER_PRESENTATION) {
        const presentation = PROVIDER_PRESENTATION[provider as UsageProviderKind];
        return presentation.acpRegistryAgentId ?? presentation.driverKind;
      }
      return provider;
    },
    entries ?? [],
    providerOrder,
  );
}

export function useConfiguredUsageProviders(overrides?: {
  readonly providerEntries?: ReadonlyArray<ProviderInstanceEntry> | undefined;
  readonly providerOrder?: ReadonlyArray<ProviderInstanceId> | null | undefined;
}) {
  const serverProviders = useAtomValue(primaryServerProvidersAtom);
  const serverSettings = useAtomValue(primaryServerSettingsAtom);
  const effectiveProviderOrder =
    overrides?.providerOrder !== undefined ? overrides.providerOrder : serverSettings.providerOrder;
  const entries: ReadonlyArray<ProviderInstanceEntry> =
    overrides?.providerEntries !== undefined
      ? overrides.providerEntries
      : disambiguateProviderInstanceDisplayNames(
          orderProviderInstanceEntries(
            brandProviderInstanceEntries(
              deriveProviderInstanceEntries(serverProviders),
              serverSettings,
            ),
            serverSettings.providerOrder,
          ),
        );

  const getLabel = (provider: UsageProviderKind | string) =>
    resolveUsageProviderLabel(provider, entries);
  const orderProviders = <T extends string>(providers: readonly T[]) =>
    orderUsageProviders(providers, entries, effectiveProviderOrder);

  return {
    entries,
    providerOrder: effectiveProviderOrder,
    getLabel,
    orderProviders,
  };
}

export function providersWithUsage(
  totals: readonly {
    readonly provider: UsageProviderKind;
    readonly costUsd: number;
    readonly totalTokens: number;
  }[],
): readonly UsageProviderKind[] {
  const active = new Set(
    totals
      .filter((entry) => entry.totalTokens > 0 || entry.costUsd > 0)
      .map((entry) => entry.provider),
  );
  return PROVIDER_ORDER.filter((provider) => active.has(provider));
}

export function rankProvidersByMetric(
  providers: readonly UsageProviderKind[],
  totals: readonly {
    readonly provider: UsageProviderKind;
    readonly costUsd: number;
    readonly totalTokens: number;
  }[],
  metric: UsageMetric,
): readonly UsageProviderKind[] {
  const field = metric === "cost" ? "costUsd" : "totalTokens";
  const value = (provider: UsageProviderKind) =>
    totals.find((entry) => entry.provider === provider)?.[field] ?? 0;
  return providers.toSorted((left, right) => value(right) - value(left));
}
