import type { ProviderDriverKind, ProviderInstanceId } from "@prismux/core-contracts";
import { T, useGT } from "gt-react";
import { ArrowLeftIcon, RotateCcwIcon, SlidersHorizontalIcon, Trash2Icon } from "lucide-react";
import { memo } from "react";
import { cn } from "~/lib/utils";
import { AgentBrandLogo, resolveProviderEntryDisplayName } from "../../prismux/agentBrand";
import { isProviderInstancePickerReady, type ProviderInstanceEntry } from "../../providerInstances";
import { Switch } from "../ui/switch";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";
import {
  buildSmartDefaultCustomEffortTiers,
  clearCustomEffortGroupTiers,
  CUSTOM_EFFORT_TIER_META,
  CUSTOM_EFFORT_TIERS,
  pickEffortIdForTierRank,
  replaceCustomEffortGroupTiers,
  resolveModelReasoningChoicesForPicker,
  setCustomEffortGroupPersistentEnabled,
  setCustomEffortTierMapping,
  useCustomEffortGroupConfig,
  type CustomEffortTierId,
} from "./customEffortGroupStore";
import { formatEffortTickLabel, resolveModelRowBrandId } from "./ProviderModelPicker.logic";
import { getDisplayModelName, type ModelEsque } from "./providerIconUtils";

interface SelectableModelRecord {
  readonly key: string;
  readonly instanceId: ProviderInstanceId;
  readonly driverKind: ProviderDriverKind;
  readonly providerName: string;
  readonly slug: string;
  readonly displayName: string;
  readonly entry: ProviderInstanceEntry;
}

const TIER_RANK_BY_ID: Readonly<Record<CustomEffortTierId, number>> = {
  low: 0,
  med: 0.35,
  high: 0.65,
  max: 0.85,
  ultra: 1,
};

function encodeModelValue(instanceId: ProviderInstanceId, slug: string): string {
  return `${instanceId}\u0000${slug}`;
}

function decodeModelValue(
  raw: string,
): { readonly instanceId: ProviderInstanceId; readonly slug: string } | null {
  const sep = raw.indexOf("\u0000");
  if (sep <= 0) return null;
  const instanceId = raw.slice(0, sep) as ProviderInstanceId;
  const slug = raw.slice(sep + 1);
  if (!slug) return null;
  return { instanceId, slug };
}

