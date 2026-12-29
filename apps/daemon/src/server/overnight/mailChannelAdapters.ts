import * as NodeCrypto from "node:crypto";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import {
  BRAND,
  type CallerScope,
  type InboundMediaAttachment,
  type OutboundFileAttachment,
} from "@prismux/protocol";
import type { ChiefThreadManager } from "../../chief/ChiefThreadManager.js";
import {
  detectRasterImageFromMagicBytes,
  extractFreshHtmlInlineImages,
} from "../../chief/EmailGovernanceHelpers.js";
import {
  OutboundAttachmentSecurityError,
  validateOutboundAttachments,
  type ResolvedOutboundAttachment,
} from "../../chief/OutboundAttachmentGuard.js";
import { writeFileAtomic } from "../../utils/atomicWrite.js";
import {
  GmailOAuth2InboundAdapter,
  ImapIdleInboundAdapter,
  buildReviewDeepLink,
  matchesFactoryTrigger,
  type FactoryMorningReport,
  type InboundEmailMessage,
  type MailInboundAdapter,
  type OutboundMailPayload,
  type OutboundMailer,
  type OvernightFactory,
} from "../../workflows/OvernightFactory.js";
import { BusinessRouteError, isPlainRecord } from "../business/errors.js";
import { type AgentMailController, resolveEffectiveMailInput } from "./agentMailActions.js";
import {
  extractAgentMailAddressFromField,
  extractAgentMailAddressList,
  extractJsonFromCliOutput,
  parseAgentMailListMessages,
  parseAgentMailTimestampMs,
  sanitizeAgentMailOutput,
} from "./agentMailCli.js";
import { refreshGmailAccessToken, sendViaGmailApi } from "./gmailOAuth.js";
import { defaultSendSmtpMail } from "./mimeAndSmtp.js";
import { pathExistsAsync, type OvernightPersistenceStore } from "./overnightStorage.js";
import {
  assertOwnerChief,
  extractEmailAddress,
  isValidTestRecipientEmail,
  normalizeTestRecipient,
} from "./presetsAndConfig.js";
import {
  AGENT_MAIL_CLI_COMMAND,
  AGENT_MAIL_CLI_OP_TIMEOUT_MS,
  AGENT_MAIL_NPM_PACKAGE,
  AGENT_MAIL_SNAPSHOT_PROBE_TIMEOUT_MS,
  AGENT_MAIL_STATUS_TIMEOUT_MS,
  type OutboundEmailMimeAttachment,
  type OutboundMailPayloadWithAttachments,
  type OvernightFactoryPersistedConfig,
  type OvernightNetworkHooks,
  type OvernightTestReportResult,
  type ResolvedOvernightSecrets,
} from "./types.js";

const MAX_INBOUND_MAIL_ATTACHMENTS = 16;
const MAX_DOWNLOAD_ATTACHMENT_BYTES = 25 * 1024 * 1024;
const MAX_INLINE_IMAGE_BYTES = 10 * 1024 * 1024;

export async function loadValidatedEmailAttachmentsAsync(
  rawAttachments?: ReadonlyArray<OutboundFileAttachment>,
): Promise<OutboundEmailMimeAttachment[]> {
  if (!rawAttachments || rawAttachments.length === 0) {
    return [];
  }
  let resolved: ResolvedOutboundAttachment[];
  try {
    resolved = validateOutboundAttachments(rawAttachments, { channel: "email" });
  } catch (err: unknown) {
    if (err instanceof OutboundAttachmentSecurityError) {
      throw new BusinessRouteError(err.statusCode, err.code, err.message);
    }
    throw err;
  }
  return Promise.all(
    resolved.map(async (item) => ({
      filename: item.name,
      mimeType: item.mimeType,
      content: await NodeFSP.readFile(item.realPath),
    })),
  );
}

export interface MailChannelAdapterDeps {
  readonly agentMail: AgentMailController;
  readonly persistence: OvernightPersistenceStore;
  readonly overnightFactory: OvernightFactory;
  readonly chiefManager: ChiefThreadManager | undefined;
  readonly readSecrets: () => Promise<ResolvedOvernightSecrets>;
  readonly onConfigChanged: (() => void) | undefined;
  readonly hooks: OvernightNetworkHooks;
  readonly now: () => number;
}

