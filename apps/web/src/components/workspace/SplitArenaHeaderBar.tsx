import { useAtomValue } from "@effect/atom-react";
import { thrownErrorMessage } from "@prismux/client-runtime/errors";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@prismux/client-runtime/state/runtime";
import { AsyncResult } from "effect/reactivity";
import { msg, useGT } from "gt-react";
import { CheckIcon, GitBranchIcon, Loader2Icon, SwordsIcon, Trash2Icon, XIcon } from "lucide-react";
import { memo, useState } from "react";
import { m } from "~/i18n/messages";
import { ProviderInstanceIcon } from "../chat/ProviderInstanceIcon";
import { useQuietThreadShell } from "~/state/entities";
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

function useCompetitorLiveStatus(
  environmentId: SplitArenaSession["environmentId"],
  competitor: ArenaCompetitorState,
) {
  const shell = useQuietThreadShell(competitor.threadRef);
  const worktreePath = shell?.worktreePath ?? competitor.worktreePath;
  const branch = shell?.branch ?? competitor.branch;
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
  const removeWorktree = useAtomCommand(vcsEnvironment.removeWorktree, {
    reportFailure: false,
  });
  const deleteThread = useAtomCommand(threadEnvironment.delete, {
    reportFailure: false,
  });

  const cleanupCompetitor = async (
    competitor: ArenaCompetitorState,
    liveWorktreePath: string | null,
  ) => {
    if (liveWorktreePath) {
      await removeWorktree({
        environmentId: arena.environmentId,
        input: { cwd: arena.projectCwd, path: liveWorktreePath, force: true },
      });
    }
    await deleteThread({
      environmentId: competitor.threadRef.environmentId,
      input: { threadId: competitor.threadRef.threadId },
    });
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

        // Clean up the eliminated competitor worktree & collapse its split pane.
        await cleanupCompetitor(loser, loserLive.worktreePath);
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
          cleanupCompetitor(arena.left, leftLive.worktreePath),
          cleanupCompetitor(arena.right, rightLive.worktreePath),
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
      data-split-arena-header="1"
      className="flex h-9 shrink-0 items-center justify-between gap-2 border-b border-border/50 bg-background/75 px-3 text-xs backdrop-blur-md"
    >
      <div className="flex min-w-0 items-center gap-2">
        <span className="inline-flex shrink-0 items-center gap-1 rounded-full bg-primary/15 px-2 py-0.5 text-2xs font-semibold text-primary">
          <SwordsIcon className="size-3" />
          <span>{gt("Arena")}</span>
        </span>

        <div className="flex min-w-0 items-center gap-1.5">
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
          <span className="max-w-36 truncate font-medium text-foreground">
            {arena.left.displayName}
          </span>
          {leftLive.isRunning ? (
            <Loader2Icon className="size-3 animate-spin text-primary" />
          ) : (
            <CheckIcon className="size-3 text-diff-addition" />
          )}
          {leftLive.fileCount > 0 ? (
            <span className="font-mono text-3xs text-muted-foreground">
              +{leftLive.insertions}/-{leftLive.deletions}
            </span>
          ) : null}
        </div>

        <span className="shrink-0 font-mono text-3xs font-bold text-muted-foreground">VS</span>

        <div className="flex min-w-0 items-center gap-1.5">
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
          <span className="max-w-36 truncate font-medium text-foreground">
            {arena.right.displayName}
          </span>
          {rightLive.isRunning ? (
            <Loader2Icon className="size-3 animate-spin text-primary" />
          ) : (
            <CheckIcon className="size-3 text-diff-addition" />
          )}
          {rightLive.fileCount > 0 ? (
            <span className="font-mono text-3xs text-muted-foreground">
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
                className="inline-flex items-center gap-1 rounded-md border border-diff-addition/40 bg-diff-addition/12 px-2 py-0.5 text-2xs font-medium text-foreground transition-colors hover:bg-diff-addition/20 disabled:opacity-50"
              >
                <GitBranchIcon className="size-3 text-diff-addition" />
                <span>{busyAction === "adopt-left" ? gt("Merging...") : gt("Adopt Left")}</span>
              </button>
            }
          />
          <TooltipPopup side="bottom">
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
                className="inline-flex items-center gap-1 rounded-md border border-primary/40 bg-primary/12 px-2 py-0.5 text-2xs font-medium text-foreground transition-colors hover:bg-primary/20 disabled:opacity-50"
              >
                <GitBranchIcon className="size-3 text-primary" />
                <span>{busyAction === "adopt-right" ? gt("Merging...") : gt("Adopt Right")}</span>
              </button>
            }
          />
          <TooltipPopup side="bottom">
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
            className="inline-flex items-center gap-1 rounded-md border border-destructive/45 bg-destructive/15 px-2 py-0.5 text-2xs font-medium text-destructive transition-colors hover:bg-destructive/25"
          >
            <Trash2Icon className="size-3" />
            <span>{busyAction === "cleanup" ? gt("Cleaning...") : gt("Confirm Discard Both")}</span>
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
                  className="inline-flex items-center gap-1 rounded-md border border-border/70 px-1.5 py-0.5 text-2xs text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
                >
                  <Trash2Icon className="size-3" />
                </button>
              }
            />
            <TooltipPopup side="bottom">{gt("Discard both arena worktrees")}</TooltipPopup>
          </Tooltip>
        )}

        <button
          type="button"
          onClick={onDismiss}
          aria-label={gt("Hide Split Arena bar")}
          className="inline-flex size-5 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
        >
          <XIcon className="size-3.5" />
        </button>
      </div>
    </div>
  );
}
