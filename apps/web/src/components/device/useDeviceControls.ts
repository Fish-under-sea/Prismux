import { useAtomMount, useAtomSet, useAtomValue } from "@effect/atom-react";
import type { DeviceHubAccess } from "@prismux/client-runtime/state/deviceHubAccess";
import type {
  DeviceActionInput,
  DeviceSummary,
  EnvironmentId,
  ThreadId,
} from "@prismux/core-contracts";
import { useGT } from "gt-react";
import { useEffect, useEffectEvent, useRef, useState } from "react";
import { toastManager } from "~/components/ui/toast";
import { deviceDetailAtom, deviceDetailReadAtom, deviceEnvironment } from "~/state/device";
import { formatEnvironmentQueryError } from "~/state/query";
import { useAtomCommand } from "~/state/use-atom-command";
import { deviceForegroundAtom, NO_FOREGROUND_ATOM, NOOP_ATOM } from "./deviceHubAtoms";

/** 面板和浮窗共用同一条交还路径。收到宿主确认前保持真实控制人，不提前解除触控锁。 */
export function useDeviceControlTransfer(options: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId | undefined;
  readonly hostId: string;
  readonly deviceId: string;
}) {
  const gt = useGT();
  const [controlPending, setControlPending] = useState(false);
  const busy = useRef(false);
  const setControl = useAtomCommand(deviceEnvironment.setControl, { reportFailure: false });
  const toggleControlMode = (controlMode: "ai" | "user") => {
    const { environmentId, threadId, hostId, deviceId } = options;
    if (!threadId || busy.current) return;
    busy.current = true;
    setControlPending(true);
    void setControl({ environmentId, input: { threadId, hostId, deviceId, controlMode } })
      .then((result) => {
        if (result._tag === "Failure") {
          toastManager.add({
            type: "error",
            title: controlMode === "ai" ? gt("Return to agent") : gt("Take over"),
            description: formatEnvironmentQueryError(result.cause),
          });
        }
      })
      .finally(() => {
        busy.current = false;
        setControlPending(false);
      });
  };
  return { controlPending, toggleControlMode };
}

type ActionBody = DeviceActionInput extends infer A
  ? A extends { readonly type: string }
    ? Omit<A, "hostId" | "deviceId">
    : never
  : never;

/** Mount keyed by device. */
export function useDeviceControls(options: {
  environmentId: EnvironmentId;
  device: DeviceSummary;
  access: DeviceHubAccess | null;
  visible: boolean;
  toolsOpen?: boolean;
}) {
  const { environmentId, device, access, visible, toolsOpen = false } = options;
  const runAction = useAtomCommand(deviceEnvironment.action, { reportFailure: false });
  const runDetail = useAtomCommand(deviceEnvironment.detail, { reportFailure: false });
  const { hostId, id: deviceId } = device;
  const key = { environmentId, hostId, deviceId };
  const { detail, error } = useAtomValue(deviceDetailAtom(key));
  const setView = useAtomSet(deviceDetailAtom(key));
  useAtomMount(visible ? deviceDetailReadAtom(key) : NOOP_ATOM);
  const foreground = useAtomValue(
    access && visible
      ? deviceForegroundAtom({ access, platform: device.platform, deviceId })
      : NO_FOREGROUND_ATOM,
  );
  const [pending, setPending] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  // Hiding does not cancel host commands, so actions stay serialized until settlement
  // rather than letting a reopened panel race the previous command.
  const busy = useRef(false);
  const refreshBusy = useRef(false);

  const refresh = () => {
    if (!visible || refreshBusy.current) return Promise.resolve(false);
    refreshBusy.current = true;
    setRefreshing(true);
    return runDetail({
      environmentId,
      input: { hostId, deviceId },
    })
      .then((result) => {
        setView((current) =>
          result._tag === "Success"
            ? { detail: result.value, error: null }
            : { ...current, error: formatEnvironmentQueryError(result.cause) },
        );
        return result._tag === "Success";
      })
      .finally(() => {
        refreshBusy.current = false;
        setRefreshing(false);
      });
  };

  const triggerRefresh = useEffectEvent((_scopeKey: string) => {
    void refresh();
  });
  const scopeKey = `${environmentId}\u0000${hostId}\u0000${deviceId}`;

  // oxlint-disable-next-line prismux/no-unreasoned-state-sync -- re-reads live device detail on tools drawer open and window focus
  useEffect(() => {
    if (!visible || !toolsOpen) return;
    triggerRefresh(scopeKey);
    const onFocus = () => {
      if (document.visibilityState === "visible") triggerRefresh(scopeKey);
    };
    window.addEventListener("focus", onFocus);
    document.addEventListener("visibilitychange", onFocus);
    return () => {
      window.removeEventListener("focus", onFocus);
      document.removeEventListener("visibilitychange", onFocus);
    };
  }, [visible, toolsOpen, scopeKey]);

  const available = detail !== null && visible;
  const act = async (body: ActionBody) => {
    if (busy.current || !available) return false;
    busy.current = true;
    setPending(true);
    setView((current) => ({ ...current, error: null }));
    return runAction({
      environmentId,
      input: { hostId, deviceId, ...body } as DeviceActionInput,
    })
      .then((result) => {
        setView((current) =>
          result._tag === "Success"
            ? { detail: result.value, error: null }
            : { ...current, error: formatEnvironmentQueryError(result.cause) },
        );
        return result._tag === "Success";
      })
      .finally(() => {
        busy.current = false;
        setPending(false);
      });
  };

  return {
    detail,
    pending,
    refreshing,
    error,
    act,
    refresh,
    disabled: pending || !detail || !visible,
    foregroundApp: foreground === undefined ? (detail?.foregroundApp ?? null) : foreground,
  };
}

export type DeviceControls = ReturnType<typeof useDeviceControls>;
