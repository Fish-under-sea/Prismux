import { thrownErrorMessage } from "@prismux/client-runtime/errors";
import { m as resolveMessage } from "~/i18n/messages";
import { DshIcon } from "../Icons";
import { ProviderInstanceIcon } from "../chat/ProviderInstanceIcon";

import { Radio as RadioPrimitive } from "@base-ui/react/radio";
import { useAtomValue } from "@effect/atom-react";
import {
  ArrowUpCircleIcon,
  CheckIcon,
  ChevronDownIcon,
  ChevronRightIcon,
  ExternalLinkIcon,
} from "lucide-react";
import { useState, type ReactNode } from "react";
import { msg, T, useGT, useMessages, Var } from "gt-react";
import type { MessageResolver } from "../../i18n/messages";
import {
  deriveAvailableInstanceId,
  deriveInstanceId,
} from "@prismux/client-runtime/provider-instance-ids";
import { squashAtomCommandFailure } from "@prismux/client-runtime/state/runtime";
import type { ProviderClientDefinition } from "@prismux/provider-core/client";
import {
  type AcpRegistrySearchAgent,
  AuthProvidersManageScope,
  ProviderInstanceId,
  ProviderDriverKind,
  type EnvironmentId,
  type ProviderInstanceConfig,
  type ProviderInstanceEnvironmentVariable,
  isManagedDriverAllowed,
} from "@prismux/core-contracts";

import {
  useEnvironmentSettings,
  usePersistEnvironmentProviderInstanceMutation,
} from "../../hooks/useSettings";

import { cn } from "../../lib/utils";
import { managedInstanceLocks, useManagedPolicy } from "../../state/managedPolicy";
import { readEnvironmentScope, useEnvironmentScope } from "../../state/session";
import { Button } from "../ui/button";
import { ChatGptConnectionButton } from "./ChatGptConnectionButton";
import { Dialog } from "../ui/dialog";
import { Badge } from "../ui/badge";
import { Collapsible, CollapsiblePanel, CollapsibleTrigger } from "../ui/collapsible";
import { Input } from "../ui/input";
import { RadioGroup } from "../ui/radio-group";
import { toastManager } from "../ui/toast";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";
import { providerClients } from "./providerDriverMeta";
import { ProviderAccentColorPicker } from "./ProviderAccentColorPicker";
import { SettingsGroup } from "./SettingsGroup";
import { SettingsRow } from "./settingsLayout";
import { ProviderSettingsForm, deriveProviderSettingsFields } from "./ProviderSettingsForm";
import { WizardPanel, WizardPopup, WizardHeader, WizardFooter } from "../ui/wizard";
import {
  ADD_PROVIDER_WIZARD_STEPS,
  ACP_REGISTRY_WIZARD_STEPS,
  DSH_FEATURED_PRESET_INSERT_INDEX,
  DSH_FEATURED_PRESET_LABEL,
  LOCAL_ACP_WIZARD_STEPS,
  buildNewProviderInstanceConfig,
  filterSelectableProviderDrivers,
  orderFeaturedProviderDrivers,
  resolveAcpRegistryWizardNavigation,
  resolveWizardNavigation,
  selectPreferredLiveProvidersByDriver,
  shouldDefaultExpandAdvancedConfig,
  updateProviderIdentityDraft,
  type ProviderIdentityDraft,
  type WizardNavigation,
} from "./AddProviderInstanceDialog.logic";
import { AddProviderInstanceWizardSteps } from "./AddProviderInstanceWizardSteps";
import { AcpRegistrySearchStep, useAcpRegistrySearch } from "./AcpRegistrySearchStep";
import { ProviderWizardAuthenticationStep } from "./ProviderWizardAuthenticationStep";
import { resolveOfficialAcpRegistryIconUrl } from "./AcpRegistryIcon";
import { AddManagedCodexAccountDialog } from "./CodexSetupSection";
import { MultipleAccountsNote } from "./MultipleAccountsNote";
import { ProviderEnvironmentSection } from "./ProviderInstanceCard";
import { useSecretSources } from "./SecretSourceInput";
import { serverEnvironment } from "../../state/server";
import {
  DSH_LOCAL_ACP_PRESET,
  openSafeExternalHttpsFromAnchor,
  resolveAgentCliMeta,
  resolveSafeAgentHomepageUrl,
  validateSafeHttpsUrl,
} from "./prismuxProviderMeta";
import { AgentInstallPrompt } from "./AgentInstallPrompt";
import {
  getProviderVersionAdvisoryPresentation,
  getProviderVersionLabel,
  isProviderConfirmedNotInstalled,
} from "./providerStatus";
import { useCopyToClipboard } from "../../hooks/useCopyToClipboard";

const INSTANCE_ID_PATTERN = /^[a-zA-Z][a-zA-Z0-9_-]*$/;
const DEFAULT_DRIVER_KIND = ProviderDriverKind.make("codex");
const ACP_REGISTRY_DRIVER_KIND = ProviderDriverKind.make("acpRegistry");
const DSH_FEATURED_PRESET_VALUE = "preset:dsh";

const DEFAULT_DRIVER_OPTION = providerClients.definitions[0]!;
const DRIVER_OPTIONS = filterSelectableProviderDrivers(providerClients.definitions);
const FEATURED_DRIVER_OPTIONS = orderFeaturedProviderDrivers(
  DRIVER_OPTIONS.filter((option) => option.featured !== false),
);
const MORE_DRIVER_OPTIONS = DRIVER_OPTIONS.filter((option) => option.featured === false);
const EMPTY_CONFIG_DRAFT: Record<string, unknown> = {};
function validateInstanceId(
  id: string,
  existing: ReadonlySet<string>,
  resolve: MessageResolver,
): string | null {
  if (id.length === 0) return resolve(msg("Instance ID is required."));
  if (id.length > 64) return resolve(msg("Instance ID must be 64 characters or fewer."));
  if (!INSTANCE_ID_PATTERN.test(id)) {
    return resolve(
      msg("Instance ID must start with a letter and use only letters, digits, '-', or '_'."),
    );
  }
  if (existing.has(id)) return resolve(msg("An instance named ''{id}'' already exists.", { id }));
  return null;
}

