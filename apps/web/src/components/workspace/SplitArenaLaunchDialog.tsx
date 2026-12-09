import type {
  EnvironmentId,
  ModelSelection,
  ProjectId,
  ProviderInstanceId,
  RuntimeMode,
} from "@prismux/core-contracts";
import { useGT } from "gt-react";
import { GitBranchIcon, ShieldAlertIcon, SwordsIcon } from "lucide-react";
import { useState } from "react";
import type { AppModelOption } from "~/modelSelection";
import { AgentBrandLogo } from "~/prismux/agentBrand";
import type { ProviderInstanceEntry } from "~/providerInstances";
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
import {
  deriveArenaBranchNames,
  isAntigravityThirdPartyModelForArena,
  pickDefaultArenaPair,
  useSplitArenaStore,
  type ArenaCandidateModel,
} from "./splitArenaStore";
import { useSplitArenaLauncher } from "./useSplitArenaLauncher";

export interface SplitArenaLaunchDialogProps {
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId;
  readonly projectCwd: string;
  readonly baseBranch: string;
  readonly runtimeMode: RuntimeMode;
  readonly initialPrompt: string;
  readonly currentModelSelection: ModelSelection | null;
  readonly providerInstanceEntries: ReadonlyArray<ProviderInstanceEntry>;
  readonly modelOptionsByInstance: ReadonlyMap<ProviderInstanceId, ReadonlyArray<AppModelOption>>;
  readonly onLaunched?: () => void;
}

function encodeCandidateKey(candidate: ArenaCandidateModel): string {
  return `${candidate.instanceId}::${candidate.model}`;
}