export const CustomEffortGroupView = memo(function CustomEffortGroupView(props: {
  readonly instanceEntries: ReadonlyArray<ProviderInstanceEntry>;
  readonly modelOptionsByInstance: ReadonlyMap<ProviderInstanceId, ReadonlyArray<ModelEsque>>;
  readonly activeInstanceId: ProviderInstanceId;
  readonly activeModel: string;
  readonly lockedProvider: ProviderDriverKind | null;
  readonly lockedContinuationGroupKey?: string | null | undefined;
  readonly onBack: () => void;
  readonly onActivateTier?: ((tier: CustomEffortTierId) => void) | undefined;
}) {
  const gt = useGT();
  const config = useCustomEffortGroupConfig();

  const selectableModels: SelectableModelRecord[] = [];
  for (const entry of props.instanceEntries) {
    if (!isProviderInstancePickerReady(entry)) continue;
    if (props.lockedProvider !== null) {
      if (entry.driverKind !== props.lockedProvider) continue;
      if (
        props.lockedContinuationGroupKey &&
        entry.continuationGroupKey !== props.lockedContinuationGroupKey
      ) {
        continue;
      }
    }
    const options = props.modelOptionsByInstance.get(entry.instanceId) ?? [];
    const providerName = resolveProviderEntryDisplayName(entry);
    for (const option of options) {
      if (option.isUnavailable) continue;
      selectableModels.push({
        key: encodeModelValue(entry.instanceId, option.slug),
        instanceId: entry.instanceId,
        driverKind: entry.driverKind,
        providerName,
        slug: option.slug,
        displayName: getDisplayModelName(option),
        entry,
      });
    }
  }

  const groupedMap = new Map<
    ProviderInstanceId,
    { readonly label: string; readonly items: SelectableModelRecord[] }
  >();
  for (const item of selectableModels) {
    const existing = groupedMap.get(item.instanceId);
    if (existing) {
      existing.items.push(item);
    } else {
      groupedMap.set(item.instanceId, { label: item.providerName, items: [item] });
    }
  }
  const groupedByInstance = [...groupedMap.values()];
  const entryByInstanceId = new Map(
    props.instanceEntries.map((entry) => [entry.instanceId, entry] as const),
  );

  const hasAnyMapping = CUSTOM_EFFORT_TIERS.some((tier) => config.tiers[tier] !== null);

  return (
    <div
      data-custom-effort-group-view="true"
      className="flex h-[min(22.25rem,62vh)] min-h-0 flex-col overflow-hidden"
    >
      {/* Top header matching search row height */}
      <div className="flex h-10 shrink-0 items-center justify-between gap-2 border-b border-border/70 px-2.5">
        <div className="flex min-w-0 items-center gap-1.5">
          <button
            type="button"
            data-custom-effort-group-back="true"
            onClick={props.onBack}
            className="inline-flex size-6 shrink-0 cursor-pointer items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-foreground/10 hover:text-foreground"
            aria-label={gt("Back to models")}
          >
            <ArrowLeftIcon className="size-3.5" aria-hidden="true" />
          </button>
          <span className="truncate text-xs font-semibold text-foreground">
            <T>Custom Effort Group</T>
          </span>
        </div>

        <div className="flex shrink-0 items-center gap-1">
          <Tooltip>
            <TooltipTrigger
              render={
                <button
                  type="button"
                  data-custom-effort-group-autofill="true"
                  onClick={() => {
                    const filled = buildSmartDefaultCustomEffortTiers({
                      instanceEntries: props.instanceEntries,
                      modelOptionsByInstance: props.modelOptionsByInstance,
                      activeInstanceId: props.activeInstanceId,
                      activeModel: props.activeModel,
                    });
                    replaceCustomEffortGroupTiers(filled);
                  }}
                  className="inline-flex h-6 cursor-pointer items-center gap-1 rounded-md px-1.5 text-2xs font-medium text-muted-foreground transition-colors hover:bg-foreground/10 hover:text-foreground"
                />
              }
            >
              <SlidersHorizontalIcon className="size-3" aria-hidden="true" />
              <span>
                <T>Auto-fill</T>
              </span>
            </TooltipTrigger>
            <TooltipPopup side="top">
              <T>Auto-fill 5 tiers from active model</T>
            </TooltipPopup>
          </Tooltip>
          {hasAnyMapping ? (
            <Tooltip>
              <TooltipTrigger
                render={
                  <button
                    type="button"
                    data-custom-effort-group-clear="true"
                    onClick={() => clearCustomEffortGroupTiers()}
                    className="inline-flex size-6 cursor-pointer items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-destructive/12 hover:text-destructive"
                    aria-label={gt("Clear all mappings")}
                  />
                }
              >
                <RotateCcwIcon className="size-3" aria-hidden="true" />
              </TooltipTrigger>
              <TooltipPopup side="top">
                <T>Clear all mappings</T>
              </TooltipPopup>
            </Tooltip>
          ) : null}
        </div>
      </div>

      {/* Persistent always-on toggle strip */}
      <div className="flex shrink-0 items-center justify-between gap-2.5 border-b border-border/60 bg-muted/25 px-3 py-2">
        <div className="min-w-0">
          <div className="text-2xs font-semibold leading-tight text-foreground">
            <T>Default to 5-tier preset slider</T>
          </div>
          <div className="mt-0.5 text-3xs leading-snug text-muted-foreground">
            <T>When on, the bottom slider defaults to your 5-tier routing</T>
          </div>
        </div>
        <Switch
          size="sm"
          checked={config.persistentEnabled}
          data-custom-effort-group-persistent-toggle="true"
          aria-label={gt("Default to 5-tier preset slider")}
          onCheckedChange={(checked) => {
            if (checked && !hasAnyMapping) {
              const filled = buildSmartDefaultCustomEffortTiers({
                instanceEntries: props.instanceEntries,
                modelOptionsByInstance: props.modelOptionsByInstance,
                activeInstanceId: props.activeInstanceId,
                activeModel: props.activeModel,
              });
              replaceCustomEffortGroupTiers(filled);
            }
            setCustomEffortGroupPersistentEnabled(checked);
          }}
        />
      </div>

      {/* 5-tier mapping rows */}
      <div className="min-h-0 flex-1 space-y-1.5 overflow-y-auto px-2.5 py-2">
        {CUSTOM_EFFORT_TIERS.map((tierId) => {
          const meta = CUSTOM_EFFORT_TIER_META[tierId];
          const mapping = config.tiers[tierId];
          const isCurrentTier = config.activeTier === tierId;
          const mappedEntry = mapping ? entryByInstanceId.get(mapping.instanceId) : undefined;
          const reasoning =
            mapping && mappedEntry
              ? resolveModelReasoningChoicesForPicker({
                  driverKind: mappedEntry.driverKind,
                  modelSlug: mapping.model,
                  models: mappedEntry.models,
                })
              : null;
          const selectedModelVal = mapping
            ? encodeModelValue(mapping.instanceId, mapping.model)
            : "";
          const modelBrandId = mapping ? resolveModelRowBrandId({ slug: mapping.model }) : null;
          const modelMissingInCatalog =
            mapping !== null && !selectableModels.some((item) => item.key === selectedModelVal);

          return (
            <div
              key={tierId}
              data-custom-effort-tier-row={tierId}
              className={cn(
                "flex items-center gap-1.5 rounded-xl border px-2 py-1.5 transition-colors",
                isCurrentTier && mapping
                  ? "border-primary/40 bg-primary/8"
                  : "border-border/60 bg-muted/20 hover:border-border/80",
              )}
            >
              {/* Tier pill (clicking previews/activates this tier immediately when mapped) */}
              <button
                type="button"
                disabled={!mapping}
                onClick={() => {
                  if (mapping) props.onActivateTier?.(tierId);
                }}
                aria-label={
                  mapping
                    ? gt("Activate {tier} preset", { tier: meta.label })
                    : gt("Select a model first")
                }
                className={cn(
                  "inline-flex h-6 w-12 shrink-0 items-center justify-center rounded-md border text-2xs font-semibold tracking-tight transition-opacity",
                  meta.accentClass,
                  mapping ? "cursor-pointer hover:opacity-90" : "cursor-default opacity-60",
                )}
              >
                {meta.label}
              </button>

              {/* Brand logo preview + model selector */}
              <div className="relative flex min-w-0 flex-1 items-center gap-1.5">
                {modelBrandId ? (
                  <AgentBrandLogo
                    provider={modelBrandId}
                    size={14}
                    className="shrink-0"
                    iconClassName="text-foreground"
                  />
                ) : (
                  <span
                    aria-hidden="true"
                    className="size-2 shrink-0 rounded-full opacity-55"
                    style={{ backgroundColor: meta.dotHex }}
                  />
                )}
                <select
                  aria-label={gt("{tier} tier model", { tier: meta.label })}
                  data-custom-effort-tier-model={tierId}
                  value={selectedModelVal}
                  onChange={(event) => {
                    const decoded = decodeModelValue(event.target.value);
                    if (!decoded) {
                      setCustomEffortTierMapping(tierId, null);
                      return;
                    }
                    const nextEntry = entryByInstanceId.get(decoded.instanceId);
                    const nextReasoning = nextEntry
                      ? resolveModelReasoningChoicesForPicker({
                          driverKind: nextEntry.driverKind,
                          modelSlug: decoded.slug,
                          models: nextEntry.models,
                        })
                      : null;
                    const defaultEffort = nextReasoning
                      ? pickEffortIdForTierRank(nextReasoning, TIER_RANK_BY_ID[tierId])
                      : null;
                    setCustomEffortTierMapping(tierId, {
                      instanceId: decoded.instanceId,
                      model: decoded.slug,
                      effort: defaultEffort,
                    });
                  }}
                  className="h-6 min-w-0 flex-1 cursor-pointer truncate rounded-md border border-border/65 bg-background/80 px-1.5 text-2xs font-medium text-foreground outline-none transition-colors focus:border-primary/60"
                >
                  <option value="">{gt("Unassigned...")}</option>
                  {modelMissingInCatalog && mapping ? (
                    <option value={selectedModelVal}>
                      {gt("{model} (Unavailable)", { model: mapping.model })}
                    </option>
                  ) : null}
                  {groupedByInstance.map((group) => (
                    <optgroup key={group.label} label={group.label}>
                      {group.items.map((item) => (
                        <option key={item.key} value={item.key}>
                          {item.displayName}
                        </option>
                      ))}
                    </optgroup>
                  ))}
                </select>
              </div>

              {/* Target model's real dynamic effort selector */}
              {mapping && reasoning && reasoning.choices.length > 0 ? (
                <select
                  aria-label={gt("{tier} target effort", { tier: meta.label })}
                  data-custom-effort-tier-effort={tierId}
                  value={mapping.effort ?? reasoning.defaultValue ?? ""}
                  onChange={(event) => {
                    const nextEffort = event.target.value.trim() || null;
                    setCustomEffortTierMapping(tierId, {
                      ...mapping,
                      effort: nextEffort,
                    });
                  }}
                  className="h-6 w-18 shrink-0 cursor-pointer truncate rounded-md border border-border/65 bg-background/80 px-1 text-2xs font-medium text-foreground outline-none transition-colors focus:border-primary/60"
                >
                  {reasoning.choices.map((choice) => {
                    const { tickLabel } = formatEffortTickLabel(choice.id, choice.label);
                    return (
                      <option key={choice.id} value={choice.id}>
                        {tickLabel}
                      </option>
                    );
                  })}
                </select>
              ) : (
                <span
                  data-custom-effort-tier-effort-none={tierId}
                  className="inline-flex h-6 w-18 shrink-0 items-center justify-center rounded-md border border-border/45 bg-muted/35 text-3xs text-muted-foreground"
                >
                  {mapping ? gt("Default") : "-"}
                </span>
              )}

              {/* Quick remove single tier */}
              {mapping ? (
                <button
                  type="button"
                  onClick={() => setCustomEffortTierMapping(tierId, null)}
                  aria-label={gt("Clear {tier}", { tier: meta.label })}
                  className="inline-flex size-5 shrink-0 cursor-pointer items-center justify-center rounded text-muted-foreground/75 transition-colors hover:bg-destructive/12 hover:text-destructive"
                >
                  <Trash2Icon className="size-3" aria-hidden="true" />
                </button>
              ) : (
                <span className="size-5 shrink-0" aria-hidden="true" />
              )}
            </div>
          );
        })}
      </div>
    </div>
  );
});
