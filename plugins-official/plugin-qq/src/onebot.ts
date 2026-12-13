import { createHash, randomBytes } from "node:crypto";
import * as http from "node:http";
import * as net from "node:net";
import type { PluginCredentialsHandle } from "@prismux/protocol";

export const DEFAULT_ONEBOT_PORTS = [3001, 3002, 5700, 6700, 8080, 8081] as const;
export const ONEBOT_ACCESS_TOKEN_CREDENTIAL_KEY = "onebot_access_token" as const;

export type OneBotImplementation = "neronet" | "napcat" | "snowluma" | "lagrange" | "generic";

export interface OneBotConnectionConfig {
  mode: "forward-ws" | "reverse-ws";
  wsUrl: string;
  ownerQqId: string;
  authorizedGroups: string[];
  implementation?: OneBotImplementation;
  botQqId?: string;
  accessToken?: string;
  reverseListenHost?: string;
  reverseListenPort?: number;
  reversePath?: string;
  reconnectIntervalMs?: number;
  heartbeatIntervalMs?: number;
}

export interface SanitizedOneBotConnectionConfig {
  mode: "forward-ws" | "reverse-ws";
  wsUrl: string;
  ownerQqId: string;
  authorizedGroups: string[];
  implementation?: OneBotImplementation;
  botQqId?: string;
  hasAccessToken: boolean;
  reverseListenHost?: string;
  reverseListenPort?: number;
  reversePath?: string;
  reconnectIntervalMs?: number;
  heartbeatIntervalMs?: number;
}

export interface OneBotConfigValidationResult {
  valid: boolean;
  errors: string[];
  warnings: string[];
  normalizedConfig?: OneBotConnectionConfig;
}

export interface OneBotPortProbeOptions {
  host?: string;
  ports?: readonly number[];
  timeoutMs?: number;
  concurrency?: number;
}

export interface OneBotPortProbeEntry {
  port: number;
  host: string;
  reachable: boolean;
  latencyMs: number;
  hintImplementation: OneBotImplementation | "unknown";
  suggestedWsUrl: string;
  error?: string;
}

export interface OneBotPortProbeResult {
  host: string;
  probedPorts: number[];
  openPorts: OneBotPortProbeEntry[];
  entries: OneBotPortProbeEntry[];
  elapsedMs: number;
}

export interface OneBotMessageSegment {
  type: string;
  data: Record<string, string>;
}

/**
 * Rich OneBot v11 forward message node segment (`type: "node"`) supporting both
 * `uin`/`name` (classic OneBot v11 / go-cqhttp / Lagrange) and `user_id`/`nickname`
 * (NapCat / NeroNet / OneBot 11 extensions) with nested segment arrays or plain strings.
 */
export interface OneBotForwardNodeSegment {
  type: "node";
  data: {
    user_id: string;
    uin?: string;
    nickname: string;
    name?: string;
    content: string | OneBotMessageSegment[];
  };
}

export interface OneBotInboundMessageEvent {
  post_type: "message" | "message_sent";
  message_type: "private" | "group";
  sub_type?: string;
  message_id?: number | string;
  self_id?: number | string;
  user_id: number | string;
  group_id?: number | string;
  message: string | OneBotMessageSegment[];
  raw_message?: string;
  time?: number;
  sender?: {
    user_id?: number | string;
    nickname?: string;
    card?: string;
    role?: string;
  };
}

export interface OneBotNoticePokeEvent {
  post_type: "notice";
  notice_type: "notify";
  sub_type: "poke";
  self_id?: number | string;
  user_id: number | string;
  target_id: number | string;
  group_id?: number | string;
  time?: number;
}

export interface OneBotActionPayload<
  TAction extends string = string,
  TParams extends Record<string, unknown> = Record<string, unknown>,
> {
  action: TAction;
  params: TParams;
  echo?: string;
}

export interface OneBotActionResponse<TData = unknown> {
  status: "ok" | "async" | "failed" | string;
  retcode: number;
  data?: TData;
  message?: string;
  wording?: string;
  echo?: string;
}

export interface OneBotAdapterPreset {
  implementation: OneBotImplementation;
  mode: "forward-ws" | "reverse-ws";
  defaultPort: number;
  wsUrl: string;
  reversePath: string;
  authHeaderFormat: "bearer" | "query_or_bearer";
  notes: string;
}

function inferPortImplementation(port: number): OneBotImplementation | "unknown" {
  if (port === 3001 || port === 3002) {
    return "napcat";
  }
  if (port === 8080 || port === 8081) {
    return "lagrange";
  }
  if (port === 5700 || port === 6700) {
    return "generic";
  }
  return "unknown";
}

function isValidPort(port: unknown): port is number {
  return typeof port === "number" && Number.isInteger(port) && port >= 1 && port <= 65535;
}

function isSafeIdToken(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0 && !/[\s\0/\\]/.test(value);
}

/**
 * Validates that `ownerQqId` is a single explicit numeric QQ UIN (5–13 digits, no wildcards,
 * no comma-separated lists, no empty/unconfigured placeholder) so private Chief Secretary
 * sessions strictly lock to one owner account under Antigravity Section 6(c).
 */
export function isValidOwnerQqId(value: unknown): value is string {
  if (typeof value !== "string") {
    return false;
  }
  const trimmed = value.trim();
  return /^[1-9]\d{4,12}$/.test(trimmed);
}

export function buildOneBotAuthHeaders(
  accessToken?: string,
  botQqId?: string,
): Record<string, string> {
  const headers: Record<string, string> = {};
  if (typeof accessToken === "string" && accessToken.length > 0) {
    headers["Authorization"] = `Bearer ${accessToken}`;
  }
  if (typeof botQqId === "string" && botQqId.trim().length > 0) {
    headers["X-Self-ID"] = botQqId.trim();
  }
  return headers;
}

export function buildOneBotAdapterPreset(
  implementation: OneBotImplementation,
  mode: "forward-ws" | "reverse-ws",
  options?: { host?: string; port?: number; reversePath?: string },
): OneBotAdapterPreset {
  const host = options?.host?.trim() || "127.0.0.1";
  const reversePath = options?.reversePath?.trim() || "/onebot/v11/ws";

  if (implementation === "neronet") {
    const defaultPort = mode === "forward-ws" ? 3001 : 8080;
    const port = options?.port ?? defaultPort;
    return {
      implementation,
      mode,
      defaultPort,
      wsUrl: mode === "forward-ws" ? `ws://${host}:${port}` : `ws://${host}:${port}${reversePath}`,
      reversePath,
      authHeaderFormat: "bearer",
      notes: "NeroNet OneBot v11 WebSocket adapter preset",
    };
  }

  if (implementation === "napcat") {
    const defaultPort = mode === "forward-ws" ? 3001 : 8080;
    const port = options?.port ?? defaultPort;
    return {
      implementation,
      mode,
      defaultPort,
      wsUrl: mode === "forward-ws" ? `ws://${host}:${port}` : `ws://${host}:${port}${reversePath}`,
      reversePath,
      authHeaderFormat: "query_or_bearer",
      notes: "NapCatQQ OneBot v11 WebSocket adapter preset",
    };
  }

  if (implementation === "snowluma") {
    const defaultPort = mode === "forward-ws" ? 3001 : 8080;
    const port = options?.port ?? defaultPort;
    return {
      implementation,
      mode,
      defaultPort,
      wsUrl: mode === "forward-ws" ? `ws://${host}:${port}` : `ws://${host}:${port}${reversePath}`,
      reversePath,
      authHeaderFormat: "query_or_bearer",
      notes:
        "SnowLuma / NapCat-compatible OneBot v11 WebSocket adapter preset (WebUI default port 5099)",
    };
  }

  if (implementation === "lagrange") {
    const defaultPort = mode === "forward-ws" ? 8080 : 8081;
    const port = options?.port ?? defaultPort;
    return {
      implementation,
      mode,
      defaultPort,
      wsUrl: mode === "forward-ws" ? `ws://${host}:${port}` : `ws://${host}:${port}${reversePath}`,
      reversePath,
      authHeaderFormat: "bearer",
      notes: "Lagrange.Core OneBot v11 WebSocket adapter preset",
    };
  }

  const defaultPort = mode === "forward-ws" ? 5700 : 8080;
  const port = options?.port ?? defaultPort;
  return {
    implementation: "generic",
    mode,
    defaultPort,
    wsUrl: mode === "forward-ws" ? `ws://${host}:${port}` : `ws://${host}:${port}${reversePath}`,
    reversePath,
    authHeaderFormat: "query_or_bearer",
    notes: "Generic OneBot v11 WebSocket adapter preset",
  };
}

