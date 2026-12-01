import {
  createContext,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type ReactNode,
} from "react";

import { useStableCallback } from "../hooks/useStableCallback";
import {
  prismuxDaemonClient,
  type DaemonKillStalePtyResponse,
  type DaemonKillSystemPortResponse,
  type DaemonSystemPortEntryDto,
  type DaemonSystemResourcesResponse,
} from "./daemonClient";
import {
  applyPortsScanFailure,
  applyPortsScanSuccess,
  createPortsPollingController,
  INITIAL_PORTS_SCAN_STATE,
  isPortInWorkspace,
  PORTS_ACTIVE_POLL_INTERVAL_MS,
  PORTS_IDLE_POLL_INTERVAL_MS,
  PORTS_POPOVER_STALE_MS,
  PORTS_RESUME_STALE_MS,
  PORTS_STARTUP_DELAY_MS,
  type PortsPollingController,
  type PortsScanState,
  type PortsScanTrigger,
} from "./statusBar/portsPolling";

export interface PrismuxTelemetryContextValue {
  readonly portsState: PortsScanState;
  readonly portsPopoverOpen: boolean;
  readonly setPortsPopoverOpen: (open: boolean) => void;
  readonly refreshSystemPorts: (workspace?: string) => Promise<void>;
  readonly killSystemPort: (pid: number) => Promise<DaemonKillSystemPortResponse>;
  readonly systemResources: DaemonSystemResourcesResponse | null;
  readonly resourcesLoading: boolean;
  readonly resourcesError: string | null;
  readonly refreshSystemResources: () => Promise<void>;
  readonly setSystemResourcesSnapshot: (snapshot: DaemonSystemResourcesResponse | null) => void;
  readonly killStalePty: (sessionId: string) => Promise<DaemonKillStalePtyResponse>;
}

export interface PrismuxTelemetryMirrorState {
  readonly portsState: PortsScanState;
  readonly systemResources: DaemonSystemResourcesResponse | null;
  readonly resourcesLoading: boolean;
  readonly resourcesError: string | null;
  readonly refreshSystemPorts: (workspace?: string) => Promise<void>;
  readonly killSystemPort: (pid: number) => Promise<DaemonKillSystemPortResponse>;
  readonly refreshSystemResources: () => Promise<void>;
  readonly killStalePty: (sessionId: string) => Promise<DaemonKillStalePtyResponse>;
}

/**
 * Non-reactive mirror bridging telemetry values back to legacy runtime context getters
 * so static consumers never re-render on volatile telemetry updates.
 */
export interface PrismuxTelemetryMirror extends PrismuxTelemetryMirrorState {
  readonly sync: (next: PrismuxTelemetryMirrorState) => void;
}

export function createPrismuxTelemetryMirror(): PrismuxTelemetryMirror {
  let state: PrismuxTelemetryMirrorState = {
    portsState: INITIAL_PORTS_SCAN_STATE,
    systemResources: null,
    resourcesLoading: false,
    resourcesError: null,
    refreshSystemPorts: async () => {},
    killSystemPort: async (pid) => ({
      ok: false,
      pid,
      error: "telemetry_unmounted",
    }),
    refreshSystemResources: async () => {},
    killStalePty: async (sessionId) => ({
      ok: false,
      sessionId,
      error: "telemetry_unmounted",
    }),
  };

  return {
    get portsState() {
      return state.portsState;
    },
    get systemResources() {
      return state.systemResources;
    },
    get resourcesLoading() {
      return state.resourcesLoading;
    },
    get resourcesError() {
      return state.resourcesError;
    },
    get refreshSystemPorts() {
      return state.refreshSystemPorts;
    },
    get killSystemPort() {
      return state.killSystemPort;
    },
    get refreshSystemResources() {
      return state.refreshSystemResources;
    },
    get killStalePty() {
      return state.killStalePty;
    },
    sync(next) {
      state = next;
    },
  };
}

const EMPTY_WORKSPACE_PORTS: readonly DaemonSystemPortEntryDto[] = [];

