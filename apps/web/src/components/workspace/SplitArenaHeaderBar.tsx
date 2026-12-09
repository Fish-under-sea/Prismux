import { useAtomValue } from "@effect/atom-react";
import { scopeProjectRef } from "@prismux/client-runtime/environment";
import { thrownErrorMessage } from "@prismux/client-runtime/errors";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@prismux/client-runtime/state/runtime";
import { primaryWorkspaceId, type WorkspaceId } from "@prismux/core-contracts";
import { AsyncResult } from "effect/reactivity";
import { msg, useGT } from "gt-react";
import { CheckIcon, GitBranchIcon, Loader2Icon, SwordsIcon, Trash2Icon, XIcon } from "lucide-react";
import { memo, useState } from "react";
import { m } from "~/i18n/messages";
import { ProviderInstanceIcon } from "../chat/ProviderInstanceIcon";
import { readProjectWorkspaces, useQuietThreadShell } from "~/state/entities";
import { projectEnvironment } from "~/state/projects";
import { threadEnvironment } from "~/state/threads";
import { useAtomCommand } from "~/state/use-atom-command";
import { vcsEnvironment } from "~/state/vcs";
import { toastManager } from "../ui/toast";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";
import {
  findActiveArenaForOpenThreads,
  useSplitArenaStore,
  type ArenaCompetitorState,
  type SplitArenaSession,
} from "./splitArenaStore";
import { listLeafPaneIds, useWorkspaceTabsStore } from "./workspaceTabsStore";

function normalizeWorktreePathKey(path: string | null | undefined): string | null {
  const trimmed = path?.trim();
  if (!trimmed) return null;
  return trimmed.replaceAll("\\", "/").replace(/\/+$/, "").toLowerCase();
}

