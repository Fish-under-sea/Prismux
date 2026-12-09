import { useAtomValue } from "@effect/atom-react";
import { workspaceAreaProps } from "../lib/workspaceFocus";
import { RefreshIcon } from "~/components/ui/refresh-icon";
import { scopeProjectRef } from "@prismux/client-runtime/environment";
import { createFileRoute, redirect, useRouter } from "@tanstack/react-router";
import { T, useGT } from "gt-react";
import { useEffect, useEffectEvent, useRef, useState } from "react";

import { isElectron } from "../env";
import {
  readPocketDesktopOptOut,
  shouldAutoEnterPocketView,
} from "../components/pocket/pocketReview.logic";
import { NoProjectsHero } from "../components/NoProjectsHero";
import { sortScopedProjectsForSidebar } from "../components/Sidebar.logic";
import { isChiefWorkspaceProject } from "../components/sidebar/sidebarWorkspaceGrouping";
import { Button } from "../components/ui/button";
import { HostedEmptyState } from "../components/HostedEmptyState";
import { Empty, EmptyDescription, EmptyHeader, EmptyTitle } from "../components/ui/empty";
import { SidebarInset } from "../components/ui/sidebar";
import { WorkspacePageHeader } from "../components/WorkspacePageHeader";
import {
  markStartupPreservedToolTabId,
  resolveStartupWorkspaceRestorePlan,
} from "../components/workspace/startupTabRestore.logic";
import {
  getLiveComposerDraftStateLookup,
  useWorkspaceTabsStore,
} from "../components/workspace/workspaceTabsStore";
import { useNewThreadHandler } from "../hooks/useHandleNewThread";
import { useScratchProject } from "../hooks/useScratchProject";
import {
  readProject,
  readThreadShell,
  useAllEnvironmentShellsBootstrapped,
  useProjects,
  useVisibleThreadShells,
} from "../state/entities";
import { useEnvironments, usePrimaryEnvironmentId } from "../state/environments";
import { liveShellEnvironmentIdsAtom } from "../state/shell";
import { buildDraftThreadRouteParams, buildThreadRouteParams } from "../threadRoutes";

const MAX_AUTO_START_RETRIES = 2;

function ChatIndexRouteView() {
  const { authGateState } = Route.useRouteContext();
  const { environments, isReady } = useEnvironments();

  if (authGateState.status === "hosted-static") {
    if (!isReady) return null;
    if (environments.length === 0) return <HostedEmptyState />;
  }

  return <IndexDraftLanding />;
}

