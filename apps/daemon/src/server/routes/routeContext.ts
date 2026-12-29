import * as NodeBuffer from "node:buffer";
import * as NodeHttp from "node:http";
import type { CordisPluginHost } from "@prismux/cordis-kernel";
import { type SqliteMemoryStore } from "@prismux/memory-core";
import {
  type CallerScope,
  type PluginQqGroupMessageMeta,
  type PluginQqNativeActionRequest,
  type PluginQqNativeActionResult,
  type PluginQqPrivateMessageMeta,
  type QqGroupComplianceSnapshot,
} from "@prismux/protocol";
import { WebSocket } from "ws";
import type { AppearanceConfigStore } from "../../appearance/AppearanceConfigStore.js";
import type { ChiefMemoryDreamEngine } from "../../chief/ChiefMemoryDreamEngine.js";
import type { ChiefSessionManager } from "../../chief/ChiefSessionManager.js";
import type { ChiefThreadManager } from "../../chief/ChiefThreadManager.js";
import type { ChiefSecretaryResponder } from "../../chief/ChiefSecretaryResponder.js";
import type { ChiefIngressDispatcher } from "../../chief/ChiefIngressDispatcher.js";
import type { CoreChiefBridgeClient } from "../../chief/CoreChiefBridgeClient.js";
import type { QqGroupPolicyStore } from "../../chief/QqGroupPolicyStore.js";
import type { HandoffEngine } from "../../handoff/HandoffEngine.js";
import type { LifecycleHookBus } from "../../hooks/LifecycleHookBus.js";
import { MemoryHttpService } from "../../memory/MemoryHttpHandlers.js";
import type { PersistentPtyPool } from "../../pty/PersistentPtyPool.js";
import type { CliUpdateService } from "../../system/CliUpdateService.js";
import type { OfficialQuotaService } from "../../system/OfficialQuotaService.js";
import { type PortScannerService } from "../../system/PortScannerService.js";
import { PortConflictResolver } from "../../system/PortConflictResolver.js";
import { type ResourceMonitorService } from "../../system/ResourceMonitorService.js";
import type { ServiceDiagnosticsService } from "../../system/ServiceDiagnosticsService.js";
import type { StorageQuotaService } from "../../system/StorageQuotaService.js";
import { SystemFontService } from "../../system/SystemFontService.js";
import type { CoreRpcClient } from "../../core/CoreRpcClient.js";
import type { CoreServerSupervisor } from "../../core/CoreServerSupervisor.js";
import type { PrismuxProviderProbeService } from "../../system/PrismuxProviderProbeService.js";
import type { AppUpdater } from "../../updater/AppUpdater.js";
import { type WallpaperMediaService } from "../../wallpapers/WallpaperMediaService.js";
import { CliUpdateRouteService } from "../CliUpdateRoutes.js";
import { type DaemonBusinessService } from "../DaemonBusinessRoutes.js";
import { AgentAuxService } from "../../agentAux/AgentAuxService.js";
import type { OvernightRouteService } from "../OvernightRoutes.js";
import type { PairingManager } from "../PairingManager.js";
import { isAllowedCorsOrigin } from "../CorsOrigin.js";
import type { DesktopIpcDispatchHub } from "../../dispatch/DesktopIpcDispatchHub.js";
import type { SubscriptionWaiverStore } from "../../security/AntigravityPolicyStore.js";

const { Buffer } = NodeBuffer;

type IncomingMessage = NodeHttp.IncomingMessage;

type ServerResponse = NodeHttp.ServerResponse;

export const MAX_JSON_BODY_BYTES = 1024 * 1024;
export const MAX_IMPORT_JSON_BODY_BYTES = 34 * 1024 * 1024;
export const DEFAULT_PAIRING_RATE_LIMIT_MAX_REQUESTS = 10;
export const DEFAULT_PAIRING_RATE_LIMIT_WINDOW_MS = 60_000;

