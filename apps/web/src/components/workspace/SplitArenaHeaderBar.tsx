import { useAtomValue } from "@effect/atom-react";
import { AsyncResult } from "effect/reactivity";
import { useGT } from "gt-react";
import {
  CheckIcon,
  GitBranchIcon,
  Loader2Icon,
  SendIcon,
  SwordsIcon,
  Trash2Icon,
  XIcon,
} from "lucide-react";
import { memo, useState } from "react";
import { cn } from "~/lib/utils";
import { useQuietThreadShell } from "~/state/entities";
import { vcsEnvironment } from "~/state/vcs";
import { ProviderInstanceIcon } from "../chat/ProviderInstanceIcon";
import { Button } from "../ui/button";
import {
  Dialog,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../ui/dialog";
import { Textarea } from "../ui/textarea";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";
import {
  arenaThreadKey,
  findActiveArenaForOpenThreads,
  formatArenaBranchSuffix,
  getArenaCompetitors,
  useSplitArenaStore,
  type ArenaCompetitorState,
  type SplitArenaSession,
} from "./splitArenaStore";
import { useSplitArenaActions } from "./useSplitArenaActions";
import { listLeafPaneIds, useWorkspaceTabsStore } from "./workspaceTabsStore";

const ADOPT_BUTTON_ACCENT_CLASSES = [
  {
    button: "border-diff-addition/40 bg-diff-addition/14 hover:bg-diff-addition/22",
    icon: "text-diff-addition",
  },
  {
    button: "border-primary/40 bg-primary/14 hover:bg-primary/22",
    icon: "text-primary",
  },
  {
    button: "border-emerald-500/40 bg-emerald-500/14 hover:bg-emerald-500/22",
    icon: "text-emerald-500",
  },
  {
    button: "border-amber-500/40 bg-amber-500/14 hover:bg-amber-500/22",
    icon: "text-amber-500",
  },
] as const;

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

/**
 * Selects the currently active Split Arena session whose competitors are open in the split grid.
 * Shared with `WorkspaceSplitContainer` so the bottom panes flatten their bottom corners cleanly
 * into the docked Split Arena bar without double borders or corner mismatch.
 */
export function useActiveSplitArena(): SplitArenaSession | null {
  const sessionsById = useSplitArenaStore((state) => state.sessionsById);
  const layout = useWorkspaceTabsStore((state) => state.layout);
  const panes = useWorkspaceTabsStore((state) => state.panes);
  const tabs = useWorkspaceTabsStore((state) => state.tabs);

  const leafPaneIds = listLeafPaneIds(layout);
  if (leafPaneIds.length < 2) return null;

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
  return findActiveArenaForOpenThreads(sessionsById, openThreadKeys);
}

function ArenaCompetitorStatusPill({
  environmentId,
  competitor,
}: {
  readonly environmentId: SplitArenaSession["environmentId"];
  readonly competitor: ArenaCompetitorState;
}) {
  const live = useCompetitorLiveStatus(environmentId, competitor);
  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <div className="flex shrink-0 items-center gap-1.5 rounded-lg border border-border/55 bg-muted/35 px-2 py-0.5 [[data-pmx-glass='1']_&]:border-white/10 [[data-pmx-glass='1']_&]:bg-background/35">
            <span className="shrink-0 font-mono text-3xs font-bold text-muted-foreground">
              {competitor.slotLabel}
            </span>
            <ProviderInstanceIcon
              driverKind={competitor.driverKind}
              displayName={competitor.providerDisplayName ?? competitor.displayName}
              instanceId={competitor.instanceId}
              accentColor={competitor.accentColor}
              acpRegistryAgentId={competitor.acpRegistryAgentId}
              acpRegistryIconUrl={competitor.acpRegistryIconUrl}
              acpCommandPath={competitor.acpCommandPath}
              size="compact"
              className="size-3.5 shrink-0"
              iconClassName="size-3.5"
            />
            <span className="whitespace-nowrap font-medium text-foreground">
              {competitor.displayName}
            </span>
            {live.isRunning ? (
              <Loader2Icon className="size-3 shrink-0 animate-spin text-primary" />
            ) : (
              <CheckIcon className="size-3 shrink-0 text-diff-addition" />
            )}
            {live.fileCount > 0 ? (
              <span className="shrink-0 font-mono text-3xs text-muted-foreground tabular-nums">
                +{live.insertions}/-{live.deletions}
              </span>
            ) : null}
          </div>
        }
      />
      <TooltipPopup side="top" sideOffset={6}>
        {`${competitor.slotLabel} · ${competitor.displayName} (${live.branch})`}
      </TooltipPopup>
    </Tooltip>
  );
}

