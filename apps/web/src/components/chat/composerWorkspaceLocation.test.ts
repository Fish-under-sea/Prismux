import type { EnvironmentId, ProjectId } from "@prismux/core-contracts";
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
  resolveComposerWorkspaceDisplay,
} from "./composerWorkspaceLocation.logic";
import { ComposerWorkspaceLocationBarView } from "./ComposerWorkspaceLocationBar";

const LOCAL_ENV_ID = "env-local" as EnvironmentId;
const REMOTE_ENV_ID = "env-remote" as EnvironmentId;
const PROJ_1_ID = "proj-prismux" as ProjectId;
const PROJ_SCRATCH_ID = "proj-scratch" as ProjectId;

describe("Orca-style below-composer work location & workspace bar", () => {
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

    const remoteResolved = resolveComposerHostDisplay({
      activeEnvironmentId: REMOTE_ENV_ID,
      environments: [
        {
          environmentId: LOCAL_ENV_ID,
          savedLabel: "Local",
          runtimeLabel: "ROG-FISH",
          isPrimary: true,
          connected: true,
          machine: "desktop",
        },
        {
          environmentId: REMOTE_ENV_ID,
          savedLabel: "prod-gpu-01",
          runtimeLabel: null,
          isPrimary: false,
          connected: false,
          machine: "server",
          displayUrl: "ssh://prod-gpu-01",
        },
      ],
    });
    expect(remoteResolved.displayLabel).toBe("prod-gpu-01");
    expect(remoteResolved.tooltip).toContain("ssh://prod-gpu-01");
    expect(remoteResolved.connected).toBe(false);
  });

  it("resolves workspace display to ~ when no project or scratch root is active, and project/worktree names otherwise", () => {
    const noProject = resolveComposerWorkspaceDisplay({
      activeProject: null,
      activeWorktreePath: null,
      draftEnvMode: "local",
      isDraft: true,
      scratchWorkspaceRoot: "C:\\Users\\Fish",
      isScratch: false,
    });
    expect(noProject.displayLabel).toBe("~");
    expect(noProject.isHomeOrScratch).toBe(true);
    expect(noProject.kind).toBe("scratch");
    expect(noProject.canToggleWorktreeMode).toBe(false);

    const scratchProject = resolveComposerWorkspaceDisplay({
      activeProject: {
        id: PROJ_SCRATCH_ID,
        environmentId: LOCAL_ENV_ID,
        title: "Home",
        workspaceRoot: "C:\\Users\\Fish",
      },
      activeWorktreePath: null,
      draftEnvMode: "local",
      isDraft: true,
      scratchWorkspaceRoot: "C:\\Users\\Fish",
      isScratch: true,
    });
    expect(scratchProject.displayLabel).toBe("~");
    expect(scratchProject.isHomeOrScratch).toBe(true);

    const normalProject = resolveComposerWorkspaceDisplay({
      activeProject: {
        id: PROJ_1_ID,
        environmentId: LOCAL_ENV_ID,
        title: "Prismux",
        workspaceRoot: "D:\\Fish-code\\AGY\\Prismux",
      },
      activeWorktreePath: null,
      draftEnvMode: "local",
      isDraft: true,
      scratchWorkspaceRoot: "C:\\Users\\Fish",
      isScratch: false,
    });
    expect(normalProject.displayLabel).toBe("Prismux");
    expect(normalProject.kind).toBe("project");
    expect(normalProject.canToggleWorktreeMode).toBe(true);

    const worktree = resolveComposerWorkspaceDisplay({
      activeProject: {
        id: PROJ_1_ID,
        environmentId: LOCAL_ENV_ID,
        title: "Prismux",
        workspaceRoot: "D:\\Fish-code\\AGY\\Prismux",
      },
      activeWorktreePath: "D:\\Fish-code\\AGY\\Prismux\\.worktrees\\feat-glass",
      draftEnvMode: "worktree",
      isDraft: false,
      scratchWorkspaceRoot: "C:\\Users\\Fish",
      isScratch: false,
    });
    expect(worktree.displayLabel).toBe("feat-glass");
    expect(worktree.kind).toBe("worktree");
    expect(worktree.canToggleWorktreeMode).toBe(false);
  });

  it("renders below-composer location bar in [Host] -> [Workspace] order without branch pill", () => {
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
          machine: "desktop",
        },
      ],
    });
    const workspace = resolveComposerWorkspaceDisplay({
      activeProject: null,
      activeWorktreePath: null,
      draftEnvMode: "local",
      isDraft: true,
      scratchWorkspaceRoot: "C:\\Users\\Fish",
      isScratch: true,
    });
    const visibleBranch = resolveComposerBranchChipDisplay({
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
            variant: "below",
            host,
            workspace,
            branch: visibleBranch,
            projects: [
              {
                id: PROJ_1_ID,
                environmentId: LOCAL_ENV_ID,
                title: "Prismux",
                workspaceRoot: "D:\\Fish-code\\AGY\\Prismux",
              },
            ],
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

    expect(html).toContain('data-composer-location-bar="true"');
    expect(html).toContain('data-composer-location-variant="below"');
    expect(html).toContain('data-composer-work-location="true"');
    expect(html).toContain("ROG-FISH");
    expect(html).toContain('data-composer-workspace-picker="true"');
    expect(html).toContain('data-workspace-kind="scratch"');
    expect(html).toContain(">~<");
    const hostIdx = html.indexOf('data-composer-work-location="true"');
    const workspaceIdx = html.indexOf('data-composer-workspace-picker="true"');
    const branchIdx = html.indexOf('data-composer-branch-picker="true"');
    expect(hostIdx).toBeGreaterThan(-1);
    expect(workspaceIdx).toBeGreaterThan(hostIdx);
    expect(branchIdx).toBe(-1);
  });

  it("resolves and renders AGY 2.0 top-tray pills in [Host] -> [Workspace] -> [Branch/Checkout] order across draft, active, multi-host, worktree and branchless states", () => {
    initializeGT({ defaultLocale: "en", locales: ["en", "zh"] });

    // Hidden in scratch/no-project mode without Git context
    const scratchBranch = resolveComposerBranchChipDisplay({
      activeBranch: null,
      envMode: "local",
      hasWorktreePath: false,
      isHomeOrScratch: true,
      isGitRepo: false,
    });
    expect(scratchBranch.visible).toBe(false);

    // Visible in project repo with localized checkout label
    const projectBranch = resolveComposerBranchChipDisplay({
      activeBranch: "main",
      envMode: "local",
      hasWorktreePath: false,
      isHomeOrScratch: false,
      isGitRepo: true,
      labels: {
        localCheckout: "本地工作副本",
        currentWorktree: "当前工作树",
        newWorktree: "新工作树",
      },
    });
    expect(projectBranch.visible).toBe(true);
    expect(projectBranch.displayLabel).toBe("main / 本地工作副本");
    expect(projectBranch.isWorktree).toBe(false);

    const worktreeBranch = resolveComposerBranchChipDisplay({
      activeBranch: "feat/agy",
      envMode: "worktree",
      hasWorktreePath: true,
      isHomeOrScratch: false,
      isGitRepo: true,
      labels: {
        localCheckout: "本地工作副本",
        currentWorktree: "当前工作树",
        newWorktree: "新工作树",
      },
    });
    expect(worktreeBranch.visible).toBe(true);
    expect(worktreeBranch.displayLabel).toBe("feat/agy / 当前工作树");
    expect(worktreeBranch.isWorktree).toBe(true);

    const host = resolveComposerHostDisplay({
      activeEnvironmentId: LOCAL_ENV_ID,
      environments: [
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
    const workspace = resolveComposerWorkspaceDisplay({
      activeProject: {
        id: PROJ_1_ID,
        environmentId: LOCAL_ENV_ID,
        title: "Prismux",
        workspaceRoot: "D:\\Fish-code\\AGY\\Prismux",
      },
      activeWorktreePath: null,
      draftEnvMode: "local",
      isDraft: true,
      scratchWorkspaceRoot: "C:\\Users\\Fish",
      isScratch: false,
    });

    const renderBar = (props: Parameters<typeof ComposerWorkspaceLocationBarView>[0]) =>
      renderToStaticMarkup(
        createElement(
          GTProvider,
          { locale: "en", translations: {} },
          createElement(
            TooltipProvider,
            null,
            createElement(ComposerWorkspaceLocationBarView, props),
          ),
        ),
      );

    // 1. Draft project with Git branch: Host (1st) -> Workspace (2nd) -> Branch (3rd)
    const topTrayHtml = renderBar({
      variant: "top-tray",
      host,
      workspace,
      branch: projectBranch,
      branchOptions: [{ name: "main", current: true, isRemote: false }],
      canSwitchBranch: true,
      projects: [
        {
          id: PROJ_1_ID,
          environmentId: LOCAL_ENV_ID,
          title: "Prismux",
          workspaceRoot: "D:\\Fish-code\\AGY\\Prismux",
        },
      ],
      scratchAvailable: true,
      canPickLocalFolder: true,
      onSelectEnvironment: () => undefined,
      onManageEnvironments: () => undefined,
      onSelectProject: () => undefined,
      onSelectScratch: () => undefined,
      onPickLocalFolder: () => undefined,
      onOpenAddProject: () => undefined,
    });

    expect(topTrayHtml).toContain('data-composer-location-variant="top-tray"');
    expect(topTrayHtml).toContain("ROG-FISH");
    expect(topTrayHtml).toContain("Prismux");
    expect(topTrayHtml).toContain("main / 本地工作副本");
    const hostIdx = topTrayHtml.indexOf('data-composer-work-location="true"');
    const workspaceIdx = topTrayHtml.indexOf('data-composer-workspace-picker="true"');
    const branchIdx = topTrayHtml.indexOf('data-composer-branch-picker="true"');
    expect(hostIdx).toBeGreaterThan(-1);
    expect(workspaceIdx).toBeGreaterThan(hostIdx);
    expect(branchIdx).toBeGreaterThan(workspaceIdx);

    // 2. Non-Git project without branch (default top-tray): Host (1st) -> Project (2nd), no branch pill
    const nonGitBranch = resolveComposerBranchChipDisplay({
      activeBranch: null,
      envMode: "local",
      hasWorktreePath: false,
      isHomeOrScratch: false,
      isGitRepo: false,
    });
    expect(nonGitBranch.visible).toBe(false);

    const branchlessHtml = renderBar({
      host,
      workspace,
      branch: nonGitBranch,
      projects: [
        {
          id: PROJ_1_ID,
          environmentId: LOCAL_ENV_ID,
          title: "Prismux",
          workspaceRoot: "D:\\Fish-code\\AGY\\Prismux",
        },
      ],
      scratchAvailable: true,
      canPickLocalFolder: true,
      onSelectEnvironment: () => undefined,
      onManageEnvironments: () => undefined,
      onSelectProject: () => undefined,
      onSelectScratch: () => undefined,
      onPickLocalFolder: () => undefined,
      onOpenAddProject: () => undefined,
    });
    expect(branchlessHtml).toContain('data-composer-location-variant="top-tray"');
    const branchlessHostIdx = branchlessHtml.indexOf('data-composer-work-location="true"');
    const branchlessWorkspaceIdx = branchlessHtml.indexOf('data-composer-workspace-picker="true"');
    expect(branchlessHostIdx).toBeGreaterThan(-1);
    expect(branchlessWorkspaceIdx).toBeGreaterThan(branchlessHostIdx);
    expect(branchlessHtml.indexOf('data-composer-branch-picker="true"')).toBe(-1);

    // 3. Existing thread on remote multi-host worktree: Remote Host (1st) -> Worktree (2nd) -> Branch (3rd)
    const remoteHost = resolveComposerHostDisplay({
      activeEnvironmentId: REMOTE_ENV_ID,
      environments: [
        {
          environmentId: LOCAL_ENV_ID,
          savedLabel: "Local environment",
          runtimeLabel: "ROG-FISH",
          isPrimary: true,
          connected: true,
          machine: "desktop",
        },
        {
          environmentId: REMOTE_ENV_ID,
          savedLabel: "prod-gpu-01",
          runtimeLabel: "prod-gpu-01",
          isPrimary: false,
          connected: true,
          machine: "server",
          displayUrl: "ssh://prod-gpu-01",
        },
      ],
    });
    const remoteWorktree = resolveComposerWorkspaceDisplay({
      activeProject: {
        id: PROJ_1_ID,
        environmentId: REMOTE_ENV_ID,
        title: "Prismux",
        workspaceRoot: "/srv/Prismux",
      },
      activeWorktreePath: "/srv/Prismux/.worktrees/feat-glass",
      draftEnvMode: "worktree",
      isDraft: false,
      scratchWorkspaceRoot: "/home/fish",
      isScratch: false,
    });

    const remoteHtml = renderBar({
      variant: "top-tray",
      host: remoteHost,
      workspace: remoteWorktree,
      branch: worktreeBranch,
      branchOptions: [{ name: "feat/agy", current: true, isRemote: false }],
      canSwitchBranch: true,
      projects: [
        {
          id: PROJ_1_ID,
          environmentId: REMOTE_ENV_ID,
          title: "Prismux",
          workspaceRoot: "/srv/Prismux",
        },
      ],
      scratchAvailable: true,
      canPickLocalFolder: false,
      onSelectEnvironment: () => undefined,
      onManageEnvironments: () => undefined,
      onSelectProject: () => undefined,
      onSelectScratch: () => undefined,
      onPickLocalFolder: () => undefined,
      onOpenAddProject: () => undefined,
    });
    expect(remoteHtml).toContain("prod-gpu-01");
    expect(remoteHtml).toContain("feat-glass");
    expect(remoteHtml).toContain("feat/agy / 当前工作树");
    const remoteHostIdx = remoteHtml.indexOf('data-composer-work-location="true"');
    const remoteWorkspaceIdx = remoteHtml.indexOf('data-composer-workspace-picker="true"');
    const remoteBranchIdx = remoteHtml.indexOf('data-composer-branch-picker="true"');
    expect(remoteHostIdx).toBeGreaterThan(-1);
    expect(remoteWorkspaceIdx).toBeGreaterThan(remoteHostIdx);
    expect(remoteBranchIdx).toBeGreaterThan(remoteWorkspaceIdx);

    // 4. Scratch/no-project (~) in top-tray: Host (1st) -> Workspace (~, 2nd), no branch pill
    const scratchWorkspace = resolveComposerWorkspaceDisplay({
      activeProject: null,
      activeWorktreePath: null,
      draftEnvMode: "local",
      isDraft: true,
      scratchWorkspaceRoot: "C:\\Users\\Fish",
      isScratch: true,
    });
    const scratchTopTrayHtml = renderBar({
      variant: "top-tray",
      host,
      workspace: scratchWorkspace,
      branch: scratchBranch,
      projects: [],
      scratchAvailable: true,
      canPickLocalFolder: true,
      onSelectEnvironment: () => undefined,
      onManageEnvironments: () => undefined,
      onSelectProject: () => undefined,
      onSelectScratch: () => undefined,
      onPickLocalFolder: () => undefined,
      onOpenAddProject: () => undefined,
    });
    const scratchHostIdx = scratchTopTrayHtml.indexOf('data-composer-work-location="true"');
    const scratchWorkspaceIdx = scratchTopTrayHtml.indexOf('data-composer-workspace-picker="true"');
    expect(scratchHostIdx).toBeGreaterThan(-1);
    expect(scratchWorkspaceIdx).toBeGreaterThan(scratchHostIdx);
    expect(scratchTopTrayHtml.indexOf('data-composer-branch-picker="true"')).toBe(-1);
  });

  it("renders OS-native host icons across Windows/Linux(WSL)/macOS switches and widens host pill tolerance", () => {
    initializeGT({ defaultLocale: "en", locales: ["en", "zh"] });

    const WSL_ENV_ID = "env-wsl" as EnvironmentId;
    const MAC_ENV_ID = "env-mac" as EnvironmentId;
    const environments = [
      {
        environmentId: LOCAL_ENV_ID,
        savedLabel: "Local environment",
        runtimeLabel: "ROG-FISH",
        isPrimary: true,
        connected: true,
        machine: "windows" as const,
      },
      {
        environmentId: WSL_ENV_ID,
        savedLabel: "ROG-FISH WSL (Ubuntu-24.04)",
        runtimeLabel: "ROG-FISH WSL (Ubuntu-24.04)",
        isPrimary: false,
        connected: true,
        machine: "linux" as const,
      },
      {
        environmentId: MAC_ENV_ID,
        savedLabel: "MacBook-Pro",
        runtimeLabel: "MacBook-Pro",
        isPrimary: false,
        connected: true,
        machine: "macos" as const,
      },
    ];

    const workspace = resolveComposerWorkspaceDisplay({
      activeProject: null,
      activeWorktreePath: null,
      draftEnvMode: "local",
      isDraft: true,
      scratchWorkspaceRoot: "/home/fish",
      isScratch: true,
    });

    const renderHostButton = (
      activeEnvironmentId: EnvironmentId,
      variant: "top-tray" | "below" = "top-tray",
    ) => {
      const host = resolveComposerHostDisplay({ activeEnvironmentId, environments });
      const html = renderToStaticMarkup(
        createElement(
          GTProvider,
          { locale: "en", translations: {} },
          createElement(
            TooltipProvider,
            null,
            createElement(ComposerWorkspaceLocationBarView, {
              variant,
              host,
              workspace,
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
      const match = /<button[^>]*data-composer-work-location="true"[\s\S]*?<\/button>/.exec(html);
      expect(match).not.toBeNull();
      return match![0];
    };

    const windowsBtn = renderHostButton(LOCAL_ENV_ID, "top-tray");
    expect(windowsBtn).toContain('data-environment-machine="windows"');
    expect(windowsBtn).toContain('width="8.75" height="8.75"');
    expect(windowsBtn).not.toContain("lucide-server");
    expect(windowsBtn).toContain("max-w-md");
    expect(windowsBtn).not.toContain("max-w-52");

    const linuxWslBtn = renderHostButton(WSL_ENV_ID, "top-tray");
    expect(linuxWslBtn).toContain('data-environment-machine="linux"');
    expect(linuxWslBtn).toContain("ROG-FISH WSL (Ubuntu-24.04)");
    expect(linuxWslBtn).toContain('viewBox="-2 -2 28 28"');
    expect(linuxWslBtn).not.toContain("lucide-server");
    expect(linuxWslBtn).toContain("max-w-md");

    const macBtn = renderHostButton(MAC_ENV_ID, "top-tray");
    expect(macBtn).toContain('data-environment-machine="macos"');
    expect(macBtn).toContain("M12.152 6.896");
    expect(macBtn).not.toContain("lucide-server");

    const belowWslBtn = renderHostButton(WSL_ENV_ID, "below");
    expect(belowWslBtn).toContain('data-environment-machine="linux"');
    expect(belowWslBtn).toContain("max-w-80");
    expect(belowWslBtn).not.toContain("max-w-44");
  });
});