export interface DaemonRpcServerOptions {
  host?: string;
  port?: number;
  headless: boolean;
  version?: string;
  machineId?: string;
  ptyPool: PersistentPtyPool;
  chiefManager: ChiefThreadManager;
  chiefSessionManager?: ChiefSessionManager;
  chiefDreamEngine?: ChiefMemoryDreamEngine;
  chiefResponder?: ChiefSecretaryResponder;
  coreChiefBridge?: CoreChiefBridgeClient;
  chiefIngress?: ChiefIngressDispatcher;
  qqGroupPolicyStore?: QqGroupPolicyStore;
  onSendQqPrivateMessage?: (
    userId: string,
    text: string,
    meta?: PluginQqPrivateMessageMeta,
  ) => Promise<{ readonly ok: boolean; readonly error?: string }>;
  onSendQqGroupMessage?: (
    groupId: string,
    text: string,
    meta?: PluginQqGroupMessageMeta,
  ) => Promise<{ readonly ok: boolean; readonly error?: string }>;
  onExecuteQqNativeAction?: (
    request: PluginQqNativeActionRequest,
  ) => Promise<PluginQqNativeActionResult>;
  onSendQqGroupAnnouncement?: (
    groupId: string,
    text: string,
    options?: { readonly title?: string; readonly preferQqNotice?: boolean },
  ) => Promise<{
    readonly ok: boolean;
    readonly mode?: "qq_notice" | "group_broadcast" | "local_only";
    readonly noticeId?: string;
    readonly error?: string;
  }>;
  getQqChannelStatus?: () => {
    readonly connected: boolean;
    readonly ownerQqId?: string;
    readonly authorizedGroupCount: number;
    readonly authorizedGroups?: readonly string[];
  };
  getQqGroupCompliance?: () => QqGroupComplianceSnapshot;
  onChiefEnabledChanged?: (enabled: boolean) => void;
  pairingManager: PairingManager;
  pluginHost?: CordisPluginHost;
  onTogglePlugin?: (
    pluginId: string,
    enabled: boolean,
  ) => Promise<{ pluginId: string; enabled: boolean }>;
  appUpdater?: AppUpdater;
  memoryStore?: SqliteMemoryStore;
  memoryHttpService?: MemoryHttpService;
  handoffEngine?: HandoffEngine;
  hookBus?: LifecycleHookBus;
  coreSupervisor?: CoreServerSupervisor;
  coreRpcClient?: CoreRpcClient;
  /** @deprecated Use coreSupervisor */
  t3Supervisor?: CoreServerSupervisor;
  /** @deprecated Use coreRpcClient */
  t3RpcClient?: CoreRpcClient;
  wallpaperService?: WallpaperMediaService;
  fontService?: SystemFontService;
  appearanceStore?: AppearanceConfigStore;
  businessService?: DaemonBusinessService;
  overnightService?: OvernightRouteService;
  diagnosticsService?: ServiceDiagnosticsService;
  providerProbeService?: PrismuxProviderProbeService;
  cliUpdateService?: CliUpdateService;
  quotaService?: OfficialQuotaService;
  portScannerService?: PortScannerService;
  portConflictResolver?: PortConflictResolver;
  resourceMonitorService?: ResourceMonitorService;
  storageQuotaService?: StorageQuotaService;
  agentAuxService?: AgentAuxService;
  subscriptionWaiverStore?: SubscriptionWaiverStore;
  /** @deprecated Use subscriptionWaiverStore */
  antigravityPolicyStore?: SubscriptionWaiverStore;
  dispatchHub?: DesktopIpcDispatchHub;
  startedAt?: number;
  pairingRateLimitMaxRequests?: number;
  pairingRateLimitWindowMs?: number;
  onRequestShutdown?: (reason?: string) => void | Promise<void>;
  onUpdateCoreToken?: (coreToken: string) => void | Promise<void>;
}

