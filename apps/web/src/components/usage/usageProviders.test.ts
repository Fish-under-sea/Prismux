import { ProviderDriverKind, ProviderInstanceId } from "@prismux/core-contracts";
import { describe, expect, it } from "vite-plus/test";

import type { ProviderInstanceEntry } from "../../providerInstances";
import { isUsageLimitProviderVisible } from "./UsageLimits";
import {
  ACTIVE_USAGE_PROVIDER_ORDER,
  LEGACY_USAGE_PROVIDER_KINDS,
  orderUsageProviders,
  rankProvidersByMetric,
  resolveUsageProviderDisplay,
  resolveUsageProviderLabel,
  resolveVisibleUsageProviders,
} from "./usageProviders";

describe("rankProvidersByMetric", () => {
  it("ranks by the selected metric, highest first", () => {
    const totals = [
      { provider: "codex" as const, totalTokens: 100, costUsd: 20 },
      { provider: "claude" as const, totalTokens: 200, costUsd: 10 },
    ];
    const providers = ["codex", "claude"] as const;

    expect(rankProvidersByMetric(providers, totals, "tokens")).toEqual(["claude", "codex"]);
    expect(rankProvidersByMetric(providers, totals, "cost")).toEqual(["codex", "claude"]);
  });

  it("keeps ties in input order without reordering the shared provider list", () => {
    const totals = [
      { provider: "codex" as const, totalTokens: 10, costUsd: 1 },
      { provider: "claude" as const, totalTokens: 10, costUsd: 1 },
      { provider: "grok" as const, totalTokens: 20, costUsd: 2 },
    ];
    const providers = ["claude", "codex", "grok"] as const;

    expect(rankProvidersByMetric(providers, totals, "tokens")).toEqual(["grok", "claude", "codex"]);
    expect(providers).toEqual(["claude", "codex", "grok"]);
  });
});

describe("DSH & legacy acpRegistry provider resolution", () => {
  const customDshEntry: ProviderInstanceEntry = {
    instanceId: ProviderInstanceId.make("acpRegistry-dsh"),
    driverKind: ProviderDriverKind.make("acpRegistry"),
    displayName: "DeepSeek Studio",
    hasCustomDisplayName: true,
    acpRegistryAgentId: "dsh",
    enabled: true,
    installed: true,
    status: "ready",
    isDefault: false,
    isAvailable: true,
    snapshot: {} as ProviderInstanceEntry["snapshot"],
    models: [],
  };

  it("resolves dsh to configured custom display name (or DeepSeek Harness fallback) with dsh icon metadata", () => {
    const withCustom = resolveUsageProviderDisplay("dsh", [customDshEntry]);
    expect(withCustom.label).toBe("DeepSeek Studio");
    expect(withCustom.driverKind).toBe("acpRegistry");
    expect(withCustom.acpRegistryAgentId).toBe("dsh");

    const fallback = resolveUsageProviderDisplay("dsh", []);
    expect(fallback.label).toBe("DeepSeek Harness");
    expect(fallback.driverKind).toBe("acpRegistry");
    expect(fallback.acpRegistryAgentId).toBe("dsh");
  });

  it("excludes DSH from non-DSH ACP fallback and resolves non-DSH ACP instances cleanly", () => {
    const geminiEntry: ProviderInstanceEntry = {
      ...customDshEntry,
      instanceId: ProviderInstanceId.make("acp-gemini"),
      displayName: "Gemini CLI",
      hasCustomDisplayName: false,
      acpRegistryAgentId: "gemini",
    };

    // With only DSH configured, generic acpRegistry / acp must NOT mis-select DSH
    const withoutNonDsh = resolveUsageProviderDisplay("acpRegistry", [customDshEntry]);
    expect(withoutNonDsh.label).not.toBe("DeepSeek Studio");
    expect(withoutNonDsh.acpRegistryAgentId).toBeUndefined();

    // With Gemini configured alongside DSH, `acp` resolves Gemini cleanly without touching DSH
    const withGemini = resolveUsageProviderDisplay("acp", [customDshEntry, geminiEntry]);
    expect(withGemini.label).toBe("Gemini CLI");
    expect(withGemini.acpRegistryAgentId).toBe("gemini");

    expect(resolveUsageProviderLabel("acpRegistry", [], "ACP Agent")).toBe("ACP Agent");
    expect(resolveUsageProviderLabel("acpRegistry", [])).not.toBe("acpRegistry");
  });

  it("orders dsh accurately against configured providerOrder", () => {
    const codexEntry: ProviderInstanceEntry = {
      ...customDshEntry,
      instanceId: ProviderInstanceId.make("codex"),
      driverKind: ProviderDriverKind.make("codex"),
      displayName: "Codex",
      hasCustomDisplayName: false,
      acpRegistryAgentId: undefined,
    };
    const ordered = orderUsageProviders(
      ["codex", "dsh"],
      [codexEntry, customDshEntry],
      [customDshEntry.instanceId, codexEntry.instanceId],
    );
    expect(ordered).toEqual(["dsh", "codex"]);
  });
});

