import { thrownErrorMessage } from "@prismux/client-runtime/errors";
import { m } from "~/i18n/messages";
import * as Schema from "effect/Schema";
import type {
  DeviceHostSummary,
  DeviceSessionActivity,
  DeviceSummary,
  EnvironmentId,
  ThreadId,
} from "@prismux/core-contracts";
import { Bot, Hand, RotateCcw, ShieldAlert } from "lucide-react";
import { useGT } from "gt-react";
import { useRef, useState } from "react";
import {
  captureDeviceScreenshot,
  DeviceScreenshotError,
} from "@prismux/client-runtime/device/screenshot";
import { Button } from "~/components/ui/button";
import { deviceEnvironment, refreshDeviceHubAccess, useDeviceHubAccess } from "~/state/device";
import { useAtomCommand } from "~/state/use-atom-command";
import { DeviceControlsRail } from "./DeviceControlsRail";
import { DeviceStreamView } from "./DeviceStreamView";
import { DeviceToolsPanel } from "./DeviceToolsPanel";
import { useDeviceControls } from "./useDeviceControls";

const isDeviceScreenshotError = Schema.is(DeviceScreenshotError);

const DOWNLOAD_URL_LIFETIME_MS = 60_000;

export function DeviceWorkspace(props: {
  environmentId: EnvironmentId;
  threadId?: ThreadId;
  device: DeviceSummary;
  hostLabel: string;
  hostKind: DeviceHostSummary["kind"] | undefined;
  hostDiagnostics: string | undefined;
  sessionActivity?: DeviceSessionActivity | undefined;
  visible: boolean;
  onFloat: () => void;
  onClose: () => void;
  onPowerOff: () => void;
}) {
  const gt = useGT();
  const [toolsOpen, setToolsOpen] = useState(false);
  const [axOverlay, setAxOverlay] = useState(false);
  const [screenshotPending, setScreenshotPending] = useState(false);
  const [screenshotError, setScreenshotError] = useState<string | null>(null);
  const [pendingCloseKind, setPendingCloseKind] = useState<"close" | "powerOff" | null>(null);
  const [controlPending, setControlPending] = useState(false);
  const setControlCmd = useAtomCommand(deviceEnvironment.setControl, { reportFailure: false });

  const isAiActive = props.sessionActivity?.aiActive === true;
  const isUserTakeover = props.sessionActivity?.controlMode === "user";
  const showControlBanner = isAiActive || isUserTakeover;

  const toggleControlMode = (controlMode: "ai" | "user") => {
    if (!props.threadId || controlPending) return;
    setControlPending(true);
    void setControlCmd({
      environmentId: props.environmentId,
      input: {
        threadId: props.threadId,
        hostId: props.device.hostId,
        deviceId: props.device.id,
        controlMode,
      },
    }).finally(() => {
      setControlPending(false);
    });
  };

  const requestClose = (kind: "close" | "powerOff") => {
    if (isAiActive && !isUserTakeover) {
      setPendingCloseKind(kind);
      return;
    }
    if (kind === "powerOff") props.onPowerOff();
    else props.onClose();
  };
  // A capture always finishes, even if the panel hides or closes meanwhile; the user asked for it.
  const capturing = useRef(false);
  const access = useDeviceHubAccess(props.environmentId, props.device.hostId);
  // Settings and tools run commands on the device's own machine, which Expo and Simlock do not expose.
  const runsHostCommands = props.hostKind === "local" || props.hostKind === "ssh";
  const controls = useDeviceControls({
    ...props,
    access,
    visible: props.visible && runsHostCommands,
  });
  const saveScreenshot = () => {
    if (!access || capturing.current || !props.visible) return;
    capturing.current = true;
    setScreenshotPending(true);
    setScreenshotError(null);
    return captureDeviceScreenshot(
      { access, platform: props.device.platform, deviceId: props.device.id },
      // Never aborted: see `capturing` above.
      new AbortController().signal,
    )
      .then((image) => {
        const url = URL.createObjectURL(image);
        const link = document.createElement("a");
        link.href = url;
        link.download = `${props.device.name.replace(/[^a-z0-9-]/gi, "-")}-${Date.now()}.png`;
        document.body.append(link);
        link.click();
        link.remove();
        // The browser reads the blob after the click returns.
        window.setTimeout(() => URL.revokeObjectURL(url), DOWNLOAD_URL_LIFETIME_MS);
      })
      .catch((cause: unknown) => {
        if (isDeviceScreenshotError(cause) && cause.status === 401)
          refreshDeviceHubAccess(props.environmentId);
        setScreenshotError(
          thrownErrorMessage(cause, m) ?? gt("Screenshot capture failed. Try again."),
        );
      })
      .finally(() => {
        capturing.current = false;
        setScreenshotPending(false);
      });
  };
  return (
    <>
      <div className="relative flex min-h-0 min-w-0 flex-1 flex-col">
        {showControlBanner ? (
          <div
            data-device-ai-control-banner="1"
            className={
              isUserTakeover
                ? "flex flex-wrap items-center justify-between gap-2 border-b border-amber-500/25 bg-amber-500/10 px-3 py-1.5 text-xs text-foreground"
                : "flex flex-wrap items-center justify-between gap-2 border-b border-primary/25 bg-primary/10 px-3 py-1.5 text-xs text-foreground"
            }
          >
            <span className="flex min-w-0 items-center gap-1.5 font-medium">
              {isUserTakeover ? (
                <Hand className="size-3.5 shrink-0 text-amber-500" />
              ) : (
                <Bot className="size-3.5 shrink-0 animate-pulse text-primary" />
              )}
              <span className="truncate">
                {isUserTakeover
                  ? "你已接管控制（AI 操作已暂停）"
                  : (props.sessionActivity?.lastAction ?? "AI 正在调试此模拟器")}
              </span>
            </span>
            {props.threadId ? (
              <Button
                size="xs"
                variant={isUserTakeover ? "default" : "outline"}
                disabled={controlPending}
                className="h-6 gap-1 px-2 text-[11px]"
                onClick={() => toggleControlMode(isUserTakeover ? "ai" : "user")}
              >
                {isUserTakeover ? (
                  <>
                    <RotateCcw className="size-3" />
                    <span>交还 AI</span>
                  </>
                ) : (
                  <>
                    <Hand className="size-3" />
                    <span>接管控制</span>
                  </>
                )}
              </Button>
            ) : null}
          </div>
        ) : null}
        {pendingCloseKind ? (
          <div
            role="alert"
            className="flex flex-wrap items-center justify-between gap-2 border-b border-destructive/30 bg-destructive/10 px-3 py-1.5 text-xs text-foreground"
          >
            <span className="flex items-center gap-1.5 font-medium text-destructive">
              <ShieldAlert className="size-3.5 shrink-0" />
              <span>
                {pendingCloseKind === "powerOff"
                  ? "AI 正在调试该设备，确认关闭电源吗？"
                  : "AI 正在调试该设备，确认关闭模拟器面板吗？"}
              </span>
            </span>
            <div className="flex items-center gap-1.5">
              <Button
                size="xs"
                variant="outline"
                className="h-6 px-2 text-[11px]"
                onClick={() => setPendingCloseKind(null)}
              >
                继续观察
              </Button>
              <Button
                size="xs"
                variant="destructive"
                className="h-6 px-2 text-[11px]"
                onClick={() => {
                  const kind = pendingCloseKind;
                  setPendingCloseKind(null);
                  if (kind === "powerOff") props.onPowerOff();
                  else props.onClose();
                }}
              >
                确认关闭
              </Button>
            </div>
          </div>
        ) : null}
        {screenshotError || (controls.error && !toolsOpen) ? (
          <p role="alert" className="px-3 py-2 text-xs text-destructive">
            {screenshotError ?? controls.error}
          </p>
        ) : null}
        <div className="min-h-0 flex-1">
          <DeviceStreamView
            environmentId={props.environmentId}
            platform={props.device.platform}
            deviceName={props.device.name}
            deviceDescription={`${props.hostLabel} · ${props.device.version}`}
            deviceId={props.device.id}
            hostId={props.device.hostId}
            visible={props.visible}
            serveSimOnly={props.hostKind === "simlock"}
            axOverlay={axOverlay}
            aiTouchIndicator={props.sessionActivity?.lastTouch ?? null}
            allowPhoneView
            renderControls={(view) => (
              <DeviceControlsRail
                platform={props.device.platform}
                hostKind={props.hostKind}
                handle={view.handle}
                view={view}
                controls={controls}
                screenshotPending={screenshotPending}
                onScreenshot={() => void saveScreenshot()}
                toolsOpen={toolsOpen}
                onTools={() => setToolsOpen(!toolsOpen)}
                onFloat={props.onFloat}
                onClose={() => requestClose("close")}
                onPowerOff={() => requestClose("powerOff")}
              />
            )}
          />
        </div>
      </div>
      {toolsOpen ? (
        <DeviceToolsPanel
          environmentId={props.environmentId}
          device={props.device}
          controls={controls}
          hostDiagnostics={props.hostDiagnostics}
          access={access}
          axOverlay={axOverlay}
          onAxOverlayChange={setAxOverlay}
          onClose={() => setToolsOpen(false)}
          className="absolute inset-y-0 right-0 z-10 w-full max-w-72 border-l shadow-lg @[700px]:static @[700px]:w-72 @[700px]:shrink-0 @[700px]:shadow-none"
        />
      ) : null}
    </>
  );
}
