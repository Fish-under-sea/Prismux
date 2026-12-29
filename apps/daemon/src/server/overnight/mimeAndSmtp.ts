import * as NodeCrypto from "node:crypto";
import * as NodeNet from "node:net";
import * as NodeTls from "node:tls";
import type { OutboundMailReceipt } from "../../workflows/OvernightFactory.js";
import { extractEmailAddress } from "./presetsAndConfig.js";
import type {
  ImapProbeParams,
  OutboundEmailMimeAttachment,
  OutboundMailPayloadWithAttachments,
  OvernightMailProbeChannelResult,
  SmtpConfigParams,
} from "./types.js";

function escapeImapQuoted(value: string): string {
  return `"${value.replaceAll("\\", "\\\\").replaceAll('"', '\\"')}"`;
}

function encodeMimeHeaderUtf8(value: string): string {
  if (/^[\x20-\x7e]*$/.test(value)) {
    return value.replace(/[\r\n]+/g, " ");
  }
  return `=?UTF-8?B?${Buffer.from(value, "utf8").toString("base64")}?=`;
}

function encodeRfc2231Utf8Value(value: string): string {
  const utf8 = Buffer.from(value, "utf8");
  let encoded = "";
  for (const byte of utf8) {
    // RFC 5987 / 2231 attr-char
    const isAttrChar =
      (byte >= 0x30 && byte <= 0x39) ||
      (byte >= 0x41 && byte <= 0x5a) ||
      (byte >= 0x61 && byte <= 0x7a) ||
      byte === 0x2d ||
      byte === 0x2e ||
      byte === 0x5f;
    encoded += isAttrChar
      ? String.fromCharCode(byte)
      : `%${byte.toString(16).toUpperCase().padStart(2, "0")}`;
  }
  return `UTF-8''${encoded}`;
}

function formatMimeFilenameParams(filename: string): {
  readonly nameParam: string;
  readonly dispositionParams: string;
} {
  const safeName = filename.replace(/[\r\n\0]+/g, "_").trim() || "attachment.bin";
  if (/^[\x20-\x7e]*$/.test(safeName)) {
    const escaped = safeName.replaceAll("\\", "\\\\").replaceAll('"', '\\"');
    return {
      nameParam: `name="${escaped}"`,
      dispositionParams: `filename="${escaped}"`,
    };
  }
  const encoded2047 = encodeMimeHeaderUtf8(safeName);
  const encoded2231 = encodeRfc2231Utf8Value(safeName);
  return {
    nameParam: `name="${encoded2047}"`,
    dispositionParams: `filename="${encoded2047}"; filename*=${encoded2231}`,
  };
}