export function validateOneBotConnectionConfig(
  config: OneBotConnectionConfig,
): OneBotConfigValidationResult {
  const errors: string[] = [];
  const warnings: string[] = [];

  if (config.mode !== "forward-ws" && config.mode !== "reverse-ws") {
    errors.push(
      `Unsupported OneBot mode "${String(config.mode)}". Expected "forward-ws" or "reverse-ws".`,
    );
  }

  let parsedUrl: URL | null = null;
  if (typeof config.wsUrl !== "string" || config.wsUrl.trim().length === 0) {
    errors.push("wsUrl must be a non-empty WebSocket URL.");
  } else {
    try {
      parsedUrl = new URL(config.wsUrl.trim());
      if (parsedUrl.protocol !== "ws:" && parsedUrl.protocol !== "wss:") {
        errors.push(`wsUrl protocol must be ws: or wss:, got "${parsedUrl.protocol}".`);
      }
      if (!parsedUrl.hostname) {
        errors.push("wsUrl must include a valid hostname.");
      }
      if (parsedUrl.port.length > 0) {
        const parsedPort = Number(parsedUrl.port);
        if (!isValidPort(parsedPort)) {
          errors.push(`wsUrl port "${parsedUrl.port}" must be an integer between 1 and 65535.`);
        }
      }
    } catch {
      errors.push(`Invalid wsUrl "${config.wsUrl}".`);
    }
  }

  if (config.mode === "reverse-ws") {
    if (config.reverseListenPort !== undefined && !isValidPort(config.reverseListenPort)) {
      errors.push(
        `reverseListenPort must be an integer between 1 and 65535, got "${String(config.reverseListenPort)}".`,
      );
    }
    if (
      config.reversePath !== undefined &&
      (!config.reversePath.startsWith("/") || /\s/.test(config.reversePath))
    ) {
      errors.push(`reversePath must start with "/" and contain no whitespace.`);
    }
  }

  if (!isValidOwnerQqId(config.ownerQqId)) {
    errors.push(
      "ownerQqId must be a single numeric QQ UIN (5-13 digits, no wildcards or multiple IDs).",
    );
  }

  if (!Array.isArray(config.authorizedGroups)) {
    errors.push("authorizedGroups must be an array of group IDs.");
  } else {
    for (const groupId of config.authorizedGroups) {
      if (!isSafeIdToken(groupId)) {
        errors.push(`Invalid authorized groupId "${String(groupId)}".`);
      }
    }
  }

  if (config.botQqId !== undefined && !isSafeIdToken(config.botQqId)) {
    errors.push("botQqId, when provided, must be a non-empty ID without spaces.");
  }

  if (
    config.reconnectIntervalMs !== undefined &&
    (!Number.isFinite(config.reconnectIntervalMs) || config.reconnectIntervalMs < 100)
  ) {
    errors.push("reconnectIntervalMs must be >= 100ms.");
  }

  if (
    config.heartbeatIntervalMs !== undefined &&
    (!Number.isFinite(config.heartbeatIntervalMs) || config.heartbeatIntervalMs < 1000)
  ) {
    errors.push("heartbeatIntervalMs must be >= 1000ms.");
  }

  if (
    parsedUrl !== null &&
    (parsedUrl.protocol === "ws:" || parsedUrl.protocol === "wss:") &&
    parsedUrl.hostname !== "127.0.0.1" &&
    parsedUrl.hostname !== "localhost" &&
    parsedUrl.hostname !== "::1" &&
    !config.accessToken
  ) {
    warnings.push(
      "Remote OneBot endpoint configured without accessToken; consider enabling Bearer access_token.",
    );
  }

  if (config.implementation === "lagrange" && parsedUrl !== null) {
    if (config.mode === "reverse-ws" && parsedUrl.pathname === "/") {
      warnings.push(
        "Lagrange.Core reverse-ws usually connects to a dedicated path such as /onebot/v11/ws.",
      );
    }
  }

  if (errors.length > 0) {
    return { valid: false, errors, warnings };
  }

  const dedupedGroups = Array.from(
    new Set(config.authorizedGroups.map((groupId) => groupId.trim())),
  );

  const normalizedConfig: OneBotConnectionConfig = {
    mode: config.mode,
    wsUrl: config.wsUrl.trim(),
    ownerQqId: config.ownerQqId.trim(),
    authorizedGroups: dedupedGroups,
    implementation: config.implementation,
    botQqId: config.botQqId?.trim(),
    accessToken: config.accessToken,
    reverseListenHost: config.reverseListenHost?.trim(),
    reverseListenPort: config.reverseListenPort,
    reversePath: config.reversePath?.trim(),
    reconnectIntervalMs: config.reconnectIntervalMs,
    heartbeatIntervalMs: config.heartbeatIntervalMs,
  };

  return {
    valid: true,
    errors,
    warnings,
    normalizedConfig,
  };
}

export function sanitizeOneBotConfig(
  config: OneBotConnectionConfig,
): SanitizedOneBotConnectionConfig {
  return {
    mode: config.mode,
    wsUrl: config.wsUrl,
    ownerQqId: config.ownerQqId,
    authorizedGroups: [...config.authorizedGroups],
    implementation: config.implementation,
    botQqId: config.botQqId,
    hasAccessToken: typeof config.accessToken === "string" && config.accessToken.length > 0,
    reverseListenHost: config.reverseListenHost,
    reverseListenPort: config.reverseListenPort,
    reversePath: config.reversePath,
    reconnectIntervalMs: config.reconnectIntervalMs,
    heartbeatIntervalMs: config.heartbeatIntervalMs,
  };
}

export async function saveOneBotAccessToken(
  credentials: PluginCredentialsHandle,
  accessToken: string,
): Promise<void> {
  await credentials.set(ONEBOT_ACCESS_TOKEN_CREDENTIAL_KEY, accessToken);
}

export async function loadOneBotAccessToken(
  credentials: PluginCredentialsHandle,
): Promise<string | null> {
  return credentials.get(ONEBOT_ACCESS_TOKEN_CREDENTIAL_KEY);
}

export async function deleteOneBotAccessToken(credentials: PluginCredentialsHandle): Promise<void> {
  await credentials.delete(ONEBOT_ACCESS_TOKEN_CREDENTIAL_KEY);
}

