import { BRAND } from "@prismux/protocol";
import {
  OVERNIGHT_CIRCUIT_BREAKER_DEFAULTS,
  normalizeOvernightCircuitBreakerConfig,
} from "../../workflows/OvernightCircuitBreaker.js";
import type { FactoryInboundMode } from "../../workflows/OvernightFactory.js";
import { assertOwnerChief, isPlainRecord } from "../business/errors.js";
import type {
  OvernightAgentMailAction,
  OvernightCanonicalMailPresetId,
  OvernightEmailProvider,
  OvernightFactoryPersistedConfig,
  OvernightGmailConfig,
  OvernightImapSmtpConfig,
  OvernightMailPresetId,
  OvernightMailPresetSpec,
  OvernightNeteaseDomain,
  OvernightStrategyConfig,
  OvernightWindowMode,
} from "./types.js";

export { assertOwnerChief };

export const OVERNIGHT_MAIL_PRESET_ORDER: readonly OvernightCanonicalMailPresetId[] = [
  "gmail",
  "qq",
  "agent_mail",
  "outlook",
  "netease",
  "custom",
] as const;

export const NETEASE_MAIL_DOMAIN_HOSTS: Readonly<
  Record<
    OvernightNeteaseDomain,
    {
      readonly imapHost: string;
      readonly imapPort: number;
      readonly imapSecure: boolean;
      readonly smtpHost: string;
      readonly smtpPort: number;
      readonly smtpSecure: boolean;
    }
  >
> = {
  "163.com": {
    imapHost: "imap.163.com",
    imapPort: 993,
    imapSecure: true,
    smtpHost: "smtp.163.com",
    smtpPort: 465,
    smtpSecure: true,
  },
  "126.com": {
    imapHost: "imap.126.com",
    imapPort: 993,
    imapSecure: true,
    smtpHost: "smtp.126.com",
    smtpPort: 465,
    smtpSecure: true,
  },
  "yeah.net": {
    imapHost: "imap.yeah.net",
    imapPort: 993,
    imapSecure: true,
    smtpHost: "smtp.yeah.net",
    smtpPort: 465,
    smtpSecure: true,
  },
};

export const OVERNIGHT_MAIL_PRESETS: Readonly<
  Record<OvernightCanonicalMailPresetId, OvernightMailPresetSpec>
> = {
  gmail: {
    id: "gmail",
    label: "谷歌邮箱 (Gmail)",
    imapHost: "imap.gmail.com",
    imapPort: 993,
    imapSecure: true,
    smtpHost: "smtp.gmail.com",
    smtpPort: 465,
    smtpSecure: true,
  },
  qq: {
    id: "qq",
    label: "QQ 邮箱",
    imapHost: "imap.qq.com",
    imapPort: 993,
    imapSecure: true,
    smtpHost: "smtp.qq.com",
    smtpPort: 465,
    smtpSecure: true,
  },
  agent_mail: {
    id: "agent_mail",
    label: "Agent 邮箱",
    imapHost: "",
    imapPort: 993,
    imapSecure: true,
    smtpHost: "",
    smtpPort: 465,
    smtpSecure: true,
  },
  outlook: {
    id: "outlook",
    label: "Outlook / Exchange",
    imapHost: "outlook.office365.com",
    imapPort: 993,
    imapSecure: true,
    smtpHost: "smtp.office365.com",
    smtpPort: 587,
    smtpSecure: false,
  },
  netease: {
    id: "netease",
    label: "网易邮箱（163 / 126）",
    imapHost: "imap.163.com",
    imapPort: 993,
    imapSecure: true,
    smtpHost: "smtp.163.com",
    smtpPort: 465,
    smtpSecure: true,
  },
  custom: {
    id: "custom",
    label: "自定义",
    imapHost: "",
    imapPort: 993,
    imapSecure: true,
    smtpHost: "",
    smtpPort: 465,
    smtpSecure: true,
  },
};

export function isOvernightEmailProvider(value: unknown): value is OvernightEmailProvider {
  return value === "imap_smtp" || value === "gmail_oauth2" || value === "agent_mail";
}

export function isOvernightAgentMailAction(value: unknown): value is OvernightAgentMailAction {
  return value === "status" || value === "install" || value === "login";
}