export function SplitArenaLaunchDialog({
  open,
  onOpenChange,
  environmentId,
  projectId,
  projectCwd,
  baseBranch,
  runtimeMode,
  initialPrompt,
  currentModelSelection,
  providerInstanceEntries,
  modelOptionsByInstance,
  onLaunched,
}: SplitArenaLaunchDialogProps) {
  const gt = useGT();
  const rememberedPair = useSplitArenaStore((state) => state.lastPair);
  const { launchArena, launching } = useSplitArenaLauncher();

  const candidates: ArenaCandidateModel[] = [];
  for (const entry of providerInstanceEntries) {
    const options = modelOptionsByInstance.get(entry.instanceId) ?? [];
    for (const option of options) {
      candidates.push({
        driverKind: entry.driverKind,
        instanceId: entry.instanceId,
        model: option.slug,
        displayName: `${entry.displayName} · ${option.name || option.slug}`,
      });
    }
  }

  const defaultPair = pickDefaultArenaPair({
    candidates,
    currentSelection: currentModelSelection
      ? {
          instanceId: currentModelSelection.instanceId,
          model: currentModelSelection.model,
        }
      : null,
    rememberedPair,
  });

  const [prompt, setPrompt] = useState(initialPrompt);
  const [leftKey, setLeftKey] = useState<string>("");
  const [rightKey, setRightKey] = useState<string>("");
  const [lastSyncedOpen, setLastSyncedOpen] = useState(false);

  if (open && !lastSyncedOpen) {
    setLastSyncedOpen(true);
    setPrompt(initialPrompt);
    setLeftKey(defaultPair ? encodeCandidateKey(defaultPair.left) : "");
    setRightKey(defaultPair ? encodeCandidateKey(defaultPair.right) : "");
  } else if (!open && lastSyncedOpen) {
    setLastSyncedOpen(false);
  }

  const leftChoice =
    candidates.find((candidate) => encodeCandidateKey(candidate) === leftKey) ??
    defaultPair?.left ??
    null;
  const rightChoice =
    candidates.find((candidate) => encodeCandidateKey(candidate) === rightKey) ??
    defaultPair?.right ??
    null;

  const branchPreview = deriveArenaBranchNames(prompt || "duel", "live");

  const switchAWarning =
    (leftChoice !== null &&
      isAntigravityThirdPartyModelForArena(leftChoice.driverKind, leftChoice.model)) ||
    (rightChoice !== null &&
      isAntigravityThirdPartyModelForArena(rightChoice.driverKind, rightChoice.model));

  const canLaunch =
    !launching &&
    prompt.trim().length > 0 &&
    leftChoice !== null &&
    rightChoice !== null &&
    baseBranch.trim().length > 0;

  const handleLaunch = async () => {
    if (!canLaunch || !leftChoice || !rightChoice) return;
    const session = await launchArena({
      environmentId,
      projectId,
      projectCwd,
      baseBranch,
      runtimeMode,
      prompt,
      left: leftChoice,
      right: rightChoice,
    });
    if (session) {
      onOpenChange(false);
      onLaunched?.();
    }
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogPopup className="max-w-2xl" data-split-arena-dialog="1">
        <DialogHeader>
          <DialogTitle>
            <div className="flex items-center gap-2">
              <SwordsIcon className="size-4 text-primary" />
              <span>{gt("Split Arena · 同题竞技场")}</span>
              <span className="ml-auto inline-flex items-center gap-1 rounded-full border border-border/70 bg-muted/40 px-2 py-0.5 font-mono text-2xs font-normal text-muted-foreground">
                <GitBranchIcon className="size-3" />
                {baseBranch}
              </span>
            </div>
          </DialogTitle>
          <DialogDescription>
            {gt(
              "Launch two models on the exact same prompt in isolated Git worktrees side by side, then adopt the winning branch with one click.",
            )}
          </DialogDescription>
        </DialogHeader>

        <DialogPanel>
          <div className="space-y-4">
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              <div className="rounded-xl border border-border/70 bg-muted/20 p-3">
                <div className="mb-2 flex items-center justify-between gap-2">
                  <span className="inline-flex items-center gap-1.5 text-xs font-semibold text-foreground">
                    {leftChoice ? (
                      <AgentBrandLogo provider={leftChoice.driverKind} size={14} />
                    ) : null}
                    <span>{gt("Competitor A (Left)")}</span>
                  </span>
                  <span className="truncate font-mono text-3xs text-muted-foreground">
                    {branchPreview.leftBranch}
                  </span>
                </div>
                <select
                  aria-label={gt("Competitor A model")}
                  value={leftChoice ? encodeCandidateKey(leftChoice) : ""}
                  onChange={(event) => setLeftKey(event.target.value)}
                  className="w-full rounded-lg border border-border/80 bg-background/80 px-2.5 py-1.5 text-xs text-foreground outline-none focus:border-primary"
                >
                  {candidates.map((candidate) => (
                    <option
                      key={encodeCandidateKey(candidate)}
                      value={encodeCandidateKey(candidate)}
                    >
                      {candidate.displayName}
                    </option>
                  ))}
                </select>
              </div>

              <div className="rounded-xl border border-border/70 bg-muted/20 p-3">
                <div className="mb-2 flex items-center justify-between gap-2">
                  <span className="inline-flex items-center gap-1.5 text-xs font-semibold text-foreground">
                    {rightChoice ? (
                      <AgentBrandLogo provider={rightChoice.driverKind} size={14} />
                    ) : null}
                    <span>{gt("Competitor B (Right)")}</span>
                  </span>
                  <span className="truncate font-mono text-3xs text-muted-foreground">
                    {branchPreview.rightBranch}
                  </span>
                </div>
                <select
                  aria-label={gt("Competitor B model")}
                  value={rightChoice ? encodeCandidateKey(rightChoice) : ""}
                  onChange={(event) => setRightKey(event.target.value)}
                  className="w-full rounded-lg border border-border/80 bg-background/80 px-2.5 py-1.5 text-xs text-foreground outline-none focus:border-primary"
                >
                  {candidates.map((candidate) => (
                    <option
                      key={encodeCandidateKey(candidate)}
                      value={encodeCandidateKey(candidate)}
                    >
                      {candidate.displayName}
                    </option>
                  ))}
                </select>
              </div>
            </div>

            {switchAWarning ? (
              <div className="flex items-start gap-2 rounded-lg border border-warning/35 bg-warning/10 px-3 py-2 text-xs text-warning-foreground">
                <ShieldAlertIcon className="mt-0.5 size-3.5 shrink-0 text-warning" />
                <span>
                  {gt(
                    "An Antigravity bundled third-party model is selected. Ensure Switch A waiver is enabled in Settings → Providers, otherwise that competitor will be blocked by policy guard.",
                  )}
                </span>
              </div>
            ) : null}

            <div className="space-y-1.5">
              <label
                htmlFor="split-arena-prompt-input"
                className="block text-xs font-medium text-foreground/90"
              >
                {gt("Shared Prompt")}
              </label>
              <textarea
                id="split-arena-prompt-input"
                rows={4}
                value={prompt}
                onChange={(event) => setPrompt(event.target.value)}
                onKeyDown={(event) => {
                  if ((event.metaKey || event.ctrlKey) && event.key === "Enter") {
                    event.preventDefault();
                    void handleLaunch();
                  }
                }}
                placeholder={gt("Describe the task both models should solve in parallel...")}
                className="w-full resize-y rounded-xl border border-border/80 bg-background/75 px-3 py-2 text-sm text-foreground outline-none placeholder:text-muted-foreground focus:border-primary"
              />
            </div>
          </div>
        </DialogPanel>

        <DialogFooter>
          <Button variant="ghost" onClick={() => onOpenChange(false)} disabled={launching}>
            {gt("Cancel")}
          </Button>
          <Button onClick={() => void handleLaunch()} disabled={!canLaunch}>
            <SwordsIcon className="size-3.5" />
            <span>
              {launching ? gt("Launching dual worktrees...") : gt("Start Split Arena (Ctrl+Enter)")}
            </span>
          </Button>
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}
