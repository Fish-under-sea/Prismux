import { describe, expect, it } from "vite-plus/test";

import { resolveAcpRegistryCanonicalHarnessId } from "./harnessIdentity.ts";

describe("resolveAcpRegistryCanonicalHarnessId", () => {
  it("resolves official registry agents into canonical Harness IDs", () => {
    expect(
      resolveAcpRegistryCanonicalHarnessId({
        settings: {
          source: "registry",
          agentId: "claude-code-acp",
          commandPath: "",
          commandArgs: [],
        },
      }),
    ).toBe("claude-code");

    expect(
      resolveAcpRegistryCanonicalHarnessId({
        settings: { source: "registry", agentId: "codex-acp", commandPath: "", commandArgs: [] },
      }),
    ).toBe("codex");

    expect(
      resolveAcpRegistryCanonicalHarnessId({
        settings: { source: "registry", agentId: "agy", commandPath: "", commandArgs: [] },
      }),
    ).toBe("antigravity");

    expect(
      resolveAcpRegistryCanonicalHarnessId({
        settings: {
          source: "registry",
          agentId: "deepseek-harness-acp",
          commandPath: "",
          commandArgs: [],
        },
      }),
    ).toBe("dsh");

    expect(
      resolveAcpRegistryCanonicalHarnessId({
        settings: { source: "registry", agentId: "oh-my-pi", commandPath: "", commandArgs: [] },
      }),
    ).toBe("pi");

    expect(
      resolveAcpRegistryCanonicalHarnessId({
        settings: { source: "registry", agentId: "zcode", commandPath: "", commandArgs: [] },
      }),
    ).toBe("zcode");

    expect(
      resolveAcpRegistryCanonicalHarnessId({
        settings: { source: "registry", agentId: "qoder", commandPath: "", commandArgs: [] },
      }),
    ).toBe("qoder");

    expect(
      resolveAcpRegistryCanonicalHarnessId({
        settings: { source: "registry", agentId: "grok-build", commandPath: "", commandArgs: [] },
      }),
    ).toBe("grokbuild");

    expect(
      resolveAcpRegistryCanonicalHarnessId({
        settings: { source: "registry", agentId: "minimax-cli", commandPath: "", commandArgs: [] },
      }),
    ).toBe("minimax");
  });

  it("resolves local ACP launches via DSH spawn detection, probe agentInfo.name, and command tokens", () => {
    expect(
      resolveAcpRegistryCanonicalHarnessId({
        settings: {
          source: "local",
          agentId: "",
          commandPath: "C:\\Program Files\\DeepSeek Harness\\DeepSeek Harness.exe",
          commandArgs: ["acp"],
        },
      }),
    ).toBe("dsh");

    expect(
      resolveAcpRegistryCanonicalHarnessId({
        settings: {
          source: "local",
          agentId: "",
          commandPath: "/usr/local/bin/custom-wrapper",
          commandArgs: ["--stdio"],
        },
        probeAgentName: "qodercli",
      }),
    ).toBe("qoder");

    expect(
      resolveAcpRegistryCanonicalHarnessId({
        settings: {
          source: "local",
          agentId: "",
          commandPath: "npx",
          commandArgs: ["-y", "@zhipu/zcode", "--acp"],
        },
      }),
    ).toBe("zcode");

    expect(
      resolveAcpRegistryCanonicalHarnessId({
        settings: {
          source: "local",
          agentId: "",
          commandPath: "uvx",
          commandArgs: ["grok-build", "--acp"],
        },
      }),
    ).toBe("grokbuild");

    expect(
      resolveAcpRegistryCanonicalHarnessId({
        settings: {
          source: "local",
          agentId: "",
          commandPath: "C:\\Users\\dev\\AppData\\Roaming\\npm\\omp.cmd",
          commandArgs: ["--acp"],
        },
      }),
    ).toBe("pi");
  });

  it("never misclassifies Harness identity from --model flags or model names", () => {
    expect(
      resolveAcpRegistryCanonicalHarnessId({
        settings: {
          source: "local",
          agentId: "",
          commandPath: "npx",
          commandArgs: ["-y", "@zhipu/zcode", "--model", "claude-sonnet-4", "--acp"],
        },
      }),
    ).toBe("zcode");

    expect(
      resolveAcpRegistryCanonicalHarnessId({
        settings: {
          source: "local",
          agentId: "",
          commandPath: "/usr/local/bin/my-generic-acp",
          commandArgs: ["--model", "claude-3-5-sonnet", "-m", "deepseek-r1"],
        },
      }),
    ).toBeUndefined();

    expect(
      resolveAcpRegistryCanonicalHarnessId({
        settings: {
          source: "local",
          agentId: "",
          commandPath: "/usr/local/bin/my-generic-acp",
          commandArgs: ["--model=grok-4"],
        },
        probeAgentName: "deepseek-r1",
      }),
    ).toBeUndefined();
  });

  it("preserves unknown official registry agent slugs for future plugins and returns undefined for unknown local wrappers", () => {
    expect(
      resolveAcpRegistryCanonicalHarnessId({
        settings: { source: "registry", agentId: "devin", commandPath: "", commandArgs: [] },
      }),
    ).toBe("devin");

    expect(
      resolveAcpRegistryCanonicalHarnessId({
        settings: {
          source: "local",
          agentId: "",
          commandPath: "/opt/internal/custom-agent",
          commandArgs: ["serve"],
        },
      }),
    ).toBeUndefined();
  });
});