export function isOvernightMailPresetId(value: unknown): value is OvernightMailPresetId {
  return (
    value === "gmail" ||
    value === "qq" ||
    value === "agent_mail" ||
    value === "outlook" ||
    value === "netease" ||
    value === "163" ||
    value === "126" ||
    value === "custom"
  );
}

export function extractEmailAddress(raw: string): string {
  const angleMatch = /<([^<>]+)>/.exec(raw);
  return (angleMatch?.[1] ?? raw).trim().toLowerCase();
}

export function detectNeteaseDomainFromEmail(email: string): OvernightNeteaseDomain | null {
  const normalized = extractEmailAddress(email);
  if (normalized.endsWith("@126.com")) return "126.com";
  if (normalized.endsWith("@163.com")) return "163.com";
  if (normalized.endsWith("@yeah.net")) return "yeah.net";
  return null;
}

export function normalizeOvernightMailPresetId(
  value: unknown,
  fallback: OvernightCanonicalMailPresetId,
): OvernightCanonicalMailPresetId {
  if (value === "163" || value === "126" || value === "netease") {
    return "netease";
  }
  if (
    value === "gmail" ||
    value === "qq" ||
    value === "agent_mail" ||
    value === "outlook" ||
    value === "custom"
  ) {
    return value;
  }
  return fallback;
}

export function resolveOvernightMailPresetSpec(
  rawPreset: OvernightMailPresetId,
  email?: string,
): OvernightMailPresetSpec {
  const canonical = normalizeOvernightMailPresetId(rawPreset, "qq");
  if (canonical === "netease") {
    const emailDomain = email ? detectNeteaseDomainFromEmail(email) : null;
    const domain: OvernightNeteaseDomain =
      rawPreset === "126" ? "126.com" : (emailDomain ?? "163.com");
    const hosts = NETEASE_MAIL_DOMAIN_HOSTS[domain];
    return {
      ...OVERNIGHT_MAIL_PRESETS.netease,
      ...hosts,
    };
  }
  return OVERNIGHT_MAIL_PRESETS[canonical];
}

export function clampPort(raw: unknown, fallback: number): number {
  const num = typeof raw === "number" ? raw : Number(raw);
  if (!Number.isFinite(num)) return fallback;
  const int = Math.trunc(num);
  if (int < 1 || int > 65535) return fallback;
  return int;
}

export function clampPollMinutes(raw: unknown, fallback = 5): number {
  const num = typeof raw === "number" ? raw : Number(raw);
  if (!Number.isFinite(num)) return fallback;
  return Math.min(1440, Math.max(1, Math.trunc(num)));
}

export function normalizeTimeHHMM(raw: unknown, fallback: string): string {
  if (typeof raw !== "string") return fallback;
  const trimmed = raw.trim();
  const match = /^(\d{1,2}):(\d{2})$/.exec(trimmed);
  if (!match) return fallback;
  const h = Number.parseInt(match[1]!, 10);
  const m = Number.parseInt(match[2]!, 10);
  if (h < 0 || h > 23 || m < 0 || m > 59) return fallback;
  return `${String(h).padStart(2, "0")}:${String(m).padStart(2, "0")}`;
}

export function normalizeTestRecipient(raw: unknown): string {
  if (typeof raw !== "string") return "";
  return raw.replace(/[\r\n]+/g, "").trim();
}

export function isValidTestRecipientEmail(value: string): boolean {
  return value.length > 0 && value.includes("@") && !/\s/.test(value);
}

export function normalizeAllowedSenders(raw: unknown): string[] {
  const list: string[] = [];
  if (Array.isArray(raw)) {
    for (const item of raw) {
      if (typeof item === "string") {
        list.push(...item.split(/[\r\n,;]+/));
      }
    }
  } else if (typeof raw === "string") {
    list.push(...raw.split(/[\r\n,;]+/));
  }
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of list) {
    const email = extractEmailAddress(item);
    if (email.length > 0 && email.includes("@") && !seen.has(email)) {
      seen.add(email);
      out.push(email);
    }
  }
  return out;
}