function ArenaCompetitorAdoptButton({
  arena,
  competitor,
  busyKey,
  onAdopt,
  gt,
}: {
  readonly arena: SplitArenaSession;
  readonly competitor: ArenaCompetitorState;
  readonly busyKey: string | null;
  readonly onAdopt: (competitor: ArenaCompetitorState) => void;
  readonly gt: ReturnType<typeof useGT>;
}) {
  const live = useCompetitorLiveStatus(arena.environmentId, competitor);
  const key = arenaThreadKey(competitor.threadRef);
  const isMergingThis = busyKey === `adopt:${key}`;
  const branchSuffix = formatArenaBranchSuffix(live.branch);
  const accent =
    ADOPT_BUTTON_ACCENT_CLASSES[competitor.slotIndex % ADOPT_BUTTON_ACCENT_CLASSES.length] ??
    ADOPT_BUTTON_ACCENT_CLASSES[0];

  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <button
            type="button"
            disabled={busyKey !== null}
            data-split-arena-adopt-branch={branchSuffix}
            onClick={() => onAdopt(competitor)}
            className={cn(
              "motion-press inline-flex shrink-0 cursor-pointer items-center gap-1 whitespace-nowrap rounded-lg border px-2.5 py-1 text-2xs font-medium text-foreground active:scale-[0.96] disabled:cursor-not-allowed disabled:opacity-50",
              accent.button,
            )}
          >
            {isMergingThis ? (
              <Loader2Icon className={cn("size-3 shrink-0 animate-spin", accent.icon)} />
            ) : (
              <GitBranchIcon className={cn("size-3 shrink-0", accent.icon)} />
            )}
            <span>
              {isMergingThis ? gt("Merging...") : gt("Adopt {branch}", { branch: branchSuffix })}
            </span>
          </button>
        }
      />
      <TooltipPopup side="top" sideOffset={6}>
        {gt("Merge Competitor {label} ({branch}) into {base}", {
          label: competitor.slotLabel,
          branch: live.branch,
          base: arena.baseBranch,
        })}
      </TooltipPopup>
    </Tooltip>
  );
}

export const SplitArenaHeaderBar = memo(function SplitArenaHeaderBar() {
  const activeArena = useActiveSplitArena();
  const dismissArena = useSplitArenaStore((state) => state.dismissArena);

  if (!activeArena) return null;

  return (
    <SplitArenaHeaderBarInner arena={activeArena} onDismiss={() => dismissArena(activeArena.id)} />
  );
});