interface PrismuxWorkspacePortsStore {
  readonly subscribe: (listener: () => void) => () => void;
  readonly getWorkspacePorts: (
    workspaceRoot: string | null | undefined,
  ) => readonly DaemonSystemPortEntryDto[];
  readonly updatePorts: (ports: readonly DaemonSystemPortEntryDto[]) => void;
}

function areWorkspacePortListsEqual(
  prev: readonly DaemonSystemPortEntryDto[],
  next: readonly DaemonSystemPortEntryDto[],
): boolean {
  if (prev === next) return true;
  if (prev.length !== next.length) return false;
  for (let i = 0; i < prev.length; i += 1) {
    const a = prev[i]!;
    const b = next[i]!;
    if (
      a.pid !== b.pid ||
      a.port !== b.port ||
      a.processName !== b.processName ||
      a.cwd !== b.cwd
    ) {
      return false;
    }
  }
  return true;
}

function createWorkspacePortsStore(): PrismuxWorkspacePortsStore {
  let currentPorts: readonly DaemonSystemPortEntryDto[] = EMPTY_WORKSPACE_PORTS;
  const cache = new Map<string, readonly DaemonSystemPortEntryDto[]>();
  const listeners = new Set<() => void>();

  const computeForWorkspace = (
    ports: readonly DaemonSystemPortEntryDto[],
    workspaceRoot: string,
  ): readonly DaemonSystemPortEntryDto[] => {
    if (ports.length === 0) return EMPTY_WORKSPACE_PORTS;
    const matched = ports.filter((entry) => isPortInWorkspace(entry, workspaceRoot));
    if (matched.length === 0) return EMPTY_WORKSPACE_PORTS;
    matched.sort((a, b) => a.port - b.port);
    return matched;
  };

  return {
    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    getWorkspacePorts(workspaceRoot) {
      if (!workspaceRoot || currentPorts.length === 0) {
        return EMPTY_WORKSPACE_PORTS;
      }
      const cached = cache.get(workspaceRoot);
      if (cached !== undefined) {
        return cached;
      }
      const computed = computeForWorkspace(currentPorts, workspaceRoot);
      cache.set(workspaceRoot, computed);
      return computed;
    },
    updatePorts(nextPorts) {
      if (nextPorts === currentPorts) return;
      currentPorts = nextPorts;
      let anyBucketChanged = cache.size === 0 && nextPorts.length > 0;
      for (const [workspaceRoot, prevList] of cache) {
        const nextList = computeForWorkspace(nextPorts, workspaceRoot);
        if (!areWorkspacePortListsEqual(prevList, nextList)) {
          cache.set(workspaceRoot, nextList);
          anyBucketChanged = true;
        }
      }
      if (!anyBucketChanged && listeners.size > 0 && cache.size === 0) {
        anyBucketChanged = true;
      }
      if (anyBucketChanged) {
        for (const listener of listeners) {
          listener();
        }
      }
    },
  };
}

const PrismuxTelemetryContext = createContext<PrismuxTelemetryContextValue | null>(null);
const PrismuxWorkspacePortsStoreContext = createContext<PrismuxWorkspacePortsStore | null>(null);

export interface PrismuxTelemetryProviderProps {
  readonly daemonReady: boolean;
  readonly occluded: boolean;
  readonly mirror?: PrismuxTelemetryMirror | undefined;
  readonly children: ReactNode;
}

/**
 * Isolated context for volatile host/port/resource telemetry.
 * Runs one adaptive PortsPollingController when Daemon is ready (1.2s startup yield, 5s open, 30s idle, paused when hidden).
 */
