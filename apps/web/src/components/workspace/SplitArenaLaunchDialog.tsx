import type {
  EnvironmentId,
  ModelSelection,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  RuntimeMode,
} from "@prismux/core-contracts";
import { useGT } from "gt-react";
import {
  ArrowLeftRightIcon,
  CheckIcon,
  GitBranchIcon,
  PlusIcon,
  ShieldAlertIcon,
  SwordsIcon,
  XIcon,
} from "lucide-react";
import { type CSSProperties, useState } from "react";
import { cn } from "~/lib/utils";
import type { AppModelOption } from "~/modelSelection";
import type { ProviderInstanceEntry } from "~/providerInstances";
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
import {
  Select,
  SelectGroup,
  SelectGroupLabel,
  SelectItem,
  SelectPopup,
  SelectTrigger,
} from "../ui/select";
import { Textarea } from "../ui/textarea";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";
import {
  deriveArenaBranches,
  generateArenaBranchToken,
  getArenaSlotLabel,
  isAntigravityThirdPartyModelForArena,
  pickDefaultArenaCompetitors,
  pickNextArenaCompetitor,
  SPLIT_ARENA_MAX_COMPETITORS,
  SPLIT_ARENA_MIN_COMPETITORS,
  useSplitArenaStore,
  type ArenaCandidateModel,
  type ArenaSlotLabel,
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

interface ArenaCandidateGroup {
  readonly instanceId: ProviderInstanceId;
  readonly driverKind: ProviderDriverKind;
  readonly displayName: string;
  readonly accentColor?: string | undefined;
  readonly acpRegistryAgentId?: string | undefined;
  readonly acpRegistryIconUrl?: string | undefined;
  readonly acpCommandPath?: string | undefined;
  readonly items: ReadonlyArray<ArenaCandidateItem>;
}

interface ArenaCandidateItem extends ArenaCandidateModel {
  readonly key: string;
  readonly providerDisplayName: string;
  readonly modelDisplayName: string;
}

const ACTIVE_MODEL_OPTION_STYLE: CSSProperties = {
  color: "var(--pmx-accent-text, var(--pmx-accent, var(--primary)))",
  backgroundColor:
    "var(--pmx-accent-soft, color-mix(in srgb, var(--pmx-accent, var(--primary)) 14%, transparent))",
};

const ACTIVE_ACCENT_BADGE_STYLE: CSSProperties = {
  color: "var(--pmx-accent-text, var(--pmx-accent, var(--primary)))",
  backgroundColor:
    "var(--pmx-accent-soft, color-mix(in srgb, var(--pmx-accent, var(--primary)) 15%, transparent))",
  borderColor:
    "var(--pmx-accent-border, color-mix(in srgb, var(--pmx-accent, var(--primary)) 34%, transparent))",
};

const SLOT_BADGE_CLASS_BY_INDEX = [
  "",
  "border-border/80 bg-foreground/[0.06] text-foreground/85",
  "border-emerald-500/35 bg-emerald-500/12 text-emerald-600 dark:text-emerald-400",
  "border-amber-500/35 bg-amber-500/12 text-amber-600 dark:text-amber-400",
] as const;

function encodeCandidateKey(candidate: Pick<ArenaCandidateModel, "instanceId" | "model">): string {
  return `${candidate.instanceId}::${candidate.model}`;
}

interface ArenaCompetitorCardProps {
  readonly slotIndex: number;
  readonly slotLabel: ArenaSlotLabel;
  readonly title: string;
  readonly ariaLabel: string;
  readonly choice: ArenaCandidateItem | null;
  readonly branch: string;
  readonly groups: ReadonlyArray<ArenaCandidateGroup>;
  readonly onChangeKey: (nextKey: string) => void;
  readonly canRemove: boolean;
  readonly onRemove?: (() => void) | undefined;
  readonly removeLabel: string;
  readonly emptyLabel: string;
  readonly chooseModelLabel: string;
}

function ArenaCompetitorCard({
  slotIndex,
  slotLabel,
  title,
  ariaLabel,
  choice,
  branch,
  groups,
  onChangeKey,
  canRemove,
  onRemove,
  removeLabel,
  emptyLabel,
  chooseModelLabel,
}: ArenaCompetitorCardProps) {
  const slotId = slotLabel.toLowerCase();
  const selectedKey = choice?.key ?? "";

  return (
    <div
      data-split-arena-competitor={slotId}
      className="flex min-w-0 flex-col gap-2.5 rounded-xl border border-border/70 bg-muted/20 p-3.5"
    >
      <div className="flex min-w-0 items-center justify-between gap-2">
        <div className="flex shrink-0 items-center gap-2">
          <span
            aria-hidden="true"
            style={slotIndex === 0 ? ACTIVE_ACCENT_BADGE_STYLE : undefined}
            className={cn(
              "inline-flex size-5 shrink-0 items-center justify-center rounded-md border text-2xs font-bold leading-none",
              slotIndex > 0 &&
                (SLOT_BADGE_CLASS_BY_INDEX[slotIndex] ?? SLOT_BADGE_CLASS_BY_INDEX[1]),
            )}
          >
            {slotLabel}
          </span>
          <span className="whitespace-nowrap text-xs font-semibold text-foreground">{title}</span>
        </div>

        <div className="flex min-w-0 items-center gap-1.5">
          {choice ? (
            <span className="min-w-0 truncate text-2xs text-muted-foreground">
              {choice.providerDisplayName}
            </span>
          ) : null}
          {canRemove && onRemove ? (
            <button
              type="button"
              onClick={onRemove}
              aria-label={removeLabel}
              data-split-arena-remove-slot={slotId}
              className="inline-flex size-5 shrink-0 cursor-pointer items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
            >
              <XIcon className="size-3" />
            </button>
          ) : null}
        </div>
      </div>

      <Select
        modal={false}
        value={selectedKey}
        onValueChange={(nextValue) => {
          if (typeof nextValue === "string" && nextValue.length > 0) {
            onChangeKey(nextValue);
          }
        }}
        disabled={groups.length === 0}
      >
        <SelectTrigger
          size="default"
          aria-label={ariaLabel}
          data-split-arena-model-select={slotId}
          className="w-full min-w-0"
        >
          <span className="flex min-w-0 flex-1 items-center gap-2">
            {choice ? (
              <ProviderInstanceIcon
                driverKind={choice.driverKind}
                displayName={choice.providerDisplayName}
                instanceId={choice.instanceId}
                accentColor={choice.accentColor}
                acpRegistryAgentId={choice.acpRegistryAgentId}
                acpRegistryIconUrl={choice.acpRegistryIconUrl}
                acpCommandPath={choice.acpCommandPath}
                size="compact"
                className="size-4 shrink-0"
                iconClassName="size-3.5"
              />
            ) : null}
            <span className="min-w-0 flex-1 truncate text-left text-xs font-medium text-foreground">
              {choice
                ? choice.modelDisplayName
                : groups.length === 0
                  ? emptyLabel
                  : chooseModelLabel}
            </span>
          </span>
        </SelectTrigger>

        <SelectPopup
          side="bottom"
          align="start"
          sideOffset={4}
          alignItemWithTrigger={false}
          matchTriggerWidth={true}
          data-split-arena-model-popup={slotId}
          className="max-h-72"
        >
          {groups.map((group) => (
            <SelectGroup key={group.instanceId}>
              <SelectGroupLabel>
                <span className="inline-flex min-w-0 items-center gap-1.5">
                  <ProviderInstanceIcon
                    driverKind={group.driverKind}
                    displayName={group.displayName}
                    instanceId={group.instanceId}
                    accentColor={group.accentColor}
                    acpRegistryAgentId={group.acpRegistryAgentId}
                    acpRegistryIconUrl={group.acpRegistryIconUrl}
                    acpCommandPath={group.acpCommandPath}
                    size="compact"
                    className="size-3.5 shrink-0"
                    iconClassName="size-3.5"
                  />
                  <span className="truncate">{group.displayName}</span>
                </span>
              </SelectGroupLabel>
              {group.items.map((item) => {
                const isCurrent = item.key === selectedKey;
                return (
                  <SelectItem
                    key={item.key}
                    value={item.key}
                    style={isCurrent ? ACTIVE_MODEL_OPTION_STYLE : undefined}
                  >
                    <span
                      className={cn(
                        "flex min-w-0 items-center justify-between gap-2 text-xs",
                        isCurrent ? "font-semibold" : "font-medium",
                      )}
                    >
                      <span className="min-w-0 flex-1 truncate">{item.modelDisplayName}</span>
                      <CheckIcon
                        aria-hidden="true"
                        className={cn(
                          "size-3.5 shrink-0 transition-opacity",
                          isCurrent ? "opacity-100" : "opacity-0",
                        )}
                        style={
                          isCurrent
                            ? { color: "var(--pmx-accent-text, var(--pmx-accent, var(--primary)))" }
                            : undefined
                        }
                        strokeWidth={2.5}
                      />
                    </span>
                  </SelectItem>
                );
              })}
            </SelectGroup>
          ))}
        </SelectPopup>
      </Select>

      <div className="flex min-w-0 items-center gap-1.5 rounded-md border border-border/50 bg-background/45 px-2 py-1 text-2xs text-muted-foreground dark:bg-foreground/[0.04]">
        <GitBranchIcon className="size-3 shrink-0 opacity-75" />
        <Tooltip>
          <TooltipTrigger
            render={<span className="min-w-0 flex-1 truncate font-mono text-3xs">{branch}</span>}
          />
          <TooltipPopup side="bottom">{branch}</TooltipPopup>
        </Tooltip>
      </div>
    </div>
  );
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
  const rememberedCompetitors = useSplitArenaStore((state) => state.lastCompetitors);
  const { launchArena, launching } = useSplitArenaLauncher();

  const candidateGroups: ArenaCandidateGroup[] = [];
  const candidates: ArenaCandidateItem[] = [];
  for (const entry of providerInstanceEntries) {
    const options = modelOptionsByInstance.get(entry.instanceId) ?? [];
    if (options.length === 0) continue;
    const groupItems: ArenaCandidateItem[] = [];
    for (const option of options) {
      const modelDisplayName = option.name || option.slug;
      const item: ArenaCandidateItem = {
        key: encodeCandidateKey({ instanceId: entry.instanceId, model: option.slug }),
        driverKind: entry.driverKind,
        instanceId: entry.instanceId,
        model: option.slug,
        providerDisplayName: entry.displayName,
        modelDisplayName,
        displayName: `${entry.displayName} · ${modelDisplayName}`,
        accentColor: entry.accentColor ?? undefined,
        acpRegistryAgentId: entry.acpRegistryAgentId,
        acpRegistryIconUrl: entry.acpRegistryIconUrl,
        acpCommandPath: entry.acpCommandPath ?? undefined,
      };
      groupItems.push(item);
      candidates.push(item);
    }
    candidateGroups.push({
      instanceId: entry.instanceId,
      driverKind: entry.driverKind,
      displayName: entry.displayName,
      accentColor: entry.accentColor ?? undefined,
      acpRegistryAgentId: entry.acpRegistryAgentId,
      acpRegistryIconUrl: entry.acpRegistryIconUrl,
      acpCommandPath: entry.acpCommandPath ?? undefined,
      items: groupItems,
    });
  }

  const defaultCompetitors = pickDefaultArenaCompetitors({
    candidates,
    currentSelection: currentModelSelection
      ? {
          instanceId: currentModelSelection.instanceId,
          model: currentModelSelection.model,
        }
      : null,
    rememberedCompetitors,
    rememberedPair,
  });

  const [prompt, setPrompt] = useState(initialPrompt);
  const [slotKeys, setSlotKeys] = useState<string[]>(["", ""]);
  const [branchToken, setBranchToken] = useState<string>(() => generateArenaBranchToken());
  const [lastSyncedOpen, setLastSyncedOpen] = useState(false);

  if (open && !lastSyncedOpen) {
    setLastSyncedOpen(true);
    setPrompt(initialPrompt);
    setSlotKeys(
      defaultCompetitors.length >= SPLIT_ARENA_MIN_COMPETITORS
        ? defaultCompetitors.map((item) => encodeCandidateKey(item))
        : ["", ""],
    );
    setBranchToken(generateArenaBranchToken());
  } else if (!open && lastSyncedOpen) {
    setLastSyncedOpen(false);
  }

  const resolvedChoices: Array<ArenaCandidateItem | null> = slotKeys.map((key, index) => {
    const exact = candidates.find((candidate) => candidate.key === key);
    if (exact) return exact;
    const fallback = defaultCompetitors[index];
    if (!fallback) return candidates[0] ?? null;
    return (
      candidates.find((candidate) => candidate.key === encodeCandidateKey(fallback)) ??
      candidates[0] ??
      null
    );
  });

  const branchPreviews = deriveArenaBranches(
    resolvedChoices.map(
      (choice, index) =>
        choice?.modelDisplayName ??
        choice?.model ??
        `model-${getArenaSlotLabel(index).toLowerCase()}`,
    ),
    branchToken,
  );

  const switchAWarning = resolvedChoices.some(
    (choice) =>
      choice !== null && isAntigravityThirdPartyModelForArena(choice.driverKind, choice.model),
  );

  const allSlotsResolved =
    resolvedChoices.length >= SPLIT_ARENA_MIN_COMPETITORS &&
    resolvedChoices.every((choice): choice is ArenaCandidateItem => choice !== null);

  const canLaunch =
    !launching && prompt.trim().length > 0 && allSlotsResolved && baseBranch.trim().length > 0;

  const canAddSlot = slotKeys.length < SPLIT_ARENA_MAX_COMPETITORS && candidates.length > 0;

  const handleUpdateSlotKey = (index: number, nextKey: string) => {
    setSlotKeys((current) => current.map((key, idx) => (idx === index ? nextKey : key)));
  };

  const handleAddSlot = () => {
    if (!canAddSlot) return;
    const existingChoices = resolvedChoices.filter(
      (choice): choice is ArenaCandidateItem => choice !== null,
    );
    const nextCandidate = pickNextArenaCompetitor(candidates, existingChoices);
    if (!nextCandidate) return;
    setSlotKeys((current) => {
      if (current.length >= SPLIT_ARENA_MAX_COMPETITORS) return current;
      return [...current, encodeCandidateKey(nextCandidate)];
    });
  };

  const handleRemoveSlot = (index: number) => {
    setSlotKeys((current) => {
      if (current.length <= SPLIT_ARENA_MIN_COMPETITORS) return current;
      return current.filter((_, idx) => idx !== index);
    });
  };

  const handleSwapFirstTwo = () => {
    if (resolvedChoices.length !== 2) return;
    const first = resolvedChoices[0];
    const second = resolvedChoices[1];
    if (!first || !second) return;
    setSlotKeys([second.key, first.key]);
  };

  const handleLaunch = async () => {
    if (!canLaunch) return;
    const competitors = resolvedChoices.filter(
      (choice): choice is ArenaCandidateItem => choice !== null,
    );
    if (competitors.length < SPLIT_ARENA_MIN_COMPETITORS) return;
    const session = await launchArena({
      environmentId,
      projectId,
      projectCwd,
      baseBranch,
      runtimeMode,
      prompt,
      branchToken,
      competitors,
    });
    if (session) {
      onOpenChange(false);
      onLaunched?.();
    }
  };

  const resolveSlotTitle = (slotIndex: number, totalCount: number): string => {
    if (totalCount === 2) {
      return slotIndex === 0 ? gt("Competitor A · Left") : gt("Competitor B · Right");
    }
    if (totalCount === 4) {
      const quadrantLabels = [
        gt("Competitor A · Top Left"),
        gt("Competitor B · Top Right"),
        gt("Competitor C · Bottom Left"),
        gt("Competitor D · Bottom Right"),
      ];
      return (
        quadrantLabels[slotIndex] ??
        gt("Competitor {label}", { label: getArenaSlotLabel(slotIndex) })
      );
    }
    return gt("Competitor {label}", { label: getArenaSlotLabel(slotIndex) });
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogPopup className="max-w-2xl" data-split-arena-dialog="1">
        <DialogHeader>
          <DialogTitle>
            <div className="flex min-w-0 items-center gap-2 pr-7">
              <SwordsIcon className="size-4 shrink-0 text-primary" />
              <span className="truncate">{gt("Split Arena: Multi-Model Duel")}</span>
              <span className="ml-auto inline-flex max-w-44 shrink-0 items-center gap-1 rounded-full border border-border/70 bg-muted/40 px-2 py-0.5 font-mono text-2xs font-normal text-muted-foreground">
                <GitBranchIcon className="size-3 shrink-0" />
                <span className="truncate">{baseBranch}</span>
              </span>
            </div>
          </DialogTitle>
          <DialogDescription>
            {gt(
              "Launch 2 to 4 models on the exact same prompt in isolated Git worktrees side by side (up to a 2×2 grid), then adopt the winning branch with one click.",
            )}
          </DialogDescription>
        </DialogHeader>

        <DialogPanel>
          <div className="space-y-4">
            <div className="space-y-2">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex items-center gap-2">
                  <span className="text-xs font-medium text-foreground/90">
                    {gt("Competitors ({count}/{max})", {
                      count: slotKeys.length,
                      max: SPLIT_ARENA_MAX_COMPETITORS,
                    })}
                  </span>
                  {slotKeys.length === SPLIT_ARENA_MAX_COMPETITORS ? (
                    <span className="inline-flex items-center rounded-full border border-primary/25 bg-primary/10 px-2 py-0.5 text-3xs font-medium text-primary">
                      {gt("2×2 Grid")}
                    </span>
                  ) : null}
                </div>

                <div className="flex items-center gap-1">
                  {slotKeys.length === 2 ? (
                    <button
                      type="button"
                      disabled={
                        !resolvedChoices[0] ||
                        !resolvedChoices[1] ||
                        resolvedChoices[0].key === resolvedChoices[1].key
                      }
                      onClick={handleSwapFirstTwo}
                      className="inline-flex h-6 cursor-pointer items-center gap-1 rounded-md px-2 text-2xs font-medium text-muted-foreground transition-colors hover:bg-accent hover:text-foreground disabled:pointer-events-none disabled:opacity-45"
                    >
                      <ArrowLeftRightIcon className="size-3" />
                      <span>{gt("Swap A / B")}</span>
                    </button>
                  ) : null}
                  <button
                    type="button"
                    disabled={!canAddSlot}
                    onClick={handleAddSlot}
                    data-split-arena-add-slot="1"
                    className="inline-flex h-6 cursor-pointer items-center gap-1 rounded-md border border-border/70 bg-background/50 px-2 text-2xs font-medium text-foreground transition-colors hover:bg-accent disabled:pointer-events-none disabled:opacity-45"
                  >
                    <PlusIcon className="size-3" />
                    <span>{gt("Add competitor")}</span>
                  </button>
                </div>
              </div>

              <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                {resolvedChoices.map((choice, slotIndex) => {
                  const slotLabel = getArenaSlotLabel(slotIndex);
                  return (
                    <ArenaCompetitorCard
                      key={slotLabel}
                      slotIndex={slotIndex}
                      slotLabel={slotLabel}
                      title={resolveSlotTitle(slotIndex, resolvedChoices.length)}
                      ariaLabel={gt("Competitor {label} model", { label: slotLabel })}
                      choice={choice}
                      branch={branchPreviews[slotIndex] ?? `arena/model-${slotIndex + 1}`}
                      groups={candidateGroups}
                      onChangeKey={(nextKey) => handleUpdateSlotKey(slotIndex, nextKey)}
                      canRemove={resolvedChoices.length > SPLIT_ARENA_MIN_COMPETITORS}
                      onRemove={() => handleRemoveSlot(slotIndex)}
                      removeLabel={gt("Remove Competitor {label}", { label: slotLabel })}
                      emptyLabel={gt("No available models")}
                      chooseModelLabel={gt("Choose model")}
                    />
                  );
                })}
              </div>
            </div>

            {switchAWarning ? (
              <div className="flex items-start gap-2 rounded-lg border border-warning/35 bg-warning/10 px-3 py-2 text-xs text-warning-foreground">
                <ShieldAlertIcon className="mt-0.5 size-3.5 shrink-0 text-warning" />
                <span>
                  {gt(
                    "An Antigravity bundled third-party model is selected. Ensure the Antigravity interactive third-party model risk waiver is enabled in Settings → Agents, otherwise that competitor will be blocked by policy guard.",
                  )}
                </span>
              </div>
            ) : null}

            <div className="space-y-1.5">
              <div className="flex items-center justify-between gap-2">
                <label
                  htmlFor="split-arena-prompt-input"
                  className="block text-xs font-medium text-foreground/90"
                >
                  {gt("Shared Prompt")}
                </label>
                <span className="text-3xs text-muted-foreground">
                  {gt("Press Ctrl+Enter to start")}
                </span>
              </div>
              <Textarea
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
                placeholder={gt("Describe the task all models should solve in parallel...")}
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
              {launching
                ? gt("Launching arena worktrees...")
                : gt("Start Split Arena ({count})", { count: slotKeys.length })}
            </span>
          </Button>
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}