describe("resolveVisibleUsageProviders (dynamic active provider filter)", () => {
  const makeEntry = (
    instanceId: string,
    driverKind: string,
    displayName: string,
    overrides: Partial<ProviderInstanceEntry> = {},
  ): ProviderInstanceEntry => ({
    instanceId: ProviderInstanceId.make(instanceId),
    driverKind: ProviderDriverKind.make(driverKind as never),
    displayName,
    hasCustomDisplayName: false,
    enabled: true,
    installed: true,
    status: "ready",
    isDefault: false,
    isAvailable: true,
    snapshot: {} as ProviderInstanceEntry["snapshot"],
    models: [],
    ...overrides,
  });

  it("excludes retired legacy providers (grok / cursor / muse) from default active list", () => {
    expect(ACTIVE_USAGE_PROVIDER_ORDER).toEqual([
      "codex",
      "claude",
      "antigravity",
      "opencode",
      "pi",
      "dsh",
    ]);
    for (const retired of ["grok", "cursor", "muse"] as const) {
      expect(LEGACY_USAGE_PROVIDER_KINDS.has(retired)).toBe(true);
      expect(ACTIVE_USAGE_PROVIDER_ORDER).not.toContain(retired);
    }

    const fallback = resolveVisibleUsageProviders({});
    expect(fallback).toEqual(ACTIVE_USAGE_PROVIDER_ORDER);
    expect(fallback).not.toContain("grok");
    expect(fallback).not.toContain("cursor");
    expect(fallback).not.toContain("muse");
  });

  it("shows only configured enabled active providers and respects providerOrder without retired noise", () => {
    const codex = makeEntry("codex", "codex", "Codex");
    const claude = makeEntry("claudeAgent", "claudeAgent", "Claude");
    const dsh = makeEntry("acpRegistry-dsh", "acpRegistry", "DSH", {
      acpRegistryAgentId: "dsh",
      hasCustomDisplayName: true,
    });
    const disabledOpencode = makeEntry("opencode", "opencode", "OpenCode", { enabled: false });

    const visible = resolveVisibleUsageProviders({
      configuredEntries: [codex, claude, dsh, disabledOpencode],
      providerOrder: [dsh.instanceId, claude.instanceId, codex.instanceId],
    });
    expect(visible).toEqual(["dsh", "claude", "codex"]);
    expect(visible).not.toContain("grok");
    expect(visible).not.toContain("cursor");
    expect(visible).not.toContain("muse");
    expect(visible).not.toContain("opencode");
  });

  it("retains a retired provider in the filter ONLY when real historical usage exists", () => {
    const codex = makeEntry("codex", "codex", "Codex");
    const visible = resolveVisibleUsageProviders({
      configuredEntries: [codex],
      usageTotals: [
        { provider: "codex", totalTokens: 1200, costUsd: 0.1 },
        { provider: "cursor", totalTokens: 800, costUsd: 0.05 },
        { provider: "grok", totalTokens: 0, costUsd: 0 },
        { provider: "muse", totalTokens: 0, costUsd: 0 },
      ],
    });
    expect(visible).toEqual(["codex", "cursor"]);
    expect(visible).not.toContain("grok");
    expect(visible).not.toContain("muse");
  });

  it("excludes uninstalled enabled providers (e.g. unconfigured opencode) when installed providers exist", () => {
    const antigravity = makeEntry("antigravity", "antigravity", "Antigravity", { installed: true });
    const uninstalledOpencode = makeEntry("opencode", "opencode", "OpenCode", {
      enabled: true,
      installed: false,
    });
    const visible = resolveVisibleUsageProviders({
      configuredEntries: [antigravity, uninstalledOpencode],
    });
    expect(visible).toEqual(["antigravity"]);
    expect(visible).not.toContain("opencode");
  });

  it("shows non-DSH ACP bucket independently of DSH and prevents hiddenProviders dsh/acp collision in UsageLimits", () => {
    const gemini = makeEntry("acp-gemini", "acpRegistry", "Gemini CLI", {
      acpRegistryAgentId: "gemini",
    });
    const disabledDsh = makeEntry("acpRegistry-dsh", "acpRegistry", "DeepSeek Harness", {
      acpRegistryAgentId: "dsh",
      enabled: false,
    });
    const visible = resolveVisibleUsageProviders({
      configuredEntries: [gemini, disabledDsh],
    });
    expect(visible).toEqual(["acp"]);
    expect(visible).not.toContain("dsh");

    // Hiding `dsh` must NOT hide non-DSH ACP (`gemini`) limits, and vice versa
    const hideDsh = new Set<"dsh">(["dsh"]);
    expect(
      isUsageLimitProviderVisible(
        {
          driver: "acpRegistry",
          instanceId: "acpRegistry-dsh",
          displayName: "DeepSeek Harness",
          acpRegistryAgentId: "dsh",
        },
        hideDsh,
      ),
    ).toBe(false);
    expect(
      isUsageLimitProviderVisible(
        {
          driver: "acpRegistry",
          instanceId: "acp-gemini",
          displayName: "Gemini CLI",
          acpRegistryAgentId: "gemini",
        },
        hideDsh,
      ),
    ).toBe(true);

    const hideAcp = new Set<"acp">(["acp"]);
    expect(
      isUsageLimitProviderVisible(
        {
          driver: "acpRegistry",
          instanceId: "acpRegistry-dsh",
          displayName: "DeepSeek Harness",
          acpRegistryAgentId: "dsh",
        },
        hideAcp,
      ),
    ).toBe(true);
    expect(
      isUsageLimitProviderVisible(
        {
          driver: "acpRegistry",
          instanceId: "acp-gemini",
          displayName: "Gemini CLI",
          acpRegistryAgentId: "gemini",
        },
        hideAcp,
      ),
    ).toBe(false);
  });
});