export function isSenderAllowed(senderRaw: string, allowedSenders: readonly string[]): boolean {
  const normalizedSender = extractEmailAddress(senderRaw);
  if (normalizedSender.length === 0) return false;
  const normalizedList = allowedSenders
    .map((entry) => extractEmailAddress(entry))
    .filter((entry) => entry.length > 0);
  // Safety-first: if whitelist is configured, strictly enforce exact email or *@domain match.
  if (normalizedList.length === 0) {
    return false;
  }
  for (const rule of normalizedList) {
    if (rule.startsWith("*@")) {
      const domain = rule.slice(1); // "@example.com"
      if (normalizedSender.endsWith(domain)) {
        return true;
      }
    } else if (normalizedSender === rule) {
      return true;
    }
  }
  return false;
}

/**
 * Returns true if any whitelist entry is a wildcard domain rule (e.g. `*@team.dev`).
 */
export function hasWildcardSenderRules(allowedSenders: readonly string[]): boolean {
  return allowedSenders.some((entry) => extractEmailAddress(entry).startsWith("*@"));
}

/**
 * Strict single-owner sender whitelist check used when personal Antigravity (AGY) is active:
 * rejects empty whitelists and ignores any `*@domain` wildcard rules to prevent multi-user
 * subscription sharing under Section 6(c). Only exact personal email matches pass.
 */
export function isStrictPersonalSenderAllowed(
  senderRaw: string,
  allowedSenders: readonly string[],
): boolean {
  const normalizedSender = extractEmailAddress(senderRaw);
  if (normalizedSender.length === 0 || normalizedSender.startsWith("*@")) return false;
  for (const entry of allowedSenders) {
    const rule = extractEmailAddress(entry);
    if (rule.length === 0 || rule.startsWith("*@")) {
      continue;
    }
    if (normalizedSender === rule) {
      return true;
    }
  }
  return false;
}

export function isWithinExecutionWindow(
  strategy: Pick<OvernightStrategyConfig, "windowMode" | "windowStart" | "windowEnd">,
  nowMs: number = Date.now(),
): boolean {
  if (strategy.windowMode === "always") {
    return true;
  }
  const parseMin = (hhmm: string, fallback: number): number => {
    const m = /^(\d{2}):(\d{2})$/.exec(hhmm);
    if (!m) return fallback;
    return Number.parseInt(m[1]!, 10) * 60 + Number.parseInt(m[2]!, 10);
  };
  const startMin = parseMin(strategy.windowStart, 23 * 60);
  const endMin = parseMin(strategy.windowEnd, 7 * 60);
  if (startMin === endMin) {
    return true;
  }
  const dt = new Date(nowMs);
  const currentMin = dt.getHours() * 60 + dt.getMinutes();
  if (startMin < endMin) {
    return currentMin >= startMin && currentMin < endMin;
  }
  // Overnight wraparound (e.g. 23:00 -> 07:00)
  return currentMin >= startMin || currentMin < endMin;
}

export function createDefaultOvernightConfig(): OvernightFactoryPersistedConfig {
  const qq = OVERNIGHT_MAIL_PRESETS.qq;
  return {
    schemaVersion: 1,
    updatedAt: 0,
    enabled: false,
    emailEnabled: false,
    mode: "imap",
    emailProvider: "imap_smtp",
    agentMailAddress: "",
    testRecipient: "",
    gmail: {
      clientId: "",
      redirectUri: "",
      boundEmail: "",
      connected: false,
      connectedAt: null,
    },
    imapSmtp: {
      preset: "qq",
      email: "",
      imapHost: qq.imapHost,
      imapPort: qq.imapPort,
      imapSecure: qq.imapSecure,
      imapUsername: "",
      mailbox: "INBOX",
      smtpHost: qq.smtpHost,
      smtpPort: qq.smtpPort,
      smtpSecure: qq.smtpSecure,
      smtpUsername: "",
      fromName: `${BRAND.appName} Overnight Factory`,
    },
    strategy: {
      triggerTag: "#factory",
      allowedSenders: [],
      windowMode: "scheduled",
      windowStart: "23:00",
      windowEnd: "07:00",
      pollIntervalMinutes: 5,
      targetWorkspaceDir: "",
      agentProvider: "codex",
      agentModel: "",
      secretaryBrain: "codex",
      oracleReviewEnabled: false,
      localWorktreeOnlyNoPush: true,
      emailIntakeMode: "unified_chief",
      circuitBreaker: { ...OVERNIGHT_CIRCUIT_BREAKER_DEFAULTS },
    },
  };
}

