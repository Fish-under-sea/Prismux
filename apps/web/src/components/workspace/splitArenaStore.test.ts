import {
  EnvironmentId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ThreadId,
} from "@prismux/core-contracts";
import { parseArenaCommand } from "@prismux/core-shared/composerTrigger";
import { describe, expect, it } from "vite-plus/test";
import {
  deriveArenaBranchNames,
  findActiveArenaForOpenThreads,
  formatArenaModelBranchSlug,
  isAntigravityThirdPartyModelForArena,
  pickDefaultArenaPair,
  type ArenaCandidateModel,
  type SplitArenaSession,
} from "./splitArenaStore";

const envId = EnvironmentId.make("env-local");
const projectId = ProjectId.make("proj-1");

describe("splitArenaStore helpers", () => {
  it("parses /arena and /vs slash commands with or without prompt text", () => {
    expect(parseArenaCommand("/arena refactor state machine")).toEqual({
      prompt: "refactor state machine",
    });
    expect(parseArenaCommand("/vs   fix race condition  ")).toEqual({
      prompt: "fix race condition",
    });
    expect(parseArenaCommand("/arena")).toEqual({ prompt: "" });
    expect(parseArenaCommand("not /arena")).toBeNull();
  });

  it("derives readable model-based worktree branch names and disambiguates same-model duels", () => {
    expect(formatArenaModelBranchSlug("Gemini 4 Hydrogen")).toBe("gemini-4-hydrogen");
    expect(formatArenaModelBranchSlug("GPT 6.2 Astra")).toBe("gpt-6-2-astra");
    expect(formatArenaModelBranchSlug("DeepSeek V4.1 Flash 1017 · Bailian Token Plan")).toBe(
      "deepseek-v4-1-flash",
    );
    expect(formatArenaModelBranchSlug("Qwen4-Max · 付费组")).toBe("qwen4-max");

    const distinctBranches = deriveArenaBranchNames({
      leftModel: "Gemini 4 Hydrogen",
      rightModel: "GPT 6.2 Astra",
      token: "a3f1",
    });
    expect(distinctBranches.leftBranch).toBe("arena/gemini-4-hydrogen-a3f1");
    expect(distinctBranches.rightBranch).toBe("arena/gpt-6-2-astra-a3f1");
    expect(distinctBranches.leftBranch).not.toBe(distinctBranches.rightBranch);

    const sameModelBranches = deriveArenaBranchNames({
      leftModel: "Claude Opus 5.5",
      rightModel: "Claude Opus 5.5",
      token: "9c2e",
    });
    expect(sameModelBranches.leftBranch).toBe("arena/claude-opus-5-5-9c2e-1");
    expect(sameModelBranches.rightBranch).toBe("arena/claude-opus-5-5-9c2e-2");
  });

  it("identifies Antigravity third-party models requiring Switch A waiver while allowing first-party Gemini", () => {
    expect(isAntigravityThirdPartyModelForArena("antigravity", "claude-sonnet-4-6")).toBe(true);
    expect(isAntigravityThirdPartyModelForArena("antigravity", "gpt-5.4")).toBe(true);
    expect(isAntigravityThirdPartyModelForArena("antigravity", "gemini-2.5-pro")).toBe(false);
    expect(isAntigravityThirdPartyModelForArena("claudeAgent", "claude-sonnet-4-6")).toBe(false);
    expect(isAntigravityThirdPartyModelForArena("codex", "gpt-5.4")).toBe(false);
  });

  it("picks a cross-provider default pair when multiple providers exist", () => {
    const candidates: ArenaCandidateModel[] = [
      {
        driverKind: ProviderDriverKind.make("antigravity"),
        instanceId: ProviderInstanceId.make("inst-agy"),
        model: "gemini-2.5-pro",
        displayName: "Gemini 2.5 Pro",
      },
      {
        driverKind: ProviderDriverKind.make("codex"),
        instanceId: ProviderInstanceId.make("inst-codex"),
        model: "gpt-5.4",
        displayName: "GPT 5.4",
      },
      {
        driverKind: ProviderDriverKind.make("claudeAgent"),
        instanceId: ProviderInstanceId.make("inst-claude"),
        model: "claude-sonnet-4-6",
        displayName: "Claude Sonnet 4.6",
      },
    ];

    const picked = pickDefaultArenaPair({
      candidates,
      currentSelection: {
        instanceId: ProviderInstanceId.make("inst-agy"),
        model: "gemini-2.5-pro",
      },
    });
    expect(picked?.left.model).toBe("gemini-2.5-pro");
    expect(picked?.right.driverKind).toBe("codex");
  });

  it("matches the active arena session when both left and right threads are open in split view", () => {
    const session: SplitArenaSession = {
      id: "arena-1",
      environmentId: envId,
      projectId,
      projectCwd: "/repo",
      baseBranch: "main",
      promptPreview: "Fix deadlock",
      createdAt: "2026-12-09T07:00:00.000Z",
      left: {
        side: "left",
        paneId: "pane-main",
        threadRef: { environmentId: envId, threadId: ThreadId.make("t-left") },
        driverKind: ProviderDriverKind.make("antigravity"),
        instanceId: ProviderInstanceId.make("inst-agy"),
        model: "gemini-2.5-pro",
        displayName: "Gemini 2.5 Pro",
        branch: "prismux/arena-fix-a",
        worktreePath: "/repo-wt-a",
      },
      right: {
        side: "right",
        paneId: "pane-2",
        threadRef: { environmentId: envId, threadId: ThreadId.make("t-right") },
        driverKind: ProviderDriverKind.make("codex"),
        instanceId: ProviderInstanceId.make("inst-codex"),
        model: "gpt-5.4",
        displayName: "GPT 5.4",
        branch: "prismux/arena-fix-b",
        worktreePath: "/repo-wt-b",
      },
    };

    const active = findActiveArenaForOpenThreads(
      { [session.id]: session },
      new Set([`${envId}:t-left`, `${envId}:t-right`]),
    );
    expect(active?.id).toBe("arena-1");

    const closedOne = findActiveArenaForOpenThreads(
      { [session.id]: session },
      new Set([`${envId}:t-left`]),
    );
    expect(closedOne).toBeNull();
  });
});