function SplitArenaHeaderBarInner({
  arena,
  onDismiss,
}: {
  readonly arena: SplitArenaSession;
  readonly onDismiss: () => void;
}) {
  const gt = useGT();
  const competitors = getArenaCompetitors(arena);
  const { busyKey, adoptCompetitor, discardAllCompetitors, continueArenaRound } =
    useSplitArenaActions();
  const [confirmCleanupAll, setConfirmCleanupAll] = useState(false);
  const [continueDialogOpen, setContinueDialogOpen] = useState(false);
  const [continuePrompt, setContinuePrompt] = useState("");
  const isSendingFollowUp = busyKey === "continue";
  const canSendFollowUp = continuePrompt.trim().length > 0 && busyKey === null;

  const handleAdopt = (winner: ArenaCompetitorState) => {
    void adoptCompetitor(arena, winner);
  };

  const handleDiscardAll = async () => {
    await discardAllCompetitors(arena);
    setConfirmCleanupAll(false);
  };

  const handleContinueSubmit = async () => {
    if (!canSendFollowUp) return;
    const sent = await continueArenaRound(arena, continuePrompt);
    if (sent) {
      setContinuePrompt("");
      setContinueDialogOpen(false);
    }
  };

  return (
    <div data-split-arena-dock="1" className="shrink-0 bg-transparent">
      <div
        data-split-arena-header="1"
        data-pmx-glass-zone="workPanels"
        className="flex min-h-10 flex-wrap items-center justify-between gap-x-3 gap-y-1.5 rounded-t-none rounded-b-[var(--pmx-inner-stage-radius,14px)] border-t border-x border-b border-border/60 bg-card/95 px-3 py-1.5 text-xs [[data-pmx-glass='1']_&]:surface-glass [[data-pmx-glass='1']_&]:border-[var(--pmx-glass-zone-work-panels-border,var(--pmx-glass-border,rgba(255,255,255,0.14)))]"
      >
        <div className="flex min-w-0 flex-wrap items-center gap-1.5">
          <span className="inline-flex shrink-0 items-center gap-1 rounded-full border border-primary/25 bg-primary/14 px-2 py-0.5 text-2xs font-semibold text-primary">
            <SwordsIcon className="size-3" />
            <span>{gt("Arena")}</span>
          </span>

          {competitors.map((competitor, index) => (
            <div
              key={arenaThreadKey(competitor.threadRef)}
              className="flex min-w-0 items-center gap-1.5"
            >
              {index > 0 ? (
                <span className="inline-flex size-4.5 shrink-0 items-center justify-center rounded-full border border-border/60 bg-muted/50 font-mono text-[9px] font-bold text-muted-foreground [[data-pmx-glass='1']_&]:border-white/12 [[data-pmx-glass='1']_&]:bg-background/40">
                  VS
                </span>
              ) : null}
              <ArenaCompetitorStatusPill
                environmentId={arena.environmentId}
                competitor={competitor}
              />
            </div>
          ))}
        </div>

        <div className="flex flex-wrap items-center gap-1.5">
          <Tooltip>
            <TooltipTrigger
              render={
                <button
                  type="button"
                  disabled={busyKey !== null}
                  data-split-arena-continue="1"
                  onClick={() => setContinueDialogOpen(true)}
                  className="motion-press inline-flex shrink-0 cursor-pointer items-center gap-1 whitespace-nowrap rounded-lg border border-primary/45 bg-primary/16 px-2.5 py-1 text-2xs font-semibold text-primary transition-colors hover:bg-primary/24 active:scale-[0.96] disabled:cursor-not-allowed disabled:opacity-50"
                >
                  {isSendingFollowUp ? (
                    <Loader2Icon className="size-3 shrink-0 animate-spin" />
                  ) : (
                    <SendIcon className="size-3 shrink-0" />
                  )}
                  <span>{isSendingFollowUp ? gt("Sending...") : gt("Continue Duel")}</span>
                </button>
              }
            />
            <TooltipPopup side="top" sideOffset={6}>
              {gt("Send a follow-up prompt to all {count} active Arena branches at once", {
                count: competitors.length,
              })}
            </TooltipPopup>
          </Tooltip>

          <span aria-hidden="true" className="mx-0.5 h-4 w-px shrink-0 bg-border/60" />

          {competitors.map((competitor) => (
            <ArenaCompetitorAdoptButton
              key={arenaThreadKey(competitor.threadRef)}
              arena={arena}
              competitor={competitor}
              busyKey={busyKey}
              onAdopt={handleAdopt}
              gt={gt}
            />
          ))}

          {confirmCleanupAll ? (
            <button
              type="button"
              disabled={busyKey !== null}
              onClick={() => void handleDiscardAll()}
              className="motion-press inline-flex cursor-pointer items-center gap-1 rounded-lg border border-destructive/45 bg-destructive/15 px-2.5 py-1 text-2xs font-medium text-destructive hover:bg-destructive/25 active:scale-[0.96] disabled:cursor-not-allowed disabled:opacity-50"
            >
              <Trash2Icon className="size-3" />
              <span>{busyKey === "cleanup" ? gt("Cleaning...") : gt("Confirm Discard All")}</span>
            </button>
          ) : (
            <Tooltip>
              <TooltipTrigger
                render={
                  <button
                    type="button"
                    disabled={busyKey !== null}
                    onClick={() => setConfirmCleanupAll(true)}
                    aria-label={gt("Discard all arena worktrees")}
                    className="motion-press inline-flex size-6.5 cursor-pointer items-center justify-center rounded-lg border border-border/70 bg-background/40 text-muted-foreground hover:bg-accent hover:text-foreground active:scale-[0.96] disabled:cursor-not-allowed disabled:opacity-50"
                  >
                    <Trash2Icon className="size-3" />
                  </button>
                }
              />
              <TooltipPopup side="top" sideOffset={6}>
                {gt("Discard all arena worktrees")}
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

      <Dialog open={continueDialogOpen} onOpenChange={setContinueDialogOpen}>
        <DialogPopup className="max-w-xl" data-split-arena-continue-dialog="1">
          <DialogHeader>
            <DialogTitle>
              <span className="inline-flex items-center gap-2">
                <SwordsIcon className="size-4 text-primary" />
                <span>{gt("Continue Duel")}</span>
              </span>
            </DialogTitle>
            <DialogDescription>
              {gt(
                "Dispatch the next prompt simultaneously to all {count} active Arena branches in their existing worktrees.",
                { count: competitors.length },
              )}
            </DialogDescription>
          </DialogHeader>

          <DialogPanel>
            <div className="space-y-3">
              <div className="flex flex-wrap items-center gap-1.5">
                {competitors.map((competitor) => (
                  <div
                    key={arenaThreadKey(competitor.threadRef)}
                    className="inline-flex items-center gap-1.5 rounded-lg border border-border/65 bg-muted/30 px-2 py-1 text-2xs text-foreground"
                  >
                    <span className="font-mono text-3xs font-bold text-muted-foreground">
                      {competitor.slotLabel}
                    </span>
                    <ProviderInstanceIcon
                      driverKind={competitor.driverKind}
                      displayName={competitor.providerDisplayName ?? competitor.displayName}
                      instanceId={competitor.instanceId}
                      accentColor={competitor.accentColor}
                      acpRegistryAgentId={competitor.acpRegistryAgentId}
                      acpRegistryIconUrl={competitor.acpRegistryIconUrl}
                      acpCommandPath={competitor.acpCommandPath}
                      size="compact"
                      className="size-3.5 shrink-0"
                      iconClassName="size-3.5"
                    />
                    <span className="font-medium">{competitor.displayName}</span>
                  </div>
                ))}
              </div>

              <div className="space-y-1.5">
                <label
                  htmlFor="split-arena-continue-prompt"
                  className="text-xs font-medium text-foreground"
                >
                  {gt("Next-round prompt")}
                </label>
                <Textarea
                  id="split-arena-continue-prompt"
                  autoFocus
                  rows={4}
                  value={continuePrompt}
                  onChange={(event) => setContinuePrompt(event.target.value)}
                  onKeyDown={(event) => {
                    if ((event.ctrlKey || event.metaKey) && event.key === "Enter") {
                      event.preventDefault();
                      void handleContinueSubmit();
                    }
                  }}
                  placeholder={gt(
                    "Enter the follow-up instruction to send to all competitors (Ctrl+Enter to send)...",
                  )}
                  className="min-h-24 resize-y"
                />
              </div>
            </div>
          </DialogPanel>

          <DialogFooter>
            <Button
              type="button"
              variant="outline"
              size="sm"
              disabled={isSendingFollowUp}
              onClick={() => setContinueDialogOpen(false)}
            >
              {gt("Cancel")}
            </Button>
            <Button
              type="button"
              size="sm"
              disabled={!canSendFollowUp}
              onClick={() => void handleContinueSubmit()}
            >
              {isSendingFollowUp ? (
                <Loader2Icon className="size-3.5 animate-spin" />
              ) : (
                <SendIcon className="size-3.5" />
              )}
              <span>
                {isSendingFollowUp
                  ? gt("Sending...")
                  : gt("Send to {count} Branches", { count: competitors.length })}
              </span>
            </Button>
          </DialogFooter>
        </DialogPopup>
      </Dialog>
    </div>
  );
}