function IndexDraftLanding() {
  const projects = useProjects();
  const threads = useVisibleThreadShells();
  const bootstrapped = useAllEnvironmentShellsBootstrapped();
  const liveEnvironmentIds = useAtomValue(liveShellEnvironmentIdsAtom);
  const primaryEnvironmentId = usePrimaryEnvironmentId();
  const handleNewThread = useNewThreadHandler();
  const { scratchEnvironmentId, openScratchProject } = useScratchProject();
  const router = useRouter();
  const tabsLayout = useWorkspaceTabsStore((state) => state.layout);
  const tabsPanes = useWorkspaceTabsStore((state) => state.panes);
  const tabsMap = useWorkspaceTabsStore((state) => state.tabs);
  const tabsPrimaryPaneId = useWorkspaceTabsStore((state) => state.primaryPaneId);
  const tabsFocusedPaneId = useWorkspaceTabsStore((state) => state.focusedPaneId);
  // Read at effect time; this page can stay mounted while the router is already navigating away.
  const isStillOnIndex = useEffectEvent(() => router.state.location.pathname === "/");
  const openScratchForLanding = useEffectEvent((environmentId: NonNullable<typeof scratchEnvId>) =>
    openScratchProject(environmentId),
  );
  const restoredWorkspaceRef = useRef(false);
  const startedAttemptRef = useRef<number | null>(null);
  const startedScratchEnvRef = useRef<string | null>(null);
  const scratchInFlightRef = useRef(false);
  const [startState, setStartState] = useState({ failed: false, retryRequest: 0 });
  const [scratchFallbackToHero, setScratchFallbackToHero] = useState(false);

  const liveThreadKeys = new Set(threads.map((thread) => `${thread.environmentId}:${thread.id}`));
  const startupRestorePlan = resolveStartupWorkspaceRestorePlan({
    tabsState: {
      layout: tabsLayout,
      panes: tabsPanes,
      tabs: tabsMap,
      primaryPaneId: tabsPrimaryPaneId,
      focusedPaneId: tabsFocusedPaneId,
    },
    draftLookup: getLiveComposerDraftStateLookup(),
    liveThreadKeys,
    liveEnvironmentIds,
    allBootstrapped: bootstrapped,
    hasLiveThreadShell: (ref) => {
      const shell = readThreadShell(ref);
      return shell !== null && shell.deletedAt == null;
    },
  });
  const allowFreshLanding = startupRestorePlan.kind === "fresh-landing";

  // oxlint-disable-next-line prismux/no-unreasoned-state-sync -- restores unclosed historical workspace tabs on startup before falling back to a fresh new-session screen
  useEffect(() => {
    if (!isStillOnIndex()) return;
    if (
      startupRestorePlan.deadThreadTabIds.length > 0 ||
      startupRestorePlan.staleDraftTabIds.length > 0
    ) {
      const store = useWorkspaceTabsStore.getState();
      for (const tabId of [
        ...startupRestorePlan.deadThreadTabIds,
        ...startupRestorePlan.staleDraftTabIds,
      ]) {
        store.closeTab(tabId);
      }
    }
    if (
      restoredWorkspaceRef.current ||
      startupRestorePlan.kind === "wait" ||
      startupRestorePlan.kind === "fresh-landing"
    ) {
      return;
    }
    restoredWorkspaceRef.current = true;
    if (startupRestorePlan.kind === "restore-thread") {
      if (startupRestorePlan.promoteDraftId) {
        useWorkspaceTabsStore
          .getState()
          .promoteDraftTab(startupRestorePlan.promoteDraftId, startupRestorePlan.threadRef);
      }
      markStartupPreservedToolTabId(startupRestorePlan.preserveToolTabId ?? null);
      void router.navigate({
        to: "/$environmentId/$threadId",
        params: buildThreadRouteParams(startupRestorePlan.threadRef),
        replace: true,
      });
      return;
    }
    if (startupRestorePlan.kind === "restore-draft") {
      markStartupPreservedToolTabId(null);
      void router.navigate({
        to: "/draft/$draftId",
        params: buildDraftThreadRouteParams(startupRestorePlan.draftId),
        replace: true,
      });
    }
  }, [router, startupRestorePlan]);

  const mostRecentProject =
    sortScopedProjectsForSidebar(
      projects.filter((project) => project.archivedAt == null && !isChiefWorkspaceProject(project)),
      threads,
      "updated_at",
    )[0] ?? null;
  const scratchEnvId =
    allowFreshLanding && mostRecentProject === null && bootstrapped
      ? scratchEnvironmentId(primaryEnvironmentId)
      : null;
  const attempt = startState.retryRequest;

  // oxlint-disable-next-line prismux/no-unreasoned-state-sync -- opens an ephemeral new-session draft in the most recent project when no unclosed historical tabs exist
  useEffect(() => {
    // Starting a draft after the user has left or while historical tabs are restoring would hijack the screen.
    if (
      !allowFreshLanding ||
      mostRecentProject === null ||
      scratchInFlightRef.current ||
      startedAttemptRef.current === attempt ||
      !isStillOnIndex()
    ) {
      return;
    }
    const projectRef = scopeProjectRef(mostRecentProject.environmentId, mostRecentProject.id);
    if (readProject(projectRef) === null) {
      return;
    }
    startedAttemptRef.current = attempt;
    void handleNewThread(projectRef, { replace: true, ephemeral: true })
      .then((opened) => {
        if (opened === null && isStillOnIndex()) {
          setStartState((state) =>
            state.retryRequest < MAX_AUTO_START_RETRIES
              ? { ...state, retryRequest: state.retryRequest + 1 }
              : { ...state, failed: true },
          );
        }
      })
      .catch(() => {
        if (isStillOnIndex()) {
          setStartState((state) => ({ ...state, failed: true }));
        }
      });
  }, [allowFreshLanding, attempt, handleNewThread, mostRecentProject]);

  // oxlint-disable-next-line prismux/no-unreasoned-state-sync -- opens an ephemeral no-project (scratch) new-session view when no workspace projects or historical tabs exist yet
  useEffect(() => {
    if (
      !allowFreshLanding ||
      mostRecentProject !== null ||
      !bootstrapped ||
      scratchEnvId === null ||
      scratchFallbackToHero ||
      startedScratchEnvRef.current === scratchEnvId ||
      !isStillOnIndex()
    ) {
      return;
    }
    startedScratchEnvRef.current = scratchEnvId;
    scratchInFlightRef.current = true;
    void openScratchForLanding(scratchEnvId)
      .then(async (scratchProject) => {
        if (!isStillOnIndex()) return;
        if (!scratchProject) {
          setScratchFallbackToHero(true);
          return;
        }
        const opened = await handleNewThread(
          scopeProjectRef(scratchProject.environmentId, scratchProject.id),
          {
            replace: true,
            envMode: "local",
            ephemeral: true,
          },
        );
        if (opened === null && isStillOnIndex()) {
          setScratchFallbackToHero(true);
        }
      })
      .catch(() => {
        if (isStillOnIndex()) {
          setScratchFallbackToHero(true);
        }
      })
      .finally(() => {
        scratchInFlightRef.current = false;
      });
  }, [
    allowFreshLanding,
    bootstrapped,
    handleNewThread,
    mostRecentProject,
    scratchEnvId,
    scratchFallbackToHero,
  ]);

  if (!allowFreshLanding) {
    return null;
  }
  if (mostRecentProject !== null) {
    return startState.failed ? (
      <DraftStartError
        onRetry={() => {
          startedAttemptRef.current = null;
          setStartState((state) => ({
            failed: false,
            retryRequest: state.retryRequest + 1,
          }));
        }}
      />
    ) : null;
  }
  if (!bootstrapped) {
    return null;
  }
  if (scratchEnvId !== null && !scratchFallbackToHero) {
    return null;
  }
  // Fall back to NoProjectsHero only when no connected environment can open a scratch session.
  return <NoProjectsHero />;
}

