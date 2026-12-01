import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import process from "node:process";
import type {
  DispatchTaskArtifact,
  HookInvocationContext,
  MemoryQueryRequest,
  MemoryQueryResponse,
  PluginChiefReplyRequest,
  PluginChiefReplyResult,
  PluginContext,
  PluginManifest
} from "@prismux/protocol";
import {
  buildOneBotSendPrivateMsgAction,
  deleteOneBotAccessToken,
  loadOneBotAccessToken,
  OneBotWsBridge,
  probeLocalOneBotPorts,
  sanitizeOneBotConfig,
  saveOneBotAccessToken,
  validateOneBotConnectionConfig,
  type OneBotConnectionConfig,
  type OneBotPortProbeOptions,
  type OneBotPortProbeResult,
  type SanitizedOneBotConnectionConfig
} from "./onebot.js";
import { GroupPacingEngine, type GroupPacingConfig } from "./pacing.js";
import {
  createHttpDaemonDispatcher,
  formatQqArtifactCompletionReply,
  formatQqDispatchReply,
  OneBotLoopbackHarness,
  QqMessageRouter,
  type QqChiefHandler,
  type QqDaemonDispatcher,
  type QqGroupResponder,
  type QqInboundMessage,
  type QqMemoryQueryRunner,
  type QqRouteResult
} from "./router.js";

import {
  QqRuntimeController,
  type QqControllerSnapshot,
  type QqEnvironmentReport,
  type QqLogEntry,
  type QqModeRuntimeSettings,
  type QqQrSessionSnapshot,
  type QqRuntimeMode
} from "./runtime/index.js";

import {
  backupCorruptConfigFileSync,
  PLUGIN_QQ_USER_AGENT,
  PLUGIN_QQ_VERSION,
  writeFileAtomicSync
} from "./version.js";

export * from "./onebot.js";
export * from "./pacing.js";
export * from "./router.js";
export * from "./runtime/index.js";
export { PLUGIN_QQ_USER_AGENT, PLUGIN_QQ_VERSION };

export const manifest: PluginManifest = {
  id: "qq",
  version: PLUGIN_QQ_VERSION,
  realms: ["daemon", "ui"],
  permissions: [
    "network:outbound",
    "network:inbound",
    "memory:social-qq",
    "hooks:subscribe",
    "ui:panel",
    "fs:read",
    "fs:write",
    "pty:spawn"
  ],
  modelVisible: false,
  behaviors: {
    autostart: true,
    supportsLoopbackTest: true
  },
  settingsEntry: {
    slot: "settings-sidebar-footer",
    title: "QQBOT",
    subtitle: "三模式 OneBot v11 秘书与群聊桥接",
    icon: "prismux-app",
    routeSlug: "qq",
    statusRoute: "/v1/plugins/runtime/qq/status"
  }
};

export interface QqOwnerNotificationRecord {
  event: string;
  title: string;
  body: string;
  timestamp: number;
}

export interface QqPluginRuntimeOptions {
  initialConfig?: Partial<OneBotConnectionConfig>;
  pacingConfig?: Partial<GroupPacingConfig>;
  botAliases?: string[];
  memoryQuery?: QqMemoryQueryRunner;
  chiefHandler?: QqChiefHandler;
  groupResponder?: QqGroupResponder;
  daemonUrl?: string;
  daemonToken?: string;
  daemonDispatcher?: QqDaemonDispatcher;
  defaultWorkspacePath?: string;
  pluginDataDir?: string;
  autoAdoptRunning?: boolean;
  onOwnerNotification?: (record: QqOwnerNotificationRecord) => Promise<void> | void;
}

export interface QqPluginStatusSnapshot {
  disposed: boolean;
  pluginVersion: string;
  realm: PluginContext["realm"];
  wsConnected: boolean;
  chiefBridgeConnected: boolean;
  config: SanitizedOneBotConnectionConfig;
  loopbackHistoryCount: number;
  activeTimers: number;
  notificationCount: number;
  runtime: QqControllerSnapshot;
}

const ONEBOT_CONFIG_FILENAME = "onebot-config.json";

