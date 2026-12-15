import type { ProviderDriverKind, ProviderInstanceId } from "@prismux/core-contracts";
import { T, useGT } from "gt-react";
import {
  ArrowLeftIcon,
  CheckIcon,
  ChevronRightIcon,
  RotateCcwIcon,
  SlidersHorizontalIcon,
  Trash2Icon,
} from "lucide-react";
import { type CSSProperties, memo, useState } from "react";
import { cn } from "~/lib/utils";
import { AgentBrandLogo, resolveProviderEntryDisplayName } from "../../prismux/agentBrand";
import { isProviderInstancePickerReady, type ProviderInstanceEntry } from "../../providerInstances";
import {
  Select,
  SelectGroup,
  SelectGroupLabel,
  SelectItem,
  SelectPopup,
  SelectTrigger,
} from "../ui/select";
import { Switch } from "../ui/switch";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";
import { composerFloatingLayerProps } from "./composerEventScope";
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

const UNASSIGNED_MODEL_SENTINEL = "__pmx_custom_tier_unassigned__";

const ACTIVE_TIER_ROW_STYLE: CSSProperties = {
  backgroundColor:
    "var(--pmx-accent-soft, color-mix(in srgb, var(--pmx-accent, var(--primary)) 10%, transparent))",
  borderColor:
    "var(--pmx-accent-border, color-mix(in srgb, var(--pmx-accent, var(--primary)) 34%, transparent))",
};

const OPEN_SELECT_TRIGGER_STYLE: CSSProperties = {
  backgroundColor:
    "var(--pmx-accent-soft, color-mix(in srgb, var(--pmx-accent, var(--primary)) 11%, transparent))",
  borderColor:
    "var(--pmx-accent-border, color-mix(in srgb, var(--pmx-accent, var(--primary)) 36%, transparent))",
};

const ACTIVE_SELECT_ITEM_STYLE: CSSProperties = {
  color: "var(--pmx-accent-text, var(--pmx-accent, var(--primary)))",
  backgroundColor:
    "var(--pmx-accent-soft, color-mix(in srgb, var(--pmx-accent, var(--primary)) 14%, transparent))",
};

const ACTIVE_CHECK_ICON_STYLE: CSSProperties = {
  color: "var(--pmx-accent-text, var(--pmx-accent, var(--primary)))",
};

interface SelectableModelRecord {
  readonly key: string;
  readonly instanceId: ProviderInstanceId;
  readonly driverKind: ProviderDriverKind;
  readonly providerName: string;
  readonly slug: string;
  readonly displayName: string;
  readonly entry: ProviderInstanceEntry;
}

interface GroupedModelSection {
  readonly instanceId: ProviderInstanceId;
  readonly label: string;
  readonly items: ReadonlyArray<SelectableModelRecord>;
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
  if (!raw || raw === UNASSIGNED_MODEL_SENTINEL) return null;
  const sep = raw.indexOf("\u0000");
  if (sep <= 0) return null;
  const instanceId = raw.slice(0, sep) as ProviderInstanceId;
  const slug = raw.slice(sep + 1);
  if (!slug) return null;
  return { instanceId, slug };
}

function SelectDirectionChevron(props: { readonly open: boolean }) {
  return (
    <ChevronRightIcon
      aria-hidden="true"
      data-custom-effort-select-chevron="true"
      data-chevron-direction={props.open ? "up" : "right"}
      className={cn(
        "-me-0.5 size-3 shrink-0 transition-transform duration-200 ease-out motion-reduce:transition-none",
        props.open ? "-rotate-90 text-foreground" : "rotate-0 text-muted-foreground/75",
      )}
    />
  );
}

