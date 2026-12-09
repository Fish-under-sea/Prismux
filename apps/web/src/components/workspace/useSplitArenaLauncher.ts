import { scopeThreadRef } from "@prismux/client-runtime/environment";
import { thrownErrorMessage } from "@prismux/client-runtime/errors";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@prismux/client-runtime/state/runtime";
import type {
  EnvironmentId,
  ProjectId,
  RuntimeMode,
  ScopedThreadRef,
} from "@prismux/core-contracts";
import { createModelSelection } from "@prismux/core-shared/model";
import { useNavigate } from "@tanstack/react-router";
import { msg } from "gt-react";
import { useState } from "react";
import { m } from "~/i18n/messages";
import { newMessageId, newThreadId } from "~/lib/utils";
import {
  extractSubscriptionOrchestrationBlockedError,
  PRISMUX_SUBSCRIPTION_BLOCKED_EVENT,
} from "~/prismux/SubscriptionOrchestrationBlockedDialog";
import { useRightPanelStore } from "~/rightPanelStore";
import { threadEnvironment } from "~/state/threads";
import { useOrchestrationCommand } from "~/state/use-orchestration-command";
import { buildThreadRouteParams } from "~/threadRoutes";
import { toastManager } from "../ui/toast";
import {
  deriveArenaBranches,
  getArenaSlotLabel,
  SPLIT_ARENA_MAX_COMPETITORS,
  SPLIT_ARENA_MIN_COMPETITORS,
  useSplitArenaStore,
  type ArenaCompetitorState,
  type ArenaModelChoice,
  type ArenaSlotLabel,
  type SplitArenaSession,
} from "./splitArenaStore";
import {
  useWorkspaceTabsStore,
  type OpenWorkspaceTabInput,
  type WorkspaceSplitLayoutNode,
} from "./workspaceTabsStore";

export interface LaunchSplitArenaInput {
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId;
  readonly projectCwd: string;
  readonly baseBranch: string;
  readonly runtimeMode: RuntimeMode;
  readonly prompt: string;
  readonly branchToken?: string | undefined;
  readonly competitors: ReadonlyArray<ArenaModelChoice>;
}

function summarizeArenaTitle(
  prompt: string,
  modelLabel: string,
  slotLabel: ArenaSlotLabel,
): string {
  const clean = prompt.replace(/\s+/g, " ").trim();
  const excerpt = clean.length > 26 ? `${clean.slice(0, 25)}…` : clean || "Arena";
  return `[${slotLabel} · ${modelLabel}] ${excerpt}`;
}

function findDirectParentSplitId(
  node: WorkspaceSplitLayoutNode,
  targetPaneId: string,
): string | null {
  if (node.type === "leaf") return null;
  if (
    (node.first.type === "leaf" && node.first.paneId === targetPaneId) ||
    (node.second.type === "leaf" && node.second.paneId === targetPaneId)
  ) {
    return node.id;
  }
  return (
    findDirectParentSplitId(node.first, targetPaneId) ??
    findDirectParentSplitId(node.second, targetPaneId)
  );
}

/**
 * Arranges 2–4 Arena competitor tabs into clean symmetrical split regions:
 * - 2 competitors: 1×2 side-by-side (`A | B`)
 * - 3 competitors: 1×3 balanced columns (`A | B | C`, ratio 1/3 + 1/2)
 * - 4 competitors: exact 2×2 four-quadrant grid (`[A | B]` over `[C | D]`)
 */
export function arrangeArenaSplitPanes(
  tabInputs: ReadonlyArray<OpenWorkspaceTabInput>,
): ReadonlyArray<string> {
  const tabsStore = useWorkspaceTabsStore.getState();
  const paneA = tabsStore.primaryPaneId;
  if (tabInputs.length === 0) return [];

  tabsStore.openTab(tabInputs[0]!, paneA);
  if (tabInputs.length === 1) return [paneA];

  const paneB = tabsStore.splitPane(paneA, "horizontal", tabInputs[1]!, "after") ?? paneA;

  if (tabInputs.length === 2) {
    return [paneA, paneB];
  }

  if (tabInputs.length === 3) {
    const outerSplitId = findDirectParentSplitId(useWorkspaceTabsStore.getState().layout, paneA);
    const paneC = tabsStore.splitPane(paneB, "horizontal", tabInputs[2]!, "after") ?? paneB;
    if (outerSplitId) {
      useWorkspaceTabsStore.getState().setSplitRatio(outerSplitId, 1 / 3);
    }
    return [paneA, paneB, paneC];
  }

  // 4 competitors -> exact 2×2 four-quadrant grid:
  // Top row: A (top-left) | B (top-right)
  // Bottom row: C (bottom-left) | D (bottom-right)
  const paneC = tabsStore.splitPane(paneA, "vertical", tabInputs[2]!, "after") ?? paneA;
  const paneD = tabsStore.splitPane(paneB, "vertical", tabInputs[3]!, "after") ?? paneB;
  return [paneA, paneB, paneC, paneD];
}

