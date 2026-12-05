import { ProviderDriverKind, ProviderInstanceId } from "@prismux/core-contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  normalizeMascotOverrideHarnessId,
  resolveComposerMascotHarness,
  resolveEffectiveMascotSelection,
  resolveMascotAtlasTarget,
  resolveMascotDisplayLabel,
  type MascotCatalogEntry,
} from "./composerMascotHarness";

describe("resolveComposerMascotHarness", () => {
  it("resolves all 8 Issue #19 Harnesses plus MiniMax via canonicalHarnessId and always spells Antigravity in full", () => {
    const cases: ReadonlyArray<{
      readonly raw: string;
      readonly id: string;
      readonly label: string;
    }> = [
      { raw: "claude-code", id: "claude-code", label: "Claude Code" },
      { raw: "codex", id: "codex", label: "Codex" },
      { raw: "antigravity", id: "antigravity", label: "Antigravity" },
      { raw: "agy", id: "antigravity", label: "Antigravity" },
      { raw: "dsh", id: "dsh", label: "DSH" },
      { raw: "pi", id: "pi", label: "Pi" },
      { raw: "zcode", id: "zcode", label: "ZCode" },
      { raw: "qoder", id: "qoder", label: "Qoder" },
      { raw: "grokbuild", id: "grokbuild", label: "Grok Build" },
      { raw: "minimax", id: "minimax", label: "MiniMax" },
    ];

    for (const item of cases) {
      const resolved = resolveComposerMascotHarness({
        providerStatus: {
          instanceId: ProviderInstanceId.make("custom-alias-99"),
          driver: ProviderDriverKind.make("acpRegistry"),
          canonicalHarnessId: item.raw,
        },
      });
      expect(resolved).toEqual({
        harnessId: item.id,
        displayLabel: item.label,
        source: "canonical",
      });
    }
  });

  it("switches mascot immediately when Harness changes and never changes when switching Models under the same Harness", () => {
    const dshProvider = {
      instanceId: ProviderInstanceId.make("acp-work-1"),
      driver: ProviderDriverKind.make("acpRegistry"),
      canonicalHarnessId: "dsh",
    };
    const codexProvider = {
      instanceId: ProviderInstanceId.make("codex-work"),
      driver: ProviderDriverKind.make("codex"),
      canonicalHarnessId: "codex",
    };

    // Simulate switching models inside the same DSH Harness (Claude / GPT / Gemini / DeepSeek / Grok).
    // The resolver deliberately has no model parameter, so every model choice yields the exact same Harness.
    const modelChoices = [
      "claude-sonnet-4-6",
      "gpt-5.4",
      "gemini-2.5-pro",
      "deepseek-r1",
      "grok-4",
    ];
    const resultsAcrossModels = modelChoices.map((_selectedModel) =>
      resolveComposerMascotHarness({ providerStatus: dshProvider }),
    );
    for (const result of resultsAcrossModels) {
      expect(result.harnessId).toBe("dsh");
      expect(result.displayLabel).toBe("DSH");
    }

    // Switching Harness immediately switches the mascot identity.
    const afterHarnessSwitch = resolveComposerMascotHarness({ providerStatus: codexProvider });
    expect(afterHarnessSwitch.harnessId).toBe("codex");
    expect(afterHarnessSwitch.displayLabel).toBe("Codex");
  });

  it("falls back cleanly from canonicalHarnessId -> driver -> instanceId -> default", () => {
    expect(
      resolveComposerMascotHarness({
        driverKind: "claudeAgent",
      }),
    ).toEqual({
      harnessId: "claude-code",
      displayLabel: "Claude Code",
      source: "driver",
    });

    expect(
      resolveComposerMascotHarness({
        driverKind: "acpRegistry",
        instanceId: "acp-zcode-work",
      }),
    ).toEqual({
      harnessId: "zcode",
      displayLabel: "ZCode",
      source: "instance",
    });

    expect(
      resolveComposerMascotHarness({
        driverKind: "acpRegistry",
        instanceId: "mystery-agent-1",
      }),
    ).toEqual({
      harnessId: "default",
      displayLabel: "Prismux",
      source: "fallback",
    });
  });

  it("degrades smoothly to the default ready atlas when a Harness is pending or unknown", () => {
    const catalog: ReadonlyArray<MascotCatalogEntry> = [
      { harnessId: "claude-code", displayName: "Claude Code", status: "ready", hasAtlas: true },
      { harnessId: "dsh", displayName: "DSH", status: "ready", hasAtlas: true },
      { harnessId: "qoder", displayName: "Qoder", status: "pending", hasAtlas: false },
    ];

    expect(resolveMascotAtlasTarget("dsh", catalog)?.harnessId).toBe("dsh");
    expect(resolveMascotAtlasTarget("qoder", catalog, "claude-code")?.harnessId).toBe(
      "claude-code",
    );
    expect(resolveMascotAtlasTarget("unknown", catalog, "claude-code")?.harnessId).toBe(
      "claude-code",
    );
    expect(resolveMascotDisplayLabel("qoder", catalog)).toBe("Qoder");
  });

  it("supports optional user companion override while preserving default Harness auto-switching", () => {
    const catalog: ReadonlyArray<MascotCatalogEntry> = [
      { harnessId: "antigravity", displayName: "Antigravity", status: "ready", hasAtlas: true },
      { harnessId: "grokbuild", displayName: "Grok Build", status: "ready", hasAtlas: true },
      { harnessId: "minimax", displayName: "MiniMax", status: "ready", hasAtlas: true },
      { harnessId: "pi", displayName: "Pi", status: "ready", hasAtlas: true },
      { harnessId: "qoder", displayName: "Qoder", status: "pending", hasAtlas: false },
    ];

    expect(normalizeMascotOverrideHarnessId(null)).toBeNull();
    expect(normalizeMascotOverrideHarnessId("auto")).toBeNull();
    expect(normalizeMascotOverrideHarnessId("AGY")).toBe("antigravity");
    expect(normalizeMascotOverrideHarnessId("minimax")).toBe("minimax");
    expect(normalizeMascotOverrideHarnessId("../bad")).toBeNull();

    // Default auto mode follows detected Harness.
    expect(
      resolveEffectiveMascotSelection({
        detectedHarnessId: "antigravity",
        overrideHarnessId: null,
        catalogEntries: catalog,
      }),
    ).toEqual({
      detectedHarnessId: "antigravity",
      effectiveHarnessId: "antigravity",
      isOverridden: false,
    });

    // User can pin a ready companion whose Harness is not installed locally (e.g. Grok Build / MiniMax / Pi).
    expect(
      resolveEffectiveMascotSelection({
        detectedHarnessId: "antigravity",
        overrideHarnessId: "minimax",
        catalogEntries: catalog,
      }),
    ).toEqual({
      detectedHarnessId: "antigravity",
      effectiveHarnessId: "minimax",
      isOverridden: true,
    });

    // Pending or unknown overrides gracefully fall back to the active Harness.
    expect(
      resolveEffectiveMascotSelection({
        detectedHarnessId: "antigravity",
        overrideHarnessId: "qoder",
        catalogEntries: catalog,
      }),
    ).toEqual({
      detectedHarnessId: "antigravity",
      effectiveHarnessId: "antigravity",
      isOverridden: false,
    });
  });
});