function TierModelSelect(props: {
  readonly tierId: CustomEffortTierId;
  readonly tierLabel: string;
  readonly tierDotHex: string;
  readonly selectedValue: string;
  readonly selectedLabel: string;
  readonly selectedBrandId: ReturnType<typeof resolveModelRowBrandId> | null;
  readonly modelMissingInCatalog: boolean;
  readonly missingModelSlug: string | null;
  readonly groupedByInstance: ReadonlyArray<GroupedModelSection>;
  readonly onSelectValue: (nextRaw: string) => void;
}) {
  const gt = useGT();
  const [open, setOpen] = useState(false);
  const resolvedValue = props.selectedValue || UNASSIGNED_MODEL_SENTINEL;
  const isUnassigned = resolvedValue === UNASSIGNED_MODEL_SENTINEL;

  return (
    <Select
      modal={false}
      open={open}
      onOpenChange={setOpen}
      value={resolvedValue}
      onValueChange={(nextValue) => {
        if (typeof nextValue !== "string") return;
        props.onSelectValue(nextValue);
      }}
    >
      <SelectTrigger
        variant="soft"
        size="xs"
        data-custom-effort-tier-model={props.tierId}
        data-open={open ? "true" : "false"}
        aria-label={gt("{tier} tier model", { tier: props.tierLabel })}
        style={open ? OPEN_SELECT_TRIGGER_STYLE : undefined}
        icon={<SelectDirectionChevron open={open} />}
        className="min-w-0 flex-1"
      >
        <span
          className={cn(
            "flex min-w-0 flex-1 items-center gap-1.5 text-2xs font-medium",
            isUnassigned ? "text-muted-foreground" : "text-foreground",
          )}
        >
          {props.selectedBrandId ? (
            <AgentBrandLogo
              provider={props.selectedBrandId}
              size={14}
              className="shrink-0"
              iconClassName="text-foreground"
            />
          ) : (
            <span
              aria-hidden="true"
              className="size-2 shrink-0 rounded-full opacity-70"
              style={{ backgroundColor: props.tierDotHex }}
            />
          )}
          <span className="min-w-0 flex-1 truncate text-left">{props.selectedLabel}</span>
        </span>
      </SelectTrigger>

      <SelectPopup
        side="bottom"
        align="start"
        sideOffset={5}
        alignItemWithTrigger={false}
        matchTriggerWidth={false}
        data-model-picker-option-menu=""
        data-custom-effort-tier-model-popup={props.tierId}
        {...composerFloatingLayerProps}
        className="max-h-64 min-w-56 max-w-72"
      >
        <SelectItem
          value={UNASSIGNED_MODEL_SENTINEL}
          style={isUnassigned ? ACTIVE_SELECT_ITEM_STYLE : undefined}
        >
          <span className="flex min-w-0 items-center justify-between gap-2 text-2xs">
            <span className="flex min-w-0 items-center gap-2">
              <span
                aria-hidden="true"
                className="size-1.5 shrink-0 rounded-full opacity-60"
                style={{ backgroundColor: props.tierDotHex }}
              />
              <span
                className={cn(
                  "truncate",
                  isUnassigned ? "font-semibold" : "font-medium text-muted-foreground",
                )}
              >
                {gt("Unassigned...")}
              </span>
            </span>
            <CheckIcon
              aria-hidden="true"
              className={cn(
                "size-3 shrink-0 transition-opacity",
                isUnassigned ? "opacity-100" : "opacity-0",
              )}
              style={isUnassigned ? ACTIVE_CHECK_ICON_STYLE : undefined}
              strokeWidth={2.5}
            />
          </span>
        </SelectItem>

        {props.modelMissingInCatalog && props.missingModelSlug ? (
          <SelectItem value={props.selectedValue} style={ACTIVE_SELECT_ITEM_STYLE}>
            <span className="flex min-w-0 items-center justify-between gap-2 text-2xs">
              <span className="truncate font-semibold">
                {gt("{model} (Unavailable)", { model: props.missingModelSlug })}
              </span>
              <CheckIcon
                aria-hidden="true"
                className="size-3 shrink-0"
                style={ACTIVE_CHECK_ICON_STYLE}
                strokeWidth={2.5}
              />
            </span>
          </SelectItem>
        ) : null}

        {props.groupedByInstance.map((group) => (
          <SelectGroup key={group.instanceId}>
            <SelectGroupLabel>{group.label}</SelectGroupLabel>
            {group.items.map((item) => {
              const isCurrent = item.key === resolvedValue;
              const brandId = resolveModelRowBrandId({ slug: item.slug });
              return (
                <SelectItem
                  key={item.key}
                  value={item.key}
                  data-custom-effort-model-option={item.slug}
                  style={isCurrent ? ACTIVE_SELECT_ITEM_STYLE : undefined}
                >
                  <span className="flex min-w-0 items-center justify-between gap-2 text-2xs">
                    <span className="flex min-w-0 items-center gap-2">
                      <AgentBrandLogo
                        provider={brandId}
                        size={14}
                        className="shrink-0"
                        iconClassName="text-foreground"
                      />
                      <span
                        className={cn(
                          "min-w-0 flex-1 truncate",
                          isCurrent ? "font-semibold" : "font-medium",
                        )}
                      >
                        {item.displayName}
                      </span>
                    </span>
                    <CheckIcon
                      aria-hidden="true"
                      className={cn(
                        "size-3 shrink-0 transition-opacity",
                        isCurrent ? "opacity-100" : "opacity-0",
                      )}
                      style={isCurrent ? ACTIVE_CHECK_ICON_STYLE : undefined}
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
  );
}

function TierEffortSelect(props: {
  readonly tierId: CustomEffortTierId;
  readonly tierLabel: string;
  readonly value: string;
  readonly choices: ReadonlyArray<{ readonly id: string; readonly label: string }>;
  readonly onSelectEffort: (nextEffort: string) => void;
}) {
  const gt = useGT();
  const [open, setOpen] = useState(false);
  const currentChoice = props.choices.find((choice) => choice.id === props.value);
  const currentLabel = currentChoice
    ? formatEffortTickLabel(currentChoice.id, currentChoice.label).tickLabel
    : props.value
      ? formatEffortTickLabel(props.value).tickLabel
      : "-";

  return (
    <Select
      modal={false}
      open={open}
      onOpenChange={setOpen}
      value={props.value}
      onValueChange={(nextValue) => {
        if (typeof nextValue !== "string") return;
        props.onSelectEffort(nextValue);
      }}
    >
      <SelectTrigger
        variant="soft"
        size="xs"
        data-custom-effort-tier-effort={props.tierId}
        data-open={open ? "true" : "false"}
        aria-label={gt("{tier} target effort", { tier: props.tierLabel })}
        style={open ? OPEN_SELECT_TRIGGER_STYLE : undefined}
        icon={<SelectDirectionChevron open={open} />}
        className="w-19 shrink-0"
      >
        <span className="min-w-0 flex-1 truncate text-left text-2xs font-medium tabular-nums">
          {currentLabel}
        </span>
      </SelectTrigger>

      <SelectPopup
        side="bottom"
        align="end"
        sideOffset={5}
        alignItemWithTrigger={false}
        matchTriggerWidth={false}
        data-model-picker-option-menu=""
        data-custom-effort-tier-effort-popup={props.tierId}
        {...composerFloatingLayerProps}
        className="max-h-52 min-w-28"
      >
        {props.choices.map((choice) => {
          const { tickLabel } = formatEffortTickLabel(choice.id, choice.label);
          const isCurrent = choice.id === props.value;
          return (
            <SelectItem
              key={choice.id}
              value={choice.id}
              style={isCurrent ? ACTIVE_SELECT_ITEM_STYLE : undefined}
            >
              <span className="flex min-w-0 items-center justify-between gap-2 text-2xs">
                <span className={cn("truncate", isCurrent ? "font-semibold" : "font-medium")}>
                  {tickLabel}
                </span>
                <CheckIcon
                  aria-hidden="true"
                  className={cn(
                    "size-3 shrink-0 transition-opacity",
                    isCurrent ? "opacity-100" : "opacity-0",
                  )}
                  style={isCurrent ? ACTIVE_CHECK_ICON_STYLE : undefined}
                  strokeWidth={2.5}
                />
              </span>
            </SelectItem>
          );
        })}
      </SelectPopup>
    </Select>
  );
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
    {
      readonly instanceId: ProviderInstanceId;
      readonly label: string;
      readonly items: SelectableModelRecord[];
    }
  >();
  for (const item of selectableModels) {
    const existing = groupedMap.get(item.instanceId);
    if (existing) {
      existing.items.push(item);
    } else {
      groupedMap.set(item.instanceId, {
        instanceId: item.instanceId,
        label: item.providerName,
        items: [item],
      });
    }
  }
  const groupedByInstance: ReadonlyArray<GroupedModelSection> = [...groupedMap.values()];
  const selectableByKey = new Map(selectableModels.map((item) => [item.key, item] as const));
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
      <div className="flex h-10 shrink-0 items-center justify-between gap-2 border-b border-foreground/[0.08] px-2.5">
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
      <div className="flex shrink-0 items-center justify-between gap-2.5 border-b border-foreground/[0.07] bg-foreground/[0.025] px-3 py-2">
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
          const selectedRecord = selectedModelVal
            ? (selectableByKey.get(selectedModelVal) ?? null)
            : null;
          const modelBrandId = mapping ? resolveModelRowBrandId({ slug: mapping.model }) : null;
          const modelMissingInCatalog = mapping !== null && selectedRecord === null;
          const selectedModelLabel = !mapping
            ? gt("Unassigned...")
            : selectedRecord
              ? selectedRecord.displayName
              : gt("{model} (Unavailable)", { model: mapping.model });

          return (
            <div
              key={tierId}
              data-custom-effort-tier-row={tierId}
              style={isCurrentTier && mapping ? ACTIVE_TIER_ROW_STYLE : undefined}
              className={cn(
                "flex items-center gap-1.5 rounded-xl border px-2 py-1.5 transition-colors",
                isCurrentTier && mapping
                  ? "border-transparent"
                  : "border-foreground/[0.08] bg-foreground/[0.02] hover:border-foreground/[0.13] hover:bg-foreground/[0.035]",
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
                  "inline-flex h-6.5 w-12 shrink-0 items-center justify-center rounded-lg border text-2xs font-semibold tracking-tight transition-opacity",
                  meta.accentClass,
                  mapping ? "cursor-pointer hover:opacity-90" : "cursor-default opacity-60",
                )}
              >
                {meta.label}
              </button>

              {/* Prismux design-language model selector with brand logo & animated right->up chevron */}
              <TierModelSelect
                tierId={tierId}
                tierLabel={meta.label}
                tierDotHex={meta.dotHex}
                selectedValue={selectedModelVal}
                selectedLabel={selectedModelLabel}
                selectedBrandId={modelBrandId}
                modelMissingInCatalog={modelMissingInCatalog}
                missingModelSlug={mapping?.model ?? null}
                groupedByInstance={groupedByInstance}
                onSelectValue={(nextRaw) => {
                  const decoded = decodeModelValue(nextRaw);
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
              />

              {/* Target model's real dynamic effort selector */}
              {mapping && reasoning && reasoning.choices.length > 0 ? (
                <TierEffortSelect
                  tierId={tierId}
                  tierLabel={meta.label}
                  value={mapping.effort ?? reasoning.defaultValue ?? reasoning.choices[0]?.id ?? ""}
                  choices={reasoning.choices}
                  onSelectEffort={(nextRaw) => {
                    const nextEffort = nextRaw.trim() || null;
                    setCustomEffortTierMapping(tierId, {
                      ...mapping,
                      effort: nextEffort,
                    });
                  }}
                />
              ) : (
                <span
                  data-custom-effort-tier-effort-none={tierId}
                  className="inline-flex h-6.5 w-19 shrink-0 items-center justify-center rounded-lg border border-foreground/[0.06] bg-foreground/[0.025] text-3xs text-muted-foreground/80"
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
                  className="inline-flex size-5 shrink-0 cursor-pointer items-center justify-center rounded-md text-muted-foreground/75 transition-colors hover:bg-destructive/12 hover:text-destructive"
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