function createHttpChiefRequester(input: {
  getDaemonUrl: () => string | undefined;
  getDaemonToken: () => string | undefined;
}): (request: PluginChiefReplyRequest) => Promise<PluginChiefReplyResult> {
  return async (request) => {
    const baseUrl = input.getDaemonUrl()?.replace(/\/+$/, "");
    const token = input.getDaemonToken()?.trim();
    if (!baseUrl || !token) {
      return {
        ok: false,
        reply: "",
        error: "Prismux Daemon 连接信息未就绪，暂时无法呼叫主秘书。"
      };
    }
    try {
      const res = await fetch(`${baseUrl}/v1/chief/reply`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${token}`,
          "content-type": "application/json"
        },
        body: JSON.stringify(request)
      });
      const data = (await res.json().catch(() => ({}))) as Record<string, unknown>;
      if (!res.ok || data["ok"] !== true || typeof data["reply"] !== "string") {
        const rawErr = data["error"];
        const errText =
          typeof rawErr === "string"
            ? rawErr
            : typeof rawErr === "object" &&
                rawErr !== null &&
                typeof (rawErr as { message?: unknown }).message === "string"
              ? ((rawErr as { message: string }).message)
              : `Daemon HTTP ${res.status}`;
        return {
          ok: false,
          reply: "",
          error: errText
        };
      }
      return {
        ok: true,
        reply: data["reply"],
        ...(typeof data["secretaryName"] === "string"
          ? { secretaryName: data["secretaryName"] }
          : {}),
        ...(typeof data["provider"] === "string" ? { provider: data["provider"] } : {}),
        ...(typeof data["model"] === "string" ? { model: data["model"] } : {})
      };
    } catch (error: unknown) {
      return {
        ok: false,
        reply: "",
        error: error instanceof Error ? error.message : String(error)
      };
    }
  };
}

function createHttpMemoryQueryRunner(input: {
  getDaemonUrl: () => string | undefined;
  getDaemonToken: () => string | undefined;
}): QqMemoryQueryRunner {
  return async (request: MemoryQueryRequest): Promise<MemoryQueryResponse> => {
    const baseUrl = input.getDaemonUrl()?.replace(/\/+$/, "");
    const token = input.getDaemonToken()?.trim();
    if (!baseUrl || !token) {
      return { hits: [], totalCandidates: 0, degradedToFtsOnly: false };
    }
    try {
      const res = await fetch(`${baseUrl}/v1/memory/query`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${token}`,
          "content-type": "application/json"
        },
        body: JSON.stringify(request)
      });
      if (!res.ok) {
        return { hits: [], totalCandidates: 0, degradedToFtsOnly: false };
      }
      const data = (await res.json().catch(() => ({}))) as Partial<MemoryQueryResponse>;
      return {
        hits: Array.isArray(data.hits) ? data.hits : [],
        totalCandidates: typeof data.totalCandidates === "number" ? data.totalCandidates : 0,
        degradedToFtsOnly: data.degradedToFtsOnly === true
      };
    } catch {
      return { hits: [], totalCandidates: 0, degradedToFtsOnly: false };
    }
  };
}

function loadPersistedOneBotConfig(dataDir: string | undefined): Partial<OneBotConnectionConfig> | undefined {
  if (!dataDir) return undefined;
  const configPath = join(dataDir, ONEBOT_CONFIG_FILENAME);
  if (!existsSync(configPath)) return undefined;
  try {
    const raw = JSON.parse(readFileSync(configPath, "utf8")) as unknown;
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
    const rec = raw as Record<string, unknown>;
    const normalized: Partial<OneBotConnectionConfig> = {};
    if (rec["mode"] === "forward-ws" || rec["mode"] === "reverse-ws") {
      normalized.mode = rec["mode"];
    }
    if (typeof rec["wsUrl"] === "string" && rec["wsUrl"].trim().length > 0) {
      normalized.wsUrl = rec["wsUrl"].trim();
    }
    if (typeof rec["ownerQqId"] === "string" && rec["ownerQqId"].trim().length > 0) {
      normalized.ownerQqId = rec["ownerQqId"].trim();
    }
    if (typeof rec["botQqId"] === "string" && rec["botQqId"].trim().length > 0) {
      normalized.botQqId = rec["botQqId"].trim();
    }
    if (Array.isArray(rec["authorizedGroups"])) {
      normalized.authorizedGroups = rec["authorizedGroups"]
        .filter((g): g is string => typeof g === "string" && g.trim().length > 0)
        .map((g) => g.trim());
    }
    if (
      rec["implementation"] === "neronet" ||
      rec["implementation"] === "napcat" ||
      rec["implementation"] === "lagrange"
    ) {
      normalized.implementation = rec["implementation"];
    }
    return normalized;
  } catch {
    backupCorruptConfigFileSync(configPath);
    return undefined;
  }
}