export async function createMailerForConfig(
  deps: MailChannelAdapterDeps,
  config: OvernightFactoryPersistedConfig,
  secrets: ResolvedOvernightSecrets,
): Promise<OutboundMailer> {
  if (deps.hooks.createOutboundMailer) {
    const injected = deps.hooks.createOutboundMailer(config, secrets);
    if (injected) return injected;
  }

  if (config.emailProvider === "agent_mail") {
    const cliPath = await deps.agentMail.resolveCliPath(true);
    if (!cliPath) {
      throw new BusinessRouteError(
        400,
        "AGENT_MAIL_CLI_NOT_INSTALLED",
        `未检测到 ${AGENT_MAIL_CLI_COMMAND}，请先在邮箱设置中一键安装 ${AGENT_MAIL_NPM_PACKAGE}。`,
      );
    }
    let authorizedEmail =
      config.agentMailAddress || deps.agentMail.getCachedProbe()?.authorizedEmail || "";
    if (!authorizedEmail) {
      const probed = await deps.agentMail.probeStatus({
        force: true,
        timeoutMs: AGENT_MAIL_STATUS_TIMEOUT_MS,
        persistOnSuccess: true,
      });
      authorizedEmail = probed.authorizedEmail ?? "";
    }
    if (!authorizedEmail) {
      throw new BusinessRouteError(
        400,
        "AGENT_MAIL_NOT_AUTHORIZED",
        "Agent 邮箱尚未完成 OAuth 授权，请先点击「发起 OAuth 浏览器授权」并完成身份检测。",
      );
    }
    return {
      send: async (payload: OutboundMailPayloadWithAttachments) => {
        const recipients = payload.to
          .map((addr) => extractEmailAddress(addr))
          .filter((addr) => addr.length > 0);
        if (recipients.length === 0) {
          throw new BusinessRouteError(400, "RECIPIENT_MISSING", "发信收件人邮箱不能为空。");
        }

        // Write HTML body (and any outbound attachments) to a relative temp dir
        // (`--body-file ./body.html --body-format html --attachment ./...`)
        // to completely avoid Windows cmd.exe `< > &` redirection corruption & 8191-char limits!
        const tempDir = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "pmx-agm-send-"));
        const bodyFileName = "body.html";
        const bodyContent = payload.html || payload.text || payload.subject;
        const bodyFormat = payload.html ? "html" : "plain";

        try {
          await writeFileAtomic(NodePath.join(tempDir, bodyFileName), bodyContent);

          const attachArgs: string[] = [];
          const stagedAttachments = payload.attachments ?? [];
          for (let idx = 0; idx < stagedAttachments.length; idx += 1) {
            const att = stagedAttachments[idx]!;
            const safeLocalName = `att-${idx + 1}-${att.filename.replace(/[\r\n\t/\\<>:"|?*]+/g, "_")}`;
            await writeFileAtomic(NodePath.join(tempDir, safeLocalName), att.content);
            attachArgs.push("--attachment", `./${safeLocalName}`);
          }

          const toArgs: string[] = [];
          for (const rcpt of recipients) {
            toArgs.push("--to", rcpt);
          }

          const primaryArgs = [
            "message",
            "+send",
            ...toArgs,
            "--subject",
            payload.subject,
            "--body-file",
            `./${bodyFileName}`,
            "--body-format",
            bodyFormat,
            ...attachArgs,
            "--confirmed",
          ];
          let res = await deps.agentMail.runCli(
            cliPath,
            primaryArgs,
            AGENT_MAIL_CLI_OP_TIMEOUT_MS,
            { cwd: tempDir },
          );

          // Surface a clear diagnostic if an older agently-cli does not support `--attachment`
          if (
            res.exitCode !== 0 &&
            attachArgs.length > 0 &&
            /attach|unknown flag|unknown option|unrecognized/i.test(`${res.stderr} ${res.stdout}`)
          ) {
            throw new BusinessRouteError(
              400,
              "AGENT_MAIL_ATTACHMENT_UNSUPPORTED",
              `当前本机 ${AGENT_MAIL_CLI_COMMAND} 版本暂不支持 --attachment 命令行附件参数，请升级 ${AGENT_MAIL_NPM_PACKAGE} 或切换至 SMTP / Gmail 通道发送附件。`,
            );
          }

          // Handle legacy/older CLI fallback if `--body-file` flag is unrecognized (text-only emails).
          if (
            res.exitCode !== 0 &&
            attachArgs.length === 0 &&
            /unknown flag|unknown option|unrecognized/i.test(`${res.stderr} ${res.stdout}`)
          ) {
            res = await deps.agentMail.runCli(
              cliPath,
              [
                "message",
                "+send",
                ...toArgs,
                "--subject",
                payload.subject,
                "--body",
                (payload.text ?? payload.subject).slice(0, 3500),
                "--body-format",
                "plain",
                "--confirmed",
              ],
              AGENT_MAIL_CLI_OP_TIMEOUT_MS,
              { cwd: tempDir },
            );
          }

          // Handle two-step confirmation token if CLI requires explicit confirmation.
          if (res.exitCode === 0) {
            const parsedInit = extractJsonFromCliOutput(res.stdout);
            if (isPlainRecord(parsedInit)) {
              const data = isPlainRecord(parsedInit["data"]) ? parsedInit["data"] : parsedInit;
              if (
                data["confirmation_required"] === true &&
                typeof data["confirmation_token"] === "string" &&
                data["confirmation_token"].trim().length > 0
              ) {
                res = await deps.agentMail.runCli(
                  cliPath,
                  [
                    "message",
                    "+send",
                    ...toArgs,
                    "--subject",
                    payload.subject,
                    "--body-file",
                    `./${bodyFileName}`,
                    "--body-format",
                    bodyFormat,
                    ...attachArgs,
                    "--confirmation-token",
                    data["confirmation_token"].trim(),
                  ],
                  AGENT_MAIL_CLI_OP_TIMEOUT_MS,
                  { cwd: tempDir },
                );
              }
            }
          }

          const parsedFinal = extractJsonFromCliOutput(res.stdout);
          const jsonFailed = isPlainRecord(parsedFinal) && parsedFinal["ok"] === false;

          if (res.exitCode !== 0 || jsonFailed) {
            const jsonErr =
              isPlainRecord(parsedFinal) && typeof parsedFinal["error"] === "string"
                ? parsedFinal["error"]
                : isPlainRecord(parsedFinal) &&
                    isPlainRecord(parsedFinal["error"]) &&
                    typeof parsedFinal["error"]["message"] === "string"
                  ? parsedFinal["error"]["message"]
                  : "";
            const detail = sanitizeAgentMailOutput(
              jsonErr || res.stderr || res.stdout || res.errorMessage || "",
              320,
            );
            throw new BusinessRouteError(
              502,
              "AGENT_MAIL_SEND_FAILED",
              `通过 ${AGENT_MAIL_CLI_COMMAND} 发信失败（退出码 ${res.exitCode}）：${detail || "请检查授权状态与网络连接"}`,
            );
          }

          let parsedId = `agent-mail-${deps.now()}-${NodeCrypto.randomUUID().slice(0, 8)}`;
          if (isPlainRecord(parsedFinal)) {
            const data = isPlainRecord(parsedFinal["data"]) ? parsedFinal["data"] : parsedFinal;
            const maybeId =
              data["message_id"] ??
              data["messageId"] ??
              data["id"] ??
              parsedFinal["messageId"] ??
              parsedFinal["id"];
            if (typeof maybeId === "string" && maybeId.trim().length > 0) {
              parsedId = maybeId.trim();
            }
          }
          return {
            messageId: parsedId,
            acceptedAt: deps.now(),
            provider: `agent_mail:${AGENT_MAIL_CLI_COMMAND}`,
          };
        } finally {
          await NodeFSP.rm(tempDir, { recursive: true, force: true }).catch(() => undefined);
        }
      },
    };
  }

  if (config.mode === "gmail-oauth2") {
    if (!config.gmail.clientId || !secrets.gmailClientSecret || !secrets.gmailRefreshToken) {
      throw new BusinessRouteError(
        400,
        "GMAIL_NOT_CONFIGURED",
        "Gmail OAuth2 尚未完成绑定，无法发送早报邮件。",
      );
    }
    const fetchImpl = deps.hooks.fetchFn ?? fetch;
    return {
      send: async (payload: OutboundMailPayload) => {
        const refreshed = await refreshGmailAccessToken(
          fetchImpl,
          config.gmail.clientId,
          secrets.gmailClientSecret!,
          secrets.gmailRefreshToken!,
        );
        return sendViaGmailApi(
          fetchImpl,
          deps.now,
          refreshed.accessToken,
          config.gmail.boundEmail || "me",
          `${BRAND.appName} Overnight Factory`,
          payload,
        );
      },
    };
  }

  const smtpUser = config.imapSmtp.smtpUsername || config.imapSmtp.email;
  const smtpPass =
    config.imapSmtp.useSeparateSmtpPassword === false
      ? secrets.imapPassword || ""
      : secrets.smtpPassword || secrets.imapPassword || "";
  if (!config.imapSmtp.smtpHost || !smtpUser || !smtpPass) {
    throw new BusinessRouteError(
      400,
      "SMTP_NOT_CONFIGURED",
      "SMTP 主机、邮箱账号或授权码尚未完整配置，无法发送早报邮件。",
    );
  }
  const sendSmtp = deps.hooks.sendSmtp ?? defaultSendSmtpMail;
  return {
    send: (payload: OutboundMailPayload) =>
      sendSmtp(
        {
          host: config.imapSmtp.smtpHost,
          port: config.imapSmtp.smtpPort,
          secure: config.imapSmtp.smtpSecure,
          username: smtpUser,
          password: smtpPass,
          fromAddress: config.imapSmtp.email || smtpUser,
          fromName: config.imapSmtp.fromName,
        },
        payload,
      ),
  };
}