function resolveArenaCompetitorWorkspaceId(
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

function closeCompetitorTabs(competitor: ArenaCompetitorState): void {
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

function useCompetitorLiveStatus(
  environmentId: SplitArenaSession["environmentId"],
  competitor: ArenaCompetitorState,
) {
  const shell = useQuietThreadShell(competitor.threadRef);
  const worktreePath = shell?.worktreePath ?? competitor.worktreePath;
  const branch = shell?.branch ?? competitor.branch;
  const workspaceId = shell?.workspaceId ?? null;
  const isRunning =
    shell?.runtime?.activeRunId !== null && shell?.runtime?.activeRunId !== undefined;
  const statusResult = useAtomValue(
    worktreePath
      ? vcsEnvironment.status({ environmentId, input: { cwd: worktreePath } })
      : vcsEnvironment.status({ environmentId, input: { cwd: "" } }),
  );
  const gitStatus = worktreePath ? AsyncResult.getOrElse(statusResult, () => null) : null;
  const insertions = gitStatus?.workingTree.insertions ?? 0;
  const deletions = gitStatus?.workingTree.deletions ?? 0;
  const fileCount = gitStatus?.workingTree.files.length ?? 0;
  return {
    workspaceId,
    worktreePath,
    branch,
    isRunning,
    insertions,
    deletions,
    fileCount,
  };
}

export const SplitArenaHeaderBar = memo(function SplitArenaHeaderBar() {
  const gt = useGT();
  const sessionsById = useSplitArenaStore((state) => state.sessionsById);
  const dismissArena = useSplitArenaStore((state) => state.dismissArena);
  const layout = useWorkspaceTabsStore((state) => state.layout);
  const panes = useWorkspaceTabsStore((state) => state.panes);
  const tabs = useWorkspaceTabsStore((state) => state.tabs);
  const closePane = useWorkspaceTabsStore((state) => state.closePane);

  const leafPaneIds = listLeafPaneIds(layout);
  let activeArena: SplitArenaSession | null = null;
  if (leafPaneIds.length >= 2) {
    const openThreadKeys = new Set<string>();
    for (const paneId of leafPaneIds) {
      const pane = panes[paneId];
      if (!pane) continue;
      for (const tabId of pane.tabIds) {
        const tab = tabs[tabId];
        if (tab?.kind === "thread" && tab.environmentId && tab.threadId) {
          openThreadKeys.add(`${tab.environmentId}:${tab.threadId}`);
        }
      }
    }
    activeArena = findActiveArenaForOpenThreads(sessionsById, openThreadKeys);
  }

  if (!activeArena) return null;

  return (
    <SplitArenaHeaderBarInner
      arena={activeArena}
      onDismiss={() => dismissArena(activeArena.id)}
      onClosePane={(paneId) => closePane(paneId)}
      gt={gt}
    />
  );
});

function SplitArenaHeaderBarInner({
  arena,
  onDismiss,
  onClosePane,
  gt,
}: {
  readonly arena: SplitArenaSession;
  readonly onDismiss: () => void;
  readonly onClosePane: (paneId: string) => void;
  readonly gt: ReturnType<typeof useGT>;
}) {
  const leftLive = useCompetitorLiveStatus(arena.environmentId, arena.left);
  const rightLive = useCompetitorLiveStatus(arena.environmentId, arena.right);

  const [busyAction, setBusyAction] = useState<"adopt-left" | "adopt-right" | "cleanup" | null>(
    null,
  );
  const [confirmCleanupAll, setConfirmCleanupAll] = useState(false);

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

  const cleanupCompetitor = async (
    competitor: ArenaCompetitorState,
    live: {
      readonly workspaceId: WorkspaceId | null;
      readonly worktreePath: string | null;
      readonly branch: string | null;
    },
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

  const handleAdopt = async (winnerSide: "left" | "right") => {
    if (busyAction !== null) return;
    const winner = winnerSide === "left" ? arena.left : arena.right;
    const winnerLive = winnerSide === "left" ? leftLive : rightLive;
    const loser = winnerSide === "left" ? arena.right : arena.left;
    const loserLive = winnerSide === "left" ? rightLive : leftLive;

    setBusyAction(winnerSide === "left" ? "adopt-left" : "adopt-right");
    await Promise.resolve()
      .then(async () => {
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
          return;
        }

        // Clean up the eliminated competitor workspace, worktree, thread & split pane.
        await cleanupCompetitor(loser, loserLive);
        onClosePane(loser.paneId);
        onDismiss();

        toastManager.add({
          type: "success",
          title: m(
            msg("Adopted {model} into {branch}", {
              model: winner.displayName,
              branch: result.value.targetBranch,
            }),
          ),
          description: result.value.alreadyUpToDate
            ? m(msg("Branch was already up to date. Eliminated worktree cleaned up."))
            : m(
                msg("Merged commit {sha}. Eliminated worktree cleaned up.", {
                  sha: result.value.mergedCommitSha.slice(0, 7),
                }),
              ),
        });
      })
      .finally(() => {
        setBusyAction(null);
      });
  };

  const handleCleanupBoth = async () => {
    if (busyAction !== null) return;
    setBusyAction("cleanup");
    await Promise.resolve()
      .then(async () => {
        await Promise.all([
          cleanupCompetitor(arena.left, leftLive),
          cleanupCompetitor(arena.right, rightLive),
        ]);
        onClosePane(arena.right.paneId);
        onDismiss();
        toastManager.add({
          type: "info",
          title: m(msg("Split Arena discarded")),
          description: m(msg("Both temporary arena worktrees were removed.")),
        });
      })
      .finally(() => {
        setBusyAction(null);
        setConfirmCleanupAll(false);
      });
  };

  return (
    <div
      data-split-arena-dock="1"
      data-pmx-glass-zone="shellFrame"
      className="shrink-0 bg-sidebar px-2 py-1.5 [[data-pmx-glass='1']_&]:bg-transparent"
    >
      <div
        data-split-arena-header="1"
        data-pmx-glass-zone="workPanels"
        className="flex min-h-9 items-center justify-between gap-3 rounded-[var(--pmx-inner-stage-radius,14px)] border border-border/75 bg-card/95 px-3 py-1.5 text-xs shadow-xs [[data-pmx-glass='1']_&]:surface-glass [[data-pmx-glass='1']_&]:border-[var(--pmx-glass-zone-work-panels-border,var(--pmx-glass-border,rgba(255,255,255,0.14)))] [[data-pmx-glass='1']_&]:shadow-glass-pop dark:[[data-pmx-glass='1']_&]:shadow-glass-pop-dark"
      >
        <div className="flex min-w-0 items-center gap-2">
          <span className="inline-flex shrink-0 items-center gap-1 rounded-full border border-primary/25 bg-primary/14 px-2 py-0.5 text-2xs font-semibold text-primary">
            <SwordsIcon className="size-3" />
            <span>{gt("Arena")}</span>
          </span>

          <div className="flex min-w-0 items-center gap-1.5 rounded-lg border border-border/55 bg-muted/35 px-2 py-0.5 [[data-pmx-glass='1']_&]:border-white/10 [[data-pmx-glass='1']_&]:bg-background/35">
            <ProviderInstanceIcon
              driverKind={arena.left.driverKind}
              displayName={arena.left.providerDisplayName ?? arena.left.displayName}
              instanceId={arena.left.instanceId}
              accentColor={arena.left.accentColor}
              acpRegistryAgentId={arena.left.acpRegistryAgentId}
              acpRegistryIconUrl={arena.left.acpRegistryIconUrl}
              acpCommandPath={arena.left.acpCommandPath}
              size="compact"
              className="size-3.5 shrink-0"
              iconClassName="size-3.5"
            />
            <span className="max-w-52 truncate font-medium text-foreground">
              {arena.left.displayName}
            </span>
            {leftLive.isRunning ? (
              <Loader2Icon className="size-3 shrink-0 animate-spin text-primary" />
            ) : (
              <CheckIcon className="size-3 shrink-0 text-diff-addition" />
            )}
            {leftLive.fileCount > 0 ? (
              <span className="shrink-0 font-mono text-3xs text-muted-foreground tabular-nums">
                +{leftLive.insertions}/-{leftLive.deletions}
              </span>
            ) : null}
          </div>

          <span className="inline-flex size-5 shrink-0 items-center justify-center rounded-full border border-border/60 bg-muted/50 font-mono text-[10px] font-bold text-muted-foreground [[data-pmx-glass='1']_&]:border-white/12 [[data-pmx-glass='1']_&]:bg-background/40">
            VS
          </span>

          <div className="flex min-w-0 items-center gap-1.5 rounded-lg border border-border/55 bg-muted/35 px-2 py-0.5 [[data-pmx-glass='1']_&]:border-white/10 [[data-pmx-glass='1']_&]:bg-background/35">
            <ProviderInstanceIcon
              driverKind={arena.right.driverKind}
              displayName={arena.right.providerDisplayName ?? arena.right.displayName}
              instanceId={arena.right.instanceId}
              accentColor={arena.right.accentColor}
              acpRegistryAgentId={arena.right.acpRegistryAgentId}
              acpRegistryIconUrl={arena.right.acpRegistryIconUrl}
              acpCommandPath={arena.right.acpCommandPath}
              size="compact"
              className="size-3.5 shrink-0"
              iconClassName="size-3.5"
            />
            <span className="max-w-52 truncate font-medium text-foreground">
              {arena.right.displayName}
            </span>
            {rightLive.isRunning ? (
              <Loader2Icon className="size-3 shrink-0 animate-spin text-primary" />
            ) : (
              <CheckIcon className="size-3 shrink-0 text-diff-addition" />
            )}
            {rightLive.fileCount > 0 ? (
              <span className="shrink-0 font-mono text-3xs text-muted-foreground tabular-nums">
                +{rightLive.insertions}/-{rightLive.deletions}
              </span>
            ) : null}
          </div>
        </div>

        <div className="flex shrink-0 items-center gap-1.5">
          <Tooltip>
            <TooltipTrigger
              render={
                <button
                  type="button"
                  disabled={busyAction !== null}
                  onClick={() => void handleAdopt("left")}
                  className="motion-press inline-flex cursor-pointer items-center gap-1 rounded-lg border border-diff-addition/40 bg-diff-addition/14 px-2.5 py-1 text-2xs font-medium text-foreground hover:bg-diff-addition/22 active:scale-[0.96] disabled:cursor-not-allowed disabled:opacity-50"
                >
                  <GitBranchIcon className="size-3 text-diff-addition" />
                  <span>{busyAction === "adopt-left" ? gt("Merging...") : gt("Adopt Left")}</span>
                </button>
              }
            />
            <TooltipPopup side="top" sideOffset={6}>
              {gt("Merge Competitor A ({branch}) into {base}", {
                branch: leftLive.branch,
                base: arena.baseBranch,
              })}
            </TooltipPopup>
          </Tooltip>

          <Tooltip>
            <TooltipTrigger
              render={
                <button
                  type="button"
                  disabled={busyAction !== null}
                  onClick={() => void handleAdopt("right")}
                  className="motion-press inline-flex cursor-pointer items-center gap-1 rounded-lg border border-primary/40 bg-primary/14 px-2.5 py-1 text-2xs font-medium text-foreground hover:bg-primary/22 active:scale-[0.96] disabled:cursor-not-allowed disabled:opacity-50"
                >
                  <GitBranchIcon className="size-3 text-primary" />
                  <span>{busyAction === "adopt-right" ? gt("Merging...") : gt("Adopt Right")}</span>
                </button>
              }
            />
            <TooltipPopup side="top" sideOffset={6}>
              {gt("Merge Competitor B ({branch}) into {base}", {
                branch: rightLive.branch,
                base: arena.baseBranch,
              })}
            </TooltipPopup>
          </Tooltip>

          {confirmCleanupAll ? (
            <button
              type="button"
              disabled={busyAction !== null}
              onClick={() => void handleCleanupBoth()}
              className="motion-press inline-flex cursor-pointer items-center gap-1 rounded-lg border border-destructive/45 bg-destructive/15 px-2.5 py-1 text-2xs font-medium text-destructive hover:bg-destructive/25 active:scale-[0.96] disabled:cursor-not-allowed disabled:opacity-50"
            >
              <Trash2Icon className="size-3" />
              <span>
                {busyAction === "cleanup" ? gt("Cleaning...") : gt("Confirm Discard Both")}
              </span>
            </button>
          ) : (
            <Tooltip>
              <TooltipTrigger
                render={
                  <button
                    type="button"
                    disabled={busyAction !== null}
                    onClick={() => setConfirmCleanupAll(true)}
                    aria-label={gt("Discard both arena worktrees")}
                    className="motion-press inline-flex size-6.5 cursor-pointer items-center justify-center rounded-lg border border-border/70 bg-background/40 text-muted-foreground hover:bg-accent hover:text-foreground active:scale-[0.96] disabled:cursor-not-allowed disabled:opacity-50"
                  >
                    <Trash2Icon className="size-3" />
                  </button>
                }
              />
              <TooltipPopup side="top" sideOffset={6}>
                {gt("Discard both arena worktrees")}
              </TooltipPopup>
            </Tooltip>
          )}

          <Tooltip>
            <TooltipTrigger
              render={
                <button
                  type="button"
                  onClick={onDismiss}
                  aria-label={gt("Hide Split Arena bar")}
                  className="motion-press inline-flex size-6.5 cursor-pointer items-center justify-center rounded-lg text-muted-foreground hover:bg-accent hover:text-foreground active:scale-[0.96]"
                >
                  <XIcon className="size-3.5" />
                </button>
              }
            />
            <TooltipPopup side="top" sideOffset={6}>
              {gt("Hide Split Arena bar")}
            </TooltipPopup>
          </Tooltip>
        </div>
      </div>
    </div>
  );
}