function savePersistedOneBotConfig(dataDir: string | undefined, config: OneBotConnectionConfig): void {
  if (!dataDir) return;
  try {
    // Never persist accessToken in plaintext JSON; tokens belong exclusively in EncryptedPluginCredentialStore.
    const sanitized: Omit<OneBotConnectionConfig, "accessToken"> = {
      mode: config.mode,
      wsUrl: config.wsUrl,
      ownerQqId: config.ownerQqId,
      ...(config.botQqId ? { botQqId: config.botQqId } : {}),
      authorizedGroups: [...config.authorizedGroups],
      ...(config.implementation ? { implementation: config.implementation } : {})
    };
    writeFileAtomicSync(
      join(dataDir, ONEBOT_CONFIG_FILENAME),
      JSON.stringify(sanitized, null, 2)
    );
  } catch {
    // Non-fatal persistence failure.
  }
}

const DEFAULT_QQ_CONNECTION_CONFIG: OneBotConnectionConfig = {
  mode: "forward-ws",
  wsUrl: "ws://127.0.0.1:3001",
  ownerQqId: "10001",
  authorizedGroups: [],
  implementation: "neronet"
};

const runtimeByContext = new WeakMap<PluginContext, QqPluginRuntime>();

export function getQqRuntime(ctx: PluginContext): QqPluginRuntime | undefined {
  return runtimeByContext.get(ctx);
}

/**
 * Runtime container for `@prismux/plugin-qq`, encapsulating OneBot transport,
 * dual-route three-domain router, group pacing, loopback testing, and clean disposal.
 */
export class QqPluginRuntime {
  private readonly ctx: PluginContext;
  private readonly pacingEngine: GroupPacingEngine;
  private readonly router: QqMessageRouter;
  private readonly loopback: OneBotLoopbackHarness;
  private readonly controller: QqRuntimeController;
  private readonly notifications: QqOwnerNotificationRecord[] = [];
  private readonly onOwnerNotification?: (
    record: QqOwnerNotificationRecord
  ) => Promise<void> | void;
  private readonly pluginDataDir?: string;
  private readonly chiefBridgeConnected: boolean;
  private wsBridge: OneBotWsBridge | null = null;
  private config: OneBotConnectionConfig;
  private disposed = false;

