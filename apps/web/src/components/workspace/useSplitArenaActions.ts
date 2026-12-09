import { scopeProjectRef } from "@prismux/client-runtime/environment";
import { thrownErrorMessage } from "@prismux/client-runtime/errors";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@prismux/client-runtime/state/runtime";
import { primaryWorkspaceId, type WorkspaceId } from "@prismux/core-contracts";
import { createModelSelection } from "@prismux/core-shared/model";
import { msg } from "gt-react";
import { useState } from "react";
import { m } from "~/i18n/messages";
import { newMessageId } from "~/lib/utils";
import {
  extractSubscriptionOrchestrationBlockedError,
  PRISMUX_SUBSCRIPTION_BLOCKED_EVENT,
} from "~/prismux/SubscriptionOrchestrationBlockedDialog";
import { readProjectWorkspaces, readThreadShell } from "~/state/entities";
import { projectEnvironment } from "~/state/projects";
import { threadEnvironment } from "~/state/threads";
import { useAtomCommand } from "~/state/use-atom-command";
import { useOrchestrationCommand } from "~/state/use-orchestration-command";
import { vcsEnvironment } from "~/state/vcs";
import { toastManager } from "../ui/toast";
import {
  arenaThreadKey,
  formatArenaBranchSuffix,
  getArenaCompetitors,
  useSplitArenaStore,
  type ArenaCompetitorState,
  type SplitArenaSession,
} from "./splitArenaStore";
import { useWorkspaceTabsStore } from "./workspaceTabsStore";

function normalizeWorktreePathKey(path: string | null | undefined): string | null {
  const trimmed = path?.trim();
  if (!trimmed) return null;
  return trimmed.replaceAll("\\", "/").replace(/\/+$/, "").toLowerCase();
}

export function resolveArenaCompetitorWorkspaceId(
  arena: SplitArenaSession,
  liveWorkspaceId: WorkspaceId | null,
  liveWorktreePath: string | null,
  liveBranch: string | null,
): WorkspaceId | null {
  const primaryId = primaryWorkspaceId(arena.projectId);
  if (liveWorkspaceId && liveWorkspaceId !== primaryId) {
    return liveWorkspaceId;
  }
  const workspaces = readProjectWorkspaces(scopeProjectRef(arena.environmentId, arena.projectId));
  const normalizedTargetPath = normalizeWorktreePathKey(liveWorktreePath);
  if (normalizedTargetPath) {
    const matchedByPath = workspaces.find(
      (ws) =>
        ws.kind !== "primary" &&
        ws.id !== primaryId &&
        normalizeWorktreePathKey(ws.worktreePath) === normalizedTargetPath,
    );
    if (matchedByPath) return matchedByPath.id;
  }
  const trimmedBranch = liveBranch?.trim();
  if (trimmedBranch) {
    const matchedByBranch = workspaces.find(
      (ws) => ws.kind !== "primary" && ws.id !== primaryId && ws.branch === trimmedBranch,
    );
    if (matchedByBranch) return matchedByBranch.id;
  }
  return null;
}

export function closeCompetitorTabs(competitor: ArenaCompetitorState): void {
  const store = useWorkspaceTabsStore.getState();
  const { panes, tabs } = store;
  for (const pane of Object.values(panes)) {
    for (const tabId of pane.tabIds) {
      const tab = tabs[tabId];
      if (
        tab?.kind === "thread" &&
        tab.environmentId === competitor.threadRef.environmentId &&
        tab.threadId === competitor.threadRef.threadId
      ) {
        store.closeTab(tabId, pane.id);
      }
    }
  }
}

export interface ArenaCompetitorLiveSnapshot {
  readonly workspaceId: WorkspaceId | null;
  readonly worktreePath: string | null;
  readonly branch: string;
}

function resolveLiveSnapshot(
  competitor: ArenaCompetitorState,
  override?: ArenaCompetitorLiveSnapshot,
): ArenaCompetitorLiveSnapshot {
  if (override) return override;
  const shell = readThreadShell(competitor.threadRef);
  return {
    workspaceId: shell?.workspaceId ?? null,
    worktreePath: shell?.worktreePath ?? competitor.worktreePath,
    branch: shell?.branch ?? competitor.branch,
  };
}