async function sniffFileMagicImageAsync(filePath: string) {
  try {
    const fh = await NodeFSP.open(filePath, "r");
    try {
      const header = Buffer.alloc(16);
      const { bytesRead } = await fh.read(header, 0, 16, 0);
      return bytesRead >= 12
        ? detectRasterImageFromMagicBytes(header.subarray(0, bytesRead))
        : null;
    } finally {
      await fh.close();
    }
  } catch {
    return null;
  }
}

export async function createInboundAdapterForConfig(
  deps: MailChannelAdapterDeps,
  config: OvernightFactoryPersistedConfig,
  secrets: ResolvedOvernightSecrets,
): Promise<MailInboundAdapter> {
  if (deps.hooks.createInboundAdapter) {
    const injected = deps.hooks.createInboundAdapter(config, secrets);
    if (injected) return injected;
  }

  if (config.emailProvider === "agent_mail") {
    const cliPath = await deps.agentMail.resolveCliPath(true);
    if (!cliPath) {
      throw new BusinessRouteError(
        400,
        "AGENT_MAIL_CLI_NOT_INSTALLED",
        `未检测到 ${AGENT_MAIL_CLI_COMMAND}，请先在邮箱设置中一键安装 ${AGENT_MAIL_NPM_PACKAGE}。`,
      );
    }
    let authorizedEmail =
      config.agentMailAddress || deps.agentMail.getCachedProbe()?.authorizedEmail || "";
    if (!authorizedEmail) {
      const probed = await deps.agentMail.probeStatus({
        force: true,
        timeoutMs: AGENT_MAIL_STATUS_TIMEOUT_MS,
        persistOnSuccess: true,
      });
      authorizedEmail = probed.authorizedEmail ?? "";
    }
    if (!authorizedEmail) {
      throw new BusinessRouteError(
        400,
        "AGENT_MAIL_NOT_AUTHORIZED",
        "Agent 邮箱尚未完成 OAuth 授权，请先完成授权后再拉取邮件。",
      );
    }
    return {
      mode: "imap",
      pollIncremental: async () => {
        const res = await deps.agentMail.runCli(
          cliPath,
          ["message", "+list", "--dir", "inbox", "--limit", "20"],
          AGENT_MAIL_CLI_OP_TIMEOUT_MS,
        );
        if (res.exitCode !== 0) {
          const detail = sanitizeAgentMailOutput(
            res.stderr || res.stdout || res.errorMessage || "",
            320,
          );
          throw new BusinessRouteError(
            502,
            "AGENT_MAIL_POLL_FAILED",
            `通过 ${AGENT_MAIL_CLI_COMMAND} 拉取邮件失败（退出码 ${res.exitCode}）：${detail || "请检查授权状态"}`,
          );
        }
        const listed = parseAgentMailListMessages(res.stdout);
        const triggerTag = config.strategy.triggerTag || "#factory";
        const effectiveIntakeMode =
          config.strategy.emailIntakeMode ??
          deps.chiefManager?.getUnifiedPolicy().channels.emailIntakeMode ??
          "unified_chief";
        // Hydrate full message body + attachments via `message +read --id <id>` for ALL valid
        // unprocessed messageIds.
        const hydrated: InboundEmailMessage[] = [];
        for (const msg of listed) {
          const hasRealMessageId =
            typeof msg.messageId === "string" &&
            msg.messageId.trim().length > 0 &&
            !msg.messageId.startsWith("agent-mail-");
          const shouldHydrate =
            hasRealMessageId &&
            !deps.persistence.isInboundEmailStaleOrProcessed(msg) &&
            (matchesFactoryTrigger(msg, triggerTag) || effectiveIntakeMode === "unified_chief");
          if (shouldHydrate) {
            try {
              const readRes = await deps.agentMail.runCli(
                cliPath,
                ["message", "+read", "--id", msg.messageId],
                AGENT_MAIL_CLI_OP_TIMEOUT_MS,
              );
              if (readRes.exitCode === 0) {
                const parsedRead = extractJsonFromCliOutput(readRes.stdout);
                if (isPlainRecord(parsedRead)) {
                  const data = isPlainRecord(parsedRead["data"]) ? parsedRead["data"] : parsedRead;
                  const bodyFmt =
                    typeof data["body_format"] === "string"
                      ? data["body_format"].toUpperCase()
                      : "PLAIN";
                  const explicitText =
                    typeof data["text"] === "string"
                      ? data["text"]
                      : typeof data["textBody"] === "string"
                        ? data["textBody"]
                        : typeof data["plain"] === "string"
                          ? data["plain"]
                          : undefined;
                  const explicitHtml =
                    typeof data["html"] === "string"
                      ? data["html"]
                      : typeof data["htmlBody"] === "string"
                        ? data["htmlBody"]
                        : undefined;
                  const rawBody = typeof data["body"] === "string" ? data["body"] : undefined;
                  const resolvedTextBody =
                    explicitText ??
                    (rawBody !== undefined && bodyFmt !== "HTML" ? rawBody : undefined);
                  const resolvedHtmlBody =
                    explicitHtml ??
                    (rawBody !== undefined && bodyFmt === "HTML" ? rawBody : undefined);
                  const fullTo = extractAgentMailAddressList(data["to"]);
                  const fullFrom = extractAgentMailAddressFromField(data["from"]);
                  const rawInReplyTo =
                    typeof data["in_reply_to"] === "string"
                      ? data["in_reply_to"].trim()
                      : typeof data["inReplyTo"] === "string"
                        ? data["inReplyTo"].trim()
                        : undefined;
                  const rawRefs = Array.isArray(data["references"])
                    ? data["references"].filter(
                        (r): r is string => typeof r === "string" && r.trim().length > 0,
                      )
                    : typeof data["references"] === "string"
                      ? data["references"].split(/\s+/).filter(Boolean)
                      : undefined;
                  const rawAtts = Array.isArray(data["attachments"]) ? data["attachments"] : [];
                  const parsedAtts: InboundMediaAttachment[] = [];

                  let stagingDir: string | null = null;
                  const ensureStagingDirAsync = async (): Promise<string> => {
                    if (stagingDir) return stagingDir;
                    const root = NodePath.join(NodeOS.tmpdir(), "prismux-mail-inbound");
                    try {
                      await NodeFSP.mkdir(root, { recursive: true });
                      // Opportunistically prune staging folders older than 24h
                      const cutoffMs = Date.now() - 24 * 60 * 60_000;
                      const entries = await NodeFSP.readdir(root, { withFileTypes: true });
                      for (const entry of entries) {
                        if (!entry.isDirectory()) continue;
                        const full = NodePath.join(root, entry.name);
                        try {
                          const stat = await NodeFSP.stat(full);
                          if (stat.mtimeMs < cutoffMs) {
                            await NodeFSP.rm(full, { recursive: true, force: true });
                          }
                        } catch {
                          // Ignore transient prune failures
                        }
                      }
                    } catch {
                      // Best-effort cleanup
                    }
                    const safeMsgKey = msg.messageId.replace(/[^a-zA-Z0-9_-]+/g, "_").slice(0, 64);
                    stagingDir = NodePath.join(
                      root,
                      `${safeMsgKey || "msg"}-${NodeCrypto.randomUUID().slice(0, 8)}`,
                    );
                    await NodeFSP.mkdir(stagingDir, { recursive: true });
                    return stagingDir;
                  };

                  // 1. Hydrate normal attachments (download via `agently-cli attachment +download` when only `attachment_id` is returned)
                  for (
                    let attIdx = 0;
                    attIdx < rawAtts.length && parsedAtts.length < MAX_INBOUND_MAIL_ATTACHMENTS;
                    attIdx += 1
                  ) {
                    const rawAtt = rawAtts[attIdx];
                    if (!isPlainRecord(rawAtt)) continue;
                    let attName =
                      (typeof rawAtt["filename"] === "string" && rawAtt["filename"].trim()) ||
                      (typeof rawAtt["name"] === "string" && rawAtt["name"].trim()) ||
                      `attachment-${attIdx + 1}.bin`;
                    let attMime =
                      (typeof rawAtt["content_type"] === "string" &&
                        rawAtt["content_type"].trim()) ||
                      (typeof rawAtt["mime_type"] === "string" && rawAtt["mime_type"].trim()) ||
                      (typeof rawAtt["mimeType"] === "string" && rawAtt["mimeType"].trim()) ||
                      "application/octet-stream";
                    const attUrl =
                      (typeof rawAtt["download_url"] === "string" &&
                        rawAtt["download_url"].trim()) ||
                      (typeof rawAtt["url"] === "string" && rawAtt["url"].trim()) ||
                      undefined;
                    const attBase64 =
                      (typeof rawAtt["content_base64"] === "string" &&
                        rawAtt["content_base64"].trim()) ||
                      (typeof rawAtt["base64"] === "string" && rawAtt["base64"].trim()) ||
                      undefined;
                    let attLocalPath =
                      (typeof rawAtt["local_path"] === "string" && rawAtt["local_path"].trim()) ||
                      (typeof rawAtt["path"] === "string" && rawAtt["path"].trim()) ||
                      undefined;
                    const attId =
                      (typeof rawAtt["attachment_id"] === "string" &&
                        rawAtt["attachment_id"].trim()) ||
                      (typeof rawAtt["attachmentId"] === "string" &&
                        rawAtt["attachmentId"].trim()) ||
                      (typeof rawAtt["id"] === "string" && rawAtt["id"].trim()) ||
                      undefined;
                    const rawSize = rawAtt["size"];
                    let attSizeBytes =
                      typeof rawSize === "number" && Number.isFinite(rawSize)
                        ? rawSize
                        : typeof rawSize === "string" && /^\d+$/.test(rawSize.trim())
                          ? Number.parseInt(rawSize.trim(), 10)
                          : undefined;

                    // Download via `agently-cli attachment +download` when only `attachment_id` is available
                    if (
                      !attLocalPath &&
                      !attBase64 &&
                      attId &&
                      (attSizeBytes === undefined || attSizeBytes <= MAX_DOWNLOAD_ATTACHMENT_BYTES)
                    ) {
                      try {
                        const baseDir = await ensureStagingDirAsync();
                        const relSubDir = `att-${attIdx + 1}`;
                        const absSubDir = NodePath.join(baseDir, relSubDir);
                        await NodeFSP.mkdir(absSubDir, { recursive: true });
                        const dlRes = await deps.agentMail.runCli(
                          cliPath,
                          [
                            "attachment",
                            "+download",
                            "--msg",
                            msg.messageId,
                            "--att",
                            attId,
                            "--output",
                            `./${relSubDir}`,
                          ],
                          AGENT_MAIL_CLI_OP_TIMEOUT_MS,
                          { cwd: baseDir },
                        );
                        if (dlRes.exitCode === 0) {
                          const dlJson = extractJsonFromCliOutput(dlRes.stdout);
                          const dlData =
                            isPlainRecord(dlJson) && isPlainRecord(dlJson["data"])
                              ? dlJson["data"]
                              : isPlainRecord(dlJson)
                                ? dlJson
                                : null;
                          const savedTo =
                            dlData &&
                            typeof dlData["saved_to"] === "string" &&
                            dlData["saved_to"].trim()
                              ? dlData["saved_to"].trim()
                              : undefined;
                          if (savedTo && (await pathExistsAsync(savedTo))) {
                            attLocalPath = savedTo;
                          } else {
                            // Fallback: pick first file materialized inside relSubDir
                            const entries = await NodeFSP.readdir(absSubDir, {
                              withFileTypes: true,
                            });
                            const firstFile = entries.find((e) => e.isFile());
                            if (firstFile) {
                              attLocalPath = NodePath.join(absSubDir, firstFile.name);
                            }
                          }
                          if (attLocalPath && attSizeBytes === undefined) {
                            try {
                              attSizeBytes = (await NodeFSP.stat(attLocalPath)).size;
                            } catch {
                              // Ignore stat errors
                            }
                          }
                        }
                      } catch {
                        // Best-effort download; keep metadata fallback so user sees diagnostic note
                      }
                    }

                    if (
                      attLocalPath &&
                      (!attMime || attMime.toLowerCase() === "application/octet-stream")
                    ) {
                      const detected = await sniffFileMagicImageAsync(attLocalPath);
                      if (detected) {
                        attMime = detected.mimeType;
                        if (!/\.(?:png|jpe?g|gif|webp)$/i.test(attName)) {
                          attName = `${attName}${detected.ext}`;
                        }
                      }
                    }

                    const kind: InboundMediaAttachment["kind"] = attMime.startsWith("image/")
                      ? "image"
                      : attMime.startsWith("video/")
                        ? "video"
                        : attMime.startsWith("audio/")
                          ? "audio"
                          : "file";
                    parsedAtts.push({
                      kind,
                      name: attName,
                      mimeType: attMime,
                      ...(attSizeBytes !== undefined ? { sizeBytes: attSizeBytes } : {}),
                      ...(attLocalPath ? { localPath: attLocalPath } : {}),
                      ...(attBase64 ? { base64: attBase64 } : {}),
                      ...(attUrl ? { url: attUrl } : {}),
                    });
                  }

                  // 2. Hydrate inline images embedded directly inside fresh HTML body
                  // (e.g. QQ Mail `<img src="https://wx.mail.qq.com/download/download?..." image-inside-content="1">`)
                  if (resolvedHtmlBody && parsedAtts.length < MAX_INBOUND_MAIL_ATTACHMENTS) {
                    const inlineImages = extractFreshHtmlInlineImages(
                      resolvedHtmlBody,
                      MAX_INBOUND_MAIL_ATTACHMENTS - parsedAtts.length,
                    );
                    for (let inlineIdx = 0; inlineIdx < inlineImages.length; inlineIdx += 1) {
                      const inline = inlineImages[inlineIdx]!;
                      if (inline.kind === "data_uri" && inline.base64 && inline.mimeType) {
                        parsedAtts.push({
                          kind: "image",
                          name: inline.suggestedName,
                          mimeType: inline.mimeType,
                          base64: inline.base64,
                        });
                        continue;
                      }
                      if (inline.kind === "url") {
                        try {
                          const resp = await fetch(inline.src, {
                            signal: AbortSignal.timeout(10_000),
                          });
                          if (!resp.ok) continue;
                          const contentLen = Number(resp.headers.get("content-length") ?? "NaN");
                          if (Number.isFinite(contentLen) && contentLen > MAX_INLINE_IMAGE_BYTES) {
                            continue;
                          }
                          const bytes = new Uint8Array(await resp.arrayBuffer());
                          if (bytes.byteLength === 0 || bytes.byteLength > MAX_INLINE_IMAGE_BYTES) {
                            continue;
                          }
                          const detected = detectRasterImageFromMagicBytes(bytes);
                          if (!detected) {
                            // Skip non-image responses (e.g. auth HTML pages or SVG icons)
                            continue;
                          }
                          const baseDir = await ensureStagingDirAsync();
                          const safeBase =
                            inline.suggestedName.replace(/[\r\n\t/\\<>:"|?*]+/g, "_").trim() ||
                            `inline-image-${inlineIdx + 1}`;
                          const finalName = /\.(?:png|jpe?g|gif|webp)$/i.test(safeBase)
                            ? safeBase
                            : `${safeBase}${detected.ext}`;
                          const localPath = NodePath.join(
                            baseDir,
                            `inline-${inlineIdx + 1}-${finalName}`,
                          );
                          await writeFileAtomic(localPath, bytes);
                          parsedAtts.push({
                            kind: "image",
                            name: finalName,
                            mimeType: detected.mimeType,
                            sizeBytes: bytes.byteLength,
                            localPath,
                          });
                        } catch {
                          // Best-effort inline image fetch; skip unreachable remote images silently
                        }
                      }
                    }
                  }
                  const readReceivedAt = parseAgentMailTimestampMs(
                    data["created_at"] ??
                      data["received_at"] ??
                      data["receivedAt"] ??
                      data["sent_at"] ??
                      data["sentAt"] ??
                      data["date"] ??
                      data["send_time"] ??
                      data["receive_time"] ??
                      data["timestamp"] ??
                      data["time"],
                  );
                  const hydratedMsg = {
                    ...msg,
                    ...(fullFrom ? { from: fullFrom } : {}),
                    ...(fullTo.length > 0 ? { to: fullTo } : {}),
                    ...(resolvedTextBody !== undefined ? { textBody: resolvedTextBody } : {}),
                    ...(resolvedHtmlBody !== undefined ? { htmlBody: resolvedHtmlBody } : {}),
                    ...(parsedAtts.length > 0 ? { attachments: parsedAtts } : {}),
                    ...(rawInReplyTo ? { inReplyTo: rawInReplyTo } : {}),
                    ...(rawRefs && rawRefs.length > 0 ? { references: rawRefs } : {}),
                    ...(msg.receivedAt === undefined && Number.isFinite(readReceivedAt)
                      ? { receivedAt: readReceivedAt }
                      : {}),
                  } as InboundEmailMessage;
                  hydrated.push(hydratedMsg);
                  continue;
                }
              }
            } catch {
              // Fall back to snippet when `+read` fails
            }
          }
          hydrated.push(msg);
        }
        return {
          messages: hydrated,
        };
      },
    };
  }

  if (config.mode === "gmail-oauth2") {
    if (!config.gmail.clientId || !secrets.gmailClientSecret || !secrets.gmailRefreshToken) {
      throw new BusinessRouteError(
        400,
        "GMAIL_NOT_CONFIGURED",
        "Gmail OAuth2 尚未绑定，请先完成浏览器 OAuth 登录。",
      );
    }
    const intakeMode =
      config.strategy.emailIntakeMode ??
      deps.chiefManager?.getUnifiedPolicy().channels.emailIntakeMode ??
      "unified_chief";
    return new GmailOAuth2InboundAdapter({
      userEmail: config.gmail.boundEmail || "me",
      clientId: config.gmail.clientId,
      clientSecret: secrets.gmailClientSecret,
      refreshToken: secrets.gmailRefreshToken,
      includeAllInbox: intakeMode === "unified_chief",
      ...(secrets.gmailAccessToken ? { accessToken: secrets.gmailAccessToken } : {}),
      ...(config.gmail.lastHistoryId ? { initialHistoryId: config.gmail.lastHistoryId } : {}),
      ...(deps.hooks.fetchFn ? { fetchFn: deps.hooks.fetchFn } : {}),
    });
  }

  const imapUser = config.imapSmtp.imapUsername || config.imapSmtp.email;
  const imapPass = secrets.imapPassword ?? "";
  if (!config.imapSmtp.imapHost || !imapUser || !imapPass) {
    throw new BusinessRouteError(
      400,
      "IMAP_NOT_CONFIGURED",
      "IMAP 主机、邮箱账号或授权码尚未完整配置，无法拉取邮件。",
    );
  }
  return new ImapIdleInboundAdapter({
    host: config.imapSmtp.imapHost,
    port: config.imapSmtp.imapPort,
    secure: config.imapSmtp.imapSecure,
    username: imapUser,
    password: imapPass,
    mailbox: config.imapSmtp.mailbox,
  });
}

export async function sendTestMorningReportAction(
  deps: MailChannelAdapterDeps,
  rawBody: unknown,
  trustedCallerScope: CallerScope,
): Promise<OvernightTestReportResult> {
  assertOwnerChief(trustedCallerScope, "/v1/overnight/send-test-report");
  const body = isPlainRecord(rawBody) ? rawBody : {};
  const storedSecrets = await deps.readSecrets();
  const { config, secrets } = resolveEffectiveMailInput(
    deps.persistence.config,
    storedSecrets,
    body,
  );

  if (config.emailProvider === "agent_mail" && !config.agentMailAddress) {
    await deps.agentMail.probeStatus({
      force: false,
      timeoutMs: AGENT_MAIL_SNAPSHOT_PROBE_TIMEOUT_MS,
      persistOnSuccess: true,
    });
  }

  const explicitRecipient =
    typeof body["recipient"] === "string" ? normalizeTestRecipient(body["recipient"]) : "";
  const defaultRecipient =
    config.testRecipient.trim() ||
    (config.emailProvider === "agent_mail"
      ? config.agentMailAddress ||
        deps.agentMail.getCachedProbe()?.authorizedEmail ||
        config.strategy.allowedSenders[0] ||
        ""
      : config.mode === "gmail-oauth2"
        ? config.gmail.boundEmail || config.strategy.allowedSenders[0] || ""
        : config.imapSmtp.email || config.strategy.allowedSenders[0] || "");
  const recipient = explicitRecipient || defaultRecipient;
  if (!isValidTestRecipientEmail(recipient)) {
    throw new BusinessRouteError(
      400,
      "RECIPIENT_MISSING",
      "请先配置绑定邮箱或填写测试收件人邮箱地址。",
    );
  }

  if (
    isValidTestRecipientEmail(explicitRecipient) &&
    explicitRecipient !== deps.persistence.config.testRecipient
  ) {
    deps.persistence.config.testRecipient = explicitRecipient;
    await deps.persistence.persistConfig();
    await deps.persistence.flushAll();
    deps.onConfigChanged?.();
  }

  const sampleThreadId = `overnight-test-${deps.now()}`;
  const sampleReport: FactoryMorningReport = {
    jobId: `fac-test-${deps.now()}`,
    threadId: sampleThreadId,
    branchName: "factory/test-morning-report",
    repoName: config.strategy.targetWorkspaceDir
      ? NodePath.basename(config.strategy.targetWorkspaceDir)
      : BRAND.appName,
    summary:
      "这是一封来自 Prismux 夜间全自动工场的连通性测试完工早报，用于验证 HTML 样式、Diff 高亮与桌面端深度链接唤醒。",
    changedFilesCount: 2,
    changedFiles: [
      { path: "src/overnight/demo.ts", status: "modified", additions: 14, deletions: 2 },
      { path: "src/overnight/demo.test.ts", status: "added", additions: 28, deletions: 0 },
    ],
    diff: [
      "diff --git a/src/overnight/demo.ts b/src/overnight/demo.ts",
      "@@ -1,3 +1,5 @@",
      " export function overnightReady() {",
      "-  return false;",
      "+  return true;",
      " }",
    ].join("\n"),
    testCommand: "pnpm test",
    testOutput: "✔ Overnight Factory mail pipeline verified (2/2 passed)",
    testPassed: true,
    reviewComments: [
      "[Review OK] 测试早报演练通过：隔离 Worktree 本地分支模式生效，未自动推送远端。",
    ],
    deepLink: buildReviewDeepLink(sampleThreadId),
    tokenStats: {
      inputTokens: 1280,
      outputTokens: 420,
      totalTokens: 1700,
      estimatedCostUsd: 0.0042,
      model: config.strategy.agentModel || config.strategy.agentProvider,
    },
  };

  const html = deps.overnightFactory.renderMorningReportHtml(sampleReport);
  const subject = `[${BRAND.appName} 夜间工场] 测试完工早报 · 通道验证成功`;
  const mailer = await createMailerForConfig(deps, config, secrets);
  const receipt = await mailer.send({
    to: [recipient],
    subject,
    html,
    text: `${sampleReport.summary}\n审阅链接：${sampleReport.deepLink}`,
  });

  await deps.persistence.flushAll();

  return {
    ok: true,
    messageId: receipt.messageId,
    recipient,
    testRecipient: deps.persistence.config.testRecipient,
    provider: receipt.provider,
    sentAt: receipt.acceptedAt,
    subject,
    htmlPreviewLength: html.length,
    message: `测试早报已成功发送至 ${recipient}（通道 ${receipt.provider}）。`,
  };
}