  constructor(ctx: PluginContext, options?: QqPluginRuntimeOptions) {
    this.ctx = ctx;
    this.pluginDataDir = options?.pluginDataDir ?? ctx.dataDir;
    const persistedConfig = loadPersistedOneBotConfig(this.pluginDataDir);
    const mergedInitial = {
      ...DEFAULT_QQ_CONNECTION_CONFIG,
      ...persistedConfig,
      ...options?.initialConfig
    };
    this.config = {
      ...mergedInitial,
      authorizedGroups: [
        ...(options?.initialConfig?.authorizedGroups ?? persistedConfig?.authorizedGroups ?? [])
      ]
    };
    this.onOwnerNotification = options?.onOwnerNotification;
    this.pacingEngine = new GroupPacingEngine(options?.pacingConfig);

    const resolveDaemonUrl = (): string | undefined =>
      options?.daemonUrl ??
      ctx.host?.getDaemonUrl?.() ??
      process.env["PRISMUX_DAEMON_URL"]?.trim() ??
      undefined;
    const resolveDaemonToken = (): string | undefined =>
      options?.daemonToken ??
      ctx.host?.getDaemonToken?.() ??
      process.env["PRISMUX_DAEMON_TOKEN"]?.trim() ??
      undefined;
    const hasHttpDaemonFallback = Boolean(
      (options?.daemonUrl ?? process.env["PRISMUX_DAEMON_URL"]?.trim()) &&
        (options?.daemonToken ?? process.env["PRISMUX_DAEMON_TOKEN"]?.trim())
    );

    const resolvedMemoryQuery: QqMemoryQueryRunner | undefined =
      options?.memoryQuery ??
      ctx.host?.queryMemory ??
      (hasHttpDaemonFallback
        ? createHttpMemoryQueryRunner({
            getDaemonUrl: resolveDaemonUrl,
            getDaemonToken: resolveDaemonToken
          })
        : undefined);

    const resolvedDaemonDispatcher: QqDaemonDispatcher | undefined =
      options?.daemonDispatcher ??
      ctx.host?.dispatchThread ??
      (resolveDaemonUrl() && resolveDaemonToken()
        ? createHttpDaemonDispatcher({
            daemonUrl: resolveDaemonUrl()!,
            authToken: resolveDaemonToken()!
          })
        : undefined);

    const chiefRequester:
      | ((request: PluginChiefReplyRequest) => Promise<PluginChiefReplyResult>)
      | undefined =
      ctx.host?.askChief ??
      (hasHttpDaemonFallback
        ? createHttpChiefRequester({
            getDaemonUrl: resolveDaemonUrl,
            getDaemonToken: resolveDaemonToken
          })
        : undefined);

    this.chiefBridgeConnected = Boolean(options?.chiefHandler || chiefRequester);

    const resolvedChiefHandler: QqChiefHandler | undefined =
      options?.chiefHandler ??
      (chiefRequester
        ? async (dispatchCtx) => {
            // Coding / overnight factory directives still go through Daemon's Parameter Backdoor
            // so personal AGY Draft-Only safety locks and task IDs remain authoritative.
            if (
              (dispatchCtx.intent === "dispatch_factory" ||
                dispatchCtx.intent === "dispatch_coding") &&
              dispatchCtx.dispatchToDaemon !== undefined
            ) {
              const dispatched = await dispatchCtx.dispatchToDaemon();
              return formatQqDispatchReply(dispatched);
            }
            const chiefRes = await chiefRequester({
              callerScope: "owner_chief",
              channel: "qq_private",
              message: dispatchCtx.text,
              senderId: dispatchCtx.userId,
              senderName: dispatchCtx.message.senderNickname,
              intent: dispatchCtx.intent
            });
            if (chiefRes.ok && chiefRes.reply.trim().length > 0) {
              return chiefRes.reply.trim();
            }
            this.ctx.logger.warn("Chief Secretary reply failed for QQ private message", {
              error: chiefRes.error ?? "empty_reply"
            });
            return `主秘书暂时未能回复（${chiefRes.error ?? "引擎未就绪"}），请检查 Prismux 桌面端主秘书配置。`;
          }
        : undefined);

    const resolvedGroupResponder: QqGroupResponder | undefined =
      options?.groupResponder ??
      (chiefRequester
        ? async (groupCtx) => {
            const chiefRes = await chiefRequester({
              callerScope: groupCtx.callerScope,
              channel: "qq_group",
              groupId: groupCtx.groupId,
              message: groupCtx.text,
              senderId: groupCtx.userId,
              senderName: groupCtx.message.senderNickname
            });
            if (chiefRes.ok && chiefRes.reply.trim().length > 0) {
              return chiefRes.reply.trim();
            }
            this.ctx.logger.warn("Chief Secretary reply failed for QQ group message", {
              groupId: groupCtx.groupId,
              error: chiefRes.error ?? "empty_reply"
            });
            return "";
          }
        : undefined);

    this.router = new QqMessageRouter({
      config: this.config,
      pacingEngine: this.pacingEngine,
      botAliases: options?.botAliases,
      memoryQuery: resolvedMemoryQuery,
      chiefHandler: resolvedChiefHandler,
      groupResponder: resolvedGroupResponder,
      daemonDispatcher: resolvedDaemonDispatcher,
      defaultWorkspacePath: options?.defaultWorkspacePath
    });
    this.loopback = new OneBotLoopbackHarness(this.router);
    this.controller = new QqRuntimeController({
      pluginDataDir: this.pluginDataDir,
      isOneBotConnected: () => this.wsBridge?.isConnected() ?? false,
      onReadyForOneBot: async (wsUrl, selfId, accessToken) => {
        if (this.disposed) return;
        const resolvedToken =
          accessToken && accessToken.trim().length > 0
            ? accessToken.trim()
            : this.config.accessToken;
        if (resolvedToken && resolvedToken !== this.config.accessToken) {
          try {
            await saveOneBotAccessToken(this.ctx.credentials, resolvedToken);
          } catch {
            // Non-fatal credential cache failure.
          }
        }
        this.config = {
          ...this.config,
          wsUrl,
          implementation: "neronet",
          ...(selfId ? { botQqId: selfId } : {}),
          ...(resolvedToken ? { accessToken: resolvedToken } : {})
        };
        this.router.updateConfig(this.config);
        savePersistedOneBotConfig(this.pluginDataDir, this.config);
        await this.connectTransport();
      }
    });
  }

  isDisposed(): boolean {
    return this.disposed;
  }

  getController(): QqRuntimeController {
    return this.controller;
  }

