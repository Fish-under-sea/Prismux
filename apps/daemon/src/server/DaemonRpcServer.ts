import * as NodeBuffer from "node:buffer";
import * as NodeHttp from "node:http";
import type * as NodeNet from "node:net";
import type * as NodeStream from "node:stream";
import type { CordisPluginHost } from "@prismux/cordis-kernel";
import { ForwardIdentityGuard, type SqliteMemoryStore } from "@prismux/memory-core";
import {
  DEFAULT_APP_VERSION,
  DIAL_MODES,
  MEMORY_KINDS,
  NETWORK_ROUTE_PREFERENCES,
  PLUGIN_REGISTRY_IDS,
  UPDATE_CHANNELS,
  UPDATE_SOURCE_IDS,
  isScopeAllowedForNamespace,
  isValidMemoryNamespace,
  parseQqGroupScope,
  type CallerScope,
  type ChiefProviderKind,
  type DaemonHealthResponse,
  type DialMode,
  type MemoryKind,
  type MemoryNamespace,
  type MemoryQueryRequest,
  type MemoryQueryResponse,
  type MemoryUpsertInput,
  type NetworkRoutePreference,
  type PluginRegistryOverride,
  type CoreBridgeStatus,
  type UpdateChannel,
  type UpdatePackageKind,
  type UpdatePolicyPatch,
  type UpdateSourceId,
} from "@prismux/protocol";
import { WebSocket, WebSocketServer } from "ws";
import type { AppearanceConfigStore } from "../appearance/AppearanceConfigStore.js";
import type { ChiefMemoryDreamEngine } from "../chief/ChiefMemoryDreamEngine.js";
import type { ChiefSessionManager } from "../chief/ChiefSessionManager.js";
import type { ChiefThreadManager } from "../chief/ChiefThreadManager.js";
import type { ChiefSecretaryResponder } from "../chief/ChiefSecretaryResponder.js";
import type { ChiefIngressDispatcher } from "../chief/ChiefIngressDispatcher.js";
import type { CoreChiefBridgeClient } from "../chief/CoreChiefBridgeClient.js";
import type { QqGroupPolicyStore } from "../chief/QqGroupPolicyStore.js";
import type { HandoffEngine, HandoffTranscriptMessage } from "../handoff/HandoffEngine.js";
import type { LifecycleHookBus } from "../hooks/LifecycleHookBus.js";
import { MemoryHttpService } from "../memory/MemoryHttpHandlers.js";
import type { PersistentPtyPool } from "../pty/PersistentPtyPool.js";
import type { OfficialQuotaService } from "../system/OfficialQuotaService.js";
import { PortKillError, type PortScannerService } from "../system/PortScannerService.js";
import {
  PortConflictResolver,
  type PortConflictResolutionResult,
} from "../system/PortConflictResolver.js";
import { type ResourceMonitorService } from "../system/ResourceMonitorService.js";
import type { ServiceDiagnosticsService } from "../system/ServiceDiagnosticsService.js";
import type { StorageQuotaService } from "../system/StorageQuotaService.js";
import { SystemFontService } from "../system/SystemFontService.js";
import type { CoreRpcClient } from "../core/CoreRpcClient.js";
import type { CoreServerSupervisor } from "../core/CoreServerSupervisor.js";
import type { PrismuxProviderProbeService } from "../system/PrismuxProviderProbeService.js";
import type { AppUpdater } from "../updater/AppUpdater.js";
import {
  WallpaperServiceError,
  type WallpaperMediaService,
} from "../wallpapers/WallpaperMediaService.js";
import { CliUpdateRouteService } from "./CliUpdateRoutes.js";
import { BusinessRouteError, type DaemonBusinessService } from "./DaemonBusinessRoutes.js";
import { AgentAuxService } from "../agentAux/AgentAuxService.js";
import type { OvernightRouteService } from "./OvernightRoutes.js";
import type { PairingManager } from "./PairingManager.js";
import { isAllowedCorsOrigin } from "./CorsOrigin.js";
import type { DesktopIpcDispatchHub } from "../dispatch/DesktopIpcDispatchHub.js";
import type { SubscriptionWaiverStore } from "../security/AntigravityPolicyStore.js";

const { Buffer } = NodeBuffer;
const { createServer } = NodeHttp;
type IncomingMessage = NodeHttp.IncomingMessage;
type Server = NodeHttp.Server;
type ServerResponse = NodeHttp.ServerResponse;
type AddressInfo = NodeNet.AddressInfo;
type Duplex = NodeStream.Duplex;

export { isAllowedCorsOrigin } from "./CorsOrigin.js";

import { wallpaperRoutes } from "./routes/wallpaperRoutes.js";
import { appearanceRoutes } from "./routes/appearanceRoutes.js";
import { chiefRoutes } from "./routes/chiefRoutes.js";
import { chiefQqRoutes } from "./routes/chiefQqRoutes.js";
import { chiefSessionRoutes } from "./routes/chiefSessionRoutes.js";
import { memoryRoutes } from "./routes/memoryRoutes.js";
import { syncRoutes } from "./routes/syncRoutes.js";
import { systemRoutes } from "./routes/systemRoutes.js";
import { pluginRoutes } from "./routes/pluginRoutes.js";
import { updaterRoutes } from "./routes/updaterRoutes.js";
import { overnightRouteDelegate } from "./routes/overnightRouteDelegate.js";
import { serviceRoutes } from "./routes/serviceRoutes.js";
import { dispatchRoutes } from "./routes/dispatchRoutes.js";
import {
  type RouteContext,
  DEFAULT_PAIRING_RATE_LIMIT_MAX_REQUESTS,
  DEFAULT_PAIRING_RATE_LIMIT_WINDOW_MS,
  type DaemonRpcServerOptions,
  RpcDispatchError,
  isRecord,
  rawDataToString,
  extractBearerToken,
  extractRequestToken,
  readJsonBody,
  applyCorsHeaders,
  writeJsonResponse,
  requireStringParam,
  optionalStringParam,
  requireBooleanParam,
  requirePositiveIntParam,
  parseOptionalEmbedding,
  parseOptionalStringArray,
} from "./routes/routeContext.js";
export {
  DEFAULT_PAIRING_RATE_LIMIT_MAX_REQUESTS,
  DEFAULT_PAIRING_RATE_LIMIT_WINDOW_MS,
  type DaemonRpcServerOptions,
} from "./routes/routeContext.js";
const extendedRoutes = [
  wallpaperRoutes,
  appearanceRoutes,
  chiefRoutes,
  chiefQqRoutes,
  chiefSessionRoutes,
  memoryRoutes,
  syncRoutes,
  systemRoutes,
  pluginRoutes,
  updaterRoutes,
  overnightRouteDelegate,
  serviceRoutes,
  dispatchRoutes,
];
interface RpcPayloadEnvelope {
  id: string;
  method: string;
  params: Record<string, unknown>;
}
export class DaemonRpcServer {
  private readonly host: string;
  private readonly requestedPort: number;
  private readonly headless: boolean;
  private readonly version: string;
  private readonly machineId: string;
  private readonly ptyPool: PersistentPtyPool;
  private readonly chiefManager: ChiefThreadManager;
  private readonly pairingManager: PairingManager;
  private readonly pluginHost: CordisPluginHost | undefined;
  private readonly onTogglePlugin:
    | ((pluginId: string, enabled: boolean) => Promise<{ pluginId: string; enabled: boolean }>)
    | undefined;
  private readonly appUpdater: AppUpdater | undefined;
  private readonly memoryStore: SqliteMemoryStore | undefined;
  private readonly memoryHttpService: MemoryHttpService | undefined;
  private readonly handoffEngine: HandoffEngine | undefined;
  private readonly hookBus: LifecycleHookBus | undefined;
  private readonly identityGuard = new ForwardIdentityGuard();
  private readonly coreSupervisor: CoreServerSupervisor | undefined;
  private readonly coreRpcClient: CoreRpcClient | undefined;
  private readonly wallpaperService: WallpaperMediaService | undefined;
  private readonly fontService: SystemFontService;
  private readonly appearanceStore: AppearanceConfigStore | undefined;
  private readonly businessService: DaemonBusinessService | undefined;
  private readonly overnightService: OvernightRouteService | undefined;
  private readonly diagnosticsService: ServiceDiagnosticsService | undefined;
  private readonly providerProbeService: PrismuxProviderProbeService | undefined;
  private readonly cliUpdateRouteService: CliUpdateRouteService | undefined;
  private readonly quotaService: OfficialQuotaService | undefined;
  private readonly portScannerService: PortScannerService | undefined;
  private readonly portConflictResolver: PortConflictResolver | undefined;
  private readonly resourceMonitorService: ResourceMonitorService | undefined;
  private readonly storageQuotaService: StorageQuotaService | undefined;
  private readonly agentAuxService: AgentAuxService;
  private readonly subscriptionWaiverStore: SubscriptionWaiverStore | undefined;
  private readonly dispatchHub: DesktopIpcDispatchHub | undefined;
  private readonly chiefSessionManager: ChiefSessionManager | undefined;
  private readonly chiefDreamEngine: ChiefMemoryDreamEngine | undefined;
  private readonly chiefResponder: ChiefSecretaryResponder | undefined;
  private readonly coreChiefBridge: CoreChiefBridgeClient | undefined;
  private readonly chiefIngress: ChiefIngressDispatcher | undefined;
  private readonly qqGroupPolicyStore: QqGroupPolicyStore | undefined;
  private readonly onSendQqPrivateMessage: DaemonRpcServerOptions["onSendQqPrivateMessage"];
  private readonly onSendQqGroupMessage: DaemonRpcServerOptions["onSendQqGroupMessage"];
  private readonly onExecuteQqNativeAction: DaemonRpcServerOptions["onExecuteQqNativeAction"];
  private readonly onSendQqGroupAnnouncement: DaemonRpcServerOptions["onSendQqGroupAnnouncement"];
  private readonly getQqChannelStatus: DaemonRpcServerOptions["getQqChannelStatus"];
  private readonly getQqGroupCompliance: DaemonRpcServerOptions["getQqGroupCompliance"];
  private readonly onChiefEnabledChanged: DaemonRpcServerOptions["onChiefEnabledChanged"];
  private readonly startedAt: number;
  private readonly pairingRateLimitMaxRequests: number;
  private readonly pairingRateLimitWindowMs: number;
  private readonly onRequestShutdown: ((reason?: string) => void | Promise<void>) | undefined;
  private readonly onUpdateCoreToken: ((coreToken: string) => void | Promise<void>) | undefined;