function probeSingleTcpPort(
  host: string,
  port: number,
  timeoutMs: number,
): Promise<OneBotPortProbeEntry> {
  const startedAt = Date.now();
  const hintImplementation = inferPortImplementation(port);
  const suggestedWsUrl = `ws://${host}:${port}`;

  return new Promise((resolve) => {
    let settled = false;
    const socket = new net.Socket();
    let guardTimer: ReturnType<typeof setTimeout> | null = null;

    const cleanup = (): void => {
      if (guardTimer !== null) {
        clearTimeout(guardTimer);
        guardTimer = null;
      }
      socket.removeAllListeners();
      if (!socket.destroyed) {
        socket.destroy();
      }
    };

    const finish = (reachable: boolean, error?: string): void => {
      if (settled) {
        return;
      }
      settled = true;
      const latencyMs = Math.max(0, Date.now() - startedAt);
      cleanup();
      resolve({
        port,
        host,
        reachable,
        latencyMs,
        hintImplementation,
        suggestedWsUrl,
        error,
      });
    };

    socket.setTimeout(timeoutMs);

    guardTimer = setTimeout(() => {
      finish(false, "timeout");
    }, timeoutMs + 25);
    guardTimer.unref();

    socket.once("connect", () => {
      finish(true);
    });

    socket.once("timeout", () => {
      finish(false, "timeout");
    });

    socket.once("error", (err: NodeJS.ErrnoException) => {
      finish(false, err.code ?? err.message);
    });

    try {
      socket.connect({ host, port });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      finish(false, message);
    }
  });
}

/**
 * Probes local OneBot TCP ports with short timeouts and destroys every socket immediately
 * after probing so zero open handles or leaked sockets remain.
 */
export async function probeLocalOneBotPorts(
  options?: OneBotPortProbeOptions,
): Promise<OneBotPortProbeResult> {
  const startedAt = Date.now();
  const host = options?.host?.trim() || "127.0.0.1";
  const timeoutMs = Math.max(15, Math.floor(options?.timeoutMs ?? 250));
  const rawPorts = options?.ports ?? DEFAULT_ONEBOT_PORTS;

  const probedPorts: number[] = [];
  const seen = new Set<number>();
  for (const port of rawPorts) {
    if (!isValidPort(port)) {
      throw new RangeError(
        `Invalid OneBot probe port "${String(port)}". Expected integer 1..65535.`,
      );
    }
    if (!seen.has(port)) {
      seen.add(port);
      probedPorts.push(port);
    }
  }

  const concurrency = Math.max(
    1,
    Math.min(probedPorts.length || 1, Math.floor(options?.concurrency ?? 6)),
  );

  const entries: OneBotPortProbeEntry[] = new Array<OneBotPortProbeEntry>(probedPorts.length);
  let cursor = 0;

  const worker = async (): Promise<void> => {
    while (true) {
      const index = cursor;
      cursor += 1;
      const port = probedPorts[index];
      if (port === undefined) {
        return;
      }
      entries[index] = await probeSingleTcpPort(host, port, timeoutMs);
    }
  };

  await Promise.all(Array.from({ length: concurrency }, () => worker()));

  return {
    host,
    probedPorts,
    openPorts: entries.filter((entry) => entry.reachable),
    entries,
    elapsedMs: Math.max(0, Date.now() - startedAt),
  };
}

function unescapeCqValue(raw: string): string {
  return raw
    .replaceAll("&#44;", ",")
    .replaceAll("&#91;", "[")
    .replaceAll("&#93;", "]")
    .replaceAll("&amp;", "&");
}

function unescapeCqText(raw: string): string {
  return raw.replaceAll("&#91;", "[").replaceAll("&#93;", "]").replaceAll("&amp;", "&");
}

export function parseOneBotMessageSegments(
  message: string | readonly OneBotMessageSegment[],
): OneBotMessageSegment[] {
  if (Array.isArray(message)) {
    return message.map((segment) => ({
      type: String(segment.type),
      data: Object.fromEntries(Object.entries(segment.data ?? {}).map(([k, v]) => [k, String(v)])),
    }));
  }

  const raw = String(message);
  if (raw.length === 0) {
    return [];
  }

  const segments: OneBotMessageSegment[] = [];
  const cqPattern = /\[CQ:([a-zA-Z0-9_-]+)((?:,[^,\]]+=[^\]]*)*)\]/g;
  let lastIndex = 0;
  let match: RegExpExecArray | null = cqPattern.exec(raw);

  while (match !== null) {
    if (match.index > lastIndex) {
      const textPart = unescapeCqText(raw.slice(lastIndex, match.index));
      if (textPart.length > 0) {
        segments.push({ type: "text", data: { text: textPart } });
      }
    }

    const cqType = match[1] ?? "unknown";
    const paramsRaw = match[2] ?? "";
    const data: Record<string, string> = {};
    if (paramsRaw.length > 0) {
      const parts = paramsRaw.slice(1).split(",");
      for (const part of parts) {
        const eqIdx = part.indexOf("=");
        if (eqIdx > 0) {
          const key = part.slice(0, eqIdx).trim();
          const val = unescapeCqValue(part.slice(eqIdx + 1));
          data[key] = val;
        }
      }
    }
    segments.push({ type: cqType, data });
    lastIndex = match.index + match[0].length;
    match = cqPattern.exec(raw);
  }

  if (lastIndex < raw.length) {
    const trailing = unescapeCqText(raw.slice(lastIndex));
    if (trailing.length > 0) {
      segments.push({ type: "text", data: { text: trailing } });
    }
  }

  return segments;
}

export function extractPlainTextFromSegments(segments: readonly OneBotMessageSegment[]): string {
  return segments
    .filter((segment) => segment.type === "text")
    .map((segment) => segment.data["text"] ?? "")
    .join("")
    .trim();
}

export function detectBotMention(
  message: string | readonly OneBotMessageSegment[],
  botQqId?: string,
  botAliases: readonly string[] = [],
  options?: { readonly strictAtOnly?: boolean },
): boolean {
  const segments = parseOneBotMessageSegments(message);
  if (botQqId) {
    const matchedAt = segments.some(
      (segment) => segment.type === "at" && segment.data["qq"] === botQqId,
    );
    if (matchedAt) {
      return true;
    }
  }

  if (botAliases.length > 0) {
    const strictAtOnly = options?.strictAtOnly === true;
    const plain = extractPlainTextFromSegments(segments).toLowerCase();
    for (const alias of botAliases) {
      const trimmed = alias.trim().toLowerCase();
      if (trimmed.length === 0) continue;
      // In strict `at_only` mode, never trigger on bare words without an explicit `@` prefix.
      if (strictAtOnly && !trimmed.startsWith("@")) {
        continue;
      }
      if (plain.includes(trimmed)) {
        return true;
      }
    }
  }

  return false;
}

export function parseOneBotEvent(raw: unknown): OneBotInboundMessageEvent | null {
  if (typeof raw !== "object" || raw === null) {
    return null;
  }
  const obj = raw as Record<string, unknown>;
  if (obj["post_type"] !== "message" && obj["post_type"] !== "message_sent") {
    return null;
  }
  if (obj["message_type"] !== "private" && obj["message_type"] !== "group") {
    return null;
  }
  if (obj["user_id"] === undefined || obj["user_id"] === null) {
    return null;
  }
  if (obj["message"] === undefined && obj["raw_message"] === undefined) {
    return null;
  }

  const messageValue = obj["message"] !== undefined ? obj["message"] : String(obj["raw_message"]);
  const normalizedMessage: string | OneBotMessageSegment[] = Array.isArray(messageValue)
    ? parseOneBotMessageSegments(messageValue as OneBotMessageSegment[])
    : String(messageValue);

  return {
    post_type: obj["post_type"],
    message_type: obj["message_type"],
    sub_type: typeof obj["sub_type"] === "string" ? obj["sub_type"] : undefined,
    message_id:
      typeof obj["message_id"] === "string" || typeof obj["message_id"] === "number"
        ? obj["message_id"]
        : undefined,
    self_id:
      typeof obj["self_id"] === "string" || typeof obj["self_id"] === "number"
        ? obj["self_id"]
        : undefined,
    user_id: String(obj["user_id"]),
    group_id:
      obj["group_id"] !== undefined && obj["group_id"] !== null
        ? String(obj["group_id"])
        : undefined,
    message: normalizedMessage,
    raw_message: typeof obj["raw_message"] === "string" ? obj["raw_message"] : undefined,
    time: typeof obj["time"] === "number" ? obj["time"] : undefined,
    sender:
      typeof obj["sender"] === "object" && obj["sender"] !== null
        ? (obj["sender"] as OneBotInboundMessageEvent["sender"])
        : undefined,
  };
}