export function buildRfc2822MimeMessage(input: {
  fromAddress: string;
  fromName?: string;
  to: readonly string[];
  subject: string;
  html: string;
  text?: string;
  messageId: string;
  inReplyTo?: string;
  references?: readonly string[];
  attachments?: ReadonlyArray<OutboundEmailMimeAttachment>;
}): string {
  const altBoundary = `pmx-alt-${NodeCrypto.randomUUID().replaceAll("-", "")}`;
  const hasAttachments = Array.isArray(input.attachments) && input.attachments.length > 0;
  const mixedBoundary = hasAttachments
    ? `pmx-mixed-${NodeCrypto.randomUUID().replaceAll("-", "")}`
    : "";
  const stripHeaderCrlf = (value: string): string => value.replace(/[\r\n]+/g, " ").trim();
  const safeFromAddress = stripHeaderCrlf(input.fromAddress);
  const safeToList = input.to
    .map((addr) => stripHeaderCrlf(addr))
    .filter((addr) => addr.length > 0);
  const safeMessageId = stripHeaderCrlf(input.messageId);
  const fromHeader =
    input.fromName && input.fromName.trim().length > 0
      ? `${encodeMimeHeaderUtf8(input.fromName.trim())} <${safeFromAddress}>`
      : `<${safeFromAddress}>`;
  const plainText =
    input.text ??
    input.html
      .replace(/<style[\s\S]*?<\/style>/gi, " ")
      .replace(/<[^>]+>/g, " ")
      .replace(/\s+/g, " ")
      .trim();

  const headers: string[] = [
    `From: ${fromHeader}`,
    `To: ${safeToList.join(", ")}`,
    `Subject: ${encodeMimeHeaderUtf8(input.subject)}`,
    `Date: ${new Date().toUTCString()}`,
    `Message-ID: <${safeMessageId}>`,
    "MIME-Version: 1.0",
    hasAttachments
      ? `Content-Type: multipart/mixed; boundary="${mixedBoundary}"`
      : `Content-Type: multipart/alternative; boundary="${altBoundary}"`,
  ];
  if (input.inReplyTo) {
    const safeInReplyTo = stripHeaderCrlf(input.inReplyTo);
    if (safeInReplyTo.length > 0) {
      headers.push(`In-Reply-To: ${safeInReplyTo}`);
    }
  }
  if (input.references && input.references.length > 0) {
    const safeRefs = input.references
      .map((ref) => stripHeaderCrlf(ref))
      .filter((ref) => ref.length > 0);
    if (safeRefs.length > 0) {
      headers.push(`References: ${safeRefs.join(" ")}`);
    }
  }

  const textB64 = Buffer.from(plainText, "utf8").toString("base64");
  const htmlB64 = Buffer.from(input.html, "utf8").toString("base64");
  const wrap76 = (b64: string): string => b64.replace(/.{1,76}/g, "$&\r\n").trimEnd();

  const altPartLines: string[] = [
    `--${altBoundary}`,
    'Content-Type: text/plain; charset="utf-8"',
    "Content-Transfer-Encoding: base64",
    "",
    wrap76(textB64),
    "",
    `--${altBoundary}`,
    'Content-Type: text/html; charset="utf-8"',
    "Content-Transfer-Encoding: base64",
    "",
    wrap76(htmlB64),
    "",
    `--${altBoundary}--`,
  ];

  if (!hasAttachments) {
    return [...headers, "", ...altPartLines, ""].join("\r\n");
  }

  const lines: string[] = [
    ...headers,
    "",
    `--${mixedBoundary}`,
    `Content-Type: multipart/alternative; boundary="${altBoundary}"`,
    "",
    ...altPartLines,
    "",
  ];

  for (const att of input.attachments!) {
    const cleanMime = (att.mimeType || "application/octet-stream").replace(/[\r\n]+/g, "").trim();
    const { nameParam, dispositionParams } = formatMimeFilenameParams(att.filename);
    const attB64 = att.content.toString("base64");
    lines.push(
      `--${mixedBoundary}`,
      `Content-Type: ${cleanMime}; ${nameParam}`,
      `Content-Disposition: attachment; ${dispositionParams}`,
      "Content-Transfer-Encoding: base64",
      "",
      wrap76(attB64),
      "",
    );
  }

  lines.push(`--${mixedBoundary}--`, "");
  return lines.join("\r\n");
}

export function dotStuffSmtpBody(rawMessage: string): string {
  const normalized = rawMessage.replace(/\r?\n/g, "\r\n");
  return normalized
    .split("\r\n")
    .map((line) => (line.startsWith(".") ? `.${line}` : line))
    .join("\r\n");
}