  private httpServer: Server | undefined;
  private wss: WebSocketServer | undefined;
  private boundPort: number | undefined;
  private portResolution: PortConflictResolutionResult | null = null;
  private activeStartPromise: Promise<void> | undefined;
  private activeStopPromise: Promise<void> | undefined;
  private readonly activeSockets = new Set<WebSocket>();
  private readonly socketCleanups = new Map<WebSocket, () => void>();
  private readonly activeSseCleanups = new Set<() => void>();
  private readonly lastWebWallpaperIdByToken = new Map<string, string>();
  private readonly pairingExchangeTimestampsByIp = new Map<string, number[]>();

  constructor(options: DaemonRpcServerOptions) {
    this.host = options.host ?? "127.0.0.1";
    this.requestedPort = options.port ?? 0;
    this.headless = options.headless;
    this.version = options.version ?? DEFAULT_APP_VERSION;
    this.machineId = options.machineId ?? "local";
    this.ptyPool = options.ptyPool;
    this.chiefManager = options.chiefManager;
    this.onChiefEnabledChanged = options.onChiefEnabledChanged;
    this.pairingManager = options.pairingManager;
    this.pluginHost = options.pluginHost;
    this.onTogglePlugin = options.onTogglePlugin;
    this.appUpdater = options.appUpdater;
    this.memoryStore = options.memoryStore;
    this.memoryHttpService =
      options.memoryHttpService ??
      (options.memoryStore !== undefined
        ? new MemoryHttpService({
            memoryStore: options.memoryStore,
            pairingManager: options.pairingManager,
          })
        : undefined);
    this.handoffEngine = options.handoffEngine;
    this.hookBus = options.hookBus;
    this.coreSupervisor = options.coreSupervisor ?? options.t3Supervisor;
    this.coreRpcClient = options.coreRpcClient ?? options.t3RpcClient;
    this.wallpaperService = options.wallpaperService;
    this.fontService = options.fontService ?? new SystemFontService();
    this.appearanceStore = options.appearanceStore;
    this.businessService = options.businessService;
    this.overnightService = options.overnightService;
    this.diagnosticsService = options.diagnosticsService;
    this.providerProbeService = options.providerProbeService;
    this.cliUpdateRouteService =
      options.cliUpdateService !== undefined
        ? new CliUpdateRouteService(options.cliUpdateService)
        : undefined;
    this.quotaService = options.quotaService;
    this.portScannerService = options.portScannerService;
    this.portConflictResolver = options.portConflictResolver;
    this.resourceMonitorService = options.resourceMonitorService;
    this.storageQuotaService = options.storageQuotaService;
    this.agentAuxService = options.agentAuxService ?? new AgentAuxService();
    this.subscriptionWaiverStore =
      options.subscriptionWaiverStore ?? options.antigravityPolicyStore;
    this.dispatchHub = options.dispatchHub;
    this.chiefSessionManager = options.chiefSessionManager;
    this.chiefDreamEngine = options.chiefDreamEngine;
    this.chiefResponder = options.chiefResponder;
    this.coreChiefBridge = options.coreChiefBridge;
    this.chiefIngress = options.chiefIngress;
    this.qqGroupPolicyStore = options.qqGroupPolicyStore;
    this.onSendQqPrivateMessage = options.onSendQqPrivateMessage;
    this.onSendQqGroupMessage = options.onSendQqGroupMessage;
    this.onExecuteQqNativeAction = options.onExecuteQqNativeAction;
    this.onSendQqGroupAnnouncement = options.onSendQqGroupAnnouncement;
    this.getQqChannelStatus = options.getQqChannelStatus;
    this.getQqGroupCompliance = options.getQqGroupCompliance;
    this.startedAt = options.startedAt ?? Date.now();
    this.pairingRateLimitMaxRequests = Math.max(
      1,
      Math.floor(options.pairingRateLimitMaxRequests ?? DEFAULT_PAIRING_RATE_LIMIT_MAX_REQUESTS),
    );
    this.pairingRateLimitWindowMs = Math.max(
      1_000,
      Math.floor(options.pairingRateLimitWindowMs ?? DEFAULT_PAIRING_RATE_LIMIT_WINDOW_MS),
    );
    this.onRequestShutdown = options.onRequestShutdown;
    this.onUpdateCoreToken = options.onUpdateCoreToken;
  }

  getPort(): number {
    if (this.boundPort === undefined) {
      throw new Error("DaemonRpcServer is not listening.");
    }
    return this.boundPort;
  }

  getHttpUrl(): string {
    const hostForUrl = this.host === "0.0.0.0" ? "127.0.0.1" : this.host;
    return `http://${hostForUrl}:${this.getPort()}`;
  }

  getWsUrl(): string {
    const hostForUrl = this.host === "0.0.0.0" ? "127.0.0.1" : this.host;
    return `ws://${hostForUrl}:${this.getPort()}/rpc`;
  }

  getPortConflictResolution(): PortConflictResolutionResult | null {
    return this.portResolution;
  }

  getHealthResponse(): DaemonHealthResponse & {
    port?: number;
    portResolution?: PortConflictResolutionResult;
    corePortResolution?: PortConflictResolutionResult;
    portConflictNotices?: string[];
  } {
    const supervisorStatus = this.coreSupervisor?.getStatus();
    const rpcStatus = this.coreRpcClient?.getStatus();
    const connected = rpcStatus?.connected ?? false;
    const daemonPortResolution = this.portResolution;
    const corePortResolution = supervisorStatus?.portResolution ?? null;
    const portConflictNotices: string[] = [];
    if (daemonPortResolution?.message) {
      portConflictNotices.push(daemonPortResolution.message);
    }
    if (corePortResolution?.message) {
      portConflictNotices.push(corePortResolution.message);
    }
    return {
      ok: true,
      headless: this.headless,
      version: this.version,
      t3Connected: connected,
      coreConnected: connected,
      supervisorState: supervisorStatus?.state ?? "stopped",
      activeProvider: this.chiefManager.getSlot().activeProvider,
      ptyCount: this.ptyPool.listSessions().length,
      uptimeMs: Math.max(0, Date.now() - this.startedAt),
      ...(this.boundPort !== undefined ? { port: this.boundPort } : {}),
      ...(daemonPortResolution !== null ? { portResolution: daemonPortResolution } : {}),
      ...(corePortResolution !== null ? { corePortResolution } : {}),
      ...(portConflictNotices.length > 0 ? { portConflictNotices } : {}),
    };
  }