  getRouter(): QqMessageRouter {
    return this.router;
  }

  getPacingEngine(): GroupPacingEngine {
    return this.pacingEngine;
  }

  getLoopbackHarness(): OneBotLoopbackHarness {
    return this.loopback;
  }

  getNotifications(): readonly QqOwnerNotificationRecord[] {
    return [...this.notifications];
  }

  getStatus(): QqPluginStatusSnapshot {
    return {
      disposed: this.disposed,
      pluginVersion: PLUGIN_QQ_VERSION,
      realm: this.ctx.realm,
      wsConnected: this.wsBridge?.isConnected() ?? false,
      chiefBridgeConnected: this.chiefBridgeConnected,
      config: sanitizeOneBotConfig(this.config),
      loopbackHistoryCount: this.loopback.getTranscript().length,
      activeTimers: this.pacingEngine.getActiveTimerCount(),
      notificationCount: this.notifications.length,
      runtime: this.controller.getSnapshot()
    };
  }

  async detectEnvironment(): Promise<QqEnvironmentReport> {
    this.assertActive();
    return this.controller.detectEnvironment();
  }

  async startMode(mode?: QqRuntimeMode): Promise<QqControllerSnapshot> {
    this.assertActive();
    return this.controller.startMode(mode);
  }

  async stopMode(): Promise<QqControllerSnapshot> {
    this.assertActive();
    if (this.wsBridge !== null) {
      const bridge = this.wsBridge;
      this.wsBridge = null;
      await bridge.close();
    }
    return this.controller.stopMode();
  }

  updateModeSettings(patch: Partial<QqModeRuntimeSettings>): QqModeRuntimeSettings {
    this.assertActive();
    return this.controller.updateSettings(patch);
  }

  acceptLicense(accepted = true): QqModeRuntimeSettings {
    this.assertActive();
    return this.controller.acceptLicense(accepted);
  }

  async refreshQr(): Promise<QqQrSessionSnapshot> {
    this.assertActive();
    return this.controller.refreshQrCapture();
  }

  async interactQr(input: {
    action: "click" | "double_click" | "key";
    x?: number;
    y?: number;
    key?: string;
  }): Promise<QqQrSessionSnapshot> {
    this.assertActive();
    return this.controller.interactVirtualScreen(input);
  }

  getLogs(options?: { level?: QqLogEntry["level"]; limit?: number }): QqLogEntry[] {
    return this.controller.getLogBuffer().list(options);
  }

  async probePorts(options?: OneBotPortProbeOptions): Promise<OneBotPortProbeResult> {
    this.assertActive();
    return probeLocalOneBotPorts(options);
  }

  async getWebUiCredentials() {
    this.assertActive();
    return this.controller.getWebUiConsoleCredentials();
  }

  async reconnectOneBot() {
    this.assertActive();
    return this.controller.triggerOneBotReconnect();
  }

  async adoptRunningInstance(): Promise<boolean> {
    if (this.disposed) return false;
    return this.controller.adoptRunningInstanceIfAvailable();
  }

  async configure(nextConfig: OneBotConnectionConfig): Promise<SanitizedOneBotConnectionConfig> {
    this.assertActive();
    const validation = validateOneBotConnectionConfig(nextConfig);
    if (!validation.valid || validation.normalizedConfig === undefined) {
      throw new Error(
        `Invalid OneBot configuration: ${validation.errors.join("; ")}`
      );
    }

    const normalized = validation.normalizedConfig;
    let effectiveToken = this.config.accessToken;
    if (normalized.accessToken !== undefined) {
      if (normalized.accessToken.length > 0) {
        effectiveToken = normalized.accessToken;
        await saveOneBotAccessToken(this.ctx.credentials, normalized.accessToken);
      } else {
        effectiveToken = undefined;
        await deleteOneBotAccessToken(this.ctx.credentials);
      }
    }

    const mergedConfig: OneBotConnectionConfig = {
      ...normalized,
      ...(normalized.botQqId ?? this.config.botQqId
        ? { botQqId: normalized.botQqId ?? this.config.botQqId }
        : {}),
      ...(effectiveToken !== undefined ? { accessToken: effectiveToken } : {})
    };
    const transportChanged =
      mergedConfig.wsUrl !== this.config.wsUrl ||
      mergedConfig.mode !== this.config.mode ||
      mergedConfig.accessToken !== this.config.accessToken;

    this.config = mergedConfig;
    this.router.updateConfig(mergedConfig);
    savePersistedOneBotConfig(this.pluginDataDir, mergedConfig);

    // Keep live OneBot WebSocket connected when user updates routing settings.
    const snap = this.controller.getSnapshot();
    if ((snap.phase === "ready" || this.wsBridge !== null) && (transportChanged || !this.wsBridge?.isConnected())) {
      void this.connectTransport().catch((err) => {
        this.controller
          .getLogBuffer()
          .push(
            "warn",
            "onebot",
            `更新配置后重连 OneBot WS 失败（轮询器将继续自动重试）：${err instanceof Error ? err.message : String(err)}`
          );
      });
    }
    return sanitizeOneBotConfig(mergedConfig);
  }