interface FeaturedLocalPresetOption {
  readonly insertAtIndex: number;
  readonly value: string;
  readonly label: string;
  readonly commandBadge: string;
  readonly icon: ReactNode;
}

function ProviderOptionGrid({
  options,
  value,
  disabled,
  onValueChange,
  liveProvidersByDriver,
  onCopyUpdateCommand,
  featuredPresetOption,
  ...labelProps
}: {
  readonly options: ReadonlyArray<ProviderClientDefinition>;
  readonly value: string;
  readonly disabled: boolean;
  readonly onValueChange: (value: string) => void;
  readonly liveProvidersByDriver?: ReadonlyMap<
    string,
    import("@prismux/core-contracts").ServerProvider
  >;
  readonly onCopyUpdateCommand?: (command: string, label: string) => void;
  readonly featuredPresetOption?: FeaturedLocalPresetOption | null;
  readonly "aria-label"?: string;
  readonly "aria-labelledby"?: string;
}) {
  const gt = useGT();
  const m = useMessages();
  const presetInsertIndex = featuredPresetOption
    ? Math.max(0, Math.min(featuredPresetOption.insertAtIndex, options.length))
    : -1;
  const renderOptionCard = (option: ProviderClientDefinition) => {
    const liveProvider = liveProvidersByDriver?.get(option.driverKind);
    const isNotInstalled = isProviderConfirmedNotInstalled(liveProvider);
    const safeHomepageUrl = resolveSafeAgentHomepageUrl({
      driver: option.driverKind,
      displayName: option.label,
      documentationUrl: liveProvider?.setup?.documentationUrl ?? null,
    });
    const cliMeta = resolveAgentCliMeta({
      driver: option.driverKind,
      displayName: option.label,
    });
    const versionAdvisory = liveProvider
      ? getProviderVersionAdvisoryPresentation(
          liveProvider.versionAdvisory,
          liveProvider.compatibilityAdvisory,
          true,
          m,
        )
      : null;
    const updateCmd = versionAdvisory?.updateCommand ?? cliMeta?.updateCommandHint ?? null;
    const latestVerLabel = liveProvider?.versionAdvisory?.latestVersion
      ? getProviderVersionLabel(liveProvider.versionAdvisory.latestVersion)
      : null;
    const installedVerLabel = liveProvider?.version
      ? getProviderVersionLabel(liveProvider.version)
      : null;
    const updateTooltip =
      installedVerLabel && latestVerLabel
        ? gt("{installed} → {latest} · Copy official CLI update command: {command}", {
            installed: installedVerLabel,
            latest: latestVerLabel,
            command: updateCmd ?? "",
          })
        : gt("Copy official CLI update command: {command}", { command: updateCmd ?? "" });
    return (
      <RadioPrimitive.Root
        key={option.driverKind}
        value={option.driverKind}
        className="relative flex cursor-pointer flex-col gap-1.5 rounded-lg bg-card px-3 py-3 text-left text-muted-foreground outline-none ring-1 ring-black/5 hover:bg-muted focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring data-checked:bg-primary/8 data-checked:text-foreground data-checked:ring-2 data-checked:ring-inset data-checked:ring-primary data-checked:hover:bg-primary/8 dark:bg-white/3 dark:ring-white/5 dark:hover:bg-white/5 dark:data-checked:bg-primary/15 dark:data-checked:ring-primary dark:data-checked:hover:bg-primary/15"
      >
        <div className="flex w-full items-center gap-3">
          <ProviderInstanceIcon
            driverKind={option.driverKind}
            displayName={option.label}
            iconClassName="size-4"
          />
          <span className="min-w-0 flex-1 truncate text-sm font-medium text-foreground">
            {option.label}
          </span>
          {versionAdvisory && updateCmd ? (
            <Tooltip>
              <TooltipTrigger
                render={
                  <button
                    type="button"
                    onClick={(event) => {
                      event.stopPropagation();
                      onCopyUpdateCommand?.(updateCmd, option.label);
                    }}
                    className="inline-flex h-5 shrink-0 items-center gap-1 rounded-full border border-primary/35 bg-primary/10 px-1.5 text-2xs font-medium text-primary hover:bg-primary/20 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
                  >
                    <ArrowUpCircleIcon className="size-3 shrink-0" />
                    <span className="tabular-nums">{latestVerLabel ?? gt("Update")}</span>
                  </button>
                }
              />
              <TooltipPopup side="top">{updateTooltip}</TooltipPopup>
            </Tooltip>
          ) : null}
          <RadioPrimitive.Indicator
            className="grid size-5 shrink-0 place-items-center rounded-full bg-primary text-primary-foreground"
            aria-hidden
          >
            <CheckIcon className="size-3.5 shrink-0" />
          </RadioPrimitive.Indicator>
          {option.badgeLabel ? (
            <Badge variant="warning" size="sm">
              {option.badgeLabel}
            </Badge>
          ) : null}
        </div>
        {isNotInstalled ? (
          <div className="flex items-center justify-between gap-2 pl-7 text-2xs">
            <span className="text-muted-foreground">{gt("CLI not installed")}</span>
            {safeHomepageUrl ? (
              <a
                href={safeHomepageUrl}
                target="_blank"
                rel="noopener noreferrer"
                onClick={(event) => {
                  event.stopPropagation();
                  openSafeExternalHttpsFromAnchor(event);
                }}
                className="inline-flex items-center gap-0.5 font-medium text-primary underline-offset-2 hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
              >
                <span>{gt("Install guide")}</span>
                <ExternalLinkIcon className="size-3 shrink-0" />
              </a>
            ) : null}
          </div>
        ) : null}
      </RadioPrimitive.Root>
    );
  };
  const renderPresetCard = (preset: FeaturedLocalPresetOption) => (
    <RadioPrimitive.Root
      key={preset.value}
      value={preset.value}
      data-preset="dsh-local-acp"
      className="relative flex cursor-pointer flex-col gap-1.5 rounded-lg bg-card px-3 py-3 text-left text-muted-foreground outline-none ring-1 ring-black/5 hover:bg-muted focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring data-checked:bg-primary/8 data-checked:text-foreground data-checked:ring-2 data-checked:ring-inset data-checked:ring-primary data-checked:hover:bg-primary/8 dark:bg-white/3 dark:ring-white/5 dark:hover:bg-white/5 dark:data-checked:bg-primary/15 dark:data-checked:ring-primary dark:data-checked:hover:bg-primary/15"
    >
      <div className="flex w-full items-center gap-3">
        {preset.icon}
        <span className="min-w-0 flex-1 truncate text-sm font-medium text-foreground">
          {preset.label}
        </span>
        <Badge variant="outline" size="sm">
          {preset.commandBadge}
        </Badge>
        <RadioPrimitive.Indicator
          className="grid size-5 shrink-0 place-items-center rounded-full bg-primary text-primary-foreground"
          aria-hidden
        >
          <CheckIcon className="size-3.5 shrink-0" />
        </RadioPrimitive.Indicator>
      </div>
    </RadioPrimitive.Root>
  );

  const cards: Array<ReactNode> = [];
  for (let index = 0; index < options.length; index += 1) {
    if (featuredPresetOption && index === presetInsertIndex) {
      cards.push(renderPresetCard(featuredPresetOption));
    }
    cards.push(renderOptionCard(options[index]!));
  }
  if (featuredPresetOption && presetInsertIndex >= options.length) {
    cards.push(renderPresetCard(featuredPresetOption));
  }

  return (
    <RadioGroup
      {...labelProps}
      disabled={disabled}
      value={value}
      onValueChange={onValueChange}
      className="grid grid-cols-1 sm:grid-cols-2"
    >
      {cards}
    </RadioGroup>
  );
}