  getCoreBridgeStatus(): CoreBridgeStatus & {
    portResolution?: PortConflictResolutionResult;
  } {
    const supervisorStatus = this.coreSupervisor?.getStatus();
    const rpcStatus = this.coreRpcClient?.getStatus();
    return {
      supervisorState: supervisorStatus?.state ?? "stopped",
      rpcConnected: rpcStatus?.connected ?? false,
      wsUrl: rpcStatus?.wsUrl ?? "",
      protocolVersion: rpcStatus?.protocolVersion ?? "2",
      ...(supervisorStatus?.pid !== undefined ? { pid: supervisorStatus.pid } : {}),
      restartCount: supervisorStatus?.restartCount ?? 0,
      ...(rpcStatus?.lastError !== undefined
        ? { lastError: rpcStatus.lastError }
        : supervisorStatus?.lastError !== undefined
          ? { lastError: supervisorStatus.lastError }
          : {}),
      ...(supervisorStatus?.portResolution !== undefined
        ? { portResolution: supervisorStatus.portResolution }
        : {}),
    };
  }

  async start(): Promise<void> {
    if (this.activeStopPromise !== undefined) {
      await this.activeStopPromise;
    }
    if (this.httpServer !== undefined && this.boundPort !== undefined) {
      return;
    }
    if (this.activeStartPromise !== undefined) {
      return this.activeStartPromise;
    }

    const startRun = this.performStart().finally(() => {
      this.activeStartPromise = undefined;
    });
    this.activeStartPromise = startRun;
    return startRun;
  }

  async stop(): Promise<void> {
    if (this.activeStopPromise !== undefined) {
      return this.activeStopPromise;
    }

    const stopRun = this.performStop().finally(() => {
      this.activeStopPromise = undefined;
    });
    this.activeStopPromise = stopRun;
    return stopRun;
  }

  private async performStart(): Promise<void> {
    let listenPort = this.requestedPort;
    let resolver: PortConflictResolver | undefined;
    if (this.requestedPort > 0) {
      resolver =
        this.portConflictResolver ??
        new PortConflictResolver({
          ...(this.portScannerService !== undefined
            ? { portScannerService: this.portScannerService }
            : {}),
        });
      const resolution = await resolver.resolvePort({
        role: "daemon",
        host: this.host,
        requestedPort: this.requestedPort,
      });
      this.portResolution = resolution;
      listenPort = resolution.resolvedPort;
    } else {
      this.portResolution = null;
    }

    const wss = new WebSocketServer({
      noServer: true,
      maxPayload: 4 * 1024 * 1024,
    });
    const server = createServer((req, res) => {
      void this.handleHttpRequest(req, res);
    });

    server.on("upgrade", (req, socket, head) => {
      this.handleUpgrade(req, socket, head, wss);
    });

    wss.on("connection", (ws, req) => {
      const trustedScope =
        (req as IncomingMessage & { __prismuxCallerScope?: CallerScope }).__prismuxCallerScope ??
        "owner_chief";
      this.handleWsConnection(ws, trustedScope);
    });

    this.wss = wss;
    this.httpServer = server;

    const tryListen = (portToBind: number): Promise<void> =>
      new Promise<void>((resolveListen, rejectListen) => {
        const onError = (err: Error) => {
          server.off("listening", onListening);
          rejectListen(err);
        };
        const onListening = () => {
          server.off("error", onError);
          const addr = server.address() as AddressInfo | null;
          if (addr === null) {
            rejectListen(new Error("DaemonRpcServer failed to resolve bound address."));
            return;
          }
          this.boundPort = addr.port;
          resolveListen();
        };
        server.once("error", onError);
        server.once("listening", onListening);
        server.listen(portToBind, this.host);
      });

    try {
      await tryListen(listenPort);
    } catch (error) {
      const errno = (error as NodeJS.ErrnoException).code;
      if (errno === "EADDRINUSE" && this.requestedPort > 0 && resolver !== undefined) {
        const fallbackResolution = await resolver.resolvePort({
          role: "daemon",
          host: this.host,
          requestedPort: Math.min(65535, listenPort + 1),
        });
        this.portResolution = {
          ...fallbackResolution,
          requestedPort: this.requestedPort,
          reassigned: fallbackResolution.resolvedPort !== this.requestedPort,
          action: "reassigned-fallback",
          message: `Daemon 监听端口 ${this.requestedPort} 发生并发抢占，已自动切换至空闲端口 ${fallbackResolution.resolvedPort}。`,
        };
        try {
          await tryListen(fallbackResolution.resolvedPort);
          return;
        } catch (retryError) {
          this.wss = undefined;
          this.httpServer = undefined;
          wss.close();
          throw retryError;
        }
      }
      this.wss = undefined;
      this.httpServer = undefined;
      wss.close();
      throw error;
    }
  }

  private async performStop(): Promise<void> {
    const server = this.httpServer;
    const wss = this.wss;
    this.httpServer = undefined;
    this.wss = undefined;
    this.boundPort = undefined;

    for (const cleanupSse of Array.from(this.activeSseCleanups)) {
      try {
        cleanupSse();
      } catch {
        // Ignore cleanup errors during shutdown.
      }
    }
    this.activeSseCleanups.clear();
    this.lastWebWallpaperIdByToken.clear();
    this.pairingExchangeTimestampsByIp.clear();

    for (const ws of Array.from(this.activeSockets)) {
      const cleanup = this.socketCleanups.get(ws);
      cleanup?.();
      this.socketCleanups.delete(ws);
      this.activeSockets.delete(ws);
      try {
        ws.close(1001, "daemon shutting down");
      } catch {
        try {
          ws.terminate();
        } catch {
          // Socket already closed.
        }
      }
    }

    if (wss !== undefined) {
      await new Promise<void>((resolveWss) => {
        wss.close(() => resolveWss());
      });
    }

    if (server !== undefined) {
      await new Promise<void>((resolveServer) => {
        server.close(() => resolveServer());
        server.closeAllConnections?.();
      });
    }
  }

  private authenticateHttpRequest(
    req: IncomingMessage,
    res: ServerResponse,
    requestUrl?: URL,
    allowQueryToken = false,
  ): CallerScope | null {
    const token =
      requestUrl !== undefined
        ? extractRequestToken(req, requestUrl, allowQueryToken)
        : extractBearerToken(req);
    const trustedScope = token !== null ? this.pairingManager.resolveTokenScope(token) : null;
    if (trustedScope === null) {
      writeJsonResponse(res, 401, {
        ok: false,
        error: {
          code: "unauthorized",
          message: "Missing or invalid Bearer token.",
        },
      });
      return null;
    }
    return trustedScope;
  }

  private async handleHttpRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
    applyCorsHeaders(req, res);

    let requestUrl: URL;
    try {
      requestUrl = new URL(req.url ?? "/", "http://127.0.0.1");
    } catch {
      writeJsonResponse(res, 400, {
        ok: false,
        error: { code: "invalid_url", message: "Malformed request URL." },
      });
      return;
    }
    const method = req.method?.toUpperCase() ?? "GET";

    if (method === "OPTIONS") {
      res.writeHead(204);
      res.end();
      return;
    }

