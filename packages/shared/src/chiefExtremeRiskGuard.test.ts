import { describe, expect, it } from "vite-plus/test";
import {
  assessExtremeHighRiskOperation,
  isChiefWorkspaceCwd,
} from "./chiefExtremeRiskGuard.ts";

describe("chiefExtremeRiskGuard", () => {
  it("recognizes Chief workspace paths on Windows and POSIX", () => {
    expect(isChiefWorkspaceCwd("C:\\Users\\Fish\\.prismux\\chief-workspace")).toBe(true);
    expect(isChiefWorkspaceCwd("/home/fish/.prismux/chief-workspace/")).toBe(true);
    expect(isChiefWorkspaceCwd("D:\\temp\\portable-data\\chief-workspace")).toBe(true);
    expect(isChiefWorkspaceCwd("D:\\Fish-code\\AGY\\Prismux")).toBe(false);
    expect(isChiefWorkspaceCwd(null)).toBe(false);
  });

  it("auto-allows normal reads, builds, edits, and Prismux MCP orchestration tools", () => {
    expect(
      assessExtremeHighRiskOperation({
        title: "Run mcp_prismux_prismux_project",
        detail: '{"action":"list"}',
        kind: "other",
      }).isExtremeHighRisk,
    ).toBe(false);
    expect(
      assessExtremeHighRiskOperation({
        title: "Run mcp_prismux_prismux_chief_reply_channel",
        detail: '{"channel":"qq_private","message":"done"}',
        kind: "other",
      }).isExtremeHighRisk,
    ).toBe(false);
    expect(
      assessExtremeHighRiskOperation({
        title: "Run command",
        rawInput: { CommandLine: "pnpm test && git status" },
        kind: "execute",
      }).isExtremeHighRisk,
    ).toBe(false);
    expect(
      assessExtremeHighRiskOperation({
        title: "Edit file",
        rawInput: { filePath: "C:\\Users\\Fish\\.prismux\\chief\\AGENTS.md" },
        kind: "edit",
      }).isExtremeHighRisk,
    ).toBe(false);
  });

  it("flags catastrophic deletes, irreversible git commands, disk/OS destruction, credential wipes, and public publish", () => {
    expect(
      assessExtremeHighRiskOperation({
        rawInput: { CommandLine: "rm -rf /workspace/app" },
        kind: "execute",
      }),
    ).toMatchObject({ isExtremeHighRisk: true, category: "destructive_delete" });

    expect(
      assessExtremeHighRiskOperation({
        rawInput: { CommandLine: "Remove-Item -Path D:\\foo -Recurse -Force" },
        kind: "execute",
      }),
    ).toMatchObject({ isExtremeHighRisk: true, category: "destructive_delete" });

    expect(
      assessExtremeHighRiskOperation({
        rawInput: { CommandLine: "git push origin main --force" },
        kind: "execute",
      }),
    ).toMatchObject({ isExtremeHighRisk: true, category: "irreversible_git" });

    expect(
      assessExtremeHighRiskOperation({
        rawInput: { CommandLine: "git reset --hard HEAD~5" },
        kind: "execute",
      }),
    ).toMatchObject({ isExtremeHighRisk: true, category: "irreversible_git" });

    expect(
      assessExtremeHighRiskOperation({
        rawInput: { CommandLine: "npm publish --access public" },
        kind: "execute",
      }),
    ).toMatchObject({ isExtremeHighRisk: true, category: "external_release_or_infra" });

    expect(
      assessExtremeHighRiskOperation({
        rawInput: { CommandLine: "DROP TABLE memories;" },
        kind: "execute",
      }),
    ).toMatchObject({ isExtremeHighRisk: true, category: "destructive_database" });

    expect(
      assessExtremeHighRiskOperation({
        rawInput: { filePath: "C:\\Users\\Fish\\.git-credentials" },
        kind: "edit",
      }),
    ).toMatchObject({ isExtremeHighRisk: true, category: "credential_or_core_dir" });
  });
});
