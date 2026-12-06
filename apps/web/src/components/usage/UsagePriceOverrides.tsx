import { useAtomValue } from "@effect/atom-react";
import {
  AuthSettingsWriteScope,
  type EnvironmentId,
  sessionGrantsScope,
} from "@prismux/core-contracts";
import {
  DEFAULT_USD_TO_CNY_RATE,
  type UsageCurrency,
} from "@prismux/core-shared/usageFormat";
import { ChevronDownIcon, PlusIcon, RotateCcwIcon, SparklesIcon, XIcon } from "lucide-react";
import { AsyncResult, Atom } from "effect/reactivity";
import { msg, T, useGT, useMessages, Var } from "gt-react";
import { useRef, useState } from "react";

import { cn } from "../../lib/utils";
import { environmentPresentations } from "../../state/presentation";
import { serverEnvironment } from "../../state/server";
import { environmentSession, readEnvironmentScope } from "../../state/session";
import { useAtomCommand } from "../../state/use-atom-command";
import type { EnvironmentUsageStatus } from "../../state/usage";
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
import { Input } from "../ui/input";
import { Label } from "../ui/label";
import { Menu, MenuCheckboxItem, MenuItem, MenuPopup, MenuSeparator, MenuTrigger } from "../ui/menu";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "../ui/table";
import { Toggle, ToggleGroup } from "../ui/toggle-group";
import { Tooltip, TooltipTrigger, TooltipPopup } from "../ui/tooltip";
import { isUsagePriceEdit, USAGE_PRICE_FIELDS } from "./usagePriceForm";
import {
  isEmptyUsagePriceDraft,
  usageAliasCell,
  usagePriceCell,
  usagePriceTableChanges,
  usagePriceTableErrors,
  type UsagePriceDraft,
  type UsagePriceField,
} from "./usagePriceTable";
import {
  writeUsagePrices,
  type UsagePriceTarget,
  type UsagePriceWriteResult,
} from "./usagePriceTargets";
import {
  OFFICIAL_MODEL_PRICING_PRESETS,
  convertCurrencyRateStringToUsd,
  convertUsdRateStringToCurrency,
  formatPresetRateNumber,
  type OfficialModelPricingPreset,
} from "./usagePricingPresets";

const PRESET_VENDORS = [
  ...new Set(OFFICIAL_MODEL_PRICING_PRESETS.map((preset) => preset.vendor)),
];

function convertDraftsCurrency(
  drafts: readonly UsagePriceDraft[],
  fromCurrency: UsageCurrency,
  toCurrency: UsageCurrency,
): readonly UsagePriceDraft[] {
  if (fromCurrency === toCurrency) return drafts;
  const convert =
    toCurrency === "CNY"
      ? (value: string) => convertUsdRateStringToCurrency(value, "CNY")
      : (value: string) => convertCurrencyRateStringToUsd(value, "CNY");
  return drafts.map((draft) => {
    const nextValues: Partial<Record<UsagePriceField, string>> = {};
    for (const [key, value] of Object.entries(draft.values) as Array<[UsagePriceField, string]>) {
      nextValues[key] = convert(value);
    }
    return { ...draft, values: nextValues };
  });
}

function presetToDisplayValues(
  preset: OfficialModelPricingPreset,
  currency: UsageCurrency,
): Partial<Record<UsagePriceField, string>> {
  const source = currency === "CNY" ? preset.cny : preset.usd;
  return {
    inputCostPerMillionTokens: formatPresetRateNumber(source.inputCostPerMillionTokens),
    outputCostPerMillionTokens: formatPresetRateNumber(source.outputCostPerMillionTokens),
    ...(source.cacheReadCostPerMillionTokens === undefined
      ? {}
      : {
          cacheReadCostPerMillionTokens: formatPresetRateNumber(
            source.cacheReadCostPerMillionTokens,
          ),
        }),
    ...(source.cacheWriteCostPerMillionTokens === undefined
      ? {}
      : {
          cacheWriteCostPerMillionTokens: formatPresetRateNumber(
            source.cacheWriteCostPerMillionTokens,
          ),
        }),
  };
}