function formatImapDiagnosticError(
  err: unknown,
  params: Pick<ImapProbeParams, "host" | "port" | "secure">,
): { message: string; hint?: string } {
  const raw = err instanceof Error ? err.message : String(err);
  const lower = raw.toLowerCase();
  if (lower.includes("wrong version number") || lower.includes("packet length too long")) {
    return {
      message: `IMAP TLS 协议与端口不匹配（${params.host}:${params.port}）：${raw}`,
      hint: "端口 993 需开启 SSL/TLS，端口 143 需关闭隐式 SSL/TLS。",
    };
  }
  if (lower.includes("enotfound") || lower.includes("getaddrinfo")) {
    return {
      message: `无法解析 IMAP 服务器域名 ${params.host}`,
      hint: "请检查 IMAP 服务器主机地址拼写及本机 DNS/网络连接。",
    };
  }
  if (lower.includes("econnrefused")) {
    return {
      message: `IMAP 服务器拒绝连接（${params.host}:${params.port}）`,
      hint: "请核对 IMAP 端口（通常为 993）与防火墙设置。",
    };
  }
  if (lower.includes("超时") || lower.includes("etimedout")) {
    return {
      message: `连接 IMAP 服务器超时（${params.host}:${params.port}）`,
      hint: "请检查网络/代理连通性，并确认 993 端口开启 SSL/TLS。",
    };
  }
  if (
    lower.includes("login") ||
    lower.includes("auth") ||
    lower.includes("unsafe login") ||
    lower.includes("no")
  ) {
    return {
      message: raw,
      hint: "请确认已在邮箱网页端开启 IMAP/SMTP 服务，并填写「客户端授权码 / 应用专用密码」（而非网页登录密码）。",
    };
  }
  return { message: raw };
}

function formatSmtpDiagnosticError(
  err: unknown,
  params: Pick<SmtpConfigParams, "host" | "port" | "secure">,
): { message: string; hint?: string } {
  const raw = err instanceof Error ? err.message : String(err);
  const lower = raw.toLowerCase();
  if (lower.includes("wrong version number") || lower.includes("packet length too long")) {
    return {
      message: `SMTP SSL/TLS 与端口不匹配（${params.host}:${params.port}）`,
      hint: "465 端口需开启 SSL/TLS，587 端口需关闭 SSL/TLS（自动走 STARTTLS 升级）。",
    };
  }
  if (
    lower.includes("535") ||
    lower.includes("authentication failed") ||
    lower.includes("auth fail") ||
    lower.includes("login fail")
  ) {
    return {
      message: `SMTP 认证失败 (535)：${raw}`,
      hint: "请使用邮箱「客户端授权码 / 16 位应用专用密码」（勿用网页登录密码），并确认邮箱已开启 SMTP 服务；如未启用独立 SMTP 密码请关闭「独立 SMTP 授权码」开关。",
    };
  }
  if (
    lower.includes("553") ||
    lower.includes("501") ||
    lower.includes("mail from must equal") ||
    lower.includes("same as authorization user")
  ) {
    return {
      message: `发件人地址与 SMTP 认证账号不一致：${raw}`,
      hint: "QQ / 网易（163/126）邮箱要求发件邮箱地址与 SMTP 登录账号完全一致，请保持两者相同。",
    };
  }
  if (lower.includes("530") || lower.includes("starttls")) {
    return {
      message: `SMTP 服务器要求 TLS 加密连接：${raw}`,
      hint: "请开启 SSL/TLS（端口 465）或使用支持 STARTTLS 的 587 端口。",
    };
  }
  if (lower.includes("enotfound") || lower.includes("getaddrinfo")) {
    return {
      message: `无法解析 SMTP 服务器域名 ${params.host}`,
      hint: "请检查 SMTP 服务器主机地址拼写及本机 DNS/网络连接。",
    };
  }
  if (lower.includes("econnrefused")) {
    return {
      message: `SMTP 服务器拒绝连接（${params.host}:${params.port}）`,
      hint: "请核对 SMTP 端口（常见为 465 SSL 或 587 STARTTLS）与网络防火墙。",
    };
  }
  if (lower.includes("超时") || lower.includes("etimedout")) {
    return {
      message: `连接 SMTP 服务器超时（${params.host}:${params.port}）`,
      hint: "465 端口必须开启 SSL/TLS、587 端口需关闭隐式 SSL（走 STARTTLS）；同时请检查代理或防火墙是否拦截发信端口。",
    };
  }
  return { message: raw };
}

function isStrictFromMatchSmtpHost(host: string): boolean {
  const lower = host.trim().toLowerCase();
  return (
    lower.endsWith("qq.com") ||
    lower.endsWith("163.com") ||
    lower.endsWith("126.com") ||
    lower.endsWith("yeah.net") ||
    lower.endsWith("sina.com") ||
    lower.endsWith("aliyun.com")
  );
}