export function parseOneBotNoticeEvent(raw: unknown): OneBotNoticePokeEvent | null {
  if (typeof raw !== "object" || raw === null) {
    return null;
  }
  const obj = raw as Record<string, unknown>;
  if (
    obj["post_type"] !== "notice" ||
    obj["notice_type"] !== "notify" ||
    obj["sub_type"] !== "poke"
  ) {
    return null;
  }
  if (obj["user_id"] === undefined || obj["user_id"] === null) {
    return null;
  }
  if (obj["target_id"] === undefined || obj["target_id"] === null) {
    return null;
  }
  return {
    post_type: "notice",
    notice_type: "notify",
    sub_type: "poke",
    self_id:
      typeof obj["self_id"] === "string" || typeof obj["self_id"] === "number"
        ? obj["self_id"]
        : undefined,
    user_id: String(obj["user_id"]),
    target_id: String(obj["target_id"]),
    group_id:
      obj["group_id"] !== undefined && obj["group_id"] !== null
        ? String(obj["group_id"])
        : undefined,
    time: typeof obj["time"] === "number" ? obj["time"] : undefined,
  };
}

export function isOneBotActionUnsupportedError(
  res: OneBotActionResponse | undefined | null,
): boolean {
  if (!res) return false;
  if (res.retcode === 1404 || res.retcode === 404) {
    return true;
  }
  const text = `${res.message ?? ""} ${res.wording ?? ""}`.toLowerCase();
  return (
    text.includes("unsupported") ||
    text.includes("not supported") ||
    text.includes("not found") ||
    text.includes("neronet_action_disabled") ||
    text.includes("disabled") ||
    text.includes("unknown action")
  );
}

export function buildOneBotSendPrivateMsgAction(
  userId: string,
  message: string | OneBotMessageSegment[],
  echo?: string,
): OneBotActionPayload<
  "send_private_msg",
  { user_id: string; message: string | OneBotMessageSegment[] }
> {
  return {
    action: "send_private_msg",
    params: {
      user_id: userId,
      message,
    },
    echo,
  };
}

export function buildOneBotSendGroupMsgAction(
  groupId: string,
  message: string | OneBotMessageSegment[],
  echo?: string,
): OneBotActionPayload<
  "send_group_msg",
  { group_id: string; message: string | OneBotMessageSegment[] }
> {
  return {
    action: "send_group_msg",
    params: {
      group_id: groupId,
      message,
    },
    echo,
  };
}

export function buildOneBotUploadPrivateFileAction(
  userId: string,
  file: string,
  name: string,
  echo?: string,
): OneBotActionPayload<"upload_private_file", { user_id: string; file: string; name: string }> {
  return {
    action: "upload_private_file",
    params: {
      user_id: userId,
      file,
      name,
    },
    echo,
  };
}

export function buildOneBotUploadGroupFileAction(
  groupId: string,
  file: string,
  name: string,
  folder?: string,
  echo?: string,
): OneBotActionPayload<
  "upload_group_file",
  { group_id: string; file: string; name: string; folder?: string }
> {
  return {
    action: "upload_group_file",
    params: {
      group_id: groupId,
      file,
      name,
      ...(folder?.trim() ? { folder: folder.trim() } : {}),
    },
    echo,
  };
}

export function buildOneBotForwardNode(input: {
  readonly userId: string;
  readonly nickname: string;
  readonly content: string | OneBotMessageSegment[];
}): OneBotForwardNodeSegment {
  const uid = input.userId.trim() || "10000";
  const nick = input.nickname.trim() || "Prismux";
  return {
    type: "node",
    data: {
      user_id: uid,
      uin: uid,
      nickname: nick,
      name: nick,
      content: input.content,
    },
  };
}

export function buildOneBotSendGroupForwardMsgAction(
  groupId: string,
  messages: readonly OneBotForwardNodeSegment[],
  options?: { readonly source?: string; readonly prompt?: string; readonly summary?: string },
  echo?: string,
): OneBotActionPayload<
  "send_group_forward_msg",
  {
    group_id: string;
    messages: readonly OneBotForwardNodeSegment[];
    source?: string;
    prompt?: string;
    summary?: string;
  }
> {
  return {
    action: "send_group_forward_msg",
    params: {
      group_id: groupId,
      messages,
      ...(options?.source ? { source: options.source } : {}),
      ...(options?.prompt ? { prompt: options.prompt } : {}),
      ...(options?.summary ? { summary: options.summary } : {}),
    },
    echo,
  };
}

export function buildOneBotSendPrivateForwardMsgAction(
  userId: string,
  messages: readonly OneBotForwardNodeSegment[],
  options?: { readonly source?: string; readonly prompt?: string; readonly summary?: string },
  echo?: string,
): OneBotActionPayload<
  "send_private_forward_msg",
  {
    user_id: string;
    messages: readonly OneBotForwardNodeSegment[];
    source?: string;
    prompt?: string;
    summary?: string;
  }
> {
  return {
    action: "send_private_forward_msg",
    params: {
      user_id: userId,
      messages,
      ...(options?.source ? { source: options.source } : {}),
      ...(options?.prompt ? { prompt: options.prompt } : {}),
      ...(options?.summary ? { summary: options.summary } : {}),
    },
    echo,
  };
}

export function buildOneBotGetMsgAction(
  messageId: string | number,
  echo?: string,
): OneBotActionPayload<"get_msg", { message_id: string | number }> {
  return { action: "get_msg", params: { message_id: messageId }, echo };
}

export function buildOneBotGetForwardMsgAction(
  id: string,
  echo?: string,
): OneBotActionPayload<"get_forward_msg", { id: string; message_id: string }> {
  return { action: "get_forward_msg", params: { id, message_id: id }, echo };
}

export function buildOneBotDeleteMsgAction(
  messageId: string | number,
  echo?: string,
): OneBotActionPayload<"delete_msg", { message_id: string | number }> {
  return { action: "delete_msg", params: { message_id: messageId }, echo };
}

export function buildOneBotGetGroupMsgHistoryAction(
  groupId: string,
  count = 20,
  messageSeq?: string | number,
  echo?: string,
): OneBotActionPayload<
  "get_group_msg_history",
  { group_id: string; count: number; message_seq?: string | number }
> {
  return {
    action: "get_group_msg_history",
    params: {
      group_id: groupId,
      count: Math.max(1, Math.min(50, Math.floor(count))),
      ...(messageSeq !== undefined ? { message_seq: messageSeq } : {}),
    },
    echo,
  };
}

export function buildOneBotSetEssenceMsgAction(
  messageId: string | number,
  echo?: string,
): OneBotActionPayload<"set_essence_msg", { message_id: string | number }> {
  return { action: "set_essence_msg", params: { message_id: messageId }, echo };
}

export function buildOneBotDeleteEssenceMsgAction(
  messageId: string | number,
  echo?: string,
): OneBotActionPayload<"delete_essence_msg", { message_id: string | number }> {
  return { action: "delete_essence_msg", params: { message_id: messageId }, echo };
}

