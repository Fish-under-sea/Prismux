import {
  presentThreadShell,
  type EnvironmentWorkspace,
} from "@prismux/client-runtime/state/models";
import {
  EnvironmentId,
  primaryWorkspaceId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  RunId,
  ThreadId,
  WorkspaceId,
  type OrchestrationV2ThreadShell,
} from "@prismux/core-contracts";
import {
  createMemoryHistory,
  createRootRoute,
  createRouter,
  RouterContextProvider,
} from "@tanstack/react-router";
import * as DateTime from "effect/DateTime";
import { GTProvider, initializeGT } from "gt-react";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vite-plus/test";

import { makeThreadFixture } from "../../test-fixtures";
import { TooltipProvider } from "../ui/tooltip";
import type { SidebarProjectSnapshot } from "../../sidebarProjectGrouping";
import { SidebarEmptyProjectWorkspaceCard } from "./SidebarEmptyProjectWorkspaceCard";
import { SidebarHostGroupCapsule } from "./SidebarHostGroupCapsule";
import { SidebarProjectFolderHeader } from "./SidebarProjectFolderHeader";
import { SidebarThreadRow, type SidebarProviderEntry } from "./SidebarThreadRow";
import { SidebarWorkspaceCard } from "./SidebarWorkspaceCard";
import {
  canDropSidebarHost,
  canDropSidebarProject,
  canDropSidebarWorkspace,
  canReorderSidebarProject,
  canReorderSidebarWorkspace,
  computeAdjacentMoveTarget,
  computeSidebarDropPlacement,
  computeSidebarWorkspaceDropPlacement,
  dispatchSidebarSplitDragEvent,
  groupProjectFoldersByHost,
  groupProjectThreadsByWorkspace,
  PRISMUX_SIDEBAR_WORKSPACE_DRAG_MIME,
  PRISMUX_SPLIT_DRAG_EVENT,
  PRISMUX_SPLIT_ITEM_MIME,
  resolveSidebarModelShortName,
  shouldFlattenProjectWorkspaces,
  type PrismuxSplitDragEventDetail,
  type SidebarHostDescriptor,
  type SidebarThreadSplitDragPayload,
} from "./sidebarWorkspaceGrouping";
import { SidebarChiefWorkspaceCapsule } from "./SidebarChiefWorkspaceCapsule";

initializeGT({
  defaultLocale: "en",
  locales: ["en", "zh"],
});

const LOCAL_ENV = EnvironmentId.make("env-local");
const REMOTE_ENV = EnvironmentId.make("env-mac-mini");

function makeShell(overrides: Partial<OrchestrationV2ThreadShell> = {}, envId = LOCAL_ENV) {
  const base = makeThreadFixture({
    environmentId: envId,
    providerInstanceId: ProviderInstanceId.make("claudeAgent"),
    modelSelection: {
      instanceId: ProviderInstanceId.make("claudeAgent"),
      model: "claude-opus-5-5",
    },
  }).source;
  return presentThreadShell(envId, {
    ...base,
    title: "Tighten address validation",
    branch: "feature/checkout-flow-v2",
    worktreePath: null,
    createdAt: DateTime.makeUnsafe("2026-11-24T10:00:00.000Z"),
    updatedAt: DateTime.makeUnsafe("2026-11-24T11:00:00.000Z"),
    lastVisitedAt: DateTime.makeUnsafe("2026-11-24T11:05:00.000Z"),
    ...overrides,
  });
}

function wrap(node: React.ReactNode, locale: "zh" | "en" = "zh"): string {
  const rootRoute = createRootRoute();
  const router = createRouter({
    routeTree: rootRoute,
    history: createMemoryHistory({ initialEntries: ["/"] }),
  });
  const RouterContextWrapper = RouterContextProvider as React.ComponentType<{
    readonly router: unknown;
    readonly children?: React.ReactNode;
  }>;
  return renderToStaticMarkup(
    createElement(
      RouterContextWrapper,
      { router },
      <GTProvider locale={locale} translations={{}}>
        <TooltipProvider>{node}</TooltipProvider>
      </GTProvider>,
    ),
  );
}

