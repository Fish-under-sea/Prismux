import { useAtomValue } from "@effect/atom-react";
import { errorDisplayMessage, thrownErrorMessage } from "@prismux/client-runtime/errors";
import {
  isAtomCommandInterrupted,
  settlePromise,
  squashAtomCommandFailure,
} from "@prismux/client-runtime/state/runtime";
import {
  AuthEnvironmentMaintainScope,
  type DesktopWslState,
  type EnvironmentId,
  resolveEnvironmentMachineKind,
} from "@prismux/core-contracts";
import * as Cause from "effect/Cause";
import { T, useGT, useMessages, Var } from "gt-react";
import { EllipsisIcon, ShieldCheckIcon, TerminalIcon } from "lucide-react";
import { type ReactNode, useState } from "react";

import { requestConfirmDialog } from "~/confirmDialog";
import { environmentCatalog } from "~/connection/catalog";
import { isDesktopLocalConnectionTarget } from "~/connection/desktopLocal";
import { useMediaQuery } from "~/hooks/useMediaQuery";
import { useDesktopUpdateState } from "~/state/desktopUpdate";
import { isLocalEnvironmentDisabled } from "~/localEnvironment";
import { desktopWslStateAtom } from "~/state/desktopWslState";
import {
  type EnvironmentPresentation,
  useEnvironments,
  usePrimaryEnvironment,
} from "~/state/environments";
import { useEnvironmentQuery } from "~/state/query";
import { environmentIdsKey } from "~/state/environmentAtomList";
import { environmentUpdateStatesAtom, serverEnvironment } from "~/state/server";
import { readEnvironmentScope, useEnvironmentScope } from "~/state/session";
import { useAtomCommand } from "../../state/use-atom-command";
import {
  resolveServerConfigVersionMismatch,
  resolveServerSelfUpdateCapability,
  supportsDesktopAppUpdate,
} from "~/versionSkew";
import { EnvironmentMachineIcon } from "../EnvironmentMachineIcon";
import { ManagedByOrganization } from "../ManagedPolicy";
import {
  ServerUpdateAction,
  ServerUpdateProgress,
  ServerUpdatesAction,
  type ServerUpdateTarget,
} from "../ServerUpdateAction";
import {
  AlertDialog,
  AlertDialogClose,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogPopup,
  AlertDialogTitle,
} from "../ui/alert-dialog";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { Menu, MenuPopup, MenuTrigger } from "../ui/menu";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { Spinner } from "../ui/spinner";
import { Switch } from "../ui/switch";
import { Toggle, ToggleGroup } from "../ui/toggle-group";
import { stackedThreadToast, toastManager } from "../ui/toast";
import { AddEnvironmentDialog } from "./AddEnvironmentDialog";
import {
  applyWslEnableSelection,
  isWslSettingsRowVisible,
  resolveLocalVersionStatusLabel,
} from "./ConnectionsSettings.logic";
import { EnvironmentIconMenu } from "./EnvironmentIconPicker";
import { EnvironmentsMap } from "./EnvironmentsMap";
import { LocalEnvironmentSetting } from "./LocalEnvironmentSetting";
import { EmptyRemoteEnvironments, SavedBackendListRow } from "./SavedEnvironmentRows";
import { SettingsPageContainer, SettingsRow, SettingsSection } from "./settingsLayout";
import { useSearchableSetting } from "./settingsSearch";

export function resolveWslBackendDisplayError(input: {
  readonly desktopWslError: string | null;
  readonly state: Pick<DesktopWslState, "preflightError" | "startupError">;
}): { readonly kind: "load-error" | "startup-error"; readonly message: string } | null {
  if (input.desktopWslError) {
    return { kind: "load-error", message: input.desktopWslError };
  }
  const backendError = input.state.preflightError ?? input.state.startupError ?? null;
  if (backendError) {
    return { kind: "startup-error", message: backendError };
  }
  return null;
}

export function renderWslBackendStatus(input: {
  readonly desktopWslError: string | null;
  readonly state: Pick<DesktopWslState, "preflightError" | "startupError">;
}): ReactNode {
  const displayError = resolveWslBackendDisplayError(input);
  if (!displayError) {
    return null;
  }
  if (displayError.kind === "load-error") {
    return <span className="block text-destructive">{displayError.message}</span>;
  }
  return (
    <span className="block text-destructive">
      <T>
        WSL backend couldn't start: <Var>{displayError.message}</Var>
      </T>
    </span>
  );
}