  async hydrateStoredToken(): Promise<boolean> {
    this.assertActive();
    const token = await loadOneBotAccessToken(this.ctx.credentials);
    if (token !== null && token.length > 0) {
      this.config = { ...this.config, accessToken: token };
      this.router.updateConfig(this.config);
      return true;
    }
    return false;
  }

  async connectTransport(): Promise<void> {
    this.assertActive();
    if (this.wsBridge !== null) {
      await this.wsBridge.close();
      this.wsBridge = null;
    }
    const bridge = new OneBotWsBridge(this.config, {
      autoReconnect: this.config.mode === "forward-ws",
      onOpen: () => {
        if (!this.disposed) {
          this.controller
            .getLogBuffer()
            .push("info", "onebot", `OneBot WebSocket 通道已连通 (${this.config.wsUrl})。`);
        }
      },
      onClose: () => {
        if (!this.disposed && this.wsBridge === bridge) {
          this.controller
            .getLogBuffer()
            .push("warn", "onebot", `OneBot WebSocket 连接已断开，正在自动重连 (${this.config.wsUrl})…`);
        }
      },
      onMessage: async (event) => {
        if (this.disposed) {
          return;
        }
        const routed = await this.router.routeOneBotEvent(event);
        if (routed.handled && bridge.isConnected()) {
          for (const action of routed.outboundActions) {
            bridge.sendAction(action);
          }
        }
      },
      onError: (err) => {
        this.ctx.logger.warn("OneBot WebSocket transport error", {
          error: err.message
        });
      }
    });
    await bridge.connect();
    this.wsBridge = bridge;
  }

  async handleInboundMessage(message: QqInboundMessage): Promise<QqRouteResult> {
    this.assertActive();
    return this.router.routeMessage(message);
  }

  async handleArtifactCompletion(
    artifact: DispatchTaskArtifact
  ): Promise<QqOwnerNotificationRecord> {
    this.assertActive();
    const record: QqOwnerNotificationRecord = {
      event: "Stop",
      title: "Prismux 任务完工直达回执",
      body: formatQqArtifactCompletionReply(artifact),
      timestamp: Date.now()
    };
    this.notifications.push(record);
    if (this.notifications.length > 50) {
      this.notifications.shift();
    }
    if (this.onOwnerNotification) {
      await this.onOwnerNotification(record);
    }
    if (this.wsBridge?.isConnected() && this.config.ownerQqId) {
      this.wsBridge.sendAction(
        buildOneBotSendPrivateMsgAction(this.config.ownerQqId, record.body)
      );
    }
    return record;
  }

  async handleHookNotification(hookCtx: HookInvocationContext): Promise<void> {
    if (this.disposed) {
      return;
    }
    const maybeArtifact = hookCtx.toolOutput as
      | Partial<DispatchTaskArtifact>
      | undefined;
    if (
      hookCtx.event === "Stop" &&
      maybeArtifact !== undefined &&
      typeof maybeArtifact === "object" &&
      typeof maybeArtifact.plainLanguageSummary === "string" &&
      typeof maybeArtifact.taskId === "string" &&
      maybeArtifact.diffStats !== undefined
    ) {
      await this.handleArtifactCompletion(maybeArtifact as DispatchTaskArtifact);
      return;
    }
    const summaryRaw =
      typeof hookCtx.toolOutput === "string"
        ? hookCtx.toolOutput
        : hookCtx.toolName
          ? `${hookCtx.event}: ${hookCtx.toolName}`
          : `${hookCtx.event} (thread: ${hookCtx.threadId})`;

    const record: QqOwnerNotificationRecord = {
      event: hookCtx.event,
      title:
        hookCtx.event === "Stop"
          ? "Prismux 任务完工摘要"
          : "Prismux 主秘书提醒",
      body: summaryRaw,
      timestamp: hookCtx.timestamp
    };
    this.notifications.push(record);
    if (this.notifications.length > 50) {
      this.notifications.shift();
    }

    if (this.onOwnerNotification) {
      await this.onOwnerNotification(record);
    }

    if (this.wsBridge?.isConnected() && this.config.ownerQqId) {
      this.wsBridge.sendAction(
        buildOneBotSendPrivateMsgAction(
          this.config.ownerQqId,
          `[${record.title}] ${record.body}`
        )
      );
    }
  }