export function resolveEffectiveSmtpFromAddress(
  params: Pick<SmtpConfigParams, "host" | "username" | "fromAddress">,
): string {
  const normalizedUser = extractEmailAddress(params.username);
  const normalizedFrom = extractEmailAddress(params.fromAddress);
  if (isStrictFromMatchSmtpHost(params.host) && normalizedUser.includes("@")) {
    return normalizedUser;
  }
  if (normalizedFrom.includes("@")) {
    return normalizedFrom;
  }
  return normalizedUser || normalizedFrom;
}

/**
 * Probes IMAP TLS/TCP connectivity, authenticates with LOGIN, selects the mailbox,
 * and logs out cleanly. Never exposes credentials in error strings.
 */
export async function defaultProbeImapConnection(
  params: ImapProbeParams,
): Promise<OvernightMailProbeChannelResult> {
  const startedAt = Date.now();
  const timeoutMs = params.timeoutMs ?? 10_000;
  if (!params.host.trim()) {
    return {
      ok: false,
      latencyMs: 0,
      message: "未填写 IMAP 服务器主机地址。",
      hint: "请选择邮箱预设或手动填写 IMAP 主机地址（如 imap.qq.com）。",
    };
  }
  if (!params.username.trim()) {
    return {
      ok: false,
      latencyMs: 0,
      message: "未填写 IMAP 登录账号/邮箱。",
      hint: "请填写完整邮箱地址（例如 you@qq.com）。",
    };
  }
  if (!params.password) {
    return {
      ok: false,
      latencyMs: 0,
      message: "未填写或未保存 IMAP 授权码/密码。",
      hint: "请输入邮箱客户端授权码并点击保存或直接测试。",
    };
  }

  let socket: NodeNet.Socket | NodeTls.TLSSocket | undefined;
  try {
    socket = await new Promise<NodeNet.Socket | NodeTls.TLSSocket>(
      (resolveSocket, rejectSocket) => {
        const s = params.secure
          ? NodeTls.connect({
              host: params.host,
              port: params.port,
              servername: params.host,
            })
          : NodeNet.connect({
              host: params.host,
              port: params.port,
            });
        const timer = setTimeout(() => {
          s.destroy();
          rejectSocket(new Error(`IMAP 连接超时 (${timeoutMs}ms)`));
        }, timeoutMs);
        const onError = (err: Error) => {
          clearTimeout(timer);
          rejectSocket(err);
        };
        s.once("error", onError);
        s.once(params.secure ? "secureConnect" : "connect", () => {
          clearTimeout(timer);
          s.off("error", onError);
          resolveSocket(s);
        });
      },
    );

    socket.setTimeout(timeoutMs);
    let buffer = "";
    const waiters: Array<() => void> = [];
    const notify = () => {
      while (waiters.length > 0) {
        waiters.shift()?.();
      }
    };
    socket.on("data", (chunk: Buffer | string) => {
      buffer += typeof chunk === "string" ? chunk : chunk.toString("utf8");
      notify();
    });
    socket.on("timeout", () => {
      socket?.destroy();
      notify();
    });
    socket.on("close", notify);
    socket.on("error", notify);

    const waitForData = async (remainingMs: number): Promise<void> => {
      if (remainingMs <= 0) return;
      await new Promise<void>((resolveWait) => {
        let done = false;
        const finish = () => {
          if (done) return;
          done = true;
          clearTimeout(timer);
          resolveWait();
        };
        const timer = setTimeout(finish, remainingMs);
        waiters.push(finish);
      });
    };

    const readLine = async (label: string): Promise<string> => {
      const start = Date.now();
      while (!/\r?\n/.test(buffer)) {
        if (socket!.destroyed || socket!.closed) {
          throw new Error(`IMAP 连接在等待 ${label} 时意外关闭。`);
        }
        const remaining = timeoutMs - (Date.now() - start);
        if (remaining <= 0) {
          throw new Error(`IMAP 等待 ${label} 超时。`);
        }
        await waitForData(remaining);
      }
      const idx = buffer.indexOf("\n");
      const line = buffer.slice(0, idx + 1);
      buffer = buffer.slice(idx + 1);
      return line.trim();
    };

    const readTagged = async (tag: string, label: string): Promise<string> => {
      const start = Date.now();
      const pattern = new RegExp(`(?:^|\\r?\\n)${tag} (OK|NO|BAD)[^\\r\\n]*\\r?\\n`);
      while (!pattern.test(buffer)) {
        if (socket!.destroyed || socket!.closed) {
          throw new Error(`IMAP 连接在 ${label} 期间关闭。`);
        }
        const remaining = timeoutMs - (Date.now() - start);
        if (remaining <= 0) {
          throw new Error(`IMAP ${label} 超时。`);
        }
        await waitForData(remaining);
      }
      const match = pattern.exec(buffer)!;
      const endIdx = match.index + match[0].length;
      const chunk = buffer.slice(0, endIdx);
      buffer = buffer.slice(endIdx);
      if (match[1] !== "OK") {
        throw new Error(`IMAP ${label} 失败：${match[0].trim()}`);
      }
      return chunk;
    };

    let seq = 0;
    const sendCmd = async (cmd: string, label: string): Promise<string> => {
      const tag = `P${++seq}`;
      socket!.write(`${tag} ${cmd}\r\n`);
      return readTagged(tag, label);
    };

    await readLine("服务器问候");
    await sendCmd(
      `LOGIN ${escapeImapQuoted(params.username)} ${escapeImapQuoted(params.password)}`,
      "认证登录（请检查账号与邮箱授权码）",
    );
    const selectResp = await sendCmd(
      `SELECT ${escapeImapQuoted(params.mailbox || "INBOX")}`,
      `打开邮箱 ${params.mailbox || "INBOX"}`,
    );
    const existsMatch = /\*\s+(\d+)\s+EXISTS/i.exec(selectResp);
    try {
      await sendCmd("LOGOUT", "退出");
    } catch {
      // ignore logout errors
    }

    const latencyMs = Math.max(1, Date.now() - startedAt);
    const countNote = existsMatch ? `（收件箱共 ${existsMatch[1]} 封邮件）` : "";
    return {
      ok: true,
      latencyMs,
      message: `IMAP 登录与收件箱验证成功${countNote}`,
      detail: `${params.host}:${params.port} (${params.secure ? "TLS" : "TCP"})`,
    };
  } catch (err) {
    const latencyMs = Math.max(1, Date.now() - startedAt);
    const diag = formatImapDiagnosticError(err, params);
    return {
      ok: false,
      latencyMs,
      message: diag.message,
      detail: `${params.host}:${params.port}`,
      ...(diag.hint ? { hint: diag.hint } : {}),
    };
  } finally {
    socket?.destroy();
  }
}

