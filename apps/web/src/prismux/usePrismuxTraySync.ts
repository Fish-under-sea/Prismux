import { useAtomValue } from "@effect/atom-react";
import {
  parseScopedThreadKey,
  scopedThreadKey,
  scopeThreadRef,
} from "@prismux/client-runtime/environment";
import type { PrismuxTrayActionPayload, ScopedThreadRef } from "@prismux/core-contracts";
import { useNavigate, useRouterState } from "@tanstack/react-router";
import { msg } from "gt-react";
import { useEffect, useRef } from "react";

import { useStableCallback } from "~/hooks/useStableCallback";
import { m } from "~/i18n/messages";

import {
  getAppModalReturnThreadTarget,
  isAppModalPage,
} from "~/components/sidebar/mainAppLocation";
import { toastManager } from "~/components/ui/toast";
import { DraftId, useComposerDraftStore } from "~/composerDraftStore";
import {
  ISSUES_PANEL_REF,
  PULL_REQUESTS_PANEL_REF,
  rightPanelHostRef,
  useRightPanelStore,
} from "~/rightPanelStore";
import { runningThreadKeepAliveAtom } from "~/state/threads";
import {
  buildDraftThreadRouteParams,
  buildThreadRouteParams,
  resolveThreadRouteRef,
} from "~/threadRoutes";
import { useOptionalPrismuxTelemetry } from "./PrismuxTelemetryContext";
import { countActiveRunningThreads } from "./statusBar/statusBarKeepAwake";
import { normalizeResourcesSummary } from "./statusBar/statusBarResources";

const TRAY_SYNC_THROTTLE_MS = 250;
const SENTINEL_PANEL_KEYS = new Set([
  scopedThreadKey(PULL_REQUESTS_PANEL_REF),
  scopedThreadKey(ISSUES_PANEL_REF),
]);

export function resolveTrayRunningAgentsCount(input: {
  readonly activeThreadCount: number;
  readonly activeAgentProcessCount: number;
}): number {
  const threads = Number.isFinite(input.activeThreadCount)
    ? Math.max(0, Math.floor(input.activeThreadCount))
    : 0;
  const processes = Number.isFinite(input.activeAgentProcessCount)
    ? Math.max(0, Math.floor(input.activeAgentProcessCount))
    : 0;
  // Deduplicate overlapping live thread runs and their own CLI agent subprocesses.
  return Math.max(threads, processes);
}

function resolveDraftThreadRef(draftId: string): ScopedThreadRef | null {
  const draftStore = useComposerDraftStore.getState();
  const typedDraftId = DraftId.make(draftId);
  const promoted = draftStore.getPromotedDraftRedirect(typedDraftId);
  if (promoted) {
    return promoted;
  }
  const session = draftStore.getDraftSession(typedDraftId);
  if (session) {
    return scopeThreadRef(session.environmentId, session.threadId);
  }
  return null;
}

function openMobileSimulatorForRef(targetRef: ScopedThreadRef): void {
  const rightPanel = useRightPanelStore.getState();
  const hostRef = rightPanelHostRef(targetRef);
  const existingDevice = rightPanel.byThreadKey[scopedThreadKey(hostRef)]?.surfaces.find(
    (surface) => surface.kind === "device",
  );
  if (existingDevice) {
    rightPanel.activateSurface(hostRef, existingDevice.id);
    rightPanel.show(hostRef);
    return;
  }
  rightPanel.openDevicePicker(hostRef);
}

/**
 * Synchronizes active running-agent count to the Electron System Tray (deduplicated + throttled)
 * and handles the tray context-menu action ("open-mobile-simulator"). Safely no-ops outside
 * Electron desktop.
 */