    try {
      if (method === "GET" && requestUrl.pathname === "/health") {
        writeJsonResponse(res, 200, this.getHealthResponse());
        return;
      }

      if (method === "POST" && requestUrl.pathname === "/v1/internal/core-token") {
        if (this.authenticateHttpRequest(req, res) === null) {
          return;
        }
        const rawBody = await readJsonBody(req);
        const token =
          isRecord(rawBody) && typeof rawBody["coreToken"] === "string"
            ? rawBody["coreToken"].trim()
            : "";
        if (token.length === 0) {
          writeJsonResponse(res, 400, {
            ok: false,
            error: {
              code: "invalid_params",
              message: "coreToken must be a non-empty string.",
            },
          });
          return;
        }
        if (this.onUpdateCoreToken) {
          await this.onUpdateCoreToken(token);
        }
        writeJsonResponse(res, 200, { ok: true });
        return;
      }

      if (method === "POST" && requestUrl.pathname === "/v1/pair/exchange") {
        const rateLimit = this.consumePairingExchangeQuota(req);
        if (!rateLimit.allowed) {
          res.setHeader("retry-after", String(rateLimit.retryAfterSeconds));
          writeJsonResponse(res, 429, {
            ok: false,
            error: {
              code: "rate_limited",
              message: "Too many pairing exchange attempts. Please try again later.",
            },
          });
          return;
        }
        const body = await readJsonBody(req);
        if (!isRecord(body) || typeof body.pairingCode !== "string") {
          this.pairingManager.recordFailedPairingAttempt();
          writeJsonResponse(res, 400, {
            ok: false,
            error: {
              code: "invalid_params",
              message: "pairingCode must be a string.",
            },
          });
          return;
        }
        const deviceLabel = typeof body.deviceLabel === "string" ? body.deviceLabel : undefined;
        const exchanged = this.pairingManager.exchangePairingCode(body.pairingCode, deviceLabel);
        if (exchanged === null) {
          writeJsonResponse(res, 401, {
            ok: false,
            error: {
              code: "unauthorized",
              message: "Invalid, used, or expired pairing code.",
            },
          });
          return;
        }
        writeJsonResponse(res, 200, {
          token: exchanged.token,
          daemonUrl: this.getHttpUrl(),
          wsUrl: this.getWsUrl(),
          deviceLabel: exchanged.deviceLabel,
          issuedAt: exchanged.issuedAt,
        });
        return;
      }

      if (method === "POST" && requestUrl.pathname === "/v1/memory/query") {
        const trustedCallerScope = this.authenticateHttpRequest(req, res);
        if (trustedCallerScope === null) {
          return;
        }
        const rawBody = await readJsonBody(req);
        const result = await this.executeMemoryQuery(rawBody, trustedCallerScope);
        writeJsonResponse(res, 200, result);
        return;
      }

      if (method === "POST" && requestUrl.pathname === "/v1/memory/upsert") {
        const trustedCallerScope = this.authenticateHttpRequest(req, res);
        if (trustedCallerScope === null) {
          return;
        }
        const rawBody = await readJsonBody(req);
        const entry = await this.executeMemoryUpsert(rawBody, trustedCallerScope);
        writeJsonResponse(res, 200, {
          id: entry.id,
          updatedAt: entry.updatedAt,
          entry,
        });
        return;
      }

      if (method === "GET" && requestUrl.pathname === "/v1/updater/status") {
        const trustedCallerScope = this.authenticateHttpRequest(req, res);
        if (trustedCallerScope === null) {
          return;
        }
        writeJsonResponse(res, 200, this.requireAppUpdater().getStatus());
        return;
      }

      if (method === "GET" && requestUrl.pathname === "/v1/updater/events") {
        const trustedCallerScope = this.authenticateHttpRequest(req, res, requestUrl, true);
        if (trustedCallerScope === null) {
          return;
        }
        this.handleUpdaterSseStream(req, res);
        return;
      }

      if (method === "POST" && requestUrl.pathname === "/v1/updater/probe") {
        const trustedCallerScope = this.authenticateHttpRequest(req, res);
        if (trustedCallerScope === null) {
          return;
        }
        const report = await this.requireAppUpdater().probeSources();
        writeJsonResponse(res, 200, report);
        return;
      }

      if (method === "POST" && requestUrl.pathname === "/v1/updater/check") {
        const trustedCallerScope = this.authenticateHttpRequest(req, res);
        if (trustedCallerScope === null) {
          return;
        }
        const rawBody = await readJsonBody(req);
        const result = await this.executeUpdaterCheck(rawBody);
        writeJsonResponse(res, 200, result);
        return;
      }

      if (method === "POST" && requestUrl.pathname === "/v1/updater/policy") {
        const trustedCallerScope = this.authenticateHttpRequest(req, res);
        if (trustedCallerScope === null) {
          return;
        }
        const rawBody = await readJsonBody(req);
        const policy = await this.executeUpdaterSetPolicy(rawBody);
        this.diagnosticsService?.clearCache();
        writeJsonResponse(res, 200, { policy });
        return;
      }

      if (method === "POST" && requestUrl.pathname === "/v1/updater/download") {
        const trustedCallerScope = this.authenticateHttpRequest(req, res);
        if (trustedCallerScope === null) {
          return;
        }
        req.socket?.setTimeout?.(0);
        res.setTimeout?.(0);
        const rawBody = await readJsonBody(req);
        const result = await this.executeUpdaterDownload(rawBody);
        writeJsonResponse(res, 200, result);
        return;
      }

      if (method === "POST" && requestUrl.pathname === "/v1/rpc") {
        const trustedCallerScope = this.authenticateHttpRequest(req, res);
        if (trustedCallerScope === null) {
          return;
        }

        const rawBody = await readJsonBody(req);
        const envelope = this.parseRpcEnvelope(rawBody);
        const outcome = await this.executeRpc(envelope, trustedCallerScope);
        writeJsonResponse(res, 200, outcome.response);
        outcome.afterSend?.();
        return;
      }

      if (await this.handleExtendedHttpRoutes(req, res, method, requestUrl)) {
        return;
      }

      writeJsonResponse(res, 404, {
        ok: false,
        error: {
          code: "not_found",
          message: `Route not found: ${method} ${requestUrl.pathname}`,
        },
      });
    } catch (error) {
      if (error instanceof WallpaperServiceError) {
        writeJsonResponse(res, error.statusCode, {
          ok: false,
          error: { code: error.code, message: error.message },
        });
        return;
      }
      if (error instanceof PortKillError) {
        writeJsonResponse(res, error.statusCode, {
          ok: false,
          killed: false,
          message: error.message,
          error: { code: error.code, message: error.message },
        });
        return;
      }
      if (error instanceof BusinessRouteError) {
        writeJsonResponse(res, error.statusCode, {
          ok: false,
          error: {
            code: error.code,
            message: error.message,
            ...(error.details !== undefined ? { details: error.details } : {}),
          },
        });
        return;
      }
      if (error instanceof RpcDispatchError) {
        writeJsonResponse(res, error.httpStatus, {
          id: "unknown",
          ok: false,
          error: { code: error.code, message: error.message },
        });
        return;
      }
      const message = error instanceof Error ? error.message : String(error);
      writeJsonResponse(res, 500, {
        ok: false,
        error: { code: "internal_error", message },
      });
    }
  }

  private async handleExtendedHttpRoutes(
    req: IncomingMessage,
    res: ServerResponse,
    method: string,
    requestUrl: URL,
  ): Promise<boolean> {
    const context: RouteContext = {
      activeSseCleanups: this.activeSseCleanups,
      agentAuxService: this.agentAuxService,
      appearanceStore: this.appearanceStore,
      authenticateHttpRequest: this.authenticateHttpRequest.bind(this),
      boundPort: this.boundPort,
      businessService: this.businessService,
      chiefDreamEngine: this.chiefDreamEngine,
      chiefIngress: this.chiefIngress,
      chiefManager: this.chiefManager,
      chiefResponder: this.chiefResponder,
      chiefSessionManager: this.chiefSessionManager,
      cliUpdateRouteService: this.cliUpdateRouteService,
      coreChiefBridge: this.coreChiefBridge,
      diagnosticsService: this.diagnosticsService,
      dispatchHub: this.dispatchHub,
      executeUpdaterSetPolicy: this.executeUpdaterSetPolicy.bind(this),
      fontService: this.fontService,
      getHttpUrl: this.getHttpUrl.bind(this),
      getQqChannelStatus: this.getQqChannelStatus,
      getQqGroupCompliance: this.getQqGroupCompliance,
      lastWebWallpaperIdByToken: this.lastWebWallpaperIdByToken,
      machineId: this.machineId,
      memoryHttpService: this.memoryHttpService,
      memoryStore: this.memoryStore,
      onChiefEnabledChanged: this.onChiefEnabledChanged,
      onExecuteQqNativeAction: this.onExecuteQqNativeAction,
      onSendQqGroupAnnouncement: this.onSendQqGroupAnnouncement,
      onSendQqGroupMessage: this.onSendQqGroupMessage,
      onSendQqPrivateMessage: this.onSendQqPrivateMessage,
      overnightService: this.overnightService,
      pairingManager: this.pairingManager,
      pluginHost: this.pluginHost,
      portScannerService: this.portScannerService,
      providerProbeService: this.providerProbeService,
      qqGroupPolicyStore: this.qqGroupPolicyStore,
      quotaService: this.quotaService,
      resourceMonitorService: this.resourceMonitorService,
      storageQuotaService: this.storageQuotaService,
      subscriptionWaiverStore: this.subscriptionWaiverStore,
      wallpaperService: this.wallpaperService,
    };
    for (const route of extendedRoutes) {
      if (await route(context, req, res, method, requestUrl)) return true;
    }
    return false;
  }

  private consumePairingExchangeQuota(
    req: IncomingMessage,
  ): { allowed: true } | { allowed: false; retryAfterSeconds: number } {
    const clientIp = req.socket?.remoteAddress?.trim() || "unknown";
    const now = Date.now();
    const cutoff = now - this.pairingRateLimitWindowMs;

    if (this.pairingExchangeTimestampsByIp.size > 256) {
      for (const [ip, timestamps] of this.pairingExchangeTimestampsByIp.entries()) {
        const kept = timestamps.filter((ts) => ts > cutoff);
        if (kept.length === 0) {
          this.pairingExchangeTimestampsByIp.delete(ip);
        } else {
          this.pairingExchangeTimestampsByIp.set(ip, kept);
        }
      }
    }

    const existing = this.pairingExchangeTimestampsByIp.get(clientIp) ?? [];
    const recent = existing.filter((ts) => ts > cutoff);
    if (recent.length >= this.pairingRateLimitMaxRequests) {
      this.pairingExchangeTimestampsByIp.set(clientIp, recent);
      const oldest = recent[0] ?? now;
      const retryAfterSeconds = Math.max(
        1,
        Math.ceil((oldest + this.pairingRateLimitWindowMs - now) / 1000),
      );
      return { allowed: false, retryAfterSeconds };
    }

    recent.push(now);
    this.pairingExchangeTimestampsByIp.set(clientIp, recent);
    return { allowed: true };
  }

  private handleUpgrade(
    req: IncomingMessage,
    socket: Duplex,
    head: Buffer,
    wss: WebSocketServer,
  ): void {
    const rawOrigin = req.headers.origin;
    if (Array.isArray(rawOrigin)) {
      socket.write("HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n");
      socket.destroy();
      return;
    }
    if (typeof rawOrigin === "string" && !isAllowedCorsOrigin(rawOrigin)) {
      socket.write("HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n");
      socket.destroy();
      return;
    }

    let requestUrl: URL;
    try {
      requestUrl = new URL(req.url ?? "/", "http://127.0.0.1");
    } catch {
      socket.write("HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n");
      socket.destroy();
      return;
    }

    if (requestUrl.pathname !== "/rpc") {
      socket.write("HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n");
      socket.destroy();
      return;
    }

    const token = extractRequestToken(req, requestUrl, true);
    const trustedScope = token !== null ? this.pairingManager.resolveTokenScope(token) : null;
    if (trustedScope === null) {
      socket.write("HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n");
      socket.destroy();
      return;
    }

    (req as IncomingMessage & { __prismuxCallerScope?: CallerScope }).__prismuxCallerScope =
      trustedScope;

    wss.handleUpgrade(req, socket, head, (ws) => {
      wss.emit("connection", ws, req);
    });
  }

  private handleWsConnection(ws: WebSocket, trustedCallerScope: CallerScope): void {
    const ptySubscriptions = new Map<string, () => void>();

    const cleanupSubscriptions = () => {
      // Unsubscribing on WS disconnect must NEVER terminate running PTY child processes.
      for (const unsubscribe of ptySubscriptions.values()) {
        unsubscribe();
      }
      ptySubscriptions.clear();
    };

    this.activeSockets.add(ws);
    this.socketCleanups.set(ws, cleanupSubscriptions);

    // 端到端背压上限：单连接待发缓冲超 8 MiB 时丢弃高吞吐实时 PTY 帧并通知客户端按序号重同步，防慢消费者 OOM。
    const MAX_WS_PTY_BUFFERED_BYTES = 8 * 1024 * 1024;
    const sendJson = (payload: unknown): void => {
      if (ws.readyState === WebSocket.OPEN) {
        ws.send(JSON.stringify(payload));
      }
    };
    const sendPtyFrame = (payload: unknown): void => {
      if (ws.readyState !== WebSocket.OPEN) return;
      if (ws.bufferedAmount > MAX_WS_PTY_BUFFERED_BYTES) return;
      ws.send(JSON.stringify(payload));
    };

    ws.on("message", (rawData: WebSocket.RawData) => {
      void (async () => {
        let requestId = "unknown";
        try {
          const parsed = JSON.parse(rawDataToString(rawData)) as unknown;
          const envelope = this.parseRpcEnvelope(parsed);
          requestId = envelope.id;

          if (envelope.method === "pty.subscribe") {
            const ptyId = requireStringParam(envelope.params, "ptyId");
            const rawFromSeq = envelope.params.fromSeq;
            const fromSeq =
              typeof rawFromSeq === "number" && Number.isFinite(rawFromSeq) ? rawFromSeq : 0;

            const existingUnsub = ptySubscriptions.get(ptyId);
            if (existingUnsub !== undefined) {
              existingUnsub();
              ptySubscriptions.delete(ptyId);
            }

            const MAX_COALESCED_REPLAY_BYTES = 64 * 1024;
            let isSyncReplay = true;
            let pendingReplay: {
              ptyId: string;
              seq: number;
              timestamp: number;
              data: string;
              bytes: number;
            } | null = null;
            const flushPendingReplay = () => {
              if (pendingReplay !== null) {
                sendJson({
                  type: "pty.frame",
                  frame: {
                    ptyId: pendingReplay.ptyId,
                    seq: pendingReplay.seq,
                    timestamp: pendingReplay.timestamp,
                    data: pendingReplay.data,
                  },
                });
                pendingReplay = null;
              }
            };

            const unsub = this.ptyPool.subscribe(
              ptyId,
              (frame) => {
                if (!isSyncReplay) {
                  sendPtyFrame({ type: "pty.frame", frame });
                  return;
                }
                const frameBytes = Buffer.byteLength(frame.data, "utf8");
                if (
                  pendingReplay !== null &&
                  pendingReplay.bytes + frameBytes <= MAX_COALESCED_REPLAY_BYTES
                ) {
                  pendingReplay.data += frame.data;
                  pendingReplay.seq = frame.seq;
                  pendingReplay.timestamp = frame.timestamp;
                  pendingReplay.bytes += frameBytes;
                } else {
                  flushPendingReplay();
                  pendingReplay = {
                    ptyId: frame.ptyId,
                    seq: frame.seq,
                    timestamp: frame.timestamp,
                    data: frame.data,
                    bytes: frameBytes,
                  };
                }
              },
              { replayFromSeq: fromSeq },
            );
            isSyncReplay = false;
            flushPendingReplay();
            ptySubscriptions.set(ptyId, unsub);

            sendJson({
              id: envelope.id,
              ok: true,
              result: { ptyId, subscribed: true },
            });
            return;
          }

          if (envelope.method === "pty.unsubscribe") {
            const ptyId = requireStringParam(envelope.params, "ptyId");
            const existingUnsub = ptySubscriptions.get(ptyId);
            if (existingUnsub !== undefined) {
              existingUnsub();
              ptySubscriptions.delete(ptyId);
            }
            sendJson({
              id: envelope.id,
              ok: true,
              result: { ptyId, unsubscribed: existingUnsub !== undefined },
            });
            return;
          }

          const outcome = await this.executeRpc(envelope, trustedCallerScope);
          sendJson(outcome.response);
          outcome.afterSend?.();
        } catch (error) {
          const code = error instanceof RpcDispatchError ? error.code : "rpc_error";
          const message = error instanceof Error ? error.message : String(error);
          sendJson({
            id: requestId,
            ok: false,
            error: { code, message },
          });
        }
      })();
    });

    ws.on("close", () => {
      cleanupSubscriptions();
      this.socketCleanups.delete(ws);
      this.activeSockets.delete(ws);
    });

    ws.on("error", () => {
      cleanupSubscriptions();
      this.socketCleanups.delete(ws);
      this.activeSockets.delete(ws);
    });
  }

  private async executeMemoryQuery(
    rawParams: unknown,
    trustedCallerScope: CallerScope,
  ): Promise<MemoryQueryResponse> {
    if (this.memoryStore === undefined) {
      throw new RpcDispatchError("not_configured", "Memory store is not configured.", 503);
    }
    if (!isRecord(rawParams)) {
      throw new RpcDispatchError("invalid_params", "Memory query payload must be a JSON object.");
    }

    const query = rawParams.query;
    if (typeof query !== "string") {
      throw new RpcDispatchError("invalid_params", 'Parameter "query" must be a string.');
    }

    const namespaces = parseOptionalStringArray(rawParams.namespaces, "namespaces") as
      | MemoryNamespace[]
      | undefined;

    const kindsRaw = parseOptionalStringArray(rawParams.kinds, "kinds");
    let kinds: MemoryKind[] | undefined;
    if (kindsRaw !== undefined) {
      for (const kind of kindsRaw) {
        if (!MEMORY_KINDS.includes(kind as MemoryKind)) {
          throw new RpcDispatchError("invalid_params", `Invalid memory kind: "${kind}".`);
        }
      }
      kinds = kindsRaw as MemoryKind[];
    }

    let limit: number | undefined;
    if (rawParams.limit !== undefined) {
      limit = requirePositiveIntParam(rawParams, "limit");
    }

    const modeRaw = optionalStringParam(rawParams, "mode");
    let mode: MemoryQueryRequest["mode"];
    if (modeRaw !== undefined) {
      if (modeRaw !== "hybrid" && modeRaw !== "fts" && modeRaw !== "vector") {
        throw new RpcDispatchError("invalid_params", `Invalid query mode: "${modeRaw}".`);
      }
      mode = modeRaw;
    }

    const queryEmbedding = parseOptionalEmbedding(rawParams.queryEmbedding ?? rawParams.embedding);

    // Transport-layer override: unconditionally enforce server-authenticated callerScope
    // and ignore any client-supplied callerScope / _callerScope fields.
    const boundRequest = this.identityGuard.bindCallerScope(trustedCallerScope, {
      query,
      ...(namespaces !== undefined ? { namespaces } : {}),
      ...(kinds !== undefined ? { kinds } : {}),
      ...(limit !== undefined ? { limit } : {}),
      ...(mode !== undefined ? { mode } : {}),
    });

    return this.memoryStore.query(boundRequest, trustedCallerScope, queryEmbedding);
  }

  private async executeMemoryUpsert(rawParams: unknown, trustedCallerScope: CallerScope) {
    if (this.memoryStore === undefined) {
      throw new RpcDispatchError("not_configured", "Memory store is not configured.", 503);
    }
    if (!isRecord(rawParams)) {
      throw new RpcDispatchError("invalid_params", "Memory upsert payload must be a JSON object.");
    }

    const id = optionalStringParam(rawParams, "id");
    const namespaceRaw = requireStringParam(rawParams, "namespace");
    if (!isValidMemoryNamespace(namespaceRaw)) {
      throw new RpcDispatchError("invalid_params", `Invalid memory namespace: "${namespaceRaw}".`);
    }

    if (!isScopeAllowedForNamespace(trustedCallerScope, namespaceRaw)) {
      throw new RpcDispatchError(
        "forbidden",
        `Caller scope "${trustedCallerScope}" is not authorized to write namespace "${namespaceRaw}".`,
        403,
      );
    }

    const kindRaw = requireStringParam(rawParams, "kind");
    if (!MEMORY_KINDS.includes(kindRaw as MemoryKind)) {
      throw new RpcDispatchError("invalid_params", `Invalid memory kind: "${kindRaw}".`);
    }

    const title = requireStringParam(rawParams, "title");
    const contentValue = rawParams.content;
    if (typeof contentValue !== "string") {
      throw new RpcDispatchError("invalid_params", 'Parameter "content" must be a string.');
    }

    const sourceRefRaw = rawParams.sourceRef;
    let sourceRef: string | null | undefined;
    if (sourceRefRaw === null || sourceRefRaw === undefined) {
      sourceRef = sourceRefRaw;
    } else if (typeof sourceRefRaw === "string") {
      sourceRef = sourceRefRaw;
    } else {
      throw new RpcDispatchError(
        "invalid_params",
        'Parameter "sourceRef" must be a string or null.',
      );
    }

    let importance: number | undefined;
    if (rawParams.importance !== undefined) {
      if (typeof rawParams.importance !== "number" || !Number.isFinite(rawParams.importance)) {
        throw new RpcDispatchError(
          "invalid_params",
          'Parameter "importance" must be a finite number.',
        );
      }
      importance = rawParams.importance;
    }

    const tags = parseOptionalStringArray(rawParams.tags, "tags");
    const dedupeBySourceRef =
      rawParams.dedupeBySourceRef !== undefined
        ? requireBooleanParam(rawParams, "dedupeBySourceRef")
        : undefined;

    const machineId = optionalStringParam(rawParams, "machineId") ?? this.machineId;
    const embedding = parseOptionalEmbedding(rawParams.embedding);

    const input: MemoryUpsertInput = {
      ...(id !== undefined ? { id } : {}),
      namespace: namespaceRaw,
      kind: kindRaw as MemoryKind,
      title,
      content: contentValue,
      ...(tags !== undefined ? { tags } : {}),
      ...(sourceRef !== undefined ? { sourceRef } : {}),
      ...(dedupeBySourceRef !== undefined ? { dedupeBySourceRef } : {}),
      ...(importance !== undefined ? { importance } : {}),
      machineId,
    };

    if (input.id?.trim()) {
      const existing = await this.memoryStore.getById(input.id.trim(), "owner_chief");
      // 当前接口隐藏已删除记录，群聊的新建记录由存储层分配 ID，避免复活其他空间的墓碑。
      if (
        (existing && !isScopeAllowedForNamespace(trustedCallerScope, existing.namespace)) ||
        (!existing && parseQqGroupScope(trustedCallerScope) !== null)
      ) {
        throw new RpcDispatchError("forbidden", "调用方无权覆写此记忆", 403);
      }
    }
    try {
      return await this.memoryStore.upsert(input, embedding, trustedCallerScope);
    } catch (error) {
      if (
        error instanceof Error &&
        /not authorized|cross-namespace|forbidden/i.test(error.message)
      ) {
        throw new RpcDispatchError("forbidden", error.message, 403);
      }
      throw error;
    }
  }

  private parseRpcEnvelope(raw: unknown): RpcPayloadEnvelope {
    if (!isRecord(raw)) {
      throw new RpcDispatchError("invalid_request", "RPC payload must be a JSON object.");
    }
    const id = raw.id;
    const method = raw.method;
    if (typeof id !== "string" || id.length === 0) {
      throw new RpcDispatchError(
        "invalid_request",
        'RPC payload requires non-empty string field "id".',
      );
    }
    if (typeof method !== "string" || method.length === 0) {
      throw new RpcDispatchError(
        "invalid_request",
        'RPC payload requires non-empty string field "method".',
      );
    }
    const rawParams = raw.params;
    const params = isRecord(rawParams) ? rawParams : {};
    return { id, method, params };
  }

  private async executeRpc(
    envelope: RpcPayloadEnvelope,
    trustedCallerScope: CallerScope,
  ): Promise<{
    response:
      | { id: string; ok: true; result: unknown }
      | { id: string; ok: false; error: { code: string; message: string } };
    afterSend?: () => void;
  }> {
    try {
      const { method, params } = envelope;

      switch (method) {
        case "pty.list": {
          return {
            response: {
              id: envelope.id,
              ok: true,
              result: { sessions: this.ptyPool.listSessions() },
            },
          };
        }

        case "pty.spawn": {
          const args = parseOptionalStringArray(params.args, "args");
          const rawGroup = params.group;
          const group =
            rawGroup === "agent-scratch" || rawGroup === "default" ? rawGroup : undefined;

          const session = this.ptyPool.spawnSession({
            ptyId: optionalStringParam(params, "ptyId"),
            cwd: optionalStringParam(params, "cwd"),
            command: optionalStringParam(params, "command"),
            args,
            group,
            worktreeBranch: optionalStringParam(params, "worktreeBranch"),
          });
          return {
            response: {
              id: envelope.id,
              ok: true,
              result: { session },
            },
          };
        }

        case "pty.write": {
          const ptyId = requireStringParam(params, "ptyId");
          const data = params.data;
          if (typeof data !== "string") {
            throw new RpcDispatchError("invalid_params", 'Parameter "data" must be a string.');
          }
          return {
            response: {
              id: envelope.id,
              ok: true,
              result: { accepted: this.ptyPool.write(ptyId, data) },
            },
          };
        }

        case "pty.resize": {
          const ptyId = requireStringParam(params, "ptyId");
          const cols = requirePositiveIntParam(params, "cols");
          const rows = requirePositiveIntParam(params, "rows");
          return {
            response: {
              id: envelope.id,
              ok: true,
              result: { resized: this.ptyPool.resize(ptyId, cols, rows) },
            },
          };
        }

        case "pty.kill": {
          const ptyId = requireStringParam(params, "ptyId");
          const signal = optionalStringParam(params, "signal");
          const killed = await this.ptyPool.kill(ptyId, signal);
          return {
            response: {
              id: envelope.id,
              ok: true,
              result: { killed },
            },
          };
        }

        case "pty.replay": {
          const ptyId = requireStringParam(params, "ptyId");
          const rawFromSeq = params.fromSeq;
          const fromSeq =
            typeof rawFromSeq === "number" && Number.isFinite(rawFromSeq) ? rawFromSeq : 0;
          return {
            response: {
              id: envelope.id,
              ok: true,
              result: this.ptyPool.replay(ptyId, fromSeq),
            },
          };
        }

        case "pty.scanScratch": {
          const repoRoot = requireStringParam(params, "repoRoot");
          const scanResult = await this.ptyPool.scanAgentScratchWorktrees(repoRoot);
          return {
            response: {
              id: envelope.id,
              ok: true,
              result: {
                repoRoot: scanResult.repoRoot,
                discoveredWorktrees: scanResult.discoveredWorktrees,
                sessions: scanResult.sessions,
              },
            },
          };
        }

        case "pty.adoptScratch": {
          const ptyId = requireStringParam(params, "ptyId");
          const projectName = optionalStringParam(params, "projectName");
          const adopted = this.ptyPool.adoptScratchWorktree(ptyId, projectName);
          return {
            response: {
              id: envelope.id,
              ok: true,
              result: adopted,
            },
          };
        }

        case "chief.status": {
          return {
            response: {
              id: envelope.id,
              ok: true,
              result: { slot: this.chiefManager.getSlot() },
            },
          };
        }

        case "chief.switchProvider": {
          const provider = requireStringParam(params, "provider") as ChiefProviderKind;
          const model = optionalStringParam(params, "model");
          const reasoningEffort =
            optionalStringParam(params, "reasoningEffort") ??
            optionalStringParam(params, "defaultEffort");
          const secretaryName = optionalStringParam(params, "secretaryName");
          const slot = await this.chiefManager.switchProvider(
            provider,
            model,
            reasoningEffort,
            secretaryName !== undefined ? { secretaryName } : undefined,
          );
          return {
            response: {
              id: envelope.id,
              ok: true,
              result: { slot },
            },
          };
        }

        case "core.status":
        case "t3.status": {
          return {
            response: {
              id: envelope.id,
              ok: true,
              result: { status: this.getCoreBridgeStatus() },
            },
          };
        }

        case "plugins.list": {
          if (this.pluginHost === undefined) {
            throw new RpcDispatchError("not_configured", "Plugin host is not configured.");
          }
          return {
            response: {
              id: envelope.id,
              ok: true,
              result: { plugins: this.pluginHost.listInstalled() },
            },
          };
        }

        case "plugins.toggle": {
          const pluginId = requireStringParam(params, "pluginId");
          const enabled = requireBooleanParam(params, "enabled");
          if (this.onTogglePlugin !== undefined) {
            const toggled = await this.onTogglePlugin(pluginId, enabled);
            return {
              response: {
                id: envelope.id,
                ok: true,
                result: toggled,
              },
            };
          }
          if (this.pluginHost === undefined) {
            throw new RpcDispatchError("not_configured", "Plugin host is not configured.");
          }
          const existing = this.pluginHost.getRecord(pluginId);
          if (existing === undefined) {
            throw new RpcDispatchError("not_found", `Plugin "${pluginId}" is not installed.`);
          }
          if (enabled) {
            throw new RpcDispatchError(
              "not_configured",
              `Cannot enable plugin "${pluginId}" without daemon plugin toggle handler.`,
            );
          }
          await this.pluginHost.unmountPlugin(pluginId, { reason: "disable" });
          return {
            response: {
              id: envelope.id,
              ok: true,
              result: { pluginId, enabled: false },
            },
          };
        }

        case "memory.query": {
          const result = await this.executeMemoryQuery(params, trustedCallerScope);
          return {
            response: {
              id: envelope.id,
              ok: true,
              result,
            },
          };
        }

        case "memory.upsert": {
          const entry = await this.executeMemoryUpsert(params, trustedCallerScope);
          return {
            response: {
              id: envelope.id,
              ok: true,
              result: { id: entry.id, updatedAt: entry.updatedAt },
            },
          };
        }

        case "handoff.execute": {
          if (this.handoffEngine === undefined) {
            throw new RpcDispatchError("not_configured", "HandoffEngine is not configured.");
          }
          const sourceThreadId = requireStringParam(params, "sourceThreadId");
          const rawDial = optionalStringParam(params, "targetDialMode");
          let targetDialMode: DialMode | undefined;
          if (rawDial !== undefined) {
            if (!(DIAL_MODES as readonly string[]).includes(rawDial)) {
              throw new RpcDispatchError("invalid_params", `Invalid targetDialMode: "${rawDial}".`);
            }
            targetDialMode = rawDial as DialMode;
          }
          const targetWorkspace = optionalStringParam(params, "targetWorkspace");
          const targetBranch = optionalStringParam(params, "targetBranch");
          const additionalContext = optionalStringParam(params, "additionalContext");
          const rawTranscript = params.transcript;
          let transcript: HandoffTranscriptMessage[] | undefined;
          if (rawTranscript !== undefined) {
            if (!Array.isArray(rawTranscript)) {
              throw new RpcDispatchError(
                "invalid_params",
                'Parameter "transcript" must be an array.',
              );
            }
            transcript = rawTranscript.filter(
              (item): item is HandoffTranscriptMessage =>
                isRecord(item) && typeof item.role === "string" && typeof item.content === "string",
            );
          }

          let effectiveAdditionalContext = additionalContext;
          try {
            const chiefSlot = this.chiefManager.getSlot();
            if (sourceThreadId === chiefSlot.threadId) {
              const chiefCtx = this.chiefManager.buildChiefSystemContext();
              effectiveAdditionalContext = effectiveAdditionalContext
                ? `${effectiveAdditionalContext}\n\n${chiefCtx.systemPrompt}`
                : chiefCtx.systemPrompt;
            }
          } catch {
            // Chief slot not initialized; continue with caller-supplied additionalContext.
          }

          const result = await this.handoffEngine.executeHandoff({
            sourceThreadId,
            ...(targetDialMode !== undefined ? { targetDialMode } : {}),
            ...(targetWorkspace !== undefined ? { targetWorkspace } : {}),
            ...(targetBranch !== undefined ? { targetBranch } : {}),
            ...(effectiveAdditionalContext !== undefined
              ? { additionalContext: effectiveAdditionalContext }
              : {}),
            ...(transcript !== undefined ? { transcript } : {}),
          });
          return {
            response: {
              id: envelope.id,
              ok: true,
              result,
            },
          };
        }

        case "dial.setMode": {
          if (this.handoffEngine === undefined) {
            throw new RpcDispatchError("not_configured", "HandoffEngine is not configured.");
          }
          const threadId = requireStringParam(params, "threadId");
          const modeRaw = requireStringParam(params, "mode");
          if (!(DIAL_MODES as readonly string[]).includes(modeRaw)) {
            throw new RpcDispatchError("invalid_params", `Invalid dial mode: "${modeRaw}".`);
          }
          const mode = this.handoffEngine.setDialMode(threadId, modeRaw as DialMode);
          try {
            if (this.chiefManager.getSlot().threadId === threadId) {
              this.chiefManager.setDialMode(mode);
            }
          } catch {
            // Chief slot not initialized; skip disk persistence.
          }
          return {
            response: {
              id: envelope.id,
              ok: true,
              result: { threadId, mode },
            },
          };
        }

        case "hooks.decideApproval": {
          if (this.hookBus === undefined) {
            throw new RpcDispatchError("not_configured", "LifecycleHookBus is not configured.");
          }
          const requestId = requireStringParam(params, "requestId");
          const allow = requireBooleanParam(params, "allow");
          const reason = optionalStringParam(params, "reason");
          const record = this.hookBus.recordApprovalDecision(requestId, allow, reason);
          return {
            response: {
              id: envelope.id,
              ok: true,
              result: {
                requestId: record.requestId,
                accepted: true,
                status: record.status,
              },
            },
          };
        }

        case "updater.status": {
          return {
            response: {
              id: envelope.id,
              ok: true,
              result: this.requireAppUpdater().getStatus(),
            },
          };
        }

        case "updater.probe": {
          const report = await this.requireAppUpdater().probeSources();
          return {
            response: {
              id: envelope.id,
              ok: true,
              result: report,
            },
          };
        }

        case "updater.check": {
          const result = await this.executeUpdaterCheck(params);
          return {
            response: {
              id: envelope.id,
              ok: true,
              result,
            },
          };
        }

        case "updater.setPolicy": {
          const policy = await this.executeUpdaterSetPolicy(params);
          return {
            response: {
              id: envelope.id,
              ok: true,
              result: { policy },
            },
          };
        }

        case "updater.download": {
          const result = await this.executeUpdaterDownload(params);
          return {
            response: {
              id: envelope.id,
              ok: true,
              result,
            },
          };
        }

        case "daemon.shutdown": {
          const reason = optionalStringParam(params, "reason");
          return {
            response: {
              id: envelope.id,
              ok: true,
              result: { shuttingDown: true },
            },
            afterSend: () => {
              setImmediate(() => {
                void this.onRequestShutdown?.(reason);
              });
            },
          };
        }

        default: {
          throw new RpcDispatchError(
            "method_not_found",
            `Unknown or unimplemented RPC method: ${method}`,
          );
        }
      }
    } catch (error) {
      const code = error instanceof RpcDispatchError ? error.code : "rpc_error";
      const message = error instanceof Error ? error.message : String(error);
      return {
        response: {
          id: envelope.id,
          ok: false,
          error: { code, message },
        },
      };
    }
  }

  private handleUpdaterSseStream(req: IncomingMessage, res: ServerResponse): void {
    const updater = this.requireAppUpdater();

    req.socket?.setTimeout?.(0);
    req.socket?.setNoDelay?.(true);
    req.socket?.setKeepAlive?.(true, 15_000);
    res.setTimeout?.(0);

    res.writeHead(200, {
      "content-type": "text/event-stream; charset=utf-8",
      "cache-control": "no-cache, no-transform",
      connection: "keep-alive",
      "x-accel-buffering": "no",
    });
    res.flushHeaders?.();

    let seq = 0;
    let closed = false;

    const sendEvent = (eventName: string, payload: unknown): void => {
      if (closed || res.writableEnded || res.destroyed) {
        return;
      }
      seq += 1;
      try {
        res.write(`id: ${seq}\nevent: ${eventName}\ndata: ${JSON.stringify(payload)}\n\n`);
      } catch {
        cleanup();
      }
    };

    const unsubscribe = updater.subscribeEvents((evt) => {
      sendEvent(evt.type, evt);
    });

    const keepaliveTimer = setInterval(() => {
      if (closed || res.writableEnded || res.destroyed) {
        cleanup();
        return;
      }
      try {
        res.write(": keepalive\n\n");
      } catch {
        cleanup();
      }
    }, 20_000);
    keepaliveTimer.unref?.();

    const cleanup = (): void => {
      if (closed) {
        return;
      }
      closed = true;
      clearInterval(keepaliveTimer);
      unsubscribe();
      this.activeSseCleanups.delete(cleanup);
      try {
        if (!res.writableEnded) {
          res.end();
        }
      } catch {
        // Ignore stream shutdown errors.
      }
    };

    this.activeSseCleanups.add(cleanup);
    req.once("close", cleanup);
    req.once("aborted", cleanup);
    res.once("close", cleanup);
    res.once("error", cleanup);

    const initialStatus = updater.getStatus();
    sendEvent("status", {
      type: "status",
      timestamp: Date.now(),
      installState: initialStatus.installState,
      progress: initialStatus.progress,
      downloadedFilePath: initialStatus.downloadedFilePath,
      downloadedSha256: initialStatus.downloadedSha256,
      portableMode: initialStatus.portableMode,
      status: initialStatus,
    });
  }

  private requireAppUpdater(): AppUpdater {
    if (this.appUpdater === undefined) {
      throw new RpcDispatchError("not_configured", "AppUpdater is not configured.", 503);
    }
    return this.appUpdater;
  }

  private async executeUpdaterCheck(rawParams: unknown) {
    const updater = this.requireAppUpdater();
    if (!isRecord(rawParams)) {
      throw new RpcDispatchError("invalid_params", "Updater check payload must be a JSON object.");
    }
    const channelRaw = optionalStringParam(rawParams, "channel");
    let channel: UpdateChannel | undefined;
    if (channelRaw !== undefined) {
      if (!(UPDATE_CHANNELS as readonly string[]).includes(channelRaw)) {
        throw new RpcDispatchError("invalid_params", `Invalid update channel: "${channelRaw}".`);
      }
      channel = channelRaw as UpdateChannel;
    }

    const sourceRaw = optionalStringParam(rawParams, "sourceOverride");
    let sourceOverride: UpdateSourceId | undefined;
    if (sourceRaw !== undefined) {
      if (!(UPDATE_SOURCE_IDS as readonly string[]).includes(sourceRaw)) {
        throw new RpcDispatchError(
          "invalid_params",
          `Invalid update sourceOverride: "${sourceRaw}".`,
        );
      }
      sourceOverride = sourceRaw as UpdateSourceId;
    }

    return updater.checkForUpdates({
      ...(channel !== undefined ? { channel } : {}),
      ...(sourceOverride !== undefined ? { sourceOverride } : {}),
    });
  }

  private async executeUpdaterSetPolicy(rawParams: unknown) {
    const updater = this.requireAppUpdater();
    if (!isRecord(rawParams)) {
      throw new RpcDispatchError("invalid_params", "Updater policy payload must be a JSON object.");
    }

    const patch: UpdatePolicyPatch = {};
    if (rawParams.routePreference !== undefined) {
      const routeRaw = requireStringParam(rawParams, "routePreference");
      if (!(NETWORK_ROUTE_PREFERENCES as readonly string[]).includes(routeRaw)) {
        throw new RpcDispatchError("invalid_params", `Invalid routePreference: "${routeRaw}".`);
      }
      patch.routePreference = routeRaw as NetworkRoutePreference;
    }
    if (rawParams.includePrerelease !== undefined) {
      patch.includePrerelease = requireBooleanParam(rawParams, "includePrerelease");
    }
    if (rawParams.customGhProxyPrefix !== undefined) {
      if (typeof rawParams.customGhProxyPrefix !== "string") {
        throw new RpcDispatchError(
          "invalid_params",
          'Parameter "customGhProxyPrefix" must be a string.',
        );
      }
      patch.customGhProxyPrefix = rawParams.customGhProxyPrefix;
    }
    if (rawParams.pluginRegistryOverride !== undefined) {
      const regRaw = requireStringParam(rawParams, "pluginRegistryOverride");
      if (regRaw !== "auto" && !(PLUGIN_REGISTRY_IDS as readonly string[]).includes(regRaw)) {
        throw new RpcDispatchError(
          "invalid_params",
          `Invalid pluginRegistryOverride: "${regRaw}".`,
        );
      }
      patch.pluginRegistryOverride = regRaw as PluginRegistryOverride;
    }
    if (rawParams.timeoutMs !== undefined) {
      patch.timeoutMs = requirePositiveIntParam(rawParams, "timeoutMs");
    }
    if (rawParams.autoCheckEnabled !== undefined) {
      patch.autoCheckEnabled = requireBooleanParam(rawParams, "autoCheckEnabled");
    }
    if (rawParams.pluginAutoUpgradeEnabled !== undefined) {
      patch.pluginAutoUpgradeEnabled = requireBooleanParam(rawParams, "pluginAutoUpgradeEnabled");
    }

    try {
      return await updater.setPolicyAsync(patch);
    } catch (error) {
      throw new RpcDispatchError(
        "invalid_params",
        error instanceof Error ? error.message : String(error),
      );
    }
  }

  private async executeUpdaterDownload(rawParams: unknown) {
    const updater = this.requireAppUpdater();
    if (!isRecord(rawParams)) {
      throw new RpcDispatchError(
        "invalid_params",
        "Updater download payload must be a JSON object.",
      );
    }

    const destDir = optionalStringParam(rawParams, "destDir");
    const assetName = optionalStringParam(rawParams, "assetName");
    const kindRaw = optionalStringParam(rawParams, "kind");
    let kind: UpdatePackageKind | undefined;
    if (kindRaw !== undefined) {
      if (kindRaw !== "setup-exe" && kindRaw !== "portable-zip" && kindRaw !== "split-7z-exe") {
        throw new RpcDispatchError("invalid_params", `Invalid update package kind: "${kindRaw}".`);
      }
      kind = kindRaw;
    }

    const sourceRaw = optionalStringParam(rawParams, "sourceOverride");
    let sourceOverride: UpdateSourceId | undefined;
    if (sourceRaw !== undefined) {
      if (!(UPDATE_SOURCE_IDS as readonly string[]).includes(sourceRaw)) {
        throw new RpcDispatchError(
          "invalid_params",
          `Invalid update sourceOverride: "${sourceRaw}".`,
        );
      }
      sourceOverride = sourceRaw as UpdateSourceId;
    }

    return updater.downloadUpdate({
      ...(destDir !== undefined ? { destDir } : {}),
      ...(assetName !== undefined ? { assetName } : {}),
      ...(kind !== undefined ? { kind } : {}),
      ...(sourceOverride !== undefined ? { sourceOverride } : {}),
    });
  }
}