export function useSplitArenaLauncher() {
  const navigate = useNavigate();
  const [launching, setLaunching] = useState(false);
  const startThreadTurn = useOrchestrationCommand(threadEnvironment.startTurn, {
    reportFailure: false,
  });

  const launchArena = async (input: LaunchSplitArenaInput): Promise<SplitArenaSession | null> => {
    const trimmedPrompt = input.prompt.trim();
    const competitors = input.competitors.slice(0, SPLIT_ARENA_MAX_COMPETITORS);
    if (
      trimmedPrompt.length === 0 ||
      launching ||
      competitors.length < SPLIT_ARENA_MIN_COMPETITORS
    ) {
      return null;
    }

    setLaunching(true);
    return await Promise.resolve()
      .then(async (): Promise<SplitArenaSession | null> => {
        const nowIso = new Date().toISOString();
        const arenaId = `arena-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
        const branches = deriveArenaBranches(
          competitors.map((choice) => choice.modelDisplayName || choice.model),
          input.branchToken,
        );

        const prepared = competitors.map((choice, index) => {
          const slotLabel = getArenaSlotLabel(index);
          const threadId = newThreadId();
          const threadRef: ScopedThreadRef = scopeThreadRef(input.environmentId, threadId);
          const title = summarizeArenaTitle(trimmedPrompt, choice.displayName, slotLabel);
          const branch = branches[index] ?? `arena/model-${index + 1}`;
          const modelSelection = createModelSelection(choice.instanceId, choice.model);
          return {
            index,
            slotLabel,
            choice,
            threadId,
            threadRef,
            title,
            branch,
            modelSelection,
          };
        });

        // Launch all isolated worktree threads concurrently.
        const results = await Promise.all(
          prepared.map((item) =>
            startThreadTurn({
              environmentId: input.environmentId,
              input: {
                threadId: item.threadId,
                message: {
                  messageId: newMessageId(),
                  role: "user",
                  text: trimmedPrompt,
                  attachments: [],
                },
                modelSelection: item.modelSelection,
                titleSeed: item.title,
                runtimeMode: input.runtimeMode,
                interactionMode: "default",
                createdAt: nowIso,
                bootstrap: {
                  createThread: {
                    projectId: input.projectId,
                    workspaceId: null,
                    title: item.title,
                    modelSelection: item.modelSelection,
                    runtimeMode: input.runtimeMode,
                    interactionMode: "default",
                    branch: item.branch,
                    worktreePath: null,
                    createdAt: nowIso,
                  },
                  prepareWorktree: {
                    requireWorktree: true,
                    projectCwd: input.projectCwd,
                    baseBranch: input.baseBranch,
                    branch: item.branch,
                    startFromOrigin: false,
                  },
                  runSetupScript: true,
                },
              },
            }),
          ),
        );

        let failedCount = 0;
        for (let i = 0; i < results.length; i += 1) {
          const result = results[i]!;
          const competitor = prepared[i]!.choice;
          if (result._tag !== "Failure") continue;
          failedCount += 1;
          if (isAtomCommandInterrupted(result)) continue;
          const error = squashAtomCommandFailure(result);
          const blocked = extractSubscriptionOrchestrationBlockedError(
            error,
            competitor.driverKind,
          );
          if (blocked) {
            window.dispatchEvent(
              new CustomEvent(PRISMUX_SUBSCRIPTION_BLOCKED_EVENT, { detail: blocked }),
            );
            continue;
          }
          toastManager.add({
            type: "error",
            title: m(msg("Split Arena competitor failed to start")),
            description: `${competitor.displayName}: ${thrownErrorMessage(error, m) ?? m(msg("Unknown error"))}`,
          });
        }

        if (failedCount >= prepared.length) {
          return null;
        }

        const tabInputs: OpenWorkspaceTabInput[] = prepared.map((item) => ({
          kind: "thread",
          title: item.title,
          providerId: item.choice.driverKind,
          instanceId: item.choice.instanceId,
          model: item.choice.model,
          environmentId: item.threadRef.environmentId,
          threadId: item.threadRef.threadId,
        }));

        const paneIds = arrangeArenaSplitPanes(tabInputs);

        // Suppress auto-opening the floating Overview panel in Arena panes so all 2–4 panes stay uncluttered.
        const rightPanelStore = useRightPanelStore.getState();
        for (const paneId of paneIds) {
          rightPanelStore.setPaneOverviewOpen(paneId, false);
        }

        const competitorStates: ArenaCompetitorState[] = prepared.map((item, idx) => ({
          slotIndex: idx,
          slotLabel: item.slotLabel,
          side: idx === 0 ? "left" : idx === 1 ? "right" : undefined,
          paneId: paneIds[idx] ?? paneIds[0] ?? useWorkspaceTabsStore.getState().primaryPaneId,
          threadRef: item.threadRef,
          driverKind: item.choice.driverKind,
          instanceId: item.choice.instanceId,
          model: item.choice.model,
          displayName: item.choice.displayName,
          providerDisplayName: item.choice.providerDisplayName,
          accentColor: item.choice.accentColor,
          acpRegistryAgentId: item.choice.acpRegistryAgentId,
          acpRegistryIconUrl: item.choice.acpRegistryIconUrl,
          acpCommandPath: item.choice.acpCommandPath,
          branch: item.branch,
          worktreePath: null,
        }));

        const session: SplitArenaSession = {
          id: arenaId,
          environmentId: input.environmentId,
          projectId: input.projectId,
          projectCwd: input.projectCwd,
          baseBranch: input.baseBranch,
          promptPreview: trimmedPrompt.slice(0, 120),
          createdAt: nowIso,
          competitors: competitorStates,
        };

        useSplitArenaStore.getState().registerArena(session);

        const firstRef = prepared[0]?.threadRef;
        if (firstRef) {
          void navigate({
            to: "/$environmentId/$threadId",
            params: buildThreadRouteParams(firstRef),
          });
        }

        return session;
      })
      .finally(() => {
        setLaunching(false);
      });
  };

  return { launchArena, launching };
}