export function PrismuxTelemetryProvider({
  daemonReady,
  occluded,
  mirror,
  children,
}: PrismuxTelemetryProviderProps) {
  const [portsState, setPortsState] = useState<PortsScanState>(INITIAL_PORTS_SCAN_STATE);
  const [portsPopoverOpen, setPortsPopoverOpenState] = useState<boolean>(false);
  const [systemResources, setSystemResources] = useState<DaemonSystemResourcesResponse | null>(
    null,
  );
  const [resourcesLoading, setResourcesLoading] = useState<boolean>(false);
  const [resourcesError, setResourcesError] = useState<string | null>(null);

  const portsControllerRef = useRef<PortsPollingController | null>(null);
  const portsPopoverOpenRef = useRef<boolean>(false);
  const occludedRef = useRef<boolean>(occluded);
  const [workspacePortsStore] = useState<PrismuxWorkspacePortsStore>(() =>
    createWorkspacePortsStore(),
  );

  // oxlint-disable-next-line prismux/no-unreasoned-state-sync -- pushes port scan snapshots into the per-workspace external store so rows re-render only when their own ports change
  useEffect(() => {
    workspacePortsStore.updatePorts(portsState.ports);
  }, [portsState.ports, workspacePortsStore]);

  const isCurrentlyPaused = useStableCallback(
    () =>
      occludedRef.current ||
      (typeof document !== "undefined" && document.visibilityState === "hidden"),
  );

  const setPortsPopoverOpen = useStableCallback((open: boolean) => {
    portsPopoverOpenRef.current = open;
    setPortsPopoverOpenState((prev) => (prev === open ? prev : open));
    portsControllerRef.current?.setPopoverOpen(open);
  });

  const refreshSystemPortsInternal = useStableCallback(
    async (workspace?: string, trigger: PortsScanTrigger = "manual"): Promise<void> => {
      const controller = portsControllerRef.current;
      if (controller) {
        await controller.refreshNow(workspace, trigger);
        return;
      }
      if (!daemonReady) return;
      try {
        const res = await prismuxDaemonClient.fetchSystemPorts(workspace);
        const list = Array.isArray(res?.ports) ? res.ports : [];
        setPortsState((prev) => applyPortsScanSuccess(prev, list, Date.now(), trigger));
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        setPortsState((prev) => applyPortsScanFailure(prev, message));
      }
    },
  );

  const refreshSystemPorts = useStableCallback(async (workspace?: string): Promise<void> => {
    await refreshSystemPortsInternal(workspace, "manual");
  });

  const killSystemPort = useStableCallback(
    async (pid: number): Promise<DaemonKillSystemPortResponse> => {
      const result = await prismuxDaemonClient.killSystemPort(pid);
      void refreshSystemPortsInternal(undefined, "kill");
      return result;
    },
  );

  const refreshSystemResources = useStableCallback(async (): Promise<void> => {
    if (!daemonReady) return;
    setResourcesLoading(true);
    try {
      const res = await prismuxDaemonClient.fetchSystemResources();
      setSystemResources(res);
      setResourcesError(null);
      setResourcesLoading(false);
    } catch (err) {
      setResourcesError(err instanceof Error ? err.message : String(err));
      setResourcesLoading(false);
    }
  });

  const setSystemResourcesSnapshot = useStableCallback(
    (snapshot: DaemonSystemResourcesResponse | null) => {
      setSystemResources(snapshot);
      if (snapshot !== null) {
        setResourcesError(null);
      }
    },
  );

  const killStalePty = useStableCallback(
    async (sessionId: string): Promise<DaemonKillStalePtyResponse> => {
      const result = await prismuxDaemonClient.killStalePty(sessionId);
      void refreshSystemResources();
      return result;
    },
  );

  // oxlint-disable-next-line prismux/no-unreasoned-state-sync -- manages imperative PortsPollingController lifecycle keyed on daemon readiness
  useEffect(() => {
    if (!daemonReady) {
      portsControllerRef.current?.stop();
      portsControllerRef.current = null;
      return;
    }

    const controller = createPortsPollingController({
      fetcher: async (workspace) => {
        const res = await prismuxDaemonClient.fetchSystemPorts(workspace);
        return Array.isArray(res?.ports) ? res.ports : [];
      },
      isPaused: () => isCurrentlyPaused(),
      onStateChange: (next) => setPortsState(next),
      startupDelayMs: PORTS_STARTUP_DELAY_MS,
      activeIntervalMs: PORTS_ACTIVE_POLL_INTERVAL_MS,
      intervalMs: PORTS_IDLE_POLL_INTERVAL_MS,
      popoverStaleMs: PORTS_POPOVER_STALE_MS,
      resumeStaleMs: PORTS_RESUME_STALE_MS,
    });
    portsControllerRef.current = controller;
    controller.setPopoverOpen(portsPopoverOpenRef.current);
    controller.start();

    return () => {
      controller.stop();
      if (portsControllerRef.current === controller) {
        portsControllerRef.current = null;
      }
    };
  }, [daemonReady, isCurrentlyPaused]);

  // oxlint-disable-next-line prismux/no-unreasoned-state-sync -- pauses imperative PortsPollingController when host window is occluded or hidden
  useEffect(() => {
    occludedRef.current = occluded;
    const syncPaused = () => {
      portsControllerRef.current?.setPaused(
        occluded || (typeof document !== "undefined" && document.visibilityState === "hidden"),
      );
    };
    syncPaused();
    if (typeof document === "undefined" || typeof document.addEventListener !== "function") {
      return;
    }
    document.addEventListener("visibilitychange", syncPaused);
    return () => {
      document.removeEventListener("visibilitychange", syncPaused);
    };
  }, [occluded]);

  // oxlint-disable-next-line prismux/no-unreasoned-state-sync -- syncs non-reactive mirror consumed by legacy runtime context getters
  useEffect(() => {
    mirror?.sync({
      portsState,
      systemResources,
      resourcesLoading,
      resourcesError,
      refreshSystemPorts,
      killSystemPort,
      refreshSystemResources,
      killStalePty,
    });
  }, [
    mirror,
    portsState,
    systemResources,
    resourcesLoading,
    resourcesError,
    refreshSystemPorts,
    killSystemPort,
    refreshSystemResources,
    killStalePty,
  ]);

  // oxlint-disable-next-line prismux/no-manual-memo -- preserves stable context value reference across parent re-renders even outside compiler transforms
  const value = useMemo<PrismuxTelemetryContextValue>(
    () => ({
      portsState,
      portsPopoverOpen,
      setPortsPopoverOpen,
      refreshSystemPorts,
      killSystemPort,
      systemResources,
      resourcesLoading,
      resourcesError,
      refreshSystemResources,
      setSystemResourcesSnapshot,
      killStalePty,
    }),
    [
      portsState,
      portsPopoverOpen,
      setPortsPopoverOpen,
      refreshSystemPorts,
      killSystemPort,
      systemResources,
      resourcesLoading,
      resourcesError,
      refreshSystemResources,
      setSystemResourcesSnapshot,
      killStalePty,
    ],
  );

  return (
    <PrismuxWorkspacePortsStoreContext value={workspacePortsStore}>
      <PrismuxTelemetryContext value={value}>{children}</PrismuxTelemetryContext>
    </PrismuxWorkspacePortsStoreContext>
  );
}

const noopSubscribe = () => () => {};
const getEmptyWorkspacePorts = () => EMPTY_WORKSPACE_PORTS;

/**
 * Fine-grained subscription to listening ports for a single workspace path.
 * Preserves reference stability so appearance/updater/resource changes or port
 * activity in unrelated workspaces trigger 0 re-renders on SidebarThreadRow.
 */
export function usePrismuxWorkspacePorts(
  workspaceRoot: string | null | undefined,
): readonly DaemonSystemPortEntryDto[] {
  const store = useContext(PrismuxWorkspacePortsStoreContext);
  return useSyncExternalStore(
    store ? store.subscribe : noopSubscribe,
    () => (store ? store.getWorkspacePorts(workspaceRoot) : EMPTY_WORKSPACE_PORTS),
    getEmptyWorkspacePorts,
  );
}

export function useOptionalPrismuxTelemetry(): PrismuxTelemetryContextValue | null {
  return useContext(PrismuxTelemetryContext);
}

export function usePrismuxTelemetry(): PrismuxTelemetryContextValue {
  const ctx = useContext(PrismuxTelemetryContext);
  if (!ctx) {
    throw new Error("usePrismuxTelemetry must be used inside <PrismuxTelemetryProvider />");
  }
  return ctx;
}