describe("Orca Compact Sidebar workspace & host grouping", () => {
  it("coalesces all primary checkout branches into a single unique primary workspace card and keeps worktrees/empty persisted workspaces separate", () => {
    const worktreeNewest = makeShell({
      id: ThreadId.make("t-wt-1"),
      title: "Fix ACME-412: EU promo",
      worktreePath: "/worktrees/eu-promo-checkout",
      branch: "fix/eu-promo-checkout",
      updatedAt: DateTime.makeUnsafe("2026-11-24T12:00:00.000Z"),
      latestRunId: RunId.make("run-1"),
      status: "completed",
    });
    const worktreeSibling = makeShell({
      id: ThreadId.make("t-wt-2"),
      title: "tax-rules",
      worktreePath: "/worktrees/eu-promo-checkout",
      branch: "fix/eu-promo-checkout",
      updatedAt: DateTime.makeUnsafe("2026-11-24T11:55:00.000Z"),
      latestRunId: RunId.make("run-2"),
      status: "completed",
    });
    const primaryWorking = makeShell({
      id: ThreadId.make("t-primary-1"),
      title: "Tighten address validation",
      worktreePath: null,
      branch: "feature/checkout-flow-v2",
      updatedAt: DateTime.makeUnsafe("2026-11-24T10:30:00.000Z"),
      latestRunId: RunId.make("run-3"),
      status: "running",
    });
    const primaryOlderBranch = makeShell({
      id: ThreadId.make("t-primary-2"),
      title: "Old main thread",
      worktreePath: null,
      branch: "main",
      updatedAt: DateTime.makeUnsafe("2026-11-24T09:00:00.000Z"),
      latestRunId: RunId.make("run-4"),
      status: "completed",
    });

    const workspaces = groupProjectThreadsByWorkspace(
      [worktreeNewest, worktreeSibling, primaryWorking, primaryOlderBranch],
      {
        projectDisplayName: "acme-web",
        activeThreadKey: `${LOCAL_ENV}:t-wt-2`,
      },
    );

    // Must never split primary checkout into multiple [主工作区] cards when branches differ!
    expect(workspaces).toHaveLength(2);
    expect(workspaces[0]!.isPrimary).toBe(true);
    expect(workspaces[0]!.title).toBe("acme-web");
    expect(workspaces[0]!.branch).toBe("feature/checkout-flow-v2");
    expect(workspaces[0]!.status).toBe("working");
    expect(workspaces[0]!.isSelected).toBe(false);
    expect(workspaces[0]!.threads.map((t) => t.id)).toEqual(["t-primary-1", "t-primary-2"]);

    // Selected worktree groups both threads together and marks isSelected=true.
    expect(workspaces[1]!.isPrimary).toBe(false);
    expect(workspaces[1]!.title).toBe("eu-promo-checkout");
    expect(workspaces[1]!.branch).toBe("fix/eu-promo-checkout");
    expect(workspaces[1]!.status).toBe("ready");
    expect(workspaces[1]!.isSelected).toBe(true);
    expect(workspaces[1]!.threads.map((t) => t.id)).toEqual(["t-wt-1", "t-wt-2"]);

    // Empty persisted workspaces (primary + newly created logical/worktree) stay visible with custom titles.
    const projId = ProjectId.make("proj-acme");
    const persisted: EnvironmentWorkspace[] = [
      {
        environmentId: LOCAL_ENV,
        id: primaryWorkspaceId(projId),
        projectId: projId,
        kind: "primary",
        title: "主工作区",
        worktreePath: null,
        branch: "main",
        pinnedAt: null,
        archivedAt: null,
        createdAt: "2026-11-24T08:00:00.000Z",
        updatedAt: "2026-11-24T08:00:00.000Z",
      },
      {
        environmentId: LOCAL_ENV,
        id: WorkspaceId.make("ws-logical-11"),
        projectId: projId,
        kind: "logical",
        title: "11",
        worktreePath: null,
        branch: null,
        pinnedAt: null,
        archivedAt: null,
        createdAt: "2026-11-24T12:30:00.000Z",
        updatedAt: "2026-11-24T12:30:00.000Z",
      },
    ];
    const emptyPersistedCards = groupProjectThreadsByWorkspace([], {
      projectDisplayName: "acme-web",
      activeThreadKey: null,
      activeWorkspaceKey: `${LOCAL_ENV}:ws-logical-11`,
      persistedWorkspaces: persisted,
      environmentId: LOCAL_ENV,
      projectId: projId,
    });
    expect(emptyPersistedCards).toHaveLength(2);
    expect(emptyPersistedCards[0]!.isPrimary).toBe(true);
    expect(emptyPersistedCards[0]!.title).toBe("acme-web");
    expect(emptyPersistedCards[1]!.isPrimary).toBe(false);
    expect(emptyPersistedCards[1]!.kind).toBe("logical");
    expect(emptyPersistedCards[1]!.title).toBe("11");
    expect(emptyPersistedCards[1]!.isSelected).toBe(true);
  });

  it("groups project folders by host environmentId and sums workspace counts accurately", () => {
    const localThread = makeShell({
      id: ThreadId.make("t-local"),
      branch: "main",
      worktreePath: null,
    });
    const remoteWt1 = makeShell(
      {
        id: ThreadId.make("t-r1"),
        branch: "fix/a",
        worktreePath: "/wt/a",
      },
      REMOTE_ENV,
    );
    const remoteWt2 = makeShell(
      {
        id: ThreadId.make("t-r2"),
        branch: "fix/b",
        worktreePath: "/wt/b",
      },
      REMOTE_ENV,
    );
    const remoteHidden = makeShell(
      {
        id: ThreadId.make("t-r3"),
        branch: "fix/c",
        worktreePath: "/wt/c",
      },
      REMOTE_ENV,
    );

    const hosts: SidebarHostDescriptor[] = [
      {
        environmentId: LOCAL_ENV,
        label: "Local Windows",
        hostname: "ROG-FISH",
        machine: "desktop",
        isPrimary: true,
        isConnected: true,
      },
      {
        environmentId: REMOTE_ENV,
        label: "mac-mini",
        hostname: "mac-mini.local",
        machine: "server",
        isPrimary: false,
        isConnected: true,
      },
    ];

    const grouped = groupProjectFoldersByHost({
      folders: [
        {
          group: {
            environmentId: REMOTE_ENV,
            projectKey: "remote:acme-internal",
            displayName: "acme-internal",
          },
          threads: [remoteWt1, remoteWt2],
          hiddenThreads: [remoteHidden],
        },
        {
          group: {
            environmentId: LOCAL_ENV,
            projectKey: "local:acme-web",
            displayName: "acme-web",
          },
          threads: [localThread],
        },
      ],
      hosts,
      activeThreadKey: null,
    });

    expect(grouped.map((g) => g.environmentId)).toEqual([LOCAL_ENV, REMOTE_ENV]);
    expect(grouped[0]!.label).toBe("Local Windows");
    expect(grouped[0]!.hostname).toBe("ROG-FISH");
    expect(grouped[0]!.workspaceCount).toBe(1);
    expect(grouped[1]!.label).toBe("mac-mini");
    expect(grouped[1]!.hostname).toBe("mac-mini.local");
    expect(grouped[1]!.workspaceCount).toBe(3);
  });

  it("collapses all workspace cards completely when a project folder is collapsed, even with an active thread or active draft workspace", () => {
    const projId = ProjectId.make("proj-dshpet");
    const activeThread = makeShell({
      id: ThreadId.make("t-active-1"),
      projectId: projId,
      branch: "main",
      worktreePath: null,
    });
    const worktreeThread = makeShell({
      id: ThreadId.make("t-wt-2"),
      projectId: projId,
      branch: "feat/collapse",
      worktreePath: "/wt/collapse",
    });
    const persistedPrimary: EnvironmentWorkspace = {
      environmentId: LOCAL_ENV,
      id: primaryWorkspaceId(projId),
      projectId: projId,
      kind: "primary",
      title: "主工作区",
      worktreePath: null,
      branch: "main",
      pinnedAt: null,
      archivedAt: null,
      createdAt: "2026-12-08T00:00:00.000Z",
      updatedAt: "2026-12-08T00:00:00.000Z",
    };
    const hosts: SidebarHostDescriptor[] = [
      {
        environmentId: LOCAL_ENV,
        label: "本地 Windows",
        hostname: "ROG-FISH",
        machine: "windows",
        isPrimary: true,
        isConnected: true,
      },
    ];

    // Case 1: Active empty/draft session selected in the primary workspace (exact screenshot repro)
    const collapsedWithActiveDraft = groupProjectFoldersByHost({
      folders: [
        {
          group: {
            environmentId: LOCAL_ENV,
            id: projId,
            projectKey: `${LOCAL_ENV}:${projId}`,
            displayName: "dshpet-dshwe",
          },
          collapsed: true,
          threads: [],
          hiddenThreads: [],
        },
      ],
      hosts,
      activeThreadKey: null,
      activeWorkspaceKey: `${LOCAL_ENV}:${primaryWorkspaceId(projId)}`,
      workspacesByProjectKey: new Map([[`${LOCAL_ENV}:${projId}`, [persistedPrimary]]]),
    });
    expect(collapsedWithActiveDraft).toHaveLength(1);
    expect(collapsedWithActiveDraft[0]!.folders[0]!.workspaces).toEqual([]);
    expect(collapsedWithActiveDraft[0]!.workspaceCount).toBe(1);

    // Case 2: Active real thread inside the collapsed project (both hiddenThreads and even if active thread present)
    const collapsedWithActiveThread = groupProjectFoldersByHost({
      folders: [
        {
          group: {
            environmentId: LOCAL_ENV,
            id: projId,
            projectKey: `${LOCAL_ENV}:${projId}`,
            displayName: "dshpet-dshwe",
          },
          collapsed: true,
          threads: [],
          hiddenThreads: [activeThread, worktreeThread],
        },
      ],
      hosts,
      activeThreadKey: `${LOCAL_ENV}:${activeThread.id}`,
      activeWorkspaceKey: `${LOCAL_ENV}:${primaryWorkspaceId(projId)}`,
      workspacesByProjectKey: new Map([[`${LOCAL_ENV}:${projId}`, [persistedPrimary]]]),
    });
    expect(collapsedWithActiveThread).toHaveLength(1);
    expect(collapsedWithActiveThread[0]!.folders[0]!.workspaces).toEqual([]);
    expect(collapsedWithActiveThread[0]!.workspaceCount).toBe(2);

    // Case 3: Expanded folder still displays all workspace cards normally
    const expandedWithActiveDraft = groupProjectFoldersByHost({
      folders: [
        {
          group: {
            environmentId: LOCAL_ENV,
            id: projId,
            projectKey: `${LOCAL_ENV}:${projId}`,
            displayName: "dshpet-dshwe",
          },
          collapsed: false,
          threads: [],
          hiddenThreads: [],
        },
      ],
      hosts,
      activeThreadKey: null,
      activeWorkspaceKey: `${LOCAL_ENV}:${primaryWorkspaceId(projId)}`,
      workspacesByProjectKey: new Map([[`${LOCAL_ENV}:${projId}`, [persistedPrimary]]]),
    });
    expect(expandedWithActiveDraft[0]!.folders[0]!.workspaces).toHaveLength(1);
    expect(expandedWithActiveDraft[0]!.folders[0]!.workspaces[0]!.isSelected).toBe(true);
  });

  it("normalizes model short names cleanly and never leaks raw lowercase slugs", () => {
    expect(resolveSidebarModelShortName({ modelSlug: "gpt-6.2-astra" })).toBe("6.2 Astra");
    expect(resolveSidebarModelShortName({ modelSlug: "gpt-6-astra" })).toBe("6 Astra");
    expect(resolveSidebarModelShortName({ modelSlug: "dragonapi/gpt-promax/gpt-6.2-astra" })).toBe(
      "6.2 Astra",
    );
    expect(resolveSidebarModelShortName({ modelSlug: "claude-fable-5-2" })).toBe("Fable 5.2");
    expect(resolveSidebarModelShortName({ modelSlug: "fable-5.2" })).toBe("Fable 5.2");
    expect(resolveSidebarModelShortName({ modelSlug: "claude-opus-5-5" })).toBe("Opus 5.5");
    expect(resolveSidebarModelShortName({ modelSlug: "opus-5.5" })).toBe("Opus 5.5");
    expect(resolveSidebarModelShortName({ modelSlug: "gemini-4-neon" })).toBe("4 Neon");
    expect(resolveSidebarModelShortName({ modelSlug: "gemini 4 neon" })).toBe("4 Neon");
    expect(resolveSidebarModelShortName({ modelSlug: "grok-4.7" })).toBe("Grok 4.7");
  });
});