async function runSmtpTransactionOnce(
  params: SmtpConfigParams,
  payload?: OutboundMailPayloadWithAttachments,
): Promise<{ messageId: string; latencyMs: number; usedTls: boolean; authMethod: string }> {
  const startedAt = Date.now();
  const timeoutMs = params.timeoutMs ?? 12_000;
  if (!params.host.trim()) {
    throw new Error("未填写 SMTP 服务器主机地址。");
  }
  if (!params.username.trim()) {
    throw new Error("未填写 SMTP 登录账号/邮箱。");
  }
  if (!params.password) {
    throw new Error("未填写或未保存 SMTP 授权码/密码。");
  }

  let socket: NodeNet.Socket | NodeTls.TLSSocket = await new Promise(
    (resolveSocket, rejectSocket) => {
      const s = params.secure
        ? NodeTls.connect({
            host: params.host,
            port: params.port,
            servername: params.host,
          })
        : NodeNet.connect({
            host: params.host,
            port: params.port,
          });
      const timer = setTimeout(() => {
        s.destroy();
        rejectSocket(new Error(`SMTP 连接超时 (${timeoutMs}ms)`));
      }, timeoutMs);
      const onError = (err: Error) => {
        clearTimeout(timer);
        rejectSocket(err);
      };
      s.once("error", onError);
      s.once(params.secure ? "secureConnect" : "connect", () => {
        clearTimeout(timer);
        s.off("error", onError);
        resolveSocket(s);
      });
    },
  );

  let usedTls = params.secure;
  let buffer = "";
  let waiters: Array<() => void> = [];
  let activeDataHandler: ((chunk: Buffer | string) => void) | null = null;
  let activeNotifyHandler: (() => void) | null = null;

  const notify = () => {
    const pending = waiters;
    waiters = [];
    for (const fn of pending) fn();
  };

  // IMPORTANT: Never call `sock.setEncoding("utf8")` on a plain TCP socket that may be upgraded
  // via STARTTLS — string mode corrupts the subsequent binary TLS handshake in Node.js!
  const attachListeners = (sock: NodeNet.Socket | NodeTls.TLSSocket) => {
    sock.setTimeout(timeoutMs);
    const onData = (chunk: Buffer | string) => {
      buffer += typeof chunk === "string" ? chunk : chunk.toString("utf8");
      notify();
    };
    const onTimeout = () => {
      sock.destroy();
      notify();
    };
    activeDataHandler = onData;
    activeNotifyHandler = notify;
    sock.on("data", onData);
    sock.on("timeout", onTimeout);
    sock.on("close", notify);
    sock.on("error", notify);
  };

  const detachListeners = (sock: NodeNet.Socket | NodeTls.TLSSocket) => {
    if (activeDataHandler) sock.off("data", activeDataHandler);
    if (activeNotifyHandler) {
      sock.off("close", activeNotifyHandler);
      sock.off("error", activeNotifyHandler);
    }
    sock.removeAllListeners("timeout");
    activeDataHandler = null;
    activeNotifyHandler = null;
  };

  attachListeners(socket);

  const waitForData = async (remainingMs: number): Promise<void> => {
    if (remainingMs <= 0) return;
    await new Promise<void>((resolveWait) => {
      let done = false;
      const finish = () => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        resolveWait();
      };
      const timer = setTimeout(finish, remainingMs);
      waiters.push(finish);
    });
  };

  const readResponse = async (label: string): Promise<{ code: number; text: string }> => {
    const start = Date.now();
    const lines: string[] = [];
    while (true) {
      while (!/\r?\n/.test(buffer)) {
        if (socket.destroyed || socket.closed) {
          throw new Error(`SMTP 连接在 ${label} 期间关闭。`);
        }
        const remaining = timeoutMs - (Date.now() - start);
        if (remaining <= 0) {
          throw new Error(`SMTP ${label} 超时。`);
        }
        await waitForData(remaining);
      }
      const nlIdx = buffer.indexOf("\n");
      const line = buffer.slice(0, nlIdx + 1).replace(/\r?\n$/, "");
      buffer = buffer.slice(nlIdx + 1);
      lines.push(line);
      const match = /^(\d{3})([ -])/.exec(line);
      if (match && match[2] === " ") {
        return {
          code: Number.parseInt(match[1]!, 10),
          text: lines.join("\n"),
        };
      }
    }
  };

  const sendCommand = async (
    cmd: string,
    expectedCodes: readonly number[],
    label: string,
  ): Promise<{ code: number; text: string }> => {
    socket.write(`${cmd}\r\n`);
    const resp = await readResponse(label);
    if (!expectedCodes.includes(resp.code)) {
      throw new Error(`SMTP ${label} 失败 (${resp.code})：${resp.text}`);
    }
    return resp;
  };

  const sendEhloOrHelo = async (label: string): Promise<{ code: number; text: string }> => {
    socket.write("EHLO prismux.dev\r\n");
    const resp = await readResponse(label);
    if (resp.code === 250) {
      return resp;
    }
    if (resp.code === 500 || resp.code === 502) {
      return sendCommand("HELO prismux.dev", [250], "HELO");
    }
    throw new Error(`SMTP ${label} 失败 (${resp.code})：${resp.text}`);
  };

  try {
    const greeting = await readResponse("服务器问候");
    if (greeting.code !== 220) {
      throw new Error(`SMTP 问候异常 (${greeting.code})：${greeting.text}`);
    }

    let ehlo = await sendEhloOrHelo("EHLO");

    if (!params.secure && /STARTTLS/i.test(ehlo.text)) {
      await sendCommand("STARTTLS", [220], "STARTTLS");
      const rawPlain = socket;
      detachListeners(rawPlain);
      rawPlain.pause();
      buffer = "";
      socket = await new Promise<NodeTls.TLSSocket>((resolveTls, rejectTls) => {
        const tlsSock = NodeTls.connect({
          socket: rawPlain,
          servername: params.host,
        });
        const timer = setTimeout(() => {
          tlsSock.destroy();
          rejectTls(new Error("SMTP STARTTLS 握手超时。"));
        }, timeoutMs);
        tlsSock.once("error", (err) => {
          clearTimeout(timer);
          rejectTls(err);
        });
        tlsSock.once("secureConnect", () => {
          clearTimeout(timer);
          resolveTls(tlsSock);
        });
      });
      usedTls = true;
      attachListeners(socket);
      ehlo = await sendEhloOrHelo("EHLO (STARTTLS)");
    }

    // Negotiate AUTH method from EHLO capabilities (support both AUTH LOGIN and AUTH PLAIN).
    const authLine = ehlo.text.split(/\r?\n/).find((line) => /^250[- ]AUTH\b/i.test(line)) ?? "";
    const advertisesLogin = /\bLOGIN\b/i.test(authLine);
    const advertisesPlain = /\bPLAIN\b/i.test(authLine);
    const preferPlainOnly = advertisesPlain && !advertisesLogin;

    let authMethod = "LOGIN";
    const runAuthPlain = async (): Promise<void> => {
      authMethod = "PLAIN";
      const token = Buffer.from(`\0${params.username}\0${params.password}`, "utf8").toString(
        "base64",
      );
      await sendCommand(`AUTH PLAIN ${token}`, [235], "SMTP AUTH PLAIN 认证");
    };

    if (preferPlainOnly) {
      await runAuthPlain();
    } else {
      socket.write("AUTH LOGIN\r\n");
      const loginStart = await readResponse("AUTH LOGIN");
      if (loginStart.code === 334) {
        await sendCommand(
          Buffer.from(params.username, "utf8").toString("base64"),
          [334],
          "SMTP 账号验证",
        );
        await sendCommand(
          Buffer.from(params.password, "utf8").toString("base64"),
          [235],
          "SMTP 密码/授权码认证",
        );
      } else if (
        (loginStart.code === 504 || loginStart.code === 500 || loginStart.code === 502) &&
        (advertisesPlain || authLine.length === 0)
      ) {
        await runAuthPlain();
      } else {
        throw new Error(`SMTP AUTH LOGIN 失败 (${loginStart.code})：${loginStart.text}`);
      }
    }

    const fromAddr = resolveEffectiveSmtpFromAddress(params);
    const messageId = `prismux-${Date.now()}-${NodeCrypto.randomUUID().slice(0, 8)}@prismux.dev`;

    if (payload) {
      const recipients = payload.to
        .map((addr) => extractEmailAddress(addr))
        .filter((addr) => addr.length > 0);
      if (recipients.length === 0) {
        throw new Error("发信收件人邮箱不能为空。");
      }

      await sendCommand(`MAIL FROM:<${fromAddr}>`, [250], "MAIL FROM");
      for (const rcpt of recipients) {
        await sendCommand(`RCPT TO:<${rcpt}>`, [250, 251], `RCPT TO ${rcpt}`);
      }
      await sendCommand("DATA", [354], "DATA");
      const mime = buildRfc2822MimeMessage({
        fromAddress: fromAddr,
        fromName: params.fromName,
        to: recipients,
        subject: payload.subject,
        html: payload.html,
        text: payload.text,
        messageId,
        inReplyTo: payload.inReplyTo,
        references: payload.references,
        ...(payload.attachments && payload.attachments.length > 0
          ? { attachments: payload.attachments }
          : {}),
      });
      socket.write(`${dotStuffSmtpBody(mime)}\r\n.\r\n`);
      const dataResp = await readResponse("发送邮件正文");
      if (dataResp.code !== 250) {
        throw new Error(`SMTP 正文投递失败 (${dataResp.code})：${dataResp.text}`);
      }
    } else if (fromAddr.includes("@")) {
      // Probe outbound envelope acceptance (`MAIL FROM` + `RSET`) without dispatching an email!
      await sendCommand(`MAIL FROM:<${fromAddr}>`, [250], "MAIL FROM 发件人校验");
      try {
        await sendCommand("RSET", [250], "RSET");
      } catch {
        // Some minimal servers skip RSET after MAIL FROM
      }
    }

    try {
      await sendCommand("QUIT", [221, 250], "QUIT");
    } catch {
      // ignore quit errors
    }

    return {
      messageId,
      latencyMs: Math.max(1, Date.now() - startedAt),
      usedTls,
      authMethod,
    };
  } finally {
    socket.destroy();
  }
}