export function usePrismuxTraySync(): void {
  const telemetry = useOptionalPrismuxTelemetry();
  const navigate = useNavigate();

  const activeThreadCount = useAtomValue(runningThreadKeepAliveAtom, countActiveRunningThreads);
  const runningAgentsCount = resolveTrayRunningAgentsCount({
    activeThreadCount,
    activeAgentProcessCount: normalizeResourcesSummary(telemetry?.systemResources).activeAgentCount,
  });

  const routeSnapshot = useRouterState({
    select: (state) => {
      const lastMatch = state.matches.at(-1);
      const params = lastMatch?.params as
        | Partial<Record<"environmentId" | "threadId" | "draftId", string | undefined>>
        | undefined;
      return {
        pathname: state.location.pathname,
        environmentId: params?.environmentId ?? "",
        threadId: params?.threadId ?? "",
        draftId: params?.draftId ?? "",
      };
    },
    structuralSharing: true,
  });

  // Deduplicated & throttled sync of running agent count to Electron main tray.
  const lastSentRef = useRef<number | null>(null);
  const lastSentAtRef = useRef<number>(0);
  const throttleTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  // oxlint-disable-next-line prismux/no-unreasoned-state-sync -- 将运行数限频发送给原生托盘，卸载或数值变化时取消待发定时器。
  useEffect(() => {
    const prismuxBridge = typeof window !== "undefined" ? window.desktopBridge?.prismux : undefined;
    const syncTray = prismuxBridge?.setTrayRunningAgentsCount;
    if (typeof syncTray !== "function") {
      return;
    }

    const lastSent = lastSentRef.current;
    if (lastSent === runningAgentsCount) {
      return;
    }

    const flush = () => {
      throttleTimerRef.current = null;
      lastSentRef.current = runningAgentsCount;
      lastSentAtRef.current = Date.now();
      void syncTray(runningAgentsCount).catch(() => {
        // Allow retry on next state change if IPC momentarily failed.
        lastSentRef.current = null;
      });
    };

    if (throttleTimerRef.current !== null) {
      clearTimeout(throttleTimerRef.current);
      throttleTimerRef.current = null;
    }

    const elapsedMs = Date.now() - lastSentAtRef.current;
    if (lastSent === null || elapsedMs >= TRAY_SYNC_THROTTLE_MS) {
      flush();
    } else {
      throttleTimerRef.current = setTimeout(flush, TRAY_SYNC_THROTTLE_MS - elapsedMs);
    }

    return () => {
      if (throttleTimerRef.current !== null) {
        clearTimeout(throttleTimerRef.current);
        throttleTimerRef.current = null;
      }
    };
  }, [runningAgentsCount]);

  // Handle tray menu action callbacks from Electron main process.
  const handleTrayAction = useStableCallback((payload: PrismuxTrayActionPayload) => {
    if (payload.action === "open-mobile-simulator") {
      const snapshot = routeSnapshot;
      const onModalPage = isAppModalPage(snapshot.pathname);

      // 1. Prefer the active route thread (server or draft).
      const directServerRef = resolveThreadRouteRef(snapshot);
      if (directServerRef) {
        openMobileSimulatorForRef(directServerRef);
        return;
      }
      if (snapshot.draftId) {
        const draftRef = resolveDraftThreadRef(snapshot.draftId);
        if (draftRef) {
          openMobileSimulatorForRef(draftRef);
          return;
        }
      }

      // 2. If currently inside Settings/Usage modal, return to its underlying thread and expand phone simulator.
      if (onModalPage) {
        const returnTarget = getAppModalReturnThreadTarget();
        if (returnTarget?.kind === "server") {
          openMobileSimulatorForRef(returnTarget.threadRef);
          void navigate({
            to: "/$environmentId/$threadId",
            params: buildThreadRouteParams(returnTarget.threadRef),
          });
          return;
        }
        if (returnTarget?.kind === "draft") {
          const draftRef = resolveDraftThreadRef(returnTarget.draftId);
          if (draftRef) {
            openMobileSimulatorForRef(draftRef);
          }
          void navigate({
            to: "/draft/$draftId",
            params: buildDraftThreadRouteParams(returnTarget.draftId),
          });
          return;
        }
      }

      // 3. Fallback to any known thread tracked in rightPanelStore.
      const rightPanel = useRightPanelStore.getState();
      for (const threadKey of Object.keys(rightPanel.byThreadKey)) {
        if (SENTINEL_PANEL_KEYS.has(threadKey)) continue;
        const parsed = parseScopedThreadKey(threadKey);
        if (parsed) {
          openMobileSimulatorForRef(parsed);
          if (onModalPage) {
            void navigate({
              to: "/$environmentId/$threadId",
              params: buildThreadRouteParams(parsed),
            });
          }
          return;
        }
      }

      // 4. Prompt user to open any workspace thread before launching the real Android/iOS emulator panel.
      toastManager.add({
        type: "info",
        title: m(msg("Open a conversation to launch the mobile simulator")),
        description: m(
          msg(
            "Select or create a workspace conversation, then choose Mobile simulator in the right sidebar to launch the Android or iOS simulator.",
          ),
        ),
      });
    }
  });

  // oxlint-disable-next-line prismux/no-unreasoned-state-sync -- 监听桌面托盘菜单操作，卸载时解除原生 IPC 订阅。
  useEffect(() => {
    const onTrayAction =
      typeof window !== "undefined" ? window.desktopBridge?.prismux?.onTrayAction : undefined;
    if (typeof onTrayAction !== "function") {
      return;
    }
    return onTrayAction(handleTrayAction);
  }, [handleTrayAction]);
}