// Colons are invalid in distro names, keeping picker sentinels collision-free.
const BACKEND_VALUE_DEFAULT_WSL = "backend:default-wsl";
const BACKEND_VALUE_WSL_OFF = "backend:wsl-off";

type PendingWslChange =
  | { readonly kind: "disable"; readonly wasWslOnly: boolean }
  | { readonly kind: "distro"; readonly nextDistro: string | null }
  | { readonly kind: "enable"; readonly nextDistro: string | null }
  | { readonly kind: "wsl-only"; readonly nextValue: boolean };

// Subscribes on its own so desktop download progress does not re-render the page.
function LocalVersionStatusLabel() {
  const resolveMessage = useMessages();
  const updateState = useDesktopUpdateState();
  return (
    <span className="text-xs text-muted-foreground">
      {resolveLocalVersionStatusLabel(updateState, resolveMessage)}
    </span>
  );
}

export function ConnectionsSettings({
  view: _view = "combined",
}: {
  readonly view?: "environments" | "access" | "combined";
} = {}) {
  const searchableSetting = useSearchableSetting();
  const gt = useGT();
  const resolveMessage = useMessages();
  const desktopBridge = window.desktopBridge;

  const { environments } = useEnvironments();
  const primaryEnvironment = usePrimaryEnvironment();
  const primaryEnvironmentId = primaryEnvironment?.environmentId ?? null;
  const primaryServerConfig = primaryEnvironment?.serverConfig ?? null;
  const canMaintain = useEnvironmentScope(primaryEnvironmentId, AuthEnvironmentMaintainScope);
  const canManageLocalBackend = !isLocalEnvironmentDisabled() && canMaintain;

  const removeEnvironment = useAtomCommand(environmentCatalog.remove, { reportFailure: false });
  const setEnvironmentEnabled = useAtomCommand(environmentCatalog.setEnabled, {
    reportFailure: false,
  });

  const savedEnvironments = environments.filter(
    (environment) => environment.entry.target._tag !== "PrimaryConnectionTarget",
  );
  const listedSshEnvironments = savedEnvironments.filter(
    (environment) => !isDesktopLocalConnectionTarget(environment.entry.target),
  );
  const connectedSshCount = listedSshEnvironments.filter(
    (environment) => environment.connection.phase === "connected",
  ).length;

  const savedUpdateStates = useAtomValue(
    environmentUpdateStatesAtom(
      environmentIdsKey(listedSshEnvironments.map(({ environmentId }) => environmentId)),
    ),
  );
  const savedServerUpdateTargets = listedSshEnvironments.flatMap(
    (environment, index): ServerUpdateTarget[] => {
      const updateStatus = savedUpdateStates[index]?.status ?? "idle";
      const mismatch = resolveServerConfigVersionMismatch(environment.serverConfig, resolveMessage);
      const selfUpdate = resolveServerSelfUpdateCapability(environment.serverConfig);
      const desktopAppUpdate = supportsDesktopAppUpdate(environment.serverConfig);
      if (
        !mismatch ||
        updateStatus === "running" ||
        !environment.entry.enabled ||
        environment.connection.phase !== "connected" ||
        selfUpdate === null ||
        (selfUpdate === "desktop-managed" && !desktopAppUpdate)
      ) {
        return [];
      }
      return [
        {
          environmentId: environment.environmentId,
          serverLabel: environment.label,
          selfUpdate,
          installation: environment.serverConfig?.environment.capabilities.serverInstallation,
          desktopAppUpdate,
          targetVersion: mismatch.clientVersion,
        },
      ];
    },
  );

  const primaryVersionMismatch = resolveServerConfigVersionMismatch(
    primaryServerConfig,
    resolveMessage,
  );
  const primaryServerUpdateState = useAtomValue(
    serverEnvironment.updateStateAtom(primaryEnvironmentId),
  );

  // Desktop WSL backend state & confirmation dialog
  const desktopWsl = useEnvironmentQuery(
    canManageLocalBackend && desktopBridge ? desktopWslStateAtom : null,
    resolveMessage,
  );
  const [desktopWslMutationError, setDesktopWslMutationError] = useState<string | null>(null);
  const [isUpdatingWslBackend, setIsUpdatingWslBackend] = useState(false);
  const [pendingWslChange, setPendingWslChange] = useState<PendingWslChange | null>(null);
  const desktopWslState = desktopWsl.data;
  const desktopWslError = desktopWslMutationError ?? desktopWsl.error;
  const isLoadingWslState = desktopWsl.isPending;
  const refreshDesktopWslState = desktopWsl.refresh;

  // Topology map is the default view where width permits; list stays available everywhere.
  const roomForMap = useMediaQuery("md");
  const [pickedEnvironmentsView, setPickedEnvironmentsView] = useState<"map" | "list" | null>(null);
  const environmentsView = roomForMap ? (pickedEnvironmentsView ?? "map") : "list";

  // SSH remote host dialog & removal state
  const [addDialogOpen, setAddDialogOpen] = useState(false);
  const [routeTarget, setRouteTarget] = useState<EnvironmentPresentation | null>(null);
  const [savedBackendError, setSavedBackendError] = useState<string | null>(null);
  const [removingEnvironmentId, setRemovingEnvironmentId] = useState<EnvironmentId | null>(null);

  const handleAddDialogOpenChange = (open: boolean) => {
    setAddDialogOpen(open);
    if (open) {
      setRouteTarget(null);
    } else {
      setSavedBackendError(null);
    }
  };

  const openAddSshHost = () => {
    setRouteTarget(null);
    setSavedBackendError(null);
    setAddDialogOpen(true);
  };

  const openAddRoute = (target: EnvironmentPresentation) => {
    setRouteTarget(target);
    setSavedBackendError(null);
    setAddDialogOpen(true);
  };

  const handleSetSavedBackendEnabled = async (environmentId: EnvironmentId, enabled: boolean) => {
    setSavedBackendError(null);
    const result = await setEnvironmentEnabled({ environmentId, enabled });
    if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
      const error = squashAtomCommandFailure(result);
      const message =
        error instanceof Error
          ? (errorDisplayMessage(error, resolveMessage) ?? error.message)
          : enabled
            ? gt("Failed to switch the SSH computer on.")
            : gt("Failed to switch the SSH computer off.");
      setSavedBackendError(message);
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title: enabled
            ? gt("Could not switch SSH computer on")
            : gt("Could not switch SSH computer off"),
          description: message,
        }),
      );
    }
  };

  const handleRemoveSavedBackend = async (environment: EnvironmentPresentation) => {
    const confirmed = await requestConfirmDialog(
      gt(
        "Remove {environment} from this device?\nThis forgets its SSH configuration entry and cached threads here. Switch it off instead to keep it saved.",
        { environment: environment.label },
      ),
      { variant: "destructive" },
    );
    if (confirmed !== true) return;
    const environmentId = environment.environmentId;
    setRemovingEnvironmentId(environmentId);
    setSavedBackendError(null);
    const result = await removeEnvironment(environmentId);
    setRemovingEnvironmentId(null);
    if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
      const error = squashAtomCommandFailure(result);
      const message =
        error instanceof Error
          ? (thrownErrorMessage(error, resolveMessage) ?? error.message)
          : gt("Failed to remove SSH computer.");
      setSavedBackendError(message);
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title: gt("Could not remove SSH computer"),
          description: message,
        }),
      );
    }
  };

  const applyWslSettingChange = async (apply: () => Promise<DesktopWslState>) => {
    if (
      !desktopBridge ||
      primaryEnvironmentId === null ||
      !readEnvironmentScope(primaryEnvironmentId, AuthEnvironmentMaintainScope)
    )
      return;
    setIsUpdatingWslBackend(true);
    setDesktopWslMutationError(null);
    const settled = await settlePromise(async () => {
      await apply();
      refreshDesktopWslState();
    });
    if (settled._tag === "Failure") {
      const error = Cause.squash(settled.cause);
      const message =
        error instanceof Error
          ? (thrownErrorMessage(error, resolveMessage) ?? error.message)
          : gt("Failed to update WSL backend.");
      setDesktopWslMutationError(message);
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title: gt("Could not change WSL backend"),
          description: message,
        }),
      );
      refreshDesktopWslState();
    }
    setIsUpdatingWslBackend(false);
  };

  const hasWslRegistrationToLose = environments.some((environment) =>
    isDesktopLocalConnectionTarget(environment.entry.target),
  );

  const handleSelectWslMode = (value: string) => {
    if (!desktopBridge || !desktopWslState) return;
    const defaultDistroName =
      desktopWslState.distros.find((distro) => distro.isDefault)?.name ?? null;
    if (value === BACKEND_VALUE_WSL_OFF) {
      if (!desktopWslState.enabled && !desktopWslState.wslOnly) return;
      const wasWslOnly = desktopWslState.wslOnly;
      if (hasWslRegistrationToLose || wasWslOnly) {
        setPendingWslChange({ kind: "disable", wasWslOnly });
        return;
      }
      void applyWslSettingChange(() => desktopBridge.setWslBackendEnabled(false));
      return;
    }
    const nextDistro = value === BACKEND_VALUE_DEFAULT_WSL ? null : value;
    const resolvedNext = nextDistro ?? defaultDistroName;
    if (!desktopWslState.enabled) {
      setPendingWslChange({ kind: "enable", nextDistro });
      return;
    }
    const resolvedCurrent = desktopWslState.distro ?? defaultDistroName;
    if (resolvedCurrent === resolvedNext) return;
    if (hasWslRegistrationToLose || desktopWslState.wslOnly) {
      setPendingWslChange({ kind: "distro", nextDistro });
      return;
    }
    void applyWslSettingChange(() => desktopBridge.setWslDistro(nextDistro));
  };

  const handleConfirmEnableWsl = (mode: "both" | "wsl-only") => {
    if (!desktopBridge || !pendingWslChange || pendingWslChange.kind !== "enable") return;
    const nextDistro = pendingWslChange.nextDistro;
    setPendingWslChange(null);
    const persistedDistro = desktopWslState?.distro ?? null;
    void applyWslSettingChange(() =>
      applyWslEnableSelection({
        bridge: desktopBridge,
        mode,
        nextDistro,
        persistedDistro,
      }),
    );
  };

  const handleToggleWslOnly = (enabled: boolean) => {
    if (!desktopBridge || !desktopWslState || desktopWslState.wslOnly === enabled) return;
    setPendingWslChange({ kind: "wsl-only", nextValue: enabled });
  };

  const handleConfirmWslChange = () => {
    if (!desktopBridge || !pendingWslChange) return;
    const change = pendingWslChange;
    if (change.kind === "enable") return;
    setPendingWslChange(null);
    if (change.kind === "disable") {
      void applyWslSettingChange(async () => {
        const next = await desktopBridge.setWslBackendEnabled(false);
        if (change.wasWslOnly) {
          return await desktopBridge.setWslOnly(false);
        }
        return next;
      });
      return;
    }
    if (change.kind === "distro") {
      void applyWslSettingChange(() => desktopBridge.setWslDistro(change.nextDistro));
      return;
    }
    void applyWslSettingChange(() => desktopBridge.setWslOnly(change.nextValue));
  };

  const renderWslRows = () => {
    if (!canManageLocalBackend || !desktopBridge) return null;
    if (!desktopWslState) {
      if (!isWslSettingsRowVisible({ state: null, error: desktopWslError })) return null;
      return (
        <SettingsRow
          {...searchableSetting("wsl-backend")}
          description={gt("Couldn't load the WSL backend state.")}
          status={<span className="block text-destructive">{desktopWslError}</span>}
          control={
            <Button
              size="sm"
              variant="outline"
              onClick={() => {
                setDesktopWslMutationError(null);
                refreshDesktopWslState();
              }}
              disabled={isLoadingWslState}
            >
              {isLoadingWslState ? gt("Retrying…") : gt("Retry")}
            </Button>
          }
        />
      );
    }
    if (!isWslSettingsRowVisible({ state: desktopWslState, error: desktopWslError })) {
      return null;
    }
    if (!desktopWslState.available) {
      return (
        <SettingsRow
          {...searchableSetting("wsl-backend")}
          description={gt(
            "WSL is unavailable, so Windows is running instead. Turn WSL off to clear this preference.",
          )}
          status={
            desktopWslError ? (
              <span className="block text-destructive">{desktopWslError}</span>
            ) : null
          }
          control={
            <Button
              size="sm"
              variant="outline"
              disabled={isUpdatingWslBackend}
              onClick={() => handleSelectWslMode(BACKEND_VALUE_WSL_OFF)}
            >
              <T>Switch to Windows</T>
            </Button>
          }
        />
      );
    }
    const defaultDistroName =
      desktopWslState.distros.find((distro) => distro.isDefault)?.name ?? null;
    const selectValue = !desktopWslState.enabled
      ? BACKEND_VALUE_WSL_OFF
      : (desktopWslState.distro ?? defaultDistroName ?? BACKEND_VALUE_DEFAULT_WSL);
    const selectLabel =
      selectValue === BACKEND_VALUE_WSL_OFF
        ? gt("Off", { $context: "WSL backend is off" })
        : selectValue === BACKEND_VALUE_DEFAULT_WSL
          ? gt("Default distro")
          : selectValue;
    return (
      <>
        <SettingsRow
          {...searchableSetting("wsl-backend")}
          description={gt(
            "Run the selected WSL distro alongside Windows. Projects remain on their current filesystem.",
          )}
          status={renderWslBackendStatus({
            desktopWslError,
            state: desktopWslState,
          })}
          control={
            <Select
              value={selectValue}
              onValueChange={(value) => {
                if (typeof value !== "string") return;
                handleSelectWslMode(value);
              }}
            >
              <SelectTrigger
                size="sm"
                className="w-full sm:w-48"
                aria-label={gt("WSL backend")}
                disabled={isUpdatingWslBackend}
              >
                <SelectValue>{selectLabel}</SelectValue>
              </SelectTrigger>
              <SelectPopup align="end" alignItemWithTrigger={false}>
                <SelectItem hideIndicator value={BACKEND_VALUE_WSL_OFF}>
                  {gt("Off", { $context: "WSL backend is off" })}
                </SelectItem>
                {desktopWslState.distros.length === 0 ? (
                  <SelectItem hideIndicator value={BACKEND_VALUE_DEFAULT_WSL}>
                    <T>Default distro</T>
                  </SelectItem>
                ) : (
                  desktopWslState.distros.map((distro) => (
                    <SelectItem hideIndicator key={distro.name} value={distro.name}>
                      {distro.name}
                      {distro.isDefault ? ` ${gt("(default)")}` : ""}
                    </SelectItem>
                  ))
                )}
              </SelectPopup>
            </Select>
          }
        />
        {desktopWslState.enabled ? (
          <SettingsRow
            title={gt("WSL only")}
            description={gt("Run only the WSL backend. Prismux restarts when this changes.")}
            className="bg-muted/20 pl-7 sm:pl-8"
            control={
              <Switch
                checked={desktopWslState.wslOnly}
                disabled={isUpdatingWslBackend}
                onCheckedChange={(checked) => handleToggleWslOnly(checked)}
                aria-label={gt("Run WSL only")}
              />
            }
          />
        ) : null}
      </>
    );
  };

  const localMachineTitle = primaryEnvironment?.label
    ? `${gt("This machine")} · ${primaryEnvironment.label}`
    : gt("This machine");

  const localVersionSubtitle = [
    primaryServerConfig?.environment.serverVersion ?? null,
    primaryEnvironment?.displayUrl ?? null,
  ]
    .filter((value): value is string => value !== null)
    .join(" · ");

  return (
    <SettingsPageContainer>
      <SettingsSection
        {...searchableSetting("connections-environment")}
        title={localMachineTitle}
        description={gt(
          "Local backend runs strictly on loopback (127.0.0.1) with no LAN exposure or remote pairing.",
        )}
        icon={
          <EnvironmentMachineIcon
            aria-hidden
            kind={
              primaryServerConfig ? resolveEnvironmentMachineKind(primaryServerConfig) : "desktop"
            }
            className="size-4"
          />
        }
        headerAction={
          <div className="flex items-center gap-2">
            {primaryEnvironment?.connection.phase === "connected" ? (
              <Badge variant="success" size="sm">
                <ShieldCheckIcon aria-hidden className="size-3" />
                <T>Local loopback</T>
              </Badge>
            ) : null}
            {primaryEnvironmentId !== null ? (
              <Menu>
                <MenuTrigger
                  render={
                    <Button
                      type="button"
                      variant="ghost-muted"
                      size="icon-xs"
                      aria-label={gt("More actions for this machine")}
                    />
                  }
                >
                  <EllipsisIcon className="size-3.5" />
                </MenuTrigger>
                <MenuPopup align="end">
                  <EnvironmentIconMenu
                    environmentId={primaryEnvironmentId}
                    serverConfig={primaryServerConfig}
                  />
                </MenuPopup>
              </Menu>
            ) : null}
          </div>
        }
      >
        {primaryServerConfig?.managedPolicy ? (
          <div className="px-4 py-2 sm:px-5">
            <ManagedByOrganization policy={primaryServerConfig.managedPolicy} />
          </div>
        ) : null}

        {canManageLocalBackend ? (
          <SettingsRow
            title={gt("Version")}
            description={
              primaryServerUpdateState.status !== "idle" ? (
                <ServerUpdateProgress state={primaryServerUpdateState} />
              ) : (
                <span className="font-mono text-xs">{localVersionSubtitle || gt("Loading…")}</span>
              )
            }
            control={
              primaryVersionMismatch &&
              primaryEnvironmentId !== null &&
              primaryServerUpdateState.status !== "running" ? (
                <ServerUpdateAction
                  size="sm"
                  environmentId={primaryEnvironmentId}
                  serverLabel={
                    primaryEnvironment
                      ? gt("{environment} server", { environment: primaryEnvironment.label })
                      : gt("server")
                  }
                  selfUpdate={resolveServerSelfUpdateCapability(primaryServerConfig)}
                  installation={primaryServerConfig?.environment.capabilities.serverInstallation}
                  desktopAppUpdate={supportsDesktopAppUpdate(primaryServerConfig)}
                  targetVersion={primaryVersionMismatch.clientVersion}
                  label={
                    primaryServerUpdateState.status === "failed"
                      ? gt("Retry update")
                      : gt("Update to {version}", {
                          version: primaryVersionMismatch.clientVersion,
                        })
                  }
                />
              ) : primaryServerUpdateState.status === "idle" && primaryServerConfig ? (
                <LocalVersionStatusLabel />
              ) : undefined
            }
          />
        ) : null}

        {renderWslRows()}

        {desktopBridge ? <LocalEnvironmentSetting /> : null}
      </SettingsSection>

      <SettingsSection
        {...searchableSetting("remote-environments")}
        title={gt("Connections & SSH")}
        description={gt(
          "Inspect live connections across this machine, WSL, and SSH remote computers.",
        )}
        icon={<TerminalIcon aria-hidden className="size-4" />}
        titleAction={
          <div className="flex items-center gap-2">
            {roomForMap ? (
              <ToggleGroup
                aria-label={gt("Show environments as")}
                value={[environmentsView]}
                onValueChange={(next) => {
                  const value = next[0];
                  if (value === "map" || value === "list") setPickedEnvironmentsView(value);
                }}
              >
                <Toggle value="map">
                  {gt("Map", { $context: "view switch: show machines as a diagram" })}
                </Toggle>
                <Toggle value="list">
                  {gt("List", { $context: "view switch: show items as a list" })}
                </Toggle>
              </ToggleGroup>
            ) : null}
            {listedSshEnvironments.length > 0 ? (
              <Badge variant="secondary" size="sm">
                {connectedSshCount}/{listedSshEnvironments.length}
              </Badge>
            ) : null}
          </div>
        }
        headerAction={
          <div className="flex items-center gap-1.5">
            {savedServerUpdateTargets.length > 0 ? (
              <ServerUpdatesAction targets={savedServerUpdateTargets} variant="ghost-muted" />
            ) : null}
            {desktopBridge ? (
              <AddEnvironmentDialog
                open={addDialogOpen}
                routeTarget={routeTarget}
                hideTrigger={environmentsView === "list" && listedSshEnvironments.length === 0}
                error={savedBackendError}
                savedEnvironments={savedEnvironments}
                onOpenChange={handleAddDialogOpenChange}
                onErrorChange={setSavedBackendError}
              />
            ) : null}
          </div>
        }
      >
        {environmentsView === "map" ? (
          <EnvironmentsMap
            renderSavedEnvironment={(environment) =>
              listedSshEnvironments.some(
                (listed) => listed.environmentId === environment.environmentId,
              ) ? (
                <SavedBackendListRow
                  key={environment.environmentId}
                  environment={environment}
                  initialRoutesOpen
                  removingEnvironmentId={removingEnvironmentId}
                  onSetEnabled={handleSetSavedBackendEnabled}
                  onRemove={handleRemoveSavedBackend}
                  onAddRoute={openAddRoute}
                />
              ) : null
            }
          />
        ) : (
          <>
            {listedSshEnvironments.map((environment) => (
              <SavedBackendListRow
                key={environment.environmentId}
                environment={environment}
                removingEnvironmentId={removingEnvironmentId}
                onSetEnabled={handleSetSavedBackendEnabled}
                onRemove={handleRemoveSavedBackend}
                onAddRoute={openAddRoute}
              />
            ))}
            {listedSshEnvironments.length === 0 ? (
              <EmptyRemoteEnvironments {...(desktopBridge ? { onAdd: openAddSshHost } : {})} />
            ) : null}
          </>
        )}
      </SettingsSection>

      <AlertDialog
        open={pendingWslChange !== null && canManageLocalBackend}
        onOpenChange={(open) => {
          if (isUpdatingWslBackend) return;
          if (!open) setPendingWslChange(null);
        }}
      >
        <AlertDialogPopup>
          <AlertDialogHeader>
            <AlertDialogTitle>
              {pendingWslChange?.kind === "disable"
                ? pendingWslChange.wasWslOnly
                  ? gt("Turn off WSL and switch back to Windows?")
                  : gt("Disable WSL backend?")
                : pendingWslChange?.kind === "distro"
                  ? gt("Switch WSL distro?")
                  : pendingWslChange?.kind === "enable"
                    ? gt("Start the WSL backend")
                    : pendingWslChange?.nextValue
                      ? gt("Run only the WSL backend?")
                      : gt("Re-enable the Windows backend?")}
            </AlertDialogTitle>
            <AlertDialogDescription>
              {pendingWslChange?.kind === "disable"
                ? pendingWslChange.wasWslOnly
                  ? gt(
                      "Prismux will restart on the Windows backend. Threads and projects opened against WSL stay safe inside the distro and become available again when you re-enable WSL.",
                    )
                  : gt(
                      "The WSL backend will stop. Threads and projects opened against WSL stay safe inside the distro, but they'll be unavailable in Prismux until you re-enable WSL.",
                    )
                : pendingWslChange?.kind === "distro"
                  ? gt(
                      "Prismux will restart the WSL backend on the new distro. Sessions still running on the current distro will be interrupted.",
                    )
                  : pendingWslChange?.kind === "enable"
                    ? gt(
                        "Run the WSL backend alongside the Windows one, or stop the Windows backend and use only WSL? You can change this later from Settings.",
                      )
                    : pendingWslChange?.nextValue
                      ? gt(
                          "Prismux will restart and start only the WSL backend. Your Windows-side projects won't be accessible until you turn this off again.",
                        )
                      : gt(
                          "Prismux will restart and bring the Windows backend back up alongside WSL.",
                        )}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogClose
              disabled={isUpdatingWslBackend}
              render={<Button variant="outline" disabled={isUpdatingWslBackend} />}
            >
              <T>Cancel</T>
            </AlertDialogClose>
            {pendingWslChange?.kind === "enable" ? (
              <>
                <Button
                  variant="outline"
                  onClick={() => handleConfirmEnableWsl("wsl-only")}
                  disabled={isUpdatingWslBackend || !canManageLocalBackend}
                >
                  {isUpdatingWslBackend ? (
                    <>
                      <Spinner size="sm" />
                      <T>Applying…</T>
                    </>
                  ) : (
                    gt("Use only WSL")
                  )}
                </Button>
                <Button
                  variant="default"
                  onClick={() => handleConfirmEnableWsl("both")}
                  disabled={isUpdatingWslBackend || !canManageLocalBackend}
                >
                  {isUpdatingWslBackend ? (
                    <>
                      <Spinner size="sm" />
                      <T>Applying…</T>
                    </>
                  ) : (
                    gt("Run both backends")
                  )}
                </Button>
              </>
            ) : (
              <Button
                variant={
                  pendingWslChange?.kind === "disable" ||
                  (pendingWslChange?.kind === "wsl-only" && pendingWslChange.nextValue)
                    ? "destructive"
                    : "default"
                }
                onClick={handleConfirmWslChange}
                disabled={isUpdatingWslBackend || !canManageLocalBackend}
              >
                {isUpdatingWslBackend ? (
                  <>
                    <Spinner size="sm" />
                    <T>Applying…</T>
                  </>
                ) : pendingWslChange?.kind === "disable" ? (
                  pendingWslChange.wasWslOnly ? (
                    gt("Switch to Windows")
                  ) : (
                    gt("Disable WSL")
                  )
                ) : pendingWslChange?.kind === "distro" ? (
                  gt("Switch distro")
                ) : pendingWslChange?.nextValue ? (
                  gt("Restart and enable")
                ) : (
                  gt("Restart and disable")
                )}
              </Button>
            )}
          </AlertDialogFooter>
        </AlertDialogPopup>
      </AlertDialog>
    </SettingsPageContainer>
  );
}