interface AddProviderInstanceDialogProps {
  readonly open: boolean;
  readonly environmentId: EnvironmentId;
  readonly environmentLabel: string;
  readonly onOpenChange: (open: boolean) => void;
  readonly onCreated?: (instanceId: ProviderInstanceId, driver: ProviderDriverKind) => void;
  /** Opens with "Show more" expanded, so the ACP Registry search is in view. */
  readonly showMoreProviders?: boolean;
}

export function AddProviderInstanceDialog({
  open,
  environmentId,
  environmentLabel,
  onOpenChange,
  onCreated,
  showMoreProviders: initialShowMoreProviders = false,
}: AddProviderInstanceDialogProps) {
  const gt = useGT();
  const m = useMessages();
  const settings = useEnvironmentSettings(environmentId);
  const liveProviders = useAtomValue(serverEnvironment.providersValueAtom(environmentId)) ?? [];
  const liveProvidersByDriver = selectPreferredLiveProvidersByDriver(liveProviders);
  const { copyToClipboard: copyCliUpdateCommand } = useCopyToClipboard<{ label: string }>({
    onCopy: ({ label: providerLabel }) => {
      toastManager.add({
        type: "success",
        title: gt("{provider} update command copied", { provider: providerLabel }),
        description: gt("Run it in your terminal to update the official CLI."),
      });
    },
  });
  const secretSources = useSecretSources(environmentId);
  const persistProviderInstance = usePersistEnvironmentProviderInstanceMutation(environmentId);
  const canManageProviders = useEnvironmentScope(environmentId, AuthProvidersManageScope);

  const [wizardStep, setWizardStep] = useState(0);
  const [addingChatGptAccount, setAddingChatGptAccount] = useState(false);
  // Drivers the administrator's policy leaves out are not offered at all.
  const managedPolicy = useManagedPolicy(environmentId);
  const featuredDriverOptions = FEATURED_DRIVER_OPTIONS.filter((option) =>
    isManagedDriverAllowed(managedPolicy, option.driverKind),
  );
  const moreDriverOptions = MORE_DRIVER_OPTIONS.filter((option) =>
    isManagedDriverAllowed(managedPolicy, option.driverKind),
  );
  const acpRegistryAllowed = isManagedDriverAllowed(managedPolicy, ACP_REGISTRY_DRIVER_KIND);
  const [driver, setDriver] = useState<ProviderDriverKind>(
    () =>
      (featuredDriverOptions[0] ?? moreDriverOptions[0])?.driverKind ??
      (acpRegistryAllowed ? ACP_REGISTRY_DRIVER_KIND : DEFAULT_DRIVER_KIND),
  );
  const [identityByDriver, setIdentityByDriver] = useState<Record<string, ProviderIdentityDraft>>(
    {},
  );
  const [selectedAcp, setSelectedAcp] = useState<AcpRegistrySearchAgent | null>(null);
  const [selectedFeaturedPreset, setSelectedFeaturedPreset] = useState<"dsh" | null>(null);
  const [localEnvironment, setLocalEnvironment] = useState<
    ReadonlyArray<ProviderInstanceEnvironmentVariable>
  >([]);
  const [isManualAcpConfiguration, setIsManualAcpConfiguration] = useState(false);
  const [showMoreProviders, setShowMoreProviders] = useState(initialShowMoreProviders);
  const [advancedConfigOpen, setAdvancedConfigOpen] = useState(false);
  const [configByDriver, setConfigByDriver] = useState<Record<string, Record<string, unknown>>>({});
  const [hasAttemptedSubmit, setHasAttemptedSubmit] = useState(false);
  const [isSaving, setIsSaving] = useState(false);
  const [createdInstanceId, setCreatedInstanceId] = useState<ProviderInstanceId | null>(null);

  // Reserve visible Codex/Claude default ids because they run before configuration; hidden defaults
  // and other unconfigured slots are available to reclaim.
  const hiddenDefaultIds = new Set<string>(settings.hiddenDefaultProviderInstances ?? []);
  const existingIds = new Set([
    ...(!hiddenDefaultIds.has("codex") ? ["codex"] : []),
    ...(!hiddenDefaultIds.has("claudeAgent") ? ["claudeAgent"] : []),
    ...Object.keys(settings.providerInstances ?? {}),
  ]);

  const driverOption = providerClients.get(driver) ?? DEFAULT_DRIVER_OPTION;
  const isAcpRegistry = driver === ACP_REGISTRY_DRIVER_KIND;
  const showRegistrySearch =
    !createdInstanceId &&
    !addingChatGptAccount &&
    wizardStep === 0 &&
    !(isAcpRegistry && isManualAcpConfiguration);
  // Searches while Show more is closed, so the fold opens on results.
  const registry = useAcpRegistrySearch(environmentId, showRegistrySearch);
  const isPreparingRegistryAgent = registry.preparingId !== null;
  const defaultIdentity: ProviderIdentityDraft = {
    label: driverOption.label,
    accentColor: "",
    instanceIdOverride: null,
  };
  const { label, accentColor, instanceIdOverride } = identityByDriver[driver] ?? defaultIdentity;
  const instanceId =
    instanceIdOverride ??
    deriveAvailableInstanceId(
      (candidateLabel) => {
        if (!candidateLabel.trim() || candidateLabel === driverOption.label) {
          return isAcpRegistry ? `${driver}_custom` : driver;
        }
        return deriveInstanceId(driver, candidateLabel);
      },
      label,
      existingIds,
    );
  const driverSettingsFields = deriveProviderSettingsFields(driverOption, undefined, m);
  const instanceIdError = validateInstanceId(instanceId, existingIds, m);
  const showInstanceIdError = hasAttemptedSubmit && instanceIdError !== null;
  const identityStep = 1;
  const previewLabel = label.trim() || gt("{provider} Workspace", { provider: driverOption.label });

  const configDraft = configByDriver[driver] ?? EMPTY_CONFIG_DRAFT;
  const isLocalAcp = isAcpRegistry && isManualAcpConfiguration && configDraft.source === "local";
  const localCommandPath =
    typeof configDraft.commandPath === "string" ? configDraft.commandPath.trim() : "";
  const manualAgentId = typeof configDraft.agentId === "string" ? configDraft.agentId.trim() : "";
  const acpSelectionError = isLocalAcp
    ? localCommandPath.length > 0
      ? null
      : gt("Executable is required.")
    : selectedAcp !== null || (isManualAcpConfiguration && manualAgentId.length > 0)
      ? null
      : gt("Select an ACP or configure one manually.");
  const wizardStepSummaries = isAcpRegistry
    ? ([
        selectedFeaturedPreset === "dsh"
          ? DSH_FEATURED_PRESET_LABEL
          : isLocalAcp
            ? gt("Local ACP command")
            : (selectedAcp?.name ?? (manualAgentId || null)),
        previewLabel,
        null,
      ] as const)
    : ([driverOption.label, previewLabel, null] as const);
  const setConfigDraft = (config: Record<string, unknown> | undefined) => {
    setConfigByDriver((existing) => {
      const next = { ...existing };
      if (config === undefined || Object.keys(config).length === 0) {
        delete next[driver];
      } else {
        next[driver] = config;
      }
      return next;
    });
  };
  const handleSelectDshLocalAcpPreset = () => {
    const nextInstanceId = deriveAvailableInstanceId(
      () => DSH_LOCAL_ACP_PRESET.instanceId,
      DSH_FEATURED_PRESET_LABEL,
      existingIds,
    );
    setSelectedFeaturedPreset("dsh");
    setDriver(ACP_REGISTRY_DRIVER_KIND);
    setSelectedAcp(null);
    setIsManualAcpConfiguration(true);
    setAdvancedConfigOpen(
      shouldDefaultExpandAdvancedConfig({
        isLocalAcp: true,
        selectedFeaturedPreset: "dsh",
      }),
    );
    setConfigByDriver((existing) => ({
      ...existing,
      [ACP_REGISTRY_DRIVER_KIND]: {
        source: "local",
        commandPath: DSH_LOCAL_ACP_PRESET.command,
        commandArgs: [...DSH_LOCAL_ACP_PRESET.args],
        homepageUrl: DSH_LOCAL_ACP_PRESET.homepageUrl,
      },
    }));
    setIdentityByDriver((existing) =>
      updateProviderIdentityDraft(existing, ACP_REGISTRY_DRIVER_KIND, {
        label: DSH_FEATURED_PRESET_LABEL,
        accentColor: "",
        instanceIdOverride: nextInstanceId,
      }),
    );
    setLocalEnvironment([]);
    setHasAttemptedSubmit(false);
  };
  const selectDriver = (value: string) => {
    if (value === DSH_FEATURED_PRESET_VALUE) {
      handleSelectDshLocalAcpPreset();
      return;
    }
    setSelectedFeaturedPreset(null);
    setDriver(ProviderDriverKind.make(value));
    setIsManualAcpConfiguration(false);
    setAdvancedConfigOpen(
      shouldDefaultExpandAdvancedConfig({
        isLocalAcp: false,
        selectedFeaturedPreset: null,
      }),
    );
    setHasAttemptedSubmit(false);
  };
  const setIdentityDraft = (update: Partial<ProviderIdentityDraft>) => {
    setIdentityByDriver((existing) => ({
      ...existing,
      [driver]: { ...(existing[driver] ?? defaultIdentity), ...update },
    }));
  };

  const applyWizardNavigation = (navigation: WizardNavigation) => {
    if (isSaving || isPreparingRegistryAgent || createdInstanceId) return;
    if (navigation.kind === "blocked") {
      setHasAttemptedSubmit(true);
    }
    if (isAcpRegistry && !isLocalAcp && navigation.kind === "navigate" && navigation.step === 2) {
      void handleSave();
      return;
    }
    setWizardStep(navigation.step);
  };

  const navigateToStep = (requestedStep: number) => {
    applyWizardNavigation(
      isAcpRegistry
        ? isLocalAcp
          ? resolveWizardNavigation(wizardStep, requestedStep, LOCAL_ACP_WIZARD_STEPS.length, {
              instanceIdError,
              prerequisite: { step: 0, error: acpSelectionError },
            })
          : resolveAcpRegistryWizardNavigation(wizardStep, requestedStep, {
              instanceIdError,
              selectionError: acpSelectionError,
            })
        : resolveWizardNavigation(wizardStep, requestedStep, ADD_PROVIDER_WIZARD_STEPS.length, {
            instanceIdError,
          }),
    );
  };

  const handleAcpPrepared = (agent: AcpRegistrySearchAgent) => {
    setSelectedFeaturedPreset(null);
    setDriver(ACP_REGISTRY_DRIVER_KIND);
    const nextLabel = agent.name;
    const registryIconUrl = resolveOfficialAcpRegistryIconUrl(agent.icon);
    const nextInstanceId = deriveAvailableInstanceId(
      (candidateLabel) => deriveInstanceId(ACP_REGISTRY_DRIVER_KIND, candidateLabel),
      nextLabel,
      existingIds,
    );
    setSelectedAcp(agent);
    setIsManualAcpConfiguration(false);
    setIdentityByDriver((existing) =>
      updateProviderIdentityDraft(existing, ACP_REGISTRY_DRIVER_KIND, {
        label: nextLabel,
        instanceIdOverride: nextInstanceId,
      }),
    );
    setConfigByDriver((existing) => ({
      ...existing,
      [ACP_REGISTRY_DRIVER_KIND]: {
        agentId: agent.id,
        distribution: "auto",
        ...(registryIconUrl ? { registryIconUrl } : {}),
      },
    }));
    setHasAttemptedSubmit(false);
    setWizardStep(1);
  };

  const handleManualAcpConfiguration = () => {
    setSelectedFeaturedPreset(null);
    setDriver(ACP_REGISTRY_DRIVER_KIND);
    setSelectedAcp(null);
    setIsManualAcpConfiguration(true);
    setAdvancedConfigOpen(true);
    setConfigByDriver((existing) => {
      const next = { ...existing };
      delete next[ACP_REGISTRY_DRIVER_KIND];
      return next;
    });
    setIdentityByDriver((existing) =>
      updateProviderIdentityDraft(existing, ACP_REGISTRY_DRIVER_KIND, {
        label: "",
        instanceIdOverride: null,
      }),
    );
    setHasAttemptedSubmit(false);
  };

  const handleLocalAcpConfiguration = () => {
    setSelectedFeaturedPreset(null);
    setDriver(ACP_REGISTRY_DRIVER_KIND);
    setSelectedAcp(null);
    setIsManualAcpConfiguration(true);
    setAdvancedConfigOpen(
      shouldDefaultExpandAdvancedConfig({
        isLocalAcp: true,
        selectedFeaturedPreset: null,
      }),
    );
    setConfigByDriver((existing) => ({
      ...existing,
      [ACP_REGISTRY_DRIVER_KIND]: { source: "local", commandArgs: [] },
    }));
    setIdentityByDriver((existing) =>
      updateProviderIdentityDraft(existing, ACP_REGISTRY_DRIVER_KIND, {
        label: gt("Local ACP"),
        instanceIdOverride: null,
      }),
    );
    setLocalEnvironment([]);
    setHasAttemptedSubmit(false);
  };

  // A policy that owns this driver's launch settings also rules out ChatGPT's own runtime.
  const driverLocks = managedInstanceLocks(managedPolicy, driver, m);
  const canQuickAddOnCurrentStep =
    canManageProviders &&
    instanceIdError === null &&
    (!isAcpRegistry || (isLocalAcp && acpSelectionError === null));

  const handleSave = async () => {
    if (!readEnvironmentScope(environmentId, AuthProvidersManageScope)) return;
    if (isSaving || createdInstanceId) return;
    setHasAttemptedSubmit(true);
    if (instanceIdError !== null || (isAcpRegistry && acpSelectionError !== null)) return;

    const nextInstance: ProviderInstanceConfig = buildNewProviderInstanceConfig({
      driver,
      label,
      accentColor,
      configDraft: configByDriver[driver],
      isLocalAcp,
      selectedFeaturedPreset,
      localEnvironment,
    });
    const brandedId = ProviderInstanceId.make(instanceId);
    setIsSaving(true);
    const result = await persistProviderInstance({
      operation: "create",
      instanceId: brandedId,
      instance: nextInstance,
    });
    if (result._tag === "Failure") {
      const error = squashAtomCommandFailure(result);
      setIsSaving(false);
      toastManager.add({
        type: "error",
        title: gt("Could not add provider instance"),
        description:
          error instanceof Error
            ? (thrownErrorMessage(error, resolveMessage) ?? error.message)
            : gt("The settings update failed."),
      });
      return;
    }
    onCreated?.(brandedId, driver);
    if (isAcpRegistry && !isLocalAcp) {
      setCreatedInstanceId(brandedId);
      setIsSaving(false);
      setWizardStep(2);
      return;
    }
    toastManager.add({
      type: "success",
      title: gt("Provider instance added"),
      description: gt("{provider} instance ''{instanceId}'' was added.", {
        provider: isLocalAcp && label.trim() ? label.trim() : driverOption.label,
        instanceId,
      }),
    });
    onOpenChange(false);
  };

  if (addingChatGptAccount) {
    return (
      <AddManagedCodexAccountDialog
        environmentId={environmentId}
        onClose={() => onOpenChange(false)}
        onAccountCreated={(instanceId) => onCreated?.(instanceId, ProviderDriverKind.make("codex"))}
      />
    );
  }

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <WizardPopup size="wide">
        <WizardHeader
          title={gt("Add provider")}
          description={
            <T>
              Add an account or configure a provider on <Var>{environmentLabel}</Var>.
            </T>
          }
        >
          {isAcpRegistry ? (
            <AddProviderInstanceWizardSteps
              currentStep={wizardStep}
              summaries={wizardStepSummaries}
              instanceIdError={instanceIdError}
              steps={isLocalAcp ? LOCAL_ACP_WIZARD_STEPS : ACP_REGISTRY_WIZARD_STEPS}
              disabled={isSaving || isPreparingRegistryAgent || createdInstanceId !== null}
              identityStep={1}
              prerequisite={{ step: 0, error: acpSelectionError }}
              onNavigation={applyWizardNavigation}
            />
          ) : (
            <AddProviderInstanceWizardSteps
              currentStep={wizardStep}
              summaries={wizardStepSummaries}
              instanceIdError={instanceIdError}
              disabled={isSaving || isPreparingRegistryAgent}
              onNavigation={applyWizardNavigation}
            />
          )}
        </WizardHeader>

        {createdInstanceId ? (
          <ProviderWizardAuthenticationStep
            environmentId={environmentId}
            environmentLabel={environmentLabel}
            instanceId={createdInstanceId}
            onFinish={() => onOpenChange(false)}
          />
        ) : (
          <>
            <WizardPanel className={cn(isAcpRegistry && wizardStep === identityStep && "min-h-72")}>
              <div className={cn("grid gap-2", wizardStep !== 0 && "hidden")}>
                <div id="add-instance-driver-label" className="text-sm font-medium text-foreground">
                  {gt("Provider", { $context: "wizard step" })}
                </div>
                <ProviderOptionGrid
                  options={featuredDriverOptions}
                  value={selectedFeaturedPreset === "dsh" ? DSH_FEATURED_PRESET_VALUE : driver}
                  disabled={isPreparingRegistryAgent}
                  onValueChange={selectDriver}
                  liveProvidersByDriver={liveProvidersByDriver}
                  onCopyUpdateCommand={(cmd, providerLabel) =>
                    copyCliUpdateCommand(cmd, { label: providerLabel })
                  }
                  featuredPresetOption={
                    acpRegistryAllowed
                      ? {
                          insertAtIndex: DSH_FEATURED_PRESET_INSERT_INDEX,
                          value: DSH_FEATURED_PRESET_VALUE,
                          label: DSH_FEATURED_PRESET_LABEL,
                          commandBadge: `${DSH_LOCAL_ACP_PRESET.command} ${DSH_LOCAL_ACP_PRESET.args.join(" ")}`,
                          icon: <DshIcon className="size-4 shrink-0" />,
                        }
                      : null
                  }
                  aria-labelledby="add-instance-driver-label"
                />
                {(() => {
                  const selectedLive = liveProvidersByDriver.get(driver);
                  if (
                    selectedFeaturedPreset !== null ||
                    !selectedLive ||
                    !isProviderConfirmedNotInstalled(selectedLive)
                  )
                    return null;
                  const activeOption = providerClients.definitions.find(
                    (option) => option.driverKind === driver,
                  );
                  const activeLabel = activeOption?.label ?? String(driver);
                  const selectedMeta = resolveAgentCliMeta({
                    driver,
                    displayName: activeLabel,
                  });
                  const selectedHomepage = resolveSafeAgentHomepageUrl({
                    driver,
                    displayName: activeLabel,
                    documentationUrl: selectedLive.setup?.documentationUrl ?? null,
                  });
                  return (
                    <AgentInstallPrompt
                      compact
                      label={activeLabel}
                      homepageUrl={selectedHomepage}
                      loginHint={selectedMeta?.loginHint ?? null}
                    />
                  );
                })()}
                <MultipleAccountsNote environmentId={environmentId} driver={driver} />
              </div>

              {wizardStep === 0 && (moreDriverOptions.length > 0 || acpRegistryAllowed) ? (
                <Collapsible open={showMoreProviders} onOpenChange={setShowMoreProviders}>
                  <div className="flex pt-2">
                    <CollapsibleTrigger render={<Button variant="ghost-muted" size="xs" />}>
                      {showMoreProviders ? gt("Show less") : gt("Show more")}
                      <ChevronDownIcon
                        aria-hidden
                        className={cn("transition-transform", showMoreProviders && "rotate-180")}
                      />
                    </CollapsibleTrigger>
                  </div>
                  {/* WizardPanel already animates its height, so the fold opens without its own. */}
                  <CollapsiblePanel animate={false}>
                    <div className="space-y-4 pt-4">
                      <ProviderOptionGrid
                        options={moreDriverOptions}
                        value={driver}
                        disabled={isPreparingRegistryAgent}
                        onValueChange={selectDriver}
                        liveProvidersByDriver={liveProvidersByDriver}
                        onCopyUpdateCommand={(cmd, providerLabel) =>
                          copyCliUpdateCommand(cmd, { label: providerLabel })
                        }
                        aria-label={gt("More providers")}
                      />
                      {!acpRegistryAllowed ? null : (
                        <div className="flex items-center gap-3 text-xs text-muted-foreground">
                          <div aria-hidden className="flex-1 border-t border-border/70" />
                          <span>
                            <T>Or choose from ACP Registry</T>
                          </span>
                          <div aria-hidden className="flex-1 border-t border-border/70" />
                        </div>
                      )}
                      {!acpRegistryAllowed ? null : isAcpRegistry && isManualAcpConfiguration ? (
                        <div className="grid gap-4">
                          <div className="flex items-start justify-between gap-3">
                            <div>
                              <h3 className="text-sm font-medium text-foreground">
                                {isLocalAcp ? gt("Local ACP command") : gt("Enter manually")}
                              </h3>
                              <p className="mt-0.5 text-xs text-muted-foreground">
                                {isLocalAcp
                                  ? gt("Run an installed ACP executable on {environment}.", {
                                      environment: environmentLabel,
                                    })
                                  : gt(
                                      "Enter an official registry ID and any local executable or auth override.",
                                    )}
                              </p>
                            </div>
                            <Button
                              onClick={() => {
                                setIsManualAcpConfiguration(false);
                                setHasAttemptedSubmit(false);
                              }}
                              size="xs"
                              variant="ghost"
                            >
                              <T>Search registry</T>
                            </Button>
                          </div>
                          {selectedFeaturedPreset === "dsh" ? (
                            <div className="rounded-lg border border-border/60">
                              <Collapsible
                                open={advancedConfigOpen}
                                onOpenChange={setAdvancedConfigOpen}
                              >
                                <CollapsibleTrigger className="group flex min-h-10 w-full items-center gap-1.5 rounded-lg px-3 text-left text-xs font-medium text-muted-foreground outline-none transition-colors hover:text-foreground focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring data-panel-open:rounded-b-none sm:px-4">
                                  <ChevronRightIcon
                                    aria-hidden
                                    className="size-3.5 shrink-0 transition-transform duration-150 group-data-panel-open:rotate-90 motion-reduce:transition-none"
                                  />
                                  <T>Advanced</T>
                                </CollapsibleTrigger>
                                <CollapsiblePanel animate={false}>
                                  <div className="border-t border-border/50">
                                    <SettingsGroup variant="plain">
                                      <ProviderSettingsForm
                                        definition={driverOption}
                                        value={configDraft}
                                        idPrefix="add-provider-acpRegistry-manual"
                                        variant="settings"
                                        onChange={setConfigDraft}
                                        environmentId={environmentId}
                                      />
                                      <ProviderEnvironmentSection
                                        environment={localEnvironment}
                                        onChange={setLocalEnvironment}
                                        secretSources={secretSources}
                                        environmentId={environmentId}
                                      />
                                    </SettingsGroup>
                                  </div>
                                </CollapsiblePanel>
                              </Collapsible>
                            </div>
                          ) : (
                            <SettingsGroup variant="plain">
                              <ProviderSettingsForm
                                definition={driverOption}
                                value={configDraft}
                                idPrefix="add-provider-acpRegistry-manual"
                                variant="settings"
                                onChange={setConfigDraft}
                                environmentId={environmentId}
                              />
                              {isLocalAcp ? (
                                <ProviderEnvironmentSection
                                  environment={localEnvironment}
                                  onChange={setLocalEnvironment}
                                  secretSources={secretSources}
                                  environmentId={environmentId}
                                />
                              ) : null}
                            </SettingsGroup>
                          )}
                          {isAcpRegistry && hasAttemptedSubmit && acpSelectionError ? (
                            <p className="text-2xs text-destructive">{acpSelectionError}</p>
                          ) : null}
                        </div>
                      ) : (
                        <>
                          <AcpRegistrySearchStep
                            environmentId={environmentId}
                            registry={registry}
                            providerInstances={settings.providerInstances}
                            onPrepared={handleAcpPrepared}
                            onManualConfiguration={handleManualAcpConfiguration}
                            onLocalConfiguration={handleLocalAcpConfiguration}
                          />
                          {isAcpRegistry && hasAttemptedSubmit && acpSelectionError ? (
                            <p className="mt-2 text-2xs text-destructive">{acpSelectionError}</p>
                          ) : null}
                        </>
                      )}
                    </div>
                  </CollapsiblePanel>
                </Collapsible>
              ) : null}

              {isAcpRegistry && wizardStep === 1 && selectedAcp ? (
                <div className="mb-4 flex items-start justify-between gap-3 border-b border-border/70 pb-3">
                  <div className="min-w-0">
                    <p className="truncate text-sm font-medium text-foreground">
                      {selectedAcp.name}
                    </p>
                    <p className="mt-0.5 text-xs text-muted-foreground">
                      v{selectedAcp.version} · {selectedAcp.distribution}
                    </p>
                  </div>
                  <div className="flex shrink-0 gap-2 text-2xs">
                    {validateSafeHttpsUrl(selectedAcp.website) ? (
                      <a
                        aria-label={gt("Open documentation for {name} ({id})", {
                          name: selectedAcp.name,
                          id: selectedAcp.id,
                        })}
                        className="text-muted-foreground hover:text-foreground"
                        href={validateSafeHttpsUrl(selectedAcp.website)!}
                        rel="noopener noreferrer"
                        target="_blank"
                      >
                        <T>Docs</T>
                      </a>
                    ) : null}
                    {validateSafeHttpsUrl(selectedAcp.repository) ? (
                      <a
                        aria-label={gt("Open source for {name} ({id})", {
                          name: selectedAcp.name,
                          id: selectedAcp.id,
                        })}
                        className="text-muted-foreground hover:text-foreground"
                        href={validateSafeHttpsUrl(selectedAcp.repository)!}
                        rel="noopener noreferrer"
                        target="_blank"
                      >
                        {gt("Source", { $context: "link to source code" })}
                      </a>
                    ) : null}
                  </div>
                </div>
              ) : null}

              <SettingsGroup
                variant="plain"
                className={cn(wizardStep !== identityStep && "hidden")}
              >
                <SettingsRow
                  title={
                    <label htmlFor="add-provider-label">
                      {gt("Label", { $context: "noun, display name" })}
                    </label>
                  }
                  description={
                    <span id="add-provider-label-description">
                      <T>Shown in the provider list.</T>
                    </span>
                  }
                  control={
                    <Input
                      id="add-provider-label"
                      aria-describedby="add-provider-label-description"
                      size="sm"
                      className="w-full @min-[32rem]/settings-row:w-56"
                      placeholder={gt("e.g. Work")}
                      value={label}
                      onChange={(event) => setIdentityDraft({ label: event.target.value })}
                    />
                  }
                />
                <SettingsRow
                  title={
                    <label htmlFor="add-provider-instance-id">
                      <T>Instance ID</T>
                    </label>
                  }
                  description={
                    <span id="add-provider-instance-id-description">
                      <T>Letters, digits, '-', or '_'.</T>
                    </span>
                  }
                  status={
                    showInstanceIdError ? (
                      <span
                        id="add-provider-instance-id-error"
                        role="alert"
                        className="text-destructive"
                      >
                        {instanceIdError}
                      </span>
                    ) : undefined
                  }
                  control={
                    <Input
                      id="add-provider-instance-id"
                      aria-describedby={
                        showInstanceIdError
                          ? "add-provider-instance-id-description add-provider-instance-id-error"
                          : "add-provider-instance-id-description"
                      }
                      size="sm"
                      className="w-full @min-[32rem]/settings-row:w-56"
                      placeholder={`${driver}_work`}
                      value={instanceId}
                      onChange={(event) => {
                        setIdentityDraft({ instanceIdOverride: event.target.value });
                      }}
                      aria-invalid={showInstanceIdError}
                    />
                  }
                />
                <SettingsRow
                  title={gt("Accent color")}
                  description={gt("Optional marker shown in the picker.")}
                  control={
                    <ProviderAccentColorPicker
                      displayName={label || driverOption.label}
                      value={accentColor || undefined}
                      onCommit={(value) => setIdentityDraft({ accentColor: value })}
                      layout="inline"
                    />
                  }
                />
              </SettingsGroup>

              {isLocalAcp && selectedFeaturedPreset === "dsh" && wizardStep === identityStep ? (
                <div className="mt-4 rounded-lg border border-border/60">
                  <Collapsible open={advancedConfigOpen} onOpenChange={setAdvancedConfigOpen}>
                    <CollapsibleTrigger className="group flex min-h-10 w-full items-center gap-1.5 rounded-lg px-3 text-left text-xs font-medium text-muted-foreground outline-none transition-colors hover:text-foreground focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring data-panel-open:rounded-b-none sm:px-4">
                      <ChevronRightIcon
                        aria-hidden
                        className="size-3.5 shrink-0 transition-transform duration-150 group-data-panel-open:rotate-90 motion-reduce:transition-none"
                      />
                      <T>Advanced</T>
                    </CollapsibleTrigger>
                    <CollapsiblePanel animate={false}>
                      <div className="border-t border-border/50">
                        <SettingsGroup variant="plain">
                          <ProviderSettingsForm
                            definition={driverOption}
                            value={configDraft}
                            idPrefix="add-provider-dsh-advanced"
                            variant="settings"
                            onChange={setConfigDraft}
                            environmentId={environmentId}
                          />
                          <ProviderEnvironmentSection
                            environment={localEnvironment}
                            onChange={setLocalEnvironment}
                            secretSources={secretSources}
                            environmentId={environmentId}
                          />
                        </SettingsGroup>
                      </div>
                    </CollapsiblePanel>
                  </Collapsible>
                </div>
              ) : null}

              {!isAcpRegistry && driverSettingsFields.length > 0 ? (
                <div className={cn("grid gap-3", wizardStep !== 2 && "hidden")}>
                  <p className="text-sm text-muted-foreground">
                    <T>This driver has no required configuration. You can add the instance now.</T>
                  </p>
                  <div className="rounded-lg border border-border/60">
                    <Collapsible open={advancedConfigOpen} onOpenChange={setAdvancedConfigOpen}>
                      <CollapsibleTrigger className="group flex min-h-10 w-full items-center gap-1.5 rounded-lg px-3 text-left text-xs font-medium text-muted-foreground outline-none transition-colors hover:text-foreground focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring data-panel-open:rounded-b-none sm:px-4">
                        <ChevronRightIcon
                          aria-hidden
                          className="size-3.5 shrink-0 transition-transform duration-150 group-data-panel-open:rotate-90 motion-reduce:transition-none"
                        />
                        <T>Advanced</T>
                      </CollapsibleTrigger>
                      <CollapsiblePanel animate={false}>
                        <div className="border-t border-border/50">
                          <SettingsGroup variant="plain">
                            <ProviderSettingsForm
                              definition={driverOption}
                              value={configDraft}
                              idPrefix={`add-provider-${driver}`}
                              variant="settings"
                              onChange={setConfigDraft}
                              managed={
                                driverLocks && {
                                  keys: driverLocks.configKeys,
                                  reason: driverLocks.reason,
                                }
                              }
                              environmentId={environmentId}
                            />
                          </SettingsGroup>
                        </div>
                      </CollapsiblePanel>
                    </Collapsible>
                  </div>
                </div>
              ) : !isAcpRegistry && wizardStep === 2 ? (
                <div className="grid gap-2">
                  <p className="text-sm text-muted-foreground">
                    <T>This driver has no required configuration. You can add the instance now.</T>
                  </p>
                </div>
              ) : null}
            </WizardPanel>

            <WizardFooter>
              <Button
                variant={wizardStep === 0 ? "ghost-muted" : "outline"}
                size="sm"
                disabled={isSaving || isPreparingRegistryAgent}
                onClick={() => {
                  if (wizardStep === 0) {
                    onOpenChange(false);
                    return;
                  }
                  setWizardStep((step) => Math.max(0, step - 1));
                }}
              >
                {wizardStep === 0 ? gt("Cancel") : gt("Back")}
              </Button>
              {wizardStep === 0 && driver === "codex" ? (
                <>
                  <Button variant="outline" size="sm" onClick={() => navigateToStep(1)}>
                    <T>Configure manually</T>
                  </Button>
                  {driverLocks?.configKeys.has("setupMode") ? null : (
                    <ChatGptConnectionButton
                      size="sm"
                      onClick={() => setAddingChatGptAccount(true)}
                    />
                  )}
                </>
              ) : wizardStep < (isAcpRegistry ? 1 : 2) ? (
                <>
                  <Button
                    variant={canQuickAddOnCurrentStep ? "outline" : "default"}
                    size="sm"
                    disabled={isPreparingRegistryAgent}
                    onClick={() => navigateToStep(wizardStep + 1)}
                  >
                    <T>Next</T>
                  </Button>
                  {canQuickAddOnCurrentStep ? (
                    <Button
                      size="sm"
                      disabled={isSaving || isPreparingRegistryAgent}
                      onClick={() => void handleSave()}
                    >
                      {isSaving ? gt("Adding...") : gt("Add instance")}
                    </Button>
                  ) : null}
                </>
              ) : (
                <Button
                  size="sm"
                  disabled={isSaving || !canManageProviders}
                  onClick={() => void handleSave()}
                >
                  {isSaving
                    ? gt("Adding...")
                    : isAcpRegistry && !isLocalAcp
                      ? gt("Continue to sign-in")
                      : gt("Add instance")}
                </Button>
              )}
            </WizardFooter>
          </>
        )}
      </WizardPopup>
    </Dialog>
  );
}