export function buildOneBotGetSupportedActionsAction(
  echo?: string,
): OneBotActionPayload<"get_supported_actions", Record<string, never>> {
  return { action: "get_supported_actions", params: {}, echo };
}

export function buildOneBotGetGroupListAction(
  echo?: string,
): OneBotActionPayload<"get_group_list", Record<string, never>> {
  return { action: "get_group_list", params: {}, echo };
}

export function buildOneBotGetGroupMemberInfoAction(
  groupId: string,
  userId: string,
  noCache = false,
  echo?: string,
): OneBotActionPayload<
  "get_group_member_info",
  { group_id: string; user_id: string; no_cache: boolean }
> {
  return {
    action: "get_group_member_info",
    params: { group_id: groupId, user_id: userId, no_cache: noCache },
    echo,
  };
}

export function buildOneBotGetGroupNoticeAction(
  groupId: string,
  echo?: string,
): OneBotActionPayload<"_get_group_notice", { group_id: string }> {
  return { action: "_get_group_notice", params: { group_id: groupId }, echo };
}

/**
 * Text-only group notice action (no image parameter) for full compatibility with NeroNet & NapCat.
 */
export function buildOneBotSendGroupNoticeAction(
  groupId: string,
  content: string,
  echo?: string,
): OneBotActionPayload<"_send_group_notice", { group_id: string; content: string }> {
  return {
    action: "_send_group_notice",
    params: { group_id: groupId, content },
    echo,
  };
}

export function buildOneBotDelGroupNoticeAction(
  groupId: string,
  noticeId: string,
  echo?: string,
): OneBotActionPayload<"_del_group_notice", { group_id: string; notice_id: string }> {
  return {
    action: "_del_group_notice",
    params: { group_id: groupId, notice_id: noticeId },
    echo,
  };
}

export function buildOneBotGetEssenceMsgListAction(
  groupId: string,
  echo?: string,
): OneBotActionPayload<"get_essence_msg_list", { group_id: string }> {
  return { action: "get_essence_msg_list", params: { group_id: groupId }, echo };
}

export function buildOneBotSetInputStatusAction(
  userId: string,
  eventType = 1,
  echo?: string,
): OneBotActionPayload<"set_input_status", { user_id: string; event_type: number }> {
  return { action: "set_input_status", params: { user_id: userId, event_type: eventType }, echo };
}

export function buildOneBotMarkPrivateMsgAsReadAction(
  userId: string,
  echo?: string,
): OneBotActionPayload<"mark_private_msg_as_read", { user_id: string }> {
  return { action: "mark_private_msg_as_read", params: { user_id: userId }, echo };
}

export function buildOneBotMarkGroupMsgAsReadAction(
  groupId: string,
  echo?: string,
): OneBotActionPayload<"mark_group_msg_as_read", { group_id: string }> {
  return { action: "mark_group_msg_as_read", params: { group_id: groupId }, echo };
}

export function buildOneBotMarkMsgAsReadAction(
  messageId: string | number,
  echo?: string,
): OneBotActionPayload<"mark_msg_as_read", { message_id: string | number }> {
  return { action: "mark_msg_as_read", params: { message_id: messageId }, echo };
}

export function buildOneBotSetGroupReactionAction(
  groupId: string,
  messageId: string | number,
  code: string,
  isAdd = true,
  echo?: string,
): OneBotActionPayload<
  "set_group_reaction",
  { group_id: string; message_id: string | number; code: string; is_add: boolean }
> {
  return {
    action: "set_group_reaction",
    params: { group_id: groupId, message_id: messageId, code, is_add: isAdd },
    echo,
  };
}

export function buildOneBotSetMsgEmojiLikeAction(
  messageId: string | number,
  emojiId: string,
  set = true,
  echo?: string,
): OneBotActionPayload<
  "set_msg_emoji_like",
  { message_id: string | number; emoji_id: string; set: boolean }
> {
  return {
    action: "set_msg_emoji_like",
    params: { message_id: messageId, emoji_id: emojiId, set },
    echo,
  };
}

export function buildOneBotFetchCustomFaceAction(
  count = 48,
  echo?: string,
): OneBotActionPayload<"fetch_custom_face", { count: number }> {
  return { action: "fetch_custom_face", params: { count }, echo };
}

export function buildOneBotSendCustomFaceAction(
  target: { groupId?: string; userId?: string; file: string },
  echo?: string,
): OneBotActionPayload<"send_custom_face", { group_id?: string; user_id?: string; file: string }> {
  return {
    action: "send_custom_face",
    params: {
      ...(target.groupId ? { group_id: target.groupId } : {}),
      ...(target.userId ? { user_id: target.userId } : {}),
      file: target.file,
    },
    echo,
  };
}

export function buildOneBotGroupPokeAction(
  groupId: string,
  userId: string,
  echo?: string,
): OneBotActionPayload<"group_poke", { group_id: string; user_id: string }> {
  return { action: "group_poke", params: { group_id: groupId, user_id: userId }, echo };
}

export function buildOneBotFriendPokeAction(
  userId: string,
  echo?: string,
): OneBotActionPayload<"friend_poke", { user_id: string }> {
  return { action: "friend_poke", params: { user_id: userId }, echo };
}

export function buildOneBotSetGroupBanAction(
  groupId: string,
  userId: string,
  durationSec: number,
  echo?: string,
): OneBotActionPayload<"set_group_ban", { group_id: string; user_id: string; duration: number }> {
  return {
    action: "set_group_ban",
    params: { group_id: groupId, user_id: userId, duration: Math.max(0, Math.floor(durationSec)) },
    echo,
  };
}

export function buildOneBotSetGroupWholeBanAction(
  groupId: string,
  enable: boolean,
  echo?: string,
): OneBotActionPayload<"set_group_whole_ban", { group_id: string; enable: boolean }> {
  return { action: "set_group_whole_ban", params: { group_id: groupId, enable }, echo };
}

export function buildOneBotSetGroupCardAction(
  groupId: string,
  userId: string,
  card: string,
  echo?: string,
): OneBotActionPayload<"set_group_card", { group_id: string; user_id: string; card: string }> {
  return { action: "set_group_card", params: { group_id: groupId, user_id: userId, card }, echo };
}

const WS_GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";

function encodeWsFrame(opcode: number, payload: Buffer, maskFrame: boolean): Buffer {
  const len = payload.length;
  let headerLength = 2;
  if (len >= 126 && len <= 65535) {
    headerLength += 2;
  } else if (len > 65535) {
    headerLength += 8;
  }
  if (maskFrame) {
    headerLength += 4;
  }

  const frame = Buffer.alloc(headerLength + len);
  frame[0] = 0x80 | (opcode & 0x0f);

  let offset = 2;
  const maskBit = maskFrame ? 0x80 : 0;
  if (len < 126) {
    frame[1] = maskBit | len;
  } else if (len <= 65535) {
    frame[1] = maskBit | 126;
    frame.writeUInt16BE(len, 2);
    offset = 4;
  } else {
    frame[1] = maskBit | 127;
    frame.writeBigUInt64BE(BigInt(len), 2);
    offset = 10;
  }

  if (maskFrame) {
    const maskKey = randomBytes(4);
    maskKey.copy(frame, offset);
    offset += 4;
    for (let i = 0; i < len; i += 1) {
      const byte = payload[i] ?? 0;
      const maskByte = maskKey[i % 4] ?? 0;
      frame[offset + i] = byte ^ maskByte;
    }
  } else {
    payload.copy(frame, offset);
  }

  return frame;
}

