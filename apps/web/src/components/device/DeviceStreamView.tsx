import type {
  DeviceControlOwner,
  DeviceControlState,
  DevicePlatform,
  DeviceSessionActivity,
  DeviceSessionTouchIndicator,
  EnvironmentId,
} from "@prismux/core-contracts";
import { useAtomValue } from "@effect/atom-react";
import { AsyncResult, Atom } from "effect/reactivity";
import { T, useGT } from "gt-react";
import { useEffect, useId, useRef, useState, type ReactNode } from "react";

import { cn } from "~/lib/utils";
import { Button } from "~/components/ui/button";
import { renewDeviceHubAccess, useDeviceHubAccess } from "~/state/device";
import type { PhoneScreenRect } from "@prismux/client-runtime/device/phone-viewer";
import { resolveDeviceShape } from "@prismux/client-runtime/device/shape-profile";
import { AgentControlOverlay } from "~/components/AgentControlOverlay";
import { AgentPointerGlyph } from "~/components/preview/AgentBrowserCursor";
import { deviceKeyboard, deviceModel } from "./deviceModels";
import { fitDeviceFrame } from "./deviceFrameLayout";
import { DeviceDuoViewport } from "./DeviceDuoViewport";
import { DeviceDuoControls } from "./DeviceDuoControls";
import { DeviceAndroidFoldControls } from "./DeviceAndroidFoldControls";
import { DevicePhoneViewport } from "./DevicePhoneViewport";
import { DeviceLoadingView } from "./DeviceLoadingView";
import type { DeviceAxElement } from "./deviceHubApi";
import { androidFoldViewAtom, deviceAxElementsAtom } from "./deviceHubAtoms";
import {
  deviceScreenKey,
  deviceStreamSessionAtom,
  type DeviceStreamSession,
  IDLE_DEVICE_STREAM_STATE,
} from "./deviceStreamSession";
import type { DeviceHardwareButton, DeviceScreenSize } from "@prismux/client-runtime/device/stream";
import { observeResize } from "~/lib/observeResize";

const NO_SESSION_ATOM = Atom.make<DeviceStreamSession | null>(null).pipe(
  Atom.withLabel("device-stream:none"),
);
const NO_AX_ELEMENTS: ReadonlyArray<DeviceAxElement> = [];
const NO_AX_ATOM = Atom.make(AsyncResult.initial<ReadonlyArray<DeviceAxElement>, never>()).pipe(
  Atom.withLabel("device-ax-elements:none"),
);
const CONTROLS_RAIL_WIDTH = 56;

function displaySize(screen: DeviceScreenSize) {
  const landscape =
    screen.orientation === "landscape_left" || screen.orientation === "landscape_right";
  const short = Math.min(screen.width, screen.height);
  const long = Math.max(screen.width, screen.height);
  return landscape ? { width: long, height: short } : { width: short, height: long };
}