async function runSmtpTransaction(
  params: SmtpConfigParams,
  payload?: OutboundMailPayloadWithAttachments,
): Promise<{ messageId: string; latencyMs: number; usedTls: boolean; authMethod: string }> {
  try {
    return await runSmtpTransactionOnce(params, payload);
  } catch (err) {
    const raw = err instanceof Error ? err.message : String(err);
    const lower = raw.toLowerCase();
    // Auto-recover classic port/TLS misconfigurations on well-known SMTP ports:
    // 1. Port 587/25 mistakenly marked `secure: true` (implicit TLS on STARTTLS port)
    if (
      params.secure &&
      (params.port === 587 || params.port === 25) &&
      (lower.includes("wrong version number") || lower.includes("packet length too long"))
    ) {
      return runSmtpTransactionOnce({ ...params, secure: false }, payload);
    }
    // 2. Port 465 mistakenly marked `secure: false` (plain TCP on implicit TLS port)
    if (
      !params.secure &&
      params.port === 465 &&
      (lower.includes("超时") || lower.includes("关闭"))
    ) {
      return runSmtpTransactionOnce({ ...params, secure: true }, payload);
    }
    throw err;
  }
}

export async function defaultProbeSmtpConnection(
  params: SmtpConfigParams,
): Promise<OvernightMailProbeChannelResult> {
  const startedAt = Date.now();
  try {
    const res = await runSmtpTransaction(params);
    const modeLabel = res.usedTls ? (params.secure ? "SSL/TLS" : "STARTTLS") : "TCP";
    return {
      ok: true,
      latencyMs: res.latencyMs,
      message: `SMTP 认证与发信通道验证成功（AUTH ${res.authMethod} · ${modeLabel}）`,
      detail: `${params.host}:${params.port} (${modeLabel})`,
    };
  } catch (err) {
    const diag = formatSmtpDiagnosticError(err, params);
    return {
      ok: false,
      latencyMs: Math.max(1, Date.now() - startedAt),
      message: diag.message,
      detail: `${params.host}:${params.port}`,
      ...(diag.hint ? { hint: diag.hint } : {}),
    };
  }
}

export async function defaultSendSmtpMail(
  params: SmtpConfigParams,
  payload: OutboundMailPayloadWithAttachments,
): Promise<OutboundMailReceipt> {
  try {
    const res = await runSmtpTransaction(params, payload);
    return {
      messageId: res.messageId,
      acceptedAt: Date.now(),
      provider: `smtp:${params.host}`,
    };
  } catch (err) {
    const diag = formatSmtpDiagnosticError(err, params);
    throw new Error(diag.hint ? `${diag.message}（建议：${diag.hint}）` : diag.message, {
      cause: err,
    });
  }
}
