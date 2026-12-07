import { ProviderDriverKind, ProviderInstanceId } from "@prismux/core-contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  normalizeMascotOverrideHarnessId,
  resolveComposerMascotHarness,
  resolveEffectiveMascotSelection,
  resolveMascotAtlasTarget,
  resolveMascotDisplayLabel,
  resolveMascotIdFromModel,
  type MascotCatalogEntry,
} from "./composerMascotHarness";

describe("resolveComposerMascotHarness", () => {
  it("resolves all 8 Issue #19 Harnesses plus MiniMax via canonicalHarnessId when no model is provided", () => {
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

  it("switches mascot immediately when selectedModel changes even under the same Harness, and falls back to Harness for unknown models", () => {
    const dshProvider = {
      instanceId: ProviderInstanceId.make("acp-work-1"),
      driver: ProviderDriverKind.make("acpRegistry"),
      canonicalHarnessId: "dsh",
    };

    const modelCases: ReadonlyArray<{
      readonly selectedModel: string;
      readonly expectedId: string;
      readonly expectedLabel: string;
    }> = [
      { selectedModel: "claude-sonnet-4-6", expectedId: "claude-code", expectedLabel: "Claude" },
      {
        selectedModel: "anthropic/claude-opus-4-6",
        expectedId: "claude-code",
        expectedLabel: "Claude",
      },
      { selectedModel: "gpt-5.4", expectedId: "codex", expectedLabel: "Codex" },
      { selectedModel: "gpt-6.1-sol", expectedId: "codex", expectedLabel: "Codex" },
      { selectedModel: "o3-mini", expectedId: "codex", expectedLabel: "Codex" },
      { selectedModel: "gemini-2.5-pro", expectedId: "antigravity", expectedLabel: "Gemini" },
      { selectedModel: "Gemini 4 Neon", expectedId: "antigravity", expectedLabel: "Gemini" },
      { selectedModel: "deepseek-r1", expectedId: "dsh", expectedLabel: "DeepSeek" },
      { selectedModel: "Minimax-M4 · 付费组", expectedId: "minimax", expectedLabel: "MiniMax" },
      { selectedModel: "grok-4", expectedId: "grokbuild", expectedLabel: "Grok" },
      { selectedModel: "glm-4.5", expectedId: "zcode", expectedLabel: "GLM" },
      { selectedModel: "qwen3-coder-plus", expectedId: "qoder", expectedLabel: "Qwen" },
      { selectedModel: "pi-2.5", expectedId: "pi", expectedLabel: "Pi" },
    ];

    for (const item of modelCases) {
      expect(resolveMascotIdFromModel(item.selectedModel)).toEqual({
        harnessId: item.expectedId,
        displayLabel: item.expectedLabel,
      });
      const result = resolveComposerMascotHarness({
        selectedModel: item.selectedModel,
        providerStatus: dshProvider,
      });
      expect(result).toEqual({
        harnessId: item.expectedId,
        displayLabel: item.expectedLabel,
        source: "model",
      });
    }

    // Unrecognized custom model name falls back cleanly to the active Harness.
    const unknownModelResult = resolveComposerMascotHarness({
      selectedModel: "custom-internal-model-v1",
      providerStatus: dshProvider,
    });
    expect(unknownModelResult).toEqual({
      harnessId: "dsh",
      displayLabel: "DSH",
      source: "canonical",
    });

    // Ensure substrings like "copilot" or "rapid" do not falsely match "pi".
    expect(resolveMascotIdFromModel("copilot-next")).toBeNull();
    expect(resolveMascotIdFromModel("rapid-v2")).toBeNull();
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
