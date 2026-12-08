import { ProviderDriverKind, ProviderInstanceId } from "@prismux/core-contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  MASCOT_EASTER_EGG_TAP_THRESHOLD,
  MASCOT_EASTER_EGG_TAP_WINDOW_MS,
  MASCOT_EASTER_EGG_URL,
  normalizeMascotOverrideHarnessId,
  recordMascotEasterTap,
  resolveComposerMascotHarness,
  resolveEffectiveMascotSelection,
  resolveMascotAtlasTarget,
  resolveMascotDisplayLabel,
  resolveMascotIdFromModel,
  type MascotCatalogEntry,
} from "./composerMascotHarness";

describe("resolveComposerMascotHarness", () => {
  it("resolves all 8 Issue #19 Harnesses plus MiniMax to crisp model family names when no model is provided", () => {
    const cases: ReadonlyArray<{
      readonly raw: string;
      readonly id: string;
      readonly label: string;
    }> = [
      { raw: "claude-code", id: "claude-code", label: "Claude" },
      { raw: "codex", id: "codex", label: "GPT" },
      { raw: "antigravity", id: "antigravity", label: "Gemini" },
      { raw: "agy", id: "antigravity", label: "Gemini" },
      { raw: "dsh", id: "dsh", label: "DeepSeek" },
      { raw: "pi", id: "pi", label: "Pi" },
      { raw: "zcode", id: "zcode", label: "GLM" },
      { raw: "qoder", id: "qoder", label: "Qwen" },
      { raw: "grokbuild", id: "grokbuild", label: "Grok" },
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
      { selectedModel: "gpt-5.4", expectedId: "codex", expectedLabel: "GPT" },
      { selectedModel: "gpt-6.1-sol", expectedId: "codex", expectedLabel: "GPT" },
      { selectedModel: "o3-mini", expectedId: "codex", expectedLabel: "GPT" },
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

    // Unrecognized custom model name falls back cleanly to the active Harness's model label.
    const unknownModelResult = resolveComposerMascotHarness({
      selectedModel: "custom-internal-model-v1",
      providerStatus: dshProvider,
    });
    expect(unknownModelResult).toEqual({
      harnessId: "dsh",
      displayLabel: "DeepSeek",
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
      displayLabel: "Claude",
      source: "driver",
    });

    expect(
      resolveComposerMascotHarness({
        driverKind: "acpRegistry",
        instanceId: "acp-zcode-work",
      }),
    ).toEqual({
      harnessId: "zcode",
      displayLabel: "GLM",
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
      { harnessId: "claude-code", displayName: "Claude", status: "ready", hasAtlas: true },
      { harnessId: "dsh", displayName: "DeepSeek", status: "ready", hasAtlas: true },
      { harnessId: "qoder", displayName: "Qwen", status: "pending", hasAtlas: false },
    ];

    expect(resolveMascotAtlasTarget("dsh", catalog)?.harnessId).toBe("dsh");
    expect(resolveMascotAtlasTarget("qoder", catalog, "claude-code")?.harnessId).toBe(
      "claude-code",
    );
    expect(resolveMascotAtlasTarget("unknown", catalog, "claude-code")?.harnessId).toBe(
      "claude-code",
    );
    expect(resolveMascotDisplayLabel("qoder", catalog)).toBe("Qwen");
    expect(resolveMascotDisplayLabel("codex", catalog)).toBe("GPT");
    expect(resolveMascotDisplayLabel("zcode", catalog)).toBe("GLM");
    expect(resolveMascotDisplayLabel("pi", catalog)).toBe("Pi");
  });

  it("triggers the FX Simple easter egg after 5 rapid taps within the rolling window", () => {
    expect(MASCOT_EASTER_EGG_URL).toBe(
      "https://www.bilibili.com/toy/fx-simple/index.html?spm_id_from=333.40216.59038633039872.0",
    );
    expect(MASCOT_EASTER_EGG_TAP_THRESHOLD).toBe(5);

    let state = { timestamps: [] as readonly number[], triggered: false };
    for (let i = 0; i < 4; i += 1) {
      state = recordMascotEasterTap(state.timestamps, 1_000 + i * 250);
      expect(state.triggered).toBe(false);
    }
    state = recordMascotEasterTap(state.timestamps, 2_000);
    expect(state.triggered).toBe(true);
    expect(state.timestamps).toEqual([]);

    // Expired taps outside the rolling window do not accumulate into a trigger.
    let slow = recordMascotEasterTap([], 1_000);
    slow = recordMascotEasterTap(slow.timestamps, 1_000 + MASCOT_EASTER_EGG_TAP_WINDOW_MS + 50);
    expect(slow.triggered).toBe(false);
    expect(slow.timestamps).toHaveLength(1);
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
