import { pipe } from "effect/Function";
import { PlusIcon, TerminalIcon } from "lucide-react";
import { useAtomValue } from "@effect/atom-react";
import { type KeyboardEvent, useEffect, useRef, useState } from "react";
import { T, useGT, useMessages, Var } from "gt-react";
import type {
  DesktopDiscoveredSshHost,
  DesktopSshEnvironmentTarget,
} from "@prismux/core-contracts";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@prismux/client-runtime/state/runtime";
import * as Option from "effect/Option";

import { formatDesktopSshTarget } from "./EnvironmentRow";
import { Input } from "../ui/input";
import { CommandShortcut } from "../ui/command";
import {
  Autocomplete,
  AutocompleteEmpty,
  AutocompleteInput,
  AutocompleteItem,
  AutocompleteList,
  AutocompletePopup,
} from "../ui/autocomplete";
import {
  Dialog,
  DialogDescription,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
  DialogTrigger,
} from "../ui/dialog";
import { toastManager } from "../ui/toast";
import { Alert, AlertDescription } from "../ui/alert";
import { Button } from "../ui/button";
import { connectSshEnvironment as connectSshEnvironmentAtom } from "~/connection/onboarding";
import { useEnvironmentQuery } from "~/state/query";
import { desktopSshHostsStateAtom, filterDiscoveredSshHosts } from "~/state/desktopSshHosts";
import type { EnvironmentPresentation } from "~/state/environments";
import { useAtomCommand } from "../../state/use-atom-command";
import { primaryServerKeybindingsAtom } from "~/state/server";
import {
  resolveShortcutCommand,
  shortcutLabelForCommand,
  threadJumpCommandForIndex,
  threadJumpIndexFromCommand,
} from "../../keybindings";
import {
  formatDesktopSshConnectionError,
  parseManualDesktopSshTarget,
} from "./ConnectionsSettings.logic";

const EMPTY_DISCOVERED_SSH_HOSTS: ReadonlyArray<DesktopDiscoveredSshHost> = [];
// known_hosts can list one host on several ports. Its own bracketed form keeps an IPv6
// host's port separate from the address; no portless known_hosts entry has that form.
const sshHostSuggestionValue = (target: DesktopDiscoveredSshHost) =>
  target.port === null ? target.alias : `[${target.alias}]:${target.port}`;