interface ParsedWsFrame {
  fin: boolean;
  opcode: number;
  payload: Buffer;
  bytesConsumed: number;
}

function tryDecodeWsFrame(buffer: Buffer): ParsedWsFrame | null {
  if (buffer.length < 2) {
    return null;
  }
  const firstByte = buffer[0] ?? 0;
  const secondByte = buffer[1] ?? 0;
  const fin = (firstByte & 0x80) !== 0;
  const opcode = firstByte & 0x0f;
  const masked = (secondByte & 0x80) !== 0;
  let payloadLen = secondByte & 0x7f;
  let offset = 2;

  if (payloadLen === 126) {
    if (buffer.length < offset + 2) {
      return null;
    }
    payloadLen = buffer.readUInt16BE(offset);
    offset += 2;
  } else if (payloadLen === 127) {
    if (buffer.length < offset + 8) {
      return null;
    }
    const bigLen = buffer.readBigUInt64BE(offset);
    if (bigLen > BigInt(16 * 1024 * 1024)) {
      throw new Error("WebSocket frame exceeds 16 MiB safety limit.");
    }
    payloadLen = Number(bigLen);
    offset += 8;
  }

  const maskLen = masked ? 4 : 0;
  if (buffer.length < offset + maskLen + payloadLen) {
    return null;
  }

  let payload: Buffer;
  if (masked) {
    const maskKey = buffer.subarray(offset, offset + 4);
    offset += 4;
    payload = Buffer.alloc(payloadLen);
    for (let i = 0; i < payloadLen; i += 1) {
      payload[i] = (buffer[offset + i] ?? 0) ^ (maskKey[i % 4] ?? 0);
    }
  } else {
    payload = Buffer.from(buffer.subarray(offset, offset + payloadLen));
  }

  return {
    fin,
    opcode,
    payload,
    bytesConsumed: offset + payloadLen,
  };
}

function computeWsAcceptKey(secKey: string): string {
  return createHash("sha1").update(`${secKey}${WS_GUID}`).digest("base64");
}

function attachWsFrameReader(
  socket: net.Socket,
  maskOutgoing: boolean,
  onText: (text: string) => void,
  onClose: () => void,
  onError: (err: Error) => void,
  onActivity?: () => void,
): { sendText: (text: string) => void; close: () => void } {
  let pending = Buffer.alloc(0);
  let fragmentedChunks: Buffer[] = [];
  let closed = false;

  const close = (): void => {
    if (closed) {
      return;
    }
    closed = true;
    if (!socket.destroyed) {
      try {
        socket.write(encodeWsFrame(0x08, Buffer.alloc(0), maskOutgoing));
      } catch {
        // Ignore write error on teardown.
      }
      socket.end();
      socket.destroy();
    }
    onClose();
  };

  socket.on("data", (chunk: Buffer) => {
    onActivity?.();
    pending = Buffer.concat([pending, chunk]);
    while (pending.length >= 2) {
      let frame: ParsedWsFrame | null = null;
      try {
        frame = tryDecodeWsFrame(pending);
      } catch (err) {
        onError(err instanceof Error ? err : new Error(String(err)));
        close();
        return;
      }
      if (frame === null) {
        break;
      }
      pending = pending.subarray(frame.bytesConsumed);

      if (frame.opcode === 0x08) {
        close();
        return;
      }
      if (frame.opcode === 0x09) {
        if (!socket.destroyed) {
          socket.write(encodeWsFrame(0x0a, frame.payload, maskOutgoing));
        }
        continue;
      }
      if (frame.opcode === 0x0a) {
        continue;
      }
      if (frame.opcode === 0x01 || frame.opcode === 0x00) {
        fragmentedChunks.push(frame.payload);
        if (frame.fin) {
          const full = Buffer.concat(fragmentedChunks).toString("utf8");
          fragmentedChunks = [];
          onText(full);
        }
      }
    }
  });

  socket.on("close", () => {
    if (closed) {
      return;
    }
    closed = true;
    onClose();
  });

  socket.on("error", (err) => {
    onError(err);
  });

  return {
    sendText: (text: string): void => {
      if (closed || socket.destroyed) {
        throw new Error("OneBot WebSocket is not open.");
      }
      socket.write(encodeWsFrame(0x01, Buffer.from(text, "utf8"), maskOutgoing));
    },
    close,
  };
}

export interface OneBotWsBridgeHandlers {
  onMessage?: (event: OneBotInboundMessageEvent) => void | Promise<void>;
  onNotice?: (event: OneBotNoticePokeEvent) => void | Promise<void>;
  onRawFrame?: (json: unknown) => void;
  onError?: (error: Error) => void;
  onOpen?: () => void;
  onClose?: () => void;
  /** When true on `forward-ws`, automatically reconnects with bounded backoff after unexpected drops. */
  autoReconnect?: boolean;
  /** Optional handshake timeout (ms) for `forward-ws` upgrades; defaults to 10_000ms. */
  handshakeTimeoutMs?: number;
}