function DraftStartError({ onRetry }: { readonly onRetry: () => void }) {
  const gt = useGT();
  const contentArea = workspaceAreaProps("home", 1, gt("Home", { $context: "the home screen" }));
  return (
    <SidebarInset
      {...contentArea}
      role="main"
      className="h-dvh min-h-0 overflow-hidden overscroll-y-none"
    >
      {isElectron ? <WorkspacePageHeader electron /> : null}
      <Empty className="flex-1">
        <EmptyHeader className="max-w-md">
          <EmptyTitle>
            <T>Couldn’t start a new thread</T>
          </EmptyTitle>
          <EmptyDescription>
            <T>The project is still available. Try opening the draft again.</T>
          </EmptyDescription>
          <div className="mt-5 flex justify-center">
            <Button size="sm" onClick={onRetry}>
              <RefreshIcon size="md" />
              <T>Try again</T>
            </Button>
          </div>
        </EmptyHeader>
      </Empty>
    </SidebarInset>
  );
}

export const Route = createFileRoute("/_chat/")({
  beforeLoad: () => {
    if (
      shouldAutoEnterPocketView({
        isElectronApp: isElectron,
        viewportWidth: typeof window !== "undefined" ? window.innerWidth : 1280,
        desktopOptOut: readPocketDesktopOptOut(),
      })
    ) {
      throw redirect({ to: "/pocket", replace: true });
    }
  },
  component: ChatIndexRouteView,
});
