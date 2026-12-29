import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeOS from "node:os";
import * as NodeProcess from "node:process";
import * as NodeUtil from "node:util";
import { getDefaultCliExtraDirs } from "../../system/CliBinaryDiscovery.js";
import {
  buildSafeCliSpawnSpec,
  decodeWindowsProcessOutput,
  findExecutableOnPathAsync,
} from "../../system/WindowsEnvRefresh.js";
import type { InboundEmailMessage } from "../../workflows/OvernightFactory.js";
import { isPlainRecord } from "../business/errors.js";
import {
  AGENT_MAIL_CLI_COMMAND,
  AGENT_MAIL_NPM_PACKAGE,
  type AgentMailCommandOutput,
  type AgentMailLoginSpawnHandle,
  type AgentMailMeMetadata,
} from "./types.js";

const execFileAsync = NodeUtil.promisify(NodeChildProcess.execFile);

const ANSI_ESCAPE_RE = /\u001b\[[0-9;?]*[ -/]*[@-~]|\u001b\][^\u0007\u001b]*(?:\u0007|\u001b\\)/g;

export function stripAnsiEscapes(raw: string): string {
  return raw.replace(ANSI_ESCAPE_RE, "");
}

export function sanitizeAgentMailOutput(raw: string, maxLength = 1200): string {
  const cleaned = stripAnsiEscapes(raw)
    .replace(/Bearer\s+[A-Za-z0-9._~+/=-]+/gi, "Bearer [REDACTED]")
    .replace(/(token|secret|password|authorization)(\s*[=:]\s*)([^\s"'&,;]+)/gi, "$1$2[REDACTED]")
    .trim();
  if (cleaned.length <= maxLength) {
    return cleaned;
  }
  return `${cleaned.slice(0, maxLength)}...`;
}

/**
 * Extracts the exact, unmodified opaque OAuth URL printed by `agently-cli auth login`.
 * Never URL-encodes, decodes, or re-serializes the captured string.
 */
export function extractOpaqueOAuthUrl(rawOutput: string): string | null {
  const cleaned = stripAnsiEscapes(rawOutput);
  const match = /https:\/\/[^\s"'<>`\r\n\u0000-\u001f\u3000-\u303f\uff00-\uffef]+/.exec(cleaned);
  return match?.[0] ?? null;
}

function findEmailInJsonValue(value: unknown, depth = 0): string | null {
  if (depth > 4 || value === null || value === undefined) return null;
  if (typeof value === "string") {
    const agentMatch = /([a-zA-Z0-9._%+-]+@agent\.qq\.com)/i.exec(value);
    if (agentMatch?.[1]) return agentMatch[1].toLowerCase();
    const genericMatch = /^([a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,})$/.exec(value.trim());
    return genericMatch?.[1]?.toLowerCase() ?? null;
  }
  if (Array.isArray(value)) {
    for (const item of value) {
      const found = findEmailInJsonValue(item, depth + 1);
      if (found) return found;
    }
    return null;
  }
  if (typeof value === "object") {
    const record = value as Record<string, unknown>;
    const priorityKeys = ["email", "address", "mail", "account", "user", "data", "aliases"];
    for (const key of priorityKeys) {
      if (key in record) {
        const found = findEmailInJsonValue(record[key], depth + 1);
        if (found) return found;
      }
    }
    for (const val of Object.values(record)) {
      const found = findEmailInJsonValue(val, depth + 1);
      if (found) return found;
    }
  }
  return null;
}

/**
 * Extracts and parses the first valid JSON object or array from CLI stdout/stderr
 * that may contain leading/trailing non-JSON lines (such as `tip: agently-cli message +list`).
 */
export function extractJsonFromCliOutput(rawOutput: string): unknown | null {
  const cleaned = stripAnsiEscapes(rawOutput).trim();
  if (!cleaned) return null;
  try {
    return JSON.parse(cleaned) as unknown;
  } catch {
    // Strip trailing `tip: ...` or surrounding log lines and scan balanced JSON payload.
  }

  const firstObj = cleaned.indexOf("{");
  const firstArr = cleaned.indexOf("[");
  let start = -1;
  if (firstObj >= 0 && firstArr >= 0) {
    start = Math.min(firstObj, firstArr);
  } else {
    start = Math.max(firstObj, firstArr);
  }
  if (start < 0) return null;

  const openChar = cleaned[start];
  const closeChar = openChar === "{" ? "}" : "]";
  let depth = 0;
  let inString = false;
  let escaped = false;

  for (let i = start; i < cleaned.length; i += 1) {
    const ch = cleaned[i]!;
    if (inString) {
      if (escaped) {
        escaped = false;
      } else if (ch === "\\") {
        escaped = true;
      } else if (ch === '"') {
        inString = false;
      }
      continue;
    }
    if (ch === '"') {
      inString = true;
      continue;
    }
    if (ch === openChar) {
      depth += 1;
    } else if (ch === closeChar) {
      depth -= 1;
      if (depth === 0) {
        const candidate = cleaned.slice(start, i + 1);
        try {
          return JSON.parse(candidate) as unknown;
        } catch {
          return null;
        }
      }
    }
  }
  return null;
}

export function extractAgentMailVersion(rawOutput: string): string | null {
  const cleaned = stripAnsiEscapes(rawOutput).trim();
  if (!cleaned) return null;
  const match = /\bv?(\d+\.\d+\.\d+(?:[-+][A-Za-z0-9._-]+)?)\b/.exec(cleaned);
  return match?.[1] ?? null;
}

export function parseAgentMailMeOutput(rawOutput: string): AgentMailMeMetadata {
  const parsed = extractJsonFromCliOutput(rawOutput);
  let email: string | null = null;
  let scopes: string[] = [];
  let dailySendQuota: number | null = null;

  if (isPlainRecord(parsed)) {
    const data = isPlainRecord(parsed["data"]) ? parsed["data"] : parsed;
    if (Array.isArray(data["aliases"])) {
      const aliases = data["aliases"].filter((entry): entry is Record<string, unknown> =>
        isPlainRecord(entry),
      );
      const primary = aliases.find((a) => a["is_primary"] === true) ?? aliases[0];
      if (primary && typeof primary["email"] === "string" && primary["email"].trim().length > 0) {
        email = primary["email"].trim().toLowerCase();
      }
    }
    if (!email) {
      email = findEmailInJsonValue(data);
    }
    if (Array.isArray(data["scopes"])) {
      scopes = data["scopes"]
        .filter((s): s is string => typeof s === "string" && s.trim().length > 0)
        .map((s) => s.trim());
    }
    if (isPlainRecord(data["rate_limits"])) {
      const rawQuota = data["rate_limits"]["daily_send_quota"];
      if (typeof rawQuota === "number" && Number.isFinite(rawQuota)) {
        dailySendQuota = rawQuota;
      }
    } else if (
      typeof data["daily_send_quota"] === "number" &&
      Number.isFinite(data["daily_send_quota"])
    ) {
      dailySendQuota = data["daily_send_quota"];
    }
  }

  if (!email) {
    email = extractAgentMailAddress(rawOutput);
  }
  return { email, scopes, dailySendQuota };
}

export function extractAgentMailAddress(rawOutput: string): string | null {
  const cleaned = stripAnsiEscapes(rawOutput).trim();
  if (!cleaned) return null;

  const directAgent = /([a-zA-Z0-9._%+-]+@agent\.qq\.com)/i.exec(cleaned);
  if (directAgent?.[1]) {
    return directAgent[1].toLowerCase();
  }

  const parsed = extractJsonFromCliOutput(cleaned);
  if (parsed !== null) {
    const fromJson = findEmailInJsonValue(parsed);
    if (fromJson) return fromJson;
  }

  const fallbackEmail = /([a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,})/.exec(cleaned);
  return fallbackEmail?.[1]?.toLowerCase() ?? null;
}

export function getAgentMailCliSearchDirs(): string[] {
  return getDefaultCliExtraDirs(NodeProcess.env, NodeProcess.platform, NodeOS.homedir());
}

export async function defaultFindAgentMailCliAsync(): Promise<string | null> {
  return findExecutableOnPathAsync([AGENT_MAIL_CLI_COMMAND], {
    extraDirs: getAgentMailCliSearchDirs(),
  });
}

export async function runSafeCommandWithOutput(
  executablePath: string,
  args: readonly string[],
  timeoutMs: number,
  options?: { cwd?: string },
): Promise<AgentMailCommandOutput> {
  const spec = buildSafeCliSpawnSpec(executablePath, args);
  try {
    const result = await execFileAsync(spec.file, spec.args, {
      timeout: timeoutMs,
      ...(options?.cwd ? { cwd: options.cwd } : {}),
      windowsHide: true,
      windowsVerbatimArguments: spec.windowsVerbatimArguments,
      maxBuffer: 4 * 1024 * 1024,
      encoding: "buffer",
      env: { ...spec.env, NO_COLOR: "1", FORCE_COLOR: "0" },
    });
    return {
      exitCode: 0,
      stdout: decodeWindowsProcessOutput(result.stdout),
      stderr: decodeWindowsProcessOutput(result.stderr),
    };
  } catch (err) {
    const e = err as NodeJS.ErrnoException & {
      code?: number | string;
      killed?: boolean;
      signal?: string;
      stdout?: Buffer | string;
      stderr?: Buffer | string;
    };
    const stdout = e.stdout !== undefined ? decodeWindowsProcessOutput(e.stdout) : "";
    const stderr = e.stderr !== undefined ? decodeWindowsProcessOutput(e.stderr) : "";
    const timedOut = Boolean(e.killed && (e.signal === "SIGTERM" || e.signal === "SIGKILL"));
    const numericCode = typeof e.code === "number" ? e.code : 1;
    return {
      exitCode: numericCode,
      stdout,
      stderr,
      timedOut,
      errorMessage: err instanceof Error ? err.message : String(err),
    };
  }
}

export async function defaultRunAgentMailCli(
  cliPath: string,
  args: readonly string[],
  timeoutMs: number,
  options?: { cwd?: string },
): Promise<AgentMailCommandOutput> {
  return runSafeCommandWithOutput(cliPath, args, timeoutMs, options);
}

export async function defaultInstallAgentMailCli(
  timeoutMs: number,
): Promise<AgentMailCommandOutput> {
  const npmPath = await findExecutableOnPathAsync(["npm"], {
    extraDirs: getAgentMailCliSearchDirs(),
  });
  if (!npmPath) {
    return {
      exitCode: 127,
      stdout: "",
      stderr: "",
      errorMessage:
        "未在 PATH 中找到 npm，请先安装 Node.js 或在终端手动执行 npm install -g @tencent-qqmail/agently-cli。",
    };
  }
  return runSafeCommandWithOutput(npmPath, ["install", "-g", AGENT_MAIL_NPM_PACKAGE], timeoutMs);
}

export function defaultSpawnAgentMailLogin(cliPath: string): AgentMailLoginSpawnHandle {
  const spec = buildSafeCliSpawnSpec(cliPath, ["auth", "login"]);
  const child = NodeChildProcess.spawn(spec.file, spec.args, {
    stdio: ["ignore", "pipe", "pipe"],
    windowsHide: true,
    windowsVerbatimArguments: spec.windowsVerbatimArguments,
    env: { ...spec.env, NO_COLOR: "1", FORCE_COLOR: "0" },
  });
  return {
    onStdout: (cb) => {
      child.stdout?.on("data", (buf: Buffer | string) => {
        cb(decodeWindowsProcessOutput(buf));
      });
    },
    onStderr: (cb) => {
      child.stderr?.on("data", (buf: Buffer | string) => {
        cb(decodeWindowsProcessOutput(buf));
      });
    },
    onExit: (cb) => {
      child.once("exit", (code, signal) => {
        cb(code, signal);
      });
    },
    onError: (cb) => {
      child.once("error", cb);
    },
    kill: () => {
      try {
        child.kill();
      } catch {
        // ignore kill errors
      }
    },
  };
}

export function extractAgentMailAddressFromField(val: unknown): string {
  if (typeof val === "string") return val.trim();
  if (isPlainRecord(val)) {
    const email =
      typeof val["email"] === "string"
        ? val["email"].trim()
        : typeof val["address"] === "string"
          ? val["address"].trim()
          : "";
    const name = typeof val["name"] === "string" ? val["name"].trim() : "";
    if (name && email && !email.includes("<")) {
      return `${name} <${email}>`;
    }
    return email;
  }
  return "";
}

export function extractAgentMailAddressList(val: unknown): string[] {
  if (Array.isArray(val)) {
    return val.map((entry) => extractAgentMailAddressFromField(entry)).filter((s) => s.length > 0);
  }
  const single = extractAgentMailAddressFromField(val);
  return single ? [single] : [];
}

export function parseAgentMailTimestampMs(raw: unknown): number {
  if (typeof raw === "number" && Number.isFinite(raw) && raw > 0) {
    return raw < 1_000_000_000_000 ? Math.trunc(raw * 1000) : Math.trunc(raw);
  }
  if (typeof raw === "string") {
    const trimmed = raw.trim();
    if (!trimmed) return Number.NaN;
    if (/^\d{10,13}$/.test(trimmed)) {
      const numeric = Number.parseInt(trimmed, 10);
      return numeric < 1_000_000_000_000 ? numeric * 1000 : numeric;
    }
    const parsed = Date.parse(trimmed);
    if (Number.isFinite(parsed) && parsed > 0) {
      return parsed;
    }
  }
  return Number.NaN;
}

export function parseAgentMailListMessages(rawOutput: string): InboundEmailMessage[] {
  const parsed = extractJsonFromCliOutput(rawOutput);
  if (parsed === null) return [];

  let items: unknown[] = [];
  if (Array.isArray(parsed)) {
    items = parsed;
  } else if (isPlainRecord(parsed)) {
    const dataField = parsed["data"];
    if (Array.isArray(parsed["messages"])) {
      items = parsed["messages"];
    } else if (isPlainRecord(dataField) && Array.isArray(dataField["data"])) {
      items = dataField["data"];
    } else if (isPlainRecord(dataField) && Array.isArray(dataField["messages"])) {
      items = dataField["messages"];
    } else if (Array.isArray(dataField)) {
      items = dataField;
    } else if (Array.isArray(parsed["items"])) {
      items = parsed["items"];
    }
  }

  const out: InboundEmailMessage[] = [];
  for (const item of items) {
    if (!isPlainRecord(item)) continue;
    const rawId = item["message_id"] ?? item["id"] ?? item["messageId"] ?? item["uid"];
    const messageId =
      typeof rawId === "string" && rawId.trim().length > 0
        ? rawId.trim()
        : typeof rawId === "number"
          ? String(rawId)
          : `agent-mail-${NodeCrypto.randomUUID().slice(0, 8)}`;
    const from = extractAgentMailAddressFromField(item["from"] ?? item["sender"]);
    const to = extractAgentMailAddressList(item["to"]);
    const cc = extractAgentMailAddressList(item["cc"]);
    const subject = typeof item["subject"] === "string" ? item["subject"] : "";
    const textBody =
      typeof item["text"] === "string"
        ? item["text"]
        : typeof item["textBody"] === "string"
          ? item["textBody"]
          : typeof item["body"] === "string"
            ? item["body"]
            : typeof item["snippet"] === "string"
              ? item["snippet"]
              : undefined;
    const htmlBody =
      typeof item["html"] === "string"
        ? item["html"]
        : typeof item["htmlBody"] === "string"
          ? item["htmlBody"]
          : undefined;
    const parsedTime = parseAgentMailTimestampMs(
      item["created_at"] ??
        item["received_at"] ??
        item["receivedAt"] ??
        item["sent_at"] ??
        item["sentAt"] ??
        item["date"] ??
        item["send_time"] ??
        item["receive_time"] ??
        item["timestamp"] ??
        item["time"],
    );
    out.push({
      messageId,
      from,
      to,
      ...(cc.length > 0 ? { cc } : {}),
      subject,
      ...(textBody !== undefined ? { textBody } : {}),
      ...(htmlBody !== undefined ? { htmlBody } : {}),
      ...(Number.isFinite(parsedTime) ? { receivedAt: parsedTime } : {}),
    });
  }
  return out;
}