export class RpcDispatchError extends Error {
  readonly code: string;
  readonly httpStatus: number;

  constructor(code: string, message: string, httpStatus = 400) {
    super(message);
    this.name = "RpcDispatchError";
    this.code = code;
    this.httpStatus = httpStatus;
  }
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function rawDataToString(data: WebSocket.RawData): string {
  if (typeof data === "string") {
    return data;
  }
  if (Buffer.isBuffer(data)) {
    return data.toString("utf8");
  }
  if (Array.isArray(data)) {
    return Buffer.concat(data).toString("utf8");
  }
  return Buffer.from(data).toString("utf8");
}

export function extractBearerToken(req: IncomingMessage): string | null {
  const authHeader = req.headers.authorization;
  if (typeof authHeader !== "string") {
    return null;
  }
  const match = /^Bearer\s+(.+)$/i.exec(authHeader.trim());
  const token = match?.[1]?.trim();
  return token !== undefined && token.length > 0 ? token : null;
}

export const WEB_WALLPAPER_AUTH_COOKIE = "prismux_wp_token";
export const SCENE_WALLPAPER_AUTH_COOKIE = "prismux_scene_token";
export const WEB_TOKEN_ROUTE_PREFIX = "/v1/wallpapers/web-t/";
export const SCENE_TOKEN_ROUTE_PREFIX = "/v1/wallpapers/scene-t/";

interface ParsedWebTokenRoute {
  token: string;
  rawId: string;
  relPath: string;
}

export function parsePrefixedTokenRoutePath(
  pathname: string,
  prefix: string,
): ParsedWebTokenRoute | null {
  if (!pathname.startsWith(prefix)) {
    return null;
  }
  const rest = pathname.slice(prefix.length);
  const tokenSlash = rest.indexOf("/");
  if (tokenSlash <= 0) {
    return null;
  }
  const rawToken = rest.slice(0, tokenSlash);
  let token: string;
  try {
    token = decodeURIComponent(rawToken).trim();
  } catch {
    return null;
  }
  if (token.length === 0) {
    return null;
  }
  const afterToken = rest.slice(tokenSlash + 1);
  const idSlash = afterToken.indexOf("/");
  const rawId = idSlash >= 0 ? afterToken.slice(0, idSlash) : afterToken;
  const relPath = idSlash >= 0 ? afterToken.slice(idSlash + 1) : "";
  return { token, rawId, relPath };
}

export function parseWebTokenRoutePath(pathname: string): ParsedWebTokenRoute | null {
  return parsePrefixedTokenRoutePath(pathname, WEB_TOKEN_ROUTE_PREFIX);
}

export function parseSceneTokenRoutePath(pathname: string): ParsedWebTokenRoute | null {
  return parsePrefixedTokenRoutePath(pathname, SCENE_TOKEN_ROUTE_PREFIX);
}

export function isLoopbackSameHostReferer(req: IncomingMessage, refererUrl: URL): boolean {
  if (refererUrl.protocol !== "http:" && refererUrl.protocol !== "https:") {
    return false;
  }
  const host = refererUrl.hostname.toLowerCase();
  if (host !== "127.0.0.1" && host !== "localhost" && host !== "[::1]" && host !== "::1") {
    return false;
  }
  const reqHost = typeof req.headers.host === "string" ? req.headers.host.trim().toLowerCase() : "";
  return reqHost.length > 0 && refererUrl.host.toLowerCase() === reqHost;
}

export function extractPrefixedRefererQueryToken(
  req: IncomingMessage,
  requestUrl: URL,
  routePrefix: string,
): string | null {
  if (!requestUrl.pathname.startsWith(routePrefix)) {
    return null;
  }
  const rawReferer = req.headers.referer;
  if (typeof rawReferer !== "string" || rawReferer.trim().length === 0) {
    return null;
  }
  let refUrl: URL;
  try {
    refUrl = new URL(rawReferer);
  } catch {
    return null;
  }
  if (!isLoopbackSameHostReferer(req, refUrl)) {
    return null;
  }
  const suffix = requestUrl.pathname.slice(routePrefix.length);
  const slashIdx = suffix.indexOf("/");
  const rawId = slashIdx >= 0 ? suffix.slice(0, slashIdx) : suffix;
  if (rawId.length === 0) {
    return null;
  }
  const expectedPrefix = `${routePrefix}${rawId}`;
  if (refUrl.pathname !== expectedPrefix && !refUrl.pathname.startsWith(`${expectedPrefix}/`)) {
    return null;
  }
  const refToken = refUrl.searchParams.get("token")?.trim();
  return refToken && refToken.length > 0 ? refToken : null;
}

export function extractWebRefererQueryToken(req: IncomingMessage, requestUrl: URL): string | null {
  return extractPrefixedRefererQueryToken(req, requestUrl, "/v1/wallpapers/web/");
}

export function extractSceneRefererQueryToken(
  req: IncomingMessage,
  requestUrl: URL,
): string | null {
  return extractPrefixedRefererQueryToken(req, requestUrl, "/v1/wallpapers/scene/");
}

export function extractWebTokenRefererWallpaperId(
  req: IncomingMessage,
  expectedToken: string,
): string | null {
  const rawReferer = req.headers.referer;
  if (typeof rawReferer !== "string" || rawReferer.trim().length === 0) {
    return null;
  }
  let refUrl: URL;
  try {
    refUrl = new URL(rawReferer);
  } catch {
    return null;
  }
  if (!isLoopbackSameHostReferer(req, refUrl)) {
    return null;
  }
  const parsed = parseWebTokenRoutePath(refUrl.pathname);
  if (!parsed || parsed.token !== expectedToken || parsed.rawId.length === 0) {
    return null;
  }
  return parsed.rawId;
}

export function extractCookieValue(req: IncomingMessage, cookieName: string): string | null {
  const rawCookie = req.headers.cookie;
  if (typeof rawCookie !== "string" || rawCookie.length === 0) {
    return null;
  }
  const pairs = rawCookie.split(";");
  for (const pair of pairs) {
    const eqIdx = pair.indexOf("=");
    if (eqIdx <= 0) continue;
    const key = pair.slice(0, eqIdx).trim();
    if (key !== cookieName) continue;
    const rawVal = pair.slice(eqIdx + 1).trim();
    if (rawVal.length === 0) return null;
    try {
      const decoded = decodeURIComponent(rawVal).trim();
      return decoded.length > 0 ? decoded : null;
    } catch {
      return rawVal;
    }
  }
  return null;
}

export function extractRequestToken(
  req: IncomingMessage,
  requestUrl: URL,
  allowQueryToken: boolean,
): string | null {
  const bearer = extractBearerToken(req);
  if (bearer !== null) {
    return bearer;
  }
  const customHeader = req.headers["x-prismux-token"];
  if (typeof customHeader === "string" && customHeader.trim().length > 0) {
    return customHeader.trim();
  }
  if (allowQueryToken) {
    const webPathParsed = parseWebTokenRoutePath(requestUrl.pathname);
    if (webPathParsed !== null) {
      return webPathParsed.token;
    }
    const scenePathParsed = parseSceneTokenRoutePath(requestUrl.pathname);
    if (scenePathParsed !== null) {
      return scenePathParsed.token;
    }
    const queryToken = requestUrl.searchParams.get("token")?.trim();
    if (queryToken !== undefined && queryToken.length > 0) {
      return queryToken;
    }
    if (requestUrl.pathname.startsWith("/v1/wallpapers/web/")) {
      const cookieToken = extractCookieValue(req, WEB_WALLPAPER_AUTH_COOKIE);
      if (cookieToken !== null) {
        return cookieToken;
      }
      const refererToken = extractWebRefererQueryToken(req, requestUrl);
      if (refererToken !== null) {
        return refererToken;
      }
    }
    if (requestUrl.pathname.startsWith("/v1/wallpapers/scene/")) {
      const cookieToken = extractCookieValue(req, SCENE_WALLPAPER_AUTH_COOKIE);
      if (cookieToken !== null) {
        return cookieToken;
      }
      const refererToken = extractSceneRefererQueryToken(req, requestUrl);
      if (refererToken !== null) {
        return refererToken;
      }
    }
  }
  return null;
}

export async function readJsonBody(
  req: IncomingMessage,
  maxBytes: number = MAX_JSON_BODY_BYTES,
): Promise<unknown> {
  const chunks: Buffer[] = [];
  let totalBytes = 0;

  for await (const chunk of req) {
    const buf = typeof chunk === "string" ? Buffer.from(chunk, "utf8") : (chunk as Buffer);
    totalBytes += buf.length;
    if (totalBytes > maxBytes) {
      throw new RpcDispatchError(
        "payload_too_large",
        `Request body exceeded ${maxBytes} bytes.`,
        413,
      );
    }
    chunks.push(buf);
  }

  const rawText = Buffer.concat(chunks).toString("utf8").trim();
  if (rawText.length === 0) {
    return {};
  }
  try {
    return JSON.parse(rawText) as unknown;
  } catch {
    throw new RpcDispatchError("invalid_json", "Request body must be valid JSON.");
  }
}

export function applyCorsHeaders(req: IncomingMessage, res: ServerResponse): void {
  const rawOrigin = req.headers.origin;
  if (typeof rawOrigin === "string") {
    const trimmed = rawOrigin.trim();
    if (isAllowedCorsOrigin(trimmed)) {
      res.setHeader("access-control-allow-origin", trimmed);
      res.setHeader("vary", "Origin");
      res.setHeader("access-control-allow-methods", "GET, HEAD, POST, PUT, DELETE, OPTIONS");
      res.setHeader(
        "access-control-allow-headers",
        "Content-Type, Authorization, Range, X-Prismux-Token, Cache-Control, Last-Event-ID, Pragma, Accept",
      );
      res.setHeader(
        "access-control-expose-headers",
        "Content-Range, Accept-Ranges, Content-Length, ETag, Content-Type",
      );
      res.setHeader("access-control-max-age", "600");
    }
  }
}

export function writeJsonResponse(res: ServerResponse, statusCode: number, payload: unknown): void {
  const body = `${JSON.stringify(payload)}\n`;
  res.writeHead(statusCode, {
    "content-type": "application/json; charset=utf-8",
    "content-length": String(Buffer.byteLength(body, "utf8")),
  });
  res.end(body);
}

export function requireStringParam(params: Record<string, unknown>, key: string): string {
  const value = params[key];
  if (typeof value !== "string" || value.length === 0) {
    throw new RpcDispatchError("invalid_params", `Parameter "${key}" must be a non-empty string.`);
  }
  return value;
}

export function optionalStringParam(
  params: Record<string, unknown>,
  key: string,
): string | undefined {
  const value = params[key];
  if (value === undefined) {
    return undefined;
  }
  if (typeof value !== "string") {
    throw new RpcDispatchError("invalid_params", `Parameter "${key}" must be a string.`);
  }
  return value;
}

export function requireBooleanParam(params: Record<string, unknown>, key: string): boolean {
  const value = params[key];
  if (typeof value !== "boolean") {
    throw new RpcDispatchError("invalid_params", `Parameter "${key}" must be a boolean.`);
  }
  return value;
}

export function requirePositiveIntParam(params: Record<string, unknown>, key: string): number {
  const value = params[key];
  if (typeof value !== "number" || !Number.isFinite(value) || value < 1) {
    throw new RpcDispatchError("invalid_params", `Parameter "${key}" must be a positive number.`);
  }
  return Math.floor(value);
}

export function parseOptionalEmbedding(raw: unknown): number[] | undefined {
  if (raw === undefined) {
    return undefined;
  }
  if (!Array.isArray(raw) || raw.some((v) => typeof v !== "number" || !Number.isFinite(v))) {
    throw new RpcDispatchError(
      "invalid_params",
      'Parameter "embedding" must be an array of finite numbers.',
    );
  }
  return raw as number[];
}

export function parseOptionalStringArray(raw: unknown, key: string): string[] | undefined {
  if (raw === undefined) {
    return undefined;
  }
  if (!Array.isArray(raw) || raw.some((v) => typeof v !== "string")) {
    throw new RpcDispatchError("invalid_params", `Parameter "${key}" must be an array of strings.`);
  }
  return raw as string[];
}

export interface RouteContext {
  activeSseCleanups: Set<() => void>;
  readonly agentAuxService: AgentAuxService;
  readonly appearanceStore: AppearanceConfigStore | undefined;
  boundPort: number | undefined;
  readonly businessService: DaemonBusinessService | undefined;
  readonly chiefDreamEngine: ChiefMemoryDreamEngine | undefined;
  readonly chiefIngress: ChiefIngressDispatcher | undefined;
  readonly chiefManager: ChiefThreadManager;
  readonly chiefResponder: ChiefSecretaryResponder | undefined;
  readonly chiefSessionManager: ChiefSessionManager | undefined;
  readonly cliUpdateRouteService: CliUpdateRouteService | undefined;
  readonly coreChiefBridge: CoreChiefBridgeClient | undefined;
  readonly diagnosticsService: ServiceDiagnosticsService | undefined;
  readonly dispatchHub: DesktopIpcDispatchHub | undefined;
  readonly fontService: SystemFontService;
  readonly getQqChannelStatus: DaemonRpcServerOptions["getQqChannelStatus"];
  readonly getQqGroupCompliance: DaemonRpcServerOptions["getQqGroupCompliance"];
  lastWebWallpaperIdByToken: Map<string, string>;
  readonly machineId: string;
  readonly memoryHttpService: MemoryHttpService | undefined;
  readonly memoryStore: SqliteMemoryStore | undefined;
  readonly onChiefEnabledChanged: DaemonRpcServerOptions["onChiefEnabledChanged"];
  readonly onExecuteQqNativeAction: DaemonRpcServerOptions["onExecuteQqNativeAction"];
  readonly onSendQqGroupAnnouncement: DaemonRpcServerOptions["onSendQqGroupAnnouncement"];
  readonly onSendQqGroupMessage: DaemonRpcServerOptions["onSendQqGroupMessage"];
  readonly onSendQqPrivateMessage: DaemonRpcServerOptions["onSendQqPrivateMessage"];
  readonly overnightService: OvernightRouteService | undefined;
  readonly pairingManager: PairingManager;
  readonly pluginHost: CordisPluginHost | undefined;
  readonly portScannerService: PortScannerService | undefined;
  readonly providerProbeService: PrismuxProviderProbeService | undefined;
  readonly qqGroupPolicyStore: QqGroupPolicyStore | undefined;
  readonly quotaService: OfficialQuotaService | undefined;
  readonly resourceMonitorService: ResourceMonitorService | undefined;
  readonly storageQuotaService: StorageQuotaService | undefined;
  readonly subscriptionWaiverStore: SubscriptionWaiverStore | undefined;
  readonly wallpaperService: WallpaperMediaService | undefined;

  authenticateHttpRequest(
    req: IncomingMessage,
    res: ServerResponse,
    url?: URL,
    allowQueryToken?: boolean,
  ): CallerScope | null;
  getHttpUrl(): string;
  executeUpdaterSetPolicy(params: unknown): Promise<unknown>;
}
export type RouteHandler = (
  ctx: RouteContext,
  req: IncomingMessage,
  res: ServerResponse,
  method: string,
  requestUrl: URL,
) => Promise<boolean>;