const priceTargetsAtom = Atom.make((get): readonly UsagePriceTarget[] =>
  [...get(environmentPresentations.presentationsAtom)].map(([environmentId, environment]) => {
    const settings = get(serverEnvironment.settingsValueAtom(environmentId));
    const session = get(environmentSession.sessionStateAtom(environmentId));
    const sessionData = AsyncResult.getOrElse(session, () => null);
    const access =
      session._tag === "Failure"
        ? "denied"
        : sessionData === null
          ? session.waiting
            ? "pending"
            : "denied"
          : sessionGrantsScope(sessionData, AuthSettingsWriteScope)
            ? "granted"
            : "denied";
    return {
      environmentId,
      label: environment.entry.target.label,
      prices: settings?.usagePriceOverrides ?? null,
      aliases:
        environment.serverConfig?.environment.capabilities.usageModelAliases === true
          ? (settings?.usageModelAliases ?? null)
          : null,
      unavailable:
        environment.connection.phase !== "connected"
          ? msg("Offline")
          : settings === null
            ? msg("Prices not loaded")
            : access === "pending"
              ? msg("Checking permissions…")
              : access === "denied"
                ? msg("Read-only access")
                : null,
    };
  }),
);

type SaveAttempt = {
  readonly drafts: readonly UsagePriceDraft[];
  readonly destinations: readonly {
    readonly environmentId: EnvironmentId;
    readonly label: string;
  }[];
  readonly results: ReadonlyMap<
    EnvironmentId,
    UsagePriceWriteResult | { readonly status: "saving" }
  >;
};