interface PendingOneBotEcho {
  resolve: (res: OneBotActionResponse) => void;
  reject: (err: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

/**
 * Zero-dependency RFC 6455 WebSocket transport supporting both OneBot `forward-ws`
 * (client connecting to NapCatQQ/SnowLuma/Lagrange.Core/NeroNet) and `reverse-ws` (local HTTP upgrade server).
 */
export class OneBotWsBridge {
  private readonly config: OneBotConnectionConfig;
  private readonly handlers: OneBotWsBridgeHandlers;
  private server: http.Server | null = null;
  private activeSockets = new Set<net.Socket>();
  private activeClosers = new Set<() => void>();
  private sendFn: ((text: string) => void) | null = null;
  private connected = false;
  private closedManually = false;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private reconnectInFlight = false;
  private reconnectAttempt = 0;
  private heartbeatTimer: ReturnType<typeof setInterval> | null = null;
  private heartbeatProbeInFlight = false;
  private lastInboundActivityAt = 0;
  private activeHandshakeRequest: http.ClientRequest | null = null;
  private readonly pendingEchoes = new Map<string, PendingOneBotEcho>();
  private echoSeq = 0;

  constructor(config: OneBotConnectionConfig, handlers?: OneBotWsBridgeHandlers) {
    const validation = validateOneBotConnectionConfig(config);
    if (!validation.valid || validation.normalizedConfig === undefined) {
      throw new Error(`Invalid OneBot configuration: ${validation.errors.join("; ")}`);
    }
    this.config = validation.normalizedConfig;
    this.handlers = handlers ?? {};
  }

  isConnected(): boolean {
    return this.connected;
  }

  isReconnecting(): boolean {
    return (
      !this.closedManually &&
      !this.connected &&
      (this.reconnectTimer !== null || this.reconnectInFlight)
    );
  }

  getListeningPort(): number | null {
    if (this.server === null) {
      return null;
    }
    const addr = this.server.address();
    if (addr && typeof addr === "object") {
      return addr.port;
    }
    return null;
  }

  async connect(): Promise<void> {
    this.closedManually = false;
    this.clearReconnectTimer();
    if (this.config.mode === "forward-ws") {
      await this.connectForwardWs();
      return;
    }
    await this.startReverseWsServer();
  }

  private clearReconnectTimer(): void {
    if (this.reconnectTimer !== null) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
  }

  private clearHeartbeatTimer(): void {
    if (this.heartbeatTimer !== null) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
  }

  private startForwardHeartbeat(socket: net.Socket): void {
    this.clearHeartbeatTimer();
    const intervalMs = Math.max(5_000, this.config.heartbeatIntervalMs ?? 30_000);
    // Allow generous silence window (at least 90s by default, or 3x heartbeat interval for custom/test values)
    // and ALWAYS verify with an application-level `get_status` probe before resetting a healthy link,
    // because some OneBot backends (e.g. NeroNet) may not answer raw WS Ping frames while idle during long LLM turns.
    const probeAfterMs = intervalMs * 2;
    const staleThresholdMs = Math.max(intervalMs * 3 + 10_000, intervalMs >= 20_000 ? 95_000 : 0);
    this.lastInboundActivityAt = Date.now();
    this.heartbeatProbeInFlight = false;
    this.heartbeatTimer = setInterval(() => {
      if (this.closedManually || !this.connected || socket.destroyed) {
        this.clearHeartbeatTimer();
        return;
      }
      const idleMs = Date.now() - this.lastInboundActivityAt;
      if (idleMs > staleThresholdMs && !this.heartbeatProbeInFlight) {
        this.clearHeartbeatTimer();
        this.handlers.onError?.(
          new Error(
            `OneBot WebSocket heartbeat timed out after ${Math.round(staleThresholdMs / 1000)}s without peer response; resetting connection.`,
          ),
        );
        socket.destroy();
        return;
      }
      if (idleMs >= probeAfterMs && !this.heartbeatProbeInFlight) {
        this.heartbeatProbeInFlight = true;
        void this.callAction("get_status", {}, Math.min(6_000, Math.max(1_500, intervalMs)))
          .then(() => {
            this.lastInboundActivityAt = Date.now();
          })
          .catch(() => {
            // Peer did not answer app-level probe; next tick past `staleThresholdMs` will reset cleanly.
          })
          .finally(() => {
            this.heartbeatProbeInFlight = false;
          });
      }
      try {
        // RFC 6455 empty-payload Ping for maximum compatibility across OneBot implementations.
        socket.write(encodeWsFrame(0x09, Buffer.alloc(0), true));
      } catch {
        // Error handler on socket will drive reconnect.
      }
    }, intervalMs);
    if (typeof this.heartbeatTimer.unref === "function") {
      this.heartbeatTimer.unref();
    }
  }

  private scheduleForwardReconnect(): void {
    if (
      this.closedManually ||
      this.handlers.autoReconnect !== true ||
      this.config.mode !== "forward-ws" ||
      this.reconnectTimer !== null ||
      this.reconnectInFlight
    ) {
      return;
    }
    const baseDelay = Math.max(500, this.config.reconnectIntervalMs ?? 3_000);
    const delay = Math.min(15_000, baseDelay * Math.pow(1.5, Math.min(this.reconnectAttempt, 4)));
    this.reconnectAttempt += 1;
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      if (this.closedManually || this.connected) return;
      this.reconnectInFlight = true;
      void this.connectForwardWs()
        .catch((err) => {
          this.handlers.onError?.(err instanceof Error ? err : new Error(String(err)));
        })
        .finally(() => {
          this.reconnectInFlight = false;
          if (!this.closedManually && !this.connected) {
            this.scheduleForwardReconnect();
          }
        });
    }, Math.round(delay));
    if (typeof this.reconnectTimer.unref === "function") {
      this.reconnectTimer.unref();
    }
  }

  sendAction(action: OneBotActionPayload): void {
    if (!this.connected || this.sendFn === null) {
      throw new Error("OneBotWsBridge is not connected.");
    }
    this.sendFn(JSON.stringify(action));
  }