/**
 * Shared Split Arena resolution hook used by both the bottom Arena control bar and
 * the per-pane Composer top-tray "Adopt this branch" action.
 */
export function useSplitArenaActions() {
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const dismissArena = useSplitArenaStore((state) => state.dismissArena);

  const mergeWorktreeBranch = useAtomCommand(vcsEnvironment.mergeWorktreeBranch, {
    reportFailure: false,
  });
  const deleteWorkspace = useAtomCommand(projectEnvironment.deleteWorkspace, {
    reportFailure: false,
  });
  const removeWorktree = useAtomCommand(vcsEnvironment.removeWorktree, {
    reportFailure: false,
  });
  const deleteThread = useAtomCommand(threadEnvironment.delete, {
    reportFailure: false,
  });
  const startThreadTurn = useOrchestrationCommand(threadEnvironment.startTurn, {
    reportFailure: false,
  });

  const cleanupCompetitor = async (
    arena: SplitArenaSession,
    competitor: ArenaCompetitorState,
    live: ArenaCompetitorLiveSnapshot,
  ) => {
    const targetWorkspaceId = resolveArenaCompetitorWorkspaceId(
      arena,
      live.workspaceId,
      live.worktreePath,
      live.branch,
    );
    let workspaceDeleted = false;
    if (targetWorkspaceId !== null) {
      const deleted = await deleteWorkspace({
        environmentId: arena.environmentId,
        input: {
          workspaceId: targetWorkspaceId,
          removeWorktree: true,
          force: true,
        },
      });
      workspaceDeleted = deleted._tag === "Success";
    }
    if (!workspaceDeleted) {
      if (live.worktreePath) {
        await removeWorktree({
          environmentId: arena.environmentId,
          input: { cwd: arena.projectCwd, path: live.worktreePath, force: true },
        });
      }
      await deleteThread({
        environmentId: competitor.threadRef.environmentId,
        input: { threadId: competitor.threadRef.threadId },
      });
    }
    closeCompetitorTabs(competitor);
  };

  const adoptCompetitor = async (
    arena: SplitArenaSession,
    winner: ArenaCompetitorState,
    liveOverridesByKey?: ReadonlyMap<string, ArenaCompetitorLiveSnapshot>,
  ): Promise<boolean> => {
    if (busyKey !== null) return false;
    const winnerKey = arenaThreadKey(winner.threadRef);
    const competitors = getArenaCompetitors(arena);
    const winnerLive = resolveLiveSnapshot(winner, liveOverridesByKey?.get(winnerKey));
    const losers = competitors.filter((item) => arenaThreadKey(item.threadRef) !== winnerKey);

    setBusyKey(`adopt:${winnerKey}`);
    return await Promise.resolve()
      .then(async (): Promise<boolean> => {
        const result = await mergeWorktreeBranch({
          environmentId: arena.environmentId,
          input: {
            cwd: arena.projectCwd,
            ...(winnerLive.worktreePath ? { sourceWorktreePath: winnerLive.worktreePath } : {}),
            sourceBranch: winnerLive.branch,
            targetBranch: arena.baseBranch,
            autoCommitSource: true,
          },
        });
        if (result._tag === "Failure") {
          if (!isAtomCommandInterrupted(result)) {
            const error = squashAtomCommandFailure(result);
            toastManager.add({
              type: "error",
              title: m(msg("Could not merge winning Arena branch")),
              description: thrownErrorMessage(error, m) ?? m(msg("Git merge failed")),
            });
          }
          return false;
        }

        // Clean up all N-1 eliminated competitors (workspace, worktree, thread & tabs).
        await Promise.all(
          losers.map((loser) => {
            const loserKey = arenaThreadKey(loser.threadRef);
            const loserLive = resolveLiveSnapshot(loser, liveOverridesByKey?.get(loserKey));
            return cleanupCompetitor(arena, loser, loserLive);
          }),
        );

        const tabsStore = useWorkspaceTabsStore.getState();
        const winnerPaneId = winner.paneId;
        for (const loser of losers) {
          if (loser.paneId !== winnerPaneId) {
            tabsStore.closePane(loser.paneId);
          }
        }
        dismissArena(arena.id);

        toastManager.add({
          type: "success",
          title: m(
            msg("Adopted {model} into {branch}", {
              model: formatArenaBranchSuffix(winnerLive.branch),
              branch: result.value.targetBranch,
            }),
          ),
          description: result.value.alreadyUpToDate
            ? m(msg("Branch was already up to date. Eliminated worktrees cleaned up."))
            : m(
                msg("Merged commit {sha}. Eliminated worktrees cleaned up.", {
                  sha: result.value.mergedCommitSha.slice(0, 7),
                }),
              ),
        });
        return true;
      })
      .finally(() => {
        setBusyKey(null);
      });
  };

  const discardAllCompetitors = async (
    arena: SplitArenaSession,
    liveOverridesByKey?: ReadonlyMap<string, ArenaCompetitorLiveSnapshot>,
  ): Promise<void> => {
    if (busyKey !== null) return;
    const competitors = getArenaCompetitors(arena);
    setBusyKey("cleanup");
    await Promise.resolve()
      .then(async () => {
        await Promise.all(
          competitors.map((competitor) => {
            const key = arenaThreadKey(competitor.threadRef);
            const live = resolveLiveSnapshot(competitor, liveOverridesByKey?.get(key));
            return cleanupCompetitor(arena, competitor, live);
          }),
        );

        const tabsStore = useWorkspaceTabsStore.getState();
        const keepPaneId = tabsStore.primaryPaneId;
        for (const competitor of competitors) {
          if (competitor.paneId !== keepPaneId) {
            tabsStore.closePane(competitor.paneId);
          }
        }
        dismissArena(arena.id);
        toastManager.add({
          type: "info",
          title: m(msg("Split Arena discarded")),
          description: m(msg("All temporary arena worktrees were removed.")),
        });
      })
      .finally(() => {
        setBusyKey(null);
      });
  };

  const continueArenaRound = async (arena: SplitArenaSession, prompt: string): Promise<boolean> => {
    const trimmedPrompt = prompt.trim();
    if (trimmedPrompt.length === 0 || busyKey !== null) return false;
    const competitors = getArenaCompetitors(arena);
    if (competitors.length === 0) return false;

    setBusyKey("continue");
    return await Promise.resolve()
      .then(async (): Promise<boolean> => {
        const nowIso = new Date().toISOString();
        const results = await Promise.all(
          competitors.map((competitor) => {
            const shell = readThreadShell(competitor.threadRef);
            const modelSelection =
              shell?.modelSelection ??
              createModelSelection(competitor.instanceId, competitor.model);
            return startThreadTurn({
              environmentId: competitor.threadRef.environmentId,
              input: {
                threadId: competitor.threadRef.threadId,
                message: {
                  messageId: newMessageId(),
                  role: "user",
                  text: trimmedPrompt,
                  attachments: [],
                },
                modelSelection,
                runtimeMode: shell?.runtimeMode ?? "approval-required",
                interactionMode: shell?.interactionMode ?? "default",
                createdAt: nowIso,
              },
            });
          }),
        );

        let failedCount = 0;
        for (let i = 0; i < results.length; i += 1) {
          const result = results[i]!;
          const competitor = competitors[i]!;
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
            title: m(msg("Failed to send follow-up prompt to Arena competitor")),
            description: `${competitor.displayName}: ${thrownErrorMessage(error, m) ?? m(msg("Unknown error"))}`,
          });
        }

        const succeededCount = competitors.length - failedCount;
        if (succeededCount <= 0) {
          return false;
        }

        toastManager.add({
          type: "success",
          title: m(msg("Sent follow-up prompt to {count} competitors", { count: succeededCount })),
        });
        return true;
      })
      .finally(() => {
        setBusyKey(null);
      });
  };

  return {
    busyKey,
    adoptCompetitor,
    discardAllCompetitors,
    continueArenaRound,
  };
}