export function AddEnvironmentDialog({
  open,
  routeTarget,
  error,
  savedEnvironments,
  initialHost = "",
  hideTrigger = false,
  onOpenChange,
  onErrorChange,
}: {
  readonly open: boolean;
  readonly routeTarget: EnvironmentPresentation | null;
  readonly initialHost?: string;
  readonly hideTrigger?: boolean;
  readonly error: string | null;
  readonly savedEnvironments: ReadonlyArray<EnvironmentPresentation>;
  readonly onOpenChange: (open: boolean) => void;
  readonly onErrorChange: (error: string | null) => void;
}) {
  const gt = useGT();
  const desktopBridge = window.desktopBridge;
  const keybindings = useAtomValue(primaryServerKeybindingsAtom);
  const connectSshEnvironment = useAtomCommand(connectSshEnvironmentAtom, {
    reportFailure: false,
  });

  const savedDesktopSshEnvironmentKeys = (() => {
    const keys = new Set<string>();
    for (const environment of savedEnvironments) {
      const profile = environment.entry.profile;
      if (
        environment.entry.target._tag !== "SshConnectionTarget" ||
        Option.isNone(profile) ||
        profile.value._tag !== "SshConnectionProfile"
      ) {
        continue;
      }
      const target = profile.value.target;
      keys.add(target.alias);
      keys.add(formatDesktopSshTarget(target));
    }
    return keys;
  })();

  const [sshHost, setSshHost] = useState(initialHost);
  const [sshUsername, setSshUsername] = useState("");
  const [sshPort, setSshPort] = useState("");
  const [sshHostSuggestionsOpen, setSshHostSuggestionsOpen] = useState(false);
  const highlightedSshHostRef = useRef<DesktopDiscoveredSshHost | undefined>(undefined);
  const [isConnecting, setIsConnecting] = useState(false);
  const sessionRef = useRef(0);

  const isSshDiscoveryActive = desktopBridge !== undefined && open;
  const desktopSshHosts = useEnvironmentQuery(
    isSshDiscoveryActive ? desktopSshHostsStateAtom : null,
    useMessages(),
  );
  const refreshDesktopSshHosts = desktopSshHosts.refresh;
  // oxlint-disable-next-line prismux/no-unreasoned-state-sync -- rereads desktop SSH config through the bridge each time the dialog opens
  useEffect(() => {
    if (isSshDiscoveryActive) refreshDesktopSshHosts();
  }, [isSshDiscoveryActive, refreshDesktopSshHosts]);

  const discoveredSshHosts = desktopSshHosts.data ?? EMPTY_DISCOVERED_SSH_HOSTS;
  const unsavedDiscoveredSshHosts = discoveredSshHosts.filter((target) => {
    const address = formatDesktopSshTarget(target);
    return (
      !savedDesktopSshEnvironmentKeys.has(target.alias) &&
      (target.source === "ssh-config" || !savedDesktopSshEnvironmentKeys.has(address))
    );
  });
  const filteredDiscoveredSshHosts = filterDiscoveredSshHosts(unsavedDiscoveredSshHosts, sshHost);
  const isLoadingDiscoveredSshHosts = desktopSshHosts.isPending && desktopSshHosts.data === null;
  const discoveredSshHostsError = desktopSshHosts.error;
  const hasSshHostSuggestionContent =
    desktopBridge !== undefined &&
    (isLoadingDiscoveredSshHosts || unsavedDiscoveredSshHosts.length > 0);

  const handleOpenChange = (nextOpen: boolean) => {
    if (!nextOpen) {
      sessionRef.current += 1;
      setSshHost(initialHost);
      setSshUsername("");
      setSshPort("");
      setIsConnecting(false);
    }
    onOpenChange(nextOpen);
  };

  const connectSshTarget = async (target: DesktopSshEnvironmentTarget) => {
    const session = sessionRef.current;
    setIsConnecting(true);
    onErrorChange(null);
    const result = await connectSshEnvironment({
      target,
      label: "",
      ...(routeTarget ? { expectedEnvironmentId: routeTarget.environmentId } : {}),
    });
    if (result._tag === "Failure") {
      if (session === sessionRef.current && !isAtomCommandInterrupted(result)) {
        pipe(squashAtomCommandFailure(result), formatDesktopSshConnectionError, onErrorChange);
      }
      setIsConnecting(false);
      return;
    }

    handleOpenChange(false);
    toastManager.add({
      type: "success",
      title: routeTarget ? gt("Route added") : gt("Environment connected"),
      description: routeTarget
        ? gt("{environment} can now be reached over SSH {host}.", {
            environment: routeTarget.label,
            host: target.alias,
          })
        : gt("{host} is ready over an SSH-managed tunnel.", { host: target.alias }),
    });
    setIsConnecting(false);
  };

  const handleSubmit = async () => {
    let target: DesktopSshEnvironmentTarget;
    try {
      target = parseManualDesktopSshTarget({
        host: sshHost,
        username: sshUsername,
        port: sshPort,
      });
    } catch (parseError) {
      onErrorChange(formatDesktopSshConnectionError(parseError));
      return;
    }

    await connectSshTarget(target);
  };

  const handleFieldKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.nativeEvent.isComposing || event.keyCode === 229) return;
    if (event.key === "Enter" && sshHost.trim().length > 0) {
      event.preventDefault();
      void handleSubmit();
    }
  };

  const handleSelectSshHostSuggestion = async (target: DesktopDiscoveredSshHost) => {
    if (isConnecting || !desktopBridge) return;

    const session = sessionRef.current;
    setIsConnecting(true);
    onErrorChange(null);
    setSshHost(target.alias);
    let resolved: DesktopSshEnvironmentTarget;
    try {
      resolved = await desktopBridge.resolveSshHost(target.alias);
    } catch (resolveError) {
      if (session === sessionRef.current) {
        onErrorChange(formatDesktopSshConnectionError(resolveError));
      }
      setIsConnecting(false);
      return;
    }
    if (session !== sessionRef.current) {
      setIsConnecting(false);
      return;
    }
    if (target.port !== null) resolved = { ...resolved, port: target.port };
    setSshUsername(resolved.username ?? "");
    setSshPort(resolved.port === null ? "" : String(resolved.port));
    await connectSshTarget(resolved);
  };

  const handleHostKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.nativeEvent.isComposing || event.keyCode === 229) return;

    const isPopupVisible = sshHostSuggestionsOpen && hasSshHostSuggestionContent;
    if (isPopupVisible) {
      const command = resolveShortcutCommand(event, keybindings, {
        platform: navigator.platform,
        context: { modelPickerOpen: false },
      });
      const index = threadJumpIndexFromCommand(command ?? "");
      const target = index === null ? undefined : filteredDiscoveredSshHosts[index];
      if (target) {
        event.preventDefault();
        event.stopPropagation();
        setSshHostSuggestionsOpen(false);
        void handleSelectSshHostSuggestion(target);
        return;
      }

      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        return;
      }
    }

    const hasHighlighted = isPopupVisible && highlightedSshHostRef.current !== undefined;
    if (
      !event.defaultPrevented &&
      !hasHighlighted &&
      event.key === "Enter" &&
      sshHost.trim().length > 0
    ) {
      event.preventDefault();
      void handleSubmit();
    }
  };

  return (
    <Dialog open={open} onOpenChange={handleOpenChange}>
      {hideTrigger ? null : (
        <DialogTrigger
          render={
            <Button size="sm" variant="outline" aria-label={gt("Add SSH computer")}>
              <PlusIcon className="size-3.5" />
              <span>
                <T>Add SSH computer</T>
              </span>
            </Button>
          }
        />
      )}
      <DialogPopup className="max-h-[80dvh] sm:max-w-lg">
        <DialogHeader>
          <DialogTitle>
            <span className="inline-flex items-center gap-2">
              <TerminalIcon aria-hidden className="size-4 text-muted-foreground" />
              {routeTarget
                ? gt("Add SSH route to {environment}", { environment: routeTarget.label })
                : gt("Add SSH computer")}
            </span>
          </DialogTitle>
          <DialogDescription>
            {routeTarget
              ? gt(
                  "Connect to this computer over another SSH host or alias. It joins the existing routes.",
                )
              : gt(
                  "Use your local ~/.ssh/config, SSH agent, and known hosts to connect directly to another computer.",
                )}
          </DialogDescription>
        </DialogHeader>
        <DialogPanel>
          <div className="space-y-4">
            <div className="block">
              <label
                htmlFor="saved-backend-ssh-host"
                className="mb-1.5 block text-xs font-medium text-foreground"
              >
                <T>SSH host or alias</T>
              </label>
              <Autocomplete
                items={filteredDiscoveredSshHosts}
                itemToStringValue={sshHostSuggestionValue}
                mode="none"
                openOnInputClick
                open={sshHostSuggestionsOpen}
                onOpenChange={setSshHostSuggestionsOpen}
                onItemHighlighted={(target) => {
                  highlightedSshHostRef.current = target;
                }}
                value={sshHost}
                onValueChange={(value, eventDetails) => {
                  setSshHost(value);
                  if (eventDetails.reason !== "item-press") return;

                  const target = filteredDiscoveredSshHosts.find(
                    (host) => sshHostSuggestionValue(host) === value,
                  );
                  if (target) void handleSelectSshHostSuggestion(target);
                }}
              >
                <AutocompleteInput
                  id="saved-backend-ssh-host"
                  onKeyDown={handleHostKeyDown}
                  placeholder={gt("Search hosts or type devbox")}
                  disabled={isConnecting}
                  spellCheck={false}
                />
                {hasSshHostSuggestionContent ? (
                  <AutocompletePopup>
                    {isLoadingDiscoveredSshHosts ? (
                      <div className="px-3 py-2 text-xs text-muted-foreground">
                        <T>Loading hosts…</T>
                      </div>
                    ) : filteredDiscoveredSshHosts.length > 0 ? (
                      <AutocompleteList className="max-h-72">
                        {filteredDiscoveredSshHosts.map((target, index) => {
                          const address = formatDesktopSshTarget(target);
                          const shortcutCommand =
                            index < 9 ? threadJumpCommandForIndex(index) : null;
                          const shortcutLabel = shortcutCommand
                            ? shortcutLabelForCommand(
                                keybindings,
                                shortcutCommand,
                                navigator.platform,
                              )
                            : null;
                          return (
                            <AutocompleteItem
                              key={`${target.alias}:${target.hostname}:${target.port ?? ""}`}
                              value={target}
                              className="h-8 min-h-8 whitespace-nowrap"
                            >
                              <span className="min-w-0 truncate text-sm font-medium">
                                {target.alias}
                              </span>
                              {address !== target.alias ? (
                                <span className="min-w-0 flex-1 truncate text-xs text-muted-foreground">
                                  {address}
                                </span>
                              ) : (
                                <span className="flex-1" />
                              )}
                              {shortcutLabel ? (
                                <CommandShortcut className="shrink-0">
                                  {shortcutLabel}
                                </CommandShortcut>
                              ) : null}
                            </AutocompleteItem>
                          );
                        })}
                      </AutocompleteList>
                    ) : (
                      <AutocompleteEmpty className="break-all">
                        <T>
                          No hosts match "<Var>{sshHost.trim()}</Var>".
                        </T>
                      </AutocompleteEmpty>
                    )}
                  </AutocompletePopup>
                ) : null}
              </Autocomplete>
            </div>
            <div className="grid gap-3 sm:grid-cols-[minmax(0,1fr)_7rem]">
              <label className="block">
                <span className="mb-1.5 block text-xs font-medium text-foreground">
                  <T>Username</T>
                </span>
                <Input
                  value={sshUsername}
                  onChange={(event) => setSshUsername(event.target.value)}
                  onKeyDown={handleFieldKeyDown}
                  placeholder="root"
                  disabled={isConnecting}
                  spellCheck={false}
                />
              </label>
              <label className="block">
                <span className="mb-1.5 block text-xs font-medium text-foreground">
                  <T>Port</T>
                </span>
                <Input
                  value={sshPort}
                  onChange={(event) => setSshPort(event.target.value)}
                  onKeyDown={handleFieldKeyDown}
                  placeholder="22"
                  inputMode="numeric"
                  disabled={isConnecting}
                  spellCheck={false}
                />
              </label>
            </div>
            {error || discoveredSshHostsError ? (
              <Alert variant="error">
                <AlertDescription>{error ?? discoveredSshHostsError}</AlertDescription>
              </Alert>
            ) : null}
            <Button
              variant="default"
              className="w-full"
              disabled={isConnecting}
              onClick={() => void handleSubmit()}
            >
              <PlusIcon className="size-3.5" />
              {isConnecting
                ? gt("Connecting…")
                : routeTarget
                  ? gt("Add SSH route")
                  : gt("Connect via SSH")}
            </Button>
          </div>
        </DialogPanel>
      </DialogPopup>
    </Dialog>
  );
}