  /**
   * Sends a OneBot v11 action frame with a unique `echo` correlation ID and awaits
   * its structured response without blocking concurrent inbound message frames.
   */
  callAction<TData = unknown>(
    action: string,
    params: Record<string, unknown> = {},
    timeoutMs = 8_000,
  ): Promise<OneBotActionResponse<TData>> {
    if (!this.connected || this.sendFn === null) {
      return Promise.reject(new Error("OneBotWsBridge is not connected."));
    }
    this.echoSeq += 1;
    const echo = `pmx-echo-${Date.now()}-${this.echoSeq}`;
    const effectiveTimeout = Math.max(200, Math.floor(timeoutMs));

    return new Promise<OneBotActionResponse<TData>>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pendingEchoes.delete(echo);
        reject(new Error(`OneBot action "${action}" timed out after ${effectiveTimeout}ms.`));
      }, effectiveTimeout);
      if (typeof timer.unref === "function") {
        timer.unref();
      }
      this.pendingEchoes.set(echo, {
        resolve: (res) => resolve(res as OneBotActionResponse<TData>),
        reject,
        timer,
      });

      try {
        this.sendFn!(JSON.stringify({ action, params, echo }));
      } catch (err) {
        clearTimeout(timer);
        this.pendingEchoes.delete(echo);
        reject(err instanceof Error ? err : new Error(String(err)));
      }
    });
  }

  private rejectAllPendingEchoes(reason: string): void {
    for (const [echo, entry] of this.pendingEchoes.entries()) {
      clearTimeout(entry.timer);
      this.pendingEchoes.delete(echo);
      entry.reject(new Error(reason));
    }
  }

  private handleIncomingText(rawText: string): void {
    let parsed: unknown;
    try {
      parsed = JSON.parse(rawText);
    } catch {
      return;
    }
    this.handlers.onRawFrame?.(parsed);

    // 1. Resolve correlated `callAction` echo frames immediately.
    if (typeof parsed === "object" && parsed !== null) {
      const obj = parsed as Record<string, unknown>;
      const echo = typeof obj["echo"] === "string" ? obj["echo"] : undefined;
      if (echo && this.pendingEchoes.has(echo)) {
        const pending = this.pendingEchoes.get(echo)!;
        clearTimeout(pending.timer);
        this.pendingEchoes.delete(echo);
        pending.resolve({
          status: typeof obj["status"] === "string" ? obj["status"] : "ok",
          retcode: typeof obj["retcode"] === "number" ? obj["retcode"] : 0,
          data: obj["data"],
          message: typeof obj["message"] === "string" ? obj["message"] : undefined,
          wording: typeof obj["wording"] === "string" ? obj["wording"] : undefined,
          echo,
        });
        return;
      }
    }

    // 2. Dispatch notice poke events asynchronously.
    const notice = parseOneBotNoticeEvent(parsed);
    if (notice !== null) {
      void Promise.resolve(this.handlers.onNotice?.(notice)).catch((err) => {
        this.handlers.onError?.(err instanceof Error ? err : new Error(String(err)));
      });
      return;
    }

    // 3. Dispatch inbound message events while dropping self-loopback echoes.
    const event = parseOneBotEvent(parsed);
    if (event !== null) {
      if (
        event.post_type === "message_sent" ||
        (event.self_id !== undefined && String(event.user_id) === String(event.self_id))
      ) {
        return;
      }
      void Promise.resolve(this.handlers.onMessage?.(event)).catch((err) => {
        this.handlers.onError?.(err instanceof Error ? err : new Error(String(err)));
      });
    }
  }

  private connectForwardWs(): Promise<void> {
    const targetUrl = new URL(this.config.wsUrl);
    if (targetUrl.protocol !== "ws:") {
      return Promise.reject(
        new Error(
          `Native lightweight forward-ws bridge supports ws:// endpoints; got "${targetUrl.protocol}".`,
        ),
      );
    }

    const host = targetUrl.hostname;
    const port = targetUrl.port ? Number(targetUrl.port) : 80;
    const path = `${targetUrl.pathname || "/"}${targetUrl.search || ""}`;
    const secKey = randomBytes(16).toString("base64");
    const expectedAccept = computeWsAcceptKey(secKey);

    const handshakeTimeoutMs = Math.max(500, this.handlers.handshakeTimeoutMs ?? 10_000);

    return new Promise((resolve, reject) => {
      let handshakeDone = false;
      const headers = buildOneBotAuthHeaders(this.config.accessToken, this.config.botQqId);

      const req = http.request({
        hostname: host,
        port,
        path,
        method: "GET",
        // Never borrow pooled keep-alive sockets for WebSocket upgrades (prevents spurious `socket hang up`).
        agent: false,
        headers: {
          Connection: "Upgrade",
          Upgrade: "websocket",
          "Sec-WebSocket-Version": "13",
          "Sec-WebSocket-Key": secKey,
          ...headers,
        },
      });
      this.activeHandshakeRequest = req;

      const clearHandshakeTimer = () => {
        clearTimeout(handshakeTimer);
        if (this.activeHandshakeRequest === req) {
          this.activeHandshakeRequest = null;
        }
      };

      const failHandshake = (err: Error) => {
        if (handshakeDone) return;
        handshakeDone = true;
        clearHandshakeTimer();
        try {
          req.destroy();
        } catch {
          // ignore
        }
        reject(err);
      };

      const handshakeTimer = setTimeout(() => {
        failHandshake(
          new Error(
            `OneBot forward-ws handshake timed out after ${handshakeTimeoutMs}ms (${this.config.wsUrl}).`,
          ),
        );
      }, handshakeTimeoutMs);
      if (typeof handshakeTimer.unref === "function") {
        handshakeTimer.unref();
      }

      req.once("upgrade", (res, socket, head) => {
        if (handshakeDone || this.closedManually) {
          socket.destroy();
          return;
        }
        const accept = res.headers["sec-websocket-accept"];
        if (accept !== expectedAccept) {
          socket.destroy();
          failHandshake(new Error("Invalid Sec-WebSocket-Accept header from OneBot server."));
          return;
        }

        handshakeDone = true;
        clearHandshakeTimer();
        // Disable Node's default HTTP idle timeout on upgraded WebSocket sockets so long LLM turns never drop.
        socket.setTimeout(0);
        socket.setNoDelay(true);
        socket.setKeepAlive(true, 15_000);
        this.activeSockets.add(socket);
        this.connected = true;
        this.reconnectAttempt = 0;
        this.lastInboundActivityAt = Date.now();

        const wire = attachWsFrameReader(
          socket,
          true,
          (text) => this.handleIncomingText(text),
          () => {
            this.clearHeartbeatTimer();
            this.activeSockets.delete(socket);
            this.activeClosers.delete(wire.close);
            this.connected = false;
            this.sendFn = null;
            this.rejectAllPendingEchoes("OneBot WebSocket connection closed.");
            this.handlers.onClose?.();
            this.scheduleForwardReconnect();
          },
          (err) => {
            this.handlers.onError?.(err);
          },
          () => {
            this.lastInboundActivityAt = Date.now();
          },
        );

        this.sendFn = wire.sendText;
        this.activeClosers.add(wire.close);
        if (this.handlers.autoReconnect === true || this.config.heartbeatIntervalMs !== undefined) {
          this.startForwardHeartbeat(socket);
        }
        this.handlers.onOpen?.();

        if (head.length > 0) {
          socket.unshift(head);
        }
        resolve();
      });

      req.once("response", (res) => {
        res.resume();
        failHandshake(
          new Error(`OneBot forward-ws rejected upgrade with HTTP ${res.statusCode ?? 0}.`),
        );
      });

      req.once("error", (err) => {
        if (!handshakeDone) {
          failHandshake(err);
        } else {
          this.handlers.onError?.(err);
        }
      });

      req.once("close", () => {
        if (!handshakeDone) {
          failHandshake(
            new Error(
              `OneBot forward-ws connection closed before WebSocket upgrade completed (${this.config.wsUrl}).`,
            ),
          );
        }
      });

      req.end();
    });
  }

  private startReverseWsServer(): Promise<void> {
    const parsed = new URL(this.config.wsUrl);
    const host = this.config.reverseListenHost ?? parsed.hostname ?? "127.0.0.1";
    const port = this.config.reverseListenPort ?? (parsed.port ? Number(parsed.port) : 8080);
    const expectedPath = this.config.reversePath ?? (parsed.pathname || "/");

    return new Promise((resolve, reject) => {
      const server = http.createServer((_req, res) => {
        res.statusCode = 426;
        res.end("Upgrade Required");
      });

      server.on("upgrade", (req, socket, head) => {
        const reqUrl = new URL(req.url ?? "/", `http://${host}:${port}`);
        if (expectedPath !== "/" && reqUrl.pathname !== expectedPath) {
          socket.write("HTTP/1.1 404 Not Found\r\n\r\n");
          socket.destroy();
          return;
        }

        if (this.config.accessToken) {
          const authHeader = req.headers["authorization"];
          const queryToken = reqUrl.searchParams.get("access_token");
          const expectedBearer = `Bearer ${this.config.accessToken}`;
          if (authHeader !== expectedBearer && queryToken !== this.config.accessToken) {
            socket.write("HTTP/1.1 401 Unauthorized\r\n\r\n");
            socket.destroy();
            return;
          }
        }

        const keyHeader = req.headers["sec-websocket-key"];
        const secKey = Array.isArray(keyHeader) ? keyHeader[0] : keyHeader;
        if (!secKey) {
          socket.write("HTTP/1.1 400 Bad Request\r\n\r\n");
          socket.destroy();
          return;
        }

        const acceptKey = computeWsAcceptKey(secKey);
        socket.write(
          [
            "HTTP/1.1 101 Switching Protocols",
            "Upgrade: websocket",
            "Connection: Upgrade",
            `Sec-WebSocket-Accept: ${acceptKey}`,
            "",
            "",
          ].join("\r\n"),
        );

        const rawSocket = socket as net.Socket;
        this.activeSockets.add(rawSocket);
        this.connected = true;

        const wire = attachWsFrameReader(
          rawSocket,
          false,
          (text) => this.handleIncomingText(text),
          () => {
            this.activeSockets.delete(rawSocket);
            this.activeClosers.delete(wire.close);
            if (this.activeSockets.size === 0) {
              this.connected = false;
              this.sendFn = null;
            }
            this.handlers.onClose?.();
          },
          (err) => {
            this.handlers.onError?.(err);
          },
        );

        this.sendFn = wire.sendText;
        this.activeClosers.add(wire.close);

        if (head.length > 0) {
          rawSocket.unshift(head);
        }
      });

      server.once("error", (err) => {
        if (this.server === null) {
          reject(err);
        } else {
          this.handlers.onError?.(err);
        }
      });

      server.listen(port, host, () => {
        this.server = server;
        resolve();
      });
    });
  }

  async close(): Promise<void> {
    this.closedManually = true;
    this.clearReconnectTimer();
    this.clearHeartbeatTimer();
    if (this.activeHandshakeRequest !== null) {
      const req = this.activeHandshakeRequest;
      this.activeHandshakeRequest = null;
      try {
        req.destroy();
      } catch {
        // Ignore teardown errors.
      }
    }
    this.connected = false;
    this.sendFn = null;
    this.rejectAllPendingEchoes("OneBotWsBridge closed.");

    for (const closer of Array.from(this.activeClosers)) {
      try {
        closer();
      } catch {
        // Ignore teardown errors.
      }
    }
    this.activeClosers.clear();

    for (const socket of Array.from(this.activeSockets)) {
      if (!socket.destroyed) {
        socket.destroy();
      }
    }
    this.activeSockets.clear();

    if (this.server !== null) {
      const serverToClose = this.server;
      this.server = null;
      await new Promise<void>((resolve) => {
        serverToClose.close(() => resolve());
      });
    }
  }
}