export function UsagePriceOverrides({
  usage,
  initialSelectedEnvironmentIds,
  initialModel,
  currency,
  onCurrencyChange,
  onOpenChange,
}: {
  readonly usage: readonly EnvironmentUsageStatus[];
  readonly initialSelectedEnvironmentIds: ReadonlySet<EnvironmentId> | null;
  readonly initialModel?: string | undefined;
  readonly currency?: UsageCurrency | undefined;
  readonly onCurrencyChange?: ((currency: UsageCurrency) => void) | undefined;
  readonly onOpenChange: (open: boolean) => void;
}) {
  const gt = useGT();
  const messages = useMessages();
  const [localCurrency, setLocalCurrency] = useState<UsageCurrency>(currency ?? "USD");
  const activeCurrency: UsageCurrency = currency ?? localCurrency;
  const [presetVendor, setPresetVendor] = useState<string>("all");
  const environments = useAtomValue(priceTargetsAtom).map((target) =>
    target.unavailable === null ? target : { ...target, unavailable: messages(target.unavailable) },
  );
  const [selectedIds, setSelectedIds] = useState(initialSelectedEnvironmentIds);
  const selected = environments.filter(
    (environment) => selectedIds === null || selectedIds.has(environment.environmentId),
  );
  const [drafts, setDrafts] = useState<readonly UsagePriceDraft[]>(() =>
    initialModel === undefined ||
    selected.some(
      (environment) =>
        Object.hasOwn(environment.prices ?? {}, initialModel) ||
        Object.hasOwn(environment.aliases ?? {}, initialModel),
    )
      ? []
      : [{ id: "new:initial", model: initialModel, isNew: true, values: {} }],
  );
  const [pending, setPending] = useState(false);
  const [attempt, setAttempt] = useState<SaveAttempt | null>(null);
  const focusRowRef = useRef<string | null>(null);
  const nextRowId = useRef(0);
  const updateSettings = useAtomCommand(serverEnvironment.updateSettings, { reportFailure: false });
  const customModels = [
    ...new Set(
      selected.flatMap((environment) => [
        ...Object.keys(environment.prices ?? {}),
        ...Object.keys(environment.aliases ?? {}),
      ]),
    ),
  ].sort();
  const models = [
    ...new Set([
      ...customModels,
      ...OFFICIAL_MODEL_PRICING_PRESETS.map((preset) => preset.model),
      ...usage
        .filter((environment) =>
          selected.some((target) => target.environmentId === environment.environmentId),
        )
        .flatMap((environment) => environment.summary?.buckets.map((bucket) => bucket.model) ?? []),
    ]),
  ].sort();
  const filteredPresets =
    presetVendor === "all"
      ? OFFICIAL_MODEL_PRICING_PRESETS
      : OFFICIAL_MODEL_PRICING_PRESETS.filter((preset) => preset.vendor === presetVendor);
  const newModels = new Set(
    drafts.filter((draft) => draft.isNew).map((draft) => draft.model.trim()),
  );
  const rows: readonly UsagePriceDraft[] = [
    ...customModels
      .filter((model) => attempt === null || !newModels.has(model))
      .map(
        (model) =>
          drafts.find((draft) => draft.id === `model:${model}`) ?? {
            id: `model:${model}`,
            model,
            isNew: false,
            values: {},
          },
      ),
    ...drafts.filter((draft) => draft.isNew),
  ];
  const stagedDrafts = drafts.filter((draft) => !isEmptyUsagePriceDraft(draft));
  const stagedDraftsUsd =
    activeCurrency === "USD"
      ? stagedDrafts
      : convertDraftsCurrency(stagedDrafts, activeCurrency, "USD");
  const errors = usagePriceTableErrors(selected, stagedDraftsUsd, messages);
  // New rows still block Save, but show a price error only once a price or mapping is typed.
  const awaitingPrice = new Set<string>();
  for (const draft of stagedDrafts) {
    if (!draft.isNew) continue;
    if (draft.model.trim() === "") errors.set(draft.id, gt("Enter a model ID."));
    else if (
      attempt === null &&
      (customModels.includes(draft.model.trim()) ||
        drafts.some((other) => other.id !== draft.id && other.model.trim() === draft.model.trim()))
    )
      errors.set(draft.id, gt("This model already has a row. Edit its prices there."));
    else if (
      (draft.alias ?? "").trim() === "" &&
      Object.values(draft.values).every((value) => value.trim() === "")
    )
      awaitingPrice.add(draft.id);
  }
  const failedDestinations =
    attempt?.destinations.filter(
      (destination) => attempt.results.get(destination.environmentId)?.status === "failed",
    ) ?? [];
  const locked = pending || failedDestinations.length > 0;
  const hasChanges = stagedDrafts.length > 0;
  const destinationLabel =
    selected.length === 1
      ? selected[0]!.label
      : gt("{count, plural, one {{count} environments} other {{count} environments}}", {
          count: selected.length,
        });
  const selectionLabel = selectedIds === null ? gt("All environments") : destinationLabel;
  const discard = () => {
    setDrafts([]);
    setAttempt(null);
  };
  const selectEnvironments = (ids: ReadonlySet<EnvironmentId> | null) => {
    setSelectedIds(ids);
    setAttempt(null);
  };
  const updateDraft = (draft: UsagePriceDraft) => {
    setDrafts((previous) =>
      previous.some((entry) => entry.id === draft.id)
        ? previous.map((entry) => (entry.id === draft.id ? draft : entry))
        : [...previous, draft],
    );
    setAttempt(null);
  };
  const matchesSaved = (
    row: UsagePriceDraft,
    cell: { value: string; placeholder: string },
    value: string,
  ) =>
    !row.isNew &&
    cell.placeholder !== gt("Mixed") &&
    cell.placeholder !== gt("Unavailable") &&
    value === cell.value;
  const updateOrDropDraft = (draft: UsagePriceDraft) => {
    if (!draft.isNew && Object.keys(draft.values).length === 0 && draft.alias === undefined)
      setDrafts((previous) => previous.filter((entry) => entry.id !== draft.id));
    else updateDraft(draft);
  };
  const selectCurrency = (nextCurrency: UsageCurrency) => {
    if (nextCurrency === activeCurrency) return;
    setDrafts((previous) => convertDraftsCurrency(previous, activeCurrency, nextCurrency));
    setLocalCurrency(nextCurrency);
    onCurrencyChange?.(nextCurrency);
    setAttempt(null);
  };
  const applyOfficialPresets = (
    presetsToApply: readonly OfficialModelPricingPreset[],
    presetCurrency: UsageCurrency,
  ) => {
    setDrafts((previous) => {
      const converted = convertDraftsCurrency(previous, activeCurrency, presetCurrency);
      const next = [...converted];
      for (const preset of presetsToApply) {
        const displayValues = presetToDisplayValues(preset, presetCurrency);
        const existingCustom = customModels.includes(preset.model);
        const existingIndex = next.findIndex(
          (entry) =>
            (existingCustom && entry.id === `model:${preset.model}`) ||
            entry.model.trim() === preset.model,
        );
        if (existingIndex >= 0) {
          const current = next[existingIndex]!;
          next[existingIndex] = {
            ...current,
            removed: false,
            values: { ...current.values, ...displayValues },
          };
        } else {
          const id = existingCustom ? `model:${preset.model}` : `new:${nextRowId.current++}`;
          next.push({
            id,
            model: preset.model,
            isNew: !existingCustom,
            values: displayValues,
          });
        }
      }
      return next;
    });
    if (presetCurrency !== activeCurrency) {
      setLocalCurrency(presetCurrency);
      onCurrencyChange?.(presetCurrency);
    }
    setAttempt(null);
  };
  const editCell = (row: UsagePriceDraft, field: UsagePriceField, value: string) => {
    const values = { ...row.values, [field]: value };
    const originalUsd = usagePriceCell(selected, row.model, field, messages);
    const originalDisplay = {
      ...originalUsd,
      value: convertUsdRateStringToCurrency(originalUsd.value, activeCurrency),
    };
    if (matchesSaved(row, originalDisplay, value)) delete values[field];
    updateOrDropDraft({ ...row, values });
  };
  const editAlias = (row: UsagePriceDraft, value: string) => {
    const { alias: _alias, ...rest } = row;
    const original = usageAliasCell(selected, row.model, messages);
    updateOrDropDraft(matchesSaved(row, original, value) ? rest : { ...rest, alias: value });
  };
  const save = async (retry = false) => {
    if (pending) return;
    const destinations = retry ? failedDestinations : selected;
    const edits = retry && attempt ? attempt.drafts : stagedDraftsUsd;
    if (destinations.length === 0 || edits.length === 0) return;
    const targets = destinations.map(
      (destination) =>
        environments.find(
          (environment) => environment.environmentId === destination.environmentId,
        ) ?? {
          ...destination,
          prices: null,
          aliases: null,
          unavailable: gt("Environment removed"),
        },
    );
    const changes = new Map(
      targets.map((target) => [
        target.environmentId,
        usagePriceTableChanges(target, edits, messages),
      ]),
    );
    setPending(true);
    setAttempt((previous) => ({
      drafts: edits,
      destinations: retry && previous ? previous.destinations : targets,
      results: new Map([
        ...(retry && previous ? previous.results : []),
        ...targets.map((target) => [target.environmentId, { status: "saving" } as const] as const),
      ]),
    }));
    let failed = false;
    await writeUsagePrices({
      targets: targets.map((target) => ({
        ...target,
        unavailable:
          target.unavailable ?? [...changes.get(target.environmentId)!.errors.values()][0] ?? null,
      })),
      changes: new Map([...changes].map(([id, plan]) => [id, plan.changes])),
      write: async (input) =>
        readEnvironmentScope(input.environmentId, AuthSettingsWriteScope)
          ? updateSettings(input)
          : { _tag: "Failure" },
      onResult: (environmentId, result) => {
        if (result.status === "failed") failed = true;
        setAttempt((previous) =>
          previous === null
            ? null
            : { ...previous, results: new Map(previous.results).set(environmentId, result) },
        );
      },
    });
    setPending(false);
    if (!failed) setDrafts([]);
  };

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!pending) onOpenChange(open);
      }}
    >
      <DialogPopup className="max-w-4xl">
        <DialogHeader>
          <DialogTitle>
            <T>Custom model prices</T>
          </DialogTitle>
          <DialogDescription>
            <T>
              Prices and mappings apply to all past and future usage on the environments you select.
            </T>
          </DialogDescription>
        </DialogHeader>
        <DialogPanel>
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex min-w-0 items-center gap-2">
              <Label id="usage-prices-apply-label" className="shrink-0">
                <T>Apply to</T>
              </Label>
              <Menu>
                <MenuTrigger
                  render={<Button variant="outline" size="sm" className="min-w-0" />}
                  aria-labelledby="usage-prices-apply-label usage-prices-selection"
                  disabled={pending || hasChanges}
                >
                  <span id="usage-prices-selection" className="truncate">
                    {selectionLabel}
                  </span>
                  <ChevronDownIcon className="size-3.5 shrink-0" aria-hidden />
                </MenuTrigger>
                <MenuPopup align="start">
                  <MenuCheckboxItem
                    checked={selectedIds === null}
                    closeOnClick={false}
                    onCheckedChange={(checked) => selectEnvironments(checked ? null : new Set())}
                  >
                    <T>All environments</T>
                  </MenuCheckboxItem>
                  <MenuSeparator />
                  {environments.map((environment) => (
                    <MenuCheckboxItem
                      key={environment.environmentId}
                      checked={selectedIds === null || selectedIds.has(environment.environmentId)}
                      closeOnClick={false}
                      onCheckedChange={(checked) => {
                        const next = new Set(selected.map((target) => target.environmentId));
                        if (checked) next.add(environment.environmentId);
                        else next.delete(environment.environmentId);
                        selectEnvironments(next.size === environments.length ? null : next);
                      }}
                    >
                      <span className="flex min-w-0 items-center gap-3">
                        <span className="min-w-0 flex-1 truncate">{environment.label}</span>
                        {environment.unavailable ? (
                          <span className="text-xs text-muted-foreground">
                            {environment.unavailable}
                          </span>
                        ) : null}
                      </span>
                    </MenuCheckboxItem>
                  ))}
                </MenuPopup>
              </Menu>
            </div>
            <div className="flex flex-wrap items-center gap-2">
              <ToggleGroup
                aria-label={gt("Billing currency")}
                variant="segmented"
                value={[activeCurrency]}
                onValueChange={(next) => {
                  const value = next[0];
                  if (value === "USD" || value === "CNY") selectCurrency(value);
                }}
              >
                <Toggle value="USD" disabled={pending}>
                  {gt("USD ($)")}
                </Toggle>
                <Toggle value="CNY" disabled={pending}>
                  {gt("CNY (¥)")}
                </Toggle>
              </ToggleGroup>
              <span className="text-xs text-muted-foreground">
                {activeCurrency === "CNY" ? (
                  <T>CNY / million tokens</T>
                ) : (
                  <T>USD / million tokens</T>
                )}
              </span>
            </div>
          </div>
          {selected.length > 0 ? (
            <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-border/70 bg-muted/25 px-3 py-2">
              <div className="flex flex-wrap items-center gap-2">
                <span className="inline-flex items-center gap-1.5 text-xs font-medium text-foreground">
                  <SparklesIcon className="size-3.5 text-muted-foreground" aria-hidden />
                  <T>Official pricing presets</T>
                </span>
                <Select
                  value={presetVendor}
                  onValueChange={(value) => {
                    if (value) setPresetVendor(value);
                  }}
                >
                  <SelectTrigger
                    aria-label={gt("Preset vendor")}
                    size="compact"
                    className="w-auto min-w-28"
                    disabled={locked}
                  >
                    <SelectValue>
                      {presetVendor === "all"
                        ? gt("All vendors ({count})", {
                            count: OFFICIAL_MODEL_PRICING_PRESETS.length,
                          })
                        : presetVendor}
                    </SelectValue>
                  </SelectTrigger>
                  <SelectPopup align="start">
                    <SelectItem value="all">
                      {gt("All vendors ({count})", {
                        count: OFFICIAL_MODEL_PRICING_PRESETS.length,
                      })}
                    </SelectItem>
                    {PRESET_VENDORS.map((vendor) => (
                      <SelectItem key={vendor} value={vendor}>
                        {vendor}
                      </SelectItem>
                    ))}
                  </SelectPopup>
                </Select>
                <Menu>
                  <MenuTrigger
                    render={<Button variant="outline" size="xs" />}
                    disabled={locked}
                  >
                    <span>
                      <T>Pick model</T>
                    </span>
                    <ChevronDownIcon className="size-3 shrink-0" aria-hidden />
                  </MenuTrigger>
                  <MenuPopup align="start" className="max-h-72 overflow-y-auto">
                    {filteredPresets.map((preset) => {
                      const rate = activeCurrency === "CNY" ? preset.cny : preset.usd;
                      const symbol = activeCurrency === "CNY" ? "¥" : "$";
                      return (
                        <MenuItem
                          key={preset.model}
                          onClick={() => applyOfficialPresets([preset], activeCurrency)}
                        >
                          <span className="flex w-full items-center justify-between gap-4">
                            <span className="font-mono text-xs">{preset.model}</span>
                            <span className="text-2xs text-muted-foreground tabular-nums">
                              {`${symbol}${formatPresetRateNumber(rate.inputCostPerMillionTokens)} / ${symbol}${formatPresetRateNumber(rate.outputCostPerMillionTokens)}`}
                            </span>
                          </span>
                        </MenuItem>
                      );
                    })}
                  </MenuPopup>
                </Menu>
              </div>
              <div className="flex flex-wrap items-center gap-1.5">
                <Button
                  size="xs"
                  variant={activeCurrency === "USD" ? "secondary" : "outline"}
                  disabled={locked}
                  onClick={() => applyOfficialPresets(filteredPresets, "USD")}
                >
                  <T>Apply official USD</T>
                </Button>
                <Button
                  size="xs"
                  variant={activeCurrency === "CNY" ? "secondary" : "outline"}
                  disabled={locked}
                  onClick={() => applyOfficialPresets(filteredPresets, "CNY")}
                >
                  <T>Apply official CNY</T>
                </Button>
              </div>
            </div>
          ) : null}
          {selected.length === 0 ? (
            <p className="text-sm text-muted-foreground">
              {environments.length === 0
                ? gt("Connect an environment to set model prices.")
                : gt("Select an environment to see and change its model prices.")}
            </p>
          ) : (
            <>
              <div className="min-w-0 overflow-hidden rounded-lg border border-border">
                <Table className="min-w-180 table-fixed" aria-label={gt("Custom model prices")}>
                  <colgroup>
                    <col className="w-[22%]" />
                    <col className="w-[18%]" />
                    {USAGE_PRICE_FIELDS.map((field) => (
                      <col key={field.key} />
                    ))}
                    <col className="w-10" />
                  </colgroup>
                  <TableHeader>
                    <TableRow>
                      <TableHead>
                        <T>Model ID</T>
                      </TableHead>
                      <TableHead>
                        <T>Map to</T>
                      </TableHead>
                      {USAGE_PRICE_FIELDS.map((field) => (
                        <TableHead key={field.key}>{messages(field.label)}</TableHead>
                      ))}
                      <TableHead>
                        <Button
                          size="icon-xs"
                          variant="ghost"
                          aria-label={gt("Add model price")}
                          disabled={locked}
                          onClick={() => {
                            const id = `new:${nextRowId.current++}`;
                            focusRowRef.current = id;
                            updateDraft({ id, model: "", isNew: true, values: {} });
                          }}
                        >
                          <PlusIcon aria-hidden />
                        </Button>
                      </TableHead>
                    </TableRow>
                  </TableHeader>
                  <TableBody>
                    {rows.length === 0 ? (
                      <TableRow>
                        <TableCell colSpan={7} className="text-center whitespace-normal">
                          <p className="py-6 text-muted-foreground">
                            {selected.some((environment) => environment.prices === null)
                              ? gt("Some environment prices are unavailable.")
                              : gt("No custom prices or mappings. Add a row to set one.")}
                          </p>
                        </TableCell>
                      </TableRow>
                    ) : (
                      rows.map((row) => {
                        const aliasCell = usageAliasCell(selected, row.model, messages);
                        const alias = (row.alias ?? aliasCell.value).trim();
                        const error = awaitingPrice.has(row.id) ? undefined : errors.get(row.id);
                        return (
                          <TableRow key={row.id} data-row-id={row.id}>
                            <TableCell className="whitespace-normal">
                              {row.isNew ? (
                                <Input
                                  size="compact"
                                  value={row.model}
                                  ref={(node) => {
                                    if (node && focusRowRef.current === row.id) {
                                      node.focus();
                                      focusRowRef.current = null;
                                    }
                                  }}
                                  aria-label={gt("New model ID")}
                                  aria-invalid={
                                    (row.model.trim() !== "" && error !== undefined) || undefined
                                  }
                                  list="usage-price-models"
                                  placeholder={gt("Model ID")}
                                  autoComplete="off"
                                  spellCheck={false}
                                  disabled={locked}
                                  onChange={(event) =>
                                    updateDraft({ ...row, model: event.target.value })
                                  }
                                />
                              ) : (
                                <span
                                  className={cn(
                                    "block break-all",
                                    row.removed && "text-muted-foreground line-through",
                                  )}
                                >
                                  {row.model}
                                </span>
                              )}
                              {error !== undefined &&
                              (row.model.trim() !== "" ||
                                Object.values(row.values).some((value) => value !== "")) ? (
                                <p role="alert" className="mt-1 text-xs text-destructive">
                                  {error}
                                </p>
                              ) : null}
                            </TableCell>
                            {row.removed ? (
                              <TableCell colSpan={5}>
                                <span className="text-muted-foreground">
                                  <T>Automatic pricing after saving</T>
                                </span>
                              </TableCell>
                            ) : (
                              <TableCell>
                                <Input
                                  size="compact"
                                  value={row.alias ?? aliasCell.value}
                                  aria-label={gt("Map {model} to model", {
                                    model: row.model || gt("new model"),
                                  })}
                                  list="usage-alias-models"
                                  placeholder={row.isNew ? gt("Optional") : aliasCell.placeholder}
                                  autoComplete="off"
                                  spellCheck={false}
                                  disabled={locked}
                                  onChange={(event) => editAlias(row, event.target.value)}
                                />
                              </TableCell>
                            )}
                            {row.removed ? null : alias !== "" ? (
                              <TableCell colSpan={4} className="whitespace-normal">
                                <span className="break-all text-muted-foreground">
                                  <T>
                                    Counted as <Var>{alias}</Var>
                                  </T>
                                </span>
                              </TableCell>
                            ) : (
                              USAGE_PRICE_FIELDS.map((field) => {
                                const cell = usagePriceCell(
                                  selected,
                                  row.model,
                                  field.key,
                                  messages,
                                );
                                const savedDisplayValue = convertUsdRateStringToCurrency(
                                  cell.value,
                                  activeCurrency,
                                );
                                const value =
                                  row.values[field.key] ?? (row.isNew ? "" : savedDisplayValue);
                                return (
                                  <TableCell key={field.key}>
                                    <Input
                                      size="compact"
                                      inputMode="decimal"
                                      aria-label={gt("{field} price for {model}", {
                                        field: messages(field.label),
                                        model: row.model || gt("new model"),
                                      })}
                                      value={value}
                                      placeholder={
                                        row.isNew
                                          ? field.optional
                                            ? gt("Input rate")
                                            : "0.00"
                                          : cell.placeholder
                                      }
                                      autoComplete="off"
                                      disabled={locked}
                                      font="mono"
                                      onChange={(event) => {
                                        if (isUsagePriceEdit(value, event.target.value))
                                          editCell(row, field.key, event.target.value);
                                      }}
                                    />
                                  </TableCell>
                                );
                              })
                            )}
                            <TableCell>
                              <Tooltip>
                                <TooltipTrigger
                                  render={<Button size="icon-xs" variant="ghost" />}
                                  disabled={locked}
                                  aria-label={
                                    row.removed
                                      ? gt("Undo reset for {model}", { model: row.model })
                                      : row.isNew
                                        ? gt("Remove new model")
                                        : gt("Reset price for {model} to automatic", {
                                            model: row.model,
                                          })
                                  }
                                  onClick={() => {
                                    if (row.isNew)
                                      setDrafts((previous) =>
                                        previous.filter((entry) => entry.id !== row.id),
                                      );
                                    else if (row.removed)
                                      updateOrDropDraft({ ...row, removed: false });
                                    else updateDraft({ ...row, removed: true });
                                  }}
                                >
                                  {row.isNew ? (
                                    <XIcon aria-hidden />
                                  ) : (
                                    <RotateCcwIcon aria-hidden />
                                  )}
                                </TooltipTrigger>
                                <TooltipPopup>
                                  {row.removed
                                    ? gt("Undo reset")
                                    : row.isNew
                                      ? gt("Remove row")
                                      : gt("Reset to automatic")}
                                </TooltipPopup>
                              </Tooltip>
                            </TableCell>
                          </TableRow>
                        );
                      })
                    )}
                  </TableBody>
                </Table>
              </div>
              <datalist id="usage-price-models">
                {models
                  .filter((model) => !customModels.includes(model))
                  .map((model) => (
                    <option key={model} value={model} />
                  ))}
              </datalist>
              <datalist id="usage-alias-models">
                {models
                  .filter((model) =>
                    selected.every(
                      (environment) => !Object.hasOwn(environment.aliases ?? {}, model),
                    ),
                  )
                  .map((model) => (
                    <option key={model} value={model} />
                  ))}
              </datalist>
              <p className="text-xs text-muted-foreground">
                {gt(
                  "Blank cache rates use the input price. Enter 0 for free tokens. A mapped model’s usage counts as the model it maps to.",
                )}
                {activeCurrency === "CNY"
                  ? ` ${gt("CNY values convert against USD storage at 1 USD = {rate} CNY; official CN vendor presets match native CNY list prices.", { rate: DEFAULT_USD_TO_CNY_RATE })}`
                  : ""}
                {selected.length > 1
                  ? ` ${gt("Mixed cells keep each environment’s rate until you edit them.")}`
                  : ""}
              </p>
            </>
          )}
          {attempt ? (
            <div role="status" className="grid gap-1 text-xs">
              {attempt.destinations.map((destination) => {
                const result = attempt.results.get(destination.environmentId);
                return (
                  <div key={destination.environmentId} className="flex justify-between gap-3">
                    <span className="truncate text-muted-foreground">{destination.label}</span>
                    <span
                      className={
                        result?.status === "failed"
                          ? "text-right text-destructive"
                          : "text-muted-foreground"
                      }
                    >
                      {result?.status === "failed"
                        ? gt("Not saved · {error}", { error: result.error })
                        : result?.status === "saved"
                          ? gt("Saved")
                          : gt("Saving…")}
                    </span>
                  </div>
                );
              })}
            </div>
          ) : null}
        </DialogPanel>
        <DialogFooter variant="bare" className="items-center sm:justify-between">
          <span className="text-xs text-muted-foreground">
            {hasChanges
              ? gt("Changes apply to {destination}", { destination: destinationLabel })
              : ""}
          </span>
          <div className="flex w-full flex-wrap justify-end gap-2 sm:w-auto">
            {hasChanges ? (
              <Button variant="ghost" disabled={pending} onClick={discard}>
                {failedDestinations.length > 0
                  ? gt("Discard pending changes")
                  : gt("Discard changes")}
              </Button>
            ) : null}
            <Button
              disabled={
                pending ||
                (!hasChanges && failedDestinations.length === 0) ||
                (failedDestinations.length === 0 && (errors.size > 0 || selected.length === 0))
              }
              onClick={() => void save(failedDestinations.length > 0)}
            >
              {pending
                ? gt("Saving…")
                : failedDestinations.length > 0
                  ? gt("Retry failed saves")
                  : gt("Save changes")}
            </Button>
          </div>
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}
