import {
  primaryWorkspaceId,
  type EnvironmentId,
  type ProjectId,
  type WorkspaceId,
} from "@prismux/core-contracts";
import { GTProvider, initializeGT } from "gt-react";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vite-plus/test";

import { TooltipProvider } from "../ui/tooltip";
import {
  abbreviateWorkspacePath,
  extractPathBasename,
  normalizePathForComparison,
  resolveComposerBranchChipDisplay,
  resolveComposerHostDisplay,
  resolveComposerProjectDisplay,
  resolveComposerWorkspaceDisplay,
} from "./composerWorkspaceLocation.logic";
import { ComposerWorkspaceLocationBarView } from "./ComposerWorkspaceLocationBar";

const LOCAL_ENV_ID = "env-local" as EnvironmentId;
const REMOTE_ENV_ID = "env-remote" as EnvironmentId;
const PROJ_1_ID = "proj-prismux" as ProjectId;
const PROJ_SCRATCH_ID = "proj-scratch" as ProjectId;

describe("4-pill Composer location bar: Host -> Project (with icon) -> Workspace -> Git branch", () => {
  it("normalizes paths, extracts basenames, and abbreviates home directories cleanly across Windows & POSIX", () => {
    expect(normalizePathForComparison("C:\\Users\\Fish\\")).toBe("c:/users/fish");
    expect(normalizePathForComparison("D:/Fish-code/AGY/Prismux/")).toBe(
      "d:/fish-code/agy/prismux",
    );
    expect(extractPathBasename("D:\\Fish-code\\AGY\\Prismux\\")).toBe("Prismux");
    expect(extractPathBasename("/Users/fish/code/app")).toBe("app");
    expect(extractPathBasename("D:\\")).toBe("D:\\");
    expect(extractPathBasename("~")).toBe("~");

    expect(abbreviateWorkspacePath("C:\\Users\\Fish", "C:\\Users\\Fish")).toBe("~");
    expect(abbreviateWorkspacePath("C:\\Users\\Fish\\Documents\\repo", "C:\\Users\\Fish")).toBe(
      "~/Documents/repo",
    );
    expect(abbreviateWorkspacePath("/Users/alice/projects/demo")).toBe("~/projects/demo");
    expect(abbreviateWorkspacePath("D:\\Fish-code\\AGY\\Prismux", "C:\\Users\\Fish")).toBe(
      "D:\\Fish-code\\AGY\\Prismux",
    );
  });

  it("prefers real runtime hostname (e.g. ROG-FISH) over generic local labels and lists remote environments", () => {
    const resolved = resolveComposerHostDisplay({
      activeEnvironmentId: LOCAL_ENV_ID,
      environments: [
        {
          environmentId: REMOTE_ENV_ID,
          savedLabel: "prod-gpu-01",
          runtimeLabel: "prod-gpu-01",
          isPrimary: false,
          connected: true,
          machine: "server",
          displayUrl: "https://prod-gpu-01.example.test",
        },
        {
          environmentId: LOCAL_ENV_ID,
          savedLabel: "Local environment",
          runtimeLabel: "ROG-FISH",
          isPrimary: true,
          connected: true,
          machine: "desktop",
        },
      ],
    });

    expect(resolved.environmentId).toBe(LOCAL_ENV_ID);
    expect(resolved.displayLabel).toBe("ROG-FISH");
    expect(resolved.isPrimary).toBe(true);
    expect(resolved.options.map((o) => o.label)).toEqual(["ROG-FISH", "prod-gpu-01"]);
  });

  it("separates project display from workspace display (primary, worktree, logical, scratch)", () => {
    const noProject = resolveComposerProjectDisplay({
      activeProject: null,
      scratchWorkspaceRoot: "C:\\Users\\Fish",
      isScratch: false,
    });
    expect(noProject.displayLabel).toBe("~");
    expect(noProject.isHomeOrScratch).toBe(true);

    const noProjectWs = resolveComposerWorkspaceDisplay({
      activeProject: null,
      activeWorktreePath: null,
      draftEnvMode: "local",
      isDraft: true,
      scratchWorkspaceRoot: "C:\\Users\\Fish",
      isScratch: false,
    });
    expect(noProjectWs.visible).toBe(false);
    expect(noProjectWs.kind).toBe("scratch");

    const projectInput = {
      id: PROJ_1_ID,
      environmentId: LOCAL_ENV_ID,
      title: "dsh-wallpaper-engine",
      workspaceRoot: "D:\\Fish-code\\dsh-wallpaper-engine",
      projectIcon: { kind: "emoji" as const, emoji: "🎨" },
    };
    const projectDisplay = resolveComposerProjectDisplay({
      activeProject: projectInput,
      scratchWorkspaceRoot: "C:\\Users\\Fish",
      isScratch: false,
    });
    expect(projectDisplay.displayLabel).toBe("dsh-wallpaper-engine");
    expect(projectDisplay.project?.projectIcon).toEqual({ kind: "emoji", emoji: "🎨" });

    const primaryWs = resolveComposerWorkspaceDisplay({
      activeProject: projectInput,
      activeWorkspace: {
        id: primaryWorkspaceId(PROJ_1_ID),
        environmentId: LOCAL_ENV_ID,
        projectId: PROJ_1_ID,
        kind: "primary",
        title: "dsh-wallpaper-engine",
        hasCustomTitle: false,
        worktreePath: null,
        branch: null,
      },
      activeWorktreePath: null,
      draftEnvMode: "local",
      isDraft: true,
      scratchWorkspaceRoot: "C:\\Users\\Fish",
      isScratch: false,
      labels: { primaryWorkspace: "主工作区" },
    });
    expect(primaryWs.visible).toBe(true);
    expect(primaryWs.kind).toBe("primary");
    expect(primaryWs.displayLabel).toBe("主工作区");

    const namedWorktreeWs = resolveComposerWorkspaceDisplay({
      activeProject: projectInput,
      activeWorkspace: {
        id: "ws:11" as WorkspaceId,
        environmentId: LOCAL_ENV_ID,
        projectId: PROJ_1_ID,
        kind: "worktree",
        title: "11",
        hasCustomTitle: true,
        worktreePath: "D:\\Fish-code\\dsh-wallpaper-engine\\.worktrees\\11",
        branch: "prismux/11",
      },
      activeWorktreePath: "D:\\Fish-code\\dsh-wallpaper-engine\\.worktrees\\11",
      draftEnvMode: "worktree",
      isDraft: false,
      scratchWorkspaceRoot: "C:\\Users\\Fish",
      isScratch: false,
    });
    expect(namedWorktreeWs.visible).toBe(true);
    expect(namedWorktreeWs.kind).toBe("worktree");
    expect(namedWorktreeWs.displayLabel).toBe("11");
  });

  it("renders strict 4-pill top-tray order: [Host] -> [Project with icon] -> [Workspace] -> [Git Branch]", () => {
    initializeGT({ defaultLocale: "en", locales: ["en", "zh"] });

    const host = resolveComposerHostDisplay({
      activeEnvironmentId: LOCAL_ENV_ID,
      environments: [
        {
          environmentId: LOCAL_ENV_ID,
          savedLabel: "Local environment",
          runtimeLabel: "ROG-FISH",
          isPrimary: true,
          connected: true,
          machine: "windows",
        },
      ],
    });
    const projectInput = {
      id: PROJ_1_ID,
      environmentId: LOCAL_ENV_ID,
      title: "dsh-wallpaper-engine",
      workspaceRoot: "D:\\Fish-code\\dsh-wallpaper-engine",
      projectIcon: { kind: "emoji" as const, emoji: "🎨" },
    };
    const project = resolveComposerProjectDisplay({
      activeProject: projectInput,
      scratchWorkspaceRoot: "C:\\Users\\Fish",
      isScratch: false,
    });
    const workspace = resolveComposerWorkspaceDisplay({
      activeProject: projectInput,
      activeWorkspace: {
        id: "ws:feat-508" as WorkspaceId,
        environmentId: LOCAL_ENV_ID,
        projectId: PROJ_1_ID,
        kind: "worktree",
        title: "feat-508",
        hasCustomTitle: true,
        worktreePath: "D:\\Fish-code\\dsh-wallpaper-engine\\.worktrees\\feat-508",
        branch: "feat/508-clear-settings-window",
      },
      activeWorktreePath: "D:\\Fish-code\\dsh-wallpaper-engine\\.worktrees\\feat-508",
      draftEnvMode: "worktree",
      isDraft: false,
      scratchWorkspaceRoot: "C:\\Users\\Fish",
      isScratch: false,
    });
    const branch = resolveComposerBranchChipDisplay({
      activeBranch: "feat/508-clear-settings-window",
      envMode: "worktree",
      hasWorktreePath: true,
      isHomeOrScratch: false,
      isGitRepo: true,
    });

    expect(branch.visible).toBe(true);
    expect(branch.displayLabel).toBe("feat/508-clear-settings-window");

    const html = renderToStaticMarkup(
      createElement(
        GTProvider,
        { locale: "en", translations: {} },
        createElement(
          TooltipProvider,
          null,
          createElement(ComposerWorkspaceLocationBarView, {
            variant: "top-tray",
            host,
            project,
            workspace,
            workspaces: [
              {
                id: primaryWorkspaceId(PROJ_1_ID),
                environmentId: LOCAL_ENV_ID,
                projectId: PROJ_1_ID,
                kind: "primary",
                title: "dsh-wallpaper-engine",
                hasCustomTitle: false,
                worktreePath: null,
                branch: "main",
              },
              {
                id: "ws:feat-508" as WorkspaceId,
                environmentId: LOCAL_ENV_ID,
                projectId: PROJ_1_ID,
                kind: "worktree",
                title: "feat-508",
                hasCustomTitle: true,
                worktreePath: "D:\\Fish-code\\dsh-wallpaper-engine\\.worktrees\\feat-508",
                branch: "feat/508-clear-settings-window",
              },
            ],
            branch,
            branchOptions: [
              { name: "feat/508-clear-settings-window", current: true, isRemote: false },
            ],
            canSwitchBranch: true,
            projects: [projectInput],
            scratchAvailable: true,
            canPickLocalFolder: true,
            onSelectEnvironment: () => undefined,
            onManageEnvironments: () => undefined,
            onSelectProject: () => undefined,
            onSelectScratch: () => undefined,
            onSelectWorkspace: () => undefined,
            onCreateWorkspace: () => undefined,
            onPickLocalFolder: () => undefined,
            onOpenAddProject: () => undefined,
          }),
        ),
      ),
    );

    const hostIdx = html.indexOf('data-composer-work-location="true"');
    const projectIdx = html.indexOf('data-composer-project-picker="true"');
    const workspaceIdx = html.indexOf('data-composer-workspace-picker="true"');
    const branchIdx = html.indexOf('data-composer-branch-picker="true"');

    expect(hostIdx).toBeGreaterThan(-1);
    expect(projectIdx).toBeGreaterThan(hostIdx);
    expect(workspaceIdx).toBeGreaterThan(projectIdx);
    expect(branchIdx).toBeGreaterThan(workspaceIdx);

    expect(html).toContain("ROG-FISH");
    expect(html).toContain("🎨");
    expect(html).toContain("dsh-wallpaper-engine");
    expect(html).toContain("feat-508");
    expect(html).toContain("feat/508-clear-settings-window");
  });

  it("hides Workspace and Branch pills in scratch (~) mode while keeping Host -> Project", () => {
    initializeGT({ defaultLocale: "en", locales: ["en", "zh"] });
    const host = resolveComposerHostDisplay({
      activeEnvironmentId: LOCAL_ENV_ID,
      environments: [
        {
          environmentId: LOCAL_ENV_ID,
          savedLabel: "Local environment",
          runtimeLabel: "ROG-FISH",
          isPrimary: true,
          connected: true,
          machine: "windows",
        },
      ],
    });
    const project = resolveComposerProjectDisplay({
      activeProject: {
        id: PROJ_SCRATCH_ID,
        environmentId: LOCAL_ENV_ID,
        title: "Home",
        workspaceRoot: "C:\\Users\\Fish",
      },
      scratchWorkspaceRoot: "C:\\Users\\Fish",
      isScratch: true,
    });
    const workspace = resolveComposerWorkspaceDisplay({
      activeProject: null,
      activeWorktreePath: null,
      draftEnvMode: "local",
      isDraft: true,
      scratchWorkspaceRoot: "C:\\Users\\Fish",
      isScratch: true,
    });
    const branch = resolveComposerBranchChipDisplay({
      activeBranch: null,
      envMode: "local",
      hasWorktreePath: false,
      isHomeOrScratch: true,
      isGitRepo: false,
    });
    const html = renderToStaticMarkup(
      createElement(
        GTProvider,
        { locale: "en", translations: {} },
        createElement(
          TooltipProvider,
          null,
          createElement(ComposerWorkspaceLocationBarView, {
            variant: "top-tray",
            host,
            project,
            workspace,
            branch,
            projects: [],
            scratchAvailable: true,
            canPickLocalFolder: true,
            onSelectEnvironment: () => undefined,
            onManageEnvironments: () => undefined,
            onSelectProject: () => undefined,
            onSelectScratch: () => undefined,
            onPickLocalFolder: () => undefined,
            onOpenAddProject: () => undefined,
          }),
        ),
      ),
    );
    expect(html).toContain('data-composer-work-location="true"');
    expect(html).toContain('data-composer-project-picker="true"');
    expect(html).toContain(">~<");
    expect(html).not.toContain('data-composer-workspace-picker="true"');
    expect(html).not.toContain('data-composer-branch-picker="true"');
  });

  it("locks Chief Secretary workspace to Host + read-only Chief pill only (no Project, Workspace, or Branch pickers)", () => {
    initializeGT({ defaultLocale: "en", locales: ["en", "zh"] });
    const host = resolveComposerHostDisplay({
      activeEnvironmentId: LOCAL_ENV_ID,
      environments: [
        {
          environmentId: LOCAL_ENV_ID,
          savedLabel: "Local environment",
          runtimeLabel: "ROG-FISH",
          isPrimary: true,
          connected: true,
          machine: "windows",
        },
      ],
    });
    const chiefProject = {
      id: "proj-chief" as ProjectId,
      environmentId: LOCAL_ENV_ID,
      title: "秘书的工作区",
      workspaceRoot: "C:\\Users\\Fish\\.prismux\\chief-workspace",
    };
    const project = resolveComposerProjectDisplay({
      activeProject: chiefProject,
      scratchWorkspaceRoot: "C:\\Users\\Fish",
      isScratch: false,
    });
    const workspace = resolveComposerWorkspaceDisplay({
      activeProject: chiefProject,
      activeWorktreePath: null,
      draftEnvMode: "local",
      isDraft: false,
      scratchWorkspaceRoot: "C:\\Users\\Fish",
      isScratch: false,
    });
    const branch = resolveComposerBranchChipDisplay({
      activeBranch: "main",
      envMode: "local",
      hasWorktreePath: false,
      isHomeOrScratch: false,
      isGitRepo: true,
    });

    const html = renderToStaticMarkup(
      createElement(
        GTProvider,
        { locale: "en", translations: {} },
        createElement(
          TooltipProvider,
          null,
          createElement(ComposerWorkspaceLocationBarView, {
            variant: "top-tray",
            isChiefWorkspace: true,
            host,
            project,
            workspace,
            branch,
            projects: [],
            scratchAvailable: true,
            canPickLocalFolder: true,
            onSelectEnvironment: () => undefined,
            onManageEnvironments: () => undefined,
            onSelectProject: () => undefined,
            onSelectScratch: () => undefined,
            onPickLocalFolder: () => undefined,
            onOpenAddProject: () => undefined,
          }),
        ),
      ),
    );

    expect(html).toContain('data-composer-work-location="true"');
    expect(html).toContain('data-composer-chief-workspace-pill="true"');
    expect(html).toContain("秘书的工作区");
    expect(html).not.toContain('data-composer-project-picker="true"');
    expect(html).not.toContain('data-composer-workspace-picker="true"');
    expect(html).not.toContain('data-composer-branch-picker="true"');
  });

  it("renders Host -> Project -> Workspace cleanly for a non-Git project without any extra non-Git button", () => {
    initializeGT({ defaultLocale: "en", locales: ["en", "zh"] });
    const host = resolveComposerHostDisplay({
      activeEnvironmentId: LOCAL_ENV_ID,
      environments: [
        {
          environmentId: LOCAL_ENV_ID,
          savedLabel: "Local environment",
          runtimeLabel: "ROG-FISH",
          isPrimary: true,
          connected: true,
          machine: "windows",
        },
      ],
    });
    const plainProject = {
      id: PROJ_1_ID,
      environmentId: LOCAL_ENV_ID,
      title: "日常Q&A",
      workspaceRoot: "D:\\Projects\\daily-qa",
    };
    const project = resolveComposerProjectDisplay({
      activeProject: plainProject,
      scratchWorkspaceRoot: "C:\\Users\\Fish",
      isScratch: false,
    });
    const workspace = resolveComposerWorkspaceDisplay({
      activeProject: plainProject,
      activeWorktreePath: null,
      draftEnvMode: "local",
      isDraft: false,
      scratchWorkspaceRoot: "C:\\Users\\Fish",
      isScratch: false,
    });
    const branch = resolveComposerBranchChipDisplay({
      activeBranch: null,
      envMode: "local",
      hasWorktreePath: false,
      isHomeOrScratch: false,
      isGitRepo: false,
    });

    expect(branch.visible).toBe(false);

    const html = renderToStaticMarkup(
      createElement(
        GTProvider,
        { locale: "en", translations: {} },
        createElement(
          TooltipProvider,
          null,
          createElement(ComposerWorkspaceLocationBarView, {
            variant: "top-tray",
            host,
            project,
            workspace,
            branch,
            projects: [plainProject],
            scratchAvailable: true,
            canPickLocalFolder: true,
            onSelectEnvironment: () => undefined,
            onManageEnvironments: () => undefined,
            onSelectProject: () => undefined,
            onSelectScratch: () => undefined,
            onPickLocalFolder: () => undefined,
            onOpenAddProject: () => undefined,
          }),
        ),
      ),
    );

    expect(html).toContain('data-composer-work-location="true"');
    expect(html).toContain('data-composer-project-picker="true"');
    expect(html).toContain('data-composer-workspace-picker="true"');
    expect(html).not.toContain('data-composer-branch-picker="true"');
    expect(html).not.toContain("data-composer-non-git-badge");
    expect(html).not.toContain("非 Git");
    expect(html).not.toContain("Initialize Git");
  });
});