function DeviceTouchFeedback(props: {
  readonly touch: DeviceSessionTouchIndicator;
  readonly label: string;
  readonly width: number;
  readonly height: number;
}) {
  const { touch, width, height } = props;
  const gradientId = useId();
  const gesture = touch.gesture ?? "tap";
  const duration = touch.durationMs ?? (gesture === "swipe" ? 280 : 0);
  // 小窗或三维视图重新挂载时，按事件发生时刻扣除已过去的时间。
  const [remaining] = useState(() => {
    const elapsed = Date.now() - Date.parse(touch.at);
    return Number.isFinite(elapsed) ? duration + 800 - Math.max(0, elapsed) : 0;
  });
  const elapsedMs = duration + 800 - remaining;
  const [expired, setExpired] = useState(remaining <= 0);
  // oxlint-disable-next-line prismux/no-unreasoned-state-sync -- 仅销毁当前手势的装饰层，不让计时器重绘设备流或三维画布
  useEffect(() => {
    if (remaining <= 0) return;
    const timer = window.setTimeout(() => setExpired(true), remaining);
    return () => window.clearTimeout(timer);
  }, [remaining]);
  if (expired) return null;
  const percentage = (value: number, size: number) =>
    Math.max(0, Math.min(100, (value / size) * 100));
  const x = percentage(touch.x, width);
  const y = percentage(touch.y, height);
  const swipe = gesture === "swipe" && touch.endX !== undefined && touch.endY !== undefined;
  const endX = swipe ? percentage(touch.endX!, width) : x;
  const endY = swipe ? percentage(touch.endY!, height) : y;
  return (
    <div
      aria-hidden="true"
      data-device-ai-touch-ripple="1"
      data-gesture={gesture}
      className="pointer-events-none absolute inset-0 z-20 overflow-hidden"
      style={
        {
          "--pmx-touch-duration": `${duration}ms`,
          "--pmx-touch-delay": `${-elapsedMs}ms`,
          "--pmx-pointer-x": `${endX}cqw`,
          "--pmx-pointer-y": `${endY}cqh`,
          "--pmx-touch-from-x": `${x - endX}cqw`,
          "--pmx-touch-from-y": `${y - endY}cqh`,
        } as React.CSSProperties
      }
    >
      <span className="pmx-ego-pointer-grid" />
      {swipe ? (
        <svg className="absolute inset-0 size-full text-primary" fill="none">
          <defs>
            <linearGradient
              id={gradientId}
              gradientUnits="userSpaceOnUse"
              x1={`${x}%`}
              y1={`${y}%`}
              x2={`${endX}%`}
              y2={`${endY}%`}
            >
              <stop stopColor="var(--pmx-ego-trail-start)" stopOpacity="0.62" />
              <stop offset="0.6" stopColor="currentColor" stopOpacity="0.76" />
              <stop offset="1" stopColor="var(--pmx-ego-cool)" />
            </linearGradient>
          </defs>
          <line
            className="pmx-ego-touch-trail"
            x1={`${x}%`}
            y1={`${y}%`}
            x2={`${endX}%`}
            y2={`${endY}%`}
            pathLength="1"
            stroke={`url(#${gradientId})`}
            strokeWidth="3"
            strokeLinecap="round"
            vectorEffect="non-scaling-stroke"
          />
          <circle
            className="pmx-ego-swipe-origin"
            cx={`${x}%`}
            cy={`${y}%`}
            r="3.5"
            strokeWidth="1.5"
          />
        </svg>
      ) : null}
      <div
        className="pmx-ego-touch-contact absolute size-full"
        style={
          {
            left: `${endX}%`,
            top: `${endY}%`,
            "--pmx-touch-angle": `${Math.atan2((endY - y) * height, (endX - x) * width)}rad`,
          } as React.CSSProperties
        }
      >
        {swipe ? (
          <svg
            className="pmx-ego-swipe-direction"
            width="28"
            height="18"
            viewBox="0 0 28 18"
            fill="none"
          >
            <path
              d="m9 4 6 5-6 5"
              stroke="currentColor"
              strokeWidth="2.5"
              strokeLinecap="round"
              strokeLinejoin="round"
            />
          </svg>
        ) : gesture === "long_press" ? (
          <svg
            data-device-hold-progress=""
            className="pmx-ego-hold-progress"
            viewBox="0 0 40 40"
            fill="none"
          >
            <circle cx="20" cy="20" r="16" stroke="currentColor" opacity="0.28" strokeWidth="3" />
            <circle
              cx="20"
              cy="20"
              r="16"
              pathLength="1"
              stroke="currentColor"
              strokeLinecap="round"
              strokeWidth="3"
            />
          </svg>
        ) : null}
        <span className="pmx-ego-touch-ring absolute left-0 top-0 size-9 rounded-full border border-primary/70 bg-primary/15" />
        <span className="pmx-ego-touch-core absolute left-0 top-0 size-3 rounded-full bg-primary" />
        <AgentPointerGlyph label={props.label} press={swipe ? undefined : touch.at} />
      </div>
    </div>
  );
}

// serve-sim sends raw portrait framebuffers even when iOS reports landscape; rotate the display.
function screenRotation(platform: DevicePlatform, screen: DeviceScreenSize | null): number {
  if (platform !== "ios" || !screen || screen.width > screen.height) return 0;
  switch (screen.orientation) {
    case "landscape_left":
      return 90;
    case "landscape_right":
      return -90;
    case "portrait_upside_down":
      return 180;
    default:
      return 0;
  }
}