  async dispose(): Promise<void> {
    if (this.disposed) {
      return;
    }
    this.disposed = true;
    await this.controller.dispose();
    this.pacingEngine.dispose();
    this.loopback.dispose();
    this.notifications.length = 0;

    if (this.wsBridge !== null) {
      const bridge = this.wsBridge;
      this.wsBridge = null;
      await bridge.close();
    }
  }

  private assertActive(): void {
    if (this.disposed) {
      throw new Error("@prismux/plugin-qq runtime has been disposed.");
    }
  }
}

export function applyWithOptions(
  ctx: PluginContext,
  options?: QqPluginRuntimeOptions
): QqPluginRuntime {
  const runtime = new QqPluginRuntime(ctx, options);
  runtimeByContext.set(ctx, runtime);

  if (ctx.realm === "daemon") {
    ctx.registerRoute?.("GET", "/plugins/qq/status", () => runtime.getStatus());
    ctx.registerRoute?.("GET", "/plugins/qq/env-detect", async () => runtime.detectEnvironment());
    ctx.registerRoute?.("GET", "/plugins/qq/processes", async () => ({
      ok: true,
      processes: await runtime.getController().listProcesses()
    }));
    ctx.registerRoute?.("GET", "/plugins/qq/qr", () => ({
      ok: true,
      qr: runtime.getController().getSnapshot().qr
    }));
    ctx.registerRoute?.("POST", "/plugins/qq/qr/refresh", async () => ({
      ok: true,
      qr: await runtime.refreshQr()
    }));
    ctx.registerRoute?.(
      "POST",
      "/plugins/qq/qr/interact",
      async (body?: { action?: "click" | "double_click" | "key"; x?: number; y?: number; key?: string }) => {
        const action =
          body?.action === "double_click" || body?.action === "key" ? body.action : "click";
        return {
          ok: true,
          qr: await runtime.interactQr({
            action,
            x: body?.x,
            y: body?.y,
            key: body?.key
          })
        };
      }
    );
    ctx.registerRoute?.(
      "GET",
      "/plugins/qq/logs",
      (_body?: unknown, meta?: { query?: Record<string, string> }) => {
        const rawLevel = meta?.query?.["level"];
        const level =
          rawLevel === "info" || rawLevel === "warn" || rawLevel === "error"
            ? rawLevel
            : undefined;
        const limitRaw = meta?.query?.["limit"];
        const limit = limitRaw ? Number.parseInt(limitRaw, 10) : 200;
        return {
          ok: true,
          logs: runtime.getLogs({
            ...(level ? { level } : {}),
            ...(Number.isFinite(limit) && limit > 0 ? { limit } : {})
          })
        };
      }
    );
    ctx.registerRoute?.("POST", "/plugins/qq/logs/clear", () => {
      runtime.getController().getLogBuffer().clear();
      return { ok: true };
    });
    ctx.registerRoute?.(
      "POST",
      "/plugins/qq/license/accept",
      (body?: { accepted?: boolean }) => ({
        ok: true,
        settings: runtime.acceptLicense(body?.accepted !== false)
      })
    );
    ctx.registerRoute?.(
      "POST",
      "/plugins/qq/mode/settings",
      (body?: Partial<QqModeRuntimeSettings>) => ({
        ok: true,
        settings: runtime.updateModeSettings(body ?? {})
      })
    );
    ctx.registerRoute?.(
      "POST",
      "/plugins/qq/runtime/install",
      async (body?: { platform?: "win-x64" | "linux-x64" | "linux-x64-with-node" }) => {
        const platform =
          body?.platform === "linux-x64" || body?.platform === "linux-x64-with-node"
            ? body.platform
            : "win-x64";
        return runtime.getController().installRuntime(platform);
      }
    );
    ctx.registerRoute?.(
      "POST",
      "/plugins/qq/deps/install-win-qq",
      async (body?: { launchInstaller?: boolean }) =>
        runtime.getController().installWindowsQq({ launchInstaller: body?.launchInstaller })
    );
    ctx.registerRoute?.(
      "POST",
      "/plugins/qq/deps/provision-wsl",
      async (body?: { distro?: string; background?: boolean }) =>
        body?.background === true
          ? runtime.getController().startProvisionWslBackground(body?.distro)
          : runtime.getController().provisionWsl(body?.distro)
    );
    ctx.registerRoute?.(
      "POST",
      "/plugins/qq/mode/start",
      async (body?: { mode?: QqRuntimeMode }) => ({
        ok: true,
        runtime: await runtime.startMode(body?.mode)
      })
    );
    ctx.registerRoute?.("POST", "/plugins/qq/mode/stop", async () => ({
      ok: true,
      runtime: await runtime.stopMode()
    }));
    ctx.registerRoute?.(
      "POST",
      "/plugins/qq/mode/restart",
      async (body?: { mode?: QqRuntimeMode }) => {
        await runtime.stopMode();
        return {
          ok: true,
          runtime: await runtime.startMode(body?.mode)
        };
      }
    );
    ctx.registerRoute?.(
      "POST",
      "/plugins/qq/probe",
      async (body?: OneBotPortProbeOptions) => runtime.probePorts(body)
    );
    ctx.registerRoute?.(
      "POST",
      "/plugins/qq/config",
      async (body: OneBotConnectionConfig) => runtime.configure(body)
    );
    ctx.registerRoute?.(
      "POST",
      "/plugins/qq/loopback",
      async (body: {
        messageType: "private" | "group";
        text: string;
        groupId?: string;
        userId?: string;
        mentionsBot?: boolean;
      }) => {
        if (body.messageType === "private") {
          return runtime
            .getLoopbackHarness()
            .simulatePrivateMessage(body.text, { userId: body.userId });
        }
        return runtime
          .getLoopbackHarness()
          .simulateGroupMessage(body.groupId ?? "", body.text, {
            userId: body.userId,
            mentionsBot: body.mentionsBot
          });
      }
    );
    ctx.registerRoute?.("GET", "/plugins/qq/webui/credentials", async () => ({
      ok: true,
      console: await runtime.getWebUiCredentials()
    }));
    ctx.registerRoute?.("POST", "/plugins/qq/reconnect", async () => runtime.reconnectOneBot());
    ctx.registerRoute?.(
      "POST",
      "/plugins/qq/inbound",
      async (body: QqInboundMessage) => runtime.handleInboundMessage(body)
    );

    ctx.onHook?.("Stop", async (hookCtx) => {
      await runtime.handleHookNotification(hookCtx);
    });
    ctx.onHook?.("Notification", async (hookCtx) => {
      await runtime.handleHookNotification(hookCtx);
    });

    // Hydrate stored OneBot access token and adopt any already-running NeroNet instance asynchronously
    // when running with an explicit plugin data directory (always set by CordisPluginHost in production).
    const shouldAutoAdopt =
      options?.autoAdoptRunning !== false && Boolean(ctx.dataDir || options?.pluginDataDir);
    void runtime
      .hydrateStoredToken()
      .catch(() => undefined)
      .then(() => (shouldAutoAdopt ? runtime.adoptRunningInstance() : false))
      .catch(() => undefined);
  }

  if (ctx.realm === "ui") {
    ctx.registerPanel?.("qq.companion", {
      title: "QQ 秘书与群聊桥接"
    });
  }

  ctx.logger.info("Initialized @prismux/plugin-qq runtime", {
    realm: ctx.realm
  });

  ctx.effect(async () => {
    await runtime.dispose();
    runtimeByContext.delete(ctx);
    ctx.logger.info("Disposed @prismux/plugin-qq runtime", {
      realm: ctx.realm
    });
  });

  return runtime;
}

export function createQqPluginModule(options?: QqPluginRuntimeOptions): {
  manifest: PluginManifest;
  apply: (ctx: PluginContext) => void;
  getRuntime: (ctx: PluginContext) => QqPluginRuntime | undefined;
} {
  return {
    manifest,
    apply(ctx: PluginContext): void {
      applyWithOptions(ctx, options);
    },
    getRuntime(ctx: PluginContext): QqPluginRuntime | undefined {
      return getQqRuntime(ctx);
    }
  };
}

export function apply(ctx: PluginContext): void {
  applyWithOptions(ctx);
}