export function normalizePersistedConfig(raw: unknown): OvernightFactoryPersistedConfig {
  const base = createDefaultOvernightConfig();
  if (!isPlainRecord(raw)) return base;

  const rawMode: FactoryInboundMode =
    raw["mode"] === "gmail-oauth2" || raw["mode"] === "imap" ? raw["mode"] : base.mode;
  const enabled = typeof raw["enabled"] === "boolean" ? raw["enabled"] : base.enabled;
  // Backwards-compatible migration: legacy configs without `emailEnabled` inherit `enabled`;
  // once persisted, `emailEnabled` and `enabled` (Nightly Factory) evolve completely independently.
  const emailEnabled = typeof raw["emailEnabled"] === "boolean" ? raw["emailEnabled"] : enabled;

  const gmailRaw = isPlainRecord(raw["gmail"]) ? raw["gmail"] : {};
  const gmail: OvernightGmailConfig = {
    clientId:
      typeof gmailRaw["clientId"] === "string" ? gmailRaw["clientId"].trim() : base.gmail.clientId,
    redirectUri:
      typeof gmailRaw["redirectUri"] === "string"
        ? gmailRaw["redirectUri"].trim()
        : base.gmail.redirectUri,
    boundEmail:
      typeof gmailRaw["boundEmail"] === "string"
        ? gmailRaw["boundEmail"].trim()
        : base.gmail.boundEmail,
    connected:
      typeof gmailRaw["connected"] === "boolean" ? gmailRaw["connected"] : base.gmail.connected,
    connectedAt:
      typeof gmailRaw["connectedAt"] === "number" && Number.isFinite(gmailRaw["connectedAt"])
        ? gmailRaw["connectedAt"]
        : null,
    ...(typeof gmailRaw["lastHistoryId"] === "string" && gmailRaw["lastHistoryId"].trim().length > 0
      ? { lastHistoryId: gmailRaw["lastHistoryId"].trim() }
      : {}),
  };

  const imapRaw = isPlainRecord(raw["imapSmtp"]) ? raw["imapSmtp"] : {};
  const presetRaw = imapRaw["preset"];
  const email =
    typeof imapRaw["email"] === "string" ? imapRaw["email"].trim() : base.imapSmtp.email;
  const preset: OvernightCanonicalMailPresetId = normalizeOvernightMailPresetId(
    presetRaw,
    base.imapSmtp.preset,
  );
  const presetSpec = isOvernightMailPresetId(presetRaw)
    ? resolveOvernightMailPresetSpec(presetRaw, email)
    : resolveOvernightMailPresetSpec(preset, email);

  const emailProvider: OvernightEmailProvider = isOvernightEmailProvider(raw["emailProvider"])
    ? raw["emailProvider"]
    : rawMode === "gmail-oauth2"
      ? "gmail_oauth2"
      : preset === "agent_mail"
        ? "agent_mail"
        : "imap_smtp";
  const mode: FactoryInboundMode = emailProvider === "gmail_oauth2" ? "gmail-oauth2" : "imap";
  const agentMailAddress =
    typeof raw["agentMailAddress"] === "string"
      ? raw["agentMailAddress"].trim()
      : base.agentMailAddress;
  const rawTestRecipient = normalizeTestRecipient(raw["testRecipient"]);
  const testRecipient =
    rawTestRecipient.length === 0 || isValidTestRecipientEmail(rawTestRecipient)
      ? rawTestRecipient
      : base.testRecipient;

  const imapSmtp: OvernightImapSmtpConfig = {
    preset: emailProvider === "agent_mail" ? "agent_mail" : preset,
    email,
    imapHost:
      typeof imapRaw["imapHost"] === "string" && imapRaw["imapHost"].trim().length > 0
        ? imapRaw["imapHost"].trim()
        : presetSpec.imapHost,
    imapPort: clampPort(imapRaw["imapPort"], presetSpec.imapPort),
    imapSecure:
      typeof imapRaw["imapSecure"] === "boolean" ? imapRaw["imapSecure"] : presetSpec.imapSecure,
    imapUsername:
      typeof imapRaw["imapUsername"] === "string"
        ? imapRaw["imapUsername"].trim()
        : base.imapSmtp.imapUsername,
    mailbox:
      typeof imapRaw["mailbox"] === "string" && imapRaw["mailbox"].trim().length > 0
        ? imapRaw["mailbox"].trim()
        : "INBOX",
    smtpHost:
      typeof imapRaw["smtpHost"] === "string" && imapRaw["smtpHost"].trim().length > 0
        ? imapRaw["smtpHost"].trim()
        : presetSpec.smtpHost,
    smtpPort: clampPort(imapRaw["smtpPort"], presetSpec.smtpPort),
    smtpSecure:
      typeof imapRaw["smtpSecure"] === "boolean" ? imapRaw["smtpSecure"] : presetSpec.smtpSecure,
    smtpUsername:
      typeof imapRaw["smtpUsername"] === "string"
        ? imapRaw["smtpUsername"].trim()
        : base.imapSmtp.smtpUsername,
    fromName:
      typeof imapRaw["fromName"] === "string" && imapRaw["fromName"].trim().length > 0
        ? imapRaw["fromName"].trim()
        : base.imapSmtp.fromName,
    ...(typeof imapRaw["useSeparateSmtpPassword"] === "boolean"
      ? { useSeparateSmtpPassword: imapRaw["useSeparateSmtpPassword"] }
      : {}),
  };

  const stratRaw = isPlainRecord(raw["strategy"]) ? raw["strategy"] : {};
  const windowMode: OvernightWindowMode =
    stratRaw["windowMode"] === "always" || stratRaw["windowMode"] === "scheduled"
      ? stratRaw["windowMode"]
      : base.strategy.windowMode;

  const strategy: OvernightStrategyConfig = {
    triggerTag:
      typeof stratRaw["triggerTag"] === "string" && stratRaw["triggerTag"].trim().length > 0
        ? stratRaw["triggerTag"].trim()
        : "#factory",
    allowedSenders: normalizeAllowedSenders(stratRaw["allowedSenders"]),
    windowMode,
    windowStart: normalizeTimeHHMM(stratRaw["windowStart"], base.strategy.windowStart),
    windowEnd: normalizeTimeHHMM(stratRaw["windowEnd"], base.strategy.windowEnd),
    pollIntervalMinutes: clampPollMinutes(
      stratRaw["pollIntervalMinutes"],
      base.strategy.pollIntervalMinutes,
    ),
    targetWorkspaceDir:
      typeof stratRaw["targetWorkspaceDir"] === "string"
        ? stratRaw["targetWorkspaceDir"].trim()
        : "",
    agentProvider:
      typeof stratRaw["agentProvider"] === "string" && stratRaw["agentProvider"].trim().length > 0
        ? stratRaw["agentProvider"].trim()
        : base.strategy.agentProvider,
    agentModel: typeof stratRaw["agentModel"] === "string" ? stratRaw["agentModel"].trim() : "",
    secretaryBrain:
      stratRaw["secretaryBrain"] === "gemini-api" ||
      stratRaw["secretaryBrain"] === "codex" ||
      stratRaw["secretaryBrain"] === "claude-code" ||
      stratRaw["secretaryBrain"] === "antigravity"
        ? stratRaw["secretaryBrain"]
        : base.strategy.secretaryBrain,
    oracleReviewEnabled:
      typeof stratRaw["oracleReviewEnabled"] === "boolean"
        ? stratRaw["oracleReviewEnabled"]
        : false,
    localWorktreeOnlyNoPush:
      typeof stratRaw["localWorktreeOnlyNoPush"] === "boolean"
        ? stratRaw["localWorktreeOnlyNoPush"]
        : true,
    emailIntakeMode: "unified_chief",
    circuitBreaker: normalizeOvernightCircuitBreakerConfig(
      stratRaw["circuitBreaker"],
      base.strategy.circuitBreaker,
    ),
  };

  return {
    schemaVersion: 1,
    updatedAt:
      typeof raw["updatedAt"] === "number" && Number.isFinite(raw["updatedAt"])
        ? raw["updatedAt"]
        : 0,
    enabled,
    emailEnabled,
    mode,
    emailProvider,
    agentMailAddress,
    testRecipient,
    gmail,
    imapSmtp,
    strategy,
  };
}