describe("Orca Compact Sidebar UI components & Split Anything HTML5 drag bridge", () => {
  it("renders SidebarHostGroupCapsule with host name, dimmed hostname, and count pill", () => {
    const html = wrap(
      <ul>
        <SidebarHostGroupCapsule
          environmentId={REMOTE_ENV}
          label="mac-mini"
          hostname="mac-mini.local"
          machine="server"
          workspaceCount={3}
          onToggle={vi.fn()}
        />
      </ul>,
      "zh",
    );
    expect(html).toContain(`data-testid="sidebar-host-group-${REMOTE_ENV}"`);
    expect(html).toContain(">mac-mini<");
    expect(html).toContain(">mac-mini.local<");
    expect(html).toContain('data-testid="sidebar-host-count"');
    expect(html).toContain(">3<");
  });

  it("秘书与本地主机共用分组外框，保留秘书头像和自定义名称", () => {
    const host = wrap(
      <SidebarHostGroupCapsule
        environmentId={LOCAL_ENV}
        label="本地 Windows"
        machine="windows"
        workspaceCount={1}
        onToggle={vi.fn()}
      />,
    );
    const chief = wrap(
      <SidebarChiefWorkspaceCapsule
        activeThreadId="main"
        onNavigateToThread={vi.fn()}
        initialStatusOverride={{
          secretaryName: "区区",
          provider: "codex",
          model: "gpt-6",
          serverEnvironmentId: LOCAL_ENV,
          serverProjectId: "chief",
          serverThreadId: "main",
          activeSubagents: [],
        }}
      />,
    );
    const triggerClass = (html: string) => html.match(/<button\b[^>]* class="([^"]+)"/)?.[1];
    expect(triggerClass(host)).toBeTruthy();
    expect(triggerClass(chief)).toBe(triggerClass(host));
    expect(chief).toContain('data-pmx-chief-avatar="true"');
    expect(chief).toContain('alt="区区头像"');
    expect(chief).toContain(">区区的工作区<");
  });

  it("renders selected vs unselected SidebarWorkspaceCard as a compact single-line sub-header without duplicate running spinner", () => {
    const selectedZh = wrap(
      <ul>
        <SidebarWorkspaceCard
          workspace={{
            workspaceKey: "__primary__\0feature/checkout-flow-v2",
            title: "checkout-flow-v2",
            branch: "feature/checkout-flow-v2",
            isPrimary: true,
            isSelected: true,
            status: "working",
          }}
          onActivateWorkspace={vi.fn()}
          onOpenWorkspaceFiles={vi.fn()}
        >
          <li>child</li>
        </SidebarWorkspaceCard>
      </ul>,
      "zh",
    );
    expect(selectedZh).toContain('data-workspace-selected="true"');
    expect(selectedZh).toContain('data-workspace-primary="true"');
    expect(selectedZh).toContain('data-workspace-status="working"');
    expect(selectedZh).not.toContain("animate-spin");
    expect(selectedZh).toContain(">主工作区<");
    expect(selectedZh).toContain(">feature/checkout-flow-v2<");
    expect(selectedZh).toContain('data-testid="sidebar-workspace-doc-button"');

    const unselectedEn = wrap(
      <ul>
        <SidebarWorkspaceCard
          workspace={{
            workspaceKey: "/wt/eu\0fix/eu-promo-checkout",
            title: "eu-promo-checkout",
            branch: "fix/eu-promo-checkout",
            isPrimary: false,
            isSelected: false,
            status: "ready",
          }}
        >
          <li>child</li>
        </SidebarWorkspaceCard>
      </ul>,
      "en",
    );
    expect(unselectedEn).toContain('data-workspace-selected="false"');
    expect(unselectedEn).not.toContain('data-testid="sidebar-workspace-primary-pill"');
    expect(unselectedEn).toContain('data-workspace-status="ready"');
  });

  it("renders SidebarThreadRow variant='orca-compact' with 28px standard and 24px compact density plus normalized model short name", () => {
    const codexId = ProviderInstanceId.make("codex");
    const thread = makeShell({
      id: ThreadId.make("t-compact-1"),
      projectId: ProjectId.make("proj-1"),
      title: "Drafting handoff summary",
      providerInstanceId: codexId,
      modelSelection: {
        instanceId: codexId,
        model: "dragonapi/gpt-promax/gpt-6.2-astra",
      },
      latestRunId: RunId.make("run-9"),
      status: "completed",
    });
    const providerMap = new Map<string, SidebarProviderEntry>([
      [
        codexId,
        {
          instanceId: codexId,
          driverKind: ProviderDriverKind.make("codex"),
          enabled: true,
          displayName: "Codex",
          models: [],
        },
      ],
    ]);

    const html = wrap(
      <ul>
        <SidebarThreadRow
          thread={thread}
          variant="orca-compact"
          inWorkspaceCard
          variantAction="settle"
          settlementSupported
          pinningSupported
          isPinned={false}
          dropVerb={null}
          dragOverPinned={false}
          sweepAction={null}
          isActive
          isRouteThread
          readOpensPullRequestsInRightPanel={() => true}
          jumpLabel={null}
          environmentLabel="Local"
          environmentMachine="desktop"
          project={null}
          projectDisplayName="Prismux"
          providerEntryByInstanceId={providerMap}
          timestampFormat="24-hour"
          onThreadClick={vi.fn()}
          onThreadActivate={vi.fn()}
          onStartRename={vi.fn()}
          onRenameTitleChange={vi.fn()}
          onCommitRename={vi.fn()}
          onCancelRename={vi.fn()}
          isRenaming={false}
          renamingTitle=""
          onContextMenu={vi.fn()}
          onSettle={vi.fn()}
          onActionSweepStart={vi.fn()}
          onUnsettle={vi.fn()}
          onUnpin={vi.fn()}
        />
      </ul>,
      "zh",
    );

    expect(html).toContain('data-testid="sidebar-row-orca-compact"');
    expect(html).toContain("h-7");
    expect(html).toContain('draggable="true"');
    expect(html).toContain('data-split-draggable="true"');
    expect(html).toContain("Drafting handoff summary");
    // 任务完成后仅展示绿色对勾标志，不再并排渲染品牌 Logo
    expect(html).toContain('data-orca-status="done"');
    expect(html).not.toContain("data-agent-logo-breathing=");
    expect(html).toContain('data-testid="sidebar-row-model-name"');
    expect(html).toContain(">6.2 Astra<");
    expect(html).not.toContain("gpt-6.2-astra");
    expect(html).toContain('data-testid="sidebar-row-relative-time"');

    const compactHtml = wrap(
      <ul>
        <SidebarThreadRow
          thread={thread}
          variant="orca-compact"
          inWorkspaceCard
          flattenedInProject
          compactMode
          variantAction="settle"
          settlementSupported
          pinningSupported
          isPinned={false}
          dropVerb={null}
          dragOverPinned={false}
          sweepAction={null}
          isActive={false}
          isRouteThread={false}
          readOpensPullRequestsInRightPanel={() => true}
          jumpLabel={null}
          environmentLabel="Local"
          environmentMachine="desktop"
          project={null}
          projectDisplayName="Prismux"
          providerEntryByInstanceId={providerMap}
          timestampFormat="24-hour"
          onThreadClick={vi.fn()}
          onThreadActivate={vi.fn()}
          onStartRename={vi.fn()}
          onRenameTitleChange={vi.fn()}
          onCommitRename={vi.fn()}
          onCancelRename={vi.fn()}
          isRenaming={false}
          renamingTitle=""
          onContextMenu={vi.fn()}
          onSettle={vi.fn()}
          onActionSweepStart={vi.fn()}
          onUnsettle={vi.fn()}
          onUnpin={vi.fn()}
        />
      </ul>,
      "zh",
    );
    expect(compactHtml).toContain("h-6");
    expect(compactHtml).toContain("px-1.5");

    // 运行态下不渲染行首橙色转圈，统一由品牌 Logo 呼吸态表达（含无 providerEntry 的降级分支）
    const runningThread = makeShell({
      id: ThreadId.make("t-compact-running"),
      projectId: ProjectId.make("proj-1"),
      title: "Running without duplicate spinner",
      providerInstanceId: codexId,
      modelSelection: {
        instanceId: codexId,
        model: "dragonapi/gpt-promax/gpt-6.3-astra",
      },
      latestRunId: RunId.make("run-10"),
      status: "running",
    });
    const runningHtml = wrap(
      <ul>
        <SidebarThreadRow
          thread={runningThread}
          variant="orca-compact"
          inWorkspaceCard
          variantAction="settle"
          settlementSupported
          pinningSupported
          isPinned={false}
          dropVerb={null}
          dragOverPinned={false}
          sweepAction={null}
          isActive
          isRouteThread
          readOpensPullRequestsInRightPanel={() => true}
          jumpLabel={null}
          environmentLabel="Local"
          environmentMachine="desktop"
          project={null}
          projectDisplayName="Prismux"
          providerEntryByInstanceId={providerMap}
          timestampFormat="24-hour"
          onThreadClick={vi.fn()}
          onThreadActivate={vi.fn()}
          onStartRename={vi.fn()}
          onRenameTitleChange={vi.fn()}
          onCommitRename={vi.fn()}
          onCancelRename={vi.fn()}
          isRenaming={false}
          renamingTitle=""
          onContextMenu={vi.fn()}
          onSettle={vi.fn()}
          onActionSweepStart={vi.fn()}
          onUnsettle={vi.fn()}
          onUnpin={vi.fn()}
        />
      </ul>,
      "zh",
    );
    expect(runningHtml).not.toContain('data-orca-status="working"');
    expect(runningHtml).not.toContain("animate-spin");
    expect(runningHtml).toContain('data-agent-logo-breathing="1"');
    expect(runningHtml).toContain('data-testid="sidebar-row-model-name"');
    expect(runningHtml).toContain('data-testid="sidebar-row-relative-time"');

    const runningFallbackHtml = wrap(
      <ul>
        <SidebarThreadRow
          thread={runningThread}
          variant="orca-compact"
          inWorkspaceCard
          variantAction="settle"
          settlementSupported
          pinningSupported
          isPinned={false}
          dropVerb={null}
          dragOverPinned={false}
          sweepAction={null}
          isActive
          isRouteThread
          readOpensPullRequestsInRightPanel={() => true}
          jumpLabel={null}
          environmentLabel="Local"
          environmentMachine="desktop"
          project={null}
          projectDisplayName="Prismux"
          providerEntryByInstanceId={new Map()}
          timestampFormat="24-hour"
          onThreadClick={vi.fn()}
          onThreadActivate={vi.fn()}
          onStartRename={vi.fn()}
          onRenameTitleChange={vi.fn()}
          onCommitRename={vi.fn()}
          onCancelRename={vi.fn()}
          isRenaming={false}
          renamingTitle=""
          onContextMenu={vi.fn()}
          onSettle={vi.fn()}
          onActionSweepStart={vi.fn()}
          onUnsettle={vi.fn()}
          onUnpin={vi.fn()}
        />
      </ul>,
      "zh",
    );
    expect(runningFallbackHtml).not.toContain('data-orca-status="working"');
    expect(runningFallbackHtml).not.toContain("animate-spin");
    expect(runningFallbackHtml).toContain('data-agent-logo-breathing="1"');
  });

  it("emits prismux:split-drag CustomEvent on dragstart and clears on dragend with canonical SplitDragPayload", () => {
    const dispatched: CustomEvent<PrismuxSplitDragEventDetail>[] = [];
    const prevWindow = (globalThis as Record<string, unknown>).window;
    (globalThis as Record<string, unknown>).window = {
      dispatchEvent: (event: Event) => {
        dispatched.push(event as CustomEvent<PrismuxSplitDragEventDetail>);
        return true;
      },
    };
    try {
      expect(PRISMUX_SPLIT_ITEM_MIME).toBe("application/x-prismux-split-item");
      expect(PRISMUX_SPLIT_DRAG_EVENT).toBe("prismux:split-drag");

      const payload: SidebarThreadSplitDragPayload = {
        kind: "sidebar-thread",
        environmentId: LOCAL_ENV,
        threadId: ThreadId.make("t-1"),
        title: "Refactor split tree",
        providerId: "claudeAgent",
        instanceId: ProviderInstanceId.make("claudeAgent"),
      };
      dispatchSidebarSplitDragEvent(true, payload);
      dispatchSidebarSplitDragEvent(false, null);

      expect(dispatched).toHaveLength(2);
      expect(dispatched[0]!.type).toBe("prismux:split-drag");
      expect(dispatched[0]!.detail).toEqual({ active: true, payload });
      expect(dispatched[1]!.type).toBe("prismux:split-drag");
      expect(dispatched[1]!.detail).toEqual({ active: false, payload: null });
    } finally {
      (globalThis as Record<string, unknown>).window = prevWindow;
    }
  });

  it("reorders hosts via preferredHostOrder (including future remote machines), appends unseen hosts, and locks Chief capsule pinned at top", () => {
    const SSH_ENV = EnvironmentId.make("ssh-gpu-box");
    const hosts: SidebarHostDescriptor[] = [
      {
        environmentId: LOCAL_ENV,
        label: "本地 Windows",
        hostname: "ROG-FISH",
        machine: "windows",
        isPrimary: true,
        isConnected: true,
      },
      {
        environmentId: REMOTE_ENV,
        label: "Ubuntu-24.04",
        hostname: "wsl",
        machine: "linux",
        isPrimary: false,
        isConnected: true,
      },
      {
        environmentId: SSH_ENV,
        label: "GPU Server",
        hostname: "gpu.local",
        machine: "server",
        isPrimary: false,
        isConnected: true,
      },
    ];
    const folders = [
      {
        group: { environmentId: LOCAL_ENV, projectKey: "p-local", displayName: "Prismux" },
        threads: [],
      },
      {
        group: { environmentId: REMOTE_ENV, projectKey: "p-wsl", displayName: "wsl-repo" },
        threads: [],
      },
      {
        group: { environmentId: SSH_ENV, projectKey: "p-ssh", displayName: "gpu-repo" },
        threads: [],
      },
    ];

    // Default order keeps primary host first
    const defaultGrouped = groupProjectFoldersByHost({
      folders,
      hosts,
      activeThreadKey: null,
    });
    expect(defaultGrouped.map((g) => g.environmentId)).toEqual([LOCAL_ENV, REMOTE_ENV, SSH_ENV]);

    // Custom preferredHostOrder can move remote/future machines above Local Windows; unseen future machines append cleanly
    const customGrouped = groupProjectFoldersByHost({
      folders,
      hosts,
      preferredHostOrder: [REMOTE_ENV, LOCAL_ENV],
      activeThreadKey: null,
    });
    expect(customGrouped.map((g) => g.environmentId)).toEqual([REMOTE_ENV, LOCAL_ENV, SSH_ENV]);

    // Pure drag-and-drop placement & scope guards
    expect(computeSidebarDropPlacement(10, 0, 40)).toBe("before");
    expect(computeSidebarDropPlacement(25, 0, 40)).toBe("after");
    expect(
      canDropSidebarProject(
        { projectKey: "a", environmentId: LOCAL_ENV },
        { projectKey: "b", environmentId: LOCAL_ENV },
        true,
      ),
    ).toBe(true);
    expect(
      canDropSidebarProject(
        { projectKey: "a", environmentId: LOCAL_ENV },
        { projectKey: "b", environmentId: REMOTE_ENV },
        true,
      ),
    ).toBe(false);
    expect(
      canDropSidebarProject(
        { projectKey: "a", environmentId: LOCAL_ENV },
        { projectKey: "b", environmentId: REMOTE_ENV },
        false,
      ),
    ).toBe(true);
    expect(
      canDropSidebarProject(
        { projectKey: "a", environmentId: LOCAL_ENV, pinned: true },
        { projectKey: "b", environmentId: LOCAL_ENV, pinned: false },
        true,
      ),
    ).toBe(false);
    expect(
      canDropSidebarProject(
        { projectKey: "a", environmentId: LOCAL_ENV, pinned: false },
        { projectKey: "b", environmentId: LOCAL_ENV, pinned: true },
        true,
      ),
    ).toBe(false);
    // Multiple pinned projects can reorder strictly within the pinned zone on the same host.
    expect(
      canDropSidebarProject(
        { projectKey: "pin-a", environmentId: LOCAL_ENV, pinned: true },
        { projectKey: "pin-b", environmentId: LOCAL_ENV, pinned: true },
        true,
      ),
    ).toBe(true);
    expect(
      canDropSidebarProject(
        { projectKey: "pin-a", environmentId: LOCAL_ENV, pinned: true },
        { projectKey: "pin-remote", environmentId: REMOTE_ENV, pinned: true },
        true,
      ),
    ).toBe(false);
    // Single pinned project is locked; 2+ pinned projects are bounded-draggable; all unpinned projects stay draggable.
    expect(canReorderSidebarProject({ pinned: true, pinnedCount: 1 })).toBe(false);
    expect(canReorderSidebarProject({ pinned: true, pinnedCount: 2 })).toBe(true);
    expect(canReorderSidebarProject({ pinned: false, pinnedCount: 0 })).toBe(true);
    expect(canReorderSidebarProject({ pinned: false, pinnedCount: 1 })).toBe(true);
    expect(canDropSidebarHost(LOCAL_ENV, REMOTE_ENV)).toBe(true);
    expect(canDropSidebarHost(LOCAL_ENV, LOCAL_ENV)).toBe(false);
    expect(computeAdjacentMoveTarget(["a", "b", "c"], "b", "up")).toEqual({
      targetId: "a",
      placement: "before",
    });
    expect(computeAdjacentMoveTarget(["a", "b", "c"], "b", "down")).toEqual({
      targetId: "c",
      placement: "after",
    });
    expect(computeAdjacentMoveTarget(["a", "b"], "a", "up")).toBeNull();

    // Host capsule renders drag handle & drop indicator when reorderable
    const reorderableHostHtml = wrap(
      <ul>
        <SidebarHostGroupCapsule
          environmentId={REMOTE_ENV}
          label="mac-mini"
          machine="server"
          workspaceCount={2}
          canReorder
          dropIndicator="before"
          onToggle={vi.fn()}
        />
      </ul>,
      "zh",
    );
    expect(reorderableHostHtml).toContain('data-sidebar-reorderable="true"');
    expect(reorderableHostHtml).toContain('draggable="true"');
    expect(reorderableHostHtml).toContain(`data-testid="sidebar-host-drag-handle-${REMOTE_ENV}"`);
    expect(reorderableHostHtml).toContain('data-testid="sidebar-host-drop-indicator-before"');

    // Chief Secretary workspace capsule stays permanently pinned at top and non-draggable
    const chiefHtml = wrap(
      <ul>
        <SidebarChiefWorkspaceCapsule
          activeThreadId={null}
          activeEnvironmentId={null}
          primaryEnvironmentId={LOCAL_ENV}
          onNavigateToThread={vi.fn()}
          initialStatusOverride={{
            secretaryName: "区区",
            provider: "antigravity",
            model: "gemini-4-pro",
            serverEnvironmentId: LOCAL_ENV,
            serverProjectId: "p-chief",
            serverThreadId: "t-chief",
            activeSubagents: [],
          }}
        />
      </ul>,
      "zh",
    );
    expect(chiefHtml).toContain('data-sidebar-pinned-top="true"');
    expect(chiefHtml).toContain('draggable="false"');
    expect(chiefHtml).toContain(">区区的工作区<");

    // Pinned project folder always renders a clickable unpin icon on the left and disables dragging.
    const makeProjectGroup = (overrides: Partial<SidebarProjectSnapshot>): SidebarProjectSnapshot =>
      ({
        id: ProjectId.make("proj-1"),
        environmentId: LOCAL_ENV,
        projectKey: "proj-pinned",
        title: "FISH-Dock",
        displayName: "FISH-Dock",
        workspaceRoot: "D:/Fish-code/FISH-Dock",
        faviconPath: null,
        projectIcon: { kind: "emoji", emoji: "🐟" },
        defaultModelSelection: null,
        scripts: [],
        createdAt: "2026-12-08T00:00:00.000Z",
        updatedAt: "2026-12-08T00:00:00.000Z",
        archivedAt: null,
        pinnedAt: "2026-12-08T00:00:00.000Z",
        groupedProjectCount: 1,
        environmentPresence: "local-only",
        allRemoteMembersAreDesktopLocal: false,
        allRemoteMembersAreWsl: false,
        memberProjects: [],
        memberProjectRefs: [],
        remoteEnvironmentLabels: [],
        pinned: true,
        archived: false,
        ...overrides,
      }) as SidebarProjectSnapshot;

    // Single pinned project folder renders clickable unpin button inside the shared leading slot before data-sidebar-row.
    const singlePinnedFolderHtml = wrap(
      <ul>
        <SidebarProjectFolderHeader
          group={makeProjectGroup({ projectKey: "proj-pinned", pinned: true })}
          collapsed
          hiddenThreads={[]}
          onToggle={vi.fn()}
          onPin={vi.fn()}
          onUnpin={vi.fn()}
          onContextMenu={vi.fn()}
          canReorder={false}
          dropIndicator="before"
        />
      </ul>,
      "zh",
    );
    expect(singlePinnedFolderHtml).toContain('data-sidebar-pinned="true"');
    expect(singlePinnedFolderHtml).toContain('data-sidebar-reorderable="false"');
    expect(singlePinnedFolderHtml).toContain('draggable="false"');
    expect(singlePinnedFolderHtml).toContain(
      'data-testid="sidebar-project-leading-slot-proj-pinned"',
    );
    expect(singlePinnedFolderHtml).toContain(
      'data-testid="sidebar-project-pin-button-proj-pinned"',
    );
    expect(singlePinnedFolderHtml).toContain('data-pin-state="pinned"');
    expect(singlePinnedFolderHtml).toContain('aria-pressed="true"');
    expect(singlePinnedFolderHtml).toContain("pmx-sidebar-pin-btn");
    expect(singlePinnedFolderHtml).toContain("pmx-sidebar-pinoff-icon");
    expect(singlePinnedFolderHtml).not.toContain(
      'data-testid="sidebar-project-drag-handle-proj-pinned"',
    );
    expect(singlePinnedFolderHtml).not.toContain(
      'data-testid="sidebar-project-drop-indicator-before"',
    );

    // Multiple pinned projects keep clickable unpin button AND allow bounded drag with drop indicator & drag state.
    const multiPinnedFolderHtml = wrap(
      <ul>
        <SidebarProjectFolderHeader
          group={makeProjectGroup({ projectKey: "proj-pinned-2", pinned: true })}
          collapsed
          hiddenThreads={[]}
          onToggle={vi.fn()}
          onPin={vi.fn()}
          onUnpin={vi.fn()}
          onContextMenu={vi.fn()}
          canReorder
          isDragging
          dropIndicator="before"
        />
      </ul>,
      "zh",
    );
    expect(multiPinnedFolderHtml).toContain('data-sidebar-pinned="true"');
    expect(multiPinnedFolderHtml).toContain('data-sidebar-reorderable="true"');
    expect(multiPinnedFolderHtml).toContain('data-sidebar-dragging="true"');
    expect(multiPinnedFolderHtml).toContain('draggable="true"');
    expect(multiPinnedFolderHtml).toContain(
      'data-testid="sidebar-project-pin-button-proj-pinned-2"',
    );
    expect(multiPinnedFolderHtml).toContain('data-testid="sidebar-project-drop-indicator-before"');

    // Unpinned project folder with onPin renders ghost quick-pin button inside the exact same leading slot
    // before data-sidebar-row (keeping pinned & unpinned favicons vertically aligned to 0px).
    const unpinnedQuickPinHtml = wrap(
      <ul>
        <SidebarProjectFolderHeader
          group={makeProjectGroup({ projectKey: "proj-quick-pin", pinned: false, pinnedAt: null })}
          collapsed
          hiddenThreads={[]}
          onToggle={vi.fn()}
          onPin={vi.fn()}
          onUnpin={vi.fn()}
          onContextMenu={vi.fn()}
          canReorder
        />
      </ul>,
      "zh",
    );
    expect(unpinnedQuickPinHtml).toContain('data-sidebar-pinned="false"');
    expect(unpinnedQuickPinHtml).toContain('data-sidebar-reorderable="true"');
    expect(unpinnedQuickPinHtml).toContain('draggable="true"');
    expect(unpinnedQuickPinHtml).toContain(
      'data-testid="sidebar-project-leading-slot-proj-quick-pin"',
    );
    expect(unpinnedQuickPinHtml).toContain(
      'data-testid="sidebar-project-pin-button-proj-quick-pin"',
    );
    expect(unpinnedQuickPinHtml).toContain('data-pin-state="unpinned"');
    expect(unpinnedQuickPinHtml).toContain('aria-pressed="false"');
    expect(unpinnedQuickPinHtml).toContain("pmx-sidebar-pin-btn");
    expect(unpinnedQuickPinHtml).not.toContain("pmx-sidebar-pinoff-icon");
    // Leading slot sits before data-sidebar-row in BOTH pinned and unpinned states for identical favicon alignment.
    expect(
      singlePinnedFolderHtml.indexOf('data-testid="sidebar-project-leading-slot-proj-pinned"'),
    ).toBeLessThan(singlePinnedFolderHtml.indexOf('data-sidebar-row="folder:proj-pinned"'));
    expect(
      unpinnedQuickPinHtml.indexOf('data-testid="sidebar-project-leading-slot-proj-quick-pin"'),
    ).toBeLessThan(unpinnedQuickPinHtml.indexOf('data-sidebar-row="folder:proj-quick-pin"'));

    // Unpinned project folder without onPin keeps hover drag handle inside the same leading slot.
    const unpinnedFolderHtml = wrap(
      <ul>
        <SidebarProjectFolderHeader
          group={makeProjectGroup({ projectKey: "proj-free", pinned: false, pinnedAt: null })}
          collapsed
          hiddenThreads={[]}
          onToggle={vi.fn()}
          onUnpin={vi.fn()}
          onContextMenu={vi.fn()}
          canReorder
        />
      </ul>,
      "zh",
    );
    expect(unpinnedFolderHtml).toContain('data-sidebar-pinned="false"');
    expect(unpinnedFolderHtml).toContain('data-sidebar-reorderable="true"');
    expect(unpinnedFolderHtml).toContain('draggable="true"');
    expect(unpinnedFolderHtml).toContain('data-testid="sidebar-project-leading-slot-proj-free"');
    expect(unpinnedFolderHtml).toContain('data-testid="sidebar-project-drag-handle-proj-free"');
    expect(unpinnedFolderHtml).not.toContain('data-testid="sidebar-project-pin-button-proj-free"');

    // Even if rendered with canReorder=false and no onPin, an unpinned row preserves the same leading alignment spacer.
    const unpinnedLockedFallbackHtml = wrap(
      <ul>
        <SidebarProjectFolderHeader
          group={makeProjectGroup({ projectKey: "proj-spacer", pinned: false, pinnedAt: null })}
          collapsed
          hiddenThreads={[]}
          onToggle={vi.fn()}
          onContextMenu={vi.fn()}
          canReorder={false}
        />
      </ul>,
      "zh",
    );
    expect(unpinnedLockedFallbackHtml).toContain(
      'data-testid="sidebar-project-leading-slot-proj-spacer"',
    );
    expect(unpinnedLockedFallbackHtml).toContain(
      'data-testid="sidebar-project-leading-spacer-proj-spacer"',
    );

    // Empty project folder expands to a dashed create-session card (zh & en) without persisting an empty primary workspace.
    const emptyCardZh = wrap(
      <ul>
        <SidebarEmptyProjectWorkspaceCard
          group={makeProjectGroup({ projectKey: "proj-empty", displayName: "赛博斗蛐蛐" })}
          onStartSession={vi.fn()}
        />
      </ul>,
      "zh",
    );
    expect(emptyCardZh).toContain('data-testid="sidebar-empty-project-workspace-card"');
    expect(emptyCardZh).toContain('data-testid="sidebar-empty-project-create-session-proj-empty"');
    expect(emptyCardZh).toContain("border-dashed");
    expect(emptyCardZh).toContain(">新建对话<");
    expect(emptyCardZh).toContain(">主工作区<");

    const emptyCardEn = wrap(
      <ul>
        <SidebarEmptyProjectWorkspaceCard
          group={makeProjectGroup({ projectKey: "proj-empty", displayName: "cyber-arena" })}
          onStartSession={vi.fn()}
        />
      </ul>,
      "en",
    );
    expect(emptyCardEn).toContain(">New session<");
    expect(emptyCardEn).toContain(">primary<");

    // Project without primary workspace shows both quick New Thread & New Workspace hover actions side by side.
    const noPrimaryHeaderHtml = wrap(
      <ul>
        <SidebarProjectFolderHeader
          group={makeProjectGroup({ projectKey: "proj-arena-only" })}
          collapsed={false}
          hiddenThreads={[]}
          onToggle={vi.fn()}
          onCreateWorkspace={vi.fn()}
          onNewThread={vi.fn()}
          showQuickNewThreadAction
          onContextMenu={vi.fn()}
        />
      </ul>,
      "zh",
    );
    expect(noPrimaryHeaderHtml).toContain('data-testid="sidebar-project-new-thread"');
    expect(noPrimaryHeaderHtml).toContain('data-testid="sidebar-project-new-workspace"');

    // Primary workspace on a non-default feature branch renders one-click wrap-up reset button;
    // primary on default branch (`main`) or non-primary worktrees do NOT show it.
    const primaryFeatureCardHtml = wrap(
      <ul>
        <SidebarWorkspaceCard
          workspace={{
            workspaceKey: "local:primary:p1",
            title: "dsh-wallpaper-engine",
            branch: "docs/refine-agents-md",
            isPrimary: true,
            isSelected: false,
            status: "idle",
            kind: "primary",
          }}
          isEmpty
          onNewSession={vi.fn()}
          onResetDefaultBranch={vi.fn()}
        >
          {null}
        </SidebarWorkspaceCard>
      </ul>,
      "zh",
    );
    expect(primaryFeatureCardHtml).toContain('data-testid="sidebar-workspace-reset-branch"');
    expect(primaryFeatureCardHtml).toContain("切回默认分支");

    const primaryMainCardHtml = wrap(
      <ul>
        <SidebarWorkspaceCard
          workspace={{
            workspaceKey: "local:primary:p1",
            title: "dsh-wallpaper-engine",
            branch: "main",
            isPrimary: true,
            isSelected: false,
            status: "idle",
            kind: "primary",
          }}
          isEmpty
          onNewSession={vi.fn()}
          onResetDefaultBranch={vi.fn()}
        >
          {null}
        </SidebarWorkspaceCard>
      </ul>,
      "zh",
    );
    expect(primaryMainCardHtml).not.toContain('data-testid="sidebar-workspace-reset-branch"');

    // Flattened single-primary project header displays inline branch badge + files + reset-branch quick actions.
    const flattenedHeaderHtml = wrap(
      <ul>
        <SidebarProjectFolderHeader
          group={makeProjectGroup({ projectKey: "proj-flat", displayName: "Atoll" })}
          collapsed={false}
          hiddenThreads={[]}
          inlineBranch="feat/sidebar-modernize"
          compactMode
          showQuickNewThreadAction
          onToggle={vi.fn()}
          onCreateWorkspace={vi.fn()}
          onNewThread={vi.fn()}
          onOpenWorkspaceFiles={vi.fn()}
          onResetDefaultBranch={vi.fn()}
          onContextMenu={vi.fn()}
        />
      </ul>,
      "zh",
    );
    expect(flattenedHeaderHtml).toContain('data-testid="sidebar-project-inline-branch"');
    expect(flattenedHeaderHtml).toContain("feat/sidebar-modernize");
    expect(flattenedHeaderHtml).toContain('data-testid="sidebar-project-workspace-files"');
    expect(flattenedHeaderHtml).toContain('data-testid="sidebar-project-reset-branch"');
    expect(flattenedHeaderHtml).toContain("h-6");
    // 悬停按钮组切入 Flex 布局流（static）且隐藏分支徽标，确保长项目名自动收缩截断不与按钮重叠
    expect(flattenedHeaderHtml).toContain('data-testid="sidebar-project-hover-actions"');
    expect(flattenedHeaderHtml).toContain("group-hover/project-folder:static");
    expect(flattenedHeaderHtml).toContain("focus-within:static");
    expect(flattenedHeaderHtml).toContain("group-hover/project-folder:hidden");
  });

  it("flattens single-primary projects and isolates WSL UNC & cross-env WSL checkouts into independent host capsules", () => {
    const WSL_ENV = EnvironmentId.make("env-wsl-ubuntu");
    const winProjId = ProjectId.make("proj-win");
    const wslProjId = ProjectId.make("proj-wsl");
    const uncProjId = ProjectId.make("proj-unc");

    expect(shouldFlattenProjectWorkspaces([])).toBe(false);
    expect(shouldFlattenProjectWorkspaces([{ isPrimary: true }])).toBe(true);
    expect(shouldFlattenProjectWorkspaces([{ isPrimary: true }, { isPrimary: false }])).toBe(false);
    expect(shouldFlattenProjectWorkspaces([{ isPrimary: false }])).toBe(false);

    const winThread = makeShell(
      { id: ThreadId.make("t-win"), projectId: winProjId, branch: "main" },
      LOCAL_ENV,
    );
    const wslThread = makeShell(
      { id: ThreadId.make("t-wsl"), projectId: wslProjId, branch: "feat/linux" },
      WSL_ENV,
    );
    const uncThread = makeShell(
      { id: ThreadId.make("t-unc"), projectId: uncProjId, branch: "dev" },
      LOCAL_ENV,
    );

    const hosts: SidebarHostDescriptor[] = [
      {
        environmentId: LOCAL_ENV,
        label: "本地 Windows",
        hostname: "ROG-FISH",
        machine: "windows",
        isPrimary: true,
        isConnected: true,
      },
      {
        environmentId: WSL_ENV,
        label: "WSL (Ubuntu)",
        hostname: "wsl",
        machine: "linux",
        isPrimary: false,
        isConnected: true,
        isWsl: true,
      },
    ];

    const grouped = groupProjectFoldersByHost({
      folders: [
        // Same Git repository checked out in BOTH Windows and WSL (repository grouping mode)
        {
          group: {
            environmentId: LOCAL_ENV,
            id: winProjId,
            projectKey: "repo:github.com/fish/atoll",
            displayName: "Atoll",
            workspaceRoot: "D:\\Harbor\\01_Core\\Atoll",
            memberProjects: [
              {
                id: winProjId,
                environmentId: LOCAL_ENV,
                workspaceRoot: "D:\\Harbor\\01_Core\\Atoll",
              },
              {
                id: wslProjId,
                environmentId: WSL_ENV,
                workspaceRoot: "/home/fish/Atoll",
              },
            ],
          },
          threads: [winThread, wslThread],
        },
        // WSL UNC project added under primary Windows environment for a distro without a live backend
        {
          group: {
            environmentId: LOCAL_ENV,
            id: uncProjId,
            projectKey: "local:debian-lab",
            displayName: "debian-lab",
            workspaceRoot: "\\\\wsl.localhost\\Debian\\home\\fish\\debian-lab",
          },
          threads: [uncThread],
        },
      ],
      hosts,
      activeThreadKey: null,
    });

    expect(grouped.map((g) => g.hostKey)).toEqual([
      String(LOCAL_ENV),
      String(WSL_ENV),
      "wsl-unc:debian",
    ]);

    // Windows host has only the Windows checkout and is marked flattened (single primary workspace)
    expect(grouped[0]!.isWsl).toBe(false);
    expect(grouped[0]!.folders).toHaveLength(1);
    expect(grouped[0]!.folders[0]!.flattened).toBe(true);
    expect(grouped[0]!.folders[0]!.primaryWorkspace?.branch).toBe("main");
    expect(grouped[0]!.folders[0]!.workspaces[0]!.threads.map((t) => t.id)).toEqual(["t-win"]);

    // Live WSL (Ubuntu) backend receives the WSL checkout from the cross-env repository group
    expect(grouped[1]!.isWsl).toBe(true);
    expect(grouped[1]!.label).toBe("WSL (Ubuntu)");
    expect(grouped[1]!.folders).toHaveLength(1);
    expect(grouped[1]!.folders[0]!.flattened).toBe(true);
    expect(grouped[1]!.folders[0]!.primaryWorkspace?.branch).toBe("feat/linux");
    expect(grouped[1]!.folders[0]!.workspaces[0]!.threads.map((t) => t.id)).toEqual(["t-wsl"]);

    // Synthetic UNC WSL (Debian) capsule is created independently with Linux icon & WSL badge
    expect(grouped[2]!.isWsl).toBe(true);
    expect(grouped[2]!.machine).toBe("linux");
    expect(grouped[2]!.label).toBe("WSL (Debian)");
    expect(grouped[2]!.folders).toHaveLength(1);
    expect(grouped[2]!.folders[0]!.folder.group.displayName).toBe("debian-lab");

    // Cross-host drag is blocked between Local Windows and synthetic WSL UNC capsule even though environmentId matches
    expect(
      canDropSidebarProject(
        { projectKey: "a", environmentId: LOCAL_ENV, hostKey: String(LOCAL_ENV) },
        { projectKey: "b", environmentId: LOCAL_ENV, hostKey: "wsl-unc:debian" },
        true,
      ),
    ).toBe(false);
    expect(
      canDropSidebarProject(
        { projectKey: "a", environmentId: LOCAL_ENV, hostKey: "wsl-unc:debian" },
        { projectKey: "b", environmentId: LOCAL_ENV, hostKey: "wsl-unc:debian" },
        true,
      ),
    ).toBe(true);
  });

  it("supports manual sidebar branch ordering, suppresses auto-bumping on session activity once reordered, and keeps unseen new branches stable", () => {
    const projId = ProjectId.make("proj-prismux");
    const primaryId = primaryWorkspaceId(projId);
    const uiId = WorkspaceId.make("ws-ui-ux");
    const qaId = WorkspaceId.make("ws-qa-build");
    const dbId = WorkspaceId.make("ws-db-store");
    const apiId = WorkspaceId.make("ws-api-core");
    const ioId = WorkspaceId.make("ws-io-async");
    const perfId = WorkspaceId.make("ws-perf");
    const docsId = WorkspaceId.make("ws-docs");

    const makeWs = (
      id: WorkspaceId,
      kind: EnvironmentWorkspace["kind"],
      title: string,
      branch: string,
      createdAt: string,
      updatedAt = createdAt,
      worktreePath: string | null = kind === "primary" ? null : `/wt/${title.toLowerCase()}`,
    ): EnvironmentWorkspace => ({
      environmentId: LOCAL_ENV,
      id,
      projectId: projId,
      kind,
      title,
      worktreePath,
      branch,
      pinnedAt: null,
      archivedAt: null,
      createdAt,
      updatedAt,
    });

    const baseWorkspaces: EnvironmentWorkspace[] = [
      makeWs(primaryId, "primary", "主工作区", "main", "2026-12-20T08:00:00.000Z"),
      makeWs(uiId, "worktree", "UI&UX", "prismux/ui-ux", "2026-12-20T08:01:00.000Z"),
      makeWs(qaId, "worktree", "QA&Build", "prismux/qa-build", "2026-12-20T08:02:00.000Z"),
      makeWs(dbId, "worktree", "DB&Store", "prismux/db-store", "2026-12-20T08:03:00.000Z"),
      makeWs(apiId, "worktree", "API&Core", "prismux/api-core", "2026-12-20T08:04:00.000Z"),
      makeWs(ioId, "worktree", "IO&Async", "prismux/io-async", "2026-12-20T08:05:00.000Z"),
    ];

    const uiThread = makeShell({
      id: ThreadId.make("t-ui"),
      projectId: projId,
      workspaceId: uiId,
      worktreePath: "/wt/ui&ux",
      branch: "prismux/ui-ux",
      createdAt: DateTime.makeUnsafe("2026-12-20T09:00:00.000Z"),
      updatedAt: DateTime.makeUnsafe("2026-12-20T09:10:00.000Z"),
      latestRunId: RunId.make("run-ui"),
      status: "completed",
    });
    const ioOldThread = makeShell({
      id: ThreadId.make("t-io"),
      projectId: projId,
      workspaceId: ioId,
      worktreePath: "/wt/io&async",
      branch: "prismux/io-async",
      createdAt: DateTime.makeUnsafe("2026-12-20T08:30:00.000Z"),
      updatedAt: DateTime.makeUnsafe("2026-12-20T08:50:00.000Z"),
      latestRunId: RunId.make("run-io-1"),
      status: "completed",
    });

    // 1. Default behavior (never manually reordered): primary stays first, most recently active branch floats up.
    const defaultInitial = groupProjectThreadsByWorkspace([uiThread, ioOldThread], {
      projectDisplayName: "Prismux",
      activeThreadKey: null,
      persistedWorkspaces: baseWorkspaces,
      environmentId: LOCAL_ENV,
      projectId: projId,
    });
    expect(defaultInitial.map((ws) => ws.workspaceId)).toEqual([
      primaryId,
      uiId,
      ioId,
      apiId,
      dbId,
      qaId,
    ]);

    const ioNewActivityThread = makeShell({
      id: ThreadId.make("t-io"),
      projectId: projId,
      workspaceId: ioId,
      worktreePath: "/wt/io&async",
      branch: "prismux/io-async",
      createdAt: DateTime.makeUnsafe("2026-12-20T08:30:00.000Z"),
      updatedAt: DateTime.makeUnsafe("2026-12-20T12:00:00.000Z"),
      latestRunId: RunId.make("run-io-2"),
      status: "running",
    });
    const defaultAfterActivity = groupProjectThreadsByWorkspace([uiThread, ioNewActivityThread], {
      projectDisplayName: "Prismux",
      activeThreadKey: null,
      persistedWorkspaces: baseWorkspaces,
      environmentId: LOCAL_ENV,
      projectId: projId,
    });
    expect(defaultAfterActivity.map((ws) => ws.workspaceId)).toEqual([
      primaryId,
      ioId,
      uiId,
      apiId,
      dbId,
      qaId,
    ]);

    // 2. Once user manually drags branches into a custom order, new session activity, new sessions,
    //    or branch renames MUST NOT auto-bump any branch upward — even when primary itself was repositioned.
    const manualOrder = [
      `${LOCAL_ENV}:${uiId}`,
      `${LOCAL_ENV}:${primaryId}`,
      `${LOCAL_ENV}:${qaId}`,
      `${LOCAL_ENV}:${dbId}`,
      `${LOCAL_ENV}:${apiId}`,
      `${LOCAL_ENV}:${ioId}`,
    ];
    const apiBrandNewSession = makeShell({
      id: ThreadId.make("t-api-new"),
      projectId: projId,
      workspaceId: apiId,
      worktreePath: "/wt/api&core",
      branch: "prismux/api-core",
      createdAt: DateTime.makeUnsafe("2026-12-20T13:00:00.000Z"),
      updatedAt: DateTime.makeUnsafe("2026-12-20T13:05:00.000Z"),
      latestRunId: RunId.make("run-api-new"),
      status: "running",
    });
    const renamedDbWorkspaces = baseWorkspaces.map((ws) =>
      ws.id === dbId ? { ...ws, title: "DB&Storage", updatedAt: "2026-12-20T13:30:00.000Z" } : ws,
    );
    const manualAfterActivity = groupProjectThreadsByWorkspace(
      [uiThread, ioNewActivityThread, apiBrandNewSession],
      {
        projectDisplayName: "Prismux",
        activeThreadKey: `${LOCAL_ENV}:t-api-new`,
        persistedWorkspaces: renamedDbWorkspaces,
        preferredWorkspaceOrder: manualOrder,
        environmentId: LOCAL_ENV,
        projectId: projId,
      },
    );
    expect(manualAfterActivity.map((ws) => ws.workspaceId)).toEqual([
      uiId,
      primaryId,
      qaId,
      dbId,
      apiId,
      ioId,
    ]);

    // 3. Brand-new branches created after manual ordering append in stable creation order
    //    and do NOT swap with each other or jump above ordered branches when their sessions update.
    const withNewBranches: EnvironmentWorkspace[] = [
      ...baseWorkspaces,
      makeWs(perfId, "worktree", "Perf", "prismux/perf", "2026-12-20T14:00:00.000Z"),
      makeWs(docsId, "worktree", "Docs", "prismux/docs", "2026-12-20T14:05:00.000Z"),
    ];
    const docsHotThread = makeShell({
      id: ThreadId.make("t-docs-hot"),
      projectId: projId,
      workspaceId: docsId,
      worktreePath: "/wt/docs",
      branch: "prismux/docs",
      createdAt: DateTime.makeUnsafe("2026-12-20T14:10:00.000Z"),
      updatedAt: DateTime.makeUnsafe("2026-12-20T15:00:00.000Z"),
      latestRunId: RunId.make("run-docs"),
      status: "running",
    });
    const manualWithUnseen = groupProjectThreadsByWorkspace(
      [uiThread, ioNewActivityThread, docsHotThread],
      {
        projectDisplayName: "Prismux",
        activeThreadKey: null,
        persistedWorkspaces: withNewBranches,
        preferredWorkspaceOrder: manualOrder,
        environmentId: LOCAL_ENV,
        projectId: projId,
      },
    );
    expect(manualWithUnseen.map((ws) => ws.workspaceId)).toEqual([
      uiId,
      primaryId,
      qaId,
      dbId,
      apiId,
      ioId,
      perfId,
      docsId,
    ]);

    // 4. Synthetic-to-persisted worktree path alias lookup preserves manual slot across upgrades.
    const syntheticMigrated = groupProjectThreadsByWorkspace([ioNewActivityThread], {
      projectDisplayName: "Prismux",
      activeThreadKey: null,
      persistedWorkspaces: [
        makeWs(primaryId, "primary", "主工作区", "main", "2026-12-20T08:00:00.000Z"),
        makeWs(
          uiId,
          "worktree",
          "UI&UX",
          "prismux/ui-ux",
          "2026-12-20T08:01:00.000Z",
          undefined,
          "D:\\wt\\ui-ux",
        ),
        makeWs(
          ioId,
          "worktree",
          "IO&Async",
          "prismux/io-async",
          "2026-12-20T08:05:00.000Z",
          undefined,
          "D:\\wt\\io-async",
        ),
      ],
      preferredWorkspaceOrder: ["__primary__", "D:/wt/ui-ux", "D:/wt/io-async"],
      environmentId: LOCAL_ENV,
      projectId: projId,
    });
    expect(syntheticMigrated.map((ws) => ws.workspaceId)).toEqual([primaryId, uiId, ioId]);

    // 5. groupProjectFoldersByHost applies preferredWorkspaceOrderByProjectKey per project independently.
    const projBId = ProjectId.make("proj-auto");
    const projBPrimary = primaryWorkspaceId(projBId);
    const projBW1 = WorkspaceId.make("ws-b-1");
    const projBW2 = WorkspaceId.make("ws-b-2");
    const projBHotThread = makeShell({
      id: ThreadId.make("t-b-hot"),
      projectId: projBId,
      workspaceId: projBW2,
      worktreePath: "/wt/b2",
      branch: "feat/b2",
      updatedAt: DateTime.makeUnsafe("2026-12-20T16:00:00.000Z"),
    });
    const hostGrouped = groupProjectFoldersByHost({
      folders: [
        {
          group: {
            environmentId: LOCAL_ENV,
            id: projId,
            projectKey: `${LOCAL_ENV}:${projId}`,
            displayName: "Prismux",
          },
          threads: [uiThread, ioNewActivityThread],
        },
        {
          group: {
            environmentId: LOCAL_ENV,
            id: projBId,
            projectKey: `${LOCAL_ENV}:${projBId}`,
            displayName: "AutoProject",
          },
          threads: [projBHotThread],
        },
      ],
      hosts: [
        {
          environmentId: LOCAL_ENV,
          label: "本地 Windows",
          hostname: "ROG-FISH",
          machine: "windows",
          isPrimary: true,
          isConnected: true,
        },
      ],
      preferredWorkspaceOrderByProjectKey: {
        [`${LOCAL_ENV}:${projId}`]: manualOrder,
      },
      workspacesByProjectKey: new Map([
        [`${LOCAL_ENV}:${projId}`, baseWorkspaces],
        [
          `${LOCAL_ENV}:${projBId}`,
          [
            {
              environmentId: LOCAL_ENV,
              id: projBPrimary,
              projectId: projBId,
              kind: "primary",
              title: "主工作区",
              worktreePath: null,
              branch: "main",
              pinnedAt: null,
              archivedAt: null,
              createdAt: "2026-12-20T08:00:00.000Z",
              updatedAt: "2026-12-20T08:00:00.000Z",
            },
            {
              environmentId: LOCAL_ENV,
              id: projBW1,
              projectId: projBId,
              kind: "worktree",
              title: "b1",
              worktreePath: "/wt/b1",
              branch: "feat/b1",
              pinnedAt: null,
              archivedAt: null,
              createdAt: "2026-12-20T08:01:00.000Z",
              updatedAt: "2026-12-20T09:00:00.000Z",
            },
            {
              environmentId: LOCAL_ENV,
              id: projBW2,
              projectId: projBId,
              kind: "worktree",
              title: "b2",
              worktreePath: "/wt/b2",
              branch: "feat/b2",
              pinnedAt: null,
              archivedAt: null,
              createdAt: "2026-12-20T08:02:00.000Z",
              updatedAt: "2026-12-20T08:02:00.000Z",
            },
          ],
        ],
      ]),
      activeThreadKey: null,
    });
    expect(hostGrouped[0]!.folders[0]!.workspaces.map((ws) => ws.workspaceId)).toEqual([
      uiId,
      primaryId,
      qaId,
      dbId,
      apiId,
      ioId,
    ]);
    // Unreordered sibling project still bubbles active branch `projBW2` right beneath primary.
    expect(hostGrouped[0]!.folders[1]!.workspaces.map((ws) => ws.workspaceId)).toEqual([
      projBPrimary,
      projBW2,
      projBW1,
    ]);

    // 6. Drag guards, MIME constant, smart adjacent placement, and reused drag-motion markup on SidebarWorkspaceCard.
    expect(PRISMUX_SIDEBAR_WORKSPACE_DRAG_MIME).toBe("application/x-prismux-sidebar-workspace");
    expect(canReorderSidebarWorkspace(0)).toBe(false);
    expect(canReorderSidebarWorkspace(1)).toBe(false);
    expect(canReorderSidebarWorkspace(2)).toBe(true);
    expect(
      canDropSidebarWorkspace(
        { projectKey: "p1", workspaceKey: "w1" },
        { projectKey: "p1", workspaceKey: "w2" },
      ),
    ).toBe(true);
    expect(
      canDropSidebarWorkspace(
        { projectKey: "p1", workspaceKey: "w1" },
        { projectKey: "p1", workspaceKey: "w1" },
      ),
    ).toBe(false);
    expect(
      canDropSidebarWorkspace(
        { projectKey: "p1", workspaceKey: "w1" },
        { projectKey: "p2", workspaceKey: "w2" },
      ),
    ).toBe(false);

    const visibleKeys = ["w0", "w1", "w2", "w3"];
    // Dragging w1 onto immediate previous tall card w0 (even bottom half) snaps cleanly to "before".
    expect(
      computeSidebarWorkspaceDropPlacement({
        clientY: 170,
        rectTop: 0,
        rectHeight: 200,
        visibleWorkspaceKeys: visibleKeys,
        draggedWorkspaceKey: "w1",
        targetWorkspaceKey: "w0",
      }),
    ).toBe("before");
    // Dragging w1 onto immediate next tall card w2 (even top half) snaps cleanly to "after".
    expect(
      computeSidebarWorkspaceDropPlacement({
        clientY: 20,
        rectTop: 0,
        rectHeight: 200,
        visibleWorkspaceKeys: visibleKeys,
        draggedWorkspaceKey: "w1",
        targetWorkspaceKey: "w2",
      }),
    ).toBe("after");
    // Dragging w3 onto non-adjacent w0 preserves normal midpoint split.
    expect(
      computeSidebarWorkspaceDropPlacement({
        clientY: 40,
        rectTop: 0,
        rectHeight: 200,
        visibleWorkspaceKeys: visibleKeys,
        draggedWorkspaceKey: "w3",
        targetWorkspaceKey: "w0",
      }),
    ).toBe("before");
    expect(
      computeSidebarWorkspaceDropPlacement({
        clientY: 160,
        rectTop: 0,
        rectHeight: 200,
        visibleWorkspaceKeys: visibleKeys,
        draggedWorkspaceKey: "w3",
        targetWorkspaceKey: "w0",
      }),
    ).toBe("after");

    // Reorderable SidebarWorkspaceCard reuses SidebarProjectFolderHeader's exact drag motion & drop indicator.
    const reorderableWorkspaceHtml = wrap(
      <ul>
        <SidebarWorkspaceCard
          workspace={{
            workspaceKey: `${LOCAL_ENV}:${apiId}`,
            title: "API&Core",
            branch: "prismux/api-core",
            isPrimary: false,
            isSelected: false,
            status: "idle",
            kind: "worktree",
          }}
          isEmpty
          canReorder
          isDragging
          dropIndicator="before"
          onNewSession={vi.fn()}
        >
          <li data-testid="child-thread-row">child</li>
        </SidebarWorkspaceCard>
      </ul>,
      "zh",
    );
    expect(reorderableWorkspaceHtml).toContain('data-sidebar-reorderable="true"');
    expect(reorderableWorkspaceHtml).toContain('data-sidebar-dragging="true"');
    expect(reorderableWorkspaceHtml).toContain('data-sidebar-drop-indicator="before"');
    expect(reorderableWorkspaceHtml).toContain(
      'data-testid="sidebar-workspace-drop-indicator-before"',
    );
    expect(reorderableWorkspaceHtml).toContain(
      `data-testid="sidebar-workspace-drag-handle-${LOCAL_ENV}:${apiId}"`,
    );
    expect(reorderableWorkspaceHtml).toContain("ease-[cubic-bezier(0.32,0.72,0,1)]");
    expect(reorderableWorkspaceHtml).toContain("scale-[0.98]");
    expect(reorderableWorkspaceHtml).toContain("translate-y-[1px]");
    expect(reorderableWorkspaceHtml).toContain('data-testid="sidebar-workspace-header-row"');
    expect(reorderableWorkspaceHtml).toContain('draggable="true"');

    // Non-reorderable card disables dragging and hides drop indicator & drag handle.
    const lockedWorkspaceHtml = wrap(
      <ul>
        <SidebarWorkspaceCard
          workspace={{
            workspaceKey: `${LOCAL_ENV}:${primaryId}`,
            title: "Prismux",
            branch: "main",
            isPrimary: true,
            isSelected: false,
            status: "idle",
            kind: "primary",
          }}
          canReorder={false}
          isDragging
          dropIndicator="after"
        >
          <li>child</li>
        </SidebarWorkspaceCard>
      </ul>,
      "zh",
    );
    expect(lockedWorkspaceHtml).toContain('data-sidebar-reorderable="false"');
    expect(lockedWorkspaceHtml).not.toContain('data-sidebar-dragging="true"');
    expect(lockedWorkspaceHtml).not.toContain(
      'data-testid="sidebar-workspace-drop-indicator-after"',
    );
    expect(lockedWorkspaceHtml).not.toContain(
      `data-testid="sidebar-workspace-drag-handle-${LOCAL_ENV}:${primaryId}"`,
    );
  });

  it("preserves custom primary workspace titles without being overwritten by git branches across grouping and SidebarWorkspaceCard rendering", () => {
    const projId = ProjectId.make("proj-primary-title");
    const primaryId = primaryWorkspaceId(projId);
    const activeThread = makeShell({
      id: ThreadId.make("t-primary-branch"),
      projectId: projId,
      workspaceId: primaryId,
      worktreePath: null,
      branch: "feat/agent-browser-device-control",
      updatedAt: DateTime.makeUnsafe("2026-12-28T09:00:00.000Z"),
    });

    // 1. Custom-renamed primary workspace keeps its title and hasCustomTitle=true even when on a feature branch.
    const renamedPrimary: EnvironmentWorkspace = {
      environmentId: LOCAL_ENV,
      id: primaryId,
      projectId: projId,
      kind: "primary",
      title: "浏览器专项",
      hasCustomTitle: true,
      worktreePath: null,
      branch: "feat/agent-browser-device-control",
      pinnedAt: null,
      archivedAt: null,
      createdAt: "2026-12-20T08:00:00.000Z",
      updatedAt: "2026-12-28T09:05:00.000Z",
    };
    const groupedRenamed = groupProjectThreadsByWorkspace([activeThread], {
      projectDisplayName: "Prismux",
      activeThreadKey: null,
      persistedWorkspaces: [renamedPrimary],
      environmentId: LOCAL_ENV,
      projectId: projId,
    });
    expect(groupedRenamed).toHaveLength(1);
    expect(groupedRenamed[0]!.isPrimary).toBe(true);
    expect(groupedRenamed[0]!.hasCustomTitle).toBe(true);
    expect(groupedRenamed[0]!.title).toBe("浏览器专项");
    expect(groupedRenamed[0]!.branch).toBe("feat/agent-browser-device-control");

    // 2. Switching the primary workspace branch later (newer workspace.updatedAt) updates branch subtitle
    //    without overwriting the custom title or regressing to stale thread branch.
    const switchedPrimary: EnvironmentWorkspace = {
      ...renamedPrimary,
      branch: "main",
      updatedAt: "2026-12-28T09:15:00.000Z",
    };
    const groupedAfterSwitch = groupProjectThreadsByWorkspace([activeThread], {
      projectDisplayName: "Prismux",
      activeThreadKey: null,
      persistedWorkspaces: [switchedPrimary],
      environmentId: LOCAL_ENV,
      projectId: projId,
    });
    expect(groupedAfterSwitch[0]!.hasCustomTitle).toBe(true);
    expect(groupedAfterSwitch[0]!.title).toBe("浏览器专项");
    expect(groupedAfterSwitch[0]!.branch).toBe("main");

    // 3. Explicit custom title equal to default badge text ("主工作区") is preserved verbatim, not replaced by projectName.
    const groupedCustomDefaultWord = groupProjectThreadsByWorkspace([activeThread], {
      projectDisplayName: "Prismux",
      activeThreadKey: null,
      persistedWorkspaces: [{ ...renamedPrimary, title: "主工作区", hasCustomTitle: true }],
      environmentId: LOCAL_ENV,
      projectId: projId,
    });
    expect(groupedCustomDefaultWord[0]!.hasCustomTitle).toBe(true);
    expect(groupedCustomDefaultWord[0]!.title).toBe("主工作区");

    // 4. Legacy persisted primary workspace without hasCustomTitle field still detects a custom name distinct from projectDisplayName.
    const legacyCustomPrimary: EnvironmentWorkspace = {
      environmentId: LOCAL_ENV,
      id: primaryId,
      projectId: projId,
      kind: "primary",
      title: "核心主线",
      worktreePath: null,
      branch: "feat/agent-browser-device-control",
      pinnedAt: null,
      archivedAt: null,
      createdAt: "2026-12-20T08:00:00.000Z",
      updatedAt: "2026-12-28T09:05:00.000Z",
    };
    const groupedLegacyCustom = groupProjectThreadsByWorkspace([activeThread], {
      projectDisplayName: "Prismux",
      activeThreadKey: null,
      persistedWorkspaces: [legacyCustomPrimary],
      environmentId: LOCAL_ENV,
      projectId: projId,
    });
    expect(groupedLegacyCustom[0]!.hasCustomTitle).toBe(true);
    expect(groupedLegacyCustom[0]!.title).toBe("核心主线");

    // 5. Un-renamed primary workspace (hasCustomTitle: false) stays in default branch-first mode.
    const defaultPrimary: EnvironmentWorkspace = {
      ...renamedPrimary,
      title: "Prismux",
      hasCustomTitle: false,
    };
    const groupedDefault = groupProjectThreadsByWorkspace([activeThread], {
      projectDisplayName: "Prismux",
      activeThreadKey: null,
      persistedWorkspaces: [defaultPrimary],
      environmentId: LOCAL_ENV,
      projectId: projId,
    });
    expect(groupedDefault[0]!.hasCustomTitle).toBe(false);
    expect(groupedDefault[0]!.title).toBe("Prismux");

    // 6. SidebarWorkspaceCard renders custom primary title prominently alongside secondary branch & primary pill.
    const customPrimaryHtml = wrap(
      <ul>
        <SidebarWorkspaceCard
          workspace={groupedRenamed[0]!}
          onActivateWorkspace={vi.fn()}
          onNewSession={vi.fn()}
        >
          <li>child</li>
        </SidebarWorkspaceCard>
      </ul>,
      "zh",
    );
    expect(customPrimaryHtml).toContain('data-testid="sidebar-workspace-title"');
    expect(customPrimaryHtml).toContain(">浏览器专项<");
    expect(customPrimaryHtml).toContain('data-testid="sidebar-workspace-branch"');
    expect(customPrimaryHtml).toContain(">feat/agent-browser-device-control<");
    expect(customPrimaryHtml).toContain('data-testid="sidebar-workspace-primary-pill"');
    expect(customPrimaryHtml).toContain(">主工作区<");
    // Title must appear BEFORE branch subtitle in DOM order.
    expect(customPrimaryHtml.indexOf('data-testid="sidebar-workspace-title"')).toBeLessThan(
      customPrimaryHtml.indexOf('data-testid="sidebar-workspace-branch"'),
    );
    expect(customPrimaryHtml).toContain("在「浏览器专项」中新建会话");

    // 7. Custom title matching primary badge ("主工作区") avoids rendering a redundant duplicate pill.
    const customBadgeTitleHtml = wrap(
      <ul>
        <SidebarWorkspaceCard workspace={groupedCustomDefaultWord[0]!}>
          <li>child</li>
        </SidebarWorkspaceCard>
      </ul>,
      "zh",
    );
    expect(customBadgeTitleHtml).toContain('data-testid="sidebar-workspace-title"');
    expect(customBadgeTitleHtml).toContain(">主工作区<");
    expect(customBadgeTitleHtml).toContain('data-testid="sidebar-workspace-branch"');
    expect(customBadgeTitleHtml).not.toContain('data-testid="sidebar-workspace-primary-pill"');

    // 8. Custom title equal to current branch name ("main") avoids duplicating the branch subtitle.
    const customSameAsBranchHtml = wrap(
      <ul>
        <SidebarWorkspaceCard
          workspace={{
            ...groupedAfterSwitch[0]!,
            title: "main",
            branch: "main",
            hasCustomTitle: true,
          }}
        >
          <li>child</li>
        </SidebarWorkspaceCard>
      </ul>,
      "zh",
    );
    expect(customSameAsBranchHtml).toContain('data-testid="sidebar-workspace-title"');
    expect(customSameAsBranchHtml).toContain(">main<");
    expect(customSameAsBranchHtml).not.toContain('data-testid="sidebar-workspace-branch"');
    expect(customSameAsBranchHtml).toContain('data-testid="sidebar-workspace-primary-pill"');
  });
});