export interface DeviceViewControls {
  readonly phone: boolean;
  readonly streaming: boolean;
  readonly locked?: boolean | undefined;
  readonly phoneUnavailableReason: string | null;
  readonly showPhone: () => void;
  readonly showFlat: () => void;
  readonly resetView: () => void;
  readonly foldingControls?: ReactNode;
  readonly keyboard: { readonly attached: boolean; readonly toggle: () => void } | null;
  readonly handle: DeviceStreamHandle | null;
}

export interface DeviceStreamHandle {
  readonly pressButton: (button: DeviceHardwareButton) => void;
  readonly rotate: () => void;
  readonly inputConnected: boolean;
}

export function DeviceStreamView(props: {
  readonly environmentId: EnvironmentId;
  readonly platform: DevicePlatform;
  readonly deviceId: string;
  readonly deviceName?: string;
  readonly deviceDescription?: string;
  readonly visible: boolean;
  readonly hostId: string;
  readonly allowPhoneView?: boolean;
  readonly renderControls?: (view: DeviceViewControls) => ReactNode;
  readonly axOverlay?: boolean;
  readonly aiTouchIndicator?: DeviceSessionTouchIndicator | null;
  readonly controlOwner?: DeviceControlOwner | undefined;
  readonly controlState?: DeviceControlState | undefined;
  readonly sessionActivity?: DeviceSessionActivity | undefined;
  readonly controlPending?: boolean | undefined;
  readonly compactControlOverlay?: boolean | undefined;
  readonly onRequestTakeOver?: (() => void) | undefined;
  readonly onReturnToAgent?: (() => void) | undefined;
  readonly onInputText?: ((text: string) => Promise<boolean>) | undefined;
  /** Lets a parent read this view's own stream state, such as its screen size. */
  readonly viewId?: string;
  /** The host serves only serve-sim's stream and input socket (Simlock). */
  readonly serveSimOnly?: boolean;
}) {
  const model = deviceModel(props.platform, props.deviceName ?? "");
  const isDuo = model?.id === "iphone-duo";
  const gt = useGT();
  const imeInputRef = useRef<HTMLTextAreaElement | null>(null);
  const composingRef = useRef(false);
  const isAgentControlled = props.controlOwner === "agent";
  const focusKeyboardTarget = () => {
    imeInputRef.current?.focus({ preventScroll: true });
  };
  const dispatchCommittedText = (text: string, options?: { readonly isPaste?: boolean }) => {
    if (!text || isAgentControlled || !client) return;
    const hasNonAscii = /[^\x20-\x7e\r\n\t]/u.test(text);
    if (props.platform === "ios") {
      if (props.onInputText && (options?.isPaste || hasNonAscii)) {
        void props.onInputText(text).then((ok) => {
          if (ok) client.sendPasteShortcut();
        });
        return;
      }
      client.sendText(text);
      return;
    }
    if (hasNonAscii && props.onInputText) {
      void props.onInputText(text);
      return;
    }
    client.sendText(text);
  };
  const [presentation, setPresentation] = useState<"phone" | "flat">("phone");
  const [keyboardAttached, setKeyboardAttached] = useState(false);
  const [phoneScreenRect, setPhoneScreenRect] = useState<PhoneScreenRect | null>(null);
  const cancelPhoneInputRef = useRef<(() => void) | null>(null);
  const cancelPhoneInput = () => cancelPhoneInputRef.current?.();
  const resetViewRef = useRef<(() => void) | null>(null);
  const onResetReady = (reset: (() => void) | null) => {
    resetViewRef.current = reset;
  };
  const onInputCancel = (cancel: (() => void) | null) => {
    cancelPhoneInputRef.current = cancel;
  };
  const access = useDeviceHubAccess(props.environmentId, props.hostId);
  const ownViewId = useId();
  const viewId = props.viewId ?? ownViewId;
  const session = useAtomValue(
    access && props.visible
      ? deviceStreamSessionAtom({
          environmentId: props.environmentId,
          hostId: props.hostId,
          platform: props.platform,
          deviceId: props.deviceId,
          access,
          serveSimOnly: props.serveSimOnly === true,
          viewId,
        })
      : NO_SESSION_ATOM,
  );
  const client = session?.stream ?? null;
  const canvas = session?.canvas ?? null;
  const { status, detail, hasFrame, screen, mjpegUrl, mjpegGeneration, duoControl } =
    session?.state ?? IDLE_DEVICE_STREAM_STATE;
  const inputState = session?.state.input ?? IDLE_DEVICE_STREAM_STATE.input;
  const phoneUnavailable = session?.state.phoneUnavailable ?? false;
  const foldAngle = useAtomValue(
    androidFoldViewAtom(deviceScreenKey(props.environmentId, props.hostId, props.deviceId)),
  ).angle;
  const attachMjpegImage = (image: HTMLImageElement | null) => {
    if (!client || !image) return;
    client.setMjpegImage(image);
    return () => client.setMjpegImage(null);
  };
  const mountCanvas = (node: HTMLDivElement | null) => {
    if (!node || !canvas) return;
    node.append(canvas);
    return () => canvas.remove();
  };

  const display = screen && screen.width > 0 && screen.height > 0 ? displaySize(screen) : null;
  const aspect = display
    ? display.width / display.height
    : props.platform === "ios"
      ? 9 / 19.5
      : 9 / 20;
  const touch = props.controlState ? props.controlState.lastTouch : props.aiTouchIndicator;
  // 已有控制权记录时，只允许对该记录明确绑定的线程发出中断。
  const controllerThreadId = props.controlState
    ? props.controlState.controllerThreadId
    : props.sessionActivity?.threadId;
  const overlay = {
    threadRef: controllerThreadId
      ? { environmentId: props.environmentId, threadId: controllerThreadId }
      : undefined,
    owner: props.controlOwner ?? "unclaimed",
    controlState: props.controlState,
    sessionActivity: props.sessionActivity,
    canToggle: Boolean(props.onRequestTakeOver || props.onReturnToAgent),
    pending: props.controlPending === true,
    compact: props.compactControlOverlay === true,
    onTakeOver: () => props.onRequestTakeOver?.(),
    onReturnToAgent: () => props.onReturnToAgent?.(),
  } as const;
  const touchFeedback =
    isAgentControlled && touch && display ? (
      <DeviceTouchFeedback
        key={touch.at}
        touch={touch}
        label={
          props.controlState?.lastAction ||
          props.sessionActivity?.lastAction ||
          (touch.gesture === "swipe"
            ? gt("Swipe")
            : touch.gesture === "long_press"
              ? gt("Long press")
              : gt("Tap"))
        }
        {...display}
      />
    ) : null;

  const retainingFrame =
    status === "connecting" && hasFrame && inputState.connected && screen !== null;
  const showPhone =
    props.allowPhoneView &&
    (status === "streaming" || retainingFrame) &&
    props.visible &&
    presentation === "phone" &&
    !phoneUnavailable &&
    !mjpegUrl &&
    !props.axOverlay &&
    (!isDuo || screen?.supportsHingeAngle === true);
  const controlsInset = props.renderControls && !showPhone ? CONTROLS_RAIL_WIDTH : 0;

  // Fit the frame in both dimensions; pinned CSS height plus a width clamp distorts aspect-ratio.
  const [host, setHost] = useState({ width: 0, height: 0 });
  const hostRef = (element: HTMLDivElement | null) => {
    if (!element) return;
    const update = () => {
      const rect = element.getBoundingClientRect();
      setHost((current) =>
        current.width === rect.width && current.height === rect.height
          ? current
          : { width: rect.width, height: rect.height },
      );
    };
    update();
    return observeResize(element, update);
  };
  const frame = fitDeviceFrame(aspect, host.width, host.height, controlsInset);

  const rotation = screenRotation(props.platform, screen);

  const sideways = rotation === 90 || rotation === -90;
  const mediaStyle: React.CSSProperties = sideways
    ? {
        width: frame.height,
        height: frame.width,
        left: (frame.width - frame.height) / 2,
        top: (frame.height - frame.width) / 2,
        transform: `rotate(${rotation}deg)`,
      }
    : {
        width: frame.width,
        height: frame.height,
        ...(rotation ? { transform: `rotate(${rotation}deg)` } : {}),
      };

  const axResult = useAtomValue(
    props.axOverlay && access && props.visible
      ? deviceAxElementsAtom({ access, platform: props.platform, deviceId: props.deviceId })
      : NO_AX_ATOM,
  );
  const axElements = AsyncResult.getOrElse(axResult, () => NO_AX_ELEMENTS);

  const activePointer = useRef<{ id: number; x: number; y: number } | null>(null);
  // oxlint-disable-next-line prismux/no-unreasoned-state-sync -- clears pointer ownership when its device input connection disconnects or is replaced
  useEffect(() => {
    if (!client || !inputState.connected) return;
    return () => {
      activePointer.current = null;
    };
  }, [client, inputState.connected]);
  // oxlint-disable-next-line prismux/no-unreasoned-state-sync -- 接管时释放已捕获的手指，防止旧指针继续向模拟器发包
  useEffect(() => {
    const active = activePointer.current;
    if (!isAgentControlled || !active) return;
    activePointer.current = null;
    client?.sendTouch("end", active.x, active.y);
  }, [client, isAgentControlled]);
  const normalizedPoint = (event: React.PointerEvent<HTMLElement>) => {
    const rect = event.currentTarget.getBoundingClientRect();
    const x = (event.clientX - rect.left) / rect.width;
    const y = (event.clientY - rect.top) / rect.height;
    return { x: Math.min(1, Math.max(0, x)), y: Math.min(1, Math.max(0, y)) };
  };

  const endPointer = (event: React.PointerEvent<HTMLElement>) => {
    const pointer = activePointer.current;
    if (pointer?.id !== event.pointerId) return;
    activePointer.current = null;
    const { x, y } = event.type === "lostpointercapture" ? pointer : normalizedPoint(event);
    client?.sendTouch("end", x, y);
  };

  const phoneUnavailableReason =
    isDuo && !screen?.supportsHingeAngle
      ? gt("iPhone Duo 3D requires Device Hub {version} or newer", { version: "0.11.0" })
      : phoneUnavailable
        ? gt("3D is unavailable on this browser")
        : mjpegUrl
          ? gt("3D requires the H.264 stream")
          : props.axOverlay
            ? gt("Turn off accessibility frames to use 3D")
            : null;

  const keyboardSource = deviceKeyboard(props.platform, props.deviceName ?? "");
  const resetView = () => {
    if (!isDuo) {
      const orientation = keyboardAttached ? "landscape_right" : "portrait";
      if (screen?.orientation !== orientation) client?.setOrientation(orientation);
    }
    resetViewRef.current?.();
  };
  const profile = resolveDeviceShape({
    platform: props.platform,
    name: props.deviceName ?? "",
    portraitAspect: Math.min(aspect, 1 / aspect),
  });

  return (
    <div
      className={cn(
        "relative flex size-full min-h-0 min-w-0",
        props.allowPhoneView ? "bg-background" : "bg-black/90",
      )}
    >
      {props.renderControls ? (
        <DeviceControlsSlot
          renderControls={props.renderControls}
          view={{
            phone: !!showPhone,
            streaming: status === "streaming",
            locked: isAgentControlled,
            phoneUnavailableReason,
            foldingControls:
              props.platform === "android" && access ? (
                <DeviceAndroidFoldControls
                  key={`${props.hostId}:${props.deviceId}`}
                  access={access}
                  deviceId={props.deviceId}
                  visible={props.visible}
                  enabled={status === "streaming"}
                  screenWidth={screen?.width}
                  screenHeight={screen?.height}
                  deviceKey={deviceScreenKey(props.environmentId, props.hostId, props.deviceId)}
                  renewAccess={() => renewDeviceHubAccess(props.environmentId, props.hostId)}
                />
              ) : showPhone && isDuo && screen?.supportsHingeAngle ? (
                <DeviceDuoControls
                  screen={screen}
                  state={duoControl}
                  enabled={inputState.connected}
                  onCommand={(command) => {
                    cancelPhoneInput();
                    client?.controlDuo(command);
                  }}
                />
              ) : null,
            keyboard:
              showPhone && keyboardSource
                ? {
                    attached: keyboardAttached,
                    toggle: () => {
                      cancelPhoneInput();
                      if (!keyboardAttached && screen?.orientation !== "landscape_right")
                        client?.setOrientation("landscape_right");
                      setKeyboardAttached(!keyboardAttached);
                    },
                  }
                : null,
            showPhone: () => setPresentation("phone"),
            showFlat: () => setPresentation("flat"),
            handle: client
              ? {
                  pressButton: client.pressButton,
                  rotate: client.rotate,
                  inputConnected: inputState.connected,
                }
              : null,
          }}
          onResetView={resetView}
        />
      ) : null}
      <div
        ref={hostRef}
        data-device-agent-controlled={isAgentControlled ? "1" : undefined}
        className={cn(
          "relative flex min-h-0 min-w-0 flex-1 items-center justify-center overflow-hidden outline-none",
          // Focus ring only on explicit keyboard focus; agent-controlled state uses the borderless Ego-Lite aura below.
          "after:pointer-events-none after:absolute after:inset-0 after:z-10 focus-visible:after:ring-2 focus-visible:after:ring-inset focus-visible:after:ring-ring",
          controlsInset && "pr-14",
        )}
        tabIndex={0}
        role="application"
        aria-label={
          props.platform === "ios" ? gt("iOS Simulator screen") : gt("Android Emulator screen")
        }
        onFocus={(event) => {
          if (event.target === event.currentTarget && !isAgentControlled) {
            focusKeyboardTarget();
          }
        }}
        onKeyDown={(event) => {
          if (event.target !== event.currentTarget || isAgentControlled) return;
          if (
            composingRef.current ||
            event.nativeEvent.isComposing ||
            event.key === "Process" ||
            event.keyCode === 229
          ) {
            return;
          }
          if (event.metaKey && !["r", "R"].includes(event.key)) return;
          // Let browser paste chords fire the paste event.
          if (
            (event.ctrlKey && (event.key === "v" || event.key === "V")) ||
            (event.shiftKey && event.key === "Insert")
          ) {
            return;
          }
          event.preventDefault();
          client?.sendKey(event.nativeEvent, "down");
        }}
        onPaste={(event) => {
          if (event.target !== event.currentTarget || isAgentControlled) return;
          event.preventDefault();
          dispatchCommittedText(event.clipboardData.getData("text/plain"), { isPaste: true });
        }}
        onKeyUp={(event) => {
          if (event.target !== event.currentTarget || isAgentControlled) return;
          if (
            composingRef.current ||
            event.nativeEvent.isComposing ||
            event.key === "Process" ||
            event.keyCode === 229
          ) {
            return;
          }
          client?.sendKey(event.nativeEvent, "up");
        }}
      >
        {/* Hidden IME proxy enables native CJK composition and clipboard paste on both Android and iOS */}
        <textarea
          ref={imeInputRef}
          data-device-ime-proxy="1"
          aria-label={gt("Device keyboard input")}
          autoComplete="off"
          autoCorrect="off"
          autoCapitalize="none"
          spellCheck={false}
          tabIndex={-1}
          disabled={isAgentControlled}
          className="pointer-events-none absolute top-0 left-0 size-px resize-none border-0 bg-transparent p-0 opacity-0 outline-none"
          onCompositionStart={() => {
            composingRef.current = true;
          }}
          onCompositionEnd={(event) => {
            composingRef.current = false;
            const committed = event.data || event.currentTarget.value;
            event.currentTarget.value = "";
            dispatchCommittedText(committed);
          }}
          onInput={(event) => {
            if (composingRef.current) return;
            const text = event.currentTarget.value;
            event.currentTarget.value = "";
            dispatchCommittedText(text);
          }}
          onPaste={(event) => {
            if (isAgentControlled) return;
            event.preventDefault();
            event.currentTarget.value = "";
            dispatchCommittedText(event.clipboardData.getData("text/plain"), { isPaste: true });
          }}
          onKeyDown={(event) => {
            if (isAgentControlled) return;
            if (
              composingRef.current ||
              event.nativeEvent.isComposing ||
              event.key === "Process" ||
              event.keyCode === 229
            ) {
              return;
            }
            if (
              ((event.ctrlKey || event.metaKey) && (event.key === "v" || event.key === "V")) ||
              (event.shiftKey && event.key === "Insert")
            ) {
              return;
            }
            if (event.metaKey && !["r", "R"].includes(event.key)) return;
            // Let printable characters without Ctrl/Meta flow through onInput/onCompositionEnd.
            if (event.key.length === 1 && !event.ctrlKey && !event.metaKey && !event.altKey) {
              return;
            }
            event.preventDefault();
            client?.sendKey(event.nativeEvent, "down");
          }}
          onKeyUp={(event) => {
            if (isAgentControlled) return;
            if (
              composingRef.current ||
              event.nativeEvent.isComposing ||
              event.key === "Process" ||
              event.keyCode === 229
            ) {
              return;
            }
            if (event.key.length === 1 && !event.ctrlKey && !event.metaKey && !event.altKey) {
              return;
            }
            client?.sendKey(event.nativeEvent, "up");
          }}
        />
        <div
          className={cn(
            "relative select-none",
            showPhone ? "invisible pointer-events-none" : "overflow-hidden rounded-xl",
            isAgentControlled && "cursor-not-allowed",
          )}
          style={{ width: frame.width, height: frame.height }}
          onPointerDown={(event) => {
            if (
              isAgentControlled ||
              event.button !== 0 ||
              !inputState.connected ||
              activePointer.current !== null
            )
              return;
            event.currentTarget.setPointerCapture(event.pointerId);
            focusKeyboardTarget();
            const { x, y } = normalizedPoint(event);
            activePointer.current = { id: event.pointerId, x, y };
            client?.sendTouch("begin", x, y);
          }}
          onPointerMove={(event) => {
            if (isAgentControlled || activePointer.current?.id !== event.pointerId) return;
            const { x, y } = normalizedPoint(event);
            activePointer.current = { id: event.pointerId, x, y };
            client?.sendTouch("move", x, y);
          }}
          onPointerUp={endPointer}
          onPointerCancel={endPointer}
          onLostPointerCapture={endPointer}
        >
          <div
            ref={mountCanvas}
            className={cn("absolute top-0 left-0", mjpegUrl && "hidden")}
            style={mediaStyle}
          />
          {props.visible && access && mjpegUrl ? (
            <img
              key={mjpegGeneration}
              ref={attachMjpegImage}
              alt=""
              draggable={false}
              className="absolute top-0 left-0 object-contain"
              style={mediaStyle}
            />
          ) : null}
          {axElements.length > 0 ? (
            <div className="pointer-events-none absolute inset-0" aria-hidden>
              {axElements.map((element) => (
                <div
                  key={element.id}
                  className="absolute border border-info/80 bg-info/10"
                  style={{
                    left: `${element.x * 100}%`,
                    top: `${element.y * 100}%`,
                    width: `${element.width * 100}%`,
                    height: `${element.height * 100}%`,
                  }}
                >
                  {element.label ? (
                    <span className="absolute -top-3.5 left-0 max-w-full truncate rounded-sm bg-info px-1 text-3xs leading-3.5 text-white">
                      {element.label}
                    </span>
                  ) : null}
                </div>
              ))}
            </div>
          ) : null}
          {!showPhone && status === "streaming" ? (
            <AgentControlOverlay {...overlay} className="inset-0 z-20 rounded-[inherit]">
              {touchFeedback}
            </AgentControlOverlay>
          ) : null}
        </div>
        {session && showPhone && isDuo && model ? (
          <DeviceDuoViewport
            onFrameListener={session.setFrameListener}
            onControlRejectedListener={session.setControlRejectedListener}
            model={model}
            hingePreview={
              duoControl.requested?.control === "angle" ? duoControl.requested.value : null
            }
            source={session.canvas}
            client={session.stream}
            onInputCancel={onInputCancel}
            onResetReady={onResetReady}
            screen={screen}
            locked={isAgentControlled}
            onUnavailable={session.markPhoneUnavailable}
          />
        ) : session && showPhone ? (
          <DevicePhoneViewport
            profile={profile}
            model={deviceModel(props.platform, props.deviceName ?? "")}
            accessory={keyboardAttached ? keyboardSource : null}
            source={session.canvas}
            onFrameListener={session.setFrameListener}
            client={session.stream}
            onInputCancel={onInputCancel}
            onResetReady={onResetReady}
            screen={screen}
            foldAngle={foldAngle}
            locked={isAgentControlled}
            onScreenRect={setPhoneScreenRect}
            onUnavailable={session.markPhoneUnavailable}
          />
        ) : null}
        {showPhone && status === "streaming" ? (
          <AgentControlOverlay
            {...overlay}
            className="z-20"
            style={
              phoneScreenRect
                ? ({
                    left: phoneScreenRect.left,
                    top: phoneScreenRect.top,
                    width: phoneScreenRect.width,
                    height: phoneScreenRect.height,
                    borderRadius: phoneScreenRect.radius,
                    "--pmx-ego-radius": `${phoneScreenRect.radius}px`,
                  } as React.CSSProperties)
                : frame.width > 0 && frame.height > 0
                  ? ({
                      left: Math.max(0, (host.width - frame.width) / 2),
                      top: Math.max(0, (host.height - frame.height) / 2),
                      width: frame.width,
                      height: frame.height,
                      borderRadius: 28,
                      "--pmx-ego-radius": "28px",
                    } as React.CSSProperties)
                  : ({
                      inset: 16,
                      borderRadius: 28,
                      "--pmx-ego-radius": "28px",
                    } as React.CSSProperties)
            }
          >
            {touchFeedback}
          </AgentControlOverlay>
        ) : null}
        {props.allowPhoneView && !props.renderControls && status === "streaming" ? (
          <div className="absolute top-3 left-3 flex gap-1 rounded-lg border border-border/50 bg-background/90 p-1 shadow-sm">
            <Button
              variant={showPhone ? "secondary" : "ghost"}
              size="xs"
              aria-pressed={!!showPhone}
              disabled={isAgentControlled || !!phoneUnavailableReason}
              title={phoneUnavailableReason ?? gt("Show 3D phone")}
              onClick={() => setPresentation("phone")}
            >
              3D
            </Button>
            <Button
              variant={!showPhone ? "secondary" : "ghost"}
              size="xs"
              aria-pressed={!showPhone}
              disabled={isAgentControlled}
              onClick={() => setPresentation("flat")}
            >
              <T context="flat device view">Flat</T>
            </Button>
          </div>
        ) : null}
        {status === "streaming" && !inputState.connected ? (
          <div className="pointer-events-none absolute inset-x-0 bottom-0 flex justify-center p-2">
            <span className="rounded-md bg-background/85 px-2 py-1 text-xs text-muted-foreground">
              {inputState.detail
                ? gt("Input disconnected ({detail}), reconnecting…", { detail: inputState.detail })
                : gt("Input disconnected, reconnecting…")}
            </span>
          </div>
        ) : null}
        {retainingFrame && showPhone ? (
          // Shown only once the device has been silent for two seconds.
          <div className="pointer-events-none absolute inset-x-0 bottom-0 flex justify-center p-2 transition-opacity delay-2000 duration-0 starting:opacity-0">
            <span className="rounded-md bg-background/85 px-2 py-1 text-xs text-muted-foreground">
              <T>Waiting for device video…</T>
            </span>
          </div>
        ) : null}
        {status !== "streaming" && !(retainingFrame && showPhone) ? (
          <div className="absolute inset-0">
            <DeviceLoadingView
              name={props.deviceName ?? gt("Device")}
              description={props.deviceDescription ?? ""}
              stage="stream"
              message={
                status === "error" ? (detail ?? gt("Stream failed.")) : gt("Connecting video…")
              }
              error={status === "error"}
            >
              {status === "error" ? (
                <Button
                  size="sm"
                  variant="outline"
                  onClick={() => {
                    // An expired ticket surfaces as unauthorized on restart and
                    // refreshes access, which starts a new session.
                    session?.reconnect();
                  }}
                >
                  <T>Reconnect</T>
                </Button>
              ) : null}
            </DeviceLoadingView>
          </div>
        ) : null}
      </div>
    </div>
  );
}

function DeviceControlsSlot(props: {
  renderControls: (view: DeviceViewControls) => ReactNode;
  view: Omit<DeviceViewControls, "resetView">;
  onResetView: () => void;
}) {
  return props.renderControls({ ...props.view, resetView: props.onResetView });
}
