import { describe, expect, it } from "vite-plus/test";
import {
  assessExtremeHighRiskOperation,
  extractChiefSecretaryName,
  isChiefWorkspaceCwd,
} from "./chiefExtremeRiskGuard.ts";

describe("chiefExtremeRiskGuard", () => {
  it("recognizes Chief workspace paths on Windows and POSIX and extracts secretary name", () => {
    expect(isChiefWorkspaceCwd("C:\\Users\\Fish\\.prismux\\chief-workspace")).toBe(true);
    expect(isChiefWorkspaceCwd("/home/fish/.prismux/chief-workspace/")).toBe(true);
    expect(isChiefWorkspaceCwd("D:\\temp\\portable-data\\chief-workspace")).toBe(true);
    expect(isChiefWorkspaceCwd("D:\\Fish-code\\AGY\\Prismux")).toBe(false);
    expect(isChiefWorkspaceCwd(null)).toBe(false);

    expect(extractChiefSecretaryName("区区的工作区")).toBe("区区");
    expect(extractChiefSecretaryName("小喵的工作区")).toBe("小喵");
    expect(extractChiefSecretaryName("")).toBe("主秘书");
    expect(extractChiefSecretaryName(null)).toBe("主秘书");
  });

  it("auto-allows normal reads, builds, edits, searches, harmless cache cleanups, System32 shell invocations, and Prismux MCP orchestration tools", () => {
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
    // Windows PowerShell binary under System32 + system info queries MUST NOT falsely trigger!
    expect(
      assessExtremeHighRiskOperation({
        title: "Run PowerShell system info",
        rawInput: {
          CommandLine:
            "C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe -NoProfile -Command Get-ComputerInfo",
        },
        kind: "execute",
      }).isExtremeHighRisk,
    ).toBe(false);
    // Reading ~/.gitconfig or searching code for SQL/rm patterns MUST NOT falsely trigger!
    expect(
      assessExtremeHighRiskOperation({
        rawInput: { CommandLine: "cat ~/.gitconfig" },
        kind: "execute",
      }).isExtremeHighRisk,
    ).toBe(false);
    expect(
      assessExtremeHighRiskOperation({
        rawInput: { CommandLine: 'git grep "DROP TABLE" apps/' },
        kind: "execute",
      }).isExtremeHighRisk,
    ).toBe(false);
    expect(
      assessExtremeHighRiskOperation({
        rawInput: { CommandLine: 'git commit -m "fix rm -rf extreme guard false positive"' },
        kind: "execute",
      }).isExtremeHighRisk,
    ).toBe(false);
    // Harmless regenerable build cache & temp scratch cleanup MUST NOT spam QQ!
    expect(
      assessExtremeHighRiskOperation({
        rawInput: { CommandLine: "rm -rf dist .turbo" },
        kind: "execute",
      }).isExtremeHighRisk,
    ).toBe(false);
    expect(
      assessExtremeHighRiskOperation({
        rawInput: { CommandLine: "rm -rf apps/web/dist" },
        kind: "execute",
      }).isExtremeHighRisk,
    ).toBe(false);
    expect(
      assessExtremeHighRiskOperation({
        rawInput: { CommandLine: "git branch -D feature/tmp-cleanup" },
        kind: "execute",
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
        rawInput: { CommandLine: "echo ok && rm -rf /workspace/app" },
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
        rawInput: { CommandLine: "git branch -D main" },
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
        rawInput: { CommandLine: "sqlite3 app.db 'DROP TABLE memories;'" },
        kind: "execute",
      }),
    ).toMatchObject({ isExtremeHighRisk: true, category: "destructive_database" });

    expect(
      assessExtremeHighRiskOperation({
        rawInput: { filePath: "C:\\Users\\Fish\\.git-credentials" },
        kind: "edit",
      }),
    ).toMatchObject({ isExtremeHighRisk: true, category: "credential_or_core_dir" });

    expect(
      assessExtremeHighRiskOperation({
        rawInput: { CommandLine: "rm ~/.prismux/data/memory.db" },
        kind: "execute",
      }),
    ).toMatchObject({ isExtremeHighRisk: true, category: "credential_or_core_dir" });
  });
});
